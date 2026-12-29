/**
 * Shared wire protocol between:
 *   Chrome Side Panel <--(Chrome Native Messaging)--> Native Host Shim <--(Unix Socket NDJSON)--> Local Daemon
 *
 * Every message is a single JSON object. Over the Unix socket messages are
 * newline-delimited (NDJSON). Over Chrome Native Messaging each message is
 * prefixed with a 4-byte little-endian uint32 byte length.
 */

import type { Artifact, ArtifactKind, IdentityScope, PageContext } from "./artifact.ts";
import type {
  ConversationItem,
  TurnProgress,
  ConversationItemChange,
  ConversationState,
  ConversationSummary,
  QuestionValue,
} from "./conversation.ts";
import type {
  ClipNotification,
  DurableTask,
  InvocationResult,
  MenuStatus,
  RecallResultItem,
  SourceSnapshot,
  TaskFolder,
} from "./tasks.ts";

/** What the browser companion read from one tab. */
export type PageCapture = Pick<
  SourceSnapshot,
  "title" | "selection" | "text" | "focus" | "structured" | "coverage" | "accessState" | "revision" | "sourceLinks"
> & { url: string };

export type MemoryEntryInput =
  | { kind: "decision"; text: string; rationale?: string; evidenceUrl?: string; evidenceExcerpt?: string }
  | { kind: "failed-attempt"; text: string; reason: string; retryCondition?: string }
  | { kind: "question"; text: string }
  | { kind: "note"; section: "notes" | "dismissed"; text: string };

export interface HarnessDescriptor {
  id: string;
  label: string;
}

/** One provider Clip may use. Ordered by preference. Empty hosts never match. */
export interface ApprovedProvider {
  id: string;
  /** Hostnames only, no scheme, port or path. Supports a leading `*.` wildcard. */
  hosts: string[];
  defaultModel?: string;
}

export interface ProviderModels {
  provider: string;
  models: string[];
  error?: string;
}

export interface DroppedExtension {
  /** Extension or package name; acceptable as an entry in config.json allowedExtensions. */
  name: string;
  path: string;
  reason: string;
}

export interface SavedModelChoice {
  harness?: string;
  model?: string;
}

export interface EffectiveModelChoice {
  harness: string;
  provider: string;
  model: string;
  selector: string;
}

export interface ModelState {
  /** Ordered approved providers from config, or the fail-closed default. */
  approvedProviders: ApprovedProvider[];
  /** Built-in harnesses installed on this machine, in automatic pick order. */
  harnesses: HarnessDescriptor[];
  /** Models for each approved provider under the effective harness. */
  models: ProviderModels[];
  /** Cached per-harness model lists, keyed by harness id. */
  modelsByHarness?: Record<string, ProviderModels[]>;
  /** The persisted user choice, when present. */
  saved: SavedModelChoice;
  /** The choice a new session would use now. */
  effective?: EffectiveModelChoice;
  /** Why the effective choice differs from the saved one, or why no launch is possible. */
  reason?: string;
  /** True while a background model listing is running. */
  loading?: boolean;
  /** Global extensions explicitly loaded or dropped for each harness. */
  droppedExtensions?: Record<string, DroppedExtension[]>;
  /** Loaded global extension paths. */
  loadedExtensions?: Record<string, string[]>;
  updatedAt: number;
}

export interface LocalRepoDescriptor {
  path: string;
  name: string;
  remote?: string;
}

export interface WorkstreamArtifactEntry {
  key: string;
  sessionId: string;
  label: string;
  kind: ArtifactKind;
  url?: string;
  repoRoot?: string;
}

export interface WorkstreamInfo {
  id: string;
  name: string;
  artifacts: WorkstreamArtifactEntry[];
  memoryFile: string;
  updatedAt: number;
}

export interface PrThreadComment {
  id: number;
  author: string;
  body: string;
  createdAt: string;
  url?: string;
}

export interface PrThread {
  /** GraphQL ReviewThread node ID (used to resolve thread). */
  id: string;
  /** First comment's REST databaseId (used to post a reply). */
  commentId: number;
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  comments: PrThreadComment[];
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  headSha: string;
  dirty: boolean;
}

export type OutboundActionKind =
  | "pr-reply"
  | "pr-comment"
  | "git-push"
  | "pr-resolve-thread"
  | "slack-reply"
  | "jira-transition"
  | "doc-edit";

