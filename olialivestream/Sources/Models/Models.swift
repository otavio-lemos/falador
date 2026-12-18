import Foundation

/// Font size options for the live translation panel.
enum LiveTranslationFontSize: String, CaseIterable, Sendable {
    case small
    case medium
    case large

    var displayName: String {
        switch self {
        case .small: "Pequena"
        case .medium: "Média"
        case .large: "Grande"
        }
    }

    var pointSize: CGFloat {
        switch self {
        case .small: 14
        case .medium: 18
        case .large: 24
        }
    }
}

/// Text color options for the live translation panel.
enum LiveTranslationTextColor: String, CaseIterable, Sendable {
    case yellow
    case white
    case black

    var displayName: String {
        switch self {
        case .yellow: "Amarelo"
        case .white: "Branco"
        case .black: "Preto"
        }
    }
}

/// Background color options for the live translation panel.
enum LiveTranslationBackgroundColor: String, CaseIterable, Sendable {
    case white
    case black

    var displayName: String {
        switch self {
        case .white: "Branco"
        case .black: "Preto"
        }
    }
}

/// Display and personalization settings for the live translation panel.
/// Does not affect translation, recording, or transcription processing.
struct LiveTranslationSettings: Equatable, Sendable {
    var onlyTranslationDisplay: Bool
    var fontSize: LiveTranslationFontSize
    var textColor: LiveTranslationTextColor
    var backgroundColor: LiveTranslationBackgroundColor
    var transparency: Int

    init(
        onlyTranslationDisplay: Bool = false,
        fontSize: LiveTranslationFontSize = .medium,
        textColor: LiveTranslationTextColor = .white,
        backgroundColor: LiveTranslationBackgroundColor = .black,
        transparency: Int = 50
    ) {
        self.onlyTranslationDisplay = onlyTranslationDisplay
        self.fontSize = fontSize
        self.textColor = textColor
        self.backgroundColor = backgroundColor
        self.transparency = transparency
    }

    /// Maps transparency percentage (0-100) to background opacity (1.0-0.0).
    var backgroundOpacity: Double {
        1.0 - Double(transparency) / 100.0
    }
}

struct LanguageCode: Identifiable, Hashable, Sendable {
    let code: String
    let name: String

    var id: String { code }

    static let supported: [LanguageCode] = [
        LanguageCode(code: "en-US", name: "English (US)"),
        LanguageCode(code: "pt-BR", name: "Português (Brasil)"),
        LanguageCode(code: "es-ES", name: "Español (España)"),
        LanguageCode(code: "fr-FR", name: "Français"),
        LanguageCode(code: "de-DE", name: "Deutsch"),
        LanguageCode(code: "it-IT", name: "Italiano"),
        LanguageCode(code: "ja-JP", name: "日本語")
    ]
}

enum AppState: Equatable {
    case idle
    case requestingPermissions
    case running
    case error(String)

    var title: String {
        switch self {
        case .idle: "Ocioso"
        case .requestingPermissions: "Solicitando permissões…"
        case .running: "Gravando e transcrevendo"
        case .error: "Erro"
        }
    }
}
