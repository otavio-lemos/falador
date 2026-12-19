import Foundation

/// One speaker turn produced by a ``SpeakerDiarizing`` adapter: which
/// anonymous speaker spoke during which time range of the saved audio.
///
/// `startTime`/`endTime` are seconds from the beginning of the audio file,
/// as reported by the diarization adapter. `speakerID` is an opaque,
/// adapter-chosen identifier that is stable within one identification pass —
/// the same speaker always receives the same `speakerID`.
struct SpeakerTurn: Equatable, Sendable {
    let startTime: TimeInterval
    let endTime: TimeInterval
    let speakerID: String
}

/// Injectable speaker-diarization adapter.
///
/// The production adapter is ``FluidAudioSpeakerDiarizer`` (Task 5, Step 4):
/// an on-device offline batch pipeline over the saved session audio. Tests
/// inject fakes. The adapter receives the transcript `segments` for context;
/// alignment of its time-based turns to the transcript segments happens in
/// ``SpeakerDiarizationService/identify(segments:audioURL:)`` by timestamp
/// overlap.
protocol SpeakerDiarizing: Sendable {
    /// Analyzes the saved audio at `audioURL` (never uploaded — on-device
    /// inference only) and returns the speaker turns it contains.
    func identifySpeakers(in segments: [TranscriptSegment], audioURL: URL) async throws -> [SpeakerTurn]
}

/// Post-session speaker diarization: aligns the time-based speaker turns from
/// a ``SpeakerDiarizing`` adapter to the transcript segments by timestamp
/// overlap and maps anonymous speaker identifiers to consistent user-facing
/// labels ("Pessoa 1", "Pessoa 2", ...).
///
/// Label rules:
/// - Each segment is aligned to the turn with the **largest timestamp
///   overlap** with the segment's `[timestamp, timestamp + duration]` range.
/// - Labels are assigned in order of first appearance: the first distinct
///   speaker finds becomes "Pessoa 1", the next "Pessoa 2", etc.
/// - A speaker keeps the same label for every segment they speak, including
///   non-contiguous turns.
/// - `text`, `timestamp` and `duration` are preserved untouched, and the
///   segment order is preserved.
/// - A segment with no overlapping turn keeps its original (provisional)
///   label — the service never invents a speaker.
struct SpeakerDiarizationService {
    /// Prefix of the user-facing speaker labels.
    static let labelPrefix = "Pessoa"

    private let diarizer: any SpeakerDiarizing

    init(diarizer: any SpeakerDiarizing) {
        self.diarizer = diarizer
    }

    /// Identifies speakers in `segments` using the saved audio at `audioURL`
    /// and returns the same segments with consistent "Pessoa N" labels.
    ///
    /// Each segment is aligned to the adapter turn with the largest timestamp
    /// overlap with the segment's `[timestamp, timestamp + duration]` range
    /// (ties keep the earliest turn in the adapter's response). Segments with
    /// no positive overlap keep their original label. Errors from the
    /// diarization adapter propagate unchanged.
    func identify(segments: [TranscriptSegment], audioURL: URL) async throws -> [TranscriptSegment] {
        let turns = try await diarizer.identifySpeakers(in: segments, audioURL: audioURL)
        var labelBySpeakerID: [String: String] = [:]
        var identified: [TranscriptSegment] = []
        identified.reserveCapacity(segments.count)
        for segment in segments {
            let segmentStart = segment.timestamp
            let segmentEnd = segment.timestamp + segment.duration
            var bestSpeakerID: String?
            var bestOverlap: TimeInterval = 0
            for turn in turns {
                let overlap = min(segmentEnd, turn.endTime) - max(segmentStart, turn.startTime)
                if overlap > bestOverlap {
                    bestOverlap = overlap
                    bestSpeakerID = turn.speakerID
                }
            }
            guard let speakerID = bestSpeakerID else {
                identified.append(segment) // no overlapping turn: keep the provisional label
                continue
            }
            let label: String
            if let existing = labelBySpeakerID[speakerID] {
                label = existing
            } else {
                label = "\(Self.labelPrefix) \(labelBySpeakerID.count + 1)"
                labelBySpeakerID[speakerID] = label
            }
            identified.append(TranscriptSegment(
                text: segment.text,
                speakerLabel: label,
                timestamp: segment.timestamp,
                duration: segment.duration
            ))
        }
        return identified
    }
}
