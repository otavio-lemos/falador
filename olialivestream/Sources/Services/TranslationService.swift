import Foundation
import Translation

/// Translates with the TranslationSession supplied by SwiftUI for the active view lifetime.
@MainActor
protocol TranslationService: AnyObject {
    func translateLiveChunk(
        _ text: String,
        from source: String,
        to target: String,
        using session: TranslationSession
    ) async throws -> String
}

@MainActor
final class AppleOnDeviceTranslationService: TranslationService {
    func translateLiveChunk(
        _ text: String,
        from source: String,
        to target: String,
        using session: TranslationSession
    ) async throws -> String {
        guard text.isEmpty == false else { return "" }
        // TranslationSession may request system-managed model downloads; translation itself
        // runs locally. Keep each call inside the lifetime of SwiftUI's translationTask.
        return try await session.translate(text).targetText
    }
}
