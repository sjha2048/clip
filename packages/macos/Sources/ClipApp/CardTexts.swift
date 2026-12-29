/// What was typed on cards and not yet sent. It outlives the card, which goes when the window hides
/// or its request closes.
struct CardTexts {
    private struct Entry {
        let requestId: String
        /// Where it was typed last: a page's draft shows in each of its sessions.
        var conversationId: String
        var text: String
        /// A draft's changed text; else what to do instead of running a command.
        let isDraft: Bool
        /// A draft's text the daemon has not been sent.
        var unsaved: Bool
    }

    /// In the order first typed.
    private var entries: [Entry] = []

    subscript(requestId: String) -> String? {
        entries.first { $0.requestId == requestId }?.text
    }

    /// An emptied field is forgotten; an emptied draft is not, or its old text would come back.
    mutating func type(_ text: String, on requestId: String, conversationId: String, isDraft: Bool) {
        let index = entries.firstIndex { $0.requestId == requestId }
        if !isDraft, text.allSatisfy(\.isWhitespace) {
            if let index { entries.remove(at: index) }
        } else if let index {
            entries[index].conversationId = conversationId
            entries[index].text = text
            entries[index].unsaved = true
        } else {
            entries.append(Entry(
                requestId: requestId, conversationId: conversationId, text: text, isDraft: isDraft, unsaved: true))
        }
    }

    mutating func remove(_ requestId: String) {
        entries.removeAll { $0.requestId == requestId }
    }

    /// Forgets what was typed for requests of the conversation that are no longer open, and returns
    /// what must not be lost with them: what was to be said instead. A draft closes only once decided.
    mutating func close(conversationId: String, open: Set<String>) -> [String] {
        var orphans: [String] = []
        entries.removeAll { entry in
            guard entry.conversationId == conversationId, !open.contains(entry.requestId) else { return false }
            if !entry.isDraft { orphans.append(entry.text) }
            return true
        }
        return orphans
    }

    /// The changed drafts of the conversation to send the daemon, each once. Blank text is not kept there.
    mutating func takeEdits(conversationId: String) -> [(requestId: String, text: String)] {
        var edits: [(requestId: String, text: String)] = []
        for index in entries.indices {
            let entry = entries[index]
            guard entry.conversationId == conversationId, entry.isDraft, entry.unsaved,
                  !entry.text.allSatisfy(\.isWhitespace)
            else { continue }
            entries[index].unsaved = false
            edits.append((entry.requestId, entry.text))
        }
        return edits
    }
}
