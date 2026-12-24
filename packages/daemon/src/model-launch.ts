import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApprovedProvider, DroppedExtension } from "@clip/shared";
import { loadAllowedExtensions, readConfigFile } from "./config.ts";
import {
  DEFAULT_APPROVED_PROVIDERS,
  HARNESS_PICK_ORDER,
  ModelPolicyError,
  harnessExecutable,
  listModels,
  readApprovedProviders,
  resolveModelSelection,
  restrictedHarnessEnv,
  sanitizeProviderEnv,
  validateHarnessArgs,
  type ModelPolicyOptions,
  type ModelSelection,
} from "./model-policy.ts";
import { guardHash, requireVerifiedGuard, writeGuard, type GuardHarness } from "./model-guard.ts";
import { ensureHarnessPlugins } from "./harness/plugins.ts";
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
  opencodeConfig?: string;
  /** Clip's lifecycle extension passed to OMP or Pi alongside the guard. */
  lifecycleExtension?: string;
}

export type HarnessLaunchOverrides = Partial<
  Omit<BuildHarnessCommandOptions, "stateDir" | "env" | "cwd" | "sessionIds">
>;

export interface PrepareModelLaunchOptions extends ModelPolicyOptions {
  /** Existing session harness: keeps the harness instead of using the saved choice. */
  existingHarness?: string;
  existingSessionId?: string;
  /** Candidate session ids for each harness, used to read an existing session's last model. */
  sessionIds?: Record<string, string | undefined>;
  cwd?: string;
  /** Executable used for the guard probe; defaults to resolving the harness on PATH. */
  executableOverride?: string;
  /** Overrides global extension discovery, for tests. */
  extensionsOverride?: ExtensionDiscovery;
  /** Overrides the guard probe, for adapter-level tests. */
  verifyGuardOverride?: (opts: Parameters<typeof requireVerifiedGuard>[0]) => Promise<{
    ok?: boolean;
    path?: string;
    hash?: string;
    error?: string;
  }>;
  /** Replaces the generated guard source before probing, for broken-guard tests. */
  guardSourceOverride?: string;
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

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function guardExtensionsArgs(guardPath: string, lifecycleExtension: string, globals: string[]): string[] {
  // The guard is listed first, then Clip's lifecycle extension, then allowlisted user extensions.
  return ["-e", guardPath, "-e", lifecycleExtension, ...globals.flatMap((entry) => ["-e", entry])];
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
    ...(opts.executableOverride ? { executableOverride: opts.executableOverride } : {}),
    ...(opts.commandPrefix ? { commandPrefix: opts.commandPrefix } : {}),
    existing:
      opts.existingHarness || opts.existingSessionId || opts.sessionIds
        ? {
            ...(opts.existingHarness ? { harness: opts.existingHarness } : {}),
            ...(opts.existingSessionId ? { sessionId: opts.existingSessionId } : {}),
            ...(opts.sessionIds ? { sessionIds: opts.sessionIds } : {}),
            cwd: opts.cwd,
          }
        : undefined,
    forceList: false,
  });
  const harness = selection.harness;
  const launchBaseEnv = sanitizeProviderEnv(baseEnv, selection.approvedProviders);
  const explicitProgram =
    opts.executableOverride ?? (opts.commandPrefix?.length === 1 ? opts.commandPrefix[0] : undefined);
  if (harness === "opencode") {
    const executable = explicitProgram ?? harnessExecutable("opencode", launchBaseEnv);
    if (!executable) throw new ModelPolicyError("OpenCode is not installed.");
    const plugins = ensureHarnessPlugins(opts.stateDir);
    const env = openCodeLaunchEnv(launchBaseEnv, selection.approvedProviders, selection.selector);
    if (!env.OPENCODE_CONFIG || env.OPENCODE_CONFIG.trim().length === 0) {
      env.OPENCODE_CONFIG = plugins.opencodeConfigPath;
    }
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
  const extensions =
    opts.extensionsOverride ??
    discoverGlobalExtensions(harness, baseEnv, loadAllowedExtensions(opts.stateDir));
  const plugins = ensureHarnessPlugins(opts.stateDir);
  const lifecycleExtension =
    harness === "omp" ? plugins.ompExtensionPath : plugins.piExtensionPath;
  const guard = writeGuard(opts.stateDir, { harness: guardHarness, providers: selection.approvedProviders });
  const executable = explicitProgram ?? harnessExecutable(harness, launchBaseEnv);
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
    lifecycleExtension,
    expectSelector: selection.selector,
    ...(ompOverlay ? { ompConfigPath: ompOverlay } : {}),
    ...(opts.guardSourceOverride ? { sourceOverride: opts.guardSourceOverride } : {}),
  };
  const verified: { ok?: boolean; path?: string; hash?: string; error?: string } = opts.verifyGuardOverride
    ? await opts.verifyGuardOverride(probeOpts)
    : { ...(await requireVerifiedGuard(probeOpts)), ok: true };
  if (verified.ok === false) {
    throw new ModelPolicyError(`Model guard self-test failed: ${verified.error ?? "unknown error"}`);
  }

  let args: string[];
  const guardPath = verified.path ?? guard.path;
  if (harness === "omp") {
    const overlay = ompOverlay ?? writeOmpPolicy(opts.stateDir, selection, selection.approvedProviders, launchBaseEnv);
    args = [
      "--config",
      overlay,
      "--no-extensions",
      ...guardExtensionsArgs(guardPath, lifecycleExtension, extensions.loaded),
      "--offline",
      "--no-judge",
      "--no-spotlight",
      "--model",
      selection.selector,
    ];
  } else {
    const patterns = unique(selection.approvedProviders.map((provider) => `${provider.id}/*`)).join(",");
    args = [
      "--no-extensions",
      ...guardExtensionsArgs(guardPath, lifecycleExtension, extensions.loaded),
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
    lifecycleExtension,
  };
}

