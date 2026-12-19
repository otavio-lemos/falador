import SwiftUI
#if canImport(AppKit)
import AppKit
#endif

/// One live-captions box styled after macOS Live Captions: translucent
/// material, rounded corners, subtle glowing outline, and a scrollable text
/// area. In the joined layout a single box holds transcript above translation;
/// in the separated layout each line gets its own box on screen.
///
/// The thin top strip is the drag handle (move the box) and holds the gear.
/// The bottom-right corner resizes; the top edge stays fixed and the box never
/// expands upward.
struct LiveTranslationPanel: View {
    @ObservedObject var viewModel: LiveTTViewModel
    /// When set, forces a line on/off regardless of the display mode; used by
    /// the separated layout, where each box holds exactly one line.
    var showsTranscriptOverride: Bool?
    var showsTranslationOverride: Bool?
    var showsGear = false
    var initialSize = CGSize(width: 400, height: 200)
    var onSizeChange: ((CGSize) -> Void)?
    var onMove: ((CGSize) -> Void)?

    @State private var panelSize = CGSize.zero
    @State private var dragStartSize = CGSize.zero
    @State private var lastDragTranslation = CGSize.zero
    @State private var lastMouseLocation: CGPoint?
    @State private var showSettings = false

    private var settings: LiveTranslationSettings {
        viewModel.liveTranslationSettings
    }

    private var showsTranscript: Bool {
        showsTranscriptOverride ?? settings.showsTranscript
    }

    private var showsTranslation: Bool {
        showsTranslationOverride ?? settings.showsTranslation
    }

    private var textColor: Color {
        switch settings.textColor {
        case .white: .white
        case .gray: .gray
        case .yellow: .yellow
        }
    }

    private var transcriptColor: Color {
        textColor.opacity(0.65)
    }

    /// Blur percentage mapped to real material strength; 0% means no blur.
    private var blurMaterial: Material? {
        switch settings.blur {
        case ..<1: nil
        case ..<20: .ultraThinMaterial
        case ..<40: .thinMaterial
        case ..<60: .regularMaterial
        case ..<80: .thickMaterial
        default: .ultraThickMaterial
        }
    }

    private var backgroundColor: Color {
        switch settings.backgroundColor {
        case .white: .white
        case .black: .black
        }
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            VStack(spacing: 0) {
                if showsGear || onMove != nil {
                    header
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        if showsTranscript {
                            Text(viewModel.transcriptText.isEmpty ? "A fala reconhecida aparecerá aqui." : viewModel.transcriptText)
                                .font(.system(size: settings.fontSize.pointSize * 0.85))
                                .foregroundStyle(viewModel.transcriptText.isEmpty ? textColor.opacity(0.45) : transcriptColor)
                        }
                        if showsTranslation {
                            Text(viewModel.translatedText.isEmpty ? "A tradução aparecerá aqui." : viewModel.translatedText)
                                .font(.system(size: settings.fontSize.pointSize))
                                .fontWeight(.semibold)
                                .foregroundStyle(viewModel.translatedText.isEmpty ? textColor.opacity(0.6) : textColor)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
                }
            }
            .frame(width: panelSize.width, height: panelSize.height)
            .background {
                // Blur = strength of the blur of what is behind the panel,
                // opacity = alpha of the background color only, transparency
                // = alpha of the whole background.
                ZStack {
                    if let blurMaterial {
                        RoundedRectangle(cornerRadius: 20).fill(blurMaterial)
                    }
                    RoundedRectangle(cornerRadius: 20)
                        .fill(backgroundColor)
                        .opacity(settings.colorOpacity)
                }
                .opacity(settings.backgroundOpacity)
            }
            .overlay(
                RoundedRectangle(cornerRadius: 20)
                    .strokeBorder(.white.opacity(0.15), lineWidth: 1)
            )

            resizeHandle
        }
        .frame(width: panelSize.width, height: panelSize.height)
        .onAppear {
            if panelSize == .zero {
                panelSize = initialSize
            }
        }
    }

    private var header: some View {
        HStack(spacing: 6) {
            Image(systemName: "line.3.horizontal")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(textColor.opacity(0.5))
            Spacer()
            if showsGear {
                Button {
                    showSettings = true
                } label: {
                    Image(systemName: "gearshape.fill")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(textColor.opacity(0.7))
                        .frame(width: 26, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("captionsGearButton")
                .popover(isPresented: $showSettings) {
                    CaptionsSettingsView(
                        viewModel: viewModel,
                        languagesDisabled: viewModel.captureSessionActive
                    )
                    .padding()
                    .frame(width: 320)
                }
            }
        }
        .padding(.horizontal, 10)
        .frame(height: 28)
        .contentShape(Rectangle())
        .gesture(moveGesture)
    }

    /// Delta is in AppKit screen coordinates (y up) on macOS.
    private var moveGesture: some Gesture {
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
            .onChanged { value in
                #if canImport(AppKit)
                // Screen coordinates do not move with the panel, so the drag
                // does not stall as the window follows the cursor.
                let mouse = NSEvent.mouseLocation
                if let last = lastMouseLocation {
                    onMove?(CGSize(width: mouse.x - last.x, height: mouse.y - last.y))
                }
                lastMouseLocation = mouse
                #else
                let delta = CGSize(
                    width: value.translation.width - lastDragTranslation.width,
                    height: value.translation.height - lastDragTranslation.height
                )
                lastDragTranslation = value.translation
                onMove?(delta)
                #endif
            }
            .onEnded { _ in
                lastMouseLocation = nil
                lastDragTranslation = .zero
            }
    }

    private var resizeHandle: some View {
        Rectangle()
            .fill(Color.clear)
            .frame(width: 20, height: 20)
            .contentShape(Rectangle())
            .overlay(
                Image(systemName: "arrowtriangle.right.fill")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(45))
            )
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        if dragStartSize == .zero {
                            dragStartSize = panelSize
                        }
                        panelSize.width = max(200, dragStartSize.width + value.translation.width)
                        panelSize.height = max(100, dragStartSize.height + value.translation.height)
                        onSizeChange?(panelSize)
                    }
                    .onEnded { _ in
                        dragStartSize = .zero
                    }
            )
    }
}

#Preview {
    LiveTranslationPanel(
        viewModel: LiveTTViewModel(
            transcriptionService: SpeechTranscriptionService(),
            translationService: AppleOnDeviceTranslationService()
        )
    )
    .padding()
}
