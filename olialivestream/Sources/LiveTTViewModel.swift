import AVFoundation
import Foundation
import Combine
import Translation

@MainActor
final class LiveTTViewModel: ObservableObject {
    @Published var sourceLanguage = "en-US" {
        didSet { refreshTranslationConfiguration() }
    }
    @Published var targetLanguage = "pt-BR" {
        didSet { refreshTranslationConfiguration() }
    }
    @Published private(set) var translationConfiguration = LiveTTViewModel.makeTranslationConfiguration(
        source: "en-US",
        target: "pt-BR"
    )
    @Published private(set) var transcriptText = ""
    @Published private(set) var translatedText = ""
    @Published private(set) var state: AppState = .idle
    @Published private(set) var isPaused = false
    @Published var liveTranslationSettings = LiveTranslationSettings()
    /// Item 4 toggle: record and save the session. Flipping it does not start
    /// or stop capture by itself; it only takes effect on the next `start()`.
    @Published var sessionSettings = SessionSettings()
    /// URLs of the artifacts saved by the most recent recorded session.
    /// Nil when recording was disabled for that session (items 5/6 stay locked).
    @Published private(set) var lastRecording: SessionRecordingResult?
    @Published private(set) var detailedSegments: [TranscriptSegment] = []
    @Published private(set) var sessionSummary: SessionSummary?
    @Published private(set) var isProcessingDetailedTranscript = false
    @Published private(set) var isIdentifyingSpeakers = false
    @Published private(set) var isGeneratingSummary = false
    @Published private(set) var postSessionError: String?

    private let transcriptionService: any TranscriptionService
    private let translationService: any TranslationService
    private let sessionRecorder: SessionRecorder
    private let detailedTranscriptService: any DetailedTranscribing
    private let speakerDiarizationService: any SpeakerIdentifying
    private let sessionSummaryService: any SessionSummarizing
    private let transcriptUpdates: AsyncStream<String>
    private let transcriptContinuation: AsyncStream<String>.Continuation
    /// Whether the capture session that is running (or just stopped) was
    /// recorded. Captured at `start()` so mid-session toggle flips do not
    /// change what gets saved.
    private var recordingCaptureSession = false

