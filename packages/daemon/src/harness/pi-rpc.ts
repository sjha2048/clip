/**
 * Adapter for `pi --mode rpc`: one child process per run, strict LF-delimited JSON on
 * stdin/stdout. Arguments are always passed as an argv array and prompts only ever travel
 * over stdin, so nothing is interpreted by a shell.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keyToSessionId, type InteractiveRequest } from "@clip/shared";
import { readConfigFile } from "../config.ts";
import {
  buildRestrictedHarnessCommand,
  type BuildHarnessCommandOptions,
} from "../model-launch.ts";
import { DeliveryUncertainError, MAX_OUTPUT_CHARS } from "./types.ts";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessDiscoverOptions,
  HarnessDiscoveryResult,
  HarnessDispatchAck,
  HarnessEventListener,
  HarnessSendMode,
  HarnessStartOptions,
  HarnessStreamEvent,
} from "./types.ts";

export const PI_CAPABILITIES: HarnessCapabilities = {
  id: "pi",
  label: "pi",
  supportsRpc: true,
  supportsPty: true,
  supportsSessionResume: true,
  supportsInteractiveRequests: true,
  supportsCancel: true,
  verified: true,
};

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
/** Generous: pi may auto-compact before it accepts a prompt. */
const DEFAULT_ACK_TIMEOUT_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const VERSION_TIMEOUT_MS = 10_000;
const STDERR_TAIL_CHARS = 4_000;
/** pi's `--session-id` rule. */
const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const AFFIRMATIVE_RE = /^\s*(?:y|yes|true|ok|allow|approve|approved|confirm)\s*$/i;
const PERMISSION_OPTION_RE = /^(?:allow|deny|block|approve|reject)\b/i;

