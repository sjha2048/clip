import path from "node:path";
import { Terminal, type ITerminalAddon } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import {
  MAX_OUT_CHUNK_BYTES,
  type Artifact,
  type HarnessDescriptor,
  type LocalRepoDescriptor,
  type PageContext,
  type PendingApproval,
  type PrThread,
  type ServerMessage,
  type SessionInfo,
  type WorkstreamInfo,
  type WorktreeInfo,
} from "@clip/shared";
import { decideApproval, loadApprovals } from "./approvals.ts";
import {
  loadHarnessCatalog,
  readConfigFile,
  readSavedHarnessChoice,
  resolveShellEnv,
  type HarnessCatalog,
  type HarnessConfig,
} from "./config.ts";
import {
  buildRestrictedHarnessCommand,
  type HarnessLaunchOverrides,
} from "./model-launch.ts";
import { installedHarnesses } from "./model-policy.ts";
import { writeArtifactContext } from "./context.ts";
import { fetchPrThreads } from "./github.ts";
import { RUN_KEY_PREFIX, type TerminalHost, type TerminalSpec } from "./harness/index.ts";
import { taskIdToOpenCodeSessionId, taskIdToUuid } from "./harness/pty-adapters.ts";
import { artifactDirId, siblingKey } from "./identity.ts";
import { ensureCliLauncher } from "./install-host.ts";
import { recordVisitAndComputeDelta, terminalId, writeMemoryView } from "./memory.ts";
import { binDir, ensureDir, prWorktreePath, workspaceDir } from "./paths.ts";
import { getPinnedRepo, setPinnedRepo } from "./pins.ts";
import type { Access } from "./recall.ts";
import { listLocalRepos, matchLocalRepo } from "./repo-match.ts";
import {
  getWorkstreamForArtifact,
  linkArtifactToWorkstream,
  listWorkstreams as listWorkstreamsStore,
} from "./workstreams.ts";
import { ensurePrWorktree, getWorktreeStatus, removePrWorktree } from "./worktrees.ts";

export type ClientSink = (msg: ServerMessage) => void;

export interface AttachOptions {
  key: string;
  cols: number;
  rows: number;
  cwd?: string;
  harness?: string;
  artifact?: Artifact;
  context?: PageContext;
}

interface ManagedSession {
  key: string;
  sessionId: string;
  harness: string;
  provider?: string;
  model?: string;
  modelSelector?: string;
  cwd: string;
  repoRoot?: string;
  worktreePath?: string;
  contextFile?: string;
  memoryFile?: string;
  deltaFile?: string;
  workstream?: string;
  artifact?: Artifact;
  context?: PageContext;
  cols: number;
  rows: number;
  createdAt: number;
  proc: Bun.Subprocess;
  pid: number | null;
  alive: boolean;
  exitCode: number | null;
  headless: Terminal;
  serializeAddon: SerializeAddon;
  decoder: TextDecoder;
  /** Tracks DEC private modes (e.g. ?1006h SGR mouse) that SerializeAddon drops. */
  decPrivateModes: Set<number>;
  escTail: string;
  sinks: Set<ClientSink>;
  disposed: boolean;
}

type SpawnSpec = TerminalSpec &
  Pick<
    ManagedSession,
    | "cols"
    | "rows"
    | "repoRoot"
    | "worktreePath"
    | "contextFile"
    | "memoryFile"
    | "deltaFile"
    | "workstream"
    | "artifact"
    | "context"
  >;

const REPLAYED_DEC_MODES = [1000, 1002, 1003, 1004, 1006, 1007, 2004] as const;

function trackDecPrivateModes(session: ManagedSession, text: string): void {
  const combined = session.escTail + text;
  // Reset clears all private modes.
  const resetIdx = combined.lastIndexOf("\x1bc");
  const scan = resetIdx !== -1 ? (session.decPrivateModes.clear(), combined.slice(resetIdx + 2)) : combined;

  const re = /\x1b\[\?([0-9;]+)([hl])/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(scan)) !== null) {
    const enable = match[2] === "h";
    for (const part of match[1]!.split(";")) {
      const code = Number.parseInt(part, 10);
      if (!Number.isFinite(code)) continue;
      if (enable) session.decPrivateModes.add(code);
      else session.decPrivateModes.delete(code);
    }
  }

  // Keep a small trailing ESC sequence fragment in case a CSI spans chunks.
  const lastEsc = scan.lastIndexOf("\x1b");
  session.escTail = lastEsc !== -1 && scan.length - lastEsc <= 24 ? scan.slice(lastEsc) : "";
}

function buildModeRestoreSequence(modes: Set<number>): string {
  const active: number[] = [];
  for (const code of REPLAYED_DEC_MODES) {
    if (modes.has(code)) active.push(code);
  }
  return active.length > 0 ? active.map((c) => `\x1b[?${c}h`).join("") : "";
}

function clampCols(cols: number): number {
  const n = Number.isFinite(cols) ? Math.floor(cols) : 80;
  return Math.max(20, Math.min(500, n));
}

