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
    let id: String
    let kind: String
    let summary: String
    let section: String?
    let before: String?
    let after: String?
    let confidence: String
}

struct ActionSuggestion: Decodable, Sendable {
    let id: String
    let label: String
    let promptTemplate: String
    let kind: String
    let groundedIn: [String]
    let partial: Bool?
    let targetTaskId: String?
}

struct IdentityScope: Decodable, Sendable {
    let profile: String?
    let tenant: String?
    let account: String?
}

struct DecisionRecord: Decodable, Sendable {
    let id: String
    let text: String
    let rationale: String?
    let status: String
}

struct DurableTask: Decodable, Sendable {
    let taskId: String
    let artifactKey: String
    let scopedKey: String
    let kind: String
    let label: String
    let scope: IdentityScope?
    let returnUrl: String?
    let decisions: [DecisionRecord]
    let pendingChanges: [ChangeEntry]
    let activeRunId: String?
    let runIds: [String]?
    let harnessSessionId: String?
}

struct HarnessOption: Decodable, Sendable, Equatable {
    let id: String
    let label: String
}

struct ApprovedProviderInfo: Decodable, Sendable, Equatable {
    let id: String
    let hosts: [String]
    let defaultModel: String?
}

struct ProviderModelsInfo: Decodable, Sendable, Equatable {
    let provider: String
    let models: [String]
    let error: String?
}

struct SavedChoiceInfo: Decodable, Sendable, Equatable {
    let harness: String?
    let model: String?
}

struct EffectiveChoiceInfo: Decodable, Sendable, Equatable {
    let harness: String
    let provider: String
    let model: String
    let selector: String
}

struct DroppedExtensionInfo: Decodable, Sendable, Equatable {
    let name: String?
    let path: String
    let reason: String
}

struct ModelStateInfo: Decodable, Sendable {
    let approvedProviders: [ApprovedProviderInfo]
    let harnesses: [HarnessOption]
    let models: [ProviderModelsInfo]
    let modelsByHarness: [String: [ProviderModelsInfo]]?
    let saved: SavedChoiceInfo
    let effective: EffectiveChoiceInfo?
    let reason: String?
    let loading: Bool?
    let droppedExtensions: [String: [DroppedExtensionInfo]]?
    let loadedExtensions: [String: [String]]?
    let updatedAt: Double?
}

enum PtySessionState: String, Codable, Sendable {
    case running
    case idle
    case exited
}

enum PtyActivity: String, Codable, Sendable {
    case working
    case permission
    case question
    case finished
    case failed
    case interrupted
}

struct PtySessionInfo: Codable, Sendable, Equatable {
    let taskId: String
    let title: String
    let url: String?
    let harness: String
    let provider: String?
    let model: String?
    let modelSelector: String?
    let cwd: String
    let repoRoot: String?
    let state: PtySessionState
    let activity: PtyActivity?
    let exitCode: Int?
    let createdAt: Double
    let lastActivityAt: Double
}

struct PendingApproval: Decodable, Sendable {
    struct Payload: Decodable, Sendable {
        let body: String?
        let path: String?
        let line: Int?
        let branch: String?
        let commitSha: String?
    }

    let id: String
    let key: String
    let taskId: String?
    let runId: String?
    let kind: String
    let summary: String
    let payload: Payload
    let status: String
    let error: String?
}

struct RunEvent: Decodable, Sendable {
    let seq: Int
    let type: String
    let message: String?
}

struct InteractiveRequest: Decodable, Sendable {
    let requestId: String
    let runId: String
    let taskId: String
    let kind: String
    let title: String
    let message: String
    let options: [String]?
    let status: String
}

struct TaskRun: Decodable, Sendable {
    let runId: String
    let taskId: String
    let mode: String
    let status: String
    let prompt: String
    let submissionId: String
    let acknowledged: Bool
    let outputText: String
    let events: [RunEvent]
    let pendingRequest: InteractiveRequest?
    let error: String?
    let createdAt: Double

    var isActive: Bool { ["queued", "starting", "running", "needs_input"].contains(status) }
}

struct CrossSourceDiscrepancy: Decodable, Sendable {
    let id: String
    let summary: String
}

/// One target the user can pick when the page alone does not identify the task.
struct BindingCandidate: Decodable, Sendable {
    let task: DurableTask
    /// What this target's own profile captured. Never submit another target's.
    let snapshot: JSONValue
    let label: String
}

