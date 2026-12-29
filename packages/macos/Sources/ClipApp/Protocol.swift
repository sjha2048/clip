// Swift mirror of the subset of packages/shared/src/{tasks,protocol}.ts that the
// desktop shell speaks. Field names and optionality follow the TypeScript types.
import Foundation

/// Opaque JSON, used to echo daemon-owned structures (the invocation snapshot) back unchanged.
enum JSONValue: Codable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() {
            self = .null
        } else if let bool = try? value.decode(Bool.self) {
            self = .bool(bool)
        } else if let number = try? value.decode(Double.self) {
            self = .number(number)
        } else if let string = try? value.decode(String.self) {
            self = .string(string)
        } else if let array = try? value.decode([JSONValue].self) {
            self = .array(array)
        } else {
            self = .object(try value.decode([String: JSONValue].self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .null: try value.encodeNil()
        case .bool(let bool): try value.encode(bool)
        case .number(let number):
            // Millisecond timestamps must stay integers on the wire.
            if number == number.rounded(), abs(number) < 9e15 {
                try value.encode(Int64(number))
            } else {
                try value.encode(number)
            }
        case .string(let string): try value.encode(string)
        case .array(let array): try value.encode(array)
        case .object(let object): try value.encode(object)
        }
    }
}

struct ChangeEntry: Decodable, Sendable {
    let kind: String
    let summary: String
    let section: String?
    let before: String?
    let after: String?
    let openUrl: String?
}

struct DurableTask: Decodable, Sendable {
    let taskId: String
    /// The page: passages of one page are separate tasks that share it.
    let scopedKey: String?
    let kind: String
    let label: String
    let pendingChanges: [ChangeEntry]
}

struct HarnessOption: Decodable, Sendable {
    let id: String
    let label: String
}

struct ApprovedProviderInfo: Decodable, Sendable {
    let id: String
}

struct ProviderModelsInfo: Decodable, Sendable {
    let provider: String
    let models: [String]
}

struct SavedChoiceInfo: Decodable, Sendable {
    let harness: String?
    let model: String?
}

struct EffectiveChoiceInfo: Decodable, Sendable {
    let harness: String
    let selector: String
}

/// What the daemon found out for the setup screen.
struct SetupCheck: Decodable, Sendable {
    let command: String
    /// "ready", "missing" or "broken"; anything else reads as broken.
    let status: String
    let error: String?
    /// Nil when it could not be read.
    let providers: [String]?
    let companion: Bool?
}

/// The harness and model of the Chrome side panel's sessions.
struct ModelStateInfo: Decodable, Sendable {
    let approvedProviders: [ApprovedProviderInfo]
    let harnesses: [HarnessOption]
    let models: [ProviderModelsInfo]
    let modelsByHarness: [String: [ProviderModelsInfo]]?
    let saved: SavedChoiceInfo
    let effective: EffectiveChoiceInfo?
    let reason: String?
}

struct PendingApproval: Decodable, Sendable {
    let summary: String
}

/// A next step taken from what is on the page.
struct Suggestion: Decodable, Sendable {
    let id: String
    let text: String
    let signals: [String]
}

/// Entries this build cannot read are left out, never failing the reply they came with.
struct SuggestionList: Decodable, Sendable {
    private struct Entry: Decodable {
        let suggestion: Suggestion?
        init(from decoder: Decoder) throws { suggestion = try? Suggestion(from: decoder) }
    }

    let items: [Suggestion]

    init(from decoder: Decoder) throws {
        items = ((try? [Entry](from: decoder)) ?? []).compactMap(\.suggestion)
    }
}

/// One target the user can pick when the page alone does not identify the task.
struct BindingCandidate: Decodable, Sendable {
    let task: DurableTask
    /// What this target's own profile captured. Never submit another target's.
    let snapshot: JSONValue
    let read: PageRead?
    let label: String
    let suggestions: SuggestionList?
}

struct InvocationResult: Decodable, Sendable {
    let invocationId: String
    let bindingStatus: String
    let ambiguityReason: String?
    let candidates: [BindingCandidate]?
    let task: DurableTask
    let snapshot: JSONValue?
    let read: PageRead?
    let pendingChanges: [ChangeEntry]
    let suggestions: SuggestionList?
}

