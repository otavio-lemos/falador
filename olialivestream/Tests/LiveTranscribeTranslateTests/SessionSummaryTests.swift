import Foundation
import Testing
@testable import LiveTranscribeTranslate

private actor FakeSessionSummaryGenerator: SessionSummaryGenerating {
    let result: Result<SessionSummary, Error>
    private(set) var receivedSegments: [TranscriptSegment]?

    init(result: Result<SessionSummary, Error>) {
        self.result = result
    }

    func generate(segments: [TranscriptSegment]) async throws -> SessionSummary {
        receivedSegments = segments
        return try result.get()
    }
}

@Suite struct SessionSummaryTests {
    private let segments = [
        TranscriptSegment(text: "Vamos lançar na próxima semana.", speakerLabel: "Pessoa 1", timestamp: 0, duration: 2),
        TranscriptSegment(text: "Vou enviar o plano hoje.", speakerLabel: "Pessoa 2", timestamp: 2, duration: 2),
    ]

    @Test func summarizeUsesGeneratedPointsAndTasksByPerson() async throws {
        let expected = SessionSummary(
            discussedPoints: ["Lançamento na próxima semana"],
            tasksByPerson: ["Pessoa 2": ["Enviar o plano hoje"]],
            isFallback: false
        )
        let generator = FakeSessionSummaryGenerator(result: .success(expected))
        let service = SessionSummaryService(generator: generator)

        let summary = await service.summarize(segments: segments)

        #expect(summary == expected)
        #expect(await generator.receivedSegments == segments)
    }

    @Test func summarizeFallsBackWhenModelIsUnavailable() async throws {
        struct UnavailableError: Error {}
        let generator = FakeSessionSummaryGenerator(result: .failure(UnavailableError()))
        let service = SessionSummaryService(generator: generator)

        let summary = await service.summarize(segments: segments)

        #expect(summary.isFallback)
        #expect(summary.discussedPoints == [
            "Vamos lançar na próxima semana.",
            "Vou enviar o plano hoje.",
        ])
        #expect(summary.tasksByPerson == ["Pessoa 2": ["Vou enviar o plano hoje."]])
    }

    @Test func fallbackRecognizesExplicitEnglishTasksBySpeaker() {
        let englishSegments = [
            TranscriptSegment(text: "I will send the report.", speakerLabel: "Pessoa 1", timestamp: 0, duration: 2),
            TranscriptSegment(text: "I need to review the plan.", speakerLabel: "Pessoa 2", timestamp: 2, duration: 2),
        ]

        let summary = SessionSummaryService.fallback(segments: englishSegments)

        #expect(summary.tasksByPerson == [
            "Pessoa 1": ["I will send the report."],
            "Pessoa 2": ["I need to review the plan."],
        ])
    }

    @Test func summarizeEmptyTranscriptDoesNotCallGenerator() async {
        let generator = FakeSessionSummaryGenerator(result: .success(SessionSummary(
            discussedPoints: ["Não deve aparecer"],
            tasksByPerson: [:],
            isFallback: false
        )))
        let service = SessionSummaryService(generator: generator)

        let summary = await service.summarize(segments: [])

        #expect(summary.discussedPoints.isEmpty)
        #expect(summary.tasksByPerson.isEmpty)
        #expect(summary.isFallback)
        #expect(await generator.receivedSegments == nil)
    }
}
