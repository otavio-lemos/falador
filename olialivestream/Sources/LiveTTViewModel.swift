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

    private let transcriptionService: any TranscriptionService
    private let translationService: any TranslationService
    private let transcriptUpdates: AsyncStream<String>
    private let transcriptContinuation: AsyncStream<String>.Continuation

    init(
        transcriptionService: any TranscriptionService,
        translationService: any TranslationService
    ) {
        self.transcriptionService = transcriptionService
        self.translationService = translationService
        let updates = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))
        self.transcriptUpdates = updates.stream
        self.transcriptContinuation = updates.continuation
    }

    var isRunning: Bool {
        if case .running = state { return true }
        return false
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
        state = .requestingPermissions

        do {
            try await transcriptionService.startTranscribing(languageCode: sourceLanguage) { [weak self] text in
                self?.handleTranscriptUpdate(text)
            } onFailure: { [weak self] message in
                self?.state = .error("A transcrição foi interrompida: \(message)")
            }
            state = .running
        } catch {
            state = .error(error.localizedDescription)
            await transcriptionService.stop()
        }
    }

    func stop() async {
        await transcriptionService.stop()
        state = .idle
    }

    func handleTranscriptUpdate(_ text: String) {
        transcriptText = text
        transcriptContinuation.yield(text)
    }
}
