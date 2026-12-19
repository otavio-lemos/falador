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
    @Published var liveTranslationSettings = LiveTranslationSettings()
    /// Item 4 toggle: record and save the session. Flipping it does not start
    /// or stop capture by itself; it only takes effect on the next `start()`.
    @Published var sessionSettings = SessionSettings()
    /// URLs of the artifacts saved by the most recent recorded session.
    /// Nil when recording was disabled for that session (items 5/6 stay locked).
    @Published private(set) var lastRecording: SessionRecordingResult?

    private let transcriptionService: any TranscriptionService
    private let translationService: any TranslationService
    private let sessionRecorder: SessionRecorder
    private let transcriptUpdates: AsyncStream<String>
    private let transcriptContinuation: AsyncStream<String>.Continuation
    /// Whether the capture session that is running (or just stopped) was
    /// recorded. Captured at `start()` so mid-session toggle flips do not
    /// change what gets saved.
    private var recordingCaptureSession = false

    init(
        transcriptionService: any TranscriptionService,
        translationService: any TranslationService,
        sessionRecorder: SessionRecorder = SessionRecorder()
    ) {
        self.transcriptionService = transcriptionService
        self.translationService = translationService
        self.sessionRecorder = sessionRecorder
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

    func toggleCapture() async {
        if isRunning {
            await stop()
        } else {
            await start()
        }
    }

    func start() async {
        guard isRunning == false else { return }
        transcriptText = ""
        translatedText = ""
        lastRecording = nil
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

    func handleTranscriptUpdate(_ text: String) {
        transcriptText = text
        transcriptContinuation.yield(text)
    }
}
