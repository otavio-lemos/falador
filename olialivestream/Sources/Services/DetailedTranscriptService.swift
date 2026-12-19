import AVFoundation
import Foundation
import Speech

/// A time-indexed transcription segment as delivered by an indexed Speech
/// API, before mapping to ``TranscriptSegment``. `timestamp`/`duration` are
/// real recognizer-provided values — never fabricated.
struct RawTranscriptSegment: Equatable, Sendable {
    let text: String
    let timestamp: TimeInterval
    let duration: TimeInterval
}

/// Provides time-indexed transcription segments for a saved audio file.
///
/// The production implementation is ``AppleIndexedSegmentProvider``; tests
/// inject fakes.
protocol IndexedSegmentProviding: Sendable {
    func indexedSegments(from audioURL: URL, locale: Locale) async throws -> [RawTranscriptSegment]
}

enum DetailedTranscriptError: LocalizedError, Equatable {
    /// No indexed Speech API could provide real timestamps for this
    /// audio/locale combination.
    case indexedTranscriptionUnavailable(String)
    /// The audio was transcribed but produced zero segments.
    case noSegmentsRecognized

    var errorDescription: String? {
        switch self {
        case .indexedTranscriptionUnavailable(let message):
            "A transcrição indexada com timestamps está indisponível: \(message)"
        case .noSegmentsRecognized:
            "O áudio da sessão não produziu segmentos transcritos; nenhum timestamp foi inventado."
        }
    }
}

/// Result of the duration-based completeness sanity check.
struct TranscriptCoverage: Equatable, Sendable {
    /// True when the last segment ends well before the audio ends — the
    /// signature of a truncated (partial) final result.
    let isPartial: Bool
    /// Audio duration when it could be read from the file, else nil.
    let audioDuration: TimeInterval?
    /// End (timestamp + duration) of the last segment, else nil.
    let lastSegmentEnd: TimeInterval?
}

protocol DetailedTranscribing {
    func process(audioURL: URL, transcript: String) async throws -> [TranscriptSegment]
    @discardableResult
    func save(segments: [TranscriptSegment], audioURL: URL, transcript: String) throws -> URL
}

/// Post-session pipeline: detailed transcript with timestamps from the saved
/// session audio.
///
/// Strictly separate from the live transcription/translation path — nothing
/// here reads from or writes to live capture. Speaker labels start as
/// provisional ("Pessoa 1") and can be refined by the diarization service.
final class DetailedTranscriptService: DetailedTranscribing {
    /// File name of the detailed-transcript artifact saved next to the
    /// session audio. The original `session_transcript.txt` is never
    /// overwritten.
    static let detailedTranscriptFileName = "session_transcript_detailed.txt"
    /// Initial speaker label applied before diarization refines the segments.
    static let provisionalSpeakerLabel = "Pessoa 1"

    /// Whether the most recent `process` call detected a likely-truncated
    /// transcription via the duration-based sanity check. Signal only —
    /// `process` never throws for incompleteness (see `coverage`).
    private(set) var lastTranscriptPartial = false

    private let segmentProvider: any IndexedSegmentProviding
    let locale: Locale

    init(locale: Locale = Locale(identifier: "pt-BR"), segmentProvider: (any IndexedSegmentProviding)? = nil) {
        self.locale = locale
        self.segmentProvider = segmentProvider ?? AppleIndexedSegmentProvider()
    }

    /// Transcribes the saved session audio with Apple's indexed Speech APIs
    /// and returns the detailed transcript segments.
    ///
    /// - Segments keep the recognizer's original order (no re-sorting).
    /// - Each segment carries a provisional speaker label and real
    ///   timestamp/duration values, formattable as `HH:mm:ss`.
    /// - The detailed transcript is saved as a NEW artifact
    ///   (`session_transcript_detailed.txt`) next to the audio file, with the
    ///   original live `transcript` embedded for traceability. The original
    ///   transcript file is never modified.
    /// - After returning, `lastTranscriptPartial` tells whether the
    ///   duration-based sanity check detected a likely-truncated
    ///   transcription; when partial, the artifact carries a WARNING line.
    ///
    /// Throws ``DetailedTranscriptError/indexedTranscriptionUnavailable(_:)``
    /// when no indexed API can provide real timestamps — timestamps are
    /// never fabricated — and ``DetailedTranscriptError/noSegmentsRecognized``
    /// when the audio yields no segments.
    @discardableResult
    func process(audioURL: URL, transcript: String) async throws -> [TranscriptSegment] {
        let rawSegments = try await segmentProvider.indexedSegments(from: audioURL, locale: locale)
        guard !rawSegments.isEmpty else {
            throw DetailedTranscriptError.noSegmentsRecognized
        }
        let segments = rawSegments.map { raw in
            TranscriptSegment(
                text: raw.text,
                speakerLabel: Self.provisionalSpeakerLabel,
                timestamp: raw.timestamp,
                duration: raw.duration
            )
        }
        _ = try save(segments: segments, audioURL: audioURL, transcript: transcript)
        return segments
    }

