import SwiftUI
import Translation

struct ContentView: View {
    @StateObject private var viewModel: LiveTTViewModel

    init(viewModel: LiveTTViewModel) {
        _viewModel = StateObject(wrappedValue: viewModel)
    }

    var body: some View {
        NavigationStack {
            Group {
                if viewModel.liveTranslationSettings.onlyTranslationDisplay {
                    liveTranslationOnlyView
                } else {
                    fullContentView
                }
            }
            .navigationTitle("Live Transcribe + Translate")
        }
        .translationTask(viewModel.translationConfiguration) { session in
            await viewModel.runTranslationSession(session)
        }
    }

    // MARK: - Only translation display mode

    private var liveTranslationOnlyView: some View {
        VStack(spacing: 16) {
            // Toggle to exit only-translation mode. Deliberately NOT disabled
            // while running: switching it off reveals the Stop controls, the
            // safe direction. (The running + only-translation state is
            // unreachable because the full-mode toggle is locked.)
            Toggle("Somente Translation ao Vivo", isOn: Binding(
                get: { viewModel.liveTranslationSettings.onlyTranslationDisplay },
                set: { viewModel.liveTranslationSettings.onlyTranslationDisplay = $0 }
            ))
            .accessibilityIdentifier("onlyTranslationToggle")

            settingsControls

            LiveTranslationPanel(
                text: viewModel.translatedText,
                settings: viewModel.liveTranslationSettings
            )
        }
        .padding()
        // Fill the content area and anchor the column to the top so that
        // vertical panel resizing grows/shrinks downward only: the panel's
        // top edge stays fixed on screen (no upward expansion). Horizontal
        // centering is preserved (accepted center-anchored resize).
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }

    // MARK: - Full content mode (existing)

    private var fullContentView: some View {
        VStack(spacing: 16) {
            // Toggle to enter only-translation mode. Locked while a capture
            // session is starting or running: switching would hide the Stop
            // controls of an active recording (fix round 1).
            Toggle("Somente Translation ao Vivo", isOn: Binding(
                get: { viewModel.liveTranslationSettings.onlyTranslationDisplay },
                set: { viewModel.liveTranslationSettings.onlyTranslationDisplay = $0 }
            ))
            .disabled(viewModel.captureSessionActive)
            .accessibilityIdentifier("onlyTranslationToggle")

            languagePickers
            stateMessage
            // Item 4: record/save toggle. It only configures the next capture
            // session — it never starts or stops transcription/translation.
            Toggle("Gravar e salvar a sessão", isOn: Binding(
                get: { viewModel.sessionSettings.recordingEnabled },
                set: { viewModel.sessionSettings.recordingEnabled = $0 }
            ))
            .disabled(viewModel.captureSessionActive)
            .accessibilityIdentifier("recordingToggle")
            Button {
                Task { await viewModel.toggleCapture() }
            } label: {
                Label(viewModel.isRunning ? "Parar" : "Iniciar", systemImage: viewModel.isRunning ? "stop.fill" : "mic.fill")
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
            }
            .buttonStyle(.borderedProminent)
            .tint(viewModel.isRunning ? .red : .accentColor)
            .disabled(viewModel.isRequestingPermissions)
            .accessibilityIdentifier("captureButton")
            textPanel(title: "Transcrição ao vivo", text: viewModel.transcriptText, placeholder: "A fala reconhecida aparecerá aqui.")
            textPanel(title: "Tradução ao vivo", text: viewModel.translatedText, placeholder: "A tradução aparecerá aqui.")
        }
        .padding()
    }

    // MARK: - Settings controls

    private var settingsControls: some View {
        Group {
            Picker("Tamanho da fonte", selection: Binding(
                get: { viewModel.liveTranslationSettings.fontSize },
                set: { viewModel.liveTranslationSettings.fontSize = $0 }
            )) {
                ForEach(LiveTranslationFontSize.allCases, id: \.self) { size in
                    Text(size.displayName).tag(size)
                }
            }
            .pickerStyle(.menu)

            Picker("Cor do texto", selection: Binding(
                get: { viewModel.liveTranslationSettings.textColor },
                set: { viewModel.liveTranslationSettings.textColor = $0 }
            )) {
                ForEach(LiveTranslationTextColor.allCases, id: \.self) { color in
                    Text(color.displayName).tag(color)
                }
            }
            .pickerStyle(.menu)

            Picker("Cor do fundo", selection: Binding(
                get: { viewModel.liveTranslationSettings.backgroundColor },
                set: { viewModel.liveTranslationSettings.backgroundColor = $0 }
            )) {
                ForEach(LiveTranslationBackgroundColor.allCases, id: \.self) { color in
                    Text(color.displayName).tag(color)
                }
            }
            .pickerStyle(.menu)

            VStack(alignment: .leading, spacing: 4) {
                Text("Transparência: \(viewModel.liveTranslationSettings.transparency)%")
                Slider(
                    value: Binding(
                        get: { Double(viewModel.liveTranslationSettings.transparency) },
                        set: { viewModel.liveTranslationSettings.transparency = Int($0) }
                    ),
                    in: 0...100,
                    step: 1
                )
            }
        }
    }

    // MARK: - Full mode subviews

    private var languagePickers: some View {
        VStack(spacing: 10) {
            languagePicker(title: "Idioma de origem", selection: $viewModel.sourceLanguage)
            languagePicker(title: "Idioma de destino", selection: $viewModel.targetLanguage)
        }
        .disabled(viewModel.captureSessionActive)
    }

    private func languagePicker(title: String, selection: Binding<String>) -> some View {
        Picker(title, selection: selection) {
            ForEach(LanguageCode.supported) { language in
                Text("\(language.name) (\(language.code))").tag(language.code)
            }
        }
        .pickerStyle(.menu)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityLabel(title)
    }

    private var stateMessage: some View {
        Group {
            switch viewModel.state {
            case .idle:
                Label("Ocioso", systemImage: "circle")
                    .foregroundStyle(.secondary)
            case .requestingPermissions:
                Label("Solicitando permissões…", systemImage: "ellipsis.circle")
                    .foregroundStyle(.secondary)
            case .running:
                Label("Gravando e transcrevendo", systemImage: "waveform")
                    .foregroundStyle(.green)
            case .error(let message):
                Label(message, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func textPanel(title: String, text: String, placeholder: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.headline)
            ScrollView {
                Text(text.isEmpty ? placeholder : text)
                    .foregroundStyle(text.isEmpty ? .secondary : .primary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(12)
            }
            .frame(minHeight: 100, maxHeight: .infinity)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 12))
        }
        .frame(maxHeight: .infinity)
    }
}
