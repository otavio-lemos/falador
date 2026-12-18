import Testing
@testable import LiveTranscribeTranslate

@Suite struct LiveTranslationSettingsTests {

    // MARK: - Default values

    @Test func defaultSettingsHaveExpectedValues() {
        let settings = LiveTranslationSettings()
        #expect(settings.onlyTranslationDisplay == false)
        #expect(settings.fontSize == .medium)
        #expect(settings.textColor == .white)
        #expect(settings.backgroundColor == .black)
        #expect(settings.transparency == 50)
    }

    // MARK: - Transparency to opacity mapping

    @Test func transparencyZeroMapsToFullOpacity() {
        let settings = LiveTranslationSettings(transparency: 0)
        #expect(settings.backgroundOpacity == 1.0)
    }

    @Test func transparencyFiftyMapsToHalfOpacity() {
        let settings = LiveTranslationSettings(transparency: 50)
        #expect(settings.backgroundOpacity == 0.5)
    }

    @Test func transparencyHundredMapsToZeroOpacity() {
        let settings = LiveTranslationSettings(transparency: 100)
        #expect(settings.backgroundOpacity == 0.0)
    }

    @Test func transparencyTwentyFiveMapsCorrectly() {
        let settings = LiveTranslationSettings(transparency: 25)
        #expect(settings.backgroundOpacity == 0.75)
    }

    @Test func transparencySeventyFiveMapsCorrectly() {
        let settings = LiveTranslationSettings(transparency: 75)
        #expect(settings.backgroundOpacity == 0.25)
    }

    // MARK: - Enum cases

    @Test func fontSizeHasThreeCases() {
        let sizes: [LiveTranslationFontSize] = [.small, .medium, .large]
        #expect(sizes.count == 3)
    }

    @Test func textColorHasThreeCases() {
        let colors: [LiveTranslationTextColor] = [.yellow, .white, .black]
        #expect(colors.count == 3)
    }

    @Test func backgroundColorHasTwoCases() {
        let colors: [LiveTranslationBackgroundColor] = [.white, .black]
        #expect(colors.count == 2)
    }

    // MARK: - Custom initialization

    @Test func customInitializationSetsAllValues() {
        let settings = LiveTranslationSettings(
            onlyTranslationDisplay: true,
            fontSize: .large,
            textColor: .yellow,
            backgroundColor: .white,
            transparency: 30
        )
        #expect(settings.onlyTranslationDisplay == true)
        #expect(settings.fontSize == .large)
        #expect(settings.textColor == .yellow)
        #expect(settings.backgroundColor == .white)
        #expect(settings.transparency == 30)
        #expect(settings.backgroundOpacity == 0.7)
    }

    // MARK: - Equatable

    @Test func settingsAreEquatable() {
        let a = LiveTranslationSettings()
        let b = LiveTranslationSettings()
        #expect(a == b)
    }

    @Test func settingsAreNotEquatableWhenDifferent() {
        let a = LiveTranslationSettings()
        let b = LiveTranslationSettings(fontSize: .large)
        #expect(a != b)
    }
}
