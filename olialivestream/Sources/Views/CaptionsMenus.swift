#if os(macOS)
import AppKit
import SwiftUI

/// The same options as the gear popover, presented as the menu bar extra.
struct CaptionsMenuBarMenu: View {
    @ObservedObject var viewModel: LiveTTViewModel

    /// 0-100% in 10% steps, plus the exact slider value when it is between
    /// steps so the checkmark always matches.
    private func percentageOptions(_ current: Int) -> [Int] {
        var options = Array(stride(from: 0, through: 100, by: 10))
        if !options.contains(current) {
            options.append(current)
            options.sort()
        }
        return options
    }

    private func percentagePicker(_ title: String, current: Int, set: @escaping (Int) -> Void) -> some View {
        Picker(title, selection: Binding(get: { current }, set: { set($0) })) {
            ForEach(percentageOptions(current), id: \.self) { percent in
                Text("\(percent)%").tag(percent)
            }
        }
    }

    var body: some View {
        Toggle("Transcrição", isOn: Binding(
            get: { viewModel.liveTranslationSettings.showsTranscript },
            set: { shown in viewModel.updateSettings { $0.setShowsTranscript(shown) } }
        ))

        Toggle("Tradução", isOn: Binding(
            get: { viewModel.liveTranslationSettings.showsTranslation },
            set: { shown in viewModel.updateSettings { $0.setShowsTranslation(shown) } }
        ))

        Divider()

        Picker("Disposição", selection: Binding(
            get: { viewModel.liveTranslationSettings.layout },
            set: { layout in viewModel.updateSettings { $0.layout = layout } }
        )) {
            ForEach(LiveTranslationLayout.allCases, id: \.self) { layout in
                Text(layout.displayName).tag(layout)
            }
        }

        Picker("Idioma de origem", selection: $viewModel.sourceLanguage) {
            ForEach(LanguageCode.supported) { language in
                Text("\(language.name) (\(language.code))").tag(language.code)
            }
        }
        .disabled(viewModel.captureSessionActive)

        Picker("Idioma de destino", selection: $viewModel.targetLanguage) {
            ForEach(LanguageCode.supported) { language in
                Text("\(language.name) (\(language.code))").tag(language.code)
            }
        }
        .disabled(viewModel.captureSessionActive)

        Picker("Cor da fonte", selection: Binding(
            get: { viewModel.liveTranslationSettings.textColor },
            set: { color in viewModel.updateSettings { $0.textColor = color } }
        )) {
            ForEach(LiveTranslationTextColor.allCases, id: \.self) { color in
                Text(color.displayName).tag(color)
            }
        }

        Picker("Tamanho da fonte", selection: Binding(
            get: { viewModel.liveTranslationSettings.fontSize },
            set: { size in viewModel.updateSettings { $0.fontSize = size } }
        )) {
            ForEach(LiveTranslationFontSize.allCases, id: \.self) { size in
                Text(size.displayName).tag(size)
            }
        }

        percentagePicker("Transparência", current: viewModel.liveTranslationSettings.transparency) { percent in
            viewModel.updateSettings { $0.transparency = percent }
        }
        percentagePicker("Opacidade", current: viewModel.liveTranslationSettings.opacity) { percent in
            viewModel.updateSettings { $0.opacity = percent }
        }
        percentagePicker("Blur", current: viewModel.liveTranslationSettings.blur) { percent in
            viewModel.updateSettings { $0.blur = percent }
        }

        Divider()

        Toggle("Pausar", isOn: Binding(
            get: { viewModel.isPaused },
            set: { paused in
                Task {
                    if paused { await viewModel.pause() } else { await viewModel.resume() }
                }
            }
        ))

        Button("Sair") {
            NSApp.terminate(nil)
        }
    }
}

/// Builds the Dock icon's right-click menu with the same options.
@MainActor
final class CaptionsDockMenuController: NSObject {
    private let viewModel: LiveTTViewModel

    init(viewModel: LiveTTViewModel) {
        self.viewModel = viewModel
    }

