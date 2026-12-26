// What the app knows about conversations while no window shows them: the menu bar's entries and the
// notifications. It takes the list without a task; the window takes its page's.
import Foundation

@MainActor
final class ConversationMonitor {
    private static let notifiedKey = "notifiedConversations"

    var daemon: DaemonSending?
    /// True while the window shows that conversation, which then needs no notification.
    var isViewing: (_ conversationId: String) -> Bool = { _ in false }
    var onNotify: (_ conversationId: String, _ taskId: String, _ title: String, _ body: String) -> Void = { _, _, _, _ in }
    /// Takes back the notifications of conversations that are gone.
    var onWithdraw: (_ conversationIds: [String]) -> Void = { _ in }
    var onChange: (_ conversations: [ConversationSummary]) -> Void = { _ in }

    /// The first list after connecting says how things stand; only what changes after it is news.
    private var seeded = false
    private var conversations: [ConversationSummary] = []
    private var statuses: [String: ConversationStatus] = [:]
    /// Stopped by the user: however that turn ends, they know.
    private var stopped: Set<String> = []
    /// Conversations that may have a notification showing, also from an earlier run of the app.
    private var notified = Set(UserDefaults.standard.stringArray(forKey: ConversationMonitor.notifiedKey) ?? [])

    /// Asks for the list, which also has the daemon send every change of state from now on.
    func refresh() {
        daemon?.send(.conversationList(taskId: nil))
    }

    func connectionChanged(_ connected: Bool) {
        if connected {
            refresh()
            return
        }
        seeded = false
        statuses = [:]
        stopped = []
        conversations = []
        onChange(conversations)
    }

    func userStopped(_ conversationId: String) {
        stopped.insert(conversationId)
    }

    /// Clip's access to what it saw was removed.
    func removed(_ conversationId: String) {
        statuses[conversationId] = nil
        conversations.removeAll { $0.conversationId == conversationId }
        withdraw([conversationId])
        onChange(conversations)
    }

    func handle(_ message: ServerMessage) {
        switch message {
        case let .conversationList(nil, _, others):
            conversations = others.sorted(by: ConversationSummary.listOrder)
            if !seeded {
                seeded = true
                for row in others where statuses[row.conversationId] == nil { statuses[row.conversationId] = row.status }
            }
            // Active conversations and the latest ones are all listed: one that is missing is gone.
            withdraw(notified.subtracting(others.map(\.conversationId)).sorted())
            onChange(conversations)
        case .conversationState(let state):
            changed(state)
        default:
            break
        }
    }

    private func changed(_ state: ConversationState) {
        let id = state.conversationId
        let previous = statuses.updateValue(state.status, forKey: id)
        guard let previous, previous != state.status else { return }
        let byUser = !state.status.isRunning && stopped.remove(id) != nil
        guard seeded, !byUser, !isViewing(id) else { return }
        let body: String
        switch state.status {
        case .waiting:
            let request = state.requests.first
            body = (request?.isApproval == true ? request?.command ?? request?.title : request?.message)
                ?? "Needs your answer"
        case .idle where previous.isRunning:
            body = "Finished"
        case .failed:
            body = state.error ?? "Stopped with an error"
        default:
            return
        }
        notified.insert(id)
        UserDefaults.standard.set(notified.sorted(), forKey: Self.notifiedKey)
        onNotify(id, state.taskId, state.title, body)
    }

    private func withdraw(_ ids: [String]) {
        let shown = ids.filter { notified.remove($0) != nil }
        guard !shown.isEmpty else { return }
        UserDefaults.standard.set(notified.sorted(), forKey: Self.notifiedKey)
        onWithdraw(shown)
    }
}
