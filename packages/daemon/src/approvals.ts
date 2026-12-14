import crypto from "node:crypto";
import fs from "node:fs";
import {
  keyToSessionId,
  type OutboundActionKind,
  type OutboundActionPayload,
  type PendingApproval,
} from "@clip/shared";
import { postPrComment, postPrThreadReply, resolvePrThread } from "./github.ts";
import { approvalsPath, artifactDir, ensureDir } from "./paths.ts";
import { pushWorktreeBranch } from "./worktrees.ts";

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function loadApprovals(stateDir: string, key: string): PendingApproval[] {
  const sessionId = keyToSessionId(key);
  try {
    const raw = fs.readFileSync(approvalsPath(sessionId, stateDir), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PendingApproval[]) : [];
  } catch {
    return [];
  }
}

function saveApprovals(stateDir: string, key: string, list: PendingApproval[]): void {
  const sessionId = keyToSessionId(key);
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
  },
): PendingApproval {
  const list = loadApprovals(stateDir, input.key);
  const item: PendingApproval = {
    id: crypto.randomBytes(6).toString("hex"),
    key: input.key,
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
) => string;

export function defaultApprovalExecutor(
  item: PendingApproval,
  env: Record<string, string>,
): string {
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
      return pushWorktreeBranch(p.worktreePath, p.branch, { env });
    }
  }
}

export function decideApproval(
  stateDir: string,
  key: string,
  id: string,
  decision: "approve" | "reject",
  opts: { env?: Record<string, string>; executor?: ApprovalExecutor } = {},
): PendingApproval[] {
  const list = loadApprovals(stateDir, key);
  const item = list.find((a) => a.id === id);
  if (!item) {
    throw new Error(`Approval "${id}" not found`);
  }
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
    item.result = exec(item, env);
    item.status = "approved";
    item.error = undefined;
  } catch (err) {
    item.status = "failed";
    item.error = err instanceof Error ? err.message : String(err);
  }
  saveApprovals(stateDir, key, list);
  return list;
}
