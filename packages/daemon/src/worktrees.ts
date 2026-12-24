import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { keyToSessionId, type RepoRef, type WorktreeInfo } from "@clip/shared";
import { ensureDir, prWorktreePath, worktreesDir } from "./paths.ts";
import { parseGitRemoteUrl } from "./repo-match.ts";

const NETWORK_GIT_TIMEOUT_MS = 15_000;
const GH_QUERY_TIMEOUT_MS = 1_500;
const PR_HEAD_MARKER_SUFFIX = ".pr-head";

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

function abortError(): Error {
  const err = new Error("Worktree operation aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  const result = Promise.withResolvers<T>();
  const onAbort = () => {
    signal.removeEventListener("abort", onAbort);
    result.reject(abortError());
  };
  signal.addEventListener("abort", onAbort, { once: true });
  promise.then(
    (value) => {
      signal.removeEventListener("abort", onAbort);
      result.resolve(value);
    },
    (err) => {
      signal.removeEventListener("abort", onAbort);
      result.reject(err);
    },
  );
  return result.promise;
}

async function runGit(
  cwd: string,
  args: string[],
  env: Record<string, string>,
  opts: { network?: boolean; timeout?: boolean; signal?: AbortSignal } = {},
): Promise<GitResult> {
  throwIfAborted(opts.signal);
  const useTimeout = opts.network === true && opts.timeout !== false;
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn(["git", "-C", cwd, ...args], {
      env: opts.network ? { ...env, GIT_TERMINAL_PROMPT: "0" } : env,
      stdout: "pipe",
      stderr: "pipe",
      ...(useTimeout ? { timeout: NETWORK_GIT_TIMEOUT_MS } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (opts.signal?.aborted) throw abortError();
    return {
      ok: false,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: -1,
    };
  }
  const [stdoutRaw, stderrRaw, exitCodeRaw] = await Promise.all([
    proc.stdout && typeof proc.stdout !== "number"
      ? new Response(proc.stdout).text()
      : Promise.resolve(""),
    proc.stderr && typeof proc.stderr !== "number"
      ? new Response(proc.stderr).text()
      : Promise.resolve(""),
    proc.exited,
  ]);
  if (opts.signal?.aborted) throw abortError();
  const exitCode = exitCodeRaw ?? -1;
  const stderr = stderrRaw.trim();
  return {
    ok: exitCode === 0,
    stdout: stdoutRaw.trim(),
    stderr:
      stderr ||
      (opts.network && exitCode !== 0
        ? `git ${args[0] ?? ""} failed${useTimeout ? ` or timed out after ${NETWORK_GIT_TIMEOUT_MS}ms` : ""}`
        : ""),
    exitCode,
  };
}

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

const worktreeLocks = new Map<string, Promise<void>>();

async function withWorktreeLock<T>(
  wtPath: string,
  signal: AbortSignal | undefined,
  action: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  const key = path.resolve(wtPath);
  const prev = worktreeLocks.get(key) ?? Promise.resolve();
  const gate = Promise.withResolvers<void>();
  const tail = prev.then(() => gate.promise);
  worktreeLocks.set(key, tail);
  try {
    await waitWithSignal(prev, signal);
    throwIfAborted(signal);
    const result = await action();
    throwIfAborted(signal);
    return result;
  } finally {
    gate.resolve();
    if (worktreeLocks.get(key) === tail) worktreeLocks.delete(key);
  }
}

interface ActiveEnsure {
  controller: AbortController;
  waiters: Set<object>;
  cancelled: boolean;
  promise: Promise<EnsurePrWorktreeResult>;
}

const activeEnsures = new Map<string, ActiveEnsure>();

function ensureForWorktree(
  wtPath: string,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<EnsurePrWorktreeResult>,
): Promise<EnsurePrWorktreeResult> {
  throwIfAborted(signal);
  const key = path.resolve(wtPath);
  let active = activeEnsures.get(key);
  if (!active) {
    const controller = new AbortController();
    const waiters = new Set<object>();
    let entry!: ActiveEnsure;
    const promise = withWorktreeLock(key, controller.signal, () => run(controller.signal)).finally(() => {
      if (activeEnsures.get(key) === entry) activeEnsures.delete(key);
    });
    entry = { controller, waiters, cancelled: false, promise };
    activeEnsures.set(key, entry);
    active = entry;
  }
  const entry = active;
  const token = {};
  entry.waiters.add(token);
  const detach = () => {
    if (!entry.waiters.delete(token)) return;
    if (entry.waiters.size === 0) {
      if (activeEnsures.get(key) === entry) activeEnsures.delete(key);
      entry.controller.abort();
    }
  };
  const onAbort = () => detach();
  signal?.addEventListener("abort", onAbort, { once: true });
  return waitWithSignal(
    entry.promise.then((result) => {
      if (entry.cancelled) throw abortError();
      return result;
    }),
    signal,
  ).finally(() => {
    signal?.removeEventListener("abort", onAbort);
    if (activeEnsures.get(key) === entry) detach();
    else entry.waiters.delete(token);
  });
}

async function gitCommonDir(
  dir: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const res = await runGit(dir, ["rev-parse", "--git-common-dir"], env, { signal });
  if (!res.ok || !res.stdout) return undefined;
  return realPath(path.resolve(dir, res.stdout));
}

async function gitTopLevel(
  dir: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const res = await runGit(dir, ["rev-parse", "--show-toplevel"], env, { signal });
  if (!res.ok || !res.stdout) return undefined;
  return realPath(res.stdout);
}

async function worktreeBelongsToRepo(
  wtPath: string,
  repoRoot: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!fs.existsSync(wtPath) || !fs.existsSync(repoRoot)) return false;
  const resolvedWt = realPath(wtPath);
  const resolvedRepo = realPath(repoRoot);
  if (resolvedWt === resolvedRepo) return false;
  const topLevel = await gitTopLevel(wtPath, env, signal);
  if (!topLevel || topLevel !== resolvedWt) return false;
  const wtCommon = await gitCommonDir(wtPath, env, signal);
  const repoCommon = await gitCommonDir(repoRoot, env, signal);
  return wtCommon !== undefined && repoCommon !== undefined && wtCommon === repoCommon;
}

function hashedWorktreeId(sessionId: string, repoRoot: string): string {
  const repoKey = realPath(repoRoot);
  const hash = crypto
    .createHash("sha256")
    .update(`${sessionId}\0${repoKey}`)
    .digest("hex")
    .slice(0, 12);
  const base = sessionId.replace(/^clip-/, "");
  return keyToSessionId(`${hash}-${base}`);
}

export async function getWorktreeStatus(
  wtPath: string,
  env: Record<string, string> = process.env as Record<string, string>,
  signal?: AbortSignal,
): Promise<WorktreeInfo | undefined> {
  if (!fs.existsSync(wtPath)) return undefined;
  const shaRes = await runGit(wtPath, ["rev-parse", "--short", "HEAD"], env, { signal });
  if (!shaRes.ok) return undefined;

  const branchRes = await runGit(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"], env, { signal });
  const statusRes = await runGit(wtPath, ["status", "--porcelain"], env, { signal });

  return {
    path: wtPath,
    branch: branchRes.ok && branchRes.stdout ? branchRes.stdout : "HEAD",
    headSha: shaRes.stdout,
    dirty: statusRes.ok && statusRes.stdout.length > 0,
  };
}

async function isBranchCheckedOutElsewhere(
  repoRoot: string,
  branch: string,
  targetPath: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<boolean> {
  const list = await runGit(repoRoot, ["worktree", "list", "--porcelain"], env, { signal });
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
  repo?: RepoRef;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ResolveWorktreeIdOptions {
  stateDir: string;
  sessionId: string;
  repoRoot: string;
  /** Preferred collision-free id, such as `privateDirId(key)`. */
  hashedId?: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface EnsurePrWorktreeResult extends WorktreeInfo {
  /** Remote branch whose tip matches the PR head, when one exists on the remote. */
  headRef?: string;
  /** True when the PR head could not be fetched and an existing worktree or the primary checkout was used. */
  stale?: boolean;
  /** True when no worktree could be created and the primary checkout was opened instead. */
  fallback?: boolean;
  /** Warning for the agent when the worktree is not at the fetched PR head. */
  note?: string;
}

/**
 * Keeps an existing slug worktree when it belongs to this repo, and moves to a hashed id when
 * another repo already owns the path. Non-colliding worktrees keep their existing path.
 */
export async function resolveWorktreeSessionId(opts: ResolveWorktreeIdOptions): Promise<string> {
  const env = opts.env ?? (process.env as Record<string, string>);
  const signal = opts.signal;
  throwIfAborted(signal);
  const candidatePath = prWorktreePath(opts.sessionId, opts.stateDir);
  const candidateExists = fs.existsSync(candidatePath);
  if (candidateExists && (await worktreeBelongsToRepo(candidatePath, opts.repoRoot, env, signal))) {
    return opts.sessionId;
  }
  let fallbackId =
    opts.hashedId && opts.hashedId !== opts.sessionId
      ? opts.hashedId
      : hashedWorktreeId(opts.sessionId, opts.repoRoot);
  if (fallbackId === opts.sessionId) {
    fallbackId = hashedWorktreeId(`${opts.sessionId}\0${opts.repoRoot}`, opts.repoRoot);
  }
  const fallbackPath = prWorktreePath(fallbackId, opts.stateDir);
  if (
    fs.existsSync(fallbackPath) &&
    (await worktreeBelongsToRepo(fallbackPath, opts.repoRoot, env, signal))
  ) {
    return fallbackId;
  }
  if (!candidateExists) return opts.sessionId;
  return fallbackId;
}

async function listRemoteUrls(
  repoRoot: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<Array<{ name: string; url: string }>> {
  const res = await runGit(
    repoRoot,
    ["config", "--local", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"],
    env,
    { signal },
  );
  if (!res.ok) return [];
  const entries: Array<{ name: string; url: string }> = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const space = line.indexOf(" ");
    if (space === -1) continue;
    const key = line.slice(0, space);
    const url = line.slice(space + 1).trim();
    const match = key.match(/^remote\.(.+)\.(?:url|pushurl)$/i);
    if (!match || !url) continue;
    entries.push({ name: match[1]!, url });
  }
  return entries;
}

async function matchingRemoteName(
  repoRoot: string,
  repo: RepoRef | undefined,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!repo) return undefined;
  const host = repo.host.toLowerCase();
  const owner = repo.owner.toLowerCase();
  const name = repo.repo.toLowerCase();
  const exact = new Set<string>();
  const loose = new Set<string>();
  for (const entry of await listRemoteUrls(repoRoot, env, signal)) {
    const parsed = parseGitRemoteUrl(entry.url);
    if (!parsed) continue;
    if (parsed.owner.toLowerCase() !== owner || parsed.repo.toLowerCase() !== name) {
      continue;
    }
    if (parsed.host.toLowerCase() === host) exact.add(entry.name);
    else loose.add(entry.name);
  }
  const pick = (names: Set<string>): string | undefined => {
    if (names.size === 0) return undefined;
    if (names.has("origin")) return "origin";
    if (names.has("upstream")) return "upstream";
    return names.values().next().value;
  };
  return pick(exact) ?? pick(loose);
}

async function resolveRemoteName(
  repoRoot: string,
  opts: { remote?: string; repo?: RepoRef; env: Record<string, string> },
  signal?: AbortSignal,
): Promise<string> {
  const explicit = opts.remote?.trim();
  if (explicit) return explicit;
  return (await matchingRemoteName(repoRoot, opts.repo, opts.env, signal)) ?? "origin";
}

async function fetchPrHead(
  repoRoot: string,
  remote: string,
  prNumber: number,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
  const fetch = await runGit(repoRoot, ["fetch", remote, `pull/${prNumber}/head`], env, {
    network: true,
    signal,
  });
  if (!fetch.ok) {
    return {
      ok: false,
      error: fetch.stderr || fetch.stdout || `git fetch ${remote} pull/${prNumber}/head failed`,
    };
  }
  const sha = await runGit(repoRoot, ["rev-parse", "FETCH_HEAD"], env, { signal });
  if (!sha.ok || !sha.stdout) {
    return { ok: false, error: sha.stderr || "Could not resolve the fetched PR head" };
  }
  return { ok: true, sha: sha.stdout };
}

async function repoFromRemote(
  repoRoot: string,
  remote: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<RepoRef | undefined> {
  const entry = (await listRemoteUrls(repoRoot, env, signal)).find((item) => item.name === remote);
  return entry ? (parseGitRemoteUrl(entry.url) ?? undefined) : undefined;
}

async function queryGhPrHead(
  repo: RepoRef,
  prNumber: number,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ headRefName: string; isCrossRepository: boolean } | undefined> {
  throwIfAborted(signal);
  const slug =
    repo.host.toLowerCase() === "github.com"
      ? `${repo.owner}/${repo.repo}`
      : `${repo.host}/${repo.owner}/${repo.repo}`;
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn(
      ["gh", "pr", "view", String(prNumber), "--repo", slug, "--json", "headRefName,isCrossRepository"],
      {
        env,
        stdout: "pipe",
        stderr: "ignore",
        timeout: GH_QUERY_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
    );
  } catch (err) {
    if (signal?.aborted) throw abortError();
    return undefined;
  }
  const [stdoutRaw, exitCode] = await Promise.all([
    proc.stdout && typeof proc.stdout !== "number"
      ? new Response(proc.stdout).text()
      : Promise.resolve(""),
    proc.exited,
  ]);
  if (signal?.aborted) throw abortError();
  if (exitCode !== 0) return undefined;
  try {
    const parsed = JSON.parse(stdoutRaw.trim()) as {
      headRefName?: unknown;
      isCrossRepository?: unknown;
    };
    if (
      typeof parsed.headRefName !== "string" ||
      parsed.headRefName.trim().length === 0 ||
      typeof parsed.isCrossRepository !== "boolean"
    ) {
      return undefined;
    }
    return {
      headRefName: parsed.headRefName.trim(),
      isCrossRepository: parsed.isCrossRepository,
    };
  } catch {
    return undefined;
  }
}

async function findRemoteHeadBranch(
  repoRoot: string,
  remote: string,
  headSha: string,
  opts: {
    preferred?: string;
    supplied?: string;
    repo?: RepoRef;
    prNumber: number;
    env: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<{ headRef?: string; note?: string }> {
  const res = await runGit(
    repoRoot,
    ["ls-remote", "--symref", remote, "HEAD", "refs/heads/*"],
    opts.env,
    { network: true, signal: opts.signal },
  );
  if (!res.ok) return {};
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
  if (opts.supplied && !candidates.includes(opts.supplied)) return {};
  if (opts.repo) {
    const gh = await queryGhPrHead(opts.repo, opts.prNumber, opts.env, opts.signal);
    if (gh) {
      if (gh.isCrossRepository || gh.headRefName === defaultBranch) return {};
      return { headRef: gh.headRefName };
    }
  }
  const preferred =
    opts.preferred && candidates.includes(opts.preferred) ? opts.preferred : undefined;
  const fallback = preferred ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!fallback) return {};
  return {
    headRef: fallback,
    note: `Could not confirm the PR #${opts.prNumber} head branch with GitHub; using "${fallback}" as the push target.`,
  };
}

function fallbackBranchName(prNumber: number, sessionId: string): string {
  return `clip/pr-${prNumber}-${sessionId}`;
}

function legacyFallbackBranchName(prNumber: number): string {
  return `clip/pr-${prNumber}`;
}

export function isFallbackPrBranch(branch: string): boolean {
  return /^clip\/pr-\d+(?:-|$)/.test(branch);
}

function isFallbackForPr(branch: string, prNumber: number): boolean {
  return branch === legacyFallbackBranchName(prNumber) || branch.startsWith(`clip/pr-${prNumber}-`);
}

async function localBranchExists(
  repoRoot: string,
  branch: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], env, {
      signal,
    })
  ).ok;
}

function fetchedHeadPath(wtPath: string): string {
  return `${wtPath}${PR_HEAD_MARKER_SUFFIX}`;
}

function readFetchedHead(wtPath: string): string | undefined {
  try {
    const sha = fs.readFileSync(fetchedHeadPath(wtPath), "utf8").trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

function writeFetchedHead(wtPath: string, sha: string): void {
  try {
    fs.writeFileSync(fetchedHeadPath(wtPath), `${sha}\n`, { mode: 0o600 });
  } catch {
    // The marker only makes force-push refreshes safer.
  }
}

/**
 * Ensures a plain `git worktree` exists for a PR under `<stateDir>/worktrees/<sessionId>`.
 * Never disturbs the primary checkout's current branch or dirty files, and never resets an
 * existing local branch.
 */
export async function ensurePrWorktree(opts: EnsureWorktreeOptions): Promise<EnsurePrWorktreeResult> {
  const env = opts.env ?? (process.env as Record<string, string>);
  const signal = opts.signal;
  throwIfAborted(signal);
  const sessionId = await resolveWorktreeSessionId({
    stateDir: opts.stateDir,
    sessionId: opts.sessionId,
    repoRoot: opts.repoRoot,
    env,
    signal,
  });
  const wtPath = prWorktreePath(sessionId, opts.stateDir);

  return ensureForWorktree(wtPath, signal, async (opSignal) => {
    throwIfAborted(opSignal);
    const remote = await resolveRemoteName(
      opts.repoRoot,
      { remote: opts.remote, repo: opts.repo, env },
      opSignal,
    );
    const existing = await getWorktreeStatus(wtPath, env, opSignal);
    const fetched = await fetchPrHead(opts.repoRoot, remote, opts.prNumber, env, opSignal);
    const primaryFallback = async (note: string): Promise<EnsurePrWorktreeResult> => {
      const primary = await getWorktreeStatus(opts.repoRoot, env, opSignal);
      if (!primary) {
        throw new Error(
          `Could not prepare PR #${opts.prNumber} (${note}) and could not read the primary checkout at ${opts.repoRoot}`,
        );
      }
      return { ...primary, fallback: true, stale: true, note };
    };

    if (!fetched.ok) {
      if (!existing) {
        return primaryFallback(
          `Could not fetch PR #${opts.prNumber} head from ${remote}: ${fetched.error}; opened the primary checkout at ${opts.repoRoot} instead.`,
        );
      }
      const headRef =
        !isFallbackForPr(existing.branch, opts.prNumber) && existing.branch !== "HEAD"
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
    const lastFetchedHead = existing ? readFetchedHead(wtPath) : undefined;
    const suppliedHeadRef = opts.headRef?.trim() || undefined;
    const preferred =
      suppliedHeadRef ||
      (existing && existing.branch !== "HEAD" ? existing.branch : undefined);
    const repo = opts.repo ?? (await repoFromRemote(opts.repoRoot, remote, env, opSignal));
    const headLookup = await findRemoteHeadBranch(opts.repoRoot, remote, headSha, {
      ...(preferred ? { preferred } : {}),
      ...(suppliedHeadRef ? { supplied: suppliedHeadRef } : {}),
      ...(repo ? { repo } : {}),
      prNumber: opts.prNumber,
      env,
      signal: opSignal,
    });
    const headRef = headLookup.headRef;
    const fallbackBranch = fallbackBranchName(opts.prNumber, sessionId);
    const legacyFallbackBranch = legacyFallbackBranchName(opts.prNumber);

    const appendHeadNote = (note: string | undefined): string | undefined => {
      const parts: string[] = [];
      if (note) parts.push(note);
      if (headLookup.note) parts.push(headLookup.note);
      return parts.length > 0 ? parts.join(" ") : undefined;
    };

    const refresh = async (worktree: WorktreeInfo): Promise<EnsurePrWorktreeResult> => {
      const withRef = headRef ? { headRef } : {};
      const result = (current: WorktreeInfo, note?: string): EnsurePrWorktreeResult => {
        const combined = appendHeadNote(note);
        return { ...current, ...withRef, ...(combined ? { note: combined } : {}) };
      };
      const onPrBranch =
        worktree.branch === fallbackBranch ||
        worktree.branch === legacyFallbackBranch ||
        (headRef !== undefined && worktree.branch === headRef);
      if (!onPrBranch) {
        const where =
          worktree.branch === "HEAD" ? "a detached HEAD" : `branch "${worktree.branch}"`;
        return result(
          worktree,
          `Worktree for PR #${opts.prNumber} is on ${where}, so it is not at the PR head branch (${headSha.slice(0, 12)}); left untouched.`,
        );
      }
      const headNow = await runGit(worktree.path, ["rev-parse", "HEAD"], env, {
        signal: opSignal,
      });
      if (!headNow.ok || !headNow.stdout) {
        return result(worktree, `Could not inspect the worktree at ${worktree.path}; left untouched.`);
      }
      if (headNow.stdout === headSha) {
        writeFetchedHead(worktree.path, headSha);
        return result(worktree);
      }
      const shortHead = headSha.slice(0, 12);
      if (worktree.dirty) {
        return result(
          worktree,
          `Worktree for PR #${opts.prNumber} is not at the PR head (${shortHead}); left untouched because it has uncommitted changes.`,
        );
      }
      const isAncestor = await runGit(
        worktree.path,
        ["merge-base", "--is-ancestor", headNow.stdout, headSha],
        env,
        { signal: opSignal },
      );
      if (isAncestor.ok) {
        const ff = await runGit(
          worktree.path,
          ["merge", "--ff-only", "--no-overwrite-ignore", headSha],
          env,
          { signal: opSignal },
        );
        if (ff.ok) {
          writeFetchedHead(worktree.path, headSha);
          const updated = await getWorktreeStatus(worktree.path, env, opSignal);
          if (updated) return result(updated);
        }
        return result(
          worktree,
          `Worktree for PR #${opts.prNumber} is not at the PR head (${shortHead}); fast-forward failed, so it was left untouched.`,
        );
      }
      if (isAncestor.exitCode === 1 && lastFetchedHead === headNow.stdout) {
        const reset = await runGit(worktree.path, ["reset", "--hard", headSha], env, {
          signal: opSignal,
        });
        if (reset.ok) {
          writeFetchedHead(worktree.path, headSha);
          const updated = await getWorktreeStatus(worktree.path, env, opSignal);
          if (updated) return result(updated);
        }
        return result(
          worktree,
          `Worktree for PR #${opts.prNumber} is not at the PR head (${shortHead}); force-push could not be applied, so it was left untouched.`,
        );
      }
      return result(
        worktree,
        `Worktree for PR #${opts.prNumber} is not at the PR head (${shortHead}); local commits were left untouched.`,
      );
    };

    if (existing) {
      return refresh(existing);
    }

    ensureDir(worktreesDir(opts.stateDir));
    await runGit(opts.repoRoot, ["worktree", "prune"], env, { signal: opSignal });

    const localBranch =
      headRef && !(await isBranchCheckedOutElsewhere(opts.repoRoot, headRef, wtPath, env, opSignal))
        ? headRef
        : fallbackBranch;
    if (await isBranchCheckedOutElsewhere(opts.repoRoot, localBranch, wtPath, env, opSignal)) {
      return primaryFallback(
        `Could not create a worktree for PR #${opts.prNumber}: branch "${localBranch}" is checked out elsewhere; opened the primary checkout at ${opts.repoRoot} instead.`,
      );
    }

    const addArgs = (await localBranchExists(opts.repoRoot, localBranch, env, opSignal))
      ? ["worktree", "add", wtPath, localBranch]
      : ["worktree", "add", "-b", localBranch, wtPath, headSha];
    const add = await runGit(opts.repoRoot, addArgs, env, { signal: opSignal });
    if (!add.ok) {
      return primaryFallback(
        `Could not create a worktree for PR #${opts.prNumber} at ${wtPath}: ${add.stderr || add.stdout}; opened the primary checkout at ${opts.repoRoot} instead.`,
      );
    }

    const status = await getWorktreeStatus(wtPath, env, opSignal);
    if (!status) {
      return primaryFallback(
        `Worktree for PR #${opts.prNumber} was created at ${wtPath} but its status could not be read; opened the primary checkout at ${opts.repoRoot} instead.`,
      );
    }
    return refresh(status);
  });
}

export async function removePrWorktree(
  repoRoot: string,
  wtPath: string,
  opts: { force?: boolean; env?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<void> {
  const env = opts.env ?? (process.env as Record<string, string>);
  const active = activeEnsures.get(path.resolve(wtPath));
  let settling: Promise<void> | undefined;
  if (active) {
    active.cancelled = true;
    activeEnsures.delete(path.resolve(wtPath));
    active.controller.abort();
    settling = active.promise.then(
      () => undefined,
      () => undefined,
    );
  }
  const removal = withWorktreeLock(wtPath, opts.signal, async () => {
    throwIfAborted(opts.signal);
    if (!fs.existsSync(wtPath)) {
      fs.rmSync(fetchedHeadPath(wtPath), { force: true });
      return;
    }

    const args = opts.force
      ? ["worktree", "remove", "--force", wtPath]
      : ["worktree", "remove", wtPath];
    const res = await runGit(repoRoot, args, env, { signal: opts.signal });
    if (!res.ok) {
      throw new Error(`git worktree remove failed: ${res.stderr || res.stdout}`);
    }
    fs.rmSync(fetchedHeadPath(wtPath), { force: true });
  });
  await settling;
  await removal;
}

export async function pushWorktreeBranch(
  wtPath: string,
  targetBranch: string,
  opts: {
    remote?: string;
    repo?: RepoRef;
    env?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const env = opts.env ?? (process.env as Record<string, string>);
  const branch = targetBranch.trim();
  if (!branch) throw new Error("Target push branch is required");
  return withWorktreeLock(wtPath, opts.signal, async () => {
    throwIfAborted(opts.signal);
    const remote = await resolveRemoteName(
      wtPath,
      { remote: opts.remote, repo: opts.repo, env },
      opts.signal,
    );
    if (isFallbackPrBranch(branch)) {
      throw new Error(
        `Refusing to push local fallback branch "${branch}" to ${remote}; no branch on ${remote} matches the PR head.`,
      );
    }

    // Never force-push from the approval runner. Do not apply the short network timeout: pushes
    // may run slow pre-push hooks.
    const res = await runGit(wtPath, ["push", remote, `HEAD:refs/heads/${branch}`], env, {
      network: true,
      timeout: false,
      signal: opts.signal,
    });
    if (!res.ok) {
      throw new Error(`git push failed: ${res.stderr || res.stdout}`);
    }
    return res.stderr || res.stdout || `Pushed HEAD to ${remote}/${branch}`;
  });
}
