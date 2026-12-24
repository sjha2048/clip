import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HARNESS_PRESETS, keyToSessionId, type DroppedExtension } from "@clip/shared";
import { loadHarnessCatalog, readConfigFile, readUserConfig } from "../config.ts";
import { binDir, socketPath } from "../paths.ts";
import { ensureHarnessPlugins } from "./plugins.ts";
import {
  buildRestrictedHarnessCommand,
  type HarnessLaunchOverrides,
} from "../model-launch.ts";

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
  /** Test or pre-resolved capability override for the OpenCode --standalone flag. */
  opencodeStandalone?: boolean;
  /** Per-spawn nonce passed to harness plugins so stale processes are ignored. */
  eventNonce?: string;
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

interface HarnessTarget {
  harnessId: string;
  preset: (typeof HARNESS_PRESETS)[number] | undefined;
  bin: string;
  configuredArgs: string[];
  sessionId: string;
  sessionUuid: string;
  initialPrompt: string | undefined;
  opencodePrompt: string | undefined;
  promptFile: string | undefined;
  hasCustomArgs: boolean;
}

function resolveHarnessId(opts: {
  harnessId?: string;
  stateDir: string;
  shellEnv: Record<string, string>;
}): string {
  const catalog = loadHarnessCatalog(opts.stateDir, opts.shellEnv);
  const userConfig = readUserConfig(opts.stateDir);
  return opts.harnessId?.trim() || catalog.defaultHarness || userConfig.harness || "omp";
}

function resolveHarnessTarget(opts: ResolvePtyHarnessOptions): HarnessTarget {
  const catalog = loadHarnessCatalog(opts.stateDir, opts.shellEnv);
  const userConfig = readUserConfig(opts.stateDir);
  const harnessId = resolveHarnessId(opts);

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

  return {
    harnessId,
    preset,
    bin,
    configuredArgs,
    sessionId,
    sessionUuid,
    initialPrompt,
    opencodePrompt,
    promptFile,
    hasCustomArgs,
  };
}

function hasStandaloneOrServerArg(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--standalone" ||
      arg === "--server" ||
      arg.startsWith("--standalone=") ||
      arg.startsWith("--server="),
  );
}

function buildResolved(
  opts: ResolvePtyHarnessOptions,
  target: HarnessTarget,
  opencodeStandalone: boolean | undefined,
): ResolvedPtyHarnessCommand {
  const {
    harnessId,
    bin,
    configuredArgs,
    sessionId,
    sessionUuid,
    initialPrompt,
    opencodePrompt,
    promptFile,
    hasCustomArgs,
  } = target;

  const opencodeV2 = harnessId === "opencode" && opencodeStandalone === true;
  const wantsPlugins = harnessId === "omp" || harnessId === "pi" || opencodeV2;
  const pluginPaths = wantsPlugins ? ensureHarnessPlugins(opts.stateDir) : undefined;
  const userOpenCodeConfig =
    typeof opts.shellEnv.OPENCODE_CONFIG === "string" && opts.shellEnv.OPENCODE_CONFIG.trim().length > 0;
  const addOpencodeStandalone =
    opencodeV2 && !hasStandaloneOrServerArg(configuredArgs);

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
    if (harnessId === "omp" || harnessId === "pi") {
      const extensionPath =
        harnessId === "omp" ? pluginPaths!.ompExtensionPath : pluginPaths!.piExtensionPath;
      // Keep -e after configured args so wrappers such as `npx -y pkg` and `mise exec -- omp`
      // forward it to the harness, and before the `-- <prompt>` separator.
      command = [bin, ...substituted, "-e", extensionPath, ...promptArgs];
    } else if (harnessId === "opencode") {
      command = [
        bin,
        ...(addOpencodeStandalone ? ["--standalone"] : []),
        ...substituted,
        ...promptArgs,
      ];
    } else {
      command = [bin, ...substituted, ...promptArgs];
    }
  } else if (harnessId === "omp") {
    command = [
      bin,
      "--session-id",
      sessionUuid,
      ...(promptFile ? ["--append-system-prompt", promptFile] : []),
      "-e",
      pluginPaths!.ompExtensionPath,
      ...(initialPrompt ? ["--", initialPrompt] : []),
    ];
  } else if (harnessId === "pi") {
    command = [
      bin,
      "--session-id",
      sessionId,
      ...(promptFile ? ["--append-system-prompt", promptFile] : []),
      "-e",
      pluginPaths!.piExtensionPath,
      ...(initialPrompt ? ["--", initialPrompt] : []),
    ];
  } else if (harnessId === "opencode") {
    command = [
      bin,
      ...(addOpencodeStandalone ? ["--standalone"] : []),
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
    CLIP_SOCKET_PATH: socketPath(opts.stateDir),
  };
  if (opts.eventNonce) env.CLIP_SPAWN_NONCE = opts.eventNonce;
  if (opts.contextFile) env.CLIP_CONTEXT_FILE = opts.contextFile;
  if (promptFile) env.CLIP_PROMPT_FILE = promptFile;
  if (opencodeV2 && pluginPaths && !userOpenCodeConfig) {
    env.OPENCODE_CONFIG = pluginPaths.opencodeConfigPath;
  }

  return { harnessId, command, env };
}

