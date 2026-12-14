/**
 * Shared wire protocol between:
 *   Chrome Side Panel <--(Chrome Native Messaging)--> Native Host Shim <--(Unix Socket NDJSON)--> Local Daemon
 *
 * Every message is a single JSON object. Over the Unix socket messages are
 * newline-delimited (NDJSON). Over Chrome Native Messaging each message is
 * prefixed with a 4-byte little-endian uint32 byte length.
 */

import type { Artifact, ArtifactKind, PageContext } from "./artifact.ts";

export interface HarnessDescriptor {
  id: string;
  label: string;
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

export type OutboundActionKind = "pr-reply" | "pr-comment" | "git-push" | "pr-resolve-thread";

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
}

export interface PendingApproval {
  id: string;
  key: string;
  kind: OutboundActionKind;
  summary: string;
  payload: OutboundActionPayload;
  status: "pending" | "approved" | "rejected" | "failed";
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
  /** Harness ID (e.g. "pi", "fx", "omp", "shell"). */
  harness: string;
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
      type: "repos";
      repos: LocalRepoDescriptor[];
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
    }
  | {
      type: "pong";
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
    case "list":
    case "harnesses":
    case "repos":
    case "workstreams":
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
    case "repos":
      return Array.isArray(v.repos);
    case "workstreams":
      return Array.isArray(v.workstreams);
    case "pr_threads":
      return typeof v.key === "string" && Array.isArray(v.threads);
    case "approvals":
      return typeof v.key === "string" && Array.isArray(v.approvals);
    case "error":
      return typeof v.message === "string";
    case "pong":
      return true;
    default:
      return false;
  }
}
