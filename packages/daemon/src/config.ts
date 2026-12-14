import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_HARNESS, HARNESS_PRESETS } from "@clip/shared";
import { configPath } from "./paths.ts";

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

interface CustomHarnessEntry {
  id?: string;
  name?: string;
  label?: string;
  command?: string;
  args?: string[];
}

interface ClipConfigFile {
  defaultHarness?: string;
  harness?: CustomHarnessEntry;
  harnesses?: CustomHarnessEntry[];
  repoRoots?: string[];
  repoOverrides?: Record<string, string>;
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

function readConfigFile(stateDir: string): ClipConfigFile | null {
  try {
    const raw = fs.readFileSync(configPath(stateDir), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as ClipConfigFile) : null;
  } catch {
    return null;
  }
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

  if (cfg?.harness && typeof cfg.harness === "object") {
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

  if (typeof cfg?.defaultHarness === "string" && byId.has(cfg.defaultHarness)) {
    defaultId = cfg.defaultHarness;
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

export function loadHarnessConfig(stateDir: string): HarnessConfig {
  const catalog = loadHarnessCatalog(stateDir);
  return (
    catalog.harnesses.find((h) => h.id === catalog.defaultHarness) ??
    catalog.harnesses[0] ?? {
      id: DEFAULT_HARNESS.name,
      label: DEFAULT_HARNESS.name,
      name: DEFAULT_HARNESS.name,
      command: DEFAULT_HARNESS.command,
      args: [...DEFAULT_HARNESS.args],
    }
  );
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
