/**
 * What the desktop window draws (ADR 0005). The daemon turns agent updates into items; the window
 * only draws them, so a snapshot plus later changes is all it ever needs.
 */

import type { PageRead } from "./tasks.ts";

/**
 * "waiting": an approval or question is open. "stopped": the user stopped the last turn.
 * "failed": see `error`; a new prompt tries again.
 */
export type ConversationStatus = "starting" | "working" | "waiting" | "idle" | "stopped" | "failed";

/** Where a session runs. Without a `path` it has no repository. */
export interface SessionFolder {
  path?: string;
  /** It runs in a pull request worktree of that checkout. */
  worktree?: boolean;
}

export type ConversationItem =
  | { id: string; kind: "message"; text: string }
  /** Markdown. */
  | { id: string; kind: "reply"; text: string }
  /** Those of a finished turn with the same `fold` show as one row ("12 steps") that opens. */
  | { id: string; kind: "tool"; tool: ToolItem; fold?: string }
  /** A line from Clip itself, e.g. "Stopped". */
  | { id: string; kind: "note"; text: string }
  /** The files a finished turn changed and the commands it ran, as one line. */
  | { id: string; kind: "summary"; parts: SummaryPart[] };

export interface SummaryPart {
  text: string;
  /** How a command ended, when it did. */
  tone?: "passed" | "failed";
}

/** An item to add (new id) or replace (known id), or more text for a reply. */
export type ConversationItemChange = ConversationItem | { id: string; append: string };

export interface ToolItem {
  /** One line, always present. */
  title: string;
  action: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other";
  status: "pending" | "running" | "done" | "failed";
  command?: string;
  /** The end of the output, bounded. `outputCut` says that earlier output is missing. */
  output?: string;
  outputCut?: boolean;
  diffs?: FileDiff[];
}

export interface FileDiff {
  path: string;
  added: number;
  removed: number;
  /** Hunks with context, bounded. `cut` says that later lines are missing. */
  lines: DiffLine[];
  cut?: boolean;
}

export interface DiffLine {
  kind: "context" | "add" | "remove" | "gap";
  /** The new line number, or the old one for "remove". Absent when it is not known. */
  line?: number;
  text: string;
}

export type ConversationRequest =
  | {
      id: string;
      kind: "approval";
      title: string;
      command?: string;
      /** One line saying why this one is not allowed without asking. */
      reason: string;
      /** Allow or reject, this once only. */
      options: Array<{ id: string; name: string; kind: string }>;
    }
  | { id: string; kind: "question"; message: string; fields: QuestionField[] }
  /**
   * A decision an agent proposed for the task, waiting for the user to save or discard it; `id` is
   * the decision's. No turn waits for it, so it does not change the status.
   */
  | { id: string; kind: "decision"; text: string; rationale?: string }
  /**
   * Something an agent drafted with `clip draft`, sent only when the user approves it; `id` is the
   * draft's. `text` is everything that will be posted, `note` says where. Does not change the status.
   * Only the oldest undecided one is listed.
   */
  | {
      id: string;
      kind: "draft";
      title: string;
      text: string;
      note?: string;
      action: "Post" | "Push";
      /** The user may change `text` before it is posted. */
      editable?: true;
      /** What git says a push sends. Absent for posts, and for a push while git is read. */
      push?: PushPreview;
    };

export interface PushPreview {
  /** Absent when git could not tell. */
  changes?: PushChanges;
  /** Why this is not to be pushed. */
  blocked?: string;
  /** What could not be checked; approving checks again. */
  problem?: string;
}

export interface PushChanges {
  /** Subjects of the newest commits the branch would gain, at most ten. */
  commits: string[];
  /** All of them, listed or not. */
  commitCount: number;
  files: number;
  added: number;
  removed: number;
  /** A unified diff, bounded. `diffCut` says that later lines are missing. */
  diff: string;
  diffCut?: true;
}

export interface QuestionField {
  name: string;
  label: string;
  hint?: string;
  required: boolean;
  type: "text" | "number" | "boolean" | "choice" | "choices";
  options?: Array<{ value: string; label: string }>;
  initial?: QuestionValue;
}

export type QuestionValue = string | number | boolean | string[];

/** How the running turn is going. */
export interface TurnProgress {
  startedAt: number;
  /** What the agent last reported doing; absent before it has. */
  step?: string;
  /** When the agent was last heard from; the start before that. */
  activeAt: number;
}

export interface ConversationState {
  /** Clip's own ID. The agent's session ID only exists once its process is ready. */
  conversationId: string;
  taskId: string;
  /** First line of the first message. */
  title: string;
  agent: string;
  model?: string;
  status: ConversationStatus;
  error?: string;
  /** A message typed during a turn, sent when the turn ends. */
  held?: string;
  requests: ConversationRequest[];
  /** What the session was last sent of its page, when that is known. */
  read?: PageRead;
  /** Absent until the session has a folder. */
  folder?: SessionFolder;
  /** While a turn runs. */
  progress?: TurnProgress;
}

/** One row in the list of sessions. */
export interface ConversationSummary {
  conversationId: string;
  taskId: string;
  title: string;
  status: ConversationStatus;
  /** Heading of the passage the session is about. */
  passage?: string;
  /** Names the page when the session is listed on another one, e.g. "clip #14". */
  pageLabel: string;
  lastActiveAt: number;
  /** Start of the running turn. */
  startedAt?: number;
  /** Absent for sessions from before Clip counted turns. */
  turns?: number;
  /** Why the session can be read but not continued. */
  readOnly?: string;
}