export interface OutboundActionPayload {
  host?: string;
  owner?: string;
  repo?: string;
  prNumber?: number;
  threadId?: string;
  commentId?: number;
  path?: string;
  line?: number;
  body?: string;
  resolveThread?: boolean;
  worktreePath?: string;
  branch?: string;
  commitSha?: string;
  /** Where the remote branch was when a push was drafted, as the daemon read it; null if it was not there. */
  remoteSha?: string | null;
}

export interface PendingApproval {
  id: string;
  key: string;
  /** Task of the session that drafted the action, when it belongs to one. */
  taskId?: string;
  kind: OutboundActionKind;
  summary: string;
  payload: OutboundActionPayload;
  /** The user changed `payload.body` from what the agent drafted. */
  edited?: true;
  /** "sending": approved, and its outcome is not known yet. */
  status: "pending" | "sending" | "approved" | "rejected" | "failed";
  result?: string;
  error?: string;
  createdAt: number;
  decidedAt?: number;
}

export interface SessionInfo {
  /** Logical artifact/session key (e.g. "scratch", "gh:owner/repo#42"). */
  key: string;
  /** Sanitized pi-compatible session ID (starts/ends alphanumeric; [A-Za-z0-9._-]). */
  sessionId: string;
  /** Harness ID (e.g. "pi"). */
  harness: string;
  /** Provider and model selected for this session, when one was resolved. */
  provider?: string;
  model?: string;
  modelSelector?: string;
  /** Working directory of the PTY process (matched local checkout or artifact workspace). */
  cwd: string;
  /** Matched local git repository root, if one was found for this artifact. */
  repoRoot?: string;
  /** Path to the live page context markdown file on disk. */
  contextFile?: string;
  /** Path to the persistent artifact memory markdown file on disk. */
  memoryFile?: string;
  /** Path to the computed lastSeen delta markdown file, when changes were detected. */
  deltaFile?: string;
  /** Linked workstream ID, if this artifact belongs to a workstream. */
  workstream?: string;
  /** Active throwaway git worktree path when operating in author-loop mode. */
  worktreePath?: string;
  /** OS PID of the running PTY child, or null if exited. */
  pid: number | null;
  /** Whether the PTY process is currently alive. */
  alive: boolean;
  /** Exit code if exited, else null. */
  exitCode: number | null;
  /** Unix ms timestamp when session was created. */
  createdAt: number;
}

/** What the Mac app's setup screen needs to know, found without a model request. */
export interface SetupCheck {
  /** The command the window runs, from config.json or the default. */
  command: string;
  /** `missing`: not on the PATH the daemon uses. `broken`: found, but it did not start. */
  status: "ready" | "missing" | "broken";
  /** Why it did not start. */
  error?: string;
  /** Model providers the agent has credentials for, when that could be read. Empty means none. */
  providers?: string[];
  /** A browser companion is connected. */
  companion: boolean;
}

