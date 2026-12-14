import fs from "node:fs";
import path from "node:path";
import type { WorktreeInfo } from "@clip/shared";
import { ensureDir, prWorktreePath, worktreesDir } from "./paths.ts";

function runGit(
  cwd: string,
  args: string[],
  env: Record<string, string>,
): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: res.exitCode === 0,
    stdout: new TextDecoder().decode(res.stdout).trim(),
    stderr: new TextDecoder().decode(res.stderr).trim(),
    exitCode: res.exitCode,
  };
}

export function getWorktreeStatus(
  wtPath: string,
  env: Record<string, string> = process.env as Record<string, string>,
): WorktreeInfo | undefined {
  if (!fs.existsSync(wtPath)) return undefined;
  const shaRes = runGit(wtPath, ["rev-parse", "--short", "HEAD"], env);
  if (!shaRes.ok) return undefined;

  const branchRes = runGit(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"], env);
  const statusRes = runGit(wtPath, ["status", "--porcelain"], env);

  return {
    path: wtPath,
    branch: branchRes.ok && branchRes.stdout ? branchRes.stdout : "HEAD",
    headSha: shaRes.stdout,
    dirty: statusRes.ok && statusRes.stdout.length > 0,
  };
}

function isBranchCheckedOutElsewhere(
  repoRoot: string,
  branch: string,
  targetPath: string,
  env: Record<string, string>,
): boolean {
  const list = runGit(repoRoot, ["worktree", "list", "--porcelain"], env);
  if (!list.ok) return false;
  const resolvedTarget = fs.existsSync(targetPath)
    ? fs.realpathSync(targetPath)
    : path.resolve(targetPath);

  let currentWt: string | null = null;
  for (const line of list.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const p = line.slice("worktree ".length).trim();
      currentWt = fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      if (ref === `refs/heads/${branch}` && currentWt && currentWt !== resolvedTarget) {
        return true;
      }
    }
  }
  return false;
}

export interface EnsureWorktreeOptions {
  stateDir: string;
  sessionId: string;
  repoRoot: string;
  prNumber: number;
  headRef?: string;
  remote?: string;
  env?: Record<string, string>;
}

/**
 * Ensures a plain `git worktree` exists for a PR under `<stateDir>/worktrees/<sessionId>`.
 * Never disturbs the primary checkout's current branch or dirty files.
 */
export function ensurePrWorktree(opts: EnsureWorktreeOptions): WorktreeInfo {
  const env = opts.env ?? (process.env as Record<string, string>);
  const remote = opts.remote ?? "origin";
  const wtPath = prWorktreePath(opts.sessionId, opts.stateDir);

  const existing = getWorktreeStatus(wtPath, env);
  if (existing) {
    return existing;
  }

  ensureDir(worktreesDir(opts.stateDir));

  // Resolve a start point for the PR head.
  let startPoint: string | null = null;
  let localBranch = opts.headRef ? opts.headRef.trim() : `clip/pr-${opts.prNumber}`;

  if (opts.headRef) {
    const fetchBranch = runGit(opts.repoRoot, ["fetch", remote, opts.headRef], env);
    if (fetchBranch.ok) {
      startPoint = "FETCH_HEAD";
    }
  }

  if (!startPoint) {
    const fetchPr = runGit(
      opts.repoRoot,
      ["fetch", remote, `pull/${opts.prNumber}/head`],
      env,
    );
    if (fetchPr.ok) {
      startPoint = "FETCH_HEAD";
    }
  }

  // Fallback for local/offline repos where the branch already exists locally.
  if (!startPoint && opts.headRef) {
    const verify = runGit(opts.repoRoot, ["rev-parse", "--verify", opts.headRef], env);
    if (verify.ok) {
      startPoint = opts.headRef;
    }
  }

  if (!startPoint) {
    throw new Error(
      `Could not fetch PR #${opts.prNumber} head (${opts.headRef ?? "pull ref"}) from ${remote}`,
    );
  }

  // If the PR's head branch is already checked out in the primary repo, use a
  // dedicated local tracking branch name so git worktree add never collides.
  if (isBranchCheckedOutElsewhere(opts.repoRoot, localBranch, wtPath, env)) {
    localBranch = `clip/pr-${opts.prNumber}`;
  }

  const add = runGit(
    opts.repoRoot,
    ["worktree", "add", "-B", localBranch, wtPath, startPoint],
    env,
  );
  if (!add.ok) {
    throw new Error(`git worktree add failed: ${add.stderr || add.stdout}`);
  }

  const status = getWorktreeStatus(wtPath, env);
  if (!status) {
    throw new Error(`Worktree created at ${wtPath} but status check failed`);
  }
  return status;
}

export function removePrWorktree(
  repoRoot: string,
  wtPath: string,
  opts: { force?: boolean; env?: Record<string, string> } = {},
): void {
  const env = opts.env ?? (process.env as Record<string, string>);
  if (!fs.existsSync(wtPath)) return;

  const args = opts.force ? ["worktree", "remove", "--force", wtPath] : ["worktree", "remove", wtPath];
  const res = runGit(repoRoot, args, env);
  if (!res.ok) {
    throw new Error(`git worktree remove failed: ${res.stderr || res.stdout}`);
  }
}

export function pushWorktreeBranch(
  wtPath: string,
  targetBranch: string,
  opts: { remote?: string; env?: Record<string, string> } = {},
): string {
  const env = opts.env ?? (process.env as Record<string, string>);
  const remote = opts.remote ?? "origin";
  const branch = targetBranch.trim();
  if (!branch) throw new Error("Target push branch is required");

  // Never force-push from the approval runner.
  const res = runGit(wtPath, ["push", remote, `HEAD:refs/heads/${branch}`], env);
  if (!res.ok) {
    throw new Error(`git push failed: ${res.stderr || res.stdout}`);
  }
  return res.stderr || res.stdout || `Pushed HEAD to ${remote}/${branch}`;
}
