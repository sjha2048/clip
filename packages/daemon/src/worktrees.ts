import fs from "node:fs";
import path from "node:path";
import type { WorktreeInfo } from "@clip/shared";
import { ensureDir, prWorktreePath, worktreesDir } from "./paths.ts";

const NETWORK_GIT_TIMEOUT_MS = 15_000;

function runGit(
  cwd: string,
  args: string[],
  env: Record<string, string>,
  opts: { network?: boolean } = {},
): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: opts.network ? { ...env, GIT_TERMINAL_PROMPT: "0" } : env,
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.network ? { timeout: NETWORK_GIT_TIMEOUT_MS } : {}),
  });
  const exitCode = res.exitCode ?? -1;
  const stderr = new TextDecoder().decode(res.stderr).trim();
  return {
    ok: exitCode === 0,
    stdout: new TextDecoder().decode(res.stdout).trim(),
    stderr:
      stderr ||
      (opts.network && exitCode !== 0
        ? `git ${args[0] ?? ""} failed or timed out after ${NETWORK_GIT_TIMEOUT_MS}ms`
        : ""),
    exitCode,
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

export interface EnsurePrWorktreeResult extends WorktreeInfo {
  /** Remote branch whose tip matches the PR head, when one exists on the remote. */
  headRef?: string;
  /** True when the PR head could not be fetched and an existing worktree was reused. */
  stale?: boolean;
  /** Warning for the agent when the worktree is not at the fetched PR head. */
  note?: string;
}

function fetchPrHead(
  repoRoot: string,
  remote: string,
  prNumber: number,
  env: Record<string, string>,
): { ok: true; sha: string } | { ok: false; error: string } {
  const fetch = runGit(repoRoot, ["fetch", remote, `pull/${prNumber}/head`], env, {
    network: true,
  });
  if (!fetch.ok) {
    return {
      ok: false,
      error: fetch.stderr || fetch.stdout || `git fetch ${remote} pull/${prNumber}/head failed`,
    };
  }
  const sha = runGit(repoRoot, ["rev-parse", "FETCH_HEAD"], env);
  if (!sha.ok || !sha.stdout) {
    return { ok: false, error: sha.stderr || "Could not resolve the fetched PR head" };
  }
  return { ok: true, sha: sha.stdout };
}

function findRemoteHeadBranch(
  repoRoot: string,
  remote: string,
  headSha: string,
  preferred: string | undefined,
  env: Record<string, string>,
): string | undefined {
  const res = runGit(
    repoRoot,
    ["ls-remote", "--symref", remote, "HEAD", "refs/heads/*"],
    env,
    { network: true },
  );
  if (!res.ok) return undefined;
  let defaultBranch: string | undefined;
  const matches: string[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith("ref: ")) {
      const sym = line.match(/^ref:\s+refs\/heads\/(.+?)\s+HEAD$/);
      if (sym) defaultBranch = sym[1];
      continue;
    }
    const [sha, ref] = line.split(/\s+/);
    if (sha !== headSha || !ref?.startsWith("refs/heads/")) continue;
    matches.push(ref.slice("refs/heads/".length));
  }
  const candidates = matches.filter((branch) => branch !== defaultBranch);
  if (preferred && candidates.includes(preferred)) return preferred;
  return candidates.length === 1 ? candidates[0] : undefined;
}

function localBranchExists(
  repoRoot: string,
  branch: string,
  env: Record<string, string>,
): boolean {
  return runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], env).ok;
}

/**
 * Ensures a plain `git worktree` exists for a PR under `<stateDir>/worktrees/<sessionId>`.
 * Never disturbs the primary checkout's current branch or dirty files, and never resets an
 * existing local branch.
 */