    func makeMenu() -> NSMenu {
        let settings = viewModel.liveTranslationSettings
        let menu = NSMenu()

        let showMenu = NSMenu()
        showMenu.addItem(option("Transcrição", checked: settings.showsTranscript, action: #selector(toggleTranscript)))
        showMenu.addItem(option("Tradução", checked: settings.showsTranslation, action: #selector(toggleTranslation)))
        menu.addItem(submenu("Exibir", showMenu))

        let layoutMenu = NSMenu()
        for layout in LiveTranslationLayout.allCases {
            let item = option(layout.displayName, checked: settings.layout == layout, action: #selector(selectLayout(_:)))
            item.representedObject = layout.rawValue
            layoutMenu.addItem(item)
        }
        menu.addItem(submenu("Disposição", layoutMenu))

        menu.addItem(languageMenu(title: "Idioma de origem", selected: viewModel.sourceLanguage, action: #selector(selectSource(_:))))
        menu.addItem(languageMenu(title: "Idioma de destino", selected: viewModel.targetLanguage, action: #selector(selectTarget(_:))))

        let colorMenu = NSMenu()
        for color in LiveTranslationTextColor.allCases {
            let item = option(color.displayName, checked: settings.textColor == color, action: #selector(selectTextColor(_:)))
            item.representedObject = color.rawValue
            colorMenu.addItem(item)
        }
        menu.addItem(submenu("Cor da fonte", colorMenu))

        let sizeMenu = NSMenu()
        for size in LiveTranslationFontSize.allCases {
            let item = option(size.displayName, checked: settings.fontSize == size, action: #selector(selectFontSize(_:)))
            item.representedObject = size.rawValue
            sizeMenu.addItem(item)
        }
        menu.addItem(submenu("Tamanho da fonte", sizeMenu))

        // NSMenu has no slider; percentages stand in for the bars.
        menu.addItem(percentageMenu(title: "Transparência", value: settings.transparency, action: #selector(selectTransparency(_:))))
        menu.addItem(percentageMenu(title: "Opacidade", value: settings.opacity, action: #selector(selectOpacity(_:))))
        menu.addItem(percentageMenu(title: "Blur", value: settings.blur, action: #selector(selectBlur(_:))))

        menu.addItem(.separator())
        menu.addItem(option("Pausar", checked: viewModel.isPaused, action: #selector(togglePause)))
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Sair", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        quit.target = NSApp
        menu.addItem(quit)

        return menu
    }

    private func option(_ title: String, checked: Bool, action: Selector, enabled: Bool = true) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        item.state = checked ? .on : .off
        item.isEnabled = enabled
        return item
    }

    private func submenu(_ title: String, _ menu: NSMenu) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.submenu = menu
        return item
    }

    private func percentageMenu(title: String, value: Int, action: Selector) -> NSMenuItem {
        let menu = NSMenu()
        for percent in stride(from: 0, through: 100, by: 10) {
            let item = option("\(percent)%", checked: value == percent, action: action)
            item.representedObject = percent
            menu.addItem(item)
        }
        return submenu(title, menu)
    }

    private func languageMenu(title: String, selected: String, action: Selector) -> NSMenuItem {
        let menu = NSMenu()
        let enabled = !viewModel.captureSessionActive
        for language in LanguageCode.supported {
            let item = option("\(language.name) (\(language.code))", checked: language.code == selected, action: action, enabled: enabled)
            item.representedObject = language.code
            menu.addItem(item)
        }
        return submenu(title, menu)
    }

    @objc private func toggleTranscript() {
        viewModel.updateSettings { $0.setShowsTranscript(!$0.showsTranscript) }
    }

    @objc private func toggleTranslation() {
        viewModel.updateSettings { $0.setShowsTranslation(!$0.showsTranslation) }
    }

    @objc private func selectLayout(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let layout = LiveTranslationLayout(rawValue: raw) else { return }
        viewModel.updateSettings { $0.layout = layout }
    }

    @objc private func selectSource(_ sender: NSMenuItem) {
        guard let code = sender.representedObject as? String else { return }
        viewModel.sourceLanguage = code
    }

    @objc private func selectTarget(_ sender: NSMenuItem) {
        guard let code = sender.representedObject as? String else { return }
        viewModel.targetLanguage = code
    }

    @objc private func selectTextColor(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let color = LiveTranslationTextColor(rawValue: raw) else { return }
        viewModel.updateSettings { $0.textColor = color }
    }

    @objc private func selectFontSize(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let size = LiveTranslationFontSize(rawValue: raw) else { return }
        viewModel.updateSettings { $0.fontSize = size }
    }

    @objc private func selectTransparency(_ sender: NSMenuItem) {
        guard let percent = sender.representedObject as? Int else { return }
        viewModel.updateSettings { $0.transparency = percent }
    }

    @objc private func selectOpacity(_ sender: NSMenuItem) {
        guard let percent = sender.representedObject as? Int else { return }
        viewModel.updateSettings { $0.opacity = percent }
    }

    @objc private func selectBlur(_ sender: NSMenuItem) {
        guard let percent = sender.representedObject as? Int else { return }
        viewModel.updateSettings { $0.blur = percent }
    }

    @objc private func togglePause() {
        Task { await viewModel.togglePause() }
    }
}
#endif