/** Additional guard env for adapters that construct env separately. */
export function applyPreparedEnv(base: Record<string, string | undefined>, prepared: PreparedModelLaunch): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) out[key] = value;
  for (const key of [
    "PI_CONFIG_FILES",
    "OMP_PROFILE",
    "PI_PROFILE",
    "PI_SMOL_MODEL",
    "PI_SLOW_MODEL",
    "PI_PLAN_MODEL",
    "PI_CODING_AGENT_DIR",
  ]) {
    delete out[key];
  }
  return { ...out, ...prepared.env };
}


export interface BuildHarnessCommandOptions extends PrepareModelLaunchOptions {
  /** Session ids per harness; the selected harness's entry is used for --session-id/--session. */
  sessionIds: Record<string, string | undefined>;
  promptFile?: string;
  contextFile?: string;
  initialPrompt?: string;
  /** Argv prefix for adapters with an explicit executable (e.g. [node, script]). */
  commandPrefix?: string[];
  /** Harness-specific flags inserted before session flags (e.g. --mode rpc, --standalone). */
  baseArgs?: string[];
  /** Overrides the generated --session-id/--session pair (e.g. --session <path>). */
  sessionArgs?: string[];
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

/** Build the full restricted command line for OMP or Pi. */
export async function buildRestrictedHarnessCommand(
  opts: BuildHarnessCommandOptions,
): Promise<PreparedHarnessCommand> {
  if (opts.testOnlyUnrestricted) {
    const harness = opts.existingHarness ?? "pi";
    const sessionId = opts.sessionIds[harness] ?? opts.sessionIds["pi"] ?? opts.sessionIds["omp"] ?? "";
    const binary = opts.commandPrefix?.[0] ?? opts.executableOverride ?? harness;
    const prefix = opts.commandPrefix ? [...opts.commandPrefix] : [binary];
    const sessionArgs =
      opts.sessionArgs ??
      (harness === "opencode" ? ["--session", sessionId] : ["--session-id", sessionId]);
    const systemArgs = opts.promptFile ? ["--append-system-prompt", opts.promptFile] : [];
    const appendedPrompt = opts.initialPrompt ? ["--", opts.initialPrompt] : [];
    const selection: ModelSelection = {
      harness,
      provider: "",
      model: "",
      selector: "",
      approvedProviders: [],
      installedHarnesses: [],
      saved: {},
      models: [],
    };
    return {
      prepared: {
        selection,
        harness,
        args: [],
        env: { ...(opts.env ?? {}) },
        extensions: { loaded: [], dropped: [] },
      },
      harnessId: harness,
      provider: "",
      model: "",
      selector: "",
      command: [...prefix, ...(opts.baseArgs ?? []), ...sessionArgs, ...systemArgs, ...(opts.userArgs ?? []), ...appendedPrompt],
      env: { ...(opts.env ?? {}) },
    };
  }
  validateHarnessArgs(opts.userArgs);
  const prepared = await prepareModelLaunch(opts);
  const harness = prepared.harness;
  const sessionId: string = opts.sessionIds[harness] ?? "";
  if (!sessionId) throw new ModelPolicyError(`No session id was provided for ${harness}.`);
  const binary = opts.commandPrefix?.[0] ?? opts.executableOverride ?? harnessExecutable(harness, prepared.env);
  if (!binary) throw new ModelPolicyError(`${harness} is not installed.`);
  const prefix = opts.commandPrefix ? [...opts.commandPrefix] : [binary];
  const appendedPrompt = harness === "omp" || harness === "pi" ? (opts.initialPrompt ? ["--", opts.initialPrompt] : []) : [];
  const sessionArgs =
    opts.sessionArgs ??
    (harness === "omp" || harness === "pi"
      ? ["--session-id", sessionId]
      : ["--session", sessionId]);
  if (harness === "opencode") {
    const openCodeBinary = opts.commandPrefix?.[0] ?? opts.executableOverride ?? harnessExecutable("opencode", prepared.env);
    if (!openCodeBinary) throw new ModelPolicyError("OpenCode is not installed.");
    const binaryParts: string[] = opts.commandPrefix ? [...opts.commandPrefix] : [openCodeBinary];
    const prompt: string | undefined = opts.initialPrompt?.trim()
      ? opts.contextFile
        ? `${opts.initialPrompt.trim()}\n\n(Page context: ${opts.contextFile})`
        : opts.initialPrompt.trim()
      : undefined;
    if (!opts.cwd) throw new ModelPolicyError("A working directory is required for OpenCode.");
    const openCodeCommand: string[] = [...binaryParts, "--standalone", "--session", sessionId];
    if (prompt !== undefined) openCodeCommand.push("--prompt", prompt);
    openCodeCommand.push(opts.cwd);
    return {
      prepared,
      harnessId: harness,
      provider: prepared.selection.provider,
      model: prepared.selection.model,
      selector: prepared.selection.selector,
      command: openCodeCommand,
      env: prepared.env,
    };
  }
  const systemArgs = opts.promptFile ? ["--append-system-prompt", opts.promptFile] : [];
  const userArgs = opts.userArgs ?? [];
  if (harness === "omp" || harness === "pi") {
    return {
      prepared,
      harnessId: harness,
      provider: prepared.selection.provider,
      model: prepared.selection.model,
      selector: prepared.selection.selector,
      command: [
        ...prefix,
        ...(opts.baseArgs ?? []),
        ...sessionArgs,
        ...systemArgs,
        ...prepared.args,
        ...userArgs,
        ...appendedPrompt,
      ],
      env: prepared.env,
    };
  }
  throw new ModelPolicyError(`Harness "${harness}" is not supported.`);
}
