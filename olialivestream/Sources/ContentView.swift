import SwiftUI
import Translation

struct ContentView: View {
    @StateObject private var viewModel: LiveTTViewModel
    @State private var settingsExpanded = true
    #if os(macOS)
    @State private var floatingWindowManager: FloatingTranslationWindowManager?
    #endif

    init(viewModel: LiveTTViewModel) {
        _viewModel = StateObject(wrappedValue: viewModel)
    }

    var body: some View {
        NavigationStack {
            fullContentView
                .navigationTitle("Live Transcribe + Translate")
                .toolbar {
                    LiveTranslationModeMenu(
                        displayMode: Binding(
                            get: { viewModel.liveTranslationSettings.displayMode },
                            set: { viewModel.liveTranslationSettings.displayMode = $0 }
                        )
                    )
                }
        }
        .translationTask(viewModel.translationConfiguration) { session in
            await viewModel.runTranslationSession(session)
        }
        .onAppear {
            #if os(macOS)
            if floatingWindowManager == nil {
                floatingWindowManager = FloatingTranslationWindowManager(viewModel: viewModel)
            }
            #endif
        }
    }

    // MARK: - Full content mode (existing)

    private var fullContentView: some View {
        VStack(spacing: 12) {
            settingsPanel
            captureControls
            stateMessage
            LiveTranslationPanel(viewModel: viewModel)
                .frame(maxHeight: .infinity)
            if viewModel.isPostSessionUnlocked {
                postSessionView
            }
        }
        .padding()
    }

    // MARK: - Settings panel

    private var settingsPanel: some View {
        DisclosureGroup(isExpanded: $settingsExpanded) {
            // Display-only: unchecking a line hides it; the translation
            // pipeline keeps running.
            CaptionsSettingsView(
                viewModel: viewModel,
                languagesDisabled: viewModel.captureSessionActive
            )
            .padding(.top, 8)
        } label: {
            Label("Ajustes", systemImage: "slider.horizontal.3").font(.headline)
        }
    }

    private var captureControls: some View {
        HStack(spacing: 12) {
            // Item 4: record/save toggle. It only configures the next capture
            // session — it never starts or stops transcription/translation.
            Toggle("Gravar e salvar a sessão", isOn: Binding(
                get: { viewModel.sessionSettings.recordingEnabled },
                set: { viewModel.sessionSettings.recordingEnabled = $0 }
            ))
            .disabled(viewModel.captureSessionActive)
            .accessibilityIdentifier("recordingToggle")

            Spacer()

            Button {
                Task { await viewModel.toggleCapture() }
            } label: {
                Label(viewModel.isRunning ? "Parar" : "Iniciar", systemImage: viewModel.isRunning ? "stop.fill" : "mic.fill")
                    .padding(.horizontal, 8)
            }
            .buttonStyle(.borderedProminent)
            .tint(viewModel.isRunning ? .red : .accentColor)
            .disabled(viewModel.isRequestingPermissions)
            .accessibilityIdentifier("captureButton")
        }
    }

    // MARK: - Post-session detailed transcript, speakers and summary

    private var postSessionView: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Pós-sessão").font(.headline)
            if !viewModel.hasDetailedTranscript {
                Button("Gerar transcrição detalhada") {
                    Task { await viewModel.generateDetailedTranscript() }
                }
                .disabled(!viewModel.canGenerateDetailedTranscript)
                .accessibilityIdentifier("detailedTranscriptButton")
                if viewModel.isProcessingDetailedTranscript {
                    ProgressView("Gerando transcrição detalhada…")
                }
            } else {
                compactTextPanel(
                    title: "Item 5 - Transcrição detalhada",
                    text: viewModel.detailedTranscriptDisplayText,
                    placeholder: "Nenhum segmento detalhado."
                )
                Button("Identificar falantes") {
                    Task { await viewModel.identifySpeakersInRecording() }
                }
                .disabled(!viewModel.canIdentifySpeakers)
                .accessibilityIdentifier("identifySpeakersButton")
                Button("Gerar resumo (Item 6)") {
                    Task { await viewModel.generateSessionSummary() }
                }
                .disabled(!viewModel.canGenerateSummary)
                .accessibilityIdentifier("sessionSummaryButton")
                if viewModel.isIdentifyingSpeakers {
                    ProgressView("Identificando falantes…")
                }
                if viewModel.isGeneratingSummary {
                    ProgressView("Gerando resumo…")
                }
                if viewModel.sessionSummary != nil {
                    compactTextPanel(
                        title: "Item 6 - Resumo da reunião",
                        text: viewModel.sessionSummaryDisplayText,
                        placeholder: ""
                    )
                }
            }
            if let postSessionError = viewModel.postSessionError {
                Text(postSessionError)
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding()
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 12))
    }

    private func compactTextPanel(title: String, text: String, placeholder: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.subheadline).fontWeight(.semibold)
            ScrollView {
                Text(text.isEmpty ? placeholder : text)
                    .foregroundStyle(text.isEmpty ? .secondary : .primary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(height: 140)
        }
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
                Label(viewModel.isPaused ? "Pausado" : "Gravando e transcrevendo", systemImage: "waveform")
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
}
