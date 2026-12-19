import Foundation

/// One diarization decision produced by a ``SpeakerDiarizing`` adapter:
/// which anonymous speaker spoke which segment.
///
/// `segmentIndex` refers to the position of the segment in the input array
/// passed to ``SpeakerDiarizing/identifySpeakers(in:)``; `speakerID` is an
/// opaque, adapter-chosen identifier that is stable within one identification
/// pass — the same speaker always receives the same `speakerID`.
struct SpeakerTurn: Equatable, Sendable {
    let segmentIndex: Int
    let speakerID: Int
}

/// Injectable speaker-diarization adapter.
///
/// The production adapter is **gated on explicit user approval** (Task 5,
/// Step 4): no on-device diarization API exists in the installed Apple SDKs
/// and no third-party dependency may be added without approval. Tests inject
/// fakes; `DetailedTranscriptService` keeps assigning the provisional
/// "Pessoa 1" label until a real adapter is approved and wired in.
protocol SpeakerDiarizing: Sendable {
    /// Analyzes the segments (in spoken order, with real timestamps) and
    /// returns the speaker turns to identify.
    func identifySpeakers(in segments: [TranscriptSegment]) async -> [SpeakerTurn]
}

/// Post-session speaker diarization: maps anonymous speaker identifiers from
/// a ``SpeakerDiarizing`` adapter to consistent user-facing labels
/// ("Pessoa 1", "Pessoa 2", ...).
///
/// Label rules:
/// - Labels are assigned in order of first appearance: the first speaker to
///   speak becomes "Pessoa 1", the next distinct speaker "Pessoa 2", etc.
/// - A speaker keeps the same label for every segment they speak, including
///   non-contiguous turns.
/// - `text`, `timestamp` and `duration` are preserved untouched, and the
///   segment order is preserved.
/// - A segment with no turn in the adapter's response keeps its original
///   (provisional) label — the service never invents a speaker.
struct SpeakerDiarizationService {
    /// Prefix of the user-facing speaker labels.
    static let labelPrefix = "Pessoa"

    private let diarizer: any SpeakerDiarizing

    init(diarizer: any SpeakerDiarizing) {
        self.diarizer = diarizer
    }

    /// Identifies speakers in `segments` and returns the same segments with
    /// consistent "Pessoa N" labels.
    ///
    /// Labels are assigned in order of first appearance: the first distinct
    /// `speakerID` finds becomes "Pessoa 1", the next "Pessoa 2", etc. A
    /// speaker keeps the same label across all of their turns. Segments
    /// without a turn keep their original label. When the adapter reports
    /// more than one turn for the same segment, the last one wins.
    func identify(segments: [TranscriptSegment]) async -> [TranscriptSegment] {
        let turns = await diarizer.identifySpeakers(in: segments)
        var speakerIDByIndex: [Int: Int] = [:]
        for turn in turns {
            speakerIDByIndex[turn.segmentIndex] = turn.speakerID
        }
        var labelBySpeakerID: [Int: String] = [:]
        var identified: [TranscriptSegment] = []
        identified.reserveCapacity(segments.count)
        for (index, segment) in segments.enumerated() {
            guard let speakerID = speakerIDByIndex[index] else {
                identified.append(segment) // no turn: keep the provisional label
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
