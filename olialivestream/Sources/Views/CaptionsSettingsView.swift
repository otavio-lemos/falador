import SwiftUI

/// Shared options form used by the gear popover in the caption overlay, the
/// main window's settings panel and the app menu's Settings window. The same
/// options also exist in the Dock and menu bar menus.
struct CaptionsSettingsView: View {
    @ObservedObject var viewModel: LiveTTViewModel
    var languagesDisabled = false

    private var settings: LiveTranslationSettings {
        viewModel.liveTranslationSettings
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Exibir").font(.headline)
            Toggle("Transcrição", isOn: Binding(
                get: { settings.showsTranscript },
                set: { shown in viewModel.updateSettings { $0.setShowsTranscript(shown) } }
            ))
            .accessibilityIdentifier("showsTranscriptToggle")
            Toggle("Tradução", isOn: Binding(
                get: { settings.showsTranslation },
                set: { shown in viewModel.updateSettings { $0.setShowsTranslation(shown) } }
            ))
            .accessibilityIdentifier("showsTranslationToggle")

            Picker("Disposição", selection: Binding(
                get: { settings.layout },
                set: { layout in viewModel.updateSettings { $0.layout = layout } }
            )) {
                ForEach(LiveTranslationLayout.allCases, id: \.self) { layout in
                    Text(layout.displayName).tag(layout)
                }
            }
            .pickerStyle(.segmented)

            Divider()

            Text("Idiomas").font(.headline)
            languagePicker(title: "Origem", selection: $viewModel.sourceLanguage)
            languagePicker(title: "Destino", selection: $viewModel.targetLanguage)

            Divider()

            Text("Aparência").font(.headline)
            Picker("Cor da fonte", selection: Binding(
                get: { settings.textColor },
                set: { color in viewModel.updateSettings { $0.textColor = color } }
            )) {
                ForEach(LiveTranslationTextColor.allCases, id: \.self) { color in
                    Text(color.displayName).tag(color)
                }
            }
            .pickerStyle(.menu)

            Picker("Tamanho da fonte", selection: Binding(
                get: { settings.fontSize },
                set: { size in viewModel.updateSettings { $0.fontSize = size } }
            )) {
                ForEach(LiveTranslationFontSize.allCases, id: \.self) { size in
                    Text(size.displayName).tag(size)
                }
            }
            .pickerStyle(.menu)

            Picker("Cor do fundo", selection: Binding(
                get: { settings.backgroundColor },
                set: { color in viewModel.updateSettings { $0.backgroundColor = color } }
            )) {
                ForEach(LiveTranslationBackgroundColor.allCases, id: \.self) { color in
                    Text(color.displayName).tag(color)
                }
            }
            .pickerStyle(.menu)

            percentageSlider(title: "Transparência", value: settings.transparency) { value in
                viewModel.updateSettings { $0.transparency = value }
            }
            percentageSlider(title: "Opacidade", value: settings.opacity) { value in
                viewModel.updateSettings { $0.opacity = value }
            }
            .accessibilityHint("Opacidade e transparência são inversas: 100% opaco = 0% transparente")
            percentageSlider(title: "Blur", value: settings.blur) { value in
                viewModel.updateSettings { $0.blur = value }
            }
        }
    }

    private func percentageSlider(title: String, value: Int, set: @escaping (Int) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(title): \(value)%")
            Slider(
                value: Binding(
                    get: { Double(value) },
                    set: { set(Int($0)) }
                ),
                in: 0...100,
                step: 1
            )
            .accessibilityLabel(title)
        }
    }

    private func languagePicker(title: String, selection: Binding<String>) -> some View {
        Picker(title, selection: selection) {
            ForEach(LanguageCode.supported) { language in
                Text("\(language.name) (\(language.code))").tag(language.code)
            }
        }
        .pickerStyle(.menu)
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(languagesDisabled)
        .accessibilityLabel(title)
    }
}
