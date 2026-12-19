import SwiftUI

@main
struct LiveTranscribeTranslateApp: App {
    #if os(macOS)
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    #endif

    var body: some Scene {
        WindowGroup {
            #if os(macOS)
            ContentView(viewModel: appDelegate.viewModel)
            #else
            ContentView(
                viewModel: LiveTTViewModel(
                    transcriptionService: SpeechTranscriptionService(),
                    translationService: AppleOnDeviceTranslationService()
                )
            )
            #endif
        }
        #if os(macOS)
        MenuBarExtra("LiveTranscribeTranslate", systemImage: "captions.bubble") {
            CaptionsMenuBarMenu(viewModel: appDelegate.viewModel)
        }
        Settings {
            CaptionsSettingsView(
                viewModel: appDelegate.viewModel,
                languagesDisabled: appDelegate.viewModel.captureSessionActive
            )
                .padding()
                .frame(width: 340)
        }
        #endif
    }
}

#if os(macOS)
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let viewModel = LiveTTViewModel(
        transcriptionService: SpeechTranscriptionService(),
        translationService: AppleOnDeviceTranslationService()
    )
    private lazy var dockMenuController = CaptionsDockMenuController(viewModel: viewModel)

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        dockMenuController.makeMenu()
    }
}
#endif