const OPENCODE_PROBE_TIMEOUT_MS = 2000;
const opencodeCapabilityCache = new Map<string, boolean>();

/** Test helper: forget cached OpenCode capability probes. */
export function resetOpenCodeCapabilityCache(): void {
  opencodeCapabilityCache.clear();
}

function resolveExecutable(bin: string, shellEnv: Record<string, string>): string | null {
  if (bin.includes("/")) return path.isAbsolute(bin) ? bin : path.resolve(bin);
  const pathEnv = shellEnv.PATH ?? process.env.PATH ?? "/usr/bin:/bin";
  return Bun.which(bin, { PATH: pathEnv });
}

function probeOpenCodeStandalone(
  executable: string,
  shellEnv: Record<string, string>,
): boolean {
  let cacheKey: string;
  try {
    const realPath = fs.realpathSync(executable);
    const stat = fs.statSync(realPath);
    cacheKey = `${realPath}\0${stat.mtimeMs}\0${stat.size}`;
  } catch {
    return false;
  }
  const cached = opencodeCapabilityCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const proc = (() => {
    try {
      return Bun.spawnSync([executable, "--help"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: OPENCODE_PROBE_TIMEOUT_MS,
        env: { ...process.env, ...shellEnv, CLIP_SKIP_SHELL_ENV: "1" },
      });
    } catch {
      return null;
    }
  })();
  if (!proc) return false;

  const stdout = new TextDecoder().decode(proc.stdout);
  const stderr = new TextDecoder().decode(proc.stderr);
  const supported = `${stdout}\n${stderr}`.includes("--standalone");
  // Only cache a completed probe. Timeouts and spawn failures must be retried.
  if (proc.exitCode !== null && !proc.signalCode) {
    opencodeCapabilityCache.set(cacheKey, supported);
  }
  return supported;
}

/**
 * Probe whether an OpenCode binary accepts `--standalone` (OpenCode 2.x). Runs synchronously with
 * a 2s timeout so every harness spawns in the same turn as its attach, and caches by the binary's
 * real path, mtime, and size so replacement triggers a fresh probe.
 */
export function opencodeSupportsStandalone(
  bin: string,
  shellEnv: Record<string, string>,
): boolean {
  const executable = resolveExecutable(bin, shellEnv);
  if (!executable) return false;
  return probeOpenCodeStandalone(executable, shellEnv);
}