export type ClientMessage =
  | {
      type: "attach";
      key: string;
      cols: number;
      rows: number;
      /** Optional working directory override; defaults to matched repo or per-key workspace dir. */
      cwd?: string;
      /** Optional harness ID used only when spawning a new session. */
      harness?: string;
      /** Optional parsed artifact metadata for repo matching & context files. */
      artifact?: Artifact;
      /** Optional live page context snapshot from the active browser tab. */
      context?: PageContext;
    }
  | {
      type: "input";
      key: string;
      /** UTF-8 string (including control sequences) to write to PTY. */
      data: string;
    }
  | {
      type: "resize";
      key: string;
      cols: number;
      rows: number;
    }
  | {
      type: "detach";
      key: string;
    }
  | {
      type: "kill";
      key: string;
    }
  | {
      type: "restart";
      key: string;
      cols: number;
      rows: number;
      cwd?: string;
      /** Optional harness ID to launch after restarting. */
      harness?: string;
      /** Optional parsed artifact metadata. */
      artifact?: Artifact;
      /** Optional live page context snapshot. */
      context?: PageContext;
    }
  | {
      type: "context";
      key: string;
      artifact?: Artifact;
      context: PageContext;
    }
  | {
      type: "list";
    }
  | {
      type: "harnesses";
    }
  | {
      type: "model_state";
      /** Refresh cached model listings before replying. */
      refresh?: boolean;
    }
  | {
      type: "set_model_choice";
      /** Persist a new saved harness. Null or empty clears it. */
      harness?: string | null;
      /** Persist a new saved `provider/model`. Null or empty clears it. */
      model?: string | null;
    }
  | {
      type: "repos";
    }
  | {
      type: "pin_repo";
      key: string;
      repoRoot: string | null;
      cols: number;
      rows: number;
      harness?: string;
      artifact?: Artifact;
      context?: PageContext;
    }
  | {
      type: "workstreams";
    }
  | {
      type: "link_workstream";
      key: string;
      workstream: string | null;
      artifact?: Artifact;
    }
  | {
      type: "pr_threads";
      key: string;
      artifact: Artifact;
    }
  | {
      type: "address_thread";
      key: string;
      cols: number;
      rows: number;
      harness?: string;
      artifact: Artifact;
      context?: PageContext;
      thread: PrThread;
    }
  | {
      type: "pr_worktree_remove";
      key: string;
      cols: number;
      rows: number;
      harness?: string;
      artifact?: Artifact;
      context?: PageContext;
      force?: boolean;
    }
  | {
      type: "approvals";
      key: string;
    }
  | {
      type: "approval_decide";
      key: string;
      id: string;
      decision: "approve" | "reject";
    }
  | {
      type: "notify_approvals";
      key: string;
    }
  | ({
      type: "invoke";
      invocationId: string;
      scope?: IdentityScope;
      /** Optional existing taskId to inspect directly (e.g. from notification or menu bar). */
      taskId?: string;
    } & Partial<PageCapture>)
  | {
      type: "refresh_source";
      taskId: string;
      /** Echoed in the `invoked` reply. */
      invocationId: string;
      snapshot: Partial<SourceSnapshot>;
    }
  | {
      type: "acknowledge_changes";
      taskId: string;
    }
  | {
      /** The folder a new session on the task's page would run in, answered with `task_folder`. */
      type: "task_folder";
      taskId: string;
      /** Present to choose a folder for the page first; null drops the choice. */
      path?: string | null;
      /** Also list the checkouts the user can choose from. */
      list?: boolean;
    }
  | {
      /** Sent once by the browser companion so the daemon can ask it for captures. */
      type: "companion_hello";
      /** Random ID stored per browser profile. */
      profile: string;
    }
  | {
      type: "capture_result";
      requestId: string;
      /** Absent when this profile's active tab is not the requested page. */
      capture?: PageCapture;
    }
  | {
      type: "preview_brief";
      taskId: string;
    }
  | {
      type: "decide_decision";
      taskId: string;
      decisionId: string;
      decision: "accept" | "reject" | "amend";
      /** Replacement text, required for "amend". */
      text?: string;
    }
  | {
      /** Sent by the `clip` CLI from inside a task's session. */
      type: "record_memory";
      taskId: string;
      entry: MemoryEntryInput;
    }
  | {
      type: "revoke_source";
      sourceKey: string;
    }
  | {
      type: "restore_source";
      sourceKey: string;
    }
  | {
      type: "menu_status";
    }
  | {
      /** The user does not want this suggestion on the task's page. No reply. */
      type: "dismiss_suggestion";
      taskId: string;
      suggestionId: string;
      signals: string[];
    }
  | {
      type: "get_task";
      taskId: string;
    }
  | {
      type: "notification_open";
      notificationId: string;
    }
  | {
      type: "notification_dismiss";
      notificationId: string;
    }
  | {
      type: "recall_query";
      query: string;
      taskId?: string;
      limit?: number;
      /** Restrict results to the task and its explicitly linked sources (used by agents). */
      linkedOnly?: boolean;
    }
  | {
      type: "conversation_start";
      /** UUID made by the client. Repeating it never starts a second conversation. */
      conversationId: string;
      taskId: string;
      prompt: string;
      snapshot?: SourceSnapshot;
    }
  | {
      /** During a turn the message is held, appended to an already held one with a blank line. */
      type: "conversation_prompt";
      conversationId: string;
      prompt: string;
      /**
       * An open approval that the message answers: it is rejected, and the turn ends so that the
       * message is heard at once. A request no longer open leaves an ordinary message.
       */
      rejects?: string;
    }
  | {
      /** Snapshot plus live changes for this client; loads from the agent if needed. */
      type: "conversation_open";
      conversationId: string;
    }
  | {
      /** Stop sending items to this client. The work goes on. */
      type: "conversation_leave";
      conversationId: string;
    }
  | {
      type: "conversation_answer";
      conversationId: string;
      requestId: string;
      optionId?: string;
      values?: Record<string, QuestionValue>;
      decline?: true;
      /**
       * A draft's text as the user changed it. With `optionId` exactly this is posted; alone it is
       * only kept with the draft.
       */
      text?: string;
    }
  | {
      /** Also drops the held message. */
      type: "conversation_stop";
      conversationId: string;
    }
  | {
      /** Drops the held message and returns it to this client, if it is still held. */
      type: "conversation_take_back";
      conversationId: string;
    }
  | {
      type: "conversation_list";
      taskId?: string;
    }
  | {
      /** Closes Clip's own process for it, then opens the session in the user's terminal app. */
      type: "conversation_terminal";
      conversationId: string;
    }
  | {
      type: "setup_check";
    }
  | {
      type: "ping";
    };

