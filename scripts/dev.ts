#!/usr/bin/env bun
/**
 * Runs a single development Clip app from this checkout: builds the dev bundle, owns a dev daemon
 * whose state lives in ~/.clip-dev, launches the app through LaunchServices, and watches the
 * checkout for rebuilds/restarts.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { Dirent } from "node:fs";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { DaemonLock } from "../packages/daemon/src/lock.ts";

const root = path.resolve(import.meta.dir, "..");
const devStateDir = path.join(os.homedir(), ".clip-dev");
const devApp = path.join(root, "packages/macos/.build/dev/Clip.app");
const devExecutable = path.join(devApp, "Contents/MacOS/Clip");
const releaseApp = "/Applications/Clip.app";
const releaseExecutable = "/Applications/Clip.app/Contents/MacOS/Clip";
const buildScript = path.join(root, "packages/macos/build.sh");
const daemonScript = path.join(root, "packages/daemon/src/daemon.ts");
const socketPath = path.join(devStateDir, "daemon.sock");
const pidPath = path.join(devStateDir, "daemon.pid");

type WatchCategory = "macos" | "xterm" | "daemon";

interface WatchedEntry {
  category: WatchCategory;
  signature: string;
}

type WatchSnapshot = Map<string, WatchedEntry>;

interface RunningChild {
  pid: number;
  exited: Promise<number>;
}

interface DaemonHandle extends RunningChild {
  exitCode: number | null;
  stopping: boolean;
  ready: boolean;
}

let daemon: DaemonHandle | null = null;
let devLock: DaemonLock | undefined;
let releaseWasRunning = false;
let releaseQuitByUs = false;
let shuttingDown = false;
let cleaningUp = false;
let rawModeEnabled = false;
let currentAction: Promise<unknown> | null = null;

const pending = new Set<WatchCategory>();
let forceDaemonRestart = false;
let lastChangeAt = 0;
let wakeResolve: (() => void) | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function signalPid(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone or not ours.
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

function listProcesses(): Array<{ pid: number; command: string }> {
  let output: string;
  try {
    output = execFileSync("ps", ["-axww", "-o", "pid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return [];
  }
  const result: Array<{ pid: number; command: string }> = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (!match) continue;
    result.push({ pid: Number.parseInt(match[1]!, 10), command: match[2]! });
  }
  return result;
}

function processCommand(pid: number): string | null {
  try {
    const output = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output.length > 0 ? output : null;
  } catch {
    return null;
  }
}

/** Matches the executable itself by full path, never its helpers or a directory substring. */
function findProcessPids(executable: string): number[] {
  return listProcesses()
    .filter(({ command }) => command === executable || command.startsWith(`${executable} `))
    .map(({ pid }) => pid);
}

async function waitForPidsExit(pids: number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (pids.every((pid) => !isPidAlive(pid))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
}

/** Quits only instances of `executable`, waiting for them to release the hotkey. */
async function quitExecutable(executable: string): Promise<void> {
  const initial = findProcessPids(executable);
  if (initial.length === 0) return;
  for (const pid of initial) signalPid(pid, "SIGTERM");
  if (await waitForPidsExit(initial, 10_000)) return;
  const remaining = findProcessPids(executable);
  for (const pid of remaining) signalPid(pid, "SIGKILL");
  await waitForPidsExit([...new Set([...initial, ...remaining])], 2_000);
  if (findProcessPids(executable).length > 0) {
    throw new Error(`could not quit ${executable}`);
  }
}

function isBunCommand(command: string): boolean {
  const tokens = command.trim().split(/\s+/);
  const runner = path.basename(tokens[0] ?? "");
  return runner.startsWith("bun");
}

function isDevDaemonCommand(command: string): boolean {
  if (!isBunCommand(command)) return false;
  return command
    .trim()
    .split(/\s+/)
    .some(
      (token) =>
        token === daemonScript ||
        token === "packages/daemon/src/daemon.ts" ||
        token.endsWith("/packages/daemon/src/daemon.ts"),
    );
}

async function stopExternalDaemon(pid: number): Promise<void> {
  console.log(`[dev] Stopping stale dev daemon (pid ${pid})...`);
  signalPid(pid, "SIGTERM");
  if (!(await waitForPidsExit([pid], 15_000))) {
    const still = processCommand(pid);
    if (isPidAlive(pid) && still && isDevDaemonCommand(still)) {
      signalPid(pid, "SIGKILL");
      await waitForPidsExit([pid], 2_000);
    }
  }
}

/**
 * Stops a dev daemon left behind by an earlier run. Its pid file is trusted only while a daemon
 * still holds the dev lock; otherwise the pid may have been reused.
 */
async function stopStaleDevDaemon(): Promise<void> {
  if (!fs.existsSync(devStateDir)) return;
  const lock = DaemonLock.tryAcquire(devStateDir);
  if (lock) {
    lock.release();
    return;
  }
  let pid: number;
  try {
    pid = Number.parseInt(fs.readFileSync(pidPath, "utf8").trim(), 10);
  } catch {
    return;
  }
  if (!Number.isFinite(pid) || pid <= 0) return;
  const command = processCommand(pid);
  if (!command || !isDevDaemonCommand(command)) return;
  await stopExternalDaemon(pid);
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("CLIP_")) continue;
    environment[key] = value;
  }
  return { ...environment, ...extra };
}