struct ClipNotification: Decodable, Sendable {
    let id: String
    let taskId: String
    let conversationId: String?
    /// "approval", or "failed" for a draft that was not sent.
    let kind: String
    let returnUrl: String?
    let title: String
    let body: String
    let read: Bool
    let acted: Bool
}

struct MenuStatus: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        let task: DurableTask
        /// Drafts waiting for the user's approval.
        let approvals: [PendingApproval]
        /// The session that shows them.
        let conversationId: String?
    }

    let needsInput: [Entry]
    let notifications: [ClipNotification]
}

/// What a `task_folder` request does to the page's choice.
enum FolderChange: Sendable {
    case keep
    case clear
    case set(String)
}

enum ClientMessage: Sendable {
    case invoke(invocationId: String, url: String?, title: String?, taskId: String?)
    case taskFolder(taskId: String, change: FolderChange, list: Bool)
    case menuStatus
    case dismissSuggestion(taskId: String, suggestionId: String, signals: [String])
    case notificationOpen(notificationId: String)
    case modelState(refresh: Bool?)
    case setModelChoice(harness: String?, model: String?)
    case conversationStart(conversationId: String, taskId: String, prompt: String, snapshot: JSONValue?)
    /// `rejects`: the approval the message answers instead of allowing or rejecting it outright.
    case conversationPrompt(conversationId: String, prompt: String, rejects: String? = nil)
    case conversationOpen(conversationId: String)
    case conversationLeave(conversationId: String)
    case conversationAnswer(conversationId: String, requestId: String, answer: ConversationAnswer)
    case conversationStop(conversationId: String)
    case conversationTakeBack(conversationId: String)
    /// Without a task: what is going on anywhere, for the menu bar.
    case conversationList(taskId: String?)
    case conversationTerminal(conversationId: String)
    case setupCheck
}

