import SwiftUI

/// Menu no topo da janela para alternar entre o modo completo, somente
/// transcrição e somente tradução (janela flutuante).
struct LiveTranslationModeMenu: View {
    @Binding var displayMode: LiveTranslationDisplayMode

    var body: some View {
        Menu("View") {
            Button("Full mode") {
                displayMode = .both
            }
            Button("Transcription only") {
                displayMode = .transcriptionOnly
            }
            Button("Translation") {
                displayMode = .translationOnly
            }
        }
    }
}
