import Testing
import SwiftUI
@testable import LiveTranscribeTranslate

@Suite @MainActor struct DisplayModeTests {
    @Test func testTargetCompilesAndRuns() {
        #expect(true)
    }

    @Test func captionPanelCompiles() {
        let view = LiveTranslationPanel(
            viewModel: LiveTTViewModel(
                transcriptionService: FakeTranscriptionService(),
                translationService: FakeTranslationService()
            )
        )
        let typeNames = collectTypeNames(Mirror(reflecting: view), depth: 0)
        #expect(typeNames.contains { $0.contains("LiveTranslationPanel") })
    }

    @Test func viewMenuContainsFullAndTranslationOptions() {
        var displayMode = LiveTranslationDisplayMode.both
        let menu = LiveTranslationModeMenu(
            displayMode: Binding(
                get: { displayMode },
                set: { displayMode = $0 }
            )
        )
        let strings = collectStrings(Mirror(reflecting: menu.body))

        #expect(strings.contains("View"))
        #expect(strings.contains("Full mode"))
        #expect(strings.contains("Transcription only"))
        #expect(strings.contains("Translation"))
    }
}

private func collectTypeNames(_ mirror: Mirror, depth: Int) -> [String] {
    guard depth < 8 else { return [] }
    let fullName = String(describing: mirror.subjectType)
    let baseName = fullName.split(separator: "<", maxSplits: 1).first.map(String.init) ?? fullName
    var names = [baseName]
    for child in mirror.children {
        names += collectTypeNames(Mirror(reflecting: child.value), depth: depth + 1)
    }
    return names
}

private func collectStrings(_ mirror: Mirror) -> [String] {
    var strings: [String] = []
    for child in mirror.children {
        if let string = child.value as? String {
            strings.append(string)
        }
        strings += collectStrings(Mirror(reflecting: child.value))
    }
    return strings
}