    /// Saves or updates the detailed-transcript artifact with the supplied
    /// segments. The original live transcript artifact is never modified.
    @discardableResult
    func save(segments: [TranscriptSegment], audioURL: URL, transcript: String) throws -> URL {
        let coverage = Self.coverage(segments: segments, audioURL: audioURL)
        lastTranscriptPartial = coverage.isPartial
        return try saveDetailedTranscript(
            segments: segments,
            originalTranscript: transcript,
            audioURL: audioURL,
            coverage: coverage
        )
    }

    /// Duration-based sanity check comparing the audio duration with the end
    /// of the last segment.
    ///
    /// Returns `isPartial` when the recognizer's coverage ends more than
    /// `max(2 s, 25% of the audio duration)` before the audio ends — the
    /// signature of a truncated final result (e.g. the on-device recognizer
    /// stopping mid-file). The threshold tolerates trailing silence in real
    /// captures, which is why this **signals** (`lastTranscriptPartial` plus
    /// a WARNING line in the artifact) instead of throwing: trailing silence
    /// is indistinguishable from truncation using segment data alone, so
    /// throwing would false-positive on normal sessions. If the audio file
    /// cannot be read, the check is a no-op and never flags partial — no
    /// completeness verdict is fabricated.
    static func coverage(segments: [TranscriptSegment], audioURL: URL) -> TranscriptCoverage {
        guard let audioFile = try? AVAudioFile(forReading: audioURL),
              audioFile.processingFormat.sampleRate > 0 else {
            return TranscriptCoverage(isPartial: false, audioDuration: nil, lastSegmentEnd: nil)
        }
        let audioDuration = Double(audioFile.length) / audioFile.processingFormat.sampleRate
        let lastSegmentEnd = segments.map { $0.timestamp + $0.duration }.max()
        guard let lastSegmentEnd else {
            return TranscriptCoverage(isPartial: false, audioDuration: audioDuration, lastSegmentEnd: nil)
        }
        let gap = audioDuration - lastSegmentEnd
        let threshold = max(2.0, audioDuration * 0.25)
        return TranscriptCoverage(
            isPartial: gap > threshold,
            audioDuration: audioDuration,
            lastSegmentEnd: lastSegmentEnd
        )
    }

    /// Writes the detailed-transcript artifact next to the session audio and
    /// returns its URL. Never touches the original transcript file. When the
    /// coverage check flags a likely-truncated transcription, the artifact
    /// carries a WARNING line so the incompleteness is visible in the saved
    /// artifact itself.
    @discardableResult
    private func saveDetailedTranscript(
        segments: [TranscriptSegment],
        originalTranscript: String,
        audioURL: URL,
        coverage: TranscriptCoverage
    ) throws -> URL {
        let artifactURL = audioURL
            .deletingLastPathComponent()
            .appending(component: Self.detailedTranscriptFileName)
        var lines: [String] = [
            "Detailed transcript — timestamps are provided by the speech recognizer.",
            "Source audio: \(audioURL.lastPathComponent)",
            "Original transcript: \(originalTranscript)",
        ]
        if coverage.isPartial,
           let audioDuration = coverage.audioDuration,
           let lastSegmentEnd = coverage.lastSegmentEnd {
            lines.append(
                "WARNING: transcript may be PARTIAL — the last segment ends at \(TranscriptSegment.formatClock(time: lastSegmentEnd)) but the audio lasts \(TranscriptSegment.formatClock(time: audioDuration)). Re-run the post-session transcription before relying on this transcript."
            )
        }
        lines.append("")
        for segment in segments {
            lines.append(
                "[\(segment.formattedTimestamp)] \(segment.speakerLabel): \(segment.text) [duração \(segment.formattedDuration)]"
            )
        }
        let content = lines.joined(separator: "\n") + "\n"
        try content.write(to: artifactURL, atomically: true, encoding: .utf8)
        return artifactURL
    }
}

/// Production segment provider backed by Apple's indexed Speech APIs.
///
/// Tier priority:
/// 1. `SpeechTranscriber` + `SpeechAnalyzer` (macOS 26/iOS 26+) with the
///    time-indexed preset — each result carries the real time range of the
///    recognized utterance.
/// 2. `SFSpeechURLRecognitionRequest` (available across the whole macOS 15 /
///    iOS 18 deployment range) — `SFTranscriptionSegment.timestamp` and
///    `.duration` are populated for file-based requests.
///
/// When neither tier can run for the given locale, throws
/// ``DetailedTranscriptError/indexedTranscriptionUnavailable(_:)`` — real
/// timestamps are never replaced with fabricated ones.
struct AppleIndexedSegmentProvider: IndexedSegmentProviding {
    /// Forces the URL-request tier, skipping `SpeechTranscriber`. Used to
    /// validate both tiers on systems where both are available.
    let forcesURLRequestFallback: Bool

    init(forcesURLRequestFallback: Bool = false) {
        self.forcesURLRequestFallback = forcesURLRequestFallback
    }