/** Where installers put `pi`; apps launched from the macOS GUI do not get these on PATH. */
function guiBinDirs(home: string): string[] {
  return [
    path.join(home, ".local/bin"),
    path.join(home, ".bun/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".npm-global/bin"),
  ];
}

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Absolute path of an executable `pi`, or null. An explicit override is authoritative: a
 * broken one yields null rather than silently running a different binary.
 */
export function discoverPiExecutable(opts: HarnessDiscoverOptions = {}): string | null {
  const home = opts.env?.HOME || os.homedir();
  if (opts.overridePath) {
    const override = path.resolve(opts.overridePath.replace(/^~(?=\/|$)/, home));
    return isExecutableFile(override) ? override : null;
  }
  const pathDirs = (opts.env?.PATH ?? process.env.PATH ?? "").split(path.delimiter);
  for (const dir of [...pathDirs, ...guiBinDirs(home)]) {
    // Relative PATH entries would resolve against whatever repo the daemon happens to be in.
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "pi");
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export interface PiRpcAdapterOptions {
  /** Clip state dir used for generated model policy files. */
  stateDir?: string;
  /** Test adapter injection into model/guard preparation. */
  modelLaunch?: Partial<Omit<BuildHarnessCommandOptions, "stateDir" | "env" | "cwd" | "sessionIds">>;
  /** Use this binary instead of searching for `pi`. */
  executablePath?: string;
  /** Argv prefix replacing the `pi` binary, e.g. `[process.execPath, "fake-pi.ts"]` in tests. */
  command?: readonly string[];
  /** Base environment for discovery and child processes; defaults to `process.env`. */
  env?: Record<string, string>;
  idleTimeoutMs?: number;
  ackTimeoutMs?: number;
  killGraceMs?: number;
}

type RpcRecord = Record<string, unknown>;
type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type EventBody = DistributiveOmit<HarnessStreamEvent, "taskId" | "runId" | "timestamp">;

interface PendingCommand {
  resolve(response: RpcRecord): void;
  reject(error: Error): void;
  timer: Timer;
}

interface PendingDialog {
  method: string;
  timer?: Timer;
}

interface PiRun {
  readonly taskId: string;
  readonly runId: string;
  /** The `--session-id` / `--session` value; two processes must never share one. */
  readonly sessionKey: string;
  sessionRef: string;
  child?: Child;
  /** Resolves once `child` is set or starting it has failed. */
  spawned: Promise<void>;
  /** Resolves once the child has exited and its exit has been processed. */
  done: Promise<void>;
  commands: Map<string, PendingCommand>;
  dialogs: Map<string, PendingDialog>;
  /** A dispatch is in flight and no terminal event has been emitted for it. */
  busy: boolean;
  started: boolean;
  awaitingPromptAck: boolean;
  cancelRequested: boolean;
  closing: boolean;
  output: string;
  separateNextDelta: boolean;
  /** Queued messages taken back from pi unread. */
  unread: string[];
  /** Outcome of the latest assistant message. */
  error?: string;
  aborted: boolean;
  stderrTail: string;
  idleTimer?: Timer;
}

function asRecord(value: unknown): RpcRecord | undefined {
  return value && typeof value === "object" ? (value as RpcRecord) : undefined;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** True if `promise` settles within `ms`. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise: expired, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(resolve, ms, false);
  try {
    return await Promise.race([promise.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Split on LF only: U+2028/U+2029 are legal inside JSON strings. */
async function readLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onLine: (line: string) => Promise<void> | void,
): Promise<void> {
  const decoder = new TextDecoder();
  let partial: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const text = decoder.decode(value, { stream: true });
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      let line = text.slice(start, nl);
      start = nl + 1;
      if (partial.length > 0) {
        partial.push(line);
        line = partial.join("");
        partial = [];
      }
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line) continue;
      const pause = onLine(line);
      if (pause) await pause;
    }
    if (start < text.length) partial.push(text.slice(start));
  }
}

export class PiRpcAdapter implements HarnessAdapter {
  readonly id = PI_CAPABILITIES.id;
  readonly label = PI_CAPABILITIES.label;
  readonly capabilities = PI_CAPABILITIES;

  private readonly options: PiRpcAdapterOptions;
  private readonly runs = new Map<string, PiRun>();
  private readonly listeners = new Set<HarnessEventListener>();
  private sequence = 0;

  constructor(options: PiRpcAdapterOptions = {}) {
    this.options = options;
  }

  locate(opts: HarnessDiscoverOptions = {}): HarnessDiscoveryResult {
    const base = { id: this.id, label: this.label, verified: true };
    const env = { ...(this.options.env ?? process.env), ...opts.env };
    const override = opts.overridePath ?? this.options.executablePath;
    const argv = this.resolveArgv(env, override);
    if (argv) return { ...base, available: true, executablePath: argv[0]! };
    return {
      ...base,
      available: false,
      reason: override
        ? `Configured pi path is not an executable file: ${override}`
        : "pi was not found. Install it (npm install -g @earendil-works/pi-coding-agent) or set its path in Clip's config.",
    };
  }

  async discover(opts: HarnessDiscoverOptions = {}): Promise<HarnessDiscoveryResult> {
    const located = this.locate(opts);
    if (!located.available) return located;
    const base = { id: this.id, label: this.label, verified: true };
    const env: Record<string, string | undefined> = { ...(this.options.env ?? process.env), ...opts.env };
    const argv = this.resolveArgv(env, opts.overridePath ?? this.options.executablePath)!;
    const executablePath = argv[0]!;
    try {
      const child = Bun.spawn([...argv, "--version"], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: VERSION_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) {
        return {
          ...base,
          available: false,
          executablePath,
          reason: `pi --version failed (exit ${code}): ${stderr.trim().slice(-500)}`,
        };
      }
      const version = (stdout.trim() || stderr.trim()).split("\n")[0];
      return { ...base, available: true, executablePath, version };
    } catch (error) {
      return {
        ...base,
        available: false,
        executablePath,
        reason: `pi could not be launched: ${(error as Error).message}`,
      };
    }
  }

  async startOrResume(opts: HarnessStartOptions): Promise<HarnessDispatchAck> {
    if (opts.mode === "pty") {
      throw new Error("PiRpcAdapter only runs RPC mode; PTY runs belong to the terminal session manager");
    }
    if (this.runs.has(opts.runId)) return this.sendOrSteer(opts.runId, opts.prompt);

    const session = this.sessionArgs(opts);
    let sibling: PiRun | undefined;
    for (const other of this.runs.values()) {
      if (other.sessionKey !== session.key) continue;
      if (other.busy || other.dialogs.size > 0) {
        throw new Error(`Session ${session.key} is in use by run ${other.runId}; steer that run instead`);
      }
      sibling = other;
    }

    const spawned = Promise.withResolvers<void>();
    const run: PiRun = {
      spawned: spawned.promise,
      taskId: opts.taskId,
      runId: opts.runId,
      sessionKey: session.key,
      sessionRef: session.key,
      done: Promise.resolve(),
      commands: new Map(),
      dialogs: new Map(),
      busy: true,
      started: false,
      awaitingPromptAck: false,
      cancelRequested: false,
      closing: false,
      output: "",
      separateNextDelta: false,
      unread: [],
      aborted: false,
      stderrTail: "",
    };
    // Reserve the run and session before the first await so concurrent starts see them.
    this.runs.set(run.runId, run);

    try {
      // An idle process holding this session would fork its history; retire it first.
      if (sibling) await this.terminate(sibling);
      if (run.closing) throw new Error("Run was cancelled before pi started");
      await this.spawn(run, opts, session);
      spawned.resolve();
      // Sent ahead of the prompt so the session ID is usually known by the time it is acked.
      this.send(run, { type: "get_state" }).then(
        (response) => {
          run.sessionRef = str(asRecord(response.data)?.sessionId) || run.sessionRef;
        },
        () => {},
      );
      return await this.dispatch(run, "prompt", opts.prompt);
    } catch (error) {
      this.finish(run, { type: "failed", error: (error as Error).message });
      await this.terminate(run);
      throw error;
    } finally {
      spawned.resolve();
    }
  }

  async sendOrSteer(runId: string, prompt: string, mode?: HarnessSendMode): Promise<HarnessDispatchAck> {
    const run = this.runs.get(runId);
    // The process may still be replacing an idle one that held the same session.
    await run?.spawned;
    if (!run?.child || run.closing) {
      throw new Error(`No live pi process for run ${runId}; resume its session with startOrResume`);
    }
    // Steering an idle agent only queues the message, so it would never run.
    const command = run.busy ? (mode ?? "steer") : "prompt";
    if (!run.busy) this.beginCycle(run);

    let ack: HarnessDispatchAck;
    try {
      ack = await this.dispatch(run, command, prompt);
      if (command === "prompt" || ack.state !== "queued" || run.busy) return ack;
      // The run settled while the message was in flight. pi leaves it queued unless it read it,
      // and clearing the queue returns exactly what was not read, for every waiting sender.
      const queue = asRecord((await this.send(run, { type: "clear_queue" })).data);
      for (const list of [queue?.steering, queue?.followUp]) {
        if (Array.isArray(list)) run.unread.push(...list.filter((m): m is string => typeof m === "string"));
      }
    } catch (error) {
      // Another sender may already have taken this message back from the queue.
      if (!run.unread.includes(prompt)) {
        throw ack! ? new DeliveryUncertainError((error as Error).message) : error;
      }
      ack = { commandId: "", state: "queued" };
    }
    const index = run.unread.indexOf(prompt);
    if (index === -1) return ack;
    run.unread.splice(index, 1);
    return { ...ack, state: "unread" };
  }

  onEvent(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async answerRequest(runId: string, requestId: string, answer: string): Promise<void> {
    const run = this.runs.get(runId);
    const dialog = run?.dialogs.get(requestId);
    if (!run || !dialog) {
      throw new Error(`No pending request ${requestId} for run ${runId}`);
    }
    this.write(run, {
      type: "extension_ui_response",
      id: requestId,
      ...(dialog.method === "confirm" ? { confirmed: AFFIRMATIVE_RE.test(answer) } : { value: answer }),
    });
    this.dropDialog(run, requestId);
  }

  async cancel(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    run.cancelRequested = run.busy;
    for (const id of run.dialogs.keys()) {
      this.write(run, { type: "extension_ui_response", id, cancelled: true });
      this.dropDialog(run, id);
    }
    if (!run.busy) return;

    // `abort` cannot stop a prompt pi has not accepted yet; only ending the process can.
    if (run.child && !run.awaitingPromptAck) {
      const timeout = this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
      // Otherwise pi carries on with queued messages after the abort.
      await this.send(run, { type: "clear_queue" }, timeout).catch(() => {});
      try {
        await this.send(run, { type: "abort" }, timeout);
        this.finish(run, { type: "cancelled" });
        return;
      } catch {
        // Fall through and kill a process that will not abort.
      }
    }
    this.finish(run, { type: "cancelled" });
    await this.terminate(run);
  }

  async shutdown(runId?: string): Promise<void> {
    if (runId === undefined) return this.shutdownAll();
    const run = this.runs.get(runId);
    if (!run) return;
    this.finish(run, { type: "cancelled" });
    await this.terminate(run);
  }

  async shutdownAll(): Promise<void> {
    await Promise.all(Array.from(this.runs.keys(), (runId) => this.shutdown(runId)));
  }

  private resolveArgv(env: Record<string, string | undefined>, override?: string): readonly string[] | null {
    if (this.options.command) return this.options.command;
    const executable = discoverPiExecutable({ overridePath: override, env: env as Record<string, string> });
    return executable ? [executable] : null;
  }

  private sessionArgs(opts: HarnessStartOptions): { key: string; id: string; args: string[] } {
    const ref = opts.resumeSessionRef;
    if (ref && path.isAbsolute(ref) && fs.existsSync(ref)) {
      return { key: ref, id: ref, args: ["--session", ref] };
    }
    const raw = ref || opts.sessionId || opts.taskId;
    const id = SESSION_ID_RE.test(raw) ? raw : keyToSessionId(raw);
    return { key: id, id, args: ["--session-id", id] };
  }

  private async spawn(run: PiRun, opts: HarnessStartOptions, session: { key: string; id: string; args: string[] }): Promise<void> {
    if (!path.isAbsolute(opts.cwd) || !fs.statSync(opts.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Working directory does not exist: ${opts.cwd}`);
    }
    if (opts.systemPromptFile && !fs.existsSync(opts.systemPromptFile)) {
      // pi treats a nonexistent path as literal prompt text, so check it here.
      throw new Error(`System prompt file does not exist: ${opts.systemPromptFile}`);
    }
    const env: Record<string, string | undefined> = { ...(this.options.env ?? process.env), ...opts.env };
    const argv = this.resolveArgv(env, this.options.executablePath);
    if (!argv) throw new Error("pi executable not found");
    const stateDir = opts.stateDir ?? this.options.stateDir;
    if (!stateDir) throw new Error("Clip state directory is unavailable for model policy files");
    const configArgs = readConfigFile(stateDir)?.harnessArgs;
    const userArgs =
      Array.isArray(configArgs) && configArgs.every((a): a is string => typeof a === "string")
        ? [...configArgs]
        : undefined;
    const executable = argv.length === 1 && path.isAbsolute(argv[0]!) ? argv[0]! : undefined;
    const built = await buildRestrictedHarnessCommand({
      ...(this.options.modelLaunch ?? {}),
      stateDir,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      cwd: opts.cwd,
      existingHarness: "pi",
      sessionIds: { pi: session.id },
      sessionArgs: session.args,
      commandPrefix: [...argv],
      baseArgs: ["--mode", "rpc"],
      promptFile: opts.systemPromptFile,
      userArgs,
      ...(executable ? { executableOverride: executable } : {}),
    });
    if (run.closing) throw new Error("Run was cancelled before pi started");
    const childEnv: Record<string, string> = { ...built.env };
    // `pi` is usually an `env node` script: make its runtime findable under a GUI PATH.
    const dirs = new Set((childEnv.PATH ?? "").split(path.delimiter).filter(Boolean));
    if (path.isAbsolute(argv[0]!)) dirs.add(path.dirname(argv[0]!));
    for (const dir of guiBinDirs(childEnv.HOME || os.homedir())) dirs.add(dir);
    childEnv.PATH = Array.from(dirs).join(path.delimiter);

    const child = Bun.spawn(built.command, {
      cwd: opts.cwd,
      env: childEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    run.child = child;
    run.done = this.supervise(run, child);
  }

  private async supervise(run: PiRun, child: Child): Promise<void> {
    const stdout = child.stdout.getReader();
    const stderr = child.stderr.getReader();
    const decoder = new TextDecoder();
    const pumps = Promise.all([
      readLines(stdout, (line) => this.handleLine(run, line)),
      (async () => {
        for (let chunk = await stderr.read(); !chunk.done; chunk = await stderr.read()) {
          const text = decoder.decode(chunk.value, { stream: true });
          run.stderrTail = (run.stderrTail + text).slice(-STDERR_TAIL_CHARS);
        }
      })(),
    ]).catch((error) => {
      run.stderrTail = `${run.stderrTail}\n${(error as Error).message}`.slice(-STDERR_TAIL_CHARS);
      child.kill("SIGKILL");
    });

    const code = await child.exited;
    // A grandchild can inherit the pipes and hold them open after pi is gone.
    if (!(await within(pumps, 1_000))) {
      void stdout.cancel();
      void stderr.cancel();
    }

    const signal = child.signalCode === null ? undefined : String(child.signalCode);
    const detail = run.stderrTail.trim();
    const message = `pi exited ${signal ? `on ${signal}` : `with code ${code}`}${detail ? `: ${detail}` : ""}`;

    this.clearIdle(run);
    for (const id of run.dialogs.keys()) this.dropDialog(run, id);
    this.finish(
      run,
      run.cancelRequested || run.closing
        ? { type: "cancelled" }
        : { type: "failed", error: message, deliveryUncertain: run.awaitingPromptAck },
    );
    for (const pending of run.commands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new DeliveryUncertainError(message));
    }
    run.commands.clear();
    run.closing = true;
    if (this.runs.get(run.runId) === run) this.runs.delete(run.runId);
    this.emit(run, { type: "exited", code: signal ? null : code, signal });
  }

  private async terminate(run: PiRun): Promise<void> {
    run.closing = true;
    this.clearIdle(run);
    const child = run.child;
    if (!child) {
      if (this.runs.get(run.runId) === run) this.runs.delete(run.runId);
      return;
    }
    try {
      void Promise.resolve(child.stdin.end()).catch(() => {});
    } catch {
      // Already closed.
    }
    child.kill("SIGTERM");
    if (!(await within(child.exited, this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS))) {
      child.kill("SIGKILL");
    }
    await run.done;
  }

  private write(run: PiRun, record: RpcRecord): void {
    const stdin = run.child!.stdin;
    stdin.write(`${JSON.stringify(record)}\n`);
    // A broken pipe means pi exited, which `supervise` reports.
    void Promise.resolve(stdin.flush()).catch(() => {});
  }

  /** Write a command and resolve with its successful `response` record. */
  private send(
    run: PiRun,
    command: RpcRecord & { type: string },
    timeoutMs = this.options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS,
    id = `${run.runId}:${++this.sequence}`,
  ): Promise<RpcRecord> {
    const { promise, resolve, reject } = Promise.withResolvers<RpcRecord>();
    const expire = () => {
      // pi may be blocked on the user before it can answer.
      if (run.dialogs.size > 0) {
        pending.timer = setTimeout(expire, timeoutMs);
        return;
      }
      run.commands.delete(id);
      reject(new DeliveryUncertainError(`pi did not acknowledge ${command.type} within ${timeoutMs} ms`));
    };
    const pending: PendingCommand = { resolve, reject, timer: setTimeout(expire, timeoutMs) };
    run.commands.set(id, pending);
    try {
      this.write(run, { id, ...command });
    } catch (error) {
      clearTimeout(pending.timer);
      run.commands.delete(id);
      reject(error as Error);
    }
    return promise;
  }

  private async dispatch(run: PiRun, type: HarnessSendMode, message: string): Promise<HarnessDispatchAck> {
    const commandId = `${run.runId}:${++this.sequence}`;
    if (type === "prompt") run.awaitingPromptAck = true;
    let response: RpcRecord;
    try {
      response = await this.send(run, { type, message }, undefined, commandId);
    } catch (error) {
      // A rejected steer leaves the run going; a rejected prompt ends it.
      if (type === "prompt") {
        const deliveryUncertain = error instanceof DeliveryUncertainError;
        this.finish(run, { type: "failed", error: (error as Error).message, deliveryUncertain });
      }
      throw error;
    } finally {
      if (type === "prompt") run.awaitingPromptAck = false;
    }

    const disposition = asRecord(response.data)?.disposition;
    const state =
      disposition === "started" || disposition === "queued" || disposition === "handled"
        ? disposition
        : type === "prompt"
          ? "started"
          : "queued";
    if (state === "handled") void this.settleIfIdle(run);
    return { commandId, state, sessionRef: run.sessionRef };
  }

  /** A handled prompt starts no agent run, so no `agent_settled` will follow. */
  private async settleIfIdle(run: PiRun): Promise<void> {
    try {
      const state = asRecord((await this.send(run, { type: "get_state" })).data);
      if (!state?.isStreaming && !run.started) {
        this.finish(run, { type: "settled", outputText: run.output });
      }
    } catch (error) {
      this.finish(run, { type: "failed", error: (error as Error).message });
    }
  }

  private beginCycle(run: PiRun): void {
    this.clearIdle(run);
    run.busy = true;
    run.started = false;
    run.cancelRequested = false;
    run.output = "";
    run.separateNextDelta = false;
    run.error = undefined;
    run.aborted = false;
  }

  /** Emit the terminal event of the current cycle, at most once. */
  private finish(
    run: PiRun,
    event:
      | { type: "settled"; outputText: string }
      | { type: "failed"; error: string; deliveryUncertain?: boolean }
      | { type: "cancelled" },
  ): void {
    if (!run.busy) return;
    run.busy = false;
    run.started = false;
    this.emit(run, { ...event, sessionRef: run.sessionRef });
    this.armIdle(run);
  }

  private armIdle(run: PiRun): void {
    this.clearIdle(run);
    if (run.busy || run.closing || !run.child || run.dialogs.size > 0) return;
    run.idleTimer = setTimeout(
      () => void this.terminate(run),
      this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    );
  }

  private clearIdle(run: PiRun): void {
    clearTimeout(run.idleTimer);
    run.idleTimer = undefined;
  }

  private dropDialog(run: PiRun, requestId: string): void {
    clearTimeout(run.dialogs.get(requestId)?.timer);
    run.dialogs.delete(requestId);
    this.armIdle(run);
  }

  private emit(run: PiRun, body: EventBody): void {
    const event = { ...body, taskId: run.taskId, runId: run.runId, timestamp: Date.now() } as HarnessStreamEvent;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        // One faulty subscriber must not stall the protocol stream.
        console.error("[clip] harness event listener failed:", error);
      }
    }
  }

  private handleLine(run: PiRun, line: string): Promise<void> | void {
    let record: RpcRecord | undefined;
    try {
      record = asRecord(JSON.parse(line));
    } catch {
      return; // Stray non-protocol output from an extension.
    }
    if (!record) return;

    switch (record.type) {
      case "response": {
        const id = str(record.id);
        const pending = run.commands.get(id);
        if (!pending) return;
        run.commands.delete(id);
        clearTimeout(pending.timer);
        if (record.success === true) pending.resolve(record);
        else pending.reject(new Error(str(record.error) || `pi rejected ${str(record.command)}`));
        // Let the caller observe the ack before any event that follows it.
        const { promise, resolve } = Promise.withResolvers<void>();
        setImmediate(resolve);
        return promise;
      }
      case "agent_start":
        if (!run.busy) this.beginCycle(run);
        if (!run.started) {
          run.started = true;
          this.emit(run, { type: "started", sessionRef: run.sessionRef });
        }
        return;
      case "message_update": {
        const update = asRecord(record.assistantMessageEvent);
        if (update?.type === "text_start") {
          run.separateNextDelta = run.output.length > 0;
          return;
        }
        if (update?.type !== "text_delta") return;
        let text = str(update.delta);
        if (!text) return;
        if (run.separateNextDelta) {
          text = `\n\n${text}`;
          run.separateNextDelta = false;
        }
        text = text.slice(0, MAX_OUTPUT_CHARS - run.output.length);
        if (!text) return;
        run.output += text;
        this.emit(run, { type: "delta", text });
        return;
      }
      case "message_end":
        this.noteOutcome(run, asRecord(record.message));
        return;
      case "tool_execution_start":
        this.emit(run, {
          type: "tool",
          phase: "start",
          toolCallId: str(record.toolCallId),
          toolName: str(record.toolName),
          args: record.args,
        });
        return;
      case "tool_execution_end":
        this.emit(run, {
          type: "tool",
          phase: "end",
          toolCallId: str(record.toolCallId),
          toolName: str(record.toolName),
          result: record.result,
          isError: record.isError === true,
        });
        return;
      case "extension_ui_request":
        this.handleDialog(run, record);
        return;
      case "auto_retry_end":
        if (record.success === false) run.error = str(record.finalError) || run.error || "Retries exhausted";
        return;
      case "agent_end": {
        const messages = Array.isArray(record.messages) ? record.messages : [];
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = asRecord(messages[i]);
          if (message?.role !== "assistant") continue;
          this.noteOutcome(run, message);
          break;
        }
        // Current pi follows with `agent_settled` once retries and queues drain. Releases
        // without that event also omit `willRetry`, making `agent_end` final.
        if (record.willRetry === undefined) this.settle(run, false);
        return;
      }
      case "agent_settled":
        this.settle(run, record.aborted === true);
        return;
    }
  }

  private noteOutcome(run: PiRun, message: RpcRecord | undefined): void {
    if (message?.role !== "assistant" || message.stopReason === "pending") return;
    run.aborted = message.stopReason === "aborted";
    run.error = message.stopReason === "error" ? str(message.errorMessage) || "Model request failed" : undefined;
  }

  private settle(run: PiRun, aborted: boolean): void {
    if (aborted || run.aborted || run.cancelRequested) this.finish(run, { type: "cancelled" });
    else if (run.error) this.finish(run, { type: "failed", error: run.error });
    else this.finish(run, { type: "settled", outputText: run.output });
  }

  private handleDialog(run: PiRun, record: RpcRecord): void {
    const method = str(record.method);
    // notify, setStatus, setWidget, etc. are fire-and-forget and expect no answer.
    if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") return;
    const requestId = str(record.id);
    if (!requestId) return;

    const options =
      method === "confirm"
        ? ["Yes", "No"]
        : Array.isArray(record.options)
          ? record.options.filter((o): o is string => typeof o === "string")
          : undefined;
    const kind: InteractiveRequest["kind"] =
      method === "confirm"
        ? "approval"
        : method === "select"
          ? options?.some((o) => PERMISSION_OPTION_RE.test(o))
            ? "permission"
            : "question"
          : "input";

    this.clearIdle(run);
    const dialog: PendingDialog = { method };
    // pi resolves timed dialogs itself; stop treating them as pending at the same moment.
    if (typeof record.timeout === "number" && record.timeout > 0) {
      dialog.timer = setTimeout(() => {
        this.dropDialog(run, requestId);
        this.emit(run, { type: "request_expired", requestId });
      }, record.timeout);
    }
    run.dialogs.set(requestId, dialog);
    this.emit(run, {
      type: "interactive_request",
      request: {
        requestId,
        runId: run.runId,
        taskId: run.taskId,
        kind,
        title: str(record.title),
        message: str(record.message) || str(record.placeholder),
        options,
        payload: { method, prefill: record.prefill, placeholder: record.placeholder, timeout: record.timeout },
        status: "pending",
        createdAt: Date.now(),
      },
    });
  }
}
