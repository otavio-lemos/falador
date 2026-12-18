import SwiftUI

/// A scrollable, resizable panel for displaying live translation text.
/// Supports horizontal resizing on both sides and downward-only vertical resizing.
/// Styling is driven by LiveTranslationSettings.
struct LiveTranslationPanel: View {
    let text: String
    let settings: LiveTranslationSettings

    @State private var panelSize = CGSize(width: 400, height: 200)
    @State private var dragStartSize = CGSize.zero

    private var textColor: Color {
        switch settings.textColor {
        case .yellow: .yellow
        case .white: .white
        case .black: .black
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
            ScrollView {
                Text(text.isEmpty ? "A tradução aparecerá aqui." : text)
                    .font(.system(size: settings.fontSize.pointSize))
                    .foregroundStyle(text.isEmpty ? Color.secondary : textColor)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(12)
            }
            .frame(width: panelSize.width, height: panelSize.height)
            .background(
                backgroundColor.opacity(settings.backgroundOpacity),
                in: RoundedRectangle(cornerRadius: 12)
            )

            // Resize handle at bottom-right corner (downward + rightward only)
            resizeHandle
        }
        .frame(width: panelSize.width, height: panelSize.height)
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
                    }
                    .onEnded { _ in
                        dragStartSize = .zero
                    }
            )
    }
}

#Preview {
    LiveTranslationPanel(
        text: "Olá, como você está?",
        settings: LiveTranslationSettings()
    )
    .padding()
}