export function resolvePtyHarnessCommand(
  opts: ResolvePtyHarnessOptions,
): ResolvedPtyHarnessCommand {
  const target = resolveHarnessTarget(opts);
  let capability = opts.opencodeStandalone;
  if (target.harnessId === "opencode" && capability === undefined) {
    capability = opencodeSupportsStandalone(target.bin, opts.shellEnv);
  }
  return buildResolved(opts, target, capability);
}

export interface ResolveRestrictedPtyOptions extends ResolvePtyHarnessOptions {
  /** Existing session harness, when one exists for this task. */
  existingHarness?: string;
  existingSessionId?: string;
  /** Test/adapter injection into the launch policy. */
  modelLaunch?: HarnessLaunchOverrides;
}

export interface ResolvedRestrictedPtyHarnessCommand extends ResolvedPtyHarnessCommand {
  provider: string;
  model: string;
  modelSelector: string;
  guardPath?: string;
  droppedExtensions: DroppedExtension[];
}

/**
 * Build a policy-restricted PTY harness command. Throws ModelPolicyError (or any guard
 * failure) when a restricted launch is impossible; callers must surface that reason.
 */
export async function resolveRestrictedPtyHarnessCommand(
  opts: ResolveRestrictedPtyOptions,
): Promise<ResolvedRestrictedPtyHarnessCommand> {
  if (opts.modelLaunch?.testOnlyUnrestricted) {
    const legacy = resolvePtyHarnessCommand(opts);
    return {
      ...legacy,
      provider: "",
      model: "",
      modelSelector: "",
      droppedExtensions: [],
    };
  }
  const sessionKey = opts.sessionKey?.trim() || opts.taskId;
  const sessionIds: Record<string, string> = {
    omp: taskIdToUuid(sessionKey),
    pi: sessionKey.startsWith("clip-") ? sessionKey : keyToSessionId(sessionKey),
    opencode: taskIdToOpenCodeSessionId(sessionKey),
  };
  if (opts.existingHarness && opts.existingSessionId) {
    sessionIds[opts.existingHarness] = opts.existingSessionId;
  }
  const configArgs = readConfigFile(opts.stateDir)?.harnessArgs;
  const userArgs =
    Array.isArray(configArgs) && configArgs.every((a): a is string => typeof a === "string")
      ? [...configArgs]
      : undefined;
  const built = await buildRestrictedHarnessCommand({
    ...(opts.modelLaunch ?? {}),
    stateDir: opts.stateDir,
    env: opts.shellEnv,
    cwd: opts.cwd,
    existingHarness: opts.existingHarness,
    existingSessionId: opts.existingSessionId,
    sessionIds,
    promptFile: opts.promptFile,
    contextFile: opts.contextFile,
    initialPrompt: opts.initialPrompt,
    userArgs,
  });
  const clipBin = binDir(opts.stateDir);
  const currentPath = built.env.PATH ?? opts.shellEnv.PATH ?? process.env.PATH ?? "/usr/bin:/bin";
  const mergedPath = currentPath.split(path.delimiter).includes(clipBin)
    ? currentPath
    : `${clipBin}${path.delimiter}${currentPath}`;
  const env: Record<string, string> = {
    ...built.env,
    PATH: mergedPath,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    CLIP_STATE_DIR: opts.stateDir,
    CLIP_TASK_ID: opts.taskId,
    CLIP_SOCKET_PATH: socketPath(opts.stateDir),
  };
  if (opts.eventNonce) env.CLIP_SPAWN_NONCE = opts.eventNonce;
  if (opts.contextFile) env.CLIP_CONTEXT_FILE = opts.contextFile;
  if (opts.promptFile) env.CLIP_PROMPT_FILE = opts.promptFile;
  return {
    harnessId: built.harnessId,
    command: built.command,
    env,
    provider: built.provider,
    model: built.model,
    modelSelector: built.selector,
    guardPath: built.prepared.guardPath,
    droppedExtensions: built.prepared.extensions.dropped,
  };
}