struct InvocationResult: Decodable, Sendable {
    let invocationId: String
    let bindingStatus: String
    let ambiguityReason: String?
    let candidates: [BindingCandidate]?
    let task: DurableTask
    let activeRun: TaskRun?
    let siblingTasks: [DurableTask]
    let snapshot: JSONValue?
    let pendingChanges: [ChangeEntry]
    let suggestions: [ActionSuggestion]
    let discrepancies: [CrossSourceDiscrepancy]
    let harnessReady: Bool
    let harnessHint: String?
    let coverage: String
    let coverageLabel: String
}

struct ClipNotification: Decodable, Sendable {
    let id: String
    let taskId: String
    let runId: String?
    let returnUrl: String?
    let kind: String
    let title: String
    let body: String
    let read: Bool
    let acted: Bool
}

struct MenuStatus: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        let task: DurableTask
        let run: TaskRun?
        let pendingRequest: InteractiveRequest?
        let approvals: [PendingApproval]?
    }

    let needsInput: [Entry]
    let running: [Entry]
    let recentlyFinished: [Entry]
    let notifications: [ClipNotification]
}

enum ClientMessage: Sendable {
    case invoke(invocationId: String, url: String?, title: String?, taskId: String?)
    case refreshSource(taskId: String, invocationId: String, selection: String, capturedAt: Int64)
    case acknowledgeChanges(taskId: String)
    case submitPrompt(submissionId: String, taskId: String, prompt: String, continueTaskId: String?, snapshot: JSONValue?)
    case answerRequest(taskId: String, runId: String, requestId: String, answer: String)
    case cancelRun(taskId: String, runId: String)
    case menuStatus
    case getTask(taskId: String)
    case notificationOpen(notificationId: String)
    case approvalDecide(key: String, id: String, decision: String)
    case decideDecision(taskId: String, decisionId: String, decision: String, text: String?)
    case previewBrief(taskId: String)
    case ptyAttach(
        taskId: String,
        cols: Int,
        rows: Int,
        prompt: String?,
        harness: String?,
        cwd: String?,
        url: String?,
        title: String?,
        clipboardText: String?
    )
    case ptyDetach(taskId: String)
    case ptyInput(taskId: String, data: String, encoding: String?)
    case ptyResize(taskId: String, cols: Int, rows: Int)
    case ptyKill(taskId: String)
    case ptyList
    case modelState(refresh: Bool?)
    case setModelChoice(harness: String?, model: String?)
    case conversationStart(conversationId: String, taskId: String, prompt: String, snapshot: JSONValue?)
    case conversationPrompt(conversationId: String, prompt: String)
    case conversationOpen(conversationId: String)
    case conversationLeave(conversationId: String)
    case conversationAnswer(conversationId: String, requestId: String, answer: ConversationAnswer)
    case conversationStop(conversationId: String)
    /// Without a task: what is going on anywhere, for the menu bar.
    case conversationList(taskId: String?)
    case conversationTerminal(conversationId: String)
}

extension ClientMessage: Encodable {
    private enum Key: String, CodingKey {
        case type, invocationId, url, title, taskId, snapshot, submissionId, prompt, continueTaskId
        case runId, requestId, answer, notificationId, key, id, decision, decisionId, text
        case cols, rows, harness, cwd, clipboardText, data, encoding, refresh, model
        case conversationId, optionId, values, decline
    }

