import SwiftUI
import Translation

struct ContentView: View {
    @StateObject private var viewModel: LiveTTViewModel

    init(viewModel: LiveTTViewModel) {
        _viewModel = StateObject(wrappedValue: viewModel)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                languagePickers
                stateMessage
                Button {
                    Task { await viewModel.toggleCapture() }
                } label: {
                    Label(viewModel.isRunning ? "Parar" : "Iniciar", systemImage: viewModel.isRunning ? "stop.fill" : "mic.fill")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                }
                .buttonStyle(.borderedProminent)
                .tint(viewModel.isRunning ? .red : .accentColor)
                .disabled(isRequestingPermissions)
                textPanel(title: "Transcrição ao vivo", text: viewModel.transcriptText, placeholder: "A fala reconhecida aparecerá aqui.")
                textPanel(title: "Tradução ao vivo", text: viewModel.translatedText, placeholder: "A tradução aparecerá aqui.")
            }
            .padding()
            .navigationTitle("Live Transcribe + Translate")
        }
        .translationTask(viewModel.translationConfiguration) { session in
            await viewModel.runTranslationSession(session)
        }
    }

    private var languagePickers: some View {
        VStack(spacing: 10) {
            languagePicker(title: "Idioma de origem", selection: $viewModel.sourceLanguage)
            languagePicker(title: "Idioma de destino", selection: $viewModel.targetLanguage)
        }
        .disabled(viewModel.isRunning || isRequestingPermissions)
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

    private var isRequestingPermissions: Bool {
        if case .requestingPermissions = viewModel.state { return true }
        return false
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
