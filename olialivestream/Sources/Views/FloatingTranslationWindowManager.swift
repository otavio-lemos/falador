import SwiftUI

#if os(macOS)
import AppKit
import Combine

/// Hosts the always-on-top live-captions overlay. In the joined layout one
/// panel holds transcript + translation; in the separated layout each visible
/// line gets its own floating panel the user can move on screen, and both
/// panels always share the same width and height.
/// Panel frames persist between launches.
@MainActor
final class FloatingTranslationWindowManager {
    private let viewModel: LiveTTViewModel
    private var joinedPanel: NSPanel?
    private var transcriptPanel: NSPanel?
    private var translationPanel: NSPanel?
    /// Shared by both separated panels so their sizes stay equal.
    private let separatedSize: CaptionsPanelSize
    private var cancellable: AnyCancellable?
    private var observers: [NSObjectProtocol] = []

    private static let separatedSizeKey = "captions.size.separated"

    init(viewModel: LiveTTViewModel) {
        self.viewModel = viewModel
        let storedSize = UserDefaults.standard.string(forKey: Self.separatedSizeKey)
            .map(NSSizeFromString)
        separatedSize = CaptionsPanelSize(size: storedSize ?? CGSize(width: 420, height: 130))
        cancellable = viewModel.$liveTranslationSettings
            .receive(on: DispatchQueue.main)
            .sink { [weak self] settings in
                self?.apply(settings)
            }
        apply(viewModel.liveTranslationSettings)
    }

    private func apply(_ settings: LiveTranslationSettings) {
        switch settings.layout {
        case .joined:
            hide(transcriptPanel)
            hide(translationPanel)
            if joinedPanel == nil { joinedPanel = makeJoinedPanel() }
            joinedPanel?.orderFront(nil)
        case .separated:
            hide(joinedPanel)
            if settings.showsTranscript {
                if transcriptPanel == nil { transcriptPanel = makeSeparatedPanel(kind: .transcript) }
                transcriptPanel?.orderFront(nil)
            } else {
                hide(transcriptPanel)
            }
            if settings.showsTranslation {
                if translationPanel == nil { translationPanel = makeSeparatedPanel(kind: .translation) }
                translationPanel?.orderFront(nil)
            } else {
                hide(translationPanel)
            }
        }
    }

    private func hide(_ panel: NSPanel?) {
        panel?.orderOut(nil)
    }

    // MARK: - Panels

    private enum SeparatedKind {
        case transcript
        case translation
    }

    private func makeJoinedPanel() -> NSPanel {
        makePanel(key: "joined", defaultFrame: {
            self.centeredFrame(width: 620, height: 170, bottomInset: 100)
        }) { size, onResize, onMove in
            AnyView(LiveTranslationPanel(
                viewModel: self.viewModel,
                showsGear: true,
                initialSize: size,
                onSizeChange: onResize,
                onMove: onMove
            ))
        }
    }

    private func makeSeparatedPanel(kind: SeparatedKind) -> NSPanel {
        let visible = visibleFrame
        let key: String
        let origin: CGPoint
        switch kind {
        case .transcript:
            key = "transcript"
            origin = CGPoint(x: visible.minX + 80, y: visible.minY + 220)
        case .translation:
            key = "translation"
            origin = CGPoint(x: visible.minX + 560, y: visible.minY + 170)
        }
        let size = separatedSize.size
        let defaultFrame = NSRect(origin: origin, size: size)
        return makePanel(key: key, defaultFrame: { defaultFrame }, fixedSize: size) { _, _, onMove in
            AnyView(LiveTranslationPanel(
                viewModel: self.viewModel,
                showsTranscriptOverride: kind == .transcript,
                showsTranslationOverride: kind == .translation,
                showsGear: true,
                sharedSize: self.separatedSize,
                onSizeChange: { [weak self] size in
                    self?.resizeSeparatedPanels(to: size)
                },
                onMove: onMove
            ))
        }
    }

    /// Both separated boxes always keep the same size: resize the source and
    /// the sibling, each anchored at its own top edge.
    private func resizeSeparatedPanels(to size: CGSize) {
        separatedSize.size = size
        UserDefaults.standard.set(NSStringFromSize(size), forKey: Self.separatedSizeKey)
        setPanelSize(transcriptPanel, size)
        setPanelSize(translationPanel, size)
    }

    private func setPanelSize(_ panel: NSPanel?, _ size: CGSize) {
        guard let panel else { return }
        // Keep the top edge fixed so the box grows/shrinks downward.
        let top = panel.frame.maxY
        panel.setContentSize(size)
        panel.setFrameOrigin(NSPoint(x: panel.frame.origin.x, y: top - panel.frame.height))
    }

    private func makePanel(
        key: String,
        defaultFrame: @escaping () -> NSRect,
        fixedSize: CGSize? = nil,
        content: @escaping (CGSize, @escaping (CGSize) -> Void, @escaping (CGSize) -> Void) -> AnyView
    ) -> NSPanel {
        let defaultsKey = "captions.frame.\(key)"
        var frame = UserDefaults.standard.string(forKey: defaultsKey).map(NSRectFromString) ?? defaultFrame()
        if let fixedSize {
            frame.size = fixedSize
        }
        let panel = NSPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        // Movement is handled by the header's drag gesture; background
        // dragging is swallowed by the SwiftUI hosting view.
        panel.isMovableByWindowBackground = false
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        let root = content(
            frame.size,
            { [weak panel] size in
                guard let panel else { return }
                let top = panel.frame.maxY
                panel.setContentSize(size)
                panel.setFrameOrigin(NSPoint(x: panel.frame.origin.x, y: top - panel.frame.height))
            },
            { [weak panel] delta in
                guard let panel else { return }
                let origin = panel.frame.origin
                panel.setFrameOrigin(NSPoint(x: origin.x + delta.width, y: origin.y + delta.height))
            }
        )
        let hostingController = NSHostingController(rootView: root)
        hostingController.view.wantsLayer = true
        hostingController.view.layer?.backgroundColor = NSColor.clear.cgColor
        panel.contentViewController = hostingController
        panel.setFrame(frame, display: true)

        let save: (Notification) -> Void = { [weak panel] _ in
            guard let panel else { return }
            UserDefaults.standard.set(NSStringFromRect(panel.frame), forKey: defaultsKey)
        }
        observers.append(NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification, object: panel, queue: .main, using: save
        ))
        observers.append(NotificationCenter.default.addObserver(
            forName: NSWindow.didResizeNotification, object: panel, queue: .main, using: save
        ))
        return panel
    }

    private var visibleFrame: NSRect {
        NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }

    private func centeredFrame(width: CGFloat, height: CGFloat, bottomInset: CGFloat) -> NSRect {
        let visible = visibleFrame
        return NSRect(
            x: visible.midX - width / 2,
            y: visible.minY + bottomInset,
            width: width,
            height: height
        )
    }
}
#endif
