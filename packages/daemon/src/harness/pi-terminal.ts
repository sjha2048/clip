/**
 * Runs `pi` in its normal terminal interface, for extensions that cannot work over RPC. The
 * terminal belongs to the daemon, so `clip attach` joins the same process at any time. pi reports
 * no progress or questions in this mode: the run ends when the process exits.
 */

import fs from "node:fs";
import path from "node:path";
import { discoverPiExecutable, PI_CAPABILITIES, type PiRpcAdapterOptions } from "./pi-rpc.ts";
import { readConfigFile } from "../config.ts";
import { buildRestrictedHarnessCommand } from "../model-launch.ts";
import type {
  HarnessAdapter,
  HarnessDiscoveryResult,
  HarnessDispatchAck,
  HarnessEventListener,
  HarnessStartOptions,
  HarnessStreamEvent,
} from "./types.ts";

export const RUN_KEY_PREFIX = "run:";

export interface TerminalSpec {
  key: string;
  sessionId: string;
  harness: string;
  provider?: string;
  model?: string;
  modelSelector?: string;
  cwd: string;
  command: string[];
  env: Record<string, string>;
}

/** Owner of the daemon's terminals. */
export interface TerminalHost {
  startTerminal(spec: TerminalSpec, onExit: (code: number) => void): void;
  input(key: string, data: string): { ok: true } | { ok: false; error: string };
  kill(key: string): void;
}

export class PiTerminalAdapter implements HarnessAdapter {
  readonly id = PI_CAPABILITIES.id;
  readonly label = PI_CAPABILITIES.label;
  readonly capabilities = { ...PI_CAPABILITIES, supportsRpc: false, supportsInteractiveRequests: false };

  private readonly listeners = new Set<HarnessEventListener>();
  private readonly cancelled = new Set<string>();

  constructor(
    private readonly host: TerminalHost,
    private readonly options: Pick<
      PiRpcAdapterOptions,
      "executablePath" | "command" | "env" | "stateDir" | "modelLaunch"
    > = {},
  ) {}

  locate(): HarnessDiscoveryResult {
    const executablePath =
      this.options.command?.[0] ??
      discoverPiExecutable({ overridePath: this.options.executablePath, env: this.options.env });
    const base = { id: this.id, label: this.label, verified: true };
    return executablePath
      ? { ...base, available: true, executablePath }
      : { ...base, available: false, reason: "pi was not found. Install it or set its path in Clip's config." };
  }

  async discover(): Promise<HarnessDiscoveryResult> {
    return this.locate();
  }

  async startOrResume(opts: HarnessStartOptions): Promise<HarnessDispatchAck> {
    const { executablePath, reason } = this.locate();
    if (!executablePath) throw new Error(reason);
    if (!opts.systemPromptFile || !opts.sessionId) throw new Error("A terminal run needs a session and a prompt file");
    // A file keeps the prompt out of the process list.
    const promptFile = path.join(path.dirname(opts.systemPromptFile), `${opts.runId}.md`);
    fs.writeFileSync(promptFile, opts.prompt, { mode: 0o600 });

    const stateDir = opts.stateDir ?? this.options.stateDir;
    if (!stateDir) throw new Error("Clip state directory is unavailable for model policy files");
    const configArgs = readConfigFile(stateDir)?.harnessArgs;
    const userArgs =
      Array.isArray(configArgs) && configArgs.every((a): a is string => typeof a === "string")
        ? [...configArgs]
        : undefined;
    const argv = this.options.command ? [...this.options.command] : [executablePath];
    const executable = argv.length === 1 && path.isAbsolute(argv[0]!) ? argv[0]! : undefined;
    const built = await buildRestrictedHarnessCommand({
      ...(this.options.modelLaunch ?? {}),
      stateDir,
      env: { ...(this.options.env ?? process.env), ...(opts.env ?? {}) } as Record<string, string>,
      cwd: opts.cwd,
      existingHarness: "pi",
      sessionIds: { pi: opts.sessionId },
      commandPrefix: argv,
      promptFile: opts.systemPromptFile,
      initialPrompt: `@${promptFile}`,
      userArgs,
      ...(executable ? { executableOverride: executable } : {}),
    });
    this.host.startTerminal(
      {
        key: `${RUN_KEY_PREFIX}${opts.runId}`,
        sessionId: opts.sessionId,
        harness: built.harnessId,
        provider: built.provider,
        model: built.model,
        modelSelector: built.selector,
        cwd: opts.cwd,
        command: built.command,
        env: built.env,
      },
      (code) => {
        fs.rmSync(promptFile, { force: true });
        const base = { taskId: opts.taskId, runId: opts.runId, timestamp: Date.now() };
        if (this.cancelled.delete(opts.runId)) this.emit({ ...base, type: "cancelled" });
        else if (code === 0) this.emit({ ...base, type: "settled", outputText: "The terminal session ended." });
        else this.emit({ ...base, type: "failed", error: `pi exited with code ${code}` });
      },
    );
    return { commandId: opts.runId, state: "started", sessionRef: opts.sessionId };
  }

  async sendOrSteer(runId: string, prompt: string): Promise<HarnessDispatchAck> {
    // Bracketed paste keeps line breaks from submitting the prompt early.
    const sent = this.host.input(`${RUN_KEY_PREFIX}${runId}`, `\x1b[200~${prompt.replaceAll("\x1b", "")}\x1b[201~\r`);
    if (!sent.ok) throw new Error(sent.error);
    return { commandId: runId, state: "queued" };
  }

  onEvent(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async answerRequest(): Promise<void> {
    throw new Error("Answer this run in its terminal: clip attach");
  }

  async cancel(runId: string): Promise<void> {
    this.cancelled.add(runId);
    this.host.kill(`${RUN_KEY_PREFIX}${runId}`);
  }

  async shutdown(runId?: string): Promise<void> {
    if (runId) await this.cancel(runId);
  }

  /** The terminal manager closes its own processes when the daemon stops. */
  async shutdownAll(): Promise<void> {}

  private emit(event: HarnessStreamEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