    private struct SelectionSnapshot: Encodable {
        let selection: String
        let coverage = "selection-only"
        let accessState = "authorized"
        let capturedAt: Int64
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
        case let .refreshSource(taskId, invocationId, selection, capturedAt):
            try c.encode("refresh_source", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(invocationId, forKey: .invocationId)
            try c.encode(SelectionSnapshot(selection: selection, capturedAt: capturedAt), forKey: .snapshot)
        case let .acknowledgeChanges(taskId):
            try c.encode("acknowledge_changes", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
        case let .submitPrompt(submissionId, taskId, prompt, continueTaskId, snapshot):
            try c.encode("submit_prompt", forKey: .type)
            try c.encode(submissionId, forKey: .submissionId)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(prompt, forKey: .prompt)
            try c.encodeIfPresent(continueTaskId, forKey: .continueTaskId)
            try c.encodeIfPresent(snapshot, forKey: .snapshot)
        case let .answerRequest(taskId, runId, requestId, answer):
            try c.encode("answer_request", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(runId, forKey: .runId)
            try c.encode(requestId, forKey: .requestId)
            try c.encode(answer, forKey: .answer)
        case let .cancelRun(taskId, runId):
            try c.encode("cancel_run", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(runId, forKey: .runId)
        case .menuStatus:
            try c.encode("menu_status", forKey: .type)
        case let .getTask(taskId):
            try c.encode("get_task", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
        case let .notificationOpen(notificationId):
            try c.encode("notification_open", forKey: .type)
            try c.encode(notificationId, forKey: .notificationId)
        case let .approvalDecide(key, id, decision):
            try c.encode("approval_decide", forKey: .type)
            try c.encode(key, forKey: .key)
            try c.encode(id, forKey: .id)
            try c.encode(decision, forKey: .decision)
        case let .decideDecision(taskId, decisionId, decision, text):
            try c.encode("decide_decision", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(decisionId, forKey: .decisionId)
            try c.encode(decision, forKey: .decision)
            try c.encodeIfPresent(text, forKey: .text)
        case let .previewBrief(taskId):
            try c.encode("preview_brief", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
        case let .ptyAttach(taskId, cols, rows, prompt, harness, cwd, url, title, clipboardText):
            try c.encode("pty_attach", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(cols, forKey: .cols)
            try c.encode(rows, forKey: .rows)
            try c.encodeIfPresent(prompt, forKey: .prompt)
            try c.encodeIfPresent(harness, forKey: .harness)
            try c.encodeIfPresent(cwd, forKey: .cwd)
            try c.encodeIfPresent(url, forKey: .url)
            try c.encodeIfPresent(title, forKey: .title)
            try c.encodeIfPresent(clipboardText, forKey: .clipboardText)
        case let .ptyDetach(taskId):
            try c.encode("pty_detach", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
        case let .ptyInput(taskId, data, encoding):
            try c.encode("pty_input", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(data, forKey: .data)
            try c.encodeIfPresent(encoding, forKey: .encoding)
        case let .ptyResize(taskId, cols, rows):
            try c.encode("pty_resize", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
            try c.encode(cols, forKey: .cols)
            try c.encode(rows, forKey: .rows)
        case let .ptyKill(taskId):
            try c.encode("pty_kill", forKey: .type)
            try c.encode(taskId, forKey: .taskId)
        case .ptyList:
            try c.encode("pty_list", forKey: .type)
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
        case let .conversationPrompt(conversationId, prompt):
            try c.encode("conversation_prompt", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
            try c.encode(prompt, forKey: .prompt)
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
            }
        case let .conversationStop(conversationId):
            try c.encode("conversation_stop", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
        case let .conversationList(taskId):
            try c.encode("conversation_list", forKey: .type)
            try c.encodeIfPresent(taskId, forKey: .taskId)
        case let .conversationTerminal(conversationId):
            try c.encode("conversation_terminal", forKey: .type)
            try c.encode(conversationId, forKey: .conversationId)
        }
    }
}

/// `error` identifies the failed request when it can, so one request's failure never lands on another.
struct ServerError: Decodable, Sendable {
    let message: String
    let key: String?
    let invocationId: String?
    let submissionId: String?
    let taskId: String?
    let conversationId: String?
}

enum ServerMessage: Sendable {
    case invoked(InvocationResult)
    case runAccepted(submissionId: String, taskId: String, run: TaskRun)
    case runUpdated(taskId: String, run: TaskRun)
    case menuStatus(MenuStatus)
    case taskDetail(task: DurableTask, runs: [TaskRun])
    case notification(ClipNotification)
    case approvals(key: String, approvals: [PendingApproval])
    case briefPreview(taskId: String, brief: String)
    case ptyOutput(taskId: String, data: String, replay: Bool)
    case ptyStatus(
        taskId: String,
        state: PtySessionState,
        activity: PtyActivity?,
        exitCode: Int?,
        harness: String?,
        provider: String?,
        model: String?,
        modelSelector: String?,
        cwd: String?,
        repoRoot: String?,
        title: String?,
        url: String?,
        lastActivityAt: Double?
    )
    case ptySessions([PtySessionInfo])
    case modelState(ModelStateInfo)
    case error(ServerError)
    case conversationOpened(state: ConversationState, items: [ConversationItem])
    case conversationItems(conversationId: String, changes: [ItemChange])
    case conversationState(ConversationState)
    case conversationList(taskId: String?, page: [ConversationSummary], elsewhere: [ConversationSummary])
    /// Terminal/session traffic meant for other clients.
    case other
}

extension ServerMessage: Decodable {
    private enum Key: String, CodingKey {
        case type, result, submissionId, taskId, run, status, task, runs, notification, key, approvals, brief
        case data, replay, state, activity, exitCode, harness, provider, model, modelSelector, cwd, repoRoot, title, url, lastActivityAt, sessions
        case items, conversationId, changes, page, elsewhere
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .type) {
        case "invoked":
            self = .invoked(try c.decode(InvocationResult.self, forKey: .result))
        case "run_accepted":
            self = .runAccepted(
                submissionId: try c.decode(String.self, forKey: .submissionId),
                taskId: try c.decode(String.self, forKey: .taskId),
                run: try c.decode(TaskRun.self, forKey: .run))
        case "run_updated":
            self = .runUpdated(
                taskId: try c.decode(String.self, forKey: .taskId),
                run: try c.decode(TaskRun.self, forKey: .run))
        case "menu_status":
            self = .menuStatus(try c.decode(MenuStatus.self, forKey: .status))
        case "task_detail":
            self = .taskDetail(
                task: try c.decode(DurableTask.self, forKey: .task),
                runs: try c.decode([TaskRun].self, forKey: .runs))
        case "notification":
            self = .notification(try c.decode(ClipNotification.self, forKey: .notification))
        case "approvals":
            self = .approvals(
                key: try c.decode(String.self, forKey: .key),
                approvals: try c.decode([PendingApproval].self, forKey: .approvals))
        case "brief_preview":
            self = .briefPreview(
                taskId: try c.decode(String.self, forKey: .taskId),
                brief: try c.decode(String.self, forKey: .brief))
        case "pty_output":
            self = .ptyOutput(
                taskId: try c.decode(String.self, forKey: .taskId),
                data: try c.decode(String.self, forKey: .data),
                replay: try c.decodeIfPresent(Bool.self, forKey: .replay) ?? false)
        case "pty_status":
            self = .ptyStatus(
                taskId: try c.decode(String.self, forKey: .taskId),
                state: try c.decode(PtySessionState.self, forKey: .state),
                activity: try c.decodeIfPresent(PtyActivity.self, forKey: .activity),
                exitCode: try c.decodeIfPresent(Int.self, forKey: .exitCode),
                harness: try c.decodeIfPresent(String.self, forKey: .harness),
                provider: try c.decodeIfPresent(String.self, forKey: .provider),
                model: try c.decodeIfPresent(String.self, forKey: .model),
                modelSelector: try c.decodeIfPresent(String.self, forKey: .modelSelector),
                cwd: try c.decodeIfPresent(String.self, forKey: .cwd),
                repoRoot: try c.decodeIfPresent(String.self, forKey: .repoRoot),
                title: try c.decodeIfPresent(String.self, forKey: .title),
                url: try c.decodeIfPresent(String.self, forKey: .url),
                lastActivityAt: try c.decodeIfPresent(Double.self, forKey: .lastActivityAt))
        case "pty_sessions":
            self = .ptySessions(try c.decode([PtySessionInfo].self, forKey: .sessions))
        case "model_state":
            self = .modelState(try c.decode(ModelStateInfo.self, forKey: .state))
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
        case "conversation_list":
            self = .conversationList(
                taskId: try c.decodeIfPresent(String.self, forKey: .taskId),
                page: try c.decode([ConversationSummary].self, forKey: .page),
                elsewhere: try c.decode([ConversationSummary].self, forKey: .elsewhere))
        default:
            self = .other
        }
    }
}

enum DisplayName {
    static func kind(_ kind: String) -> String {
        switch kind {
        case "github-pr": "GitHub PR"
        case "github-issue": "GitHub Issue"
        case "github-run": "GitHub Run"
        case "github-repo": "GitHub"
        case "jira": "Jira"
        case "confluence": "Confluence"
        case "notion": "Notion"
        case "slack": "Slack"
        case "figma": "Figma"
        case "page": "Web"
        case "scratch": "Scratch"
        default: kind
        }
    }

    /// What the user needs to know about how much was read; nil when it was the whole page.
    static func coverage(_ coverage: String) -> String? {
        switch coverage {
        case "partial": "Part of the page"
        case "selection-only": "Selected text"
        case "url-only": "Page address only"
        case "unavailable": "Page not read"
        default: nil
        }
    }

    static func runStatus(_ status: String) -> String {
        switch status {
        case "queued", "starting": "Starting"
        case "running": "Running"
        case "needs_input": "Waiting for you"
        case "completed": "Done"
        case "failed": "Failed"
        case "cancelled": "Cancelled"
        default: "Outcome unknown"
        }
    }
}