export type ServerMessage =
  | {
      type: "attached";
      session: SessionInfo;
      /** True if this attach reconnected to an already-running PTY. */
      reattached: boolean;
    }
  | {
      type: "out";
      key: string;
      /** UTF-8 chunk of terminal output (live or replay). */
      data: string;
      /** True when this chunk is part of the initial screen replay on attach. */
      replay?: boolean;
    }
  | {
      type: "exit";
      key: string;
      code: number;
    }
  | {
      type: "sessions";
      sessions: SessionInfo[];
    }
  | {
      type: "harnesses";
      harnesses: HarnessDescriptor[];
      defaultHarness: string;
    }
  | {
      type: "model_state";
      state: ModelState;
    }
  | {
      type: "repos";
      repos: LocalRepoDescriptor[];
    }
  | {
      type: "task_folder";
      taskId: string;
      /** Absent when access to the page was removed. */
      folder?: TaskFolder;
      checkouts?: LocalRepoDescriptor[];
      /** Folders chosen lately, those for pages from the same place first. */
      recent?: string[];
    }
  | {
      type: "workstreams";
      workstreams: WorkstreamInfo[];
    }
  | {
      type: "pr_threads";
      key: string;
      threads: PrThread[];
      worktree?: WorktreeInfo;
    }
  | {
      type: "approvals";
      key: string;
      approvals: PendingApproval[];
    }
  | {
      type: "error";
      message: string;
      key?: string;
      conversationId?: string;
      /** Identify the request that failed, so a client never blames another one. */
      invocationId?: string;
      taskId?: string;
    }
  | {
      type: "capture_request";
      requestId: string;
      url: string;
    }
  | {
      type: "brief_preview";
      taskId: string;
      brief: string;
    }
  | {
      type: "invoked";
      result: InvocationResult;
    }
  | {
      type: "menu_status";
      status: MenuStatus;
    }
  | {
      type: "setup_check";
      check: SetupCheck;
    }
  | {
      type: "task_detail";
      task: DurableTask;
    }
  | {
      type: "notification";
      notification: ClipNotification;
    }
  | {
      type: "recall_results";
      query: string;
      results: RecallResultItem[];
    }
  | {
      type: "conversation_opened";
      state: ConversationState;
      items: ConversationItem[];
    }
  | {
      /** A new ID adds an item at the end, a known one replaces it, `append` adds reply text. */
      type: "conversation_items";
      conversationId: string;
      changes: ConversationItemChange[];
    }
  | {
      type: "conversation_state";
      state: ConversationState;
    }
  | {
      /** The held message dropped for a `conversation_take_back`; absent if it was already sent. */
      type: "conversation_taken_back";
      conversationId: string;
      held?: string;
    }
  | {
      /** To those who have the conversation open, when the running turn's step or last event moved. */
      type: "conversation_progress";
      conversationId: string;
      progress: TurnProgress;
    }
  | {
      type: "conversation_list";
      taskId?: string;
      page: ConversationSummary[];
      elsewhere: ConversationSummary[];
    }
  | {
      type: "pong";
      /** Daemon package version; older daemons omit it. */
      version?: string;
    };

/**
 * Maximum UTF-8 bytes per `out` data chunk so JSON-serialized frames stay well
 * below Chrome Native Messaging's 1 MiB host->extension message limit.
 */
export const MAX_OUT_CHUNK_BYTES = 32 * 1024;

/**
 * Convert an arbitrary artifact/session key into a valid pi `--session-id`:
 * must start and end with [A-Za-z0-9] and contain only [A-Za-z0-9._-].
 */
