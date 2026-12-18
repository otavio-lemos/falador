import AVFoundation
import Foundation

/// Records the capture session's audio buffers to a CAF file and saves the
/// original transcript, both under Application Support in a session-specific
/// directory (`~/Library/Application Support/Olialivestream/Sessions/<id>/`).
///
/// Threading: `append(_:)` is invoked from the audio engine's real-time tap, so
/// every buffer write is serialized onto a private queue. All mutable state is
/// only touched on that queue (via `sync` for main-thread callers), so the
/// main thread never races the writer.
final class SessionRecorder {
    enum SessionRecorderError: Error {
        case noActiveSession
    }

    private static let audioFileName = "session_audio.caf"
    private static let transcriptFileName = "session_transcript.txt"

    private let fileManager: FileManager
    private let sessionsBaseURL: URL
    private let writeQueue = DispatchQueue(label: "olialivestream.SessionRecorder.write")

    // State below is only accessed on writeQueue.
    private var started = false
    private var sessionDirectoryURL: URL?
    private var audioFile: AVAudioFile?
    private var audioURL: URL?

    /// `sessionsBaseURL` is injectable so unit tests can use a temporary
    /// directory instead of Application Support.
    init(fileManager: FileManager = .default, sessionsBaseURL: URL? = nil) {
        self.fileManager = fileManager
        self.sessionsBaseURL = sessionsBaseURL ?? Self.defaultSessionsBaseURL(fileManager: fileManager)
    }

    var isRecording: Bool {
        writeQueue.sync { started }
    }

    /// Directory of the most recently started session, if any.
    var currentSessionDirectory: URL? {
        writeQueue.sync { sessionDirectoryURL }
    }

    /// Starts a new session: creates a fresh session-specific directory under
    /// the sessions base URL. The audio file itself is created lazily on the
    /// first appended buffer so its format matches the capture format.
    func start() throws {
        let sessionURL = sessionsBaseURL.appending(
            component: Self.makeSessionIdentifier(),
            directoryHint: .isDirectory
        )
        try fileManager.createDirectory(at: sessionURL, withIntermediateDirectories: true)
        writeQueue.sync {
            started = true
            sessionDirectoryURL = sessionURL
            audioURL = nil
        }
    }

    /// Appends one captured buffer to the session audio file.
    /// Safe to call from the audio engine's real-time thread.
    func append(_ buffer: AVAudioPCMBuffer) {
        writeQueue.async { [weak self] in
            guard let self, self.started else { return }
            if self.audioFile == nil {
                guard let sessionURL = self.sessionDirectoryURL else { return }
                let url = sessionURL.appending(component: Self.audioFileName)
                do {
                    self.audioFile = try AVAudioFile(
                        forWriting: url,
                        settings: buffer.format.settings,
                        commonFormat: buffer.format.commonFormat,
                        interleaved: buffer.format.isInterleaved
                    )
                    self.audioURL = url
                } catch {
                    print("SessionRecorder: could not create audio file: \(error.localizedDescription)")
                    return
                }
            }
            if let audioFile = self.audioFile {
                do {
                    try audioFile.write(from: buffer)
                } catch {
                    print("SessionRecorder: could not write buffer: \(error.localizedDescription)")
                }
            }
        }
    }

    /// Stops recording, flushing and closing the audio file. Pending appends
    /// submitted before this call are written first (serial queue).
    func stop() {
        writeQueue.sync {
            started = false
            if let audioFile = self.audioFile {
                audioFile.close()
                self.audioFile = nil
            }
        }
    }

    /// Returns the URL of the recorded audio file, or nil when no buffer was
    /// written during the session.
    func saveAudio() -> URL? {
        writeQueue.sync { audioURL }
    }

    /// Saves the original transcript text into the current session directory
    /// and returns its URL.
    @discardableResult
    func saveTranscript(_ text: String) throws -> URL {
        let url = try writeQueue.sync { () -> URL in
            guard let sessionURL = sessionDirectoryURL else {
                throw SessionRecorderError.noActiveSession
            }
            return sessionURL.appending(component: Self.transcriptFileName)
        }
        try text.write(to: url, atomically: true, encoding: .utf8)
        return url
    }

    private static func defaultSessionsBaseURL(fileManager: FileManager) -> URL {
        let appSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        let fallback = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        return (appSupport ?? fallback)
            .appending(component: "Olialivestream", directoryHint: .isDirectory)
            .appending(component: "Sessions", directoryHint: .isDirectory)
    }

    private static func makeSessionIdentifier() -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd_HH-mm-ss"
        let timestamp = formatter.string(from: Date())
        return "\(timestamp)_\(UUID().uuidString.prefix(8))"
    }
}