function canConnectSocket(timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function waitForDaemonExit(handle: DaemonHandle, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    void (async () => {
      const deadline = Date.now() + timeoutMs;
      while (handle.exitCode === null && Date.now() < deadline) {
        await sleep(50);
      }
      resolve(handle.exitCode !== null);
    })();
  });
}

async function waitForDaemonReady(handle: DaemonHandle, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error("shutting down");
    if (handle.exitCode !== null) throw new Error(`dev daemon exited with code ${handle.exitCode}`);
    if (await canConnectSocket(300)) {
      if (handle.exitCode !== null) throw new Error(`dev daemon exited with code ${handle.exitCode}`);
      handle.ready = true;
      return;
    }
    await sleep(100);
  }
  throw new Error("timed out waiting for the dev daemon socket");
}

async function startDevDaemon(): Promise<void> {
  await stopStaleDevDaemon();
  fs.mkdirSync(devStateDir, { recursive: true, mode: 0o700 });
  const bun = Bun.which("bun") ?? "bun";
  console.log("[dev] Starting dev daemon...");
  const proc = Bun.spawn([bun, daemonScript], {
    cwd: root,
    env: cleanEnv({ CLIP_STATE_DIR: devStateDir }),
    // Keep the daemon and its `zsh -ilc env` probe away from our controlling tty/progress group.
    detached: true,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const handle: DaemonHandle = {
    pid: proc.pid,
    exited: proc.exited,
    exitCode: null,
    stopping: false,
    ready: false,
  };
  daemon = handle;
  void proc.exited.then((code) => {
    handle.exitCode = code;
    if (daemon === handle) daemon = null;
    if (handle.ready && !handle.stopping && !shuttingDown) {
      console.error(
        `[dev] Dev daemon exited (code ${code}). Edit daemon sources or press r to restart it.`,
      );
    }
  });
  try {
    await waitForDaemonReady(handle, 15_000);
  } catch (error) {
    handle.stopping = true;
    if (daemon === handle) daemon = null;
    if (handle.exitCode === null) {
      signalPid(handle.pid, "SIGTERM");
      await waitForDaemonExit(handle, 2_000);
      if (handle.exitCode === null) signalPid(handle.pid, "SIGKILL");
    }
    throw error;
  }
}

async function stopOwnedDaemon(handle: DaemonHandle | null): Promise<void> {
  if (!handle) return;
  if (daemon === handle) daemon = null;
  if (handle.exitCode !== null) return;
  handle.stopping = true;
  console.log(`[dev] Stopping dev daemon (pid ${handle.pid})...`);
  signalPid(handle.pid, "SIGTERM");
  if (!(await waitForDaemonExit(handle, 15_000))) {
    signalPid(handle.pid, "SIGKILL");
    await waitForDaemonExit(handle, 2_000);
  }
}

interface DaemonReply {
  ptySessions?: Array<{ state?: unknown }>;
  menuStatus?: { running: number; needsInput: number };
  conversations?: Array<{ status?: unknown }>;
}

/**
 * Asks the daemon for its PTY sessions (`pty_list` -> `pty_sessions`), open task runs
 * (`menu_status` -> running/needsInput) and conversations (`conversation_list`). Rejects if the
 * query does not complete.
 */
function queryDevDaemon(timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    const reply: DaemonReply = {};
    let buffer = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, live = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(live);
    };
    timer = setTimeout(() => finish(new Error("timed out")), timeoutMs);
    socket.once("error", (error) => finish(error));
    socket.once("close", () => finish(new Error("connection closed")));
    socket.on("connect", () => {
      socket.write(
        ["pty_list", "menu_status", "conversation_list"].map((type) => `${JSON.stringify({ type })}\n`).join(""),
      );
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message !== "object" || message === null) continue;
        if (!("type" in message) || typeof message.type !== "string") continue;
        if (message.type === "error") {
          const detail =
            "message" in message && typeof message.message === "string"
              ? message.message
              : "daemon error";
          finish(new Error(detail));
          return;
        }
        if (
          message.type === "pty_sessions" &&
          "sessions" in message &&
          Array.isArray(message.sessions)
        ) {
          const sessions: Array<{ state?: unknown }> = [];
          for (const session of message.sessions) {
            if (typeof session === "object" && session !== null && "state" in session) {
              sessions.push({ state: session.state });
            }
          }
          reply.ptySessions = sessions;
        }
        if (
          message.type === "menu_status" &&
          "status" in message &&
          typeof message.status === "object" &&
          message.status !== null
        ) {
          const status = message.status;
          const running =
            "running" in status && Array.isArray(status.running) ? status.running.length : 0;
          const needsInput =
            "needsInput" in status && Array.isArray(status.needsInput)
              ? status.needsInput.length
              : 0;
          reply.menuStatus = { running, needsInput };
        }
        if (message.type === "conversation_list" && "elsewhere" in message && Array.isArray(message.elsewhere)) {
          reply.conversations = message.elsewhere;
        }
        if (reply.ptySessions && reply.menuStatus && reply.conversations) {
          const live =
            reply.ptySessions.some((session) => session.state !== "exited") ||
            reply.conversations.some(({ status }) =>
              ["starting", "working", "waiting"].includes(String(status)),
            );
          finish(null, live || reply.menuStatus.running > 0 || reply.menuStatus.needsInput > 0);
          return;
        }
      }
    });
  });
}

