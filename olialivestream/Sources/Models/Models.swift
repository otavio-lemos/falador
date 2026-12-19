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
    case white
    case gray
    case yellow

    var displayName: String {
        switch self {
        case .white: "Branco"
        case .gray: "Cinza"
        case .yellow: "Amarelo"
        }
    }
}

/// Whether caption boxes stay together as one container or move/resize as
/// independent boxes on screen.
enum LiveTranslationLayout: String, CaseIterable, Sendable {
    case joined
    case separated

    var displayName: String {
        switch self {
        case .joined: "Juntas"
        case .separated: "Separadas"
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

/// What the live captions area shows. One field keeps "translation off" and
/// "only translation" from combining into an impossible state.
enum LiveTranslationDisplayMode: String, CaseIterable, Sendable {
    case transcriptionOnly
    case both
    case translationOnly

    var displayName: String {
        switch self {
        case .transcriptionOnly: "Somente transcrição"
        case .both: "Transcrição + Tradução"
        case .translationOnly: "Somente tradução"
        }
    }
}

/// Display and personalization settings for the live translation panel.
/// Does not affect translation, recording, or transcription processing.
struct LiveTranslationSettings: Equatable, Sendable {
    var displayMode: LiveTranslationDisplayMode
    var layout: LiveTranslationLayout
    var fontSize: LiveTranslationFontSize
    var textColor: LiveTranslationTextColor
    var backgroundColor: LiveTranslationBackgroundColor
    var transparency: Int
    var opacity: Int
    var blur: Int

    init(
        displayMode: LiveTranslationDisplayMode = .both,
        layout: LiveTranslationLayout = .joined,
        fontSize: LiveTranslationFontSize = .medium,
        textColor: LiveTranslationTextColor = .white,
        backgroundColor: LiveTranslationBackgroundColor = .black,
        transparency: Int = 50,
        opacity: Int = 50,
        blur: Int = 50
    ) {
        self.displayMode = displayMode
        self.layout = layout
        self.fontSize = fontSize
        self.textColor = textColor
        self.backgroundColor = backgroundColor
        self.transparency = transparency
        self.opacity = opacity
        self.blur = blur
    }

    var translationEnabled: Bool {
        displayMode != .transcriptionOnly
    }

    var showsTranscript: Bool {
        displayMode != .translationOnly
    }

    var showsTranslation: Bool {
        displayMode != .transcriptionOnly
    }

    /// At least one of the two lines always stays visible.
    mutating func setShowsTranscript(_ shown: Bool) {
        if shown {
            if displayMode == .translationOnly { displayMode = .both }
        } else if displayMode == .both {
            displayMode = .translationOnly
        }
    }

    mutating func setShowsTranslation(_ shown: Bool) {
        if shown {
            if displayMode == .transcriptionOnly { displayMode = .both }
        } else if displayMode == .both {
            displayMode = .transcriptionOnly
        }
    }

    /// Maps transparency percentage (0-100) to overall background opacity
    /// (1.0-0.0).
    var backgroundOpacity: Double {
        1.0 - Double(transparency) / 100.0
    }

    /// Background color opacity (0.0-1.0).
    var colorOpacity: Double {
        Double(opacity) / 100.0
    }

    /// Blur material opacity (0.0-1.0).
    var blurOpacity: Double {
        Double(blur) / 100.0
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
