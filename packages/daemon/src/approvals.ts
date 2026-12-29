import crypto from "node:crypto";
import fs from "node:fs";
import {
  type ConversationRequest,
  type OutboundActionKind,
  type OutboundActionPayload,
  type PendingApproval,
  type PushPreview,
} from "@clip/shared";
import { postPrComment, postPrThreadReply, resolvePrThread } from "./github.ts";
import { artifactDirId } from "./identity.ts";
import { approvalsPath, artifactDir, ensureDir, writeFileAtomic } from "./paths.ts";
import { checkPush } from "./push.ts";
import { pushWorktreeBranch } from "./worktrees.ts";

export const EMPTY_TEXT = "An empty text cannot be posted.";

const approvalQueues = new Map<string, Promise<void>>();

async function withApprovalLock<T>(lockKey: string, action: () => Promise<T>): Promise<T> {
  const prev = approvalQueues.get(lockKey) ?? Promise.resolve();
  const gate = Promise.withResolvers<void>();
  const tail = prev.then(() => gate.promise);
  approvalQueues.set(lockKey, tail);
  try {
    await prev;
    return await action();
  } finally {
    gate.resolve();
    if (approvalQueues.get(lockKey) === tail) approvalQueues.delete(lockKey);
  }
}

/**
 * Key that files a task session's drafts apart from the page's own, so that side panels on the
 * same page neither show nor decide them.
 */
export function taskApprovalKey(taskId: string): string {
  return `task:${taskId}`;
}

/** The task whose drafts the key files, or undefined for a page's own. */
export function approvalTaskId(key: string): string | undefined {
  return key.startsWith("task:") ? key.slice("task:".length) : undefined;
}

/** The drafts whose text is the user's to change before it is posted. */
function isEditable(kind: OutboundActionKind): boolean {
  return kind === "pr-reply" || kind === "pr-comment";
}

/** The card on which the user approves a draft. It shows all that will be sent. */
export function draftCard(
  { id, kind, summary, payload: p }: PendingApproval,
  push?: PushPreview,
): Extract<ConversationRequest, { kind: "draft" }> {
  // Drafts of earlier versions may lack parts; approving one of those fails and says so.
  const pr = p.repo && p.prNumber ? `${p.repo}#${p.prNumber}` : undefined;
  const where = (place?: string) => [pr, place].filter(Boolean).join(", ") || undefined;
  switch (kind) {
    case "git-push":
      return {
        id,
        kind: "draft",
        title:
          (push?.changes?.commitCount ?? 0) > 1 ? `Push these ${push!.changes!.commitCount} commits?` : "Push this commit?",
        text: `${p.commitSha?.slice(0, 7) ?? "Unknown commit"} to ${p.branch ?? "an unknown branch"}`,
        note: p.owner && p.repo ? `${p.owner}/${p.repo}` : undefined,
        action: "Push",
        push,
      };
    case "pr-reply":
      return {
        id,
        kind: "draft",
        title: p.resolveThread && p.threadId ? "Post this reply and resolve the thread?" : "Post this reply?",
        text: p.body ?? "",
        note: where(p.commentId ? `comment ${p.commentId}` : undefined),
        action: "Post",
        editable: true,
      };
    case "pr-comment":
      return {
        id,
        kind: "draft",
        title: "Post this comment?",
        text: p.body ?? "",
        note: where(p.path && p.line ? `${p.path}:${p.line}` : p.path),
        action: "Post",
        editable: true,
      };
    default:
      return { id, kind: "draft", title: summary, text: p.body ?? "", action: "Post" };
  }
}

export function loadApprovals(stateDir: string, key: string): PendingApproval[] {
  const sessionId = artifactDirId(key);
  try {
    const raw = fs.readFileSync(approvalsPath(sessionId, stateDir), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PendingApproval[]) : [];
  } catch {
    return [];
  }
}

function saveApprovals(stateDir: string, key: string, list: PendingApproval[]): void {
  const sessionId = artifactDirId(key);
  ensureDir(artifactDir(sessionId, stateDir));
  writeFileAtomic(approvalsPath(sessionId, stateDir), JSON.stringify(list, null, 2) + "\n");
}

export function enqueueApproval(
  stateDir: string,
  input: {
    key: string;
    kind: OutboundActionKind;
    summary: string;
    payload: OutboundActionPayload;
    taskId?: string;
  },
): PendingApproval {
  const list = loadApprovals(stateDir, input.key);
  const item: PendingApproval = {
    id: crypto.randomBytes(6).toString("hex"),
    key: input.key,
    taskId: input.taskId,
    kind: input.kind,
    summary: input.summary,
    payload: input.payload,
    status: "pending",
    createdAt: Date.now(),
  };
  list.push(item);
  saveApprovals(stateDir, input.key, list);
  return item;
}

export type ApprovalExecutor = (
  item: PendingApproval,
  env: Record<string, string>,
) => string | Promise<string>;

