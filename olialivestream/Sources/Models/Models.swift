import Foundation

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
