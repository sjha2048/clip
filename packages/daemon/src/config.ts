import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_HARNESS, DEFAULT_REPO_ROOTS, HARNESS_PRESETS } from "@clip/shared";
import type { AcpAgent } from "./acp.ts";
import { configPath, ensureDir } from "./paths.ts";

export { DEFAULT_REPO_ROOTS };

export interface RepoMatchConfig {
  repoRoots?: string[];
  repoOverrides?: Record<string, string>;
}

export interface HarnessConfig {
  id: string;
  label: string;
  /** Alias for id kept for compatibility. */
  name: string;
  command: string;
  args: string[];
}

export interface HarnessCatalog {
  defaultHarness: string;
  harnesses: HarnessConfig[];
}

export interface ConfiguredAgent extends AcpAgent {
  /** Arguments that open one session in a terminal; `{sessionId}` is replaced with the session ID. */
  resume?: string[];
}

export interface CustomHarnessEntry {
  id?: string;
  name?: string;
  label?: string;
  command?: string;
  args?: string[];
}

export interface ClipUserConfig {
  harness: string;
  model?: string;
  harnessCommand?: string;
  harnessArgs?: string[];
  repoRoots: string[];
}

export interface ClipConfigFile {
  defaultHarness?: string;
  harness?: string | CustomHarnessEntry;
  model?: string;
  approvedProviders?: unknown;
  harnessCommand?: string;
  harnessArgs?: string[];
  harnesses?: CustomHarnessEntry[];
  repoRoots?: string[];
  repoOverrides?: Record<string, string>;
  /** Names or paths of global harness extensions Clip may load. Empty loads none. */
  allowedExtensions?: string[];
  /** "terminal" runs background tasks in a terminal that `clip attach` can join. */
  runMode?: "background" | "terminal";
  /** Commands that speak the Agent Client Protocol, by agent id. */
  agents?: unknown;
  [key: string]: unknown;
}

/** Thrown when config.json cannot be read or parsed; saving must not overwrite it. */
export class ConfigFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigFileError";
  }
}

export interface ConfigFileState {
  config: ClipConfigFile | null;
  /** Set when config.json exists but is unreadable or unparseable. */
  error?: string;
}

export function loadRunMode(stateDir: string): "rpc" | "pty" {
  return readConfigFile(stateDir)?.runMode === "terminal" ? "pty" : "rpc";
}

export function loadAllowedExtensions(stateDir: string): string[] {
  const cfg = readConfigFile(stateDir);
  if (!Array.isArray(cfg?.allowedExtensions)) return [];
  return cfg.allowedExtensions
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim());
}

function expandHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

export function loadRepoConfig(stateDir: string): RepoMatchConfig {
  const cfg = readConfigFile(stateDir);
  if (!cfg) return {};

  const out: RepoMatchConfig = {};
  if (Array.isArray(cfg.repoRoots)) {
    const roots = cfg.repoRoots
      .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
      .map((r) => expandHome(r.trim()));
    if (roots.length > 0) out.repoRoots = roots;
  }
  if (cfg.repoOverrides && typeof cfg.repoOverrides === "object") {
    const overrides: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.repoOverrides)) {
      if (typeof v === "string" && v.trim().length > 0) {
        overrides[k.trim().toLowerCase()] = expandHome(v.trim());
      }
    }
    if (Object.keys(overrides).length > 0) out.repoOverrides = overrides;
  }
  return out;
}

export function readConfigFileState(stateDir: string): ConfigFileState {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath(stateDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { config: null };
    const detail = error instanceof Error ? error.message : String(error);
    return {
      config: null,
      error: `config.json could not be read (${detail}); refusing to treat it as empty.`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        config: null,
        error: "config.json must contain a JSON object; refusing to treat it as empty.",
      };
    }
    return { config: parsed as ClipConfigFile };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      config: null,
      error: `config.json is not valid JSON (${detail}); refusing to treat it as empty.`,
    };
  }
}

export function readConfigFile(stateDir: string): ClipConfigFile | null {
  return readConfigFileState(stateDir).config;
}

