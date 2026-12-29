import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpAgent } from "./acp.ts";
import { configPath, ensureDir } from "./paths.ts";

export interface RepoMatchConfig {
  repoRoots?: string[];
  repoOverrides?: Record<string, string>;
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


/** Reads the login shell again: a program installed since then may be in a new folder on its PATH. */
export function refreshShellPath(env: Record<string, string>): void {
  cachedShellEnv = null;
  const fresh = resolveShellEnv().PATH ?? "";
  // Added to what was there, so that a shell that fails to answer loses nothing.
  env.PATH = [...new Set([...fresh.split(path.delimiter), ...(env.PATH ?? "").split(path.delimiter)])]
    .filter(Boolean)
    .join(path.delimiter);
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
