import Foundation

/// One segment of the post-session detailed transcript.
///
/// The speaker label is provisional ("Pessoa 1" for every segment until
/// Task 5 adds diarization). `timestamp`/`duration` are real values provided
/// by Apple's indexed Speech APIs — never fabricated.
struct TranscriptSegment: Equatable, Sendable {
    let text: String
    let speakerLabel: String
    let timestamp: TimeInterval
    let duration: TimeInterval

    /// Start time formatted as `HH:mm:ss` (hours/minutes/seconds).
    var formattedTimestamp: String { Self.formatClock(time: timestamp) }
    /// Segment duration formatted as `HH:mm:ss`.
    var formattedDuration: String { Self.formatClock(time: duration) }

    /// Formats a time interval as `HH:mm:ss`, flooring to whole seconds.
    /// Non-finite or negative values clamp to `00:00:00`.
    static func formatClock(time: TimeInterval) -> String {
        guard time.isFinite, time >= 0 else { return "00:00:00" }
        let totalSeconds = Int(min(time, TimeInterval(Int.max)))
        let hours = totalSeconds / 3_600
        let minutes = (totalSeconds % 3_600) / 60
        let seconds = totalSeconds % 60
        return String(format: "%02d:%02d:%02d", hours, minutes, seconds)
    }
}
