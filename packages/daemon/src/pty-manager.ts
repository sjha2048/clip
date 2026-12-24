import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Terminal, type ITerminalAddon } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import {
  MAX_OUT_CHUNK_BYTES,
  keyToSessionId,
  parseArtifact,
  type Artifact,
  type PtyActivity,
  type PtyEventName,
  type PtySessionInfo,
  type PtySessionState,
  type RepoRef,
  type ServerMessage,
  type SourceSnapshot,
} from "@clip/shared";
import { resolveShellEnv } from "./config.ts";
import {
  resolveRestrictedPtyHarnessCommand,
  type ResolveRestrictedPtyOptions,
} from "./harness/pty-adapters.ts";
import { artifactDirId, bareKey, linkedKey, privateDirId, withoutProfile } from "./identity.ts";
import { terminalId } from "./memory.ts";
import {
  artifactDir,
  contextMarkdownPath,
  ensureDir,
  promptFilePath,
  workspaceDir,
} from "./paths.ts";
import { getPinnedRepo } from "./pins.ts";
import { matchLocalRepo } from "./repo-match.ts";
import type { PtyBinding, TaskRuntime } from "./runtime.ts";
import { chunkUtf8, type ClientSink } from "./sessions.ts";
import {
  ensurePrWorktree,
  resolveWorktreeSessionId,
  type EnsurePrWorktreeResult,
} from "./worktrees.ts";

export interface PtyAttachRequest {
  taskId: string;
  cols: number;
  rows: number;
  prompt?: string;
  harness?: string;
  cwd?: string;
  url?: string;
  title?: string;
  clipboardText?: string;
}

export interface PtyManagerOptions {
  stateDir: string;
  runtime?: TaskRuntime;
  idleTimeoutMs?: number;
  shellEnv?: Record<string, string>;
  /** Test adapter injection; production uses the real harness and guard. */
  modelLaunch?: ResolveRestrictedPtyOptions["modelLaunch"];
}

interface PendingAttachInput {
  data: string;
  encoding: "utf8" | "base64";
}

interface PendingPtyAttach {
  taskId: string;
  cols: number;
  rows: number;
  url?: string;
  title: string;
  inputs: PendingAttachInput[];
  sinks: Set<ClientSink>;
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
  cancelled: boolean;
  revoked: boolean;
  error?: unknown;
}

interface PtyAttachScope {
  taskId: string;
  safeId: string;
  snapshot: SourceSnapshot | undefined;
  binding: PtyBinding | undefined;
  taskHarnessId: string | undefined;
  url: string | undefined;
  title: string;
  artifact: Artifact | undefined;
  scopedKey: string | undefined;
  isGithubPr: boolean;
  prRepo: RepoRef | undefined;
  prNumber: number | undefined;
  repoRoot: string | undefined;
  shellEnv: Record<string, string>;
}

interface WorktreePreparation {
  worktree?: EnsurePrWorktreeResult;
  worktreeId?: string;
}

interface ManagedPtySession {
  taskId: string;
  title: string;
  url?: string;
  harness: string;
  provider?: string;
  model?: string;
  modelSelector?: string;
  cwd: string;
  repoRoot?: string;
  state: PtySessionState;
  activity?: PtyActivity;
  exitCode: number | null;
  createdAt: number;
  lastActivityAt: number;
  cols: number;
  rows: number;
  proc: Bun.Subprocess;
  headless: Terminal;
  serializeAddon: SerializeAddon;
  decoder: TextDecoder;
  decPrivateModes: Set<number>;
  escTail: string;
  rawChunks: string[];
  rawBytes: number;
  sinks: Set<ClientSink>;
  idleTimer: Timer | null;
  epoch: number;
  disposed: boolean;
  nonce: string;
  lifecycle: boolean;
  pending: Map<string, "permission" | "question">;
  deferredActivity: PtyActivity | null;
  childSessions: Set<string>;
}

const DEFAULT_IDLE_TIMEOUT_MS = 4_000;
const MAX_RAW_BUFFER_BYTES = 256 * 1024;
const MAX_PAGE_TEXT_CHARS = 64 * 1024;
const REVOKED_PAGE_ERROR = "You removed Clip's access to this page. To use it again, run: clip restore <page-url>";

const REPLAYED_DEC_MODES = [1000, 1002, 1003, 1004, 1006, 1007, 2004] as const;

const STATE_RANK: Record<PtySessionState, number> = {
  running: 0,
  idle: 1,
  exited: 2,
};

function clampCols(cols: number): number {
  const n = Number.isFinite(cols) ? Math.floor(cols) : 80;
  return Math.max(20, Math.min(400, n));
}

function clampRows(rows: number): number {
  const n = Number.isFinite(rows) ? Math.floor(rows) : 24;
  return Math.max(5, Math.min(150, n));
}

