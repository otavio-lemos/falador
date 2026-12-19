import Testing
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
