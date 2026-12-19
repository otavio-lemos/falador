import Testing
import AVFoundation
import Translation
@testable import LiveTranscribeTranslate

// MARK: - Fakes

@MainActor
final class FakeTranscriptionService: TranscriptionService {
    var startedLanguageCode: String?
    var bufferHandler: ((AVAudioPCMBuffer) -> Void)?

    func startTranscribing(
        languageCode: String,
        bufferHandler: ((AVAudioPCMBuffer) -> Void)?,
        onUpdate: @escaping @MainActor (String) -> Void,
        onFailure: @escaping @MainActor (String) -> Void
    ) async throws {
        startedLanguageCode = languageCode
        self.bufferHandler = bufferHandler
        onUpdate("Hello world")
    }

    /// Simulates the audio engine tap delivering a buffer to the recorder.
    func emitFakeBuffer(_ buffer: AVAudioPCMBuffer) {
        bufferHandler?(buffer)
    }

    var pauseCount = 0
    var resumeCount = 0

    func pause() async {
        pauseCount += 1
    }

    func resume() async throws {
        resumeCount += 1
    }

    func stop() async {}
}

@MainActor
final class FakeTranslationService: TranslationService {
    func translateLiveChunk(
        _ text: String,
        from source: String,
        to target: String,
        using session: TranslationSession
    ) async throws -> String {
        text
    }
}

/// Fake whose startTranscribing suspends until released, so tests can observe
/// the .requestingPermissions state mid-start.
@MainActor
final class SlowFakeTranscriptionService: TranscriptionService {
    var startEnteredContinuation: CheckedContinuation<Void, Never>?
    private var releaseContinuation: CheckedContinuation<Void, Never>?

    func startTranscribing(
        languageCode: String,
        bufferHandler: ((AVAudioPCMBuffer) -> Void)?,
        onUpdate: @escaping @MainActor (String) -> Void,
        onFailure: @escaping @MainActor (String) -> Void
    ) async throws {
        startEnteredContinuation?.resume()
        startEnteredContinuation = nil
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            releaseContinuation = cont
        }
        onUpdate("Hello world")
    }

    func releaseStart() {
        releaseContinuation?.resume()
        releaseContinuation = nil
    }

    func pause() async {}
    func resume() async throws {}
    func stop() async {}
}

// MARK: - Helpers

private func makeTempBaseURL() -> URL {
    FileManager.default.temporaryDirectory
        .appending(component: "SessionRecorderTests-\(UUID().uuidString)", directoryHint: .isDirectory)
}

private func listDirectory(_ url: URL) -> [URL] {
    (try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)) ?? []
}

/// Builds a fake PCM buffer with a non-zero pattern so the written file has
/// real content. No microphone required.
private func makeFakeBuffer(frameCount: AVAudioFrameCount = 1_024) -> AVAudioPCMBuffer? {
    guard let format = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 44_100,
        channels: 1,
        interleaved: true
    ) else { return nil }
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else { return nil }
    buffer.frameLength = frameCount
    guard let channelData = buffer.int16ChannelData else { return nil }
    let firstChannel = channelData[0]
    for i in 0..<Int(frameCount) {
        firstChannel[i] = Int16(i % 200)
    }
    return buffer
}

// MARK: - SessionRecorder unit tests (fake buffers, temp directory)

@Suite struct SessionRecorderTests {

    @Test func recorderWithoutStartCreatesNoFiles() {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let recorder = SessionRecorder(sessionsBaseURL: baseURL)

        #expect(recorder.isRecording == false)
        #expect(recorder.currentSessionDirectory == nil)
        #expect(recorder.saveAudio() == nil)
        #expect(throws: SessionRecorder.SessionRecorderError.noActiveSession) {
            try recorder.saveTranscript("text")
        }
        #expect(listDirectory(baseURL).isEmpty)
    }

    @Test func startCreatesSessionSpecificDirectory() throws {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let recorder = SessionRecorder(sessionsBaseURL: baseURL)

        try recorder.start()

        #expect(recorder.isRecording == true)
        guard let sessionURL = recorder.currentSessionDirectory else {
            Issue.record("Expected a session directory after start()")
            return
        }
        var isDirectory: ObjCBool = false
        #expect(FileManager.default.fileExists(atPath: sessionURL.path, isDirectory: &isDirectory))
        #expect(isDirectory.boolValue)
        #expect(sessionURL.deletingLastPathComponent() == baseURL)
    }

    @Test func eachStartCreatesANewSessionDirectory() throws {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let recorder = SessionRecorder(sessionsBaseURL: baseURL)

        try recorder.start()
        let first = recorder.currentSessionDirectory
        recorder.stop()
        try recorder.start()
        let second = recorder.currentSessionDirectory

        #expect(first != nil)
        #expect(second != nil)
        #expect(first != second)
    }

    @Test func appendedBuffersAreSavedAsAudioFile() throws {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let recorder = SessionRecorder(sessionsBaseURL: baseURL)
        try recorder.start()

        guard let buffer = makeFakeBuffer() else {
            Issue.record("Could not create fake buffer")
            return
        }
        recorder.append(buffer)
        recorder.append(buffer)
        recorder.stop()

        #expect(recorder.isRecording == false)
        guard let audioURL = recorder.saveAudio() else {
            Issue.record("Expected an audio URL after appending buffers")
            return
        }
        #expect(FileManager.default.fileExists(atPath: audioURL.path))
        let attributes = try FileManager.default.attributesOfItem(atPath: audioURL.path)
        #expect((attributes[.size] as? NSNumber)?.intValue ?? 0 > 44)
    }

    @Test func saveTranscriptWritesOriginalText() throws {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let recorder = SessionRecorder(sessionsBaseURL: baseURL)
        try recorder.start()

        let url = try recorder.saveTranscript("Hello world")

        #expect(FileManager.default.fileExists(atPath: url.path))
        let content = try String(contentsOf: url, encoding: .utf8)
        #expect(content == "Hello world")
        #expect(url.deletingLastPathComponent() == recorder.currentSessionDirectory)
    }
}

