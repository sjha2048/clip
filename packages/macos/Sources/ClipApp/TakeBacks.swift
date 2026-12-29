/// A held message asked back from the daemon, and where to return it if the answer never comes.
struct TakeBack {
    let conversationId: String
    let taskId: String
    let text: String
}

/// Take-backs sent to the daemon and not yet answered, one per conversation.
struct TakeBacks {
    private var pending: [String: TakeBack] = [:]
    /// Text already given back locally when a lost connection may have cut off its reply.
    private var restored: [String: String] = [:]

    /// Starts a take-back unless one for the conversation is still waiting.
    mutating func begin(conversationId: String, taskId: String, text: String) -> Bool {
        guard pending[conversationId] == nil else { return false }
        pending[conversationId] = TakeBack(conversationId: conversationId, taskId: taskId, text: text)
        return true
    }

    func isPending(conversationId: String) -> Bool {
        pending[conversationId] != nil
    }

    /// Removes the record a reply answers; nil for a second or late reply.
    mutating func finish(conversationId: String) -> TakeBack? {
        pending.removeValue(forKey: conversationId)
    }

    /// Forgets every record when the connection drops, so none can be answered later.
    mutating func dropConnection() -> [TakeBack] {
        defer { pending.removeAll() }
        return pending.values.sorted { $0.conversationId < $1.conversationId }
    }

    /// Remembers text already given back locally, in case the daemon still holds it.
    mutating func restore(conversationId: String, text: String) {
        restored[conversationId] = text
    }

    /// True if a fresh state still holds text already given back locally; any other state forgets it.
    mutating func stillHeld(conversationId: String, held: String?) -> Bool {
        guard let text = restored[conversationId] else { return false }
        restored[conversationId] = nil
        return held == text
    }
}
