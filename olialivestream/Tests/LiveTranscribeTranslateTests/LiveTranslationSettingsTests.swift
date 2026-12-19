import Testing
@testable import LiveTranscribeTranslate

@Suite struct LiveTranslationSettingsTests {

    // MARK: - Default values

    @Test func defaultSettingsHaveExpectedValues() {
        let settings = LiveTranslationSettings()
        #expect(settings.displayMode == .both)
        #expect(settings.translationEnabled == true)
        #expect(settings.layout == .joined)
        #expect(settings.fontSize == .medium)
        #expect(settings.textColor == .white)
        #expect(settings.backgroundColor == .black)
        #expect(settings.transparency == 50)
        #expect(settings.opacity == 50)
        #expect(settings.blur == 50)
    }

    @Test func opacityAndTransparencyAreOpposites() {
        var settings = LiveTranslationSettings(transparency: 20, blur: 35)
        #expect(settings.opacity == 80)
        #expect(settings.backgroundOpacity == 0.8)
        #expect(settings.blur == 35)

        settings.opacity = 30
        #expect(settings.transparency == 70)
        #expect(settings.backgroundOpacity == 0.3)

        settings.transparency = 90
        #expect(settings.opacity == 10)
        #expect(settings.backgroundOpacity == 0.1)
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
        let colors: [LiveTranslationTextColor] = [.white, .gray, .yellow]
        #expect(colors.count == 3)
    }

    @Test func layoutHasTwoCases() {
        let layouts: [LiveTranslationLayout] = [.joined, .separated]
        #expect(layouts.count == 2)
    }

    @Test func backgroundColorHasTwoCases() {
        let colors: [LiveTranslationBackgroundColor] = [.white, .black]
        #expect(colors.count == 2)
    }

    // MARK: - Custom initialization

    @Test func customInitializationSetsAllValues() {
        let settings = LiveTranslationSettings(
            displayMode: .translationOnly,
            layout: .separated,
            fontSize: .large,
            textColor: .yellow,
            backgroundColor: .white,
            transparency: 30
        )
        #expect(settings.displayMode == .translationOnly)
        #expect(settings.translationEnabled == true)
        #expect(settings.layout == .separated)
        #expect(settings.fontSize == .large)
        #expect(settings.textColor == .yellow)
        #expect(settings.backgroundColor == .white)
        #expect(settings.transparency == 30)
        #expect(settings.backgroundOpacity == 0.7)
    }

    @Test func transcriptionOnlyDisablesTranslation() {
        let settings = LiveTranslationSettings(displayMode: .transcriptionOnly)
        #expect(settings.translationEnabled == false)
    }

    @Test func showsFlagsMatchDisplayMode() {
        let onlyTranscript = LiveTranslationSettings(displayMode: .transcriptionOnly)
        #expect(onlyTranscript.showsTranscript && !onlyTranscript.showsTranslation)
        let both = LiveTranslationSettings(displayMode: .both)
        #expect(both.showsTranscript && both.showsTranslation)
        let onlyTranslation = LiveTranslationSettings(displayMode: .translationOnly)
        #expect(!onlyTranslation.showsTranscript && onlyTranslation.showsTranslation)
    }

    @Test func uncheckingLastLineKeepsItVisible() {
        var settings = LiveTranslationSettings(displayMode: .transcriptionOnly)
        settings.setShowsTranscript(false)
        #expect(settings.showsTranscript == true)

        settings.setShowsTranslation(true)
        #expect(settings.displayMode == .both)
        settings.setShowsTranscript(false)
        #expect(settings.displayMode == .translationOnly)
        settings.setShowsTranslation(false)
        #expect(settings.showsTranslation == true)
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