export function readUserConfig(stateDir: string): ClipUserConfig {
  const state = readConfigFileState(stateDir);
  if (state.error) throw new ConfigFileError(state.error);
  const cfg = state.config;
  let harness: string = DEFAULT_HARNESS.name;
  if (typeof cfg?.harness === "string" && cfg.harness.trim().length > 0) {
    harness = cfg.harness.trim();
  } else if (cfg?.harness && typeof cfg.harness === "object") {
    harness = cfg.harness.id || cfg.harness.name || DEFAULT_HARNESS.name;
  } else if (typeof cfg?.defaultHarness === "string" && cfg.defaultHarness.trim().length > 0) {
    harness = cfg.defaultHarness.trim();
  }

  const harnessCommand =
    typeof cfg?.harnessCommand === "string" && cfg.harnessCommand.trim().length > 0
      ? cfg.harnessCommand.trim()
      : undefined;

  const harnessArgs =
    Array.isArray(cfg?.harnessArgs) && cfg.harnessArgs.every((a): a is string => typeof a === "string")
      ? [...cfg.harnessArgs]
      : undefined;

  const model =
    typeof cfg?.model === "string" && cfg.model.trim().length > 0 ? cfg.model.trim() : undefined;

  const configuredRoots = Array.isArray(cfg?.repoRoots)
    ? cfg.repoRoots
        .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        .map((r) => r.trim())
    : [];
  const repoRoots = configuredRoots.length > 0 ? configuredRoots : [...DEFAULT_REPO_ROOTS];

  return {
    harness,
    ...(model ? { model } : {}),
    ...(harnessCommand ? { harnessCommand } : {}),
    ...(harnessArgs ? { harnessArgs } : {}),
    repoRoots,
  };
}