function clampRows(rows: number): number {
  const n = Number.isFinite(rows) ? Math.floor(rows) : 24;
  return Math.max(5, Math.min(200, n));
}

function safeSend(sink: ClientSink, msg: ServerMessage): void {
  try {
    sink(msg);
  } catch {
    // Ignore sink errors; socket close/error cleanup will detach the sink.
  }
}

/**
 * Split a UTF-16 string into chunks whose UTF-8 byte length is <= maxBytes,
 * never splitting a UTF-16 surrogate pair.
 */
export function chunkUtf8(str: string, maxBytes: number): string[] {
  if (str.length === 0) return [];
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  let i = 0;

  while (i < str.length) {
    const cp = str.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;

    if (bytes + cpBytes > maxBytes && i > start) {
      chunks.push(str.slice(start, i));
      start = i;
      bytes = 0;
    }

    bytes += cpBytes;
    i += step;
  }

  if (start < str.length) {
    chunks.push(str.slice(start));
  }
  return chunks;
}

export class SessionManager implements TerminalHost {
  private readonly stateDir: string;
  private readonly injectedHarness?: HarnessConfig;
  private readonly modelLaunch?: HarnessLaunchOverrides;
  private readonly legacyMode: boolean;
  private readonly catalog?: HarnessCatalog;
  private readonly shellEnv?: Record<string, string>;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly prHeadRefs = new Map<string, string>();
  private readonly keyQueues = new Map<string, Promise<void>>();
  private readonly keyEpochs = new Map<string, number>();
  private readonly prepControllers = new Map<string, AbortController>();
  private readonly launchSinks = new Map<string, ClientSink>();
  private readonly addressTimers = new Map<string, Timer>();
  /** Processes told to stop, including ones already removed from `sessions`. */
  private readonly stopping = new Set<Promise<unknown>>();
  /** What the user has removed access to. */
  access: () => Access = () => ({ revoked: () => false, hidden: () => false });

  constructor(
    stateDir: string,
    harness?: HarnessConfig,
    modelLaunch?: HarnessLaunchOverrides,
    shellEnv?: Record<string, string>,
  ) {
    this.stateDir = stateDir;
    this.injectedHarness = harness;
    this.modelLaunch = modelLaunch;
    this.shellEnv = shellEnv;
    this.legacyMode = modelLaunch?.testOnlyUnrestricted === true;
    if (this.legacyMode || harness) {
      this.catalog = harness
        ? { defaultHarness: harness.id, harnesses: [harness] }
        : loadHarnessCatalog(stateDir, resolveShellEnv());
    }
    try {
      ensureCliLauncher(stateDir);
    } catch {
      // Ignore launcher creation errors in read-only test dirs.
    }
  }

  listHarnesses(): { harnesses: HarnessDescriptor[]; defaultHarness: string } {
    if (this.legacyMode && this.catalog) {
      return {
        harnesses: this.catalog.harnesses.map((h) => ({ id: h.id, label: h.label })),
        defaultHarness: this.catalog.defaultHarness,
      };
    }
    // Only installed built-in harnesses are selectable. Custom harness commands are refused.
    const installed = installedHarnesses(this.shellEnv ?? resolveShellEnv());
    const saved = readSavedHarnessChoice(this.stateDir);
    const defaultHarness =
      (saved && installed.some((h) => h.id === saved) ? saved : installed[0]?.id) ?? "";
    return { harnesses: installed, defaultHarness };
  }

  listRepos(): LocalRepoDescriptor[] {
    return listLocalRepos(this.stateDir);
  }

  listWorkstreams(): WorkstreamInfo[] {
    return listWorkstreamsStore(this.stateDir);
  }

  linkWorkstream(
    key: string,
    workstreamName: string | null,
    artifact?: Artifact,
  ): WorkstreamInfo[] {
    const existing = this.sessions.get(key);
    const resolvedArtifact = artifact ?? existing?.artifact;
    const sessionId = artifactDirId(key);
    const { affectedKeys } = linkArtifactToWorkstream(
      this.stateDir,
      {
        key,
        sessionId,
        label: resolvedArtifact?.label ?? key,
        kind: resolvedArtifact?.kind ?? "scratch",
        url: existing?.context?.url ?? resolvedArtifact?.url,
        repoRoot: existing?.repoRoot ?? getPinnedRepo(this.stateDir, key),
      },
      workstreamName,
    );

    // Refresh context.md and prompt.txt for every live session touched by this workstream change.
    for (const affectedKey of affectedKeys) {
      const live = this.sessions.get(affectedKey);
      if (!live) continue;
      const ws = this.workstreamFor(affectedKey);
      live.workstream = ws?.id;
      const { contextFile } = writeArtifactContext(this.stateDir, live.sessionId, {
        key: affectedKey,
        artifact: live.artifact,
        context: live.context,
        repoRoot: live.repoRoot,
        memoryFile: live.memoryFile,
        deltaFile: live.deltaFile,
        workstream: ws,
      });
      live.contextFile = contextFile;
    }

    return listWorkstreamsStore(this.stateDir);
  }