async function devDaemonHasLiveWork(): Promise<boolean> {
  try {
    return await queryDevDaemon();
  } catch (error) {
    console.warn(`[dev] Could not query the dev daemon (${formatError(error)}); treating it as live.`);
    return true;
  }
}

async function handleDaemonChange(force: boolean): Promise<void> {
  const current = daemon;
  if (current && current.exitCode === null && !force) {
    const live = await devDaemonHasLiveWork();
    if (shuttingDown) return;
    if (live) {
      console.log(
        "[dev] Dev daemon has a live terminal session or running task. Restart pending — press r to restart.",
      );
      return;
    }
  }
  if (current && current.exitCode === null) {
    await stopOwnedDaemon(current);
  }
  if (shuttingDown) return;
  await startDevDaemon();
}

async function ensureDaemonRunning(): Promise<void> {
  if (daemon && daemon.exitCode === null) return;
  try {
    await startDevDaemon();
  } catch (error) {
    console.error(`[dev] Could not start the dev daemon: ${formatError(error)}`);
  }
}

async function buildDev(): Promise<boolean> {
  console.log("[dev] Building dev app...");
  const proc = Bun.spawn(["bash", buildScript, "--dev"], {
    cwd: root,
    env: cleanEnv(),
    detached: true,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    console.error(`[dev] Build failed (exit code ${code}); keeping the current dev app.`);
    return false;
  }
  return true;
}

async function launchDevApp(): Promise<void> {
  const proc = Bun.spawn(
    ["open", "-n", "--env", "CLIP_DAEMON_PATH=/usr/bin/true", devApp],
    {
      cwd: root,
      env: cleanEnv(),
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const code = await proc.exited;
  if (code !== 0) throw new Error(`open failed with exit code ${code}`);
}

async function relaunchDevApp(): Promise<void> {
  await quitExecutable(devExecutable);
  if (shuttingDown) return;
  await launchDevApp();
  console.log("[dev] Launched dev Clip.");
}

async function addWatchedFile(
  snapshot: WatchSnapshot,
  file: string,
  category: WatchCategory,
): Promise<void> {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return;
    snapshot.set(file, { category, signature: `${stat.mtimeMs}:${stat.size}` });
  } catch {
    // File is absent or being replaced.
  }
}

async function addWatchedDirectory(
  snapshot: WatchSnapshot,
  directory: string,
  category: WatchCategory,
  accept: (name: string) => boolean = () => true,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await addWatchedDirectory(snapshot, full, category, accept);
    } else if (entry.isFile() && accept(entry.name)) {
      await addWatchedFile(snapshot, full, category);
    }
  }
}