// MARK: - ViewModel integration tests (toggle behavior)

@Suite @MainActor struct SessionRecordingToggleTests {

    @Test func recordingDisabledDoesNotCreateFiles() async {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let transcription = FakeTranscriptionService()
        let viewModel = LiveTTViewModel(
            transcriptionService: transcription,
            translationService: FakeTranslationService(),
            sessionRecorder: SessionRecorder(sessionsBaseURL: baseURL)
        )
        viewModel.sessionSettings.recordingEnabled = false

        await viewModel.start()
        #expect(viewModel.isRunning)
        #expect(transcription.bufferHandler == nil)
        await viewModel.stop()

        #expect(viewModel.lastRecording == nil)
        #expect(listDirectory(baseURL).isEmpty)
    }

    @Test func recordingEnabledSavesAudioAndTranscriptWhenCaptureStops() async {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let transcription = FakeTranscriptionService()
        let viewModel = LiveTTViewModel(
            transcriptionService: transcription,
            translationService: FakeTranslationService(),
            sessionRecorder: SessionRecorder(sessionsBaseURL: baseURL)
        )
        viewModel.sessionSettings.recordingEnabled = true

        await viewModel.start()
        #expect(viewModel.isRunning)
        #expect(transcription.bufferHandler != nil)

        guard let buffer = makeFakeBuffer() else {
            Issue.record("Could not create fake buffer")
            return
        }
        transcription.emitFakeBuffer(buffer)
        await viewModel.stop()

        guard let result = viewModel.lastRecording,
              let audioURL = result.audioURL,
              let transcriptURL = result.transcriptURL else {
            Issue.record("Expected saved audio and transcript URLs, got \(String(describing: viewModel.lastRecording))")
            return
        }
        #expect(FileManager.default.fileExists(atPath: audioURL.path))
        #expect(FileManager.default.fileExists(atPath: transcriptURL.path))
        let transcript = try? String(contentsOf: transcriptURL, encoding: .utf8)
        #expect(transcript == "Hello world")
        // Both artifacts live in the same session-specific directory under the base.
        #expect(audioURL.deletingLastPathComponent() == transcriptURL.deletingLastPathComponent())
        #expect(audioURL.deletingLastPathComponent().deletingLastPathComponent() == baseURL)
    }

    @Test func togglingSettingDoesNotStartOrStopCaptureByItself() async {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let viewModel = LiveTTViewModel(
            transcriptionService: FakeTranscriptionService(),
            translationService: FakeTranslationService(),
            sessionRecorder: SessionRecorder(sessionsBaseURL: baseURL)
        )

        #expect(viewModel.isRunning == false)
        viewModel.sessionSettings.recordingEnabled = true
        #expect(viewModel.isRunning == false)
        viewModel.sessionSettings.recordingEnabled = false
        #expect(viewModel.isRunning == false)
        #expect(viewModel.state == .idle)
    }
}

// MARK: - Capture-controls lock (fix round 1: only-translation toggle)

@Suite @MainActor struct CaptureControlsLockTests {

    @Test func captureSessionActiveIsFalseWhenIdle() {
        let viewModel = LiveTTViewModel(
            transcriptionService: FakeTranscriptionService(),
            translationService: FakeTranslationService(),
            sessionRecorder: SessionRecorder(sessionsBaseURL: makeTempBaseURL())
        )

        #expect(viewModel.isRunning == false)
        #expect(viewModel.isRequestingPermissions == false)
        #expect(viewModel.captureSessionActive == false)
    }

    @Test func captureSessionActiveLocksControlsWhileStartingAndRunning() async {
        let baseURL = makeTempBaseURL()
        defer { try? FileManager.default.removeItem(at: baseURL) }
        let service = SlowFakeTranscriptionService()
        let viewModel = LiveTTViewModel(
            transcriptionService: service,
            translationService: FakeTranslationService(),
            sessionRecorder: SessionRecorder(sessionsBaseURL: baseURL)
        )

        let startTask = Task { await viewModel.start() }

        // Suspend until the fake service is inside startTranscribing: by then
        // the view model must already be requesting permissions.
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            service.startEnteredContinuation = cont
        }
        #expect(viewModel.state == .requestingPermissions)
        #expect(viewModel.isRequestingPermissions == true)
        #expect(viewModel.captureSessionActive == true)

        service.releaseStart()
        await startTask.value
        #expect(viewModel.state == .running)
        #expect(viewModel.captureSessionActive == true)

        await viewModel.stop()
        #expect(viewModel.state == .idle)
        #expect(viewModel.captureSessionActive == false)
    }
}
