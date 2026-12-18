import Foundation

/// Item 4 settings: whether the session should be recorded and saved.
///
/// This is a user-facing enable/disable toggle only. It does not start or stop
/// transcription or translation by itself; the capture button owns the session
/// lifecycle. When `recordingEnabled` is false, no audio or transcript files
/// are created and the detailed-transcript/summary items (5/6) stay locked.
struct SessionSettings: Equatable, Sendable {
    var recordingEnabled: Bool

    init(recordingEnabled: Bool = false) {
        self.recordingEnabled = recordingEnabled
    }
}

/// URLs of the artifacts saved for one recorded capture session.
///
/// Both values are nil when recording was disabled for the session, which is
/// how the UI keeps items 5/6 locked.
struct SessionRecordingResult: Equatable, Sendable {
    var audioURL: URL?
    var transcriptURL: URL?

    init(audioURL: URL? = nil, transcriptURL: URL? = nil) {
        self.audioURL = audioURL
        self.transcriptURL = transcriptURL
    }

    var isEmpty: Bool {
        audioURL == nil && transcriptURL == nil
    }
}