    func indexedSegments(from audioURL: URL, locale: Locale) async throws -> [RawTranscriptSegment] {
        if !forcesURLRequestFallback,
           #available(macOS 26, iOS 26, *),
           SpeechTranscriber.isAvailable {
            if await SpeechTranscriber.supportedLocale(equivalentTo: locale) != nil {
                return try await transcriberSegments(from: audioURL, locale: locale)
            }
        }
        return try await urlRequestSegments(from: audioURL, locale: locale)
    }

    // MARK: - Tier 1: SpeechTranscriber / SpeechAnalyzer (macOS 26, iOS 26+)

    @available(macOS 26, iOS 26, *)
    private func transcriberSegments(from audioURL: URL, locale: Locale) async throws -> [RawTranscriptSegment] {
        let audioFile = try AVAudioFile(forReading: audioURL)
        let transcriber = SpeechTranscriber(locale: locale, preset: .timeIndexedTranscriptionWithAlternatives)
        let analyzer = SpeechAnalyzer(modules: [transcriber])

        // Collect the time-indexed results while the analyzer walks the file.
        // Each result carries the real time range of the recognized utterance.
        async let collected = transcriber.results.reduce(into: [RawTranscriptSegment]()) { partial, result in
            partial.append(RawTranscriptSegment(
                text: String(result.text.characters),
                timestamp: result.range.start.seconds,
                duration: result.range.duration.seconds
            ))
        }

        if let lastSample = try await analyzer.analyzeSequence(from: audioFile) {
            try await analyzer.finalizeAndFinish(through: lastSample)
        } else {
            await analyzer.cancelAndFinishNow()
        }
        return try await collected
    }

    // MARK: - Tier 2: SFSpeechURLRecognitionRequest (macOS 10.15+, iOS 10+)

    private func urlRequestSegments(from audioURL: URL, locale: Locale) async throws -> [RawTranscriptSegment] {
        let speechStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard speechStatus == .authorized else {
            throw DetailedTranscriptError.indexedTranscriptionUnavailable(
                "Permissão de reconhecimento de fala não concedida para \(locale.identifier)."
            )
        }
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
            throw DetailedTranscriptError.indexedTranscriptionUnavailable(
                "Nenhum reconocedor de fala disponível para \(locale.identifier)."
            )
        }
        guard recognizer.supportsOnDeviceRecognition else {
            // Keep the app's on-device-only stance: session audio is never
            // sent to the network.
            throw DetailedTranscriptError.indexedTranscriptionUnavailable(
                "Reconhecimento on-device indisponível para \(locale.identifier)."
            )
        }

        let request = SFSpeechURLRecognitionRequest(url: audioURL)
        request.requiresOnDeviceRecognition = true

        let result: SFSpeechRecognitionResult = try await withCheckedThrowingContinuation { continuation in
            let box = RecognitionContinuationBox<SFSpeechRecognitionTask>()
            let task = recognizer.recognitionTask(with: request) { result, error in
                if let error {
                    box.resume(continuation, throwing: error)
                } else if let result, result.isFinal {
                    box.resume(continuation, returning: result)
                }
            }
            box.retainTask(task) // retain the task until the terminal event
        }
        // SFTranscription.segments are in spoken order; for file-based
        // requests each segment carries the recognizer's real
        // timestamp/duration.
        return result.bestTranscription.segments.map { segment in
            RawTranscriptSegment(
                text: segment.substring,
                timestamp: segment.timestamp,
                duration: segment.duration
            )
        }
    }
}

/// Guards a checked continuation against double-resume: the recognition
/// handler can fire again after a terminal event. Also retains the recognition
/// task until that event so the task is not released mid-flight.
///
/// All mutable state is guarded by `lock` — including the retained task,
/// which is only ever touched through the locked `retainTask` setter, the
/// locked `hasRetainedTask` reader and the locked `resume` methods. The box
/// is generic over the task type so the retention discipline is testable
/// with fake objects.
final class RecognitionContinuationBox<Task: AnyObject> {
    private let lock = NSLock()
    private var resumed = false
    private var retainedTask: Task?

    /// Retains the recognition task until the terminal event. Locked setter:
    /// a no-op after the terminal event, so the retain cycle
    /// (task → handler → box → task) is never resurrected — whether the
    /// terminal event fired before or after this call.
    func retainTask(_ task: Task) {
        lock.lock()
        defer { lock.unlock() }
        guard !resumed else { return }
        retainedTask = task
    }

    /// Whether a task is currently retained. Internal for test observability.
    var hasRetainedTask: Bool {
        lock.lock()
        defer { lock.unlock() }
        return retainedTask != nil
    }

    func resume(
        _ continuation: CheckedContinuation<SFSpeechRecognitionResult, Error>,
        returning result: SFSpeechRecognitionResult
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard !resumed else { return }
        resumed = true
        retainedTask = nil
        continuation.resume(returning: result)
    }

    func resume(
        _ continuation: CheckedContinuation<SFSpeechRecognitionResult, Error>,
        throwing error: Error
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard !resumed else { return }
        resumed = true
        retainedTask = nil
        continuation.resume(throwing: error)
    }
}
