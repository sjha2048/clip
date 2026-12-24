import crypto from "node:crypto";
import fs from "node:fs";
import {
  type OutboundActionKind,
  type OutboundActionPayload,
  type PendingApproval,
} from "@clip/shared";
import { postPrComment, postPrThreadReply, resolvePrThread } from "./github.ts";
import { artifactDirId } from "./identity.ts";
import { approvalsPath, artifactDir, ensureDir } from "./paths.ts";
import { pushWorktreeBranch } from "./worktrees.ts";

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

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Key that files a background task's approvals apart from the page's own, so that side panels on
 * the same page neither show nor decide them.
 */
export function taskApprovalKey(taskId: string): string {
  return `task:${taskId}`;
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
    runId?: string;
  },
): PendingApproval {
  const list = loadApprovals(stateDir, input.key);
  const item: PendingApproval = {
    id: crypto.randomBytes(6).toString("hex"),
    key: input.key,
    taskId: input.taskId,
    runId: input.runId,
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

export async function defaultApprovalExecutor(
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
        resolvePrThread(repo.host, p.threadId, env);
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
      if (!p.worktreePath || !p.branch) {
        throw new Error("Incomplete git-push payload (requires worktreePath and branch)");
      }
      const repo =
        p.owner && p.repo
          ? { host: p.host || "github.com", owner: p.owner, repo: p.repo }
          : undefined;
      return pushWorktreeBranch(p.worktreePath, p.branch, {
        env,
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

export async function decideApproval(
  stateDir: string,
  key: string,
  id: string,
  decision: "approve" | "reject",
  opts: { env?: Record<string, string>; executor?: ApprovalExecutor } = {},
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
    saveApprovals(stateDir, key, list);
    return list;
  });
}
