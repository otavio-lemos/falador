import SwiftUI
#if os(macOS)
import AppKit
#endif

@main
struct LiveTranscribeTranslateApp: App {
    #if os(macOS)
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    #endif

    var body: some Scene {
        #if os(macOS)
        // Single main window: reopening from the Dock never spawns duplicates.
        Window("LiveTranscribeTranslate", id: "main") {
            ContentView(viewModel: appDelegate.viewModel)
        }
        #else
        WindowGroup {
            ContentView(
                viewModel: LiveTTViewModel(
                    transcriptionService: SpeechTranscriptionService(),
                    translationService: AppleOnDeviceTranslationService()
                )
            )
        }
        #endif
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
    /// App-wide overlay: owned here (not by ContentView) so closing and
    /// reopening the main window never creates a second set of caption panels.
    private var overlayManager: FloatingTranslationWindowManager?

    func applicationDidFinishLaunching(_ notification: Notification) {
        overlayManager = FloatingTranslationWindowManager(viewModel: viewModel)
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        dockMenuController.makeMenu()
    }

    var applicationShouldTerminateAfterLastWindowClosed: Bool { false }
}
#endif