export function ensurePrWorktree(opts: EnsureWorktreeOptions): EnsurePrWorktreeResult {
  const env = opts.env ?? (process.env as Record<string, string>);
  const remote = opts.remote ?? "origin";
  const wtPath = prWorktreePath(opts.sessionId, opts.stateDir);
  const existing = getWorktreeStatus(wtPath, env);
  const fetched = fetchPrHead(opts.repoRoot, remote, opts.prNumber, env);

  if (!fetched.ok) {
    if (!existing) {
      throw new Error(
        `Could not fetch PR #${opts.prNumber} head from ${remote}: ${fetched.error}`,
      );
    }
    const headRef =
      existing.branch !== `clip/pr-${opts.prNumber}` && existing.branch !== "HEAD"
        ? existing.branch
        : opts.headRef?.trim() || undefined;
    return {
      ...existing,
      ...(headRef ? { headRef } : {}),
      stale: true,
      note: `Could not fetch PR #${opts.prNumber} head from ${remote}; using the existing worktree, which may be stale.`,
    };
  }

  const headSha = fetched.sha;
  const preferred =
    opts.headRef?.trim() ||
    (existing && existing.branch !== "HEAD" ? existing.branch : undefined);
  const headRef = findRemoteHeadBranch(opts.repoRoot, remote, headSha, preferred, env);
  const fallbackBranch = `clip/pr-${opts.prNumber}`;

  const refresh = (worktree: WorktreeInfo): EnsurePrWorktreeResult => {
    const withRef = headRef ? { headRef } : {};
    const onPrBranch =
      worktree.branch === fallbackBranch ||
      (headRef !== undefined && worktree.branch === headRef);
    if (!onPrBranch) {
      const where =
        worktree.branch === "HEAD" ? "a detached HEAD" : `branch "${worktree.branch}"`;
      return {
        ...worktree,
        ...withRef,
        note: `Worktree for PR #${opts.prNumber} is on ${where}, so it is not at the PR head branch (${headSha.slice(0, 12)}); left untouched.`,
      };
    }
    const headNow = runGit(worktree.path, ["rev-parse", "HEAD"], env);
    if (!headNow.ok || !headNow.stdout) {
      return {
        ...worktree,
        ...withRef,
        note: `Could not inspect the worktree at ${worktree.path}; left untouched.`,
      };
    }
    if (headNow.stdout === headSha) {
      return { ...worktree, ...withRef };
    }
    const shortHead = headSha.slice(0, 12);
    if (worktree.dirty) {
      return {
        ...worktree,
        ...withRef,
        note: `Worktree for PR #${opts.prNumber} is not at the PR head (${shortHead}); left untouched because it has uncommitted changes.`,
      };
    }
    const isAncestor = runGit(
      worktree.path,
      ["merge-base", "--is-ancestor", headNow.stdout, headSha],
      env,
    );
    if (isAncestor.ok) {
      const ff = runGit(worktree.path, ["merge", "--ff-only", headSha], env);
      if (ff.ok) {
        const updated = getWorktreeStatus(worktree.path, env);
        if (updated) return { ...updated, ...withRef };
      }
      return {
        ...worktree,
        ...withRef,
        note: `Worktree for PR #${opts.prNumber} is not at the PR head (${shortHead}); fast-forward failed, so it was left untouched.`,
      };
    }
    return {
      ...worktree,
      ...withRef,
      note: `Worktree for PR #${opts.prNumber} is not at the PR head (${shortHead}); local commits were left untouched.`,
    };
  };

  if (existing) {
    return refresh(existing);
  }

  ensureDir(worktreesDir(opts.stateDir));

  const localBranch =
    headRef && !isBranchCheckedOutElsewhere(opts.repoRoot, headRef, wtPath, env)
      ? headRef
      : fallbackBranch;
  if (isBranchCheckedOutElsewhere(opts.repoRoot, localBranch, wtPath, env)) {
    throw new Error(
      `Cannot create worktree for PR #${opts.prNumber}: branch "${localBranch}" is checked out elsewhere`,
    );
  }

  const addArgs = localBranchExists(opts.repoRoot, localBranch, env)
    ? ["worktree", "add", wtPath, localBranch]
    : ["worktree", "add", "-b", localBranch, wtPath, headSha];
  const add = runGit(opts.repoRoot, addArgs, env);
  if (!add.ok) {
    throw new Error(`git worktree add failed: ${add.stderr || add.stdout}`);
  }

  const status = getWorktreeStatus(wtPath, env);
  if (!status) {
    throw new Error(`Worktree created at ${wtPath} but status check failed`);
  }
  return refresh(status);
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
  if (/^clip\/pr-\d+$/.test(branch)) {
    throw new Error(
      `Refusing to push local fallback branch "${branch}" to ${remote}; no branch on ${remote} matches the PR head.`,
    );
  }

  // Never force-push from the approval runner.
  const res = runGit(wtPath, ["push", remote, `HEAD:refs/heads/${branch}`], env, {
    network: true,
  });
  if (!res.ok) {
    throw new Error(`git push failed: ${res.stderr || res.stdout}`);
  }
  return res.stderr || res.stdout || `Pushed HEAD to ${remote}/${branch}`;
}