async function scanWatched(): Promise<WatchSnapshot> {
  const snapshot: WatchSnapshot = new Map();
  await addWatchedDirectory(
    snapshot,
    path.join(root, "packages/macos/Sources"),
    "macos",
    (name) => name.endsWith(".swift"),
  );
  await addWatchedDirectory(snapshot, path.join(root, "packages/macos/Resources/xterm"), "xterm");
  await addWatchedFile(snapshot, path.join(root, "packages/macos/Resources/Info.plist"), "macos");
  await addWatchedFile(snapshot, buildScript, "macos");
  await addWatchedDirectory(snapshot, path.join(root, "packages/daemon/src"), "daemon");
  await addWatchedDirectory(snapshot, path.join(root, "packages/shared/src"), "daemon");
  return snapshot;
}

function diffWatched(previous: WatchSnapshot, next: WatchSnapshot): Set<WatchCategory> {
  const changed = new Set<WatchCategory>();
  for (const [file, entry] of next) {
    const previousEntry = previous.get(file);
    if (!previousEntry || previousEntry.signature !== entry.signature) changed.add(entry.category);
  }
  for (const [file, entry] of previous) {
    if (!next.has(file)) changed.add(entry.category);
  }
  return changed;
}

function wakeWorker(): void {
  const resolve = wakeResolve;
  wakeResolve = null;
  resolve?.();
}

function waitForWorkerWake(): Promise<void> {
  return new Promise((resolve) => {
    wakeResolve = resolve;
  });
}

function requestDaemonRestart(): void {
  if (shuttingDown) return;
  pending.add("daemon");
  forceDaemonRestart = true;
  lastChangeAt = 0;
  wakeWorker();
}

async function watchLoop(initial: WatchSnapshot): Promise<void> {
  let previous = initial;
  while (!shuttingDown) {
    await sleep(200);
    if (shuttingDown) break;
    try {
      const next = await scanWatched();
      const changed = diffWatched(previous, next);
      previous = next;
      if (changed.size > 0) {
        for (const category of changed) pending.add(category);
        lastChangeAt = Date.now();
        wakeWorker();
      }
    } catch (error) {
      console.warn(`[dev] Could not scan watched files: ${formatError(error)}`);
    }
  }
}

async function processBatch(batch: Set<WatchCategory>, force: boolean): Promise<void> {
  if (shuttingDown) return;
  if (batch.has("daemon")) await handleDaemonChange(force);
  if (shuttingDown) return;
  let relaunch = false;
  if (batch.has("macos")) {
    const ok = await buildDev();
    if (shuttingDown) return;
    if (ok) relaunch = true;
  }
  if (batch.has("xterm")) {
    console.log("[dev] Terminal resources changed; relaunching...");
    relaunch = true;
  }
  if (!relaunch || shuttingDown) return;
  await ensureDaemonRunning();
  if (shuttingDown) return;
  await relaunchDevApp();
}

async function actionLoop(): Promise<void> {
  while (!shuttingDown) {
    if (pending.size === 0) {
      await waitForWorkerWake();
      continue;
    }
    while (!shuttingDown && pending.size > 0 && Date.now() - lastChangeAt < 200) {
      await sleep(25);
    }
    if (shuttingDown) break;
    const batch = new Set(pending);
    pending.clear();
    const force = forceDaemonRestart;
    forceDaemonRestart = false;
    const action = processBatch(batch, force);
    currentAction = action;
    try {
      await action;
    } catch (error) {
      console.error(`[dev] ${formatError(error)}`);
    } finally {
      if (currentAction === action) currentAction = null;
    }
  }
}

