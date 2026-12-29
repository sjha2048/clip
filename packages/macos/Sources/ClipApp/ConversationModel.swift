// Swift mirror of packages/shared/src/conversation.ts. Decoding is lenient: a kind or status this
// build does not know is still shown, never dropped with the rest of the message.
import Foundation

enum ConversationStatus: String, Decodable, Sendable {
    case starting, working, waiting, idle, stopped, failed

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        self = ConversationStatus(rawValue: value) ?? .idle
    }

    /// A turn is under way: a new prompt is held and ⌘. stops it.
    var isRunning: Bool { self == .starting || self == .working || self == .waiting }
}

struct DiffLine: Decodable, Equatable, Sendable {
    let kind: String
    let line: Int?
    let text: String
}

struct FileDiff: Decodable, Equatable, Sendable {
    let path: String
    let added: Int
    let removed: Int
    let lines: [DiffLine]
    let cut: Bool?
}

struct ToolItem: Decodable, Equatable, Sendable {
    let title: String
    let action: String
    let status: String
    var command: String?
    var output: String?
    var outputCut: Bool?
    var diffs: [FileDiff]?
}

struct SummaryPart: Decodable, Equatable, Sendable {
    let text: String
    /// "passed" or "failed".
    let tone: String?
}

struct ConversationItem: Decodable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case message(String)
        case reply(String)
        case tool(ToolItem)
        case note(String)
        /// What a finished turn changed and ran.
        case summary([SummaryPart])
        /// A kind this build does not know; drawn as a plain tool line.
        case unknown(String)
    }

    let id: String
    var content: Content
    /// Tool lines with the same value show as one row that opens.
    let fold: String?

    init(id: String, content: Content) {
        self.id = id
        self.content = content
        fold = nil
    }

    private enum Key: String, CodingKey { case id, kind, text, title, tool, parts, fold }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        id = try c.decode(String.self, forKey: .id)
        let kind = try c.decode(String.self, forKey: .kind)
        let text = try? c.decode(String.self, forKey: .text)
        fold = try? c.decode(String.self, forKey: .fold)
        switch (kind, text) {
        case let ("message", text?): content = .message(text)
        case let ("reply", text?): content = .reply(text)
        case let ("note", text?): content = .note(text)
        default:
            if let tool = try? c.decode(ToolItem.self, forKey: .tool), kind == "tool" {
                content = .tool(tool)
            } else if let parts = try? c.decode([SummaryPart].self, forKey: .parts), kind == "summary" {
                content = .summary(parts)
            } else {
                content = .unknown(text ?? (try? c.decode(String.self, forKey: .title)) ?? kind)
            }
        }
    }
}

/// One entry of `conversation_items`: a whole item, or more text for a reply.
enum ItemChange: Decodable, Sendable {
    case put(ConversationItem)
    case append(id: String, text: String)

    private enum Key: String, CodingKey { case id, append }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        if let text = try c.decodeIfPresent(String.self, forKey: .append) {
            self = .append(id: try c.decode(String.self, forKey: .id), text: text)
        } else {
            self = .put(try ConversationItem(from: decoder))
        }
    }
}

struct ApprovalOption: Decodable, Sendable {
    let id: String
    let name: String
}

struct QuestionField: Decodable, Sendable {
    struct Option: Decodable, Sendable {
        let value: String
        let label: String
    }

    let name: String
    let label: String
    let hint: String?
    let required: Bool
    let type: String
    let options: [Option]?
    let initial: JSONValue?
}

/// What git says a push sends, why it won't be made, or what could not be checked.
struct PushPreview: Decodable, Equatable, Sendable {
    struct Changes: Decodable, Equatable, Sendable {
        let commits: [String]
        let commitCount: Int
        let files: Int
        let added: Int
        let removed: Int
        let diff: String
        let diffCut: Bool?

        private enum Key: String, CodingKey { case commits, commitCount, files, added, removed, diff, diffCut }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Key.self)
            commits = (try? c.decode([String].self, forKey: .commits)) ?? []
            commitCount = (try? c.decode(Int.self, forKey: .commitCount)) ?? commits.count
            files = (try? c.decode(Int.self, forKey: .files)) ?? 0
            added = (try? c.decode(Int.self, forKey: .added)) ?? 0
            removed = (try? c.decode(Int.self, forKey: .removed)) ?? 0
            diff = (try? c.decode(String.self, forKey: .diff)) ?? ""
            diffCut = try? c.decode(Bool.self, forKey: .diffCut)
        }
    }

    let changes: Changes?
    let blocked: String?
    let problem: String?
}

/// An open approval (`title`, `command`, `reason`, `options`), question (`message`, `fields`), proposed
/// decision (`text`, `rationale`) or draft to send (`title`, `text`, `note`, `action`, `editable`, `push`).
struct ConversationRequest: Decodable, Sendable {
    let id: String
    let kind: String
    let title: String?
    let command: String?
    let reason: String?
    let options: [ApprovalOption]?
    let message: String?
    let fields: [QuestionField]?
    let text: String?
    let rationale: String?
    let note: String?
    let action: String?
    let editable: Bool?
    let push: PushPreview?

    var isApproval: Bool { kind == "approval" }
}

/// How the running turn is going; the times are milliseconds since 1970.
struct TurnProgress: Decodable, Sendable {
    let startedAt: Double
    /// What the agent last reported doing; nil before it has.
    let step: String?
    let activeAt: Double
}

struct ConversationState: Decodable, Sendable {
    let conversationId: String
    let taskId: String
    let title: String
    let agent: String
    let model: String?
    let status: ConversationStatus
    let error: String?
    let held: String?
    let requests: [ConversationRequest]
    let read: PageRead?
    let folder: SessionFolder?
    var progress: TurnProgress?
}

/// One row in the list of sessions.
struct ConversationSummary: Decodable, Sendable {
    let conversationId: String
    let taskId: String
    let title: String
    let status: ConversationStatus
    /// Heading of the passage the session is about.
    let passage: String?
    /// Names the page when the session is listed on another one.
    let pageLabel: String
    let lastActiveAt: Double
    let startedAt: Double?
    let turns: Int?
    /// Why it can be read but not continued.
    let readOnly: String?
}

/// Refusals and reasons the daemon words exactly (conversations.ts).
enum ConversationMessage {
    static let removed = "Clip's access to this page was removed."
    static let inTerminal = "This session is open in your terminal."
}

/// The reply to an approval or a question.
enum ConversationAnswer: Sendable {
    case option(String)
    case values([String: JSONValue])
    case decline
    /// Accepts a draft with exactly this text.
    case post(String)
    /// The user changed a draft's text and has not decided.
    case edit(String)
}