export function keyToSessionId(key: string): string {
  const cleaned = key
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  if (cleaned.length === 0) {
    return "clip-default";
  }
  return `clip-${cleaned}`.slice(0, 96).replace(/[^A-Za-z0-9]+$/, "") || "clip-default";
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Conversation IDs become file names, so nothing but a UUID is taken for one. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** The values of an answered question, by field name. */
function isAnswerValues(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(
    (entry) =>
      typeof entry === "string" ||
      typeof entry === "number" ||
      typeof entry === "boolean" ||
      (Array.isArray(entry) && entry.every((item) => typeof item === "string")),
  );
}

export function isClientMessage(value: unknown): value is ClientMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case "attach":
    case "restart":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        typeof v.cols === "number" &&
        typeof v.rows === "number" &&
        (v.harness === undefined || (typeof v.harness === "string" && v.harness.length > 0))
      );
    case "input":
      return typeof v.key === "string" && typeof v.data === "string";
    case "resize":
      return (
        typeof v.key === "string" &&
        typeof v.cols === "number" &&
        typeof v.rows === "number"
      );
    case "context":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        typeof v.context === "object" &&
        v.context !== null &&
        typeof (v.context as Record<string, unknown>).url === "string"
      );
    case "detach":
    case "kill":
      return typeof v.key === "string" && v.key.length > 0;
    case "pin_repo":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        (v.repoRoot === null || (typeof v.repoRoot === "string" && v.repoRoot.length > 0)) &&
        typeof v.cols === "number" &&
        typeof v.rows === "number"
      );
    case "link_workstream":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        (v.workstream === null || (typeof v.workstream === "string" && v.workstream.trim().length > 0))
      );
    case "pr_threads":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        typeof v.artifact === "object" &&
        v.artifact !== null
      );
    case "address_thread":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        typeof v.cols === "number" &&
        typeof v.rows === "number" &&
        typeof v.artifact === "object" &&
        v.artifact !== null &&
        typeof v.thread === "object" &&
        v.thread !== null
      );
    case "pr_worktree_remove":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        typeof v.cols === "number" &&
        typeof v.rows === "number"
      );
    case "approvals":
    case "notify_approvals":
      return typeof v.key === "string" && v.key.length > 0;
    case "approval_decide":
      return (
        typeof v.key === "string" &&
        v.key.length > 0 &&
        typeof v.id === "string" &&
        v.id.length > 0 &&
        (v.decision === "approve" || v.decision === "reject")
      );
    case "invoke":
      return typeof v.invocationId === "string" && v.invocationId.length > 0;
    case "refresh_source":
      return (
        typeof v.taskId === "string" &&
        v.taskId.length > 0 &&
        typeof v.invocationId === "string" &&
        typeof v.snapshot === "object" &&
        v.snapshot !== null
      );
    case "acknowledge_changes":
    case "get_task":
      return typeof v.taskId === "string" && v.taskId.length > 0;
    case "task_folder":
      return (
        isId(v.taskId) &&
        (v.path === undefined || v.path === null || (typeof v.path === "string" && v.path.startsWith("/"))) &&
        (v.list === undefined || typeof v.list === "boolean")
      );
    case "dismiss_suggestion":
      return isId(v.taskId) && isId(v.suggestionId) && Array.isArray(v.signals) && v.signals.every(isId);
    case "companion_hello":
      return typeof v.profile === "string" && v.profile.length > 0;
    case "capture_result":
      return (
        typeof v.requestId === "string" &&
        (v.capture === undefined ||
          (typeof v.capture === "object" &&
            v.capture !== null &&
            typeof (v.capture as Record<string, unknown>).url === "string"))
      );
    case "preview_brief":
      return typeof v.taskId === "string" && v.taskId.length > 0;
    case "decide_decision":
      return (
        typeof v.taskId === "string" &&
        typeof v.decisionId === "string" &&
        (v.decision === "accept" ||
          v.decision === "reject" ||
          (v.decision === "amend" && typeof v.text === "string" && v.text.trim().length > 0))
      );
    case "record_memory": {
      const entry = v.entry as Record<string, unknown> | null | undefined;
      return (
        typeof v.taskId === "string" &&
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.text === "string" &&
        entry.text.trim().length > 0 &&
        (entry.kind === "decision" ||
          entry.kind === "question" ||
          (entry.kind === "note" && (entry.section === "notes" || entry.section === "dismissed")) ||
          (entry.kind === "failed-attempt" && typeof entry.reason === "string"))
      );
    }
    case "revoke_source":
    case "restore_source":
      return typeof v.sourceKey === "string" && v.sourceKey.length > 0;
    case "notification_open":
    case "notification_dismiss":
      return typeof v.notificationId === "string" && v.notificationId.length > 0;
    case "recall_query":
      return typeof v.query === "string";
    case "model_state":
      return v.refresh === undefined || typeof v.refresh === "boolean";
    case "set_model_choice":
      return (
        (v.harness === undefined ||
          v.harness === null ||
          (typeof v.harness === "string" && v.harness.length > 0)) &&
        (v.model === undefined ||
          v.model === null ||
          (typeof v.model === "string" && v.model.length > 0))
      );
    case "conversation_start":
      return (
        isUuid(v.conversationId) &&
        isId(v.taskId) &&
        typeof v.prompt === "string" &&
        v.prompt.trim().length > 0 &&
        (v.snapshot === undefined || (typeof v.snapshot === "object" && v.snapshot !== null))
      );
    case "conversation_prompt":
      return (
        isUuid(v.conversationId) &&
        typeof v.prompt === "string" &&
        v.prompt.trim().length > 0 &&
        (v.rejects === undefined || isId(v.rejects))
      );
    case "conversation_open":
    case "conversation_leave":
    case "conversation_stop":
    case "conversation_take_back":
    case "conversation_terminal":
      return isUuid(v.conversationId);
    case "conversation_answer":
      return (
        isUuid(v.conversationId) &&
        isId(v.requestId) &&
        (v.optionId === undefined || isId(v.optionId)) &&
        (v.values === undefined || isAnswerValues(v.values)) &&
        (v.decline === undefined || v.decline === true) &&
        (v.text === undefined || typeof v.text === "string") &&
        (v.optionId !== undefined || v.values !== undefined || v.decline === true || v.text !== undefined)
      );
    case "conversation_list":
      return v.taskId === undefined || isId(v.taskId);
    case "menu_status":
    case "list":
    case "harnesses":
    case "repos":
    case "workstreams":
    case "setup_check":
    case "ping":
      return true;
    default:
      return false;
  }
}