extension ClientMessage: Encodable {
    private enum Key: String, CodingKey {
        case type, invocationId, url, title, taskId, snapshot, prompt, requestId, notificationId
        case harness, refresh, model, conversationId, optionId, values, decline, path, list, suggestionId, signals
        case rejects, text
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        switch self {
        case let .invoke(invocationId, url, title, taskId):
            try c.encode("invoke", forKey: .type)
            try c.encode(invocationId, forKey: .invocationId)
            try c.encodeIfPresent(url, forKey: .url)
            try c.encodeIfPresent(title, forKey: .title)
            try c.encodeIfPresent(taskId, forKey: .taskId)
        case let .taskFolder(taskId, change, list):
            try c.encode("task_folder", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            switch change {
            case .keep: break
            case .clear: try c.encodeNil(forKey: .path)
            case .set(let path): try c.encode(path, forKey: .path)
            }
            if list { try c.encode(true, forKey: .list) }
        case .menuStatus:
            try c.encode("menu_status", forKey: .type)
        case let .dismissSuggestion(taskId, suggestionId, signals):
            try c.encode("dismiss_suggestion", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(suggestionId, forKey: .suggestionId)
            try c.encode(signals, forKey: .signals)
        case let .notificationOpen(notificationId):
            try c.encode("notification_open", forKey: .type)
            try c.encode(notificationId, forKey: .notificationId)
        case let .modelState(refresh):
            try c.encode("model_state", forKey: .type)
            try c.encodeIfPresent(refresh, forKey: .refresh)
        case let .setModelChoice(harness, model):
            try c.encode("set_model_choice", forKey: .type)
            try c.encodeIfPresent(harness, forKey: .harness)
            try c.encodeIfPresent(model, forKey: .model)
        case let .conversationStart(conversationId, taskId, prompt, snapshot):
            try c.encode("conversation_start", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(prompt, forKey: .prompt)
            try c.encodeIfPresent(snapshot, forKey: .snapshot)
        case let .conversationPrompt(conversationId, prompt, rejects):
            try c.encode("conversation_prompt", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
            try c.encode(prompt, forKey: .prompt)
            try c.encodeIfPresent(rejects, forKey: .rejects)
        case let .conversationOpen(conversationId):
            try c.encode("conversation_open", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
        case let .conversationLeave(conversationId):
            try c.encode("conversation_leave", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
        case let .conversationAnswer(conversationId, requestId, answer):
            try c.encode("conversation_answer", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
            try c.encode(requestId, forKey: .requestId)
            switch answer {
            case .option(let optionId): try c.encode(optionId, forKey: .optionId)
            case .values(let values): try c.encode(values, forKey: .values)
            case .decline: try c.encode(true, forKey: .decline)
            case .post(let text):
                try c.encode("accept", forKey: .optionId)
                try c.encode(text, forKey: .text)
            case .edit(let text): try c.encode(text, forKey: .text)
            }
        case let .conversationStop(conversationId):
            try c.encode("conversation_stop", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
        case let .conversationTakeBack(conversationId):
            try c.encode("conversation_take_back", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
        case let .conversationList(taskId):
            try c.encode("conversation_list", forKey: .type)
            try c.encodeIfPresent(taskId, forKey: .taskId)
        case let .conversationTerminal(conversationId):
            try c.encode("conversation_terminal", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
        case .setupCheck:
            try c.encode("setup_check", forKey: .type)
        }
    }
}

/// `error` identifies the failed request when it can, so one request's failure never lands on another.
struct ServerError: Decodable, Sendable {
    let message: String
    let invocationId: String?
    let conversationId: String?
    let taskId: String?
}

enum ServerMessage: Sendable {
    case invoked(InvocationResult)
    case menuStatus(MenuStatus)
    case notification(ClipNotification)
    case modelState(ModelStateInfo)
    case error(ServerError)
    case conversationOpened(state: ConversationState, items: [ConversationItem])
    case conversationItems(conversationId: String, changes: [ItemChange])
    case conversationState(ConversationState)
    case conversationTakenBack(conversationId: String, held: String?)
    case conversationProgress(conversationId: String, progress: TurnProgress)
    case conversationList(taskId: String?, page: [ConversationSummary], elsewhere: [ConversationSummary])
    case taskFolder(FolderReply)
    case setupCheck(SetupCheck)
    /// Traffic meant for other clients.
    case other
}

extension ServerMessage: Decodable {
    private enum Key: String, CodingKey {
        case type, result, taskId, status, notification, state, items, conversationId, changes, page, elsewhere
        case held, progress, check
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .type) {
        case "invoked":
            self = .invoked(try c.decode(InvocationResult.self, forKey: .result))
        case "menu_status":
            self = .menuStatus(try c.decode(MenuStatus.self, forKey: .status))
        case "notification":
            self = .notification(try c.decode(ClipNotification.self, forKey: .notification))
        case "model_state":
            self = .modelState(try c.decode(ModelStateInfo.self, forKey: .state))
        case "task_folder":
            self = .taskFolder(try FolderReply(from: decoder))
        case "error":
            self = .error(try ServerError(from: decoder))
        case "conversation_opened":
            self = .conversationOpened(
                state: try c.decode(ConversationState.self, forKey: .state),
                items: try c.decode([ConversationItem].self, forKey: .items))
        case "conversation_items":
            self = .conversationItems(
                conversationId: try c.decode(String.self, forKey: .conversationId),
                changes: try c.decode([ItemChange].self, forKey: .changes))
        case "conversation_state":
            self = .conversationState(try c.decode(ConversationState.self, forKey: .state))
        case "conversation_taken_back":
            self = .conversationTakenBack(
                conversationId: try c.decode(String.self, forKey: .conversationId),
                held: try c.decodeIfPresent(String.self, forKey: .held))
        case "conversation_progress":
            self = .conversationProgress(
                conversationId: try c.decode(String.self, forKey: .conversationId),
                progress: try c.decode(TurnProgress.self, forKey: .progress))
        case "conversation_list":
            self = .conversationList(
                taskId: try c.decodeIfPresent(String.self, forKey: .taskId),
                page: try c.decode([ConversationSummary].self, forKey: .page),
                elsewhere: try c.decode([ConversationSummary].self, forKey: .elsewhere))
        case "setup_check":
            self = .setupCheck(try c.decode(SetupCheck.self, forKey: .check))
        default:
            self = .other
        }
    }
}
