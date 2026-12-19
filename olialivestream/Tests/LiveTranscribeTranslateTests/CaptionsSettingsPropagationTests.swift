import Testing
import Combine
import AppKit
@testable import LiveTranscribeTranslate

@Suite @MainActor struct CaptionsSettingsPropagationTests {

    private func makeViewModel(transcription: FakeTranscriptionService? = nil) -> LiveTTViewModel {
        LiveTTViewModel(
            transcriptionService: transcription ?? FakeTranscriptionService(),
            translationService: FakeTranslationService()
        )
    }

    private func trigger(_ item: NSMenuItem?) {
        guard let item, let target = item.target as? NSObject else {
            Issue.record("Menu item has no target action")
            return
        }
        _ = target.perform(item.action, with: item)
    }

    @Test func updateSettingsPublishesToObservers() {
        let viewModel = makeViewModel()
        var observed: [LiveTranslationSettings] = []
        let cancellable = viewModel.$liveTranslationSettings.sink { observed.append($0) }
        defer { cancellable.cancel() }

        viewModel.updateSettings {
            $0.textColor = .yellow
            $0.fontSize = .large
            $0.layout = .separated
            $0.setShowsTranscript(false)
        }

        #expect(observed.count >= 2)
        #expect(observed.last?.textColor == .yellow)
        #expect(observed.last?.fontSize == .large)
        #expect(observed.last?.layout == .separated)
        #expect(observed.last?.showsTranscript == false)
        #expect(observed.last?.showsTranslation == true)
    }

    @Test func layoutCanBeChangedBackAndForth() {
        let viewModel = makeViewModel()
        #expect(viewModel.liveTranslationSettings.layout == .joined)

        viewModel.updateSettings { $0.layout = .separated }
        #expect(viewModel.liveTranslationSettings.layout == .separated)

        viewModel.updateSettings { $0.layout = .joined }
        #expect(viewModel.liveTranslationSettings.layout == .joined)
    }

    @Test func pausingAndResumingTrackRunningCapture() async {
        let transcription = FakeTranscriptionService()
        let viewModel = makeViewModel(transcription: transcription)

        await viewModel.pause()
        #expect(viewModel.isPaused == false)

        await viewModel.start()
        await viewModel.togglePause()
        #expect(viewModel.isPaused == true)
        #expect(transcription.pauseCount == 1)

        await viewModel.togglePause()
        #expect(viewModel.isPaused == false)
        #expect(transcription.resumeCount == 1)

        await viewModel.pause()
        await viewModel.stop()
        #expect(viewModel.isPaused == false)
    }

    @Test func dockMenuHasPauseAndQuit() async {
        let transcription = FakeTranscriptionService()
        let viewModel = makeViewModel(transcription: transcription)
        let controller = CaptionsDockMenuController(viewModel: viewModel)

        let idleMenu = controller.makeMenu()
        let idleTitles = idleMenu.items.map(\.title)
        #expect(idleTitles.contains("Sair"))
        #expect(idleTitles.contains("Pausar"))
        #expect(idleMenu.item(withTitle: "Pausar")?.isEnabled == true)
        let showMenu = idleMenu.item(withTitle: "Exibir")?.submenu
        #expect(showMenu?.item(withTitle: "Transcrição")?.isEnabled == true)
        #expect(showMenu?.item(withTitle: "Tradução")?.isEnabled == true)

        await viewModel.start()
        let runningMenu = controller.makeMenu()
        #expect(runningMenu.item(withTitle: "Pausar")?.isEnabled == true)
        #expect(runningMenu.item(withTitle: "Sair") != nil)

        await viewModel.togglePause()
        let pausedMenu = controller.makeMenu()
        #expect(pausedMenu.item(withTitle: "Pausar")?.state == .on)
        #expect(runningMenu.item(withTitle: "Pausar")?.state == .off)
        await viewModel.stop()
    }

    @Test func dockMenuActionsReachPublishedSettings() {
        let viewModel = makeViewModel()
        let controller = CaptionsDockMenuController(viewModel: viewModel)
        var observed: [LiveTranslationSettings] = []
        let cancellable = viewModel.$liveTranslationSettings.sink { observed.append($0) }
        defer { cancellable.cancel() }

        let menu = controller.makeMenu()
        let layoutMenu = menu.item(withTitle: "Disposição")?.submenu
        trigger(layoutMenu?.item(withTitle: "Separadas"))
        #expect(viewModel.liveTranslationSettings.layout == .separated)

        trigger(menu.item(withTitle: "Cor da fonte")?.submenu?.item(withTitle: "Amarelo"))
        #expect(viewModel.liveTranslationSettings.textColor == .yellow)

        let transparencyMenu = menu.item(withTitle: "Transparência")?.submenu
        #expect(transparencyMenu?.items.count == 11)
        trigger(transparencyMenu?.item(withTitle: "80%"))
        #expect(viewModel.liveTranslationSettings.transparency == 80)

        trigger(menu.item(withTitle: "Opacidade")?.submenu?.item(withTitle: "30%"))
        #expect(viewModel.liveTranslationSettings.opacity == 30)
        #expect(viewModel.liveTranslationSettings.transparency == 70)

        trigger(menu.item(withTitle: "Blur")?.submenu?.item(withTitle: "90%"))
        #expect(viewModel.liveTranslationSettings.blur == 90)

        trigger(menu.item(withTitle: "Exibir")?.submenu?.item(withTitle: "Transcrição"))
        #expect(viewModel.liveTranslationSettings.showsTranscript == false)
        #expect(viewModel.liveTranslationSettings.showsTranslation == true)
        #expect(observed.last?.textColor == .yellow)
        #expect(observed.last?.layout == .separated)
    }
}