function safeSend(sink: ClientSink, msg: ServerMessage): void {
  try {
    sink(msg);
  } catch {
    // Ignore sink errors; socket close/error cleanup will detach the sink.
  }
}

function trackDecPrivateModes(session: ManagedPtySession, text: string): void {
  const combined = session.escTail + text;
  const resetIdx = combined.lastIndexOf("\x1bc");
  const scan =
    resetIdx !== -1
      ? (session.decPrivateModes.clear(), combined.slice(resetIdx + 2))
      : combined;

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

function appendRawBuffer(session: ManagedPtySession, text: string): void {
  if (text.length === 0) return;
  const chunkBytes = Buffer.byteLength(text, "utf8");
  session.rawChunks.push(text);
  session.rawBytes += chunkBytes;

  while (session.rawBytes > MAX_RAW_BUFFER_BYTES && session.rawChunks.length > 1) {
    const dropped = session.rawChunks.shift()!;
    session.rawBytes -= Buffer.byteLength(dropped, "utf8");
  }
  if (session.rawBytes > MAX_RAW_BUFFER_BYTES && session.rawChunks.length === 1) {
    const buf = Buffer.from(session.rawChunks[0]!, "utf8");
    const sliced = buf.subarray(buf.byteLength - MAX_RAW_BUFFER_BYTES).toString("utf8");
    session.rawChunks[0] = sliced;
    session.rawBytes = Buffer.byteLength(sliced, "utf8");
  }
}

function isExistingDir(dir: string | undefined): dir is string {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export class PtyManager {
  readonly stateDir: string;
  private readonly runtime?: TaskRuntime;
  private readonly idleTimeoutMs: number;
  private readonly shellEnvOverride?: Record<string, string>;
  private readonly sessions = new Map<string, ManagedPtySession>();
  private readonly pendingAttaches = new Map<string, PendingPtyAttach>();
  private readonly subscribers = new Set<ClientSink>();
  private readonly sinkEpochs = new WeakMap<ClientSink, number>();
  private readonly sinkTaskEpochs = new WeakMap<ClientSink, Map<string, number>>();

  private readonly modelLaunch: ResolveRestrictedPtyOptions["modelLaunch"];

  constructor(opts: PtyManagerOptions) {
    this.stateDir = opts.stateDir;
    this.runtime = opts.runtime;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.shellEnvOverride = opts.shellEnv;
    this.modelLaunch = opts.modelLaunch;
  }

  subscribe(sink: ClientSink): () => void {
    this.subscribers.add(sink);
    return () => {
      this.subscribers.delete(sink);
    };
  }

  hasSession(taskId: string): boolean {
    return this.sessions.has(taskId);
  }

  list(): PtySessionInfo[] {
    return Array.from(this.sessions.values(), (s) => this.toInfo(s)).sort((a, b) => {
      const rankDiff = STATE_RANK[a.state] - STATE_RANK[b.state];
      if (rankDiff !== 0) return rankDiff;
      return b.lastActivityAt - a.lastActivityAt;
    });
  }

  async attach(sink: ClientSink, msg: PtyAttachRequest): Promise<void> {
    const { taskId } = msg;
    if (this.isTaskRevoked(taskId)) {
      throw new Error(REVOKED_PAGE_ERROR);
    }
    const cols = clampCols(msg.cols);
    const rows = clampRows(msg.rows);
    const startSinkEpoch = this.getSinkEpoch(sink, taskId);

    for (;;) {
      const existing = this.sessions.get(taskId);
      if (existing && existing.state !== "exited" && !existing.disposed) {
        const startSessionEpoch = existing.epoch;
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

        const currentSinkEpoch = this.getSinkEpoch(sink, taskId);
        if (
          currentSinkEpoch.global !== startSinkEpoch.global ||
          currentSinkEpoch.task !== startSinkEpoch.task
        ) {
          return;
        }
        if (
          existing.epoch !== startSessionEpoch ||
          existing.disposed ||
          this.sessions.get(taskId) !== existing
        ) {
          return;
        }

        if (this.isAlive(existing)) {
          let replay =
            existing.serializeAddon.serialize({ scrollback: 5000 }) +
            buildModeRestoreSequence(existing.decPrivateModes);
          if (replay.length === 0 && existing.rawChunks.length > 0) {
            replay = existing.rawChunks.join("");
          }

          existing.sinks.add(sink);
          for (const chunk of chunkUtf8(replay, MAX_OUT_CHUNK_BYTES)) {
            safeSend(sink, {
              type: "pty_output",
              taskId,
              data: chunk,
              replay: true,
            });
          }
          safeSend(sink, this.toStatusMessage(existing));
          if (msg.prompt?.trim()) {
            try {
              existing.proc.terminal?.write(`${msg.prompt}\r`);
            } catch {
              // PTY may have closed concurrently.
            }
          }
          return;
        }
      }

      const inheritedHarness = msg.harness ?? existing?.harness;
      if (existing) {
        this.disposeSessionResources(existing);
      }

      const pending = this.pendingAttaches.get(taskId);
      if (pending) {
        await pending.done;
        if (pending.cancelled) return;
        if (pending.error !== undefined) throw pending.error;
        if (pending.revoked || this.isTaskRevoked(taskId)) {
          throw new Error(REVOKED_PAGE_ERROR);
        }
        continue;
      }

      const scope = this.resolveAttachScope(msg);
      const deferred = Promise.withResolvers<void>();
      const controller = new AbortController();
      const next: PendingPtyAttach = {
        taskId,
        cols,
        rows,
        ...(scope.url ? { url: scope.url } : {}),
        title: scope.title,
        inputs: [],
        sinks: new Set<ClientSink>([sink]),
        controller,
        done: deferred.promise,
        resolveDone: deferred.resolve,
        cancelled: false,
        revoked: false,
      };
      this.pendingAttaches.set(taskId, next);
      try {
        const needsPrWorktree =
          scope.isGithubPr &&
          Boolean(scope.prRepo) &&
          scope.prNumber !== undefined &&
          Boolean(scope.repoRoot) &&
          Boolean(scope.scopedKey);
        const prepared = needsPrWorktree
          ? await this.preparePrWorktree(scope, controller.signal)
          : {};
        if (controller.signal.aborted || next.cancelled) return;
        if (next.revoked || this.isTaskRevoked(taskId)) {
          throw new Error(REVOKED_PAGE_ERROR);
        }
        await this.spawnSession(
          {
            ...msg,
            ...(inheritedHarness ? { harness: inheritedHarness } : {}),
          },
          scope,
          prepared,
          next,
        );
      } catch (err) {
        if (
          controller.signal.aborted ||
          next.cancelled ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        next.error = err;
        throw err;
      } finally {
        if (this.pendingAttaches.get(taskId) === next) {
          this.pendingAttaches.delete(taskId);
        }
        deferred.resolve();
      }
      return;
    }
  }

  detach(sink: ClientSink, taskId: string): void {
    this.bumpSinkEpoch(sink, taskId);
    const session = this.sessions.get(taskId);
    if (session) {
      session.sinks.delete(sink);
    }
    this.pendingAttaches.get(taskId)?.sinks.delete(sink);
  }

  detachAll(sink: ClientSink): void {
    this.bumpSinkEpoch(sink);
    for (const session of this.sessions.values()) {
      session.sinks.delete(sink);
    }
    for (const pending of this.pendingAttaches.values()) {
      pending.sinks.delete(sink);
    }
  }

  input(
    taskId: string,
    data: string,
    encoding: "utf8" | "base64" = "utf8",
  ): { ok: true } | { ok: false; error: string } {
    const session = this.sessions.get(taskId);
    if (!session || session.state === "exited" || session.disposed) {
      const pending = this.pendingAttaches.get(taskId);
      if (pending && !pending.cancelled) {
        pending.inputs.push({ data, encoding });
        return { ok: true };
      }
      return { ok: false, error: `No active PTY session for task "${taskId}"` };
    }
    return this.writeSessionInput(session, data, encoding);
  }

  private writeSessionInput(
    session: ManagedPtySession,
    data: string,
    encoding: "utf8" | "base64",
  ): { ok: true } | { ok: false; error: string } {
    try {
      if (encoding === "base64") {
        const bytes = Buffer.from(data, "base64");
        session.proc.terminal?.write(bytes);
      } else {
        session.proc.terminal?.write(data);
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  resize(taskId: string, cols: number, rows: number): void {
    const nextCols = clampCols(cols);
    const nextRows = clampRows(rows);
    const session = this.sessions.get(taskId);
    if (session && session.state !== "exited" && !session.disposed) {
      if (session.cols === nextCols && session.rows === nextRows) return;
      session.cols = nextCols;
      session.rows = nextRows;
      try {
        session.proc.terminal?.resize(nextCols, nextRows);
      } catch {
        // Ignore resize errors if PTY is closing.
      }
      session.headless.resize(nextCols, nextRows);
      return;
    }
    const pending = this.pendingAttaches.get(taskId);
    if (pending && !pending.cancelled) {
      pending.cols = nextCols;
      pending.rows = nextRows;
    }
  }

  private cancelPendingAttach(taskId: string): boolean {
    const pending = this.pendingAttaches.get(taskId);
    if (!pending) return false;
    pending.cancelled = true;
    this.pendingAttaches.delete(taskId);
    pending.controller.abort();
    pending.resolveDone();
    return true;
  }

  kill(taskId: string): void {
    this.cancelPendingAttach(taskId);
    const session = this.sessions.get(taskId);
    if (!session) return;
    session.epoch += 1;
    this.clearIdleTimer(session);
    const wasAlive = session.state !== "exited";
    session.state = "exited";
    if (session.exitCode === null) session.exitCode = -1;
    session.lastActivityAt = Date.now();

    if (wasAlive) {
      try {
        session.proc.kill();
      } catch {
        // Already exited.
      }
      try {
        session.proc.terminal?.close();
      } catch {
        // Already closed.
      }
    }

    this.broadcastStatus(session);
    this.broadcastSessions();
  }

  /**
   * Apply one lifecycle event reported by a harness plugin. Stale nonces, exited sessions,
   * and child-session completions are dropped. Waiting stays active until every pending
   * request id is resolved.
   */
  reportEvent(
    taskId: string,
    nonce: string,
    event: PtyEventName,
    requestId?: string,
    sessionId?: string,
    parentId?: string,
  ): boolean {
    const session = this.sessions.get(taskId);
    if (!session || session.disposed || session.state === "exited") return false;
    if (session.nonce !== nonce) return false;

    if (event === "session_created") {
      if (typeof sessionId === "string" && sessionId.length > 0) {
        if (typeof parentId === "string" && parentId.length > 0) {
          session.childSessions.add(sessionId);
        } else {
          session.childSessions.delete(sessionId);
        }
      }
      return true;
    }

    if (
      typeof sessionId === "string" &&
      session.childSessions.has(sessionId) &&
      (event === "working" ||
        event === "finished" ||
        event === "failed" ||
        event === "interrupted")
    ) {
      return false;
    }

    if (event === "permission" || event === "question") {
      if (!requestId) return false;
      this.markLifecycle(session);
      // Remember the settled activity on the first pending prompt so the last resolve restores
      // it; a further prompt must not clear an activity deferred while a prompt was open.
      if (session.pending.size === 0) {
        session.deferredActivity = session.activity ?? null;
      }
      session.pending.set(requestId, event);
      this.applyActivity(session, this.waitingActivity(session));
      return true;
    }

    if (event === "resolved") {
      if (!requestId || !session.pending.has(requestId)) return false;
      this.markLifecycle(session);
      session.pending.delete(requestId);
      if (session.pending.size > 0) {
        this.applyActivity(session, this.waitingActivity(session));
      } else if (session.deferredActivity) {
        const deferred = session.deferredActivity;
        session.deferredActivity = null;
        this.applyActivity(session, deferred);
      } else {
        this.applyActivity(session, "working");
      }
      return true;
    }

    this.markLifecycle(session);
    // A root interrupt or failure abandons open prompts even when no resolved event arrives.
    if (event === "interrupted" || event === "failed") {
      session.pending.clear();
      session.deferredActivity = null;
      this.applyActivity(session, event);
      return true;
    }
    if (session.pending.size > 0) {
      session.deferredActivity = event === "working" ? null : event;
      session.lastActivityAt = Date.now();
      return true;
    }
    this.applyActivity(session, event);
    return true;
  }

  private markLifecycle(session: ManagedPtySession): void {
    if (session.lifecycle) return;
    session.lifecycle = true;
    this.clearIdleTimer(session);
  }

  private waitingActivity(session: ManagedPtySession): "permission" | "question" {
    for (const kind of session.pending.values()) {
      if (kind === "permission") return "permission";
    }
    return "question";
  }

  private applyActivity(session: ManagedPtySession, activity: PtyActivity): void {
    const nextState: PtySessionState = activity === "working" ? "running" : "idle";
    const changed = session.state !== nextState || session.activity !== activity;
    session.state = nextState;
    session.activity = activity;
    session.lastActivityAt = Date.now();
    if (changed) this.broadcastStatus(session);
  }

  closeRevoked(sourceKey?: string): void {
    const revoked = this.runtime?.store.revocations();
    const normalizedTarget = sourceKey ? withoutProfile(sourceKey) : undefined;
    const bareTarget = sourceKey ? bareKey(sourceKey) : undefined;
    const isRevokedFor = (taskId: string, url: string | undefined, title: string): boolean => {
      const keys = new Set<string>();
      if (url) {
        keys.add(linkedKey(url));
        keys.add(parseArtifact(url, title).key);
      }

      const taskInfo = this.runtime?.getTaskSnapshot(taskId);
      const task = taskInfo?.task;
      if (task) {
        keys.add(task.scopedKey);
        if (task.artifactKey) keys.add(task.artifactKey);
        if (task.returnUrl) keys.add(linkedKey(task.returnUrl));
        for (const key of this.runtime!.store.knowledgeOf(task)) {
          keys.add(key);
        }
      }

      let isRevoked = revoked ? revoked(keys) : false;
      if (!isRevoked && sourceKey) {
        if (url === sourceKey) {
          isRevoked = true;
        } else {
          for (const candidate of keys) {
            if (
              candidate === sourceKey ||
              withoutProfile(candidate) === normalizedTarget ||
              bareKey(candidate) === bareTarget
            ) {
              isRevoked = true;
              break;
            }
          }
        }
      }
      return isRevoked;
    };

    for (const session of Array.from(this.sessions.values())) {
      if (!isRevokedFor(session.taskId, session.url, session.title)) continue;

      this.kill(session.taskId);
      const safeId = keyToSessionId(session.taskId);
      fs.rmSync(path.join(workspaceDir(safeId, this.stateDir), "context.md"), { force: true });
      fs.rmSync(contextMarkdownPath(safeId, this.stateDir), { force: true });
    }

    for (const pending of Array.from(this.pendingAttaches.values())) {
      if (!isRevokedFor(pending.taskId, pending.url, pending.title)) continue;

      pending.revoked = true;
      this.cancelPendingAttach(pending.taskId);
      const safeId = keyToSessionId(pending.taskId);
      fs.rmSync(path.join(workspaceDir(safeId, this.stateDir), "context.md"), { force: true });
      fs.rmSync(contextMarkdownPath(safeId, this.stateDir), { force: true });
    }
  }

  private isTaskRevoked(taskId: string): boolean {
    const task = this.runtime?.store.getTask(taskId);
    return Boolean(task && this.runtime!.store.revocations()([task.scopedKey]));
  }

  closeAll(): void {
    for (const pending of Array.from(this.pendingAttaches.values())) {
      this.cancelPendingAttach(pending.taskId);
    }
    for (const session of this.sessions.values()) {
      session.epoch += 1;
      this.clearIdleTimer(session);
      session.disposed = true;
      if (session.state !== "exited") {
        try {
          session.proc.kill();
        } catch {
          // Ignore kill errors.
        }
        try {
          session.proc.terminal?.close();
        } catch {
          // Ignore close errors.
        }
      }
      try {
        session.headless.dispose();
      } catch {
        // Ignore dispose errors.
      }
    }
    this.sessions.clear();
    this.subscribers.clear();
  }

  private resolveAttachScope(msg: PtyAttachRequest): PtyAttachScope {
    const { taskId } = msg;
    const safeId = keyToSessionId(taskId);
    const taskInfo = this.runtime?.getTaskSnapshot(taskId);
    const task = taskInfo?.task;
    const snapshot = taskInfo?.snapshot;
    const binding = this.runtime?.ptyBinding(taskId);

    const url = msg.url ?? snapshot?.url ?? task?.returnUrl;
    const title = msg.title ?? snapshot?.title ?? task?.label ?? taskId;
    const parsedArtifact = url ? parseArtifact(url, title) : undefined;
    const artifact = parsedArtifact ?? snapshot?.artifact;
    const scopedKey =
      task?.scopedKey ?? parsedArtifact?.key ?? artifact?.scopedKey ?? artifact?.key;
    const isGithubPr = artifact?.kind === "github-pr";
    const prRepo = isGithubPr ? artifact?.repo : undefined;
    const prNumber = isGithubPr ? artifact?.number : undefined;

    const matchedRepo = artifact?.repo
      ? matchLocalRepo(artifact.repo, this.stateDir)
      : undefined;
    const pinnedRepo =
      isGithubPr && scopedKey ? getPinnedRepo(this.stateDir, scopedKey) : undefined;
    const repoRoot =
      pinnedRepo ?? matchedRepo ?? (isExistingDir(task?.repoRoot) ? task.repoRoot : undefined);
    const shellEnv = this.shellEnvOverride ?? resolveShellEnv();

    return {
      taskId,
      safeId,
      snapshot,
      binding,
      taskHarnessId: task?.harnessId,
      url,
      title,
      artifact,
      scopedKey,
      isGithubPr,
      prRepo,
      prNumber,
      repoRoot,
      shellEnv,
    };
  }

  private async preparePrWorktree(
    scope: PtyAttachScope,
    signal: AbortSignal,
  ): Promise<WorktreePreparation> {
    if (
      !scope.isGithubPr ||
      !scope.prRepo ||
      scope.prNumber === undefined ||
      !scope.repoRoot ||
      !scope.scopedKey
    ) {
      return {};
    }
    const baseWorktreeId = terminalId(this.stateDir, artifactDirId(scope.scopedKey));
    const worktreeId = await resolveWorktreeSessionId({
      stateDir: this.stateDir,
      sessionId: baseWorktreeId,
      repoRoot: scope.repoRoot,
      hashedId: privateDirId(scope.scopedKey),
      env: scope.shellEnv,
      signal,
    });
    const worktree = await ensurePrWorktree({
      stateDir: this.stateDir,
      sessionId: worktreeId,
      repoRoot: scope.repoRoot,
      prNumber: scope.prNumber,
      repo: scope.prRepo,
      env: scope.shellEnv,
      signal,
    });
    return { worktree, worktreeId };
  }

  private async spawnSession(
    msg: PtyAttachRequest,
    scope: PtyAttachScope,
    prepared: WorktreePreparation,
    pending: PendingPtyAttach,
  ): Promise<void> {
    const { taskId } = msg;
    const {
      safeId,
      snapshot,
      binding,
      taskHarnessId,
      url,
      title,
      artifact,
      scopedKey,
      isGithubPr,
      prRepo,
      prNumber,
      repoRoot,
      shellEnv,
    } = scope;
    const { worktree, worktreeId } = prepared;
    const worktreePath = worktree && !worktree.fallback ? worktree.path : undefined;

    const isWorkspaceBacked = !msg.cwd && !repoRoot;
    const cwd = worktree
      ? worktree.path
      : msg.cwd
        ? path.resolve(msg.cwd)
        : repoRoot ?? workspaceDir(safeId, this.stateDir);
    ensureDir(cwd);

    const { contextFile, promptFile } = this.writeBindingFiles({
      safeId,
      cwd,
      isWorkspaceBacked,
      url,
      title,
      repoRoot,
      worktreePath,
      worktreeNote: worktree?.note,
      artifactKind: artifact?.kind,
      prNumber: artifact?.number,
      repoLabel: artifact?.repo ? `${artifact.repo.owner}/${artifact.repo.repo}` : undefined,
      pageText: snapshot?.text,
      selection: snapshot?.selection,
      clipboardText: msg.clipboardText,
      brief: binding?.brief,
      memoryFile: binding?.memoryFile,
    });
    const eventNonce = crypto.randomUUID();
    const existingHarness = msg.harness ?? taskHarnessId;
    const resolved = await resolveRestrictedPtyHarnessCommand({
      harnessId: msg.harness,
      existingHarness,
      stateDir: this.stateDir,
      shellEnv,
      taskId,
      sessionKey: binding?.sessionKey,
      cwd,
      promptFile,
      contextFile,
      initialPrompt: msg.prompt,
      eventNonce,
      ...(this.modelLaunch ? { modelLaunch: this.modelLaunch } : {}),
    });

    if (pending.controller.signal.aborted || pending.cancelled) return;
    if (pending.revoked || this.isTaskRevoked(taskId)) throw new Error(REVOKED_PAGE_ERROR);
    const { cols, rows } = pending;

    if (binding) Object.assign(resolved.env, binding.env);
    if (url) resolved.env.CLIP_PAGE_URL = url;
    if (title) resolved.env.CLIP_PAGE_TITLE = title;
    if (repoRoot) resolved.env.CLIP_REPO_ROOT = repoRoot;
    if (isGithubPr && prRepo && prNumber !== undefined && scopedKey) {
      resolved.env.CLIP_ARTIFACT_KEY = scopedKey;
      resolved.env.CLIP_ARTIFACT_KIND = "github-pr";
      resolved.env.CLIP_PR_HOST = prRepo.host;
      resolved.env.CLIP_PR_OWNER = prRepo.owner;
      resolved.env.CLIP_PR_REPO = prRepo.repo;
      resolved.env.CLIP_PR_NUMBER = String(prNumber);
      if (worktree && !worktree.fallback) {
        if (worktreeId) resolved.env.CLIP_WORKTREE_ID = worktreeId;
        resolved.env.CLIP_WORKTREE_PATH = worktree.path;
        if (worktree.headRef) resolved.env.CLIP_PR_BRANCH = worktree.headRef;
        else delete resolved.env.CLIP_PR_BRANCH;
      }
    }

    this.runtime?.markPtySession(taskId, {
      harnessId: resolved.harnessId,
      cwd,
      repoRoot,
    });

    const headless = new Terminal({
      cols,
      rows,
      scrollback: 5000,
      allowProposedApi: true,
    });
    const serializeAddon = new SerializeAddon();
    headless.loadAddon(serializeAddon as unknown as ITerminalAddon);

    let session!: ManagedPtySession;
    const earlyChunks: string[] = [];

    const proc = Bun.spawn(resolved.command, {
      cwd,
      env: resolved.env,
      terminal: {
        cols,
        rows,
        data: (_terminal, chunk) => {
          if (!session) {
            const early = new TextDecoder("utf-8").decode(chunk);
            if (early.length > 0) earlyChunks.push(early);
            return;
          }
          if (session.disposed) return;
          const text = session.decoder.decode(chunk, { stream: true });
          if (text.length === 0) return;
          this.handleOutput(session, text);
        },
      },
    });

    const now = Date.now();
    session = {
      taskId,
      title,
      url,
      harness: resolved.harnessId,
      provider: resolved.provider,
      model: resolved.model,
      modelSelector: resolved.modelSelector,
      cwd,
      repoRoot,
      state: "running",
      exitCode: null,
      createdAt: now,
      lastActivityAt: now,
      cols,
      rows,
      proc,
      headless,
      serializeAddon,
      decoder: new TextDecoder("utf-8"),
      decPrivateModes: new Set<number>(),
      escTail: "",
      rawChunks: [],
      rawBytes: 0,
      sinks: new Set<ClientSink>(pending.sinks),
      idleTimer: null,
      epoch: 0,
      disposed: false,
      nonce: eventNonce,
      lifecycle: false,
      pending: new Map<string, "permission" | "question">(),
      deferredActivity: null,
      childSessions: new Set<string>(),
    };

    this.sessions.set(taskId, session);
    this.armIdleTimer(session);
    this.broadcastStatus(session);

    for (const early of earlyChunks) {
      this.handleOutput(session, early);
    }
    for (const pendingInput of pending.inputs) {
      this.writeSessionInput(session, pendingInput.data, pendingInput.encoding);
    }

    proc.exited
      .then((code) => {
        this.clearIdleTimer(session);
        if (!session.disposed) {
          const tail = session.decoder.decode();
          if (tail.length > 0) {
            this.handleOutput(session, tail, false);
          }
        }
        const alreadyExited = session.state === "exited";
        session.state = "exited";
        session.exitCode = code;
        session.lastActivityAt = Date.now();
        try {
          proc.terminal?.close();
        } catch {
          // Ignore close errors.
        }
        if (!session.disposed && !alreadyExited) {
          this.broadcastStatus(session);
        }
      })
      .catch(() => {
        this.clearIdleTimer(session);
        const alreadyExited = session.state === "exited";
        session.state = "exited";
        if (session.exitCode === null) session.exitCode = -1;
        session.lastActivityAt = Date.now();
        if (!session.disposed && !alreadyExited) {
          this.broadcastStatus(session);
        }
      });
  }

  private writeBindingFiles(info: {
    safeId: string;
    cwd: string;
    isWorkspaceBacked: boolean;
    url?: string;
    title: string;
    repoRoot?: string;
    worktreePath?: string;
    worktreeNote?: string;
    artifactKind?: string;
    prNumber?: number;
    repoLabel?: string;
    pageText?: string;
    selection?: string;
    clipboardText?: string;
    brief?: string;
    memoryFile?: string;
  }): { contextFile?: string; promptFile?: string } {
    const hasContext = Boolean(
      info.url ||
        info.pageText ||
        info.selection ||
        info.clipboardText ||
        info.repoRoot ||
        info.brief ||
        info.memoryFile,
    );
    if (!hasContext) return {};

    const lines: string[] = [`# ${info.title}`];
    if (info.url) lines.push("", `URL: ${info.url}`);
    if (info.repoLabel) lines.push(`Repository: ${info.repoLabel}`);
    if (info.prNumber) lines.push(`Number: #${info.prNumber}`);
    if (info.repoRoot) lines.push(`Local repo: ${info.repoRoot}`);
    if (info.worktreePath) lines.push(`Worktree: ${info.worktreePath}`);
    if (info.worktreeNote) lines.push("", info.worktreeNote);
    if (info.selection?.trim()) {
      lines.push("", "## Selection", "", info.selection.trim());
    }
    if (info.pageText?.trim()) {
      lines.push("", "## Page Content", "", info.pageText.trim().slice(0, MAX_PAGE_TEXT_CHARS));
    }
    if (info.clipboardText?.trim()) {
      lines.push("", "## Clipboard", "", info.clipboardText.trim());
    }
    if (info.brief?.trim()) {
      lines.push("", "## Saved context", "", info.brief.trim());
    }

    const artDir = artifactDir(info.safeId, this.stateDir);
    ensureDir(artDir);

    const contextFile = info.isWorkspaceBacked
      ? path.join(info.cwd, "context.md")
      : contextMarkdownPath(info.safeId, this.stateDir);
    fs.writeFileSync(contextFile, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });

    const promptLines = [
      `Active page context for "${info.title}" is available in ${contextFile}.`,
    ];
    if (info.url) promptLines.push(`Page URL: ${info.url}`);
    if (info.worktreePath) {
      promptLines.push(`Working directory is PR worktree: ${info.worktreePath}`);
      if (info.repoRoot) promptLines.push(`Primary checkout: ${info.repoRoot}`);
    } else if (info.repoRoot) {
      promptLines.push(`Working directory is local git repo: ${info.repoRoot}`);
    }
    if (info.memoryFile) {
      promptLines.push(
        `Persistent artifact memory ($CLIP_MEMORY_FILE): ${info.memoryFile}`,
        "Read $CLIP_MEMORY_FILE to recall prior decisions and dismissed findings. Do not repeat dismissed findings.",
        "After the user confirms a durable decision, save it with `clip memory add decisions <text>`.",
      );
    }
    const promptFile = promptFilePath(info.safeId, this.stateDir);
    fs.writeFileSync(promptFile, `${promptLines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });

    return { contextFile, promptFile };
  }

  private handleOutput(session: ManagedPtySession, text: string, updateActivity = true): void {
    trackDecPrivateModes(session, text);
    appendRawBuffer(session, text);
    session.headless.write(text);

    for (const piece of chunkUtf8(text, MAX_OUT_CHUNK_BYTES)) {
      const msg: ServerMessage = {
        type: "pty_output",
        taskId: session.taskId,
        data: piece,
      };
      for (const sink of session.sinks) {
        safeSend(sink, msg);
      }
    }

    if (updateActivity && session.state !== "exited") {
      session.lastActivityAt = Date.now();
      if (!session.lifecycle) {
        if (session.state === "idle") {
          session.state = "running";
          this.broadcastStatus(session);
        }
        this.armIdleTimer(session);
      }
    }
  }

  private armIdleTimer(session: ManagedPtySession): void {
    this.clearIdleTimer(session);
    if (session.state === "exited" || session.disposed || session.lifecycle) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (session.disposed || session.lifecycle || session.state !== "running") return;
      session.state = "idle";
      this.broadcastStatus(session);
    }, this.idleTimeoutMs);
    session.idleTimer.unref();
  }

  private clearIdleTimer(session: ManagedPtySession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  private getSinkEpoch(sink: ClientSink, taskId: string): { global: number; task: number } {
    return {
      global: this.sinkEpochs.get(sink) ?? 0,
      task: this.sinkTaskEpochs.get(sink)?.get(taskId) ?? 0,
    };
  }

  private bumpSinkEpoch(sink: ClientSink, taskId?: string): void {
    if (taskId === undefined) {
      this.sinkEpochs.set(sink, (this.sinkEpochs.get(sink) ?? 0) + 1);
      this.sinkTaskEpochs.delete(sink);
      return;
    }
    let map = this.sinkTaskEpochs.get(sink);
    if (!map) {
      map = new Map<string, number>();
      this.sinkTaskEpochs.set(sink, map);
    }
    map.set(taskId, (map.get(taskId) ?? 0) + 1);
  }

  private isAlive(session: ManagedPtySession): boolean {
    return !session.disposed && session.state !== "exited";
  }

  private disposeSessionResources(session: ManagedPtySession): void {
    this.clearIdleTimer(session);
    session.disposed = true;
    try {
      session.headless.dispose();
    } catch {
      // Ignore dispose errors.
    }
  }

  private toInfo(session: ManagedPtySession): PtySessionInfo {
    return {
      taskId: session.taskId,
      title: session.title,
      ...(session.url ? { url: session.url } : {}),
      harness: session.harness,
      ...(session.provider ? { provider: session.provider } : {}),
      ...(session.model ? { model: session.model } : {}),
      ...(session.modelSelector ? { modelSelector: session.modelSelector } : {}),
      cwd: session.cwd,
      ...(session.repoRoot ? { repoRoot: session.repoRoot } : {}),
      state: session.state,
      ...(session.activity ? { activity: session.activity } : {}),
      exitCode: session.exitCode,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
    };
  }

  private toStatusMessage(session: ManagedPtySession): ServerMessage {
    return {
      type: "pty_status",
      taskId: session.taskId,
      state: session.state,
      ...(session.activity ? { activity: session.activity } : {}),
      exitCode: session.exitCode,
      harness: session.harness,
      ...(session.provider ? { provider: session.provider } : {}),
      ...(session.model ? { model: session.model } : {}),
      ...(session.modelSelector ? { modelSelector: session.modelSelector } : {}),
      cwd: session.cwd,
      ...(session.repoRoot ? { repoRoot: session.repoRoot } : {}),
      title: session.title,
      ...(session.url ? { url: session.url } : {}),
      lastActivityAt: session.lastActivityAt,
    };
  }

  private broadcastStatus(session: ManagedPtySession): void {
    const msg = this.toStatusMessage(session);
    const targets = new Set<ClientSink>(this.subscribers);
    for (const sink of session.sinks) targets.add(sink);
    for (const sink of targets) {
      safeSend(sink, msg);
    }
  }

  private broadcastSessions(): void {
    const msg: ServerMessage = { type: "pty_sessions", sessions: this.list() };
    for (const sink of this.subscribers) {
      safeSend(sink, msg);
    }
  }
}
