import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApprovedProvider, DroppedExtension } from "@clip/shared";
import { loadAllowedExtensions } from "./config.ts";
import {
  ModelPolicyError,
  harnessExecutable,
  resolveModelSelection,
  restrictedHarnessEnv,
  sanitizeProviderEnv,
  validateHarnessArgs,
  type ModelPolicyOptions,
  type ModelSelection,
} from "./model-policy.ts";
import { requireVerifiedGuard, writeGuard, type GuardHarness } from "./model-guard.ts";
import { OMP_KNOWN_UNMANAGED_PROVIDERS, ompConfiguredProviderIds } from "./omp-config.ts";
import {
  openCodeConfigSignature,
  openCodeLaunchEnv,
  preflightOpenCode,
} from "./opencode-policy.ts";

export interface ExtensionDiscovery {
  loaded: string[];
  dropped: DroppedExtension[];
}

export interface PreparedModelLaunch {
  selection: ModelSelection;
  harness: string;
  /** Flags Clip adds to the harness command line. */
  args: string[];
  /** Environment after clearing inherited redirects and applying model-policy settings. */
  env: Record<string, string>;
  extensions: ExtensionDiscovery;
  guardPath?: string;
  guardHash?: string;
}

export type HarnessLaunchOverrides = Partial<
  Omit<BuildHarnessCommandOptions, "stateDir" | "env" | "cwd" | "sessionIds">
>;

export interface PrepareModelLaunchOptions extends ModelPolicyOptions {
  /** Existing session harness: keeps the harness instead of using the saved choice. */
  existingHarness?: string;
  /** Candidate session ids for each harness, used to read an existing session's last model. */
  sessionIds?: Record<string, string | undefined>;
  cwd?: string;
  /** Executable used for the guard probe; defaults to resolving the harness on PATH. */
  executableOverride?: string;
  /** Overrides the guard probe, for adapter-level tests. */
  verifyGuardOverride?: (opts: Parameters<typeof requireVerifiedGuard>[0]) => Promise<{
    ok?: boolean;
    path?: string;
    hash?: string;
    error?: string;
  }>;
  /**
   * Explicit programmatic bypass for legacy unit tests that use shell-script stand-in
   * harnesses. Never read from config or environment; production paths leave it unset.
   */
  testOnlyUnrestricted?: boolean;
}

function homeOf(env: Record<string, string>): string {
  return env.HOME && env.HOME.length > 0 ? env.HOME : os.homedir();
}

