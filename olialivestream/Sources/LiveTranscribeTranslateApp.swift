import SwiftUI
#if os(macOS)
import AppKit
import Combine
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
    private var baseDockIcon: NSImage?
    private var dockIconCancellable: AnyCancellable?

    func applicationDidFinishLaunching(_ notification: Notification) {
        overlayManager = FloatingTranslationWindowManager(viewModel: viewModel)
        baseDockIcon = NSApp.applicationIconImage
        dockIconCancellable = viewModel.$isPaused
            .receive(on: DispatchQueue.main)
            .sink { [weak self] paused in
                self?.updateDockIcon(paused: paused)
            }
    }

    private func updateDockIcon(paused: Bool) {
        guard let baseDockIcon else { return }
        NSApp.applicationIconImage = paused ? Self.iconWithPauseBadge(baseDockIcon) : baseDockIcon
    }

    /// Draws a pause symbol over the bottom-left corner of the app icon.
    private static func iconWithPauseBadge(_ base: NSImage) -> NSImage {
        let size = base.size
        let image = NSImage(size: size)
        image.lockFocus()
        base.draw(in: NSRect(origin: .zero, size: size))
        let badgeSize = size.width * 0.45
        let badgeRect = NSRect(x: 0, y: 0, width: badgeSize, height: badgeSize)
        NSColor.black.withAlphaComponent(0.85).setFill()
        NSBezierPath(ovalIn: badgeRect).fill()
        NSColor.white.setFill()
        let barWidth = badgeSize * 0.18
        let barHeight = badgeSize * 0.5
        let gap = badgeSize * 0.14
        for x in [badgeRect.midX - gap / 2 - barWidth, badgeRect.midX + gap / 2] {
            NSBezierPath(
                roundedRect: NSRect(x: x, y: badgeRect.midY - barHeight / 2, width: barWidth, height: barHeight),
                xRadius: barWidth / 3,
                yRadius: barWidth / 3
            ).fill()
        }
        image.unlockFocus()
        return image
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        dockMenuController.makeMenu()
    }

    var applicationShouldTerminateAfterLastWindowClosed: Bool { false }
}
#endif
