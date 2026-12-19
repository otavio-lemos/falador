import Testing
import AVFoundation
import Foundation
@testable import LiveTranscribeTranslate

@MainActor
final class FakeDetailedTranscriber: DetailedTranscribing {
    let segments: [TranscriptSegment]
    private(set) var receivedAudioURL: URL?
    private(set) var receivedTranscript: String?
    private(set) var savedSegments: [TranscriptSegment]?

    init(segments: [TranscriptSegment]) {
        self.segments = segments
    }

    func process(audioURL: URL, transcript: String) async throws -> [TranscriptSegment] {
        receivedAudioURL = audioURL
        receivedTranscript = transcript
        return segments
    }

    func save(segments: [TranscriptSegment], audioURL: URL, transcript: String) throws -> URL {
        savedSegments = segments
        return audioURL
    }
}

@MainActor
final class FakeSpeakerIdentifier: SpeakerIdentifying {
    private(set) var receivedSegments: [TranscriptSegment]?

    func identify(segments: [TranscriptSegment], audioURL: URL) async throws -> [TranscriptSegment] {
        receivedSegments = segments
        return segments.enumerated().map { index, segment in
            TranscriptSegment(
                text: segment.text,
                speakerLabel: "Pessoa \(index + 1)",
                timestamp: segment.timestamp,
                duration: segment.duration
            )
        }
    }
}

@MainActor
final class FakeSessionSummarizer: SessionSummarizing {
    private(set) var receivedSegments: [TranscriptSegment]?

    func summarize(segments: [TranscriptSegment]) async -> SessionSummary {
        receivedSegments = segments
        return SessionSummary(
            discussedPoints: ["Ponto tratado"],
            tasksByPerson: ["Pessoa 2": ["Tarefa da Pessoa 2"]]
        )
    }
}

@Suite @MainActor struct SessionPostProcessingTests {
    private func makeBuffer() -> AVAudioPCMBuffer? {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: 44_100,
            channels: 1,
            interleaved: true
        ), let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 128) else {
            return nil
        }
        buffer.frameLength = 128
        return buffer
    }

    @Test func postSessionStepsUnlockInOrderAndPreserveLiveRecordingBehavior() async throws {
        let baseURL = FileManager.default.temporaryDirectory
            .appending(component: "SessionPostProcessingTests-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let detailed = FakeDetailedTranscriber(segments: [
            TranscriptSegment(text: "Primeira fala", speakerLabel: "Pessoa 1", timestamp: 1, duration: 1),
            TranscriptSegment(text: "Segunda fala", speakerLabel: "Pessoa 1", timestamp: 2, duration: 1),
        ])
        let diarizer = FakeSpeakerIdentifier()
        let summarizer = FakeSessionSummarizer()
        let transcription = FakeTranscriptionService()
        let viewModel = LiveTTViewModel(
            transcriptionService: transcription,
            translationService: FakeTranslationService(),
            sessionRecorder: SessionRecorder(sessionsBaseURL: baseURL),
            detailedTranscriptService: detailed,
            speakerDiarizationService: diarizer,
            sessionSummaryService: summarizer
        )
        viewModel.sessionSettings.recordingEnabled = true

        #expect(!viewModel.isPostSessionUnlocked)
        await viewModel.start()
        guard let buffer = makeBuffer() else {
            Issue.record("Could not create fake audio buffer")
            return
        }
        transcription.emitFakeBuffer(buffer)
        await viewModel.stop()

        #expect(viewModel.isPostSessionUnlocked)
        #expect(!viewModel.hasDetailedTranscript)
        #expect(!viewModel.canIdentifySpeakers)
        #expect(!viewModel.canGenerateSummary)

        await viewModel.generateDetailedTranscript()
        #expect(viewModel.hasDetailedTranscript)
        #expect(detailed.receivedTranscript == "Hello world")
        #expect(detailed.receivedAudioURL == viewModel.lastRecording?.audioURL)
        #expect(viewModel.canIdentifySpeakers)
        #expect(viewModel.canGenerateSummary)

        await viewModel.identifySpeakersInRecording()
        #expect(viewModel.detailedSegments.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2"])
        #expect(diarizer.receivedSegments?.count == 2)
        #expect(detailed.savedSegments?.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2"])

        await viewModel.generateSessionSummary()
        #expect(summarizer.receivedSegments?.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2"])
        #expect(viewModel.sessionSummary?.discussedPoints == ["Ponto tratado"])
        #expect(viewModel.sessionSummaryDisplayText.contains("Pessoa 2: Tarefa da Pessoa 2"))

        viewModel.sessionSettings.recordingEnabled = false
        #expect(!viewModel.isPostSessionUnlocked)
        #expect(!viewModel.hasDetailedTranscript)
        #expect(!viewModel.canGenerateSummary)
    }
}