  /** An item's workstream without entries the user removed access to. */
  private workstreamFor(key: string): WorkstreamInfo | undefined {
    const workstream = getWorkstreamForArtifact(this.stateDir, key);
    if (!workstream) return undefined;
    const { revoked } = this.access();
    return { ...workstream, artifacts: workstream.artifacts.filter((a) => !revoked([siblingKey(a)])) };
  }

  /** End terminals on pages the user removed access to; their agents have already read them. */
  closeRevoked(): void {
    const { revoked } = this.access();
    const keys = new Set([
      ...this.sessions.keys(),
      ...this.keyEpochs.keys(),
      ...this.prepControllers.keys(),
    ]);
    for (const key of keys) {
      if (revoked([key])) this.kill(key);
    }
  }

  private currentEpoch(key: string): number {
    const current = this.keyEpochs.get(key);
    if (current !== undefined) return current;
    this.keyEpochs.set(key, 0);
    return 0;
  }

  private bumpEpoch(key: string): void {
    this.keyEpochs.set(key, this.currentEpoch(key) + 1);
  }

  private runKeyExclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    const prev = this.keyQueues.get(key);
    const gate = Promise.withResolvers<void>();
    const tail = (prev ?? Promise.resolve()).then(() => gate.promise);
    this.keyQueues.set(key, tail);
    return (async () => {
      try {
        if (prev) await prev;
        return await action();
      } finally {
        gate.resolve();
        if (this.keyQueues.get(key) === tail) this.keyQueues.delete(key);
      }
    })();
  }

  private clearAddressTimer(key: string): void {
    const timer = this.addressTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.addressTimers.delete(key);
  }

  private abortPreparation(key: string): void {
    const controller = this.prepControllers.get(key);
    if (!controller) return;
    this.prepControllers.delete(key);
    controller.abort();
  }

  private resolveHarness(id?: string): HarnessConfig {
    if (!this.catalog) throw new Error("Harness catalog is unavailable");
    if (id) {
      const found = this.catalog.harnesses.find((h) => h.id === id);
      if (!found) throw new Error(`Unknown harness "${id}"`);
      return found;
    }
    const def =
      this.catalog.harnesses.find((h) => h.id === this.catalog!.defaultHarness) ??
      this.catalog.harnesses[0];
    if (!def) throw new Error("No harnesses configured");
    return def;
  }

  private toInfo(session: ManagedSession): SessionInfo {
    return {
      key: session.key,
      sessionId: session.sessionId,
      harness: session.harness,
      ...(session.provider ? { provider: session.provider } : {}),
      ...(session.model ? { model: session.model } : {}),
      ...(session.modelSelector ? { modelSelector: session.modelSelector } : {}),
      cwd: session.cwd,
      repoRoot: session.repoRoot,
      worktreePath: session.worktreePath,
      contextFile: session.contextFile,
      memoryFile: session.memoryFile,
      deltaFile: session.deltaFile,
      workstream: session.workstream,
      pid: session.pid,
      alive: session.alive,
      exitCode: session.exitCode,
      createdAt: session.createdAt,
    };
  }

  async getPrThreads(
    key: string,
    artifact: Artifact,
  ): Promise<{ threads: PrThread[]; worktree?: WorktreeInfo }> {
    if (artifact.kind !== "github-pr" || !artifact.repo || !artifact.number) {
      throw new Error("Current page is not a GitHub pull request");
    }
    const env = resolveShellEnv();
    const res = fetchPrThreads(artifact.repo, artifact.number, env);
    if (res.pr.headRefName) {
      this.prHeadRefs.set(key, res.pr.headRefName);
    }
    const sessionId = terminalId(this.stateDir, artifactDirId(key));
    const worktree = await getWorktreeStatus(prWorktreePath(sessionId, this.stateDir), env);
    return { threads: res.threads, worktree };
  }

  listApprovals(key: string): PendingApproval[] {
    return loadApprovals(this.stateDir, key);
  }

  broadcastApprovals(key: string): void {
    const approvals = loadApprovals(this.stateDir, key);
    const session = this.sessions.get(key);
    if (!session || session.disposed) return;
    const msg: ServerMessage = { type: "approvals", key, approvals };
    for (const subscriber of session.sinks) {
      safeSend(subscriber, msg);
    }
  }

  async decideApproval(
    key: string,
    id: string,
    decision: "approve" | "reject",
  ): Promise<PendingApproval[]> {
    const approvals = await decideApproval(this.stateDir, key, id, decision, {
      env: resolveShellEnv(),
    });
    this.broadcastApprovals(key);
    return approvals;
  }

  async addressThread(
    sink: ClientSink,
    opts: AttachOptions & { artifact: Artifact; thread: PrThread },
  ): Promise<void> {
    const epoch = this.currentEpoch(opts.key);
    return this.runKeyExclusive(opts.key, () => this.addressThreadLocked(sink, opts, epoch));
  }

  private async addressThreadLocked(
    sink: ClientSink,
    opts: AttachOptions & { artifact: Artifact; thread: PrThread },
    epoch: number,
  ): Promise<void> {
    const { key, artifact, thread } = opts;
    if (artifact.kind !== "github-pr" || !artifact.repo || !artifact.number) {
      throw new Error("Address thread is only available on GitHub pull requests");
    }
    if (this.currentEpoch(key) !== epoch) return;

    const env = resolveShellEnv();
    const repoRoot =
      getPinnedRepo(this.stateDir, key) ?? matchLocalRepo(artifact.repo, this.stateDir);
    if (!repoRoot) {
      throw new Error(
        `No local git checkout found for ${artifact.repo.owner}/${artifact.repo.repo}`,
      );
    }

    const sessionId = terminalId(this.stateDir, artifactDirId(key));
    let headRef = this.prHeadRefs.get(key);
    if (!headRef) {
      try {
        const fetched = fetchPrThreads(artifact.repo, artifact.number, env);
        headRef = fetched.pr.headRefName;
        if (headRef) this.prHeadRefs.set(key, headRef);
      } catch {
        // Fall back to pull/<num>/head fetch inside ensurePrWorktree.
      }
    }

    const controller = new AbortController();
    this.prepControllers.set(key, controller);
    let wt: WorktreeInfo;
    try {
      wt = await ensurePrWorktree({
        stateDir: this.stateDir,
        sessionId,
        repoRoot,
        prNumber: artifact.number,
        headRef,
        repo: artifact.repo,
        env,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        return;
      }
      throw err;
    } finally {
      if (this.prepControllers.get(key) === controller) this.prepControllers.delete(key);
    }
    if (controller.signal.aborted || this.currentEpoch(key) !== epoch) return;

    const existing = this.sessions.get(key);
    const alreadyInWorktree =
      Boolean(existing && existing.alive && !existing.disposed && existing.cwd === wt.path);
    let attached = alreadyInWorktree;

    if (!alreadyInWorktree) {
      attached = await this.restartLocked(sink, {
        key,
        cols: opts.cols,
        rows: opts.rows,
        cwd: wt.path,
        harness: opts.harness ?? existing?.harness,
        artifact,
        context: opts.context ?? existing?.context,
      });
    }
    if (!attached) return;

    const latest = thread.comments[thread.comments.length - 1] ?? thread.comments[0];
    const loc = thread.line ? `${thread.path}:${thread.line}` : thread.path;
    const excerpt = (latest?.body ?? "").replace(/\s+/g, " ").trim().slice(0, 320);
    const prompt = `Address PR #${artifact.number} review thread on ${loc} (@${latest?.author ?? "reviewer"}): "${excerpt}" (commentId=${thread.commentId}, threadId=${thread.id}). Make the fix in this worktree, run relevant tests, then draft a push (\`clip draft push\`) and a reply (\`clip draft reply --comment-id ${thread.commentId} --thread-id ${thread.id} --resolve --body "..."\`) for my approval.\r`;

    const delayMs = alreadyInWorktree ? 50 : 1200;
    this.clearAddressTimer(key);
    const timer = setTimeout(() => {
      if (this.addressTimers.get(key) === timer) this.addressTimers.delete(key);
      this.input(key, prompt);
    }, delayMs);
    timer.unref();
    this.addressTimers.set(key, timer);
  }

  async removePrWorktree(
    sink: ClientSink,
    opts: AttachOptions & { force?: boolean },
  ): Promise<void> {
    this.abortPreparation(opts.key);
    return this.runKeyExclusive(opts.key, () => this.removePrWorktreeLocked(sink, opts));
  }

  private async removePrWorktreeLocked(
    sink: ClientSink,
    opts: AttachOptions & { force?: boolean },
  ): Promise<void> {
    const { key } = opts;
    const prev = this.sessions.get(key);
    const artifact = opts.artifact ?? prev?.artifact;
    const sessionId = terminalId(this.stateDir, artifactDirId(key));
    const repoRoot =
      prev?.repoRoot ??
      getPinnedRepo(this.stateDir, key) ??
      (artifact?.repo ? matchLocalRepo(artifact.repo, this.stateDir) : undefined);

    if (!repoRoot) {
      throw new Error("Cannot locate primary git repository for this worktree");
    }

    const wtPath = prWorktreePath(sessionId, this.stateDir);
    if (prev && prev.cwd === wtPath) {
      this.kill(key);
    }
    const epoch = this.currentEpoch(key);
    await removePrWorktree(repoRoot, wtPath, { force: opts.force, env: resolveShellEnv() });
    if (this.currentEpoch(key) !== epoch) return;
    await this.attachLocked(
      sink,
      {
        key,
        cols: opts.cols,
        rows: opts.rows,
        cwd: repoRoot,
        harness: opts.harness ?? prev?.harness,
        artifact,
        context: opts.context ?? prev?.context,
      },
      epoch,
    );
  }

  updateContext(key: string, artifact: Artifact | undefined, context: PageContext): void {
    const access = this.access();
    if (access.revoked([key])) return;
    const existing = this.sessions.get(key);
    const mergedArtifact = artifact ?? existing?.artifact;
    const sessionId = artifactDirId(key);
    if (existing) {
      existing.artifact = mergedArtifact;
      existing.context = context;
    }
    const visit = recordVisitAndComputeDelta(this.stateDir, sessionId, {
      key,
      artifact: mergedArtifact,
      context,
      repoRoot: existing?.repoRoot,
      countVisit: false,
    });
    visit.memoryFile = writeMemoryView(this.stateDir, sessionId, access.hidden);
    const ws = this.workstreamFor(key);
    const { contextFile } = writeArtifactContext(this.stateDir, sessionId, {
      key,
      artifact: mergedArtifact,
      context,
      repoRoot: existing?.repoRoot,
      memoryFile: visit.memoryFile,
      deltaFile: visit.deltaFile,
      workstream: ws,
    });
    if (existing) {
      existing.contextFile = contextFile;
      existing.memoryFile = visit.memoryFile;
      existing.deltaFile = visit.deltaFile;
      existing.workstream = ws?.id;
    }
  }

  async attach(sink: ClientSink, opts: AttachOptions): Promise<void> {
    const epoch = this.currentEpoch(opts.key);
    await this.runKeyExclusive(opts.key, async () => {
      await this.attachLocked(sink, opts, epoch);
    });
  }

  private async attachLocked(
    sink: ClientSink,
    opts: AttachOptions,
    epoch: number,
  ): Promise<boolean> {
    const key = opts.key;
    const cols = clampCols(opts.cols);
    const rows = clampRows(opts.rows);
    const access = this.access();
    if (access.revoked([key])) {
      throw new Error("You removed Clip's access to this page. To use it again, run: clip restore <page-url>");
    }
    const existing = this.sessions.get(key);
    if (this.currentEpoch(key) !== epoch) return false;
    const sessionId = artifactDirId(key);
    if (existing && existing.alive && !existing.disposed) {
      const ws = this.workstreamFor(key);
      existing.workstream = ws?.id;
      if (opts.artifact || opts.context) {
        if (opts.artifact) existing.artifact = opts.artifact;
        if (opts.context) existing.context = opts.context;
        const visit = recordVisitAndComputeDelta(this.stateDir, sessionId, {
          key,
          artifact: existing.artifact,
          context: existing.context,
          repoRoot: existing.repoRoot,
          countVisit: true,
        });
        visit.memoryFile = writeMemoryView(this.stateDir, sessionId, access.hidden);
        existing.memoryFile = visit.memoryFile;
        existing.deltaFile = visit.deltaFile;
        const { contextFile } = writeArtifactContext(this.stateDir, sessionId, {
          key,
          artifact: existing.artifact,
          context: existing.context,
          repoRoot: existing.repoRoot,
          memoryFile: visit.memoryFile,
          deltaFile: visit.deltaFile,
          workstream: ws,
        });
        existing.contextFile = contextFile;
      }

      if (existing.cols !== cols || existing.rows !== rows) {
        existing.cols = cols;
        existing.rows = rows;
        try {
          existing.proc.terminal?.resize(cols, rows);
        } catch {
          // PTY may have closed concurrently.
        }
        existing.headless.resize(cols, rows);
      }

      const drain = Promise.withResolvers<void>();
      existing.headless.write("", drain.resolve);
      await drain.promise;
      if (this.currentEpoch(key) !== epoch) return false;
      if (!existing.disposed && existing.alive && this.sessions.get(key) === existing) {
        const replay =
          existing.serializeAddon.serialize({ scrollback: 2000 }) +
          buildModeRestoreSequence(existing.decPrivateModes);
        safeSend(sink, {
          type: "attached",
          session: this.toInfo(existing),
          reattached: true,
        });
        for (const chunk of chunkUtf8(replay, MAX_OUT_CHUNK_BYTES)) {
          safeSend(sink, {
            type: "out",
            key,
            data: chunk,
            replay: true,
          });
        }
        existing.sinks.add(sink);
        return true;
      }
    }

    // Task runs are started by the runtime; attaching must never start another one.
    if (key.startsWith(RUN_KEY_PREFIX)) throw new Error("That run is no longer in a terminal.");

    if (existing) {
      this.disposeSession(existing);
      if (this.sessions.get(key) === existing) {
        this.sessions.delete(key);
      }
    }

    // Existing sessions keep their harness; new sessions follow the saved choice.
    const existingHarness = opts.harness ?? existing?.harness;
    const visit = recordVisitAndComputeDelta(this.stateDir, sessionId, {
      key,
      artifact: opts.artifact,
      context: opts.context,
      countVisit: true,
    });
    visit.memoryFile = writeMemoryView(this.stateDir, sessionId, access.hidden);
    // After the visit is recorded, which brings over an earlier version's pin and session.
    const harnessSessionId = terminalId(this.stateDir, sessionId);
    const pinnedRepo = getPinnedRepo(this.stateDir, key);
    const repoRoot =
      pinnedRepo ??
      (opts.artifact?.repo ? matchLocalRepo(opts.artifact.repo, this.stateDir) : undefined);
    const existingWt = await getWorktreeStatus(
      prWorktreePath(harnessSessionId, this.stateDir),
      this.shellEnv ?? resolveShellEnv(),
    );
    if (this.access().revoked([key])) {
      throw new Error("You removed Clip's access to this page. To use it again, run: clip restore <page-url>");
    }
    const cwd = opts.cwd
      ? path.resolve(opts.cwd)
      : existingWt?.path ?? repoRoot ?? workspaceDir(sessionId, this.stateDir);
    const activeWorktreePath = existingWt && cwd === existingWt.path ? existingWt.path : undefined;
    ensureDir(cwd);

    const ws = this.workstreamFor(key);
    const { contextFile, promptFile } = writeArtifactContext(this.stateDir, sessionId, {
      key,
      artifact: opts.artifact,
      context: opts.context,
      repoRoot,
      memoryFile: visit.memoryFile,
      deltaFile: visit.deltaFile,
      workstream: ws,
    });

    this.launchSinks.set(key, sink);
    try {
    const sessionIds: Record<string, string> = {
      omp: taskIdToUuid(harnessSessionId),
      pi: harnessSessionId,
      opencode: taskIdToOpenCodeSessionId(harnessSessionId),
    };
    const configArgs = readConfigFile(this.stateDir)?.harnessArgs;
    const userArgs =
      Array.isArray(configArgs) && configArgs.every((a): a is string => typeof a === "string")
        ? [...configArgs]
        : undefined;
    const baseEnv = this.shellEnv ?? resolveShellEnv();
    let built: {
      command: string[];
      env: Record<string, string>;
      harnessId: string;
      provider?: string;
      model?: string;
      selector?: string;
    };
    if (this.legacyMode) {
      const legacyHarness = this.resolveHarness(opts.harness);
      const resolvedArgs = legacyHarness.args.map((arg) =>
        arg
          .replaceAll("{sessionId}", harnessSessionId)
          .replaceAll("{sessionUuid}", taskIdToUuid(harnessSessionId))
          .replaceAll("{workspace}", cwd)
          .replaceAll("{promptFile}", promptFile)
          .replaceAll("{contextFile}", contextFile),
      );
      built = {
        command: [legacyHarness.command, ...resolvedArgs],
        env: baseEnv,
        harnessId: legacyHarness.id,
      };
    } else {
      const command = await buildRestrictedHarnessCommand({
        ...(this.modelLaunch ?? {}),
        stateDir: this.stateDir,
        env: baseEnv,
        cwd,
        existingHarness,
        sessionIds,
        promptFile,
        contextFile,
        userArgs,
      });
      built = {
        command: command.command,
        env: command.env,
        harnessId: command.harnessId,
        provider: command.provider,
        model: command.model,
        selector: command.selector,
      };
    }
    if (this.access().revoked([key])) {
      throw new Error("You removed Clip's access to this page. To use it again, run: clip restore <page-url>");
    }
    if (this.currentEpoch(key) !== epoch) return false;
    const clipBin = binDir(this.stateDir);
    const currentPath = built.env.PATH ?? baseEnv.PATH ?? process.env.PATH ?? "/usr/bin:/bin";
    const mergedPath = currentPath.split(path.delimiter).includes(clipBin)
      ? currentPath
      : `${clipBin}${path.delimiter}${currentPath}`;

    const env: Record<string, string> = {
      ...built.env,
      PATH: mergedPath,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      CLIP_STATE_DIR: this.stateDir,
      CLIP_ARTIFACT_KEY: key,
      CLIP_ARTIFACT_ID: sessionId,
      CLIP_ARTIFACT_KIND: opts.artifact?.kind ?? "scratch",
      CLIP_CONTEXT_FILE: contextFile,
      CLIP_MEMORY_FILE: visit.memoryFile,
    };
    const pageUrl = opts.context?.url ?? opts.artifact?.url;
    if (pageUrl) env.CLIP_PAGE_URL = pageUrl;
    if (opts.context?.title) env.CLIP_PAGE_TITLE = opts.context.title;
    if (repoRoot) env.CLIP_REPO_ROOT = repoRoot;
    if (activeWorktreePath) env.CLIP_WORKTREE_PATH = activeWorktreePath;
    if (opts.artifact?.kind === "github-pr" && opts.artifact.repo && opts.artifact.number) {
      env.CLIP_PR_HOST = opts.artifact.repo.host;
      env.CLIP_PR_OWNER = opts.artifact.repo.owner;
      env.CLIP_PR_REPO = opts.artifact.repo.repo;
      env.CLIP_PR_NUMBER = String(opts.artifact.number);
    }
    const cachedHeadRef = this.prHeadRefs.get(key);
    if (cachedHeadRef) env.CLIP_PR_BRANCH = cachedHeadRef;
    if (visit.deltaFile) env.CLIP_DELTA_FILE = visit.deltaFile;
    if (ws) {
      env.CLIP_WORKSTREAM = ws.id;
      env.CLIP_WORKSTREAM_FILE = ws.memoryFile;
    }

    this.spawnSession(
      {
        key,
        sessionId,
        harness: built.harnessId,
        ...(built.provider ? { provider: built.provider } : {}),
        ...(built.model ? { model: built.model } : {}),
        ...(built.selector ? { modelSelector: built.selector } : {}),
        cwd,
        repoRoot,
        worktreePath: activeWorktreePath,
        contextFile,
        memoryFile: visit.memoryFile,
        deltaFile: visit.deltaFile,
        workstream: ws?.id,
        artifact: opts.artifact,
        context: opts.context,
        cols,
        rows,
        command: built.command,
        env,
      },
      { sink: this.launchSinks.get(key) === sink ? sink : undefined },
    );
    return true;
    } finally {
      if (this.launchSinks.get(key) === sink) this.launchSinks.delete(key);
    }
  }

  startTerminal(spec: TerminalSpec, onExit: (code: number) => void): void {
    this.spawnSession(
      { ...spec, cols: 120, rows: 36, env: { ...spec.env, TERM: "xterm-256color", COLORTERM: "truecolor" } },
      { onExit },
    );
  }

  private spawnSession(
    { command, env, ...info }: SpawnSpec,
    { sink, onExit }: { sink?: ClientSink; onExit?: (code: number) => void },
  ): void {
    const { key, cols, rows, cwd } = info;
    const headless = new Terminal({
      cols,
      rows,
      scrollback: 5000,
      allowProposedApi: true,
    });
    const serializeAddon = new SerializeAddon();
    headless.loadAddon(serializeAddon as unknown as ITerminalAddon);

    let session!: ManagedSession;
    const earlyChunks: string[] = [];

    const proc = Bun.spawn(command, {
      cwd,
      env,
      terminal: {
        cols,
        rows,
        data(_terminal, chunk) {
          if (!session) {
            const early = new TextDecoder("utf-8").decode(chunk);
            if (early.length > 0) earlyChunks.push(early);
            return;
          }
          if (session.disposed) return;
          const text = session.decoder.decode(chunk, { stream: true });
          if (text.length === 0) return;
          trackDecPrivateModes(session, text);
          session.headless.write(text);
          for (const piece of chunkUtf8(text, MAX_OUT_CHUNK_BYTES)) {
            const msg: ServerMessage = { type: "out", key, data: piece };
            for (const subscriber of session.sinks) {
              safeSend(subscriber, msg);
            }
          }
        },
      },
    });

    session = {
      ...info,
      createdAt: Date.now(),
      proc,
      pid: proc.pid,
      alive: true,
      exitCode: null,
      headless,
      serializeAddon,
      decoder: new TextDecoder("utf-8"),
      decPrivateModes: new Set<number>(),
      escTail: "",
      sinks: new Set<ClientSink>(),
      disposed: false,
    };

    this.sessions.set(key, session);

    proc.exited
      .then((code) => {
        if (!session.disposed) {
          const tail = session.decoder.decode();
          if (tail.length > 0) {
            session.headless.write(tail);
            for (const piece of chunkUtf8(tail, MAX_OUT_CHUNK_BYTES)) {
              const msg: ServerMessage = { type: "out", key, data: piece };
              for (const subscriber of session.sinks) {
                safeSend(subscriber, msg);
              }
            }
          }
        }
        session.alive = false;
        session.pid = null;
        session.exitCode = code;
        try {
          proc.terminal?.close();
        } catch {
          // Ignore close errors.
        }
        if (!session.disposed) {
          const exitMsg: ServerMessage = { type: "exit", key, code };
          for (const subscriber of session.sinks) {
            safeSend(subscriber, exitMsg);
          }
        }
        // A finished run's terminal is never joined again, so release its scrollback.
        if (key.startsWith(RUN_KEY_PREFIX) && this.sessions.get(key) === session) this.kill(key);
        onExit?.(code);
      })
      .catch(() => {
        session.alive = false;
        session.pid = null;
      });

    if (sink) {
      safeSend(sink, {
        type: "attached",
        session: this.toInfo(session),
        reattached: false,
      });
      session.sinks.add(sink);
    }
    for (const early of earlyChunks) {
      trackDecPrivateModes(session, early);
      session.headless.write(early);
      if (!sink) continue;
      for (const piece of chunkUtf8(early, MAX_OUT_CHUNK_BYTES)) {
        safeSend(sink, { type: "out", key, data: piece });
      }
    }
  }

  input(key: string, data: string): { ok: true } | { ok: false; error: string } {
    const session = this.sessions.get(key);
    if (!session || !session.alive || session.disposed || !session.proc.terminal) {
      return { ok: false, error: `Session "${key}" is not running` };
    }
    session.proc.terminal.write(data);
    return { ok: true };
  }

  resize(key: string, cols: number, rows: number): void {
    const session = this.sessions.get(key);
    if (!session || !session.alive || session.disposed) return;
    const clampedCols = clampCols(cols);
    const clampedRows = clampRows(rows);
    if (session.cols === clampedCols && session.rows === clampedRows) return;
    session.cols = clampedCols;
    session.rows = clampedRows;
    try {
      session.proc.terminal?.resize(clampedCols, clampedRows);
    } catch {
      // Ignore if PTY exited concurrently.
    }
    session.headless.resize(clampedCols, clampedRows);
  }

  detach(sink: ClientSink, key: string): void {
    this.sessions.get(key)?.sinks.delete(sink);
    if (this.launchSinks.get(key) === sink) {
      this.launchSinks.delete(key);
    }
  }

  detachAll(sink: ClientSink): void {
    for (const session of this.sessions.values()) {
      session.sinks.delete(sink);
    }
    for (const [key, pending] of this.launchSinks) {
      if (pending === sink) this.launchSinks.delete(key);
    }
  }

  kill(key: string): void {
    this.bumpEpoch(key);
    this.clearAddressTimer(key);
    this.abortPreparation(key);
    this.launchSinks.delete(key);
    const session = this.sessions.get(key);
    if (!session) return;
    this.sessions.delete(key);
    if (session.alive && key.startsWith(RUN_KEY_PREFIX)) {
      // Disposal silences the terminal, and `clip attach` waits for this message to return.
      for (const subscriber of session.sinks) safeSend(subscriber, { type: "exit", key, code: 130 });
    }
    this.disposeSession(session);
  }

  async restart(sink: ClientSink, opts: AttachOptions): Promise<void> {
    const epoch = this.currentEpoch(opts.key);
    await this.runKeyExclusive(opts.key, async () => {
      if (this.currentEpoch(opts.key) !== epoch) return;
      await this.restartLocked(sink, opts);
    });
  }

  private async restartLocked(sink: ClientSink, opts: AttachOptions): Promise<boolean> {
    const prev = this.sessions.get(opts.key);
    this.kill(opts.key);
    const epoch = this.currentEpoch(opts.key);
    return this.attachLocked(
      sink,
      {
        ...opts,
        harness: opts.harness ?? prev?.harness,
        artifact: opts.artifact ?? prev?.artifact,
        context: opts.context ?? prev?.context,
      },
      epoch,
    );
  }

  async pinRepo(
    sink: ClientSink,
    opts: AttachOptions & { repoRoot: string | null },
  ): Promise<void> {
    await this.runKeyExclusive(opts.key, async () => {
      setPinnedRepo(this.stateDir, opts.key, opts.repoRoot);
      await this.restartLocked(sink, opts);
    });
  }

  list(): SessionInfo[] {
    return Array.from(this.sessions.values(), (s) => this.toInfo(s));
  }

  /** Resolves once every terminal's process is gone. */
  async shutdownAll(): Promise<void> {
    for (const key of this.keyEpochs.keys()) this.bumpEpoch(key);
    for (const controller of this.prepControllers.values()) controller.abort();
    this.prepControllers.clear();
    for (const timer of this.addressTimers.values()) clearTimeout(timer);
    this.addressTimers.clear();
    this.launchSinks.clear();
    const sessions = Array.from(this.sessions.values());
    for (const { key } of sessions) this.kill(key);
    await Promise.all(this.stopping);
  }

  private disposeSession(session: ManagedSession): void {
    if (session.disposed) return;
    session.disposed = true;
    const wasAlive = session.alive;
    session.alive = false;
    session.pid = null;
    session.sinks.clear();

    if (wasAlive) {
      try {
        session.proc.kill("SIGTERM");
      } catch {
        // Process may already have exited.
      }
      try {
        session.proc.terminal?.close();
      } catch {
        // Ignore close errors.
      }
      try {
        // Interactive shells ignore SIGTERM; SIGHUP ensures clean termination.
        session.proc.kill("SIGHUP");
      } catch {
        // Ignore if already exited.
      }
      const stopped: Promise<unknown> = session.proc.exited.finally(() => this.stopping.delete(stopped));
      this.stopping.add(stopped);
      const killTimer = setTimeout(() => {
        try {
          session.proc.kill("SIGKILL");
        } catch {
          // Ignore if already exited.
        }
      }, 1500);
      killTimer.unref();
      session.proc.exited
        .then(() => clearTimeout(killTimer))
        .catch(() => clearTimeout(killTimer));
    } else {
      try {
        session.proc.terminal?.close();
      } catch {
        // Ignore close errors.
      }
    }

    try {
      session.headless.dispose();
    } catch {
      // Ignore disposal errors.
    }
  }
}
