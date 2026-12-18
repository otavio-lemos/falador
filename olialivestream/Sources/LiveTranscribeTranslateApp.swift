import SwiftUI

@main
struct LiveTranscribeTranslateApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView(
                viewModel: LiveTTViewModel(
                    transcriptionService: SpeechTranscriptionService(),
                    translationService: AppleOnDeviceTranslationService()
                )
            )
        }
    }
}
