import Testing
import AVFoundation
import Foundation
import Speech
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

// MARK: - Fix round 1: duration-based completeness check (finding 1)

private enum TestAudioError: Error {
    case formatUnavailable
    case bufferUnavailable
}

/// Writes a real silent CAF of known duration so the duration-based
/// completeness check has an actual file to read.
private func makeSilentAudio(durationSeconds: Double, directory: URL) throws -> URL {
    let sampleRate: Double = 8_000
    let url = directory.appending(component: "silent_\(Int(durationSeconds))s.caf")
    guard let format = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: sampleRate,
        channels: 1,
        interleaved: true
    ) else {
        throw TestAudioError.formatUnavailable
    }
    let frameCount = AVAudioFrameCount(durationSeconds * sampleRate)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else {
        throw TestAudioError.bufferUnavailable
    }
    buffer.frameLength = frameCount
    if let channelData = buffer.int16ChannelData {
        let firstChannel = channelData[0]
        for i in 0..<Int(frameCount) {
            firstChannel[i] = 0
        }
    }
    let file = try AVAudioFile(
        forWriting: url,
        settings: format.settings,
        commonFormat: .pcmFormatInt16,
        interleaved: true
    )
    try file.write(from: buffer)
    try file.close()
    return url
}

@Suite struct DetailedTranscriptCoverageTests {

    @Test func processFlagsTruncatedTranscript() async throws {
        // 10 s of audio but the recognizer's last segment ends at 2.5 s:
        // the signature of a truncated final result (gap 7.5 s > threshold
        // max(2 s, 25% of 10 s = 2.5 s)).
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let audioURL = try makeSilentAudio(durationSeconds: 10, directory: dir)
        let fake = FakeIndexedSegmentProvider(segments: [
            RawTranscriptSegment(text: "só a primeira frase", timestamp: 2.0, duration: 0.5),
        ])
        let service = DetailedTranscriptService(segmentProvider: fake)

        _ = try await service.process(audioURL: audioURL, transcript: "original")

        #expect(service.lastTranscriptPartial == true)
        let artifactURL = dir.appending(component: DetailedTranscriptService.detailedTranscriptFileName)
        let content = try String(contentsOf: artifactURL, encoding: .utf8)
        #expect(content.contains("PARTIAL"))
    }

    @Test func processDoesNotFlagCompleteTranscript() async throws {
        // Segments cover the audio until 9.5 s of a 10 s file (gap 0.5 s).
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let audioURL = try makeSilentAudio(durationSeconds: 10, directory: dir)
        let fake = FakeIndexedSegmentProvider(segments: [
            RawTranscriptSegment(text: "frase completa", timestamp: 9.0, duration: 0.5),
        ])
        let service = DetailedTranscriptService(segmentProvider: fake)

        _ = try await service.process(audioURL: audioURL, transcript: "original")

        #expect(service.lastTranscriptPartial == false)
        let artifactURL = dir.appending(component: DetailedTranscriptService.detailedTranscriptFileName)
        let content = try String(contentsOf: artifactURL, encoding: .utf8)
        #expect(!content.contains("PARTIAL"))
    }

    @Test func processToleratesTrailingSilence() async throws {
        // Last segment ends at 8.0 s of a 10 s file: a 2.0 s gap is below
        // the threshold max(2 s, 25% of 10 s = 2.5 s). Trailing silence in a
        // real capture must not be flagged as recognizer truncation.
        let dir = try makeSessionDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let audioURL = try makeSilentAudio(durationSeconds: 10, directory: dir)
        let fake = FakeIndexedSegmentProvider(segments: [
            RawTranscriptSegment(text: "última frase", timestamp: 7.5, duration: 0.5),
        ])
        let service = DetailedTranscriptService(segmentProvider: fake)

        _ = try await service.process(audioURL: audioURL, transcript: "original")

        #expect(service.lastTranscriptPartial == false)
    }

    @Test func coverageIsNotPartialWhenAudioIsUnreadable() {
        // No audio file at all: the sanity check is a no-op and never
        // flags partial — it must not fabricate a completeness verdict.
        let coverage = DetailedTranscriptService.coverage(
            segments: [TranscriptSegment(text: "a", speakerLabel: "Pessoa 1", timestamp: 1.0, duration: 1.0)],
            audioURL: URL(fileURLWithPath: "/nonexistent-session-audio.caf")
        )
        #expect(coverage.isPartial == false)
        #expect(coverage.audioDuration == nil)
    }
}

// MARK: - Fix round 1: RecognitionContinuationBox lock discipline (finding 2)

private final class FakeRetainedTask {}

@Suite struct RecognitionContinuationBoxTests {

    @Test func boxResumesContinuationOnlyOnce() async {
        let box = RecognitionContinuationBox<FakeRetainedTask>()
        var caught: Error?
        do {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<SFSpeechRecognitionResult, Error>) in
                box.resume(cont, throwing: DetailedTranscriptError.noSegmentsRecognized)
                // Double resume must be a no-op; unguarded it would crash
                // the test process with "continuation already resumed".
                box.resume(cont, throwing: DetailedTranscriptError.noSegmentsRecognized)
            }
            Issue.record("Expected the continuation to throw")
        } catch let error as DetailedTranscriptError {
            caught = error
        } catch {
            Issue.record("Unexpected error: \(error)")
        }
        #expect((caught as? DetailedTranscriptError) == DetailedTranscriptError.noSegmentsRecognized)
    }

    @Test func boxRetainsTaskUntilTerminalEventAndNeverResurrects() async {
        let box = RecognitionContinuationBox<FakeRetainedTask>()
        var caught: Error?
        do {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<SFSpeechRecognitionResult, Error>) in
                let task = FakeRetainedTask()
                box.retainTask(task)
                #expect(box.hasRetainedTask)
                box.resume(cont, throwing: DetailedTranscriptError.noSegmentsRecognized) // terminal event
                #expect(!box.hasRetainedTask) // task released at the terminal event
                box.retainTask(task) // after the terminal event: must be a no-op
                #expect(!box.hasRetainedTask) // ...never resurrect retention
            }
            Issue.record("Expected the continuation to throw")
        } catch {
            caught = error
        }
        #expect(caught is DetailedTranscriptError)
    }
}