    init(
        transcriptionService: any TranscriptionService,
        translationService: any TranslationService,
        sessionRecorder: SessionRecorder = SessionRecorder(),
        detailedTranscriptService: (any DetailedTranscribing)? = nil,
        speakerDiarizationService: (any SpeakerIdentifying)? = nil,
        sessionSummaryService: (any SessionSummarizing)? = nil
    ) {
        self.transcriptionService = transcriptionService
        self.translationService = translationService
        self.sessionRecorder = sessionRecorder
        self.detailedTranscriptService = detailedTranscriptService ?? DetailedTranscriptService()
        self.speakerDiarizationService = speakerDiarizationService
            ?? SpeakerDiarizationService(diarizer: FluidAudioSpeakerDiarizer())
        self.sessionSummaryService = sessionSummaryService ?? SessionSummaryService()
        let updates = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))
        self.transcriptUpdates = updates.stream
        self.transcriptContinuation = updates.continuation
    }

    var isRunning: Bool {
        if case .running = state { return true }
        return false
    }

    var isRequestingPermissions: Bool {
        if case .requestingPermissions = state { return true }
        return false
    }

    /// True while capture is starting (requesting permissions) or running.
    /// The UI locks view-switching toggles (only-translation, recording) with
    /// it so an active or starting recording can never be hidden without
    /// visible Stop controls.
    var captureSessionActive: Bool {
        isRunning || isRequestingPermissions
    }

    /// Items 5/6 remain locked until a recorded session has both saving
    /// enabled for this capture and a saved audio artifact.
    var isPostSessionUnlocked: Bool {
        sessionSettings.recordingEnabled && lastRecording?.audioURL != nil
    }

    var hasDetailedTranscript: Bool {
        isPostSessionUnlocked && !detailedSegments.isEmpty
    }

    var canGenerateDetailedTranscript: Bool {
        isPostSessionUnlocked && !captureSessionActive && !isProcessingDetailedTranscript
    }

    var canIdentifySpeakers: Bool {
        hasDetailedTranscript && !captureSessionActive && !isIdentifyingSpeakers
    }

    var canGenerateSummary: Bool {
        hasDetailedTranscript && !captureSessionActive && !isGeneratingSummary
    }

    var detailedTranscriptDisplayText: String {
        detailedSegments.map { segment in
            "[\(segment.formattedTimestamp)] \(segment.speakerLabel): \(segment.text)"
        }.joined(separator: "\n")
    }

    var sessionSummaryDisplayText: String {
        guard let sessionSummary else { return "" }
        var lines = [sessionSummary.isFallback ? "Resumo local (fallback):" : "Pontos tratados:"]
        lines.append(contentsOf: sessionSummary.discussedPoints.map { "- \($0)" })
        lines.append("Tarefas por pessoa:")
        if sessionSummary.tasksByPerson.isEmpty {
            lines.append("Nenhuma tarefa explícita identificada.")
        } else {
            for speaker in sessionSummary.tasksByPerson.keys.sorted() {
                for task in sessionSummary.tasksByPerson[speaker] ?? [] {
                    lines.append("- \(speaker): \(task)")
                }
            }
        }
        return lines.joined(separator: "\n")
    }

    func runTranslationSession(_ session: TranslationSession) async {
        for await text in transcriptUpdates {
            guard Task.isCancelled == false else { return }
            do {
                let result = try await translationService.translateLiveChunk(
                    text,
                    from: sourceLanguage,
                    to: targetLanguage,
                    using: session
                )
                guard Task.isCancelled == false else { return }
                translatedText = result
            } catch {
                guard Task.isCancelled == false else { return }
                translatedText = "Falha na tradução local: \(error.localizedDescription)"
            }
        }
    }

    private func refreshTranslationConfiguration() {
        translationConfiguration = Self.makeTranslationConfiguration(
            source: sourceLanguage,
            target: targetLanguage
        )
    }

    private static func makeTranslationConfiguration(source: String, target: String) -> TranslationSession.Configuration {
        let sourceLanguage = Locale.Language(identifier: source)
        let targetLanguage = Locale.Language(identifier: target)
        if #available(iOS 26.4, macOS 26.4, *) {
            return TranslationSession.Configuration(
                source: sourceLanguage,
                target: targetLanguage,
                preferredStrategy: .lowLatency
            )
        }
        return TranslationSession.Configuration(source: sourceLanguage, target: targetLanguage)
    }

    /// Single place where settings change, so every entry point (gear, Dock,
    /// menu bar, app menu) updates the published value the same way.
    func updateSettings(_ mutate: (inout LiveTranslationSettings) -> Void) {
        var settings = liveTranslationSettings
        mutate(&settings)
        liveTranslationSettings = settings
    }

    func toggleCapture() async {
        if isRunning {
            await stop()
        } else {
            await start()
        }
    }

    func togglePause() async {
        if isPaused {
            await resume()
        } else {
            await pause()
        }
    }

    func pause() async {
        guard isRunning, isPaused == false else { return }
        await transcriptionService.pause()
        isPaused = true
    }

    func resume() async {
        guard isRunning, isPaused else { return }
        do {
            try await transcriptionService.resume()
            isPaused = false
        } catch {
            state = .error(error.localizedDescription)
            await stop()
        }
    }

    func start() async {
        guard isRunning == false else { return }
        transcriptText = ""
        translatedText = ""
        lastRecording = nil
        detailedSegments = []
        sessionSummary = nil
        postSessionError = nil
        isPaused = false
        state = .requestingPermissions

        do {
            recordingCaptureSession = sessionSettings.recordingEnabled
            var bufferHandler: ((AVAudioPCMBuffer) -> Void)? = nil
            if recordingCaptureSession {
                try sessionRecorder.start()
                // Reuse the existing capture tap: the handler receives the same
                // buffers that feed the recognizer (no second tap on bus 0).
                let recorder = sessionRecorder
                bufferHandler = { [weak recorder] buffer in
                    recorder?.append(buffer)
                }
            }
            try await transcriptionService.startTranscribing(
                languageCode: sourceLanguage,
                bufferHandler: bufferHandler,
                onUpdate: { [weak self] text in
                    self?.handleTranscriptUpdate(text)
                },
                onFailure: { [weak self] message in
                    self?.state = .error("A transcrição foi interrompida: \(message)")
                }
            )
            state = .running
        } catch {
            recordingCaptureSession = false
            state = .error(error.localizedDescription)
            await transcriptionService.stop()
        }
    }

    func stop() async {
        isPaused = false
        await transcriptionService.stop()
        if recordingCaptureSession {
            recordingCaptureSession = false
            sessionRecorder.stop()
            let audioURL = sessionRecorder.saveAudio()
            let transcriptURL = try? sessionRecorder.saveTranscript(transcriptText)
            lastRecording = SessionRecordingResult(audioURL: audioURL, transcriptURL: transcriptURL)
        }
        state = .idle
    }

    /// Post-session steps are explicit user actions. In particular, stopping
    /// a recording never starts Speech recognition or downloads diarization
    /// models behind the user's back.
    func generateDetailedTranscript() async {
        guard canGenerateDetailedTranscript,
              let audioURL = lastRecording?.audioURL else { return }
        isProcessingDetailedTranscript = true
        postSessionError = nil
        defer { isProcessingDetailedTranscript = false }
        do {
            let segments = try await detailedTranscriptService.process(
                audioURL: audioURL,
                transcript: transcriptText
            )
            detailedSegments = segments
            sessionSummary = nil
        } catch {
            postSessionError = "Falha ao gerar transcrição detalhada: \(error.localizedDescription)"
        }
    }

    func identifySpeakersInRecording() async {
        guard canIdentifySpeakers,
              let audioURL = lastRecording?.audioURL else { return }
        isIdentifyingSpeakers = true
        postSessionError = nil
        defer { isIdentifyingSpeakers = false }
        do {
            let identifiedSegments = try await speakerDiarizationService.identify(
                segments: detailedSegments,
                audioURL: audioURL
            )
            detailedSegments = identifiedSegments
            sessionSummary = nil
            do {
                _ = try detailedTranscriptService.save(
                    segments: identifiedSegments,
                    audioURL: audioURL,
                    transcript: transcriptText
                )
            } catch {
                postSessionError = "Falantes identificados, mas o transcript detalhado salvo não pôde ser atualizado: \(error.localizedDescription)"
            }
        } catch {
            postSessionError = "Falha ao identificar falantes: \(error.localizedDescription)"
        }
    }

    func generateSessionSummary() async {
        guard canGenerateSummary else { return }
        isGeneratingSummary = true
        postSessionError = nil
        defer { isGeneratingSummary = false }
        sessionSummary = await sessionSummaryService.summarize(segments: detailedSegments)
    }

    func handleTranscriptUpdate(_ text: String) {
        transcriptText = text
        transcriptContinuation.yield(text)
    }
}
