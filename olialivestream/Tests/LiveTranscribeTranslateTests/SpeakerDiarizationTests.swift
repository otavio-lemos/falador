import Testing
import Foundation
@testable import LiveTranscribeTranslate

// MARK: - Fake

/// Fake speaker-diarization adapter: returns predetermined speaker turns
/// without analyzing any audio, so label-consistency rules can be tested
/// deterministically.
struct FakeSpeakerDiarizer: SpeakerDiarizing {
    let turns: [SpeakerTurn]

    func identifySpeakers(in segments: [TranscriptSegment]) async -> [SpeakerTurn] {
        turns
    }
}

// MARK: - Helpers

private func makeSegment(_ text: String, timestamp: TimeInterval, label: String = "Pessoa 1") -> TranscriptSegment {
    TranscriptSegment(text: text, speakerLabel: label, timestamp: timestamp, duration: 1.5)
}

// MARK: - Label consistency (Pessoa 1/2/3)

@Suite struct SpeakerDiarizationTests {

    @Test func identifyAssignsLabelsByOrderOfFirstAppearance() async {
        // Speaker 42 speaks first, then speaker 7, then speaker 42 again:
        // labels must follow first appearance (42 → "Pessoa 1", 7 → "Pessoa 2").
        let segments = [
            makeSegment("primeira fala", timestamp: 1.0),
            makeSegment("segunda fala", timestamp: 3.0),
            makeSegment("terceira fala", timestamp: 5.0),
        ]
        let service = SpeakerDiarizationService(diarizer: FakeSpeakerDiarizer(turns: [
            SpeakerTurn(segmentIndex: 0, speakerID: 42),
            SpeakerTurn(segmentIndex: 1, speakerID: 7),
            SpeakerTurn(segmentIndex: 2, speakerID: 42),
        ]))

        let identified = await service.identify(segments: segments)

        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2", "Pessoa 1"])
    }

    @Test func identifyKeepsLabelConsistentForNonContiguousSpeaker() async {
        // The same speaker returns after another speaker spoke: the label
        // must stay consistent across the non-contiguous turns.
        let segments = [
            makeSegment("fala A1", timestamp: 1.0),
            makeSegment("fala B1", timestamp: 3.0),
            makeSegment("fala A2", timestamp: 5.0),
        ]
        let service = SpeakerDiarizationService(diarizer: FakeSpeakerDiarizer(turns: [
            SpeakerTurn(segmentIndex: 0, speakerID: 1),
            SpeakerTurn(segmentIndex: 1, speakerID: 2),
            SpeakerTurn(segmentIndex: 2, speakerID: 1),
        ]))

        let identified = await service.identify(segments: segments)

        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2", "Pessoa 1"])
        #expect(identified[0].speakerLabel == identified[2].speakerLabel)
    }

    @Test func identifyNumbersDistinctSpeakersUpToPessoa3() async {
        let segments = [
            makeSegment("fala de A", timestamp: 1.0),
            makeSegment("fala de B", timestamp: 3.0),
            makeSegment("fala de C", timestamp: 5.0),
        ]
        let service = SpeakerDiarizationService(diarizer: FakeSpeakerDiarizer(turns: [
            SpeakerTurn(segmentIndex: 0, speakerID: 10),
            SpeakerTurn(segmentIndex: 1, speakerID: 20),
            SpeakerTurn(segmentIndex: 2, speakerID: 30),
        ]))

        let identified = await service.identify(segments: segments)

        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2", "Pessoa 3"])
    }

    @Test func identifyPreservesTextTimestampsDurationsAndOrder() async {
        // Deliberately non-monotonic timestamps prove the service preserves
        // the input order and every real value instead of re-sorting or
        // fabricating timestamps.
        let segments = [
            makeSegment("primeiro", timestamp: 5.0),
            makeSegment("segundo", timestamp: 1.0),
            makeSegment("terceiro", timestamp: 3.0),
        ]
        let service = SpeakerDiarizationService(diarizer: FakeSpeakerDiarizer(turns: [
            SpeakerTurn(segmentIndex: 0, speakerID: 1),
            SpeakerTurn(segmentIndex: 1, speakerID: 2),
            SpeakerTurn(segmentIndex: 2, speakerID: 1),
        ]))

        let identified = await service.identify(segments: segments)

        #expect(identified.map(\.text) == ["primeiro", "segundo", "terceiro"])
        #expect(identified.map(\.timestamp) == [5.0, 1.0, 3.0])
        #expect(identified.map(\.duration) == [1.5, 1.5, 1.5])
    }

    @Test func identifyKeepsOriginalLabelForSegmentWithoutTurn() async {
        // A segment the adapter did not identify keeps its original
        // (provisional) label — the service never invents a speaker.
        let segments = [
            makeSegment("identificada", timestamp: 1.0),
            makeSegment("sem turno", timestamp: 3.0, label: "Pessoa 1 (provisório)"),
        ]
        let service = SpeakerDiarizationService(diarizer: FakeSpeakerDiarizer(turns: [
            SpeakerTurn(segmentIndex: 0, speakerID: 5),
        ]))

        let identified = await service.identify(segments: segments)

        #expect(identified[0].speakerLabel == "Pessoa 1")
        #expect(identified[1].speakerLabel == "Pessoa 1 (provisório)")
    }

    @Test func identifyIgnoresTurnsForUnknownSegmentIndexes() async {
        // Turns referring to segment indexes outside the input are ignored
        // instead of crashing or shifting label assignment.
        let segments = [makeSegment("única fala", timestamp: 1.0)]
        let service = SpeakerDiarizationService(diarizer: FakeSpeakerDiarizer(turns: [
            SpeakerTurn(segmentIndex: 99, speakerID: 5),
            SpeakerTurn(segmentIndex: 0, speakerID: 5),
        ]))

        let identified = await service.identify(segments: segments)

        #expect(identified.count == 1)
        #expect(identified[0].speakerLabel == "Pessoa 1")
    }

    @Test func identifyEmptySegmentsReturnsEmpty() async {
        let service = SpeakerDiarizationService(diarizer: FakeSpeakerDiarizer(turns: []))

        let identified = await service.identify(segments: [])

        #expect(identified.isEmpty)
    }
}
