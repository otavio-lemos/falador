import Testing
import Foundation
@testable import LiveTranscribeTranslate

// MARK: - Fake

/// Fake speaker-diarization adapter: returns predetermined time-based speaker
/// turns (or throws) without analyzing any audio, so timestamp-overlap
/// alignment and label consistency can be tested deterministically.
///
/// An actor so tests can observe the `audioURL` the service forwarded.
actor FakeSpeakerDiarizer: SpeakerDiarizing {
    let turns: [SpeakerTurn]
    let error: (any Error)?
    private(set) var receivedAudioURL: URL?

    init(turns: [SpeakerTurn], error: (any Error)? = nil) {
        self.turns = turns
        self.error = error
    }

    func identifySpeakers(in segments: [TranscriptSegment], audioURL: URL) async throws -> [SpeakerTurn] {
        receivedAudioURL = audioURL
        if let error {
            throw error
        }
        return turns
    }
}

// MARK: - Helpers

private func makeSegment(
    _ text: String,
    timestamp: TimeInterval,
    duration: TimeInterval = 1.5,
    label: String = "Pessoa 1"
) -> TranscriptSegment {
    TranscriptSegment(text: text, speakerLabel: label, timestamp: timestamp, duration: duration)
}

private let fakeAudioURL = URL(fileURLWithPath: "/tmp/fake-session-audio.caf")

// MARK: - Label consistency (Pessoa 1/2/3) via timestamp-overlap alignment

@Suite struct SpeakerDiarizationTests {

    @Test func identifyAssignsLabelsByOrderOfFirstAppearance() async throws {
        // Speaker "A" speaks first, then "B", then "A" again: labels must
        // follow first appearance (A → "Pessoa 1", B → "Pessoa 2").
        let segments = [
            makeSegment("primeira fala", timestamp: 1.0),  // [1.0, 2.5] → turn A
            makeSegment("segunda fala", timestamp: 3.0),  // [3.0, 4.5] → turn B
            makeSegment("terceira fala", timestamp: 5.0),  // [5.0, 6.5] → turn A
        ]
        let diarizer = FakeSpeakerDiarizer(turns: [
            SpeakerTurn(startTime: 0.5, endTime: 2.5, speakerID: "A"),
            SpeakerTurn(startTime: 2.5, endTime: 4.5, speakerID: "B"),
            SpeakerTurn(startTime: 4.5, endTime: 6.5, speakerID: "A"),
        ])
        let service = SpeakerDiarizationService(diarizer: diarizer)

        let identified = try await service.identify(segments: segments, audioURL: fakeAudioURL)

        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2", "Pessoa 1"])
    }

    @Test func identifyKeepsLabelConsistentForNonContiguousSpeaker() async throws {
        // The same speaker returns after another speaker spoke: the label
        // must stay consistent across the non-contiguous turns.
        let segments = [
            makeSegment("fala A1", timestamp: 0.5),
            makeSegment("fala B1", timestamp: 2.5),
            makeSegment("fala A2", timestamp: 4.5),
        ]
        let diarizer = FakeSpeakerDiarizer(turns: [
            SpeakerTurn(startTime: 0.0, endTime: 2.0, speakerID: "A"),
            SpeakerTurn(startTime: 2.0, endTime: 4.0, speakerID: "B"),
            SpeakerTurn(startTime: 4.0, endTime: 6.0, speakerID: "A"),
        ])
        let service = SpeakerDiarizationService(diarizer: diarizer)

        let identified = try await service.identify(segments: segments, audioURL: fakeAudioURL)

        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2", "Pessoa 1"])
        #expect(identified[0].speakerLabel == identified[2].speakerLabel)
    }

    @Test func identifyNumbersDistinctSpeakersUpToPessoa3() async throws {
        let segments = [
            makeSegment("fala de A", timestamp: 0.5),
            makeSegment("fala de B", timestamp: 2.5),
            makeSegment("fala de C", timestamp: 4.5),
        ]
        let diarizer = FakeSpeakerDiarizer(turns: [
            SpeakerTurn(startTime: 0.0, endTime: 2.0, speakerID: "A"),
            SpeakerTurn(startTime: 2.0, endTime: 4.0, speakerID: "B"),
            SpeakerTurn(startTime: 4.0, endTime: 6.0, speakerID: "C"),
        ])
        let service = SpeakerDiarizationService(diarizer: diarizer)

        let identified = try await service.identify(segments: segments, audioURL: fakeAudioURL)

        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2", "Pessoa 3"])
    }