async function defaultApprovalExecutor(
  item: PendingApproval,
  env: Record<string, string>,
): Promise<string> {
  const p = item.payload;

  switch (item.kind) {
    case "pr-reply": {
      if (!p.owner || !p.repo || !p.prNumber || !p.commentId || !p.body) {
        throw new Error("Incomplete pr-reply payload (requires owner, repo, prNumber, commentId, body)");
      }
      const repo = { host: p.host || "github.com", owner: p.owner, repo: p.repo };
      const replyRes = postPrThreadReply(repo, p.prNumber, p.commentId, p.body, env);
      if (p.resolveThread && p.threadId) {
        try {
          resolvePrThread(repo.host, p.threadId, env);
        } catch (err) {
          // The reply is out: a failure would invite the user to post it again.
          return `${replyRes} (thread not resolved: ${err instanceof Error ? err.message : String(err)})`;
        }
        return `${replyRes} (thread resolved)`;
      }
      return replyRes;
    }

    case "pr-resolve-thread": {
      if (!p.threadId) throw new Error("Missing threadId");
      return resolvePrThread(p.host, p.threadId, env);
    }

    case "pr-comment": {
      if (!p.owner || !p.repo || !p.prNumber || !p.body) {
        throw new Error("Incomplete pr-comment payload (requires owner, repo, prNumber, body)");
      }
      const repo = { host: p.host || "github.com", owner: p.owner, repo: p.repo };
      return postPrComment(repo, p.prNumber, p.body, {
        path: p.path,
        line: p.line,
        commitSha: p.commitSha,
        env,
      });
    }

    case "git-push": {
      if (!p.worktreePath || !p.branch || !p.commitSha) {
        throw new Error("Incomplete git-push payload (requires worktreePath, branch and commitSha)");
      }
      const repo =
        p.owner && p.repo
          ? { host: p.host || "github.com", owner: p.owner, repo: p.repo }
          : undefined;
      await checkPush(p, env);
      return pushWorktreeBranch(p.worktreePath, p.branch, {
        env,
        commitSha: p.commitSha,
        ...(repo ? { repo } : {}),
      });
    }

    case "slack-reply":
    case "jira-transition":
    case "doc-edit":
      // Clip holds no credentials for these services, so approval must not read as delivery.
      throw new Error("Nothing was sent: Clip cannot write to this service. Copy the draft and post it yourself.");
  }
}

/**
 * Give up on drafts that were being sent when an earlier daemon stopped, and return them. They may
 * have arrived, so sending them again is up to the user.
 */
export function failInterrupted(stateDir: string, key: string): PendingApproval[] {
  const list = loadApprovals(stateDir, key);
  const interrupted = list.filter((item) => item.status === "sending");
  if (interrupted.length === 0) return [];
  for (const item of interrupted) {
    item.status = "failed";
    item.error = "Clip stopped while sending this. Check GitHub before you send it again.";
  }
  saveApprovals(stateDir, key, list);
  return interrupted;
}

/** Puts the user's text in place of the drafted one. Blank text, and kinds that have none to edit, stay. */
function setBody(item: PendingApproval, body: string): boolean {
  if (!isEditable(item.kind) || !body.trim() || body === item.payload.body) return false;
  item.payload.body = body;
  item.edited = true;
  return true;
}

/** Changes a draft that still waits, under the lock that deciding it takes. */
function changePending(
  stateDir: string,
  key: string,
  id: string,
  change: (item: PendingApproval) => boolean,
): Promise<void> {
  return withApprovalLock(`${stateDir}\0${key}`, async () => {
    const list = loadApprovals(stateDir, key);
    const item = list.find((a) => a.id === id && a.status === "pending");
    if (item && change(item)) saveApprovals(stateDir, key, list);
  });
}

/** Keeps the text the user changed, so that whoever approves the draft posts that. */
export function editApproval(stateDir: string, key: string, id: string, body: string): Promise<void> {
  return changePending(stateDir, key, id, (item) => setBody(item, body));
}

/** Notes where the remote branch of a drafted push was first seen. */
export function recordRemoteBranch(stateDir: string, key: string, id: string, sha: string | null): Promise<void> {
  return changePending(stateDir, key, id, (item) => {
    if (item.payload.remoteSha !== undefined) return false;
    item.payload.remoteSha = sha;
    return true;
  });
}

export async function decideApproval(
  stateDir: string,
  key: string,
  id: string,
  decision: "approve" | "reject",
  /** `body`: the text as the user saw and approved it. */
  opts: { env?: Record<string, string>; executor?: ApprovalExecutor; body?: string } = {},
): Promise<PendingApproval[]> {
  return withApprovalLock(`${stateDir}\0${key}`, async () => {
    const list = loadApprovals(stateDir, key);
    const item = list.find((a) => a.id === id);
    if (!item) {
      throw new Error(`Approval "${id}" not found`);
    }
    // Idempotent: once decided, reopening or re-deciding never repeats the action.
    if (item.status !== "pending") {
      return list;
    }

    item.decidedAt = Date.now();
    if (decision === "reject") {
      item.status = "rejected";
      saveApprovals(stateDir, key, list);
      return list;
    }

    if (opts.body !== undefined && isEditable(item.kind)) {
      if (!opts.body.trim()) throw new Error(EMPTY_TEXT);
      setBody(item, opts.body);
    }
    // Saved first, so that a daemon that stops now does not offer the draft again.
    item.status = "sending";
    saveApprovals(stateDir, key, list);
    const exec = opts.executor ?? defaultApprovalExecutor;
    const env = opts.env ?? (process.env as Record<string, string>);
    try {
      item.result = await exec(item, env);
      item.status = "approved";
      item.error = undefined;
    } catch (err) {
      item.status = "failed";
      item.error = err instanceof Error ? err.message : String(err);
    }
    // Agents may have drafted more in the meantime.
    const latest = loadApprovals(stateDir, key).map((other) => (other.id === id ? item : other));
    saveApprovals(stateDir, key, latest);
    return latest;
  });
}