export function isServerMessage(value: unknown): value is ServerMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case "attached":
      return typeof v.session === "object" && v.session !== null && typeof v.reattached === "boolean";
    case "out":
      return typeof v.key === "string" && typeof v.data === "string";
    case "exit":
      return typeof v.key === "string" && typeof v.code === "number";
    case "sessions":
      return Array.isArray(v.sessions);
    case "harnesses":
      return Array.isArray(v.harnesses) && typeof v.defaultHarness === "string";
    case "model_state":
      return typeof v.state === "object" && v.state !== null;
    case "repos":
      return Array.isArray(v.repos);
    case "task_folder":
      return typeof v.taskId === "string";
    case "workstreams":
      return Array.isArray(v.workstreams);
    case "invoked":
      return typeof v.result === "object" && v.result !== null;
    case "menu_status":
      return typeof v.status === "object" && v.status !== null;
    case "task_detail":
      return typeof v.task === "object" && v.task !== null;
    case "notification":
      return typeof v.notification === "object" && v.notification !== null;
    case "recall_results":
      return typeof v.query === "string" && Array.isArray(v.results);
    case "capture_request":
      return typeof v.requestId === "string" && typeof v.url === "string";
    case "brief_preview":
      return typeof v.taskId === "string" && typeof v.brief === "string";
    case "pr_threads":
      return typeof v.key === "string" && Array.isArray(v.threads);
    case "approvals":
      return typeof v.key === "string" && Array.isArray(v.approvals);
    case "conversation_opened":
      return typeof v.state === "object" && v.state !== null && Array.isArray(v.items);
    case "conversation_items":
      return typeof v.conversationId === "string" && Array.isArray(v.changes);
    case "conversation_state":
      return typeof v.state === "object" && v.state !== null;
    case "conversation_taken_back":
      return typeof v.conversationId === "string" && (v.held === undefined || typeof v.held === "string");
    case "conversation_progress":
      return typeof v.conversationId === "string" && typeof v.progress === "object" && v.progress !== null;
    case "conversation_list":
      return Array.isArray(v.page) && Array.isArray(v.elsewhere);
    case "setup_check":
      return typeof v.check === "object" && v.check !== null;
    case "error":
      return typeof v.message === "string";
    case "pong":
      return true;
    default:
      return false;
  }
}