    @Test func identifyAssignsSpeakerWithMaximumTimestampOverlap() async throws {
        // Segment [2.0, 6.0] overlaps turn A [0.0, 3.0] by 1.0 s and turn B
        // [4.0, 7.0] by 2.0 s: the speaker with the LARGER overlap (B) must
        // win. Segment [0.5, 2.0] lies fully inside turn A.
        let segments = [
            makeSegment("sobreposta", timestamp: 2.0, duration: 4.0),
            makeSegment("dentro de A", timestamp: 0.5, duration: 1.5),
        ]
        let diarizer = FakeSpeakerDiarizer(turns: [
            SpeakerTurn(startTime: 0.0, endTime: 3.0, speakerID: "A"),
            SpeakerTurn(startTime: 4.0, endTime: 7.0, speakerID: "B"),
        ])
        let service = SpeakerDiarizationService(diarizer: diarizer)

        let identified = try await service.identify(segments: segments, audioURL: fakeAudioURL)

        // First appearance order: segment 0 belongs to B → "Pessoa 1";
        // segment 1 belongs to A → "Pessoa 2".
        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2"])
    }

    @Test func identifyPreservesTextTimestampsDurationsAndOrder() async throws {
        // Deliberately non-monotonic timestamps prove the service preserves
        // the input order and every real value instead of re-sorting or
        // fabricating timestamps.
        let segments = [
            makeSegment("primeiro", timestamp: 5.0),
            makeSegment("segundo", timestamp: 1.0),
            makeSegment("terceiro", timestamp: 3.0),
        ]
        let diarizer = FakeSpeakerDiarizer(turns: [
            SpeakerTurn(startTime: 0.0, endTime: 2.5, speakerID: "A"), // segundo [1.0, 2.5]
            SpeakerTurn(startTime: 2.5, endTime: 4.5, speakerID: "B"), // terceiro [3.0, 4.5]
            SpeakerTurn(startTime: 4.5, endTime: 6.5, speakerID: "C"), // primeiro [5.0, 6.5]
        ])
        let service = SpeakerDiarizationService(diarizer: diarizer)

        let identified = try await service.identify(segments: segments, audioURL: fakeAudioURL)

        #expect(identified.map(\.text) == ["primeiro", "segundo", "terceiro"])
        #expect(identified.map(\.timestamp) == [5.0, 1.0, 3.0])
        #expect(identified.map(\.duration) == [1.5, 1.5, 1.5])
        // Labels follow segment (first-appearance) order, not time order:
        // primeiro → C = "Pessoa 1", segundo → A = "Pessoa 2", terceiro → B = "Pessoa 3".
        #expect(identified.map(\.speakerLabel) == ["Pessoa 1", "Pessoa 2", "Pessoa 3"])
    }

    @Test func identifyKeepsOriginalLabelForSegmentWithoutOverlappingTurn() async throws {
        // A segment no adapter turn overlaps keeps its original (provisional)
        // label — the service never invents a speaker.
        let segments = [
            makeSegment("identificada", timestamp: 1.0),  // [1.0, 2.5] → turn A
            makeSegment("sem turno", timestamp: 10.0, label: "Pessoa 1 (provisório)"),
        ]
        let diarizer = FakeSpeakerDiarizer(turns: [
            SpeakerTurn(startTime: 0.0, endTime: 5.0, speakerID: "A"),
        ])
        let service = SpeakerDiarizationService(diarizer: diarizer)

        let identified = try await service.identify(segments: segments, audioURL: fakeAudioURL)

        #expect(identified[0].speakerLabel == "Pessoa 1")
        #expect(identified[1].speakerLabel == "Pessoa 1 (provisório)")
    }

    @Test func identifyEmptySegmentsReturnsEmpty() async throws {
        let diarizer = FakeSpeakerDiarizer(turns: [])
        let service = SpeakerDiarizationService(diarizer: diarizer)

        let identified = try await service.identify(segments: [], audioURL: fakeAudioURL)

        #expect(identified.isEmpty)
    }

    // MARK: - New throwing audioURL interface

    @Test func identifyPropagatesDiarizerError() async {
        enum FakeDiarizationError: Error, Equatable {
            case boom
        }
        let diarizer = FakeSpeakerDiarizer(turns: [], error: FakeDiarizationError.boom)
        let service = SpeakerDiarizationService(diarizer: diarizer)

        await #expect(throws: FakeDiarizationError.boom) {
            try await service.identify(
                segments: [makeSegment("x", timestamp: 1.0)],
                audioURL: fakeAudioURL
            )
        }
    }

    @Test func identifyForwardsAudioURLToDiarizer() async throws {
        let diarizer = FakeSpeakerDiarizer(turns: [])
        let service = SpeakerDiarizationService(diarizer: diarizer)
        let audioURL = URL(fileURLWithPath: "/tmp/real-session-audio.caf")

        _ = try await service.identify(segments: [], audioURL: audioURL)

        #expect(await diarizer.receivedAudioURL == audioURL)
    }
}