export function writeUserConfig(
  stateDir: string,
  patch: Partial<ClipUserConfig>,
): ClipUserConfig {
  const state = readConfigFileState(stateDir);
  if (state.error) throw new ConfigFileError(state.error);
  const existing = state.config ?? {};
  const next: ClipConfigFile = { ...existing };

  if (patch.harness !== undefined) {
    next.harness = patch.harness.trim() || DEFAULT_HARNESS.name;
  }
  if (patch.model !== undefined) {
    const trimmed = patch.model.trim();
    if (trimmed.length > 0) {
      next.model = trimmed;
    } else {
      delete next.model;
    }
  }
  if (patch.harnessCommand !== undefined) {
    const trimmed = patch.harnessCommand.trim();
    if (trimmed.length > 0) {
      next.harnessCommand = trimmed;
    } else {
      delete next.harnessCommand;
    }
  }
  if (patch.harnessArgs !== undefined) {
    next.harnessArgs = [...patch.harnessArgs];
  }
  if (patch.repoRoots !== undefined) {
    next.repoRoots = patch.repoRoots
      .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
      .map((r) => r.trim());
  }

  ensureDir(stateDir);
  fs.writeFileSync(configPath(stateDir), `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return readUserConfig(stateDir);
}

function resolveCommand(command: string, shellEnv: Record<string, string>): string {
  if (command === "{shell}") {
    return shellEnv.SHELL || "/bin/zsh";
  }
  return command;
}

function isCommandAvailable(command: string, shellEnv: Record<string, string>): boolean {
  const resolved = resolveCommand(command, shellEnv);
  if (path.isAbsolute(resolved)) {
    try {
      fs.accessSync(resolved, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return Bun.which(resolved, { PATH: shellEnv.PATH ?? process.env.PATH }) !== null;
}

function normalizeCustomEntry(entry: CustomHarnessEntry, fallback?: HarnessConfig): HarnessConfig | null {
  const id =
    typeof entry.id === "string" && entry.id.length > 0
      ? entry.id
      : typeof entry.name === "string" && entry.name.length > 0
        ? entry.name
        : fallback?.id;
  const command =
    typeof entry.command === "string" && entry.command.length > 0
      ? entry.command
      : fallback?.command;
  if (!id || !command) return null;

  const label =
    typeof entry.label === "string" && entry.label.length > 0
      ? entry.label
      : typeof entry.name === "string" && entry.name.length > 0
        ? entry.name
        : id;
  const args =
    Array.isArray(entry.args) && entry.args.every((a): a is string => typeof a === "string")
      ? [...entry.args]
      : fallback
        ? [...fallback.args]
        : [];

  return { id, label, name: id, command, args };
}

export function loadHarnessCatalog(
  stateDir: string,
  shellEnv: Record<string, string> = resolveShellEnv(),
): HarnessCatalog {
  const byId = new Map<string, HarnessConfig>();
  const explicitIds = new Set<string>();

  for (const preset of HARNESS_PRESETS) {
    byId.set(preset.id, {
      id: preset.id,
      label: preset.label,
      name: preset.id,
      command: resolveCommand(preset.command, shellEnv),
      args: [...preset.args],
    });
  }

  let defaultId: string = DEFAULT_HARNESS.name;
  const cfg = readConfigFile(stateDir);

  if (cfg?.harnesses && Array.isArray(cfg.harnesses)) {
    for (const rawEntry of cfg.harnesses) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const existing =
        typeof rawEntry.id === "string" ? byId.get(rawEntry.id) : undefined;
      const normalized = normalizeCustomEntry(rawEntry, existing);
      if (normalized) {
        normalized.command = resolveCommand(normalized.command, shellEnv);
        byId.set(normalized.id, normalized);
        explicitIds.add(normalized.id);
      }
    }
  }

  const hasStringHarness = typeof cfg?.harness === "string" && cfg.harness.trim().length > 0;
  if (hasStringHarness) {
    const id = (cfg!.harness as string).trim();
    defaultId = id;
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        label: id,
        name: id,
        command: resolveCommand(id, shellEnv),
        args: [],
      });
    }
    explicitIds.add(id);
  } else if (cfg?.harness && typeof cfg.harness === "object") {
    const fallback: HarnessConfig = {
      id: DEFAULT_HARNESS.name,
      label: DEFAULT_HARNESS.name,
      name: DEFAULT_HARNESS.name,
      command: DEFAULT_HARNESS.command,
      args: [...DEFAULT_HARNESS.args],
    };
    const legacy = normalizeCustomEntry(cfg.harness, fallback);
    if (legacy) {
      legacy.command = resolveCommand(legacy.command, shellEnv);
      byId.set(legacy.id, legacy);
      explicitIds.add(legacy.id);
      defaultId = legacy.id;
    }
  }

  if (!hasStringHarness && typeof cfg?.defaultHarness === "string" && byId.has(cfg.defaultHarness)) {
    defaultId = cfg.defaultHarness;
  }

  const commandOverride =
    typeof cfg?.harnessCommand === "string" && cfg.harnessCommand.trim().length > 0
      ? resolveCommand(cfg.harnessCommand.trim(), shellEnv)
      : undefined;
  const argsOverride =
    Array.isArray(cfg?.harnessArgs) && cfg.harnessArgs.every((a): a is string => typeof a === "string")
      ? [...cfg.harnessArgs]
      : undefined;

  if (commandOverride || argsOverride) {
    const current = byId.get(defaultId);
    if (current) {
      byId.set(defaultId, {
        ...current,
        command: commandOverride ?? current.command,
        args: argsOverride ?? current.args,
      });
      explicitIds.add(defaultId);
    }
  }

  const available: HarnessConfig[] = [];
  for (const entry of byId.values()) {
    if (explicitIds.has(entry.id) || isCommandAvailable(entry.command, shellEnv)) {
      available.push(entry);
    }
  }

  // Ensure defaultHarness is always present and valid.
  if (!available.some((h) => h.id === defaultId)) {
    const fallback = available[0] ?? byId.get(defaultId);
    if (fallback) {
      if (!available.includes(fallback)) available.unshift(fallback);
      defaultId = fallback.id;
    }
  }

  return { defaultHarness: defaultId, harnesses: available };
}

/** Agents Clip knows without any config. An entry in config.json replaces the one for its id. */
const DEFAULT_ACP_AGENTS: Record<string, unknown> = {
  omp: { command: "omp", args: ["acp"], resume: ["--resume", "{sessionId}"] },
};

export function loadAcpAgent(stateDir: string, id: string): ConfiguredAgent {
  const state = readConfigFileState(stateDir);
  if (state.error) throw new ConfigFileError(state.error);
  const agents = state.config?.agents ?? {};
  if (typeof agents !== "object" || Array.isArray(agents)) {
    throw new ConfigFileError('config.json "agents" must be an object.');
  }
  const table = Object.hasOwn(agents, id) ? (agents as Record<string, unknown>) : DEFAULT_ACP_AGENTS;
  if (!Object.hasOwn(table, id)) {
    throw new Error(`Unknown agent "${id}". Add it under "agents" in config.json.`);
  }
  const { command, args = [], resume } = (table[id] ?? {}) as {
    command?: unknown;
    args?: unknown;
    resume?: unknown;
  };
  if (
    typeof command !== "string" ||
    !command.trim() ||
    !Array.isArray(args) ||
    !args.every((a): a is string => typeof a === "string")
  ) {
    throw new ConfigFileError(`config.json agents.${id} needs a "command" string and an optional "args" list of strings.`);
  }
  if (resume !== undefined && (!Array.isArray(resume) || !resume.every((a): a is string => typeof a === "string"))) {
    throw new ConfigFileError(`config.json agents.${id} "resume" must be a list of strings.`);
  }
  return resume === undefined
    ? { id, command, args: [...args] }
    : { id, command, args: [...args], resume: [...resume] };
}

let cachedShellEnv: Record<string, string> | null = null;

function cleanProcessEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

export function resolveShellEnv(): Record<string, string> {
  if (process.env.CLIP_SKIP_SHELL_ENV === "1") {
    return cleanProcessEnv();
  }
  if (cachedShellEnv) {
    return { ...cachedShellEnv };
  }

  const baseEnv = cleanProcessEnv();
  const shell = baseEnv.SHELL || "/bin/zsh";

  try {
    const res = Bun.spawnSync([shell, "-ilc", "env -0"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 3000,
    });

    if (res.exitCode === 0 && res.stdout && res.stdout.byteLength > 0) {
      const decoded = new TextDecoder("utf-8").decode(res.stdout);
      const probed: Record<string, string> = {};
      for (const entry of decoded.split("\0")) {
        if (entry.length === 0) continue;
        const eq = entry.indexOf("=");
        if (eq > 0) {
          probed[entry.slice(0, eq)] = entry.slice(eq + 1);
        }
      }
      // Login shell env wins over Chrome's minimal PATH/env, while preserving
      // any explicit CLIP_* overrides passed in process.env.
      const merged: Record<string, string> = { ...baseEnv, ...probed };
      for (const [k, v] of Object.entries(baseEnv)) {
        if (k.startsWith("CLIP_")) {
          merged[k] = v;
        }
      }
      cachedShellEnv = merged;
      return { ...merged };
    }
  } catch {
    // Fall back to current process.env if shell probing fails or times out.
  }

  cachedShellEnv = baseEnv;
  return { ...baseEnv };
}


/** Persist the saved harness/model choice without touching unrelated config keys. */
export function writeModelChoice(
  stateDir: string,
  patch: { harness?: string | null; model?: string | null },
): void {
  const state = readConfigFileState(stateDir);
  if (state.error) throw new ConfigFileError(state.error);
  const existing = state.config ?? {};
  const next: ClipConfigFile = { ...existing };
  if (patch.harness !== undefined) {
    const trimmed = patch.harness?.trim() ?? "";
    if (trimmed.length > 0) next.harness = trimmed;
    else delete next.harness;
  }
  if (patch.model !== undefined) {
    const trimmed = patch.model?.trim() ?? "";
    if (trimmed.length > 0) next.model = trimmed;
    else delete next.model;
  }
  ensureDir(stateDir);
  fs.writeFileSync(configPath(stateDir), `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

/** Raw saved harness choice, without defaulting to a harness the user never saved. */
export function readSavedHarnessChoice(stateDir: string): string | undefined {
  const cfg = readConfigFile(stateDir);
  if (!cfg) return undefined;
  if (typeof cfg.harness === "string" && cfg.harness.trim().length > 0) return cfg.harness.trim();
  if (cfg.harness && typeof cfg.harness === "object") {
    const object = cfg.harness as CustomHarnessEntry;
    const id = object.id || object.name;
    return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
  }
  if (typeof cfg.defaultHarness === "string" && cfg.defaultHarness.trim().length > 0) {
    return cfg.defaultHarness.trim();
  }
  return undefined;
}

export function readSavedModelChoice(stateDir: string): string | undefined {
  const model = readConfigFile(stateDir)?.model;
  return typeof model === "string" && model.trim().length > 0 ? model.trim() : undefined;
}
