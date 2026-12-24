import crypto from "node:crypto";
import path from "node:path";
import { HARNESS_PRESETS, keyToSessionId } from "@clip/shared";
import { loadHarnessCatalog, readUserConfig } from "../config.ts";
import { binDir } from "../paths.ts";

export interface ResolvePtyHarnessOptions {
  harnessId?: string;
  stateDir: string;
  shellEnv: Record<string, string>;
  taskId: string;
  /** Persisted harness session key for this task, defaulting to the task id. */
  sessionKey?: string;
  cwd: string;
  promptFile?: string;
  contextFile?: string;
  initialPrompt?: string;
  resume?: boolean;
}

export interface ResolvedPtyHarnessCommand {
  harnessId: string;
  command: string[];
  env: Record<string, string>;
}

/**
 * Derive a deterministic lowercase UUIDv4-shaped identifier (`xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx`)
 * from a Clip taskId via SHA-256 of `clip:${taskId}`.
 */
export function taskIdToUuid(taskId: string): string {
  const digest = crypto.createHash("sha256").update(`clip:${taskId}`).digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x0f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derive a deterministic OpenCode session ID (`ses_<24 hex chars>`)
 * from a Clip taskId via SHA-256 of `clip:${taskId}`.
 */
export function taskIdToOpenCodeSessionId(taskId: string): string {
  const hex = crypto.createHash("sha256").update(`clip:${taskId}`).digest("hex");
  return `ses_${hex.slice(0, 24)}`;
}

function argsMatchPreset(actual: readonly string[], preset: readonly string[]): boolean {
  if (actual.length !== preset.length) return false;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== preset[i]) return false;
  }
  return true;
}

function substituteArgs(
  args: readonly string[],
  vars: {
    sessionId: string;
    sessionUuid: string;
    workspace: string;
    promptFile: string;
    contextFile: string;
    taskId: string;
  },
): string[] {
  return args.map((arg) =>
    arg
      .replaceAll("{sessionId}", vars.sessionId)
      .replaceAll("{sessionUuid}", vars.sessionUuid)
      .replaceAll("{workspace}", vars.workspace)
      .replaceAll("{promptFile}", vars.promptFile)
      .replaceAll("{contextFile}", vars.contextFile)
      .replaceAll("{taskId}", vars.taskId),
  );
}

export function resolvePtyHarnessCommand(
  opts: ResolvePtyHarnessOptions,
): ResolvedPtyHarnessCommand {
  const catalog = loadHarnessCatalog(opts.stateDir, opts.shellEnv);
  const userConfig = readUserConfig(opts.stateDir);
  const harnessId = opts.harnessId?.trim() || catalog.defaultHarness || userConfig.harness || "omp";

  const catalogEntry = catalog.harnesses.find((h) => h.id === harnessId);
  const preset = HARNESS_PRESETS.find((p) => p.id === harnessId);

  const bin =
    catalogEntry?.command ??
    (harnessId === userConfig.harness && userConfig.harnessCommand
      ? userConfig.harnessCommand
      : preset?.command ?? harnessId);

  const configuredArgs =
    catalogEntry?.args ??
    (harnessId === userConfig.harness && userConfig.harnessArgs
      ? [...userConfig.harnessArgs]
      : preset
        ? [...preset.args]
        : []);

  const sessionKey = opts.sessionKey?.trim() || opts.taskId;
  const sessionId =
    harnessId === "opencode"
      ? taskIdToOpenCodeSessionId(sessionKey)
      : sessionKey.startsWith("clip-")
        ? sessionKey
        : keyToSessionId(sessionKey);
  const sessionUuid = taskIdToUuid(sessionKey);
  const initialPrompt = opts.initialPrompt?.trim() ? opts.initialPrompt : undefined;
  const opencodePrompt = initialPrompt
    ? opts.contextFile
      ? `${initialPrompt}\n\n(Page context: ${opts.contextFile})`
      : initialPrompt
    : undefined;
  const promptFile = opts.promptFile;

  const hasCustomArgs =
    !preset ||
    !argsMatchPreset(configuredArgs, preset.args) ||
    (userConfig.harnessArgs !== undefined && harnessId === userConfig.harness);

  let command: string[];
  if (hasCustomArgs) {
    const substituted = substituteArgs(configuredArgs, {
      sessionId,
      sessionUuid,
      workspace: opts.cwd,
      promptFile: promptFile ?? "",
      contextFile: opts.contextFile ?? "",
      taskId: opts.taskId,
    });
    const promptArgs =
      harnessId === "opencode"
        ? opencodePrompt
          ? ["--prompt", opencodePrompt]
          : []
        : initialPrompt
          ? harnessId === "omp" || harnessId === "pi"
            ? ["--", initialPrompt]
            : [initialPrompt]
          : [];
    command = [bin, ...substituted, ...promptArgs];
  } else if (harnessId === "omp") {
    command = [
      bin,
      "--session-id",
      sessionUuid,
      ...(promptFile ? ["--append-system-prompt", promptFile] : []),
      ...(initialPrompt ? ["--", initialPrompt] : []),
    ];
  } else if (harnessId === "pi") {
    command = [
      bin,
      "--session-id",
      sessionId,
      ...(promptFile ? ["--append-system-prompt", promptFile] : []),
      ...(initialPrompt ? ["--", initialPrompt] : []),
    ];
  } else if (harnessId === "opencode") {
    command = [
      bin,
      "--session",
      sessionId,
      ...(opencodePrompt ? ["--prompt", opencodePrompt] : []),
      opts.cwd,
    ];
  } else {
    const substituted = substituteArgs(configuredArgs, {
      sessionId,
      sessionUuid,
      workspace: opts.cwd,
      promptFile: promptFile ?? "",
      contextFile: opts.contextFile ?? "",
      taskId: opts.taskId,
    });
    command = [bin, ...substituted, ...(initialPrompt ? [initialPrompt] : [])];
  }

  const clipBin = binDir(opts.stateDir);
  const currentPath = opts.shellEnv.PATH ?? process.env.PATH ?? "/usr/bin:/bin";
  const mergedPath = currentPath.split(path.delimiter).includes(clipBin)
    ? currentPath
    : `${clipBin}${path.delimiter}${currentPath}`;

  const env: Record<string, string> = {
    ...opts.shellEnv,
    PATH: mergedPath,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    CLIP_STATE_DIR: opts.stateDir,
    CLIP_TASK_ID: opts.taskId,
  };
  if (opts.contextFile) env.CLIP_CONTEXT_FILE = opts.contextFile;
  if (promptFile) env.CLIP_PROMPT_FILE = promptFile;

  return { harnessId, command, env };
}