async function openRelease(): Promise<void> {
  console.log("[dev] Reopening Clip...");
  try {
    const proc = Bun.spawn(["open", releaseApp], {
      cwd: root,
      env: cleanEnv(),
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;
  } catch (error) {
    console.error(`[dev] Could not reopen Clip: ${formatError(error)}`);
  }
}

function restoreInput(): void {
  try {
    if (rawModeEnabled && process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
  } catch {
    // Terminal already gone.
  }
  rawModeEnabled = false;
  try {
    process.stdin.pause();
  } catch {
    // Ignore.
  }
}

function setupInput(): void {
  try {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      rawModeEnabled = true;
    }
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const character of text) {
        if (character === "q" || character === "\u0003") {
          void cleanup(0);
          return;
        }
        if (character === "r") requestDaemonRestart();
      }
    });
    process.stdin.on("error", () => {});
  } catch {
    // Running without an interactive terminal.
  }
}

async function cleanup(exitCode: number): Promise<void> {
  if (cleaningUp) return;
  cleaningUp = true;
  shuttingDown = true;
  wakeWorker();
  restoreInput();
  if (currentAction) {
    try {
      await currentAction;
    } catch {
      // The action loop reports its own errors.
    }
  }
  try {
    await quitExecutable(devExecutable);
  } catch (error) {
    console.error(`[dev] Could not stop the dev app: ${formatError(error)}`);
  }
  try {
    await stopOwnedDaemon(daemon);
  } catch (error) {
    console.error(`[dev] Could not stop the dev daemon: ${formatError(error)}`);
  }
  try {
    await stopStaleDevDaemon();
  } catch (error) {
    console.error(`[dev] Could not stop a stale dev daemon: ${formatError(error)}`);
  }
  if (releaseWasRunning && releaseQuitByUs) {
    releaseQuitByUs = false;
    await openRelease();
  }
  process.exit(exitCode);
}

function installSignalHandlers(): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      void cleanup(0);
    });
  }
}

async function runStartup(): Promise<boolean> {
  releaseWasRunning = findProcessPids(releaseExecutable).length > 0;
  if (releaseWasRunning) {
    console.log("[dev] Quitting Clip in /Applications to free the shortcut...");
    await quitExecutable(releaseExecutable);
    releaseQuitByUs = true;
  }
  if (shuttingDown) return false;

  try {
    await quitExecutable(devExecutable);
  } catch {
    // No previous dev app; the new build or launch will report any real problem.
  }
  if (shuttingDown) return false;

  if (!(await buildDev())) throw new Error("initial build failed");
  if (shuttingDown) return false;

  await startDevDaemon();
  if (shuttingDown) return false;
  await launchDevApp();
  return true;
}

async function main(): Promise<void> {
  fs.mkdirSync(devStateDir, { recursive: true, mode: 0o700 });
  devLock = DaemonLock.tryAcquire(devStateDir, "dev.lock");
  if (!devLock) {
    console.error("[dev] Another bun run dev is already running.");
    process.exit(1);
  }

  installSignalHandlers();
  setupInput();

  // Capture the baseline before building so edits made during the build are not missed.
  const initialSnapshot = await scanWatched();

  const startup = runStartup();
  currentAction = startup;
  let ready = false;
  try {
    ready = await startup;
  } catch (error) {
    if (!shuttingDown) {
      console.error(`[dev] ${formatError(error)}`);
      await cleanup(1);
    }
    return;
  } finally {
    if (currentAction === startup) currentAction = null;
  }
  if (!ready || shuttingDown) return;

  console.log(
    "[dev] Dev Clip is running. Watching for changes (q to quit, r to restart the daemon).",
  );
  void watchLoop(initialSnapshot);
  void actionLoop();
  await new Promise<void>(() => {});
}

main().catch(async (error) => {
  console.error(`[dev] ${formatError(error)}`);
  await cleanup(1);
});
