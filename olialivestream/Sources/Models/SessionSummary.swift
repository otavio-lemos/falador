import Foundation

/// Resumo posto-sessão com pontos tratados e tarefas agrupadas pelo rótulo
/// de falante do transcript detalhado.
struct SessionSummary: Equatable, Sendable, Codable {
    let discussedPoints: [String]
    let tasksByPerson: [String: [String]]
    /// True when the deterministic local fallback was used because the
    /// on-device model was unavailable or returned an invalid response.
    let isFallback: Bool

    init(
        discussedPoints: [String],
        tasksByPerson: [String: [String]],
        isFallback: Bool = false
    ) {
        self.discussedPoints = discussedPoints
        self.tasksByPerson = tasksByPerson
        self.isFallback = isFallback
    }
}
