import Testing
import Foundation
@testable import LiveTranscribeTranslate

// MARK: - Fakes

/// Fake indexed-segment provider: returns predetermined fake segments (or
/// throws) without touching any real audio or Speech API.
struct FakeIndexedSegmentProvider: IndexedSegmentProviding {
    let segments: [RawTranscriptSegment]
    let error: (any Error)?

    init(segments: [RawTranscriptSegment], error: (any Error)? = nil) {
        self.segments = segments
        self.error = error
    }

    func indexedSegments(from audioURL: URL, locale: Locale) async throws -> [RawTranscriptSegment] {
        if let error {
            throw error
        }
        return segments
    }
}

// MARK: - Helpers

private func makeSessionDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory
        .appending(component: "DetailedTranscriptTests-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

// MARK: - Timestamp formatting (HH:mm:ss)

@Suite struct TranscriptSegmentFormattingTests {

    @Test func formatsTimestampAsHHMMSS() {
        // 3_725 s = 1h 2m 5s
        let segment = TranscriptSegment(text: "teste", speakerLabel: "Pessoa 1", timestamp: 3_725.4, duration: 2.5)
        #expect(segment.formattedTimestamp == "01:02:05")
    }

    @Test func formatsSubMinuteTimestampAsHHMMSS() {
        let segment = TranscriptSegment(text: "teste", speakerLabel: "Pessoa 1", timestamp: 65.9, duration: 1.0)
        #expect(segment.formattedTimestamp == "00:01:05")
    }

    @Test func formatsHoursMinutesSeconds() {
        // 7_384 s = 2h 3m 4s
        let segment = TranscriptSegment(text: "teste", speakerLabel: "Pessoa 1", timestamp: 7_384, duration: 1.0)
        #expect(segment.formattedTimestamp == "02:03:04")
    }

    @Test func floorsFractionalSeconds() {
        let segment = TranscriptSegment(text: "teste", speakerLabel: "Pessoa 1", timestamp: 59.9, duration: 1.0)
        #expect(segment.formattedTimestamp == "00:00:59")
    }

    @Test func clampsInvalidValuesToZero() {
        let negative = TranscriptSegment(text: "t", speakerLabel: "Pessoa 1", timestamp: -5, duration: 1.0)
        let nan = TranscriptSegment(text: "t", speakerLabel: "Pessoa 1", timestamp: .nan, duration: 1.0)
        let infinite = TranscriptSegment(text: "t", speakerLabel: "Pessoa 1", timestamp: .infinity, duration: 1.0)
        #expect(negative.formattedTimestamp == "00:00:00")
        #expect(nan.formattedTimestamp == "00:00:00")
        #expect(infinite.formattedTimestamp == "00:00:00")
    }

    @Test func formatsDurationAsHHMMSS() {
        // 3_661 s = 1h 1m 1s
        let segment = TranscriptSegment(text: "teste", speakerLabel: "Pessoa 1", timestamp: 0, duration: 3_661.2)
        #expect(segment.formattedDuration == "01:01:01")
    }
}

// MARK: - Post-session processing with fake segments

@Suite struct DetailedTranscriptServiceTests {

    @Test func processPreservesSegmentOrder() async throws {
        // Deliberately non-monotonic timestamps prove the service preserves
        // the recognizer's segment order instead of re-sorting by time.
        let fake = FakeIndexedSegmentProvider(segments: [
            RawTranscriptSegment(text: "primeiro", timestamp: 5.0, duration: 1.0),
            RawTranscriptSegment(text: "segundo", timestamp: 1.0, duration: 1.0),
            RawTranscriptSegment(text: "terceiro", timestamp: 3.0, duration: 1.0),
        ])
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let audioURL = dir.appending(component: "session_audio.caf")
        let service = DetailedTranscriptService(segmentProvider: fake)

        let segments = try await service.process(audioURL: audioURL, transcript: "original")

        try #require(segments.count == 3)
        #expect(segments.map(\.text) == ["primeiro", "segundo", "terceiro"])
    }

    @Test func processMapsTimestampsAndDurations() async throws {
        let fake = FakeIndexedSegmentProvider(segments: [
            RawTranscriptSegment(text: "a", timestamp: 12.34, duration: 5.67),
        ])
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = DetailedTranscriptService(segmentProvider: fake)

        let segments = try await service.process(audioURL: dir.appending(component: "session_audio.caf"), transcript: "t")

        // #require aborts the test with a readable failure before any
        // subscript; #expect would let an Index out of range crash follow.
        try #require(segments.count == 1)
        #expect(segments[0].timestamp == 12.34)
        #expect(segments[0].duration == 5.67)
    }

    @Test func processAssignsProvisionalSpeakerLabel() async throws {
        let fake = FakeIndexedSegmentProvider(segments: [
            RawTranscriptSegment(text: "a", timestamp: 1.0, duration: 1.0),
            RawTranscriptSegment(text: "b", timestamp: 2.0, duration: 1.0),
        ])
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = DetailedTranscriptService(segmentProvider: fake)

        let segments = try await service.process(audioURL: dir.appending(component: "session_audio.caf"), transcript: "t")

        try #require(segments.count == 2)
        #expect(segments.allSatisfy { $0.speakerLabel == "Pessoa 1" })
    }

    @Test func processSavesDetailedTranscriptAsNewArtifact() async throws {
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let audioURL = dir.appending(component: "session_audio.caf")
        let originalURL = dir.appending(component: "session_transcript.txt")
        try "texto original da sessão".write(to: originalURL, atomically: true, encoding: .utf8)
        let fake = FakeIndexedSegmentProvider(segments: [
            RawTranscriptSegment(text: "olá", timestamp: 1.0, duration: 1.5),
            RawTranscriptSegment(text: "mundo", timestamp: 2.0, duration: 1.5),
        ])
        let service = DetailedTranscriptService(segmentProvider: fake)

        _ = try await service.process(audioURL: audioURL, transcript: "texto original da sessão")

        // New artifact next to the audio, with HH:mm:ss timestamps.
        let artifactURL = dir.appending(component: DetailedTranscriptService.detailedTranscriptFileName)
        #expect(FileManager.default.fileExists(atPath: artifactURL.path))
        let content = try String(contentsOf: artifactURL, encoding: .utf8)
        #expect(content.contains("[00:00:01] Pessoa 1: olá"))
        #expect(content.contains("[00:00:02] Pessoa 1: mundo"))
        #expect(content.contains("texto original da sessão"))
        // The original transcript file is never overwritten.
        let original = try String(contentsOf: originalURL, encoding: .utf8)
        #expect(original == "texto original da sessão")
    }

    @Test func processThrowsWhenNoSegmentsRecognized() async throws {
        let fake = FakeIndexedSegmentProvider(segments: [])
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let audioURL = dir.appending(component: "session_audio.caf")
        let service = DetailedTranscriptService(segmentProvider: fake)

        await #expect(throws: DetailedTranscriptError.noSegmentsRecognized) {
            try await service.process(audioURL: audioURL, transcript: "t")
        }
        // No artifact is written when there is nothing to transcribe.
        let artifactURL = dir.appending(component: DetailedTranscriptService.detailedTranscriptFileName)
        #expect(!FileManager.default.fileExists(atPath: artifactURL.path))
    }

    @Test func processPropagatesUnavailableError() async throws {
        let fake = FakeIndexedSegmentProvider(
            segments: [],
            error: DetailedTranscriptError.indexedTranscriptionUnavailable("sem modelo indexado")
        )
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = DetailedTranscriptService(segmentProvider: fake)

        // A clear unavailable error — timestamps are never fabricated.
        await #expect(throws: DetailedTranscriptError.indexedTranscriptionUnavailable("sem modelo indexado")) {
            try await service.process(audioURL: dir.appending(component: "session_audio.caf"), transcript: "t")
        }
    }
}
