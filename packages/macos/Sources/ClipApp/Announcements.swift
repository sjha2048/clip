// What VoiceOver should say as a conversation changes. Pure: the window posts what this decides.
import Foundation

struct AnnouncementPlanner {
    struct Announcement: Equatable {
        enum Priority: Equatable { case normal, high }
        let text: String
        let priority: Priority
    }

    private struct RequestKey: Hashable {
        let conversationId: String
        let requestId: String
    }

    /// The last state of each conversation, so a finish or failure is told from a state merely shown.
    private var statuses: [String: ConversationStatus] = [:]
    /// Requests already spoken, so a re-render or reopening the conversation says nothing again.
    private var announced: Set<RequestKey> = []
    /// Page choices already spoken, keyed by the invocation that asked.
    private var announcedChoices: Set<String> = []

    /// What to announce for a conversation's latest state. An invisible state is recorded but never
    /// spoken or marked said, so an open card is still announced once the window is shown.
    mutating func update(_ state: ConversationState, visible: Bool) -> [Announcement] {
        let previous = statuses[state.conversationId]
        statuses[state.conversationId] = state.status
        guard visible else { return [] }

        var result: [Announcement] = []
        if let previous, previous != state.status {
            if state.status == .idle, previous.isRunning {
                result.append(Announcement(text: "Reply complete", priority: .normal))
            } else if state.status == .failed, previous != .failed {
                result.append(Announcement(text: Self.failure(state.error), priority: .high))
            }
        }

        // Only the first approval is numbered, as on the card.
        var numberNext = true
        for request in state.requests {
            let numbered = request.isApproval && numberNext
            if request.isApproval { numberNext = false }
            let key = RequestKey(conversationId: state.conversationId, requestId: request.id)
            guard !announced.contains(key), let announcement = Self.request(request, numbered: numbered) else {
                continue
            }
            announced.insert(key)
            result.append(announcement)
        }
        return result
    }

    /// The conversation was left, so opening it again starts from whatever it shows then.
    mutating func leave(_ conversationId: String) {
        statuses[conversationId] = nil
    }

    /// A numbered choice such as an ambiguous page, spoken once for the invocation that asked.
    mutating func choice(id: String, heading: String, options: [String], visible: Bool) -> [Announcement] {
        guard visible, !announcedChoices.contains(id) else { return [] }
        announcedChoices.insert(id)
        var text = Self.sentence(
            "Choice needed", Self.shorten(heading.isEmpty ? "Which one do you mean?" : heading, limit: 100))
        let parts = options.prefix(9).enumerated().map { index, option in
            "Command \(index + 1) \(Self.shorten(option, limit: 80))"
        }
        if !parts.isEmpty { text += " " + parts.joined(separator: ", ") + "." }
        return [Announcement(text: text, priority: .high)]
    }

    private static func failure(_ reason: String?) -> String {
        let text = shorten(reason ?? "", limit: 160)
        return text.isEmpty ? "Session failed" : "Session failed: \(text)"
    }

    private static func request(_ request: ConversationRequest, numbered: Bool) -> Announcement? {
        switch request.kind {
        case "approval":
            let action: String
            let command = clean(request.command)
            if !command.isEmpty {
                action = "run \(shorten(command, limit: 80))"
            } else {
                let title = clean(request.title)
                action = shorten(title.isEmpty ? "a command" : title, limit: 80)
            }
            var text = sentence("Approval needed", action)
            if let options = request.options, !options.isEmpty {
                text += " " + optionsSentence(options, numbered: numbered)
            }
            return Announcement(text: text, priority: .high)
        case "question":
            let message = clean(request.message)
            let lead = sentence(
                "Question needed",
                shorten(message.isEmpty ? "The agent has a question" : message, limit: 140))
            return Announcement(
                text: lead + " Fill in the card and choose Send answer or Decline.", priority: .high)
        case "decision":
            let body = clean(request.text)
            let lead = body.isEmpty ? "Decision needed." : sentence("Decision needed", shorten(body, limit: 140))
            return Announcement(text: lead + " Choose Save or Discard.", priority: .high)
        case "draft":
            let title = clean(request.title)
            let lead = title.isEmpty ? "Draft ready." : sentence("Draft ready", shorten(title, limit: 100))
            let action = clean(request.action)
            return Announcement(text: lead + " Choose \(action.isEmpty ? "Send" : action) or Discard.", priority: .high)
        default:
            return nil
        }
    }

    private static func optionsSentence(_ options: [ApprovalOption], numbered: Bool) -> String {
        if numbered {
            let parts = options.prefix(9).enumerated().map { index, option in
                "Command \(index + 1) \(verb(for: option.name))"
            }
            var text = parts.joined(separator: ", ") + "."
            if options.count > 9 { text += " The other options are on the card." }
            return text
        }
        let names = options.map { option in
            let name = clean(option.name)
            return name.isEmpty ? "an option" : name
        }
        switch names.count {
        case 1: return "Choose \(names[0]) on the card."
        case 2: return "Choose \(names[0]) or \(names[1]) on the card."
        default:
            return "Choose \(names.dropLast().joined(separator: ", ")) or \(names[names.count - 1]) on the card."
        }
    }

    /// "Allow once" becomes "allows once"; "Reject" becomes "rejects".
    private static func verb(for name: String) -> String {
        let words = name.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard let first = words.first else { return "chooses" }
        let head: String = switch first {
        case "allow": "allows"
        case "reject": "rejects"
        case "deny": "denies"
        case "decline": "declines"
        case "accept": "accepts"
        case "approve": "approves"
        default: first
        }
        return ([head] + words.dropFirst()).joined(separator: " ")
    }

    private static func clean(_ text: String?) -> String {
        text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private static func sentence(_ lead: String, _ body: String) -> String {
        let trimmed = clean(body)
        guard !trimmed.isEmpty else { return lead + "." }
        let ends = trimmed.last.map { ".!?…".contains($0) } ?? false
        return "\(lead): \(trimmed)\(ends ? "" : ".")"
    }

    /// One line of at most `limit` characters, with the end marked when it was cut.
    static func shorten(_ text: String, limit: Int) -> String {
        let collapsed = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard collapsed.count > limit, limit > 1 else { return collapsed }
        return collapsed.prefix(limit - 1).trimmingCharacters(in: .whitespaces) + "…"
    }
}