function fileExists(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readJsonFile(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function extensionEntriesFromPath(target: string): { entries: string[]; name: string } {
  const name = path.basename(target);
  let st: fs.Stats;
  try {
    st = fs.statSync(target);
  } catch {
    return { entries: [], name };
  }
  if (st.isFile()) return { entries: [target], name };
  if (!st.isDirectory()) return { entries: [], name };
  const pkg = readJsonFile(path.join(target, "package.json"));
  const pkgName = typeof pkg?.name === "string" ? pkg.name : name;
  const declared: string[] = [];
  const pi = pkg?.pi as Record<string, unknown> | undefined;
  const ext = (pi?.extensions ?? pkg?.extensions) as unknown;
  if (Array.isArray(ext)) {
    for (const item of ext) {
      if (typeof item === "string" && item.length > 0) declared.push(path.resolve(target, item));
    }
  }
  if (declared.length > 0) return { entries: declared.filter(fileExists), name: pkgName };
  for (const candidate of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
    const full = path.join(target, candidate);
    if (fileExists(full)) return { entries: [full], name: pkgName };
  }
  if (typeof pkg?.main === "string") {
    const main = path.resolve(target, pkg.main);
    if (fileExists(main)) return { entries: [main], name: pkgName };
  }
  return { entries: [], name: pkgName };
}

function readYamlStringList(file: string, key: string): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = new RegExp(`^${key}\\s*:\\s*(.*)$`).exec(line);
    if (!match) continue;
    const inline = match[1]!.trim();
    if (inline.startsWith("[") && inline.endsWith("]")) {
      try {
        const parsed = JSON.parse(inline) as unknown;
        if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
      } catch {
        return inline
          .slice(1, -1)
          .split(",")
          .map((v) => v.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean);
      }
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (/^\S/.test(next) && !next.trim().startsWith("-")) break;
      const item = /^\s*-\s*(.+?)\s*$/.exec(next);
      if (item) out.push(item[1]!.replace(/^["']|["']$/g, ""));
    }
    return out;
  }
  return out;
}

interface ExtensionAllowlist {
  names: Set<string>;
  paths: Set<string>;
}

function normalizeExtensionAllowlist(entries: readonly string[], home: string): ExtensionAllowlist {
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    names.add(entry);
    if (entry === "~" || entry.startsWith("~/") || path.isAbsolute(entry)) {
      const expanded = entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry;
      paths.add(path.resolve(expanded));
    }
  }
  return { names, paths };
}

function extensionAllowed(
  allowed: ExtensionAllowlist,
  target: string,
  entries: readonly string[],
  name: string,
  label?: string,
): boolean {
  if (allowed.paths.has(target)) return true;
  for (const entry of entries) if (allowed.paths.has(path.resolve(entry))) return true;
  if (allowed.names.has(name)) return true;
  if (label) {
    if (allowed.names.has(label)) return true;
    if (allowed.names.has(path.basename(label))) return true;
  }
  if (allowed.names.has(path.basename(target))) return true;
  for (const entry of entries) {
    const base = path.basename(entry);
    if (allowed.names.has(base)) return true;
    const ext = path.extname(base);
    if (ext && allowed.names.has(base.slice(0, -ext.length))) return true;
  }
  return false;
}

function notAllowedReason(name: string): string {
  return `not in allowedExtensions: add ${JSON.stringify(name)} or its path to config.json allowedExtensions to load`;
}

function pushCandidate(
  target: string,
  allowed: ExtensionAllowlist,
  out: { loaded: string[]; dropped: DroppedExtension[] },
  seen: Set<string>,
  label?: string,
): void {
  const resolvedTarget = path.resolve(target);
  const { entries, name } = extensionEntriesFromPath(resolvedTarget);
  if (entries.length === 0) {
    return;
  }
  const permitted = extensionAllowed(allowed, resolvedTarget, entries, name, label);
  for (const entry of entries) {
    const normalized = path.resolve(entry);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (permitted) {
      out.loaded.push(normalized);
    } else {
      out.dropped.push({ name, path: normalized, reason: notAllowedReason(name) });
    }
  }
}

/** Global extensions/packages only. Project-level directories are never scanned. */
export function discoverGlobalExtensions(
  harness: string,
  env: Record<string, string>,
  allowedExtensions: readonly string[] = [],
): ExtensionDiscovery {
  const home = homeOf(env);
  const allowed = normalizeExtensionAllowlist(allowedExtensions, home);
  const out: ExtensionDiscovery = { loaded: [], dropped: [] };
  const seen = new Set<string>();

  if (harness === "pi") {
    const agentDir = path.join(home, ".pi", "agent");
    const extDir = path.join(agentDir, "extensions");
    let names: string[] = [];
    try {
      names = fs.readdirSync(extDir).sort();
    } catch {
      names = [];
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      pushCandidate(path.join(extDir, name), allowed, out, seen, name);
    }

    const settings = readJsonFile(path.join(agentDir, "settings.json"));
    if (settings && Array.isArray(settings.extensions)) {
      for (const item of settings.extensions) {
        if (typeof item !== "string" || item.trim().length === 0) continue;
        const raw = item.trim();
        if (raw.startsWith("-") || raw.startsWith("+")) continue;
        const target = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : path.resolve(agentDir, raw);
        pushCandidate(target, allowed, out, seen, raw);
      }
    }
    if (settings && Array.isArray(settings.packages)) {
      for (const item of settings.packages) {
        if (typeof item !== "string" || item.trim().length === 0) continue;
        const raw = item.trim();
        if (raw.startsWith("npm:")) {
          const pkgName = raw.slice(4);
          const pkgDir = path.join(agentDir, "npm", "node_modules", pkgName);
          const pkg = readJsonFile(path.join(pkgDir, "package.json"));
          const name = typeof pkg?.name === "string" ? pkg.name : pkgName;
          pushCandidate(pkgDir, allowed, out, seen, name);
          continue;
        }
        if (raw.startsWith("git:") || raw.startsWith("http:") || raw.startsWith("https:")) {
          out.dropped.push({
            name: raw,
            path: raw,
            reason: "remote package sources are not loaded by the restricted launcher",
          });
          continue;
        }
        const target = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : path.resolve(agentDir, raw);
        pushCandidate(target, allowed, out, seen, raw);
      }
    }
  } else if (harness === "omp") {
    const agentDir = path.join(home, ".omp", "agent");
    const extDir = path.join(agentDir, "extensions");
    let names: string[] = [];
    try {
      names = fs.readdirSync(extDir).sort();
    } catch {
      names = [];
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      pushCandidate(path.join(extDir, name), allowed, out, seen, name);
    }
    for (const raw of readYamlStringList(path.join(agentDir, "config.yml"), "extensions")) {
      if (!raw.trim()) continue;
      const target = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : path.resolve(agentDir, raw);
      pushCandidate(target, allowed, out, seen, raw);
    }
  }
  return out;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function writeOmpPolicy(
  stateDir: string,
  selection: ModelSelection,
  providers: ApprovedProvider[],
  env: Record<string, string>,
): string {
  const approvedIds = new Set(providers.map((p) => p.id));
  const configured = ompConfiguredProviderIds(env);
  const disabled = [...new Set([...OMP_KNOWN_UNMANAGED_PROVIDERS, ...configured])].filter((id) => !approvedIds.has(id));
  const enabled = providers.map((p) => yamlString(`${p.id}/*`));
  const roleNames = [
    "default",
    "smol",
    "slow",
    "plan",
    "tiny",
    "vision",
    "memory",
    "task",
    "commit",
    "widget",
    "advisor",
    "judge",
  ];
  const lines = [
    "disabledProviders:",
    ...(disabled.length > 0 ? disabled.map((id) => `  - ${yamlString(id)}`) : ["  []"]),
    "enabledModels:",
    ...(enabled.length > 0 ? enabled.map((id) => `  - ${id}`) : ["  []"]),
    "models:",
    "  offline: true",
    "  noJudge: true",
    "  noSpotlight: true",
    "retry:",
    "  enabled: false",
    "  modelFallback: false",
    "task:",
    "  workerThreads: 0",
    "modelRoles:",
    ...roleNames.map((role) => `  ${role}: ${yamlString(selection.selector)}`),
  ];
  const dir = path.join(stateDir, "guards");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "omp-policy.yml");
  const next = `${lines.join("\n")}\n`;
  // Avoid changing mtime when the content is unchanged, so a running session's files are stable.
  try {
    if (fs.readFileSync(file, "utf8") === next) return file;
  } catch {
    // Not written yet.
  }
  fs.writeFileSync(file, next, { mode: 0o600 });
  return file;
}

interface OpenCodePreflightEntry {
  expiresAt: number;
  ok: boolean;
  error?: string;
}
const openCodePreflightCache = new Map<string, OpenCodePreflightEntry>();

function openCodePreflightKey(
  executable: string,
  env: Record<string, string>,
  providers: ApprovedProvider[],
  selector: string,
): string {
  let stat = "";
  try {
    const st = fs.statSync(executable);
    stat = `${st.size}:${st.mtimeMs}`;
  } catch {
    stat = "missing";
  }
  return [
    executable,
    stat,
    env.HOME ?? "",
    env.XDG_CONFIG_HOME ?? "",
    env.PATH ?? "",
    openCodeConfigSignature(env),
    providers.map((p) => `${p.id}:${p.hosts.join(",")}:${p.defaultModel ?? ""}`).join("|"),
    selector,
    env.OPENCODE_CONFIG ?? "",
    env.OPENCODE_CONFIG_DIR ?? "",
  ].join("\0");
}

async function openCodePreflightCached(
  executable: string,
  env: Record<string, string>,
  providers: ApprovedProvider[],
  selector: string,
): Promise<void> {
  const key = openCodePreflightKey(executable, env, providers, selector);
  const cached = openCodePreflightCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.ok) return;
    throw new ModelPolicyError(cached.error ?? "OpenCode preflight failed");
  }
  try {
    await preflightOpenCode(executable, env, providers, selector);
    openCodePreflightCache.set(key, { ok: true, expiresAt: Date.now() + 60_000 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    openCodePreflightCache.set(key, { ok: false, error: message, expiresAt: Date.now() + 5_000 });
    throw new ModelPolicyError(message);
  }
}

export function clearOpenCodePreflightCache(): void {
  openCodePreflightCache.clear();
}

/**
 * Build the exact model-restricted launch flags, environment and generated files. The guard is
 * self-tested with the real harness before returning; any failure throws ModelPolicyError.
 */
export async function prepareModelLaunch(opts: PrepareModelLaunchOptions): Promise<PreparedModelLaunch> {
  const baseEnv = restrictedHarnessEnv({ ...(opts.env ?? process.env) as Record<string, string> });
  const selection = await resolveModelSelection({
    stateDir: opts.stateDir,
    env: baseEnv,
    harnesses: opts.harnesses,
    listModels: opts.listModels,
    existing:
      opts.existingHarness || opts.sessionIds
        ? {
            ...(opts.existingHarness ? { harness: opts.existingHarness } : {}),
            ...(opts.sessionIds ? { sessionIds: opts.sessionIds } : {}),
          }
        : undefined,
  });
  const harness = selection.harness;
  const launchBaseEnv = sanitizeProviderEnv(baseEnv, selection.approvedProviders);
  if (harness === "opencode") {
    const executable = opts.executableOverride ?? harnessExecutable("opencode", launchBaseEnv);
    if (!executable) throw new ModelPolicyError("OpenCode is not installed.");
    const env = openCodeLaunchEnv(launchBaseEnv, selection.approvedProviders, selection.selector);
    await openCodePreflightCached(executable, env, selection.approvedProviders, selection.selector);
    return {
      selection,
      harness,
      args: [],
      env,
      extensions: { loaded: [], dropped: [] },
    };
  }
  if (harness !== "omp" && harness !== "pi") {
    throw new ModelPolicyError(`Harness "${harness}" is not supported by the model guard.`);
  }
  const guardHarness = harness as GuardHarness;
  const extensions = discoverGlobalExtensions(harness, baseEnv, loadAllowedExtensions(opts.stateDir));
  const guard = writeGuard(opts.stateDir, { harness: guardHarness, providers: selection.approvedProviders });
  const executable = opts.executableOverride ?? harnessExecutable(harness, launchBaseEnv);
  if (!executable) throw new ModelPolicyError(`${harness} is not installed.`);
  const env: Record<string, string> = { ...launchBaseEnv };
  if (harness === "pi") {
    env.PI_OFFLINE = "1";
    env.PI_SKIP_VERSION_CHECK = "1";
  }
  const ompOverlay = harness === "omp" ? writeOmpPolicy(opts.stateDir, selection, selection.approvedProviders, launchBaseEnv) : undefined;
  const probeOpts = {
    stateDir: opts.stateDir,
    harness: guardHarness,
    executable,
    env,
    globalExtensions: extensions.loaded,
    expectSelector: selection.selector,
    ...(ompOverlay ? { ompConfigPath: ompOverlay } : {}),
  };
  const verified: { ok?: boolean; path?: string; hash?: string; error?: string } = opts.verifyGuardOverride
    ? await opts.verifyGuardOverride(probeOpts)
    : { ...(await requireVerifiedGuard(probeOpts)), ok: true };
  if (verified.ok === false) {
    throw new ModelPolicyError(`Model guard self-test failed: ${verified.error ?? "unknown error"}`);
  }

  let args: string[];
  const guardPath = verified.path ?? guard.path;
  // The guard is listed first, then allowlisted user extensions.
  const extensionFlags = [guardPath, ...extensions.loaded].flatMap((entry) => ["-e", entry]);
  if (harness === "omp") {
    const overlay = ompOverlay ?? writeOmpPolicy(opts.stateDir, selection, selection.approvedProviders, launchBaseEnv);
    args = [
      "--config",
      overlay,
      "--no-extensions",
      ...extensionFlags,
      "--offline",
      "--no-judge",
      "--no-spotlight",
      "--model",
      selection.selector,
    ];
  } else {
    const patterns = selection.approvedProviders.map((provider) => `${provider.id}/*`).join(",");
    args = [
      "--no-extensions",
      ...extensionFlags,
      "--no-approve",
      "--model",
      selection.selector,
      ...(patterns ? ["--models", patterns] : []),
    ];
  }
  return {
    selection,
    harness,
    args,
    env,
    extensions,
    guardPath,
    guardHash: verified.hash ?? guard.hash,
  };
}

export interface BuildHarnessCommandOptions extends PrepareModelLaunchOptions {
  /** Session ids per harness; the selected harness's entry is used for --session-id/--session. */
  sessionIds: Record<string, string | undefined>;
  promptFile?: string;
  /** User harnessArgs from config.json (already validated for forbidden flags). */
  userArgs?: string[];
}

export interface PreparedHarnessCommand {
  prepared: PreparedModelLaunch;
  harnessId: string;
  provider: string;
  model: string;
  selector: string;
  command: string[];
  env: Record<string, string>;
}

/** Build the full restricted command line for OpenCode, OMP or Pi. */
export async function buildRestrictedHarnessCommand(
  opts: BuildHarnessCommandOptions,
): Promise<PreparedHarnessCommand> {
  validateHarnessArgs(opts.userArgs);
  const prepared = await prepareModelLaunch(opts);
  const harness = prepared.harness;
  const sessionId: string = opts.sessionIds[harness] ?? "";
  if (!sessionId) throw new ModelPolicyError(`No session id was provided for ${harness}.`);
  const binary = opts.executableOverride ?? harnessExecutable(harness, prepared.env);
  if (!binary) throw new ModelPolicyError(`${harness} is not installed.`);
  if (harness === "opencode") {
    if (!opts.cwd) throw new ModelPolicyError("A working directory is required for OpenCode.");
    return {
      prepared,
      harnessId: harness,
      provider: prepared.selection.provider,
      model: prepared.selection.model,
      selector: prepared.selection.selector,
      command: [binary, "--standalone", "--session", sessionId, opts.cwd],
      env: prepared.env,
    };
  }
  const systemArgs = opts.promptFile ? ["--append-system-prompt", opts.promptFile] : [];
  return {
    prepared,
    harnessId: harness,
    provider: prepared.selection.provider,
    model: prepared.selection.model,
    selector: prepared.selection.selector,
    command: [binary, "--session-id", sessionId, ...systemArgs, ...prepared.args, ...(opts.userArgs ?? [])],
    env: prepared.env,
  };
}
