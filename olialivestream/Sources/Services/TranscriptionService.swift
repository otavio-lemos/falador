import AVFoundation
import Foundation
import Speech

/// Captures microphone audio and emits the recognizer's latest full transcript.
///
/// `bufferHandler`, when provided, receives every buffer from the same input
/// tap that feeds the recognizer — no second tap is installed on bus 0. It is
/// invoked on the audio engine's real-time thread and must be thread-safe.
@MainActor
protocol TranscriptionService: AnyObject {
    func startTranscribing(
        languageCode: String,
        bufferHandler: ((AVAudioPCMBuffer) -> Void)?,
        onUpdate: @escaping @MainActor (String) -> Void,
        onFailure: @escaping @MainActor (String) -> Void
    ) async throws
    func stop() async
    /// Stops capturing audio without ending the recognition session, so a
    /// later `resume()` continues the same transcript.
    func pause() async
    func resume() async throws
}

@MainActor
final class SpeechTranscriptionService: TranscriptionService {
    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var isTapInstalled = false
    private var recognitionGeneration = 0
    private var bufferHandler: ((AVAudioPCMBuffer) -> Void)?

    func startTranscribing(
        languageCode: String,
        bufferHandler: ((AVAudioPCMBuffer) -> Void)?,
        onUpdate: @escaping @MainActor (String) -> Void,
        onFailure: @escaping @MainActor (String) -> Void
    ) async throws {
        guard audioEngine.isRunning == false else { return }

        try await requestPermissions()

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: languageCode)) else {
            throw TranscriptionError.languageUnsupported(languageCode)
        }
        guard recognizer.isAvailable else {
            throw TranscriptionError.recognizerUnavailable
        }
        guard recognizer.supportsOnDeviceRecognition else {
            throw TranscriptionError.onDeviceRecognitionUnavailable(languageCode)
        }

        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        #endif

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        recognitionRequest = request
        self.bufferHandler = bufferHandler

        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw TranscriptionError.microphoneUnavailable
        }

        inputNode.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in
            request.append(buffer)
            bufferHandler?(buffer)
        }
        isTapInstalled = true
        audioEngine.prepare()

        do {
            try audioEngine.start()
        } catch {
            await stop()
            throw TranscriptionError.audioStartFailed(error.localizedDescription)
        }

        recognitionGeneration += 1
        let activeGeneration = recognitionGeneration
        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            if let result {
                let text = result.bestTranscription.formattedString
                Task { @MainActor [weak self] in
                    guard self?.recognitionGeneration == activeGeneration else { return }
                    onUpdate(text)
                }
            }
            if let error {
                let message = error.localizedDescription
                Task { @MainActor [weak self] in
                    guard let self, self.recognitionGeneration == activeGeneration else { return }
                    await self.stop()
                    onFailure(message)
                }
            }
        }
    }

    func pause() async {
        guard audioEngine.isRunning else { return }
        audioEngine.stop()
        if isTapInstalled {
            audioEngine.inputNode.removeTap(onBus: 0)
            isTapInstalled = false
        }
    }

    func resume() async throws {
        guard let request = recognitionRequest, isTapInstalled == false else { return }
        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw TranscriptionError.microphoneUnavailable
        }
        let handler = bufferHandler
        inputNode.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in
            request.append(buffer)
            handler?(buffer)
        }
        isTapInstalled = true
        audioEngine.prepare()
        do {
            try audioEngine.start()
        } catch {
            await pause()
            throw TranscriptionError.audioStartFailed(error.localizedDescription)
        }
    }

    func stop() async {
        recognitionGeneration += 1
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        if isTapInstalled {
            audioEngine.inputNode.removeTap(onBus: 0)
            isTapInstalled = false
        }
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionRequest = nil
        recognitionTask = nil
        bufferHandler = nil
        #if os(iOS)
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            print("Could not deactivate audio session: \(error.localizedDescription)")
        }
        #endif
    }

    private func requestPermissions() async throws {
        let speechStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard speechStatus == .authorized else {
            throw TranscriptionError.speechPermissionDenied
        }

        let microphoneAllowed = await withCheckedContinuation { continuation in
            AVCaptureDevice.requestAccess(for: .audio) { allowed in
                continuation.resume(returning: allowed)
            }
        }
        guard microphoneAllowed else {
            throw TranscriptionError.microphonePermissionDenied
        }
    }
}

private enum TranscriptionError: LocalizedError {
    case speechPermissionDenied
    case microphonePermissionDenied
    case languageUnsupported(String)
    case recognizerUnavailable
    case onDeviceRecognitionUnavailable(String)
    case microphoneUnavailable
    case audioStartFailed(String)

    var errorDescription: String? {
        switch self {
        case .speechPermissionDenied:
            "Permita o reconhecimento de fala nos Ajustes para continuar."
        case .microphonePermissionDenied:
            "Permita o acesso ao microfone nos Ajustes para continuar."
        case .languageUnsupported(let code):
            "O idioma de transcrição \(code) não está disponível neste dispositivo."
        case .recognizerUnavailable:
            "O reconhecimento de fala está indisponível no momento. Verifique se há um modelo local instalado."
        case .onDeviceRecognitionUnavailable(let code):
            "Não há reconhecimento local disponível para \(code) neste dispositivo. Nenhum áudio será enviado pela rede."
        case .microphoneUnavailable:
            "Não foi possível acessar uma entrada de microfone. Teste em um iPhone ou iPad real."
        case .audioStartFailed(let message):
            "Não foi possível iniciar o áudio: \(message)"
        }
    }
}
