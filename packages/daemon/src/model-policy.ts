import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HARNESS_PRESETS,
  type ApprovedProvider,
  type DroppedExtension,
  type HarnessDescriptor,
  type ModelState,
  type ProviderModels,
} from "@clip/shared";
import {
  readConfigFileState,
  readSavedHarnessChoice,
  readSavedModelChoice,
  writeModelChoice,
} from "./config.ts";
import {
  listOpenCodeModels,
  openCodeConfigSignature,
  openCodeSessionModel,
} from "./opencode-policy.ts";
import { writeOmpListingConfig } from "./omp-config.ts";

/** Copilot is the only built-in approved provider. Everything else must be configured. */
export const DEFAULT_APPROVED_PROVIDERS: readonly ApprovedProvider[] = [
  { id: "github-copilot", hosts: ["*.githubcopilot.com"] },
];

/** Automatic pick order when no harness has been saved. OpenCode plugs in last. */
export const HARNESS_PICK_ORDER = ["opencode", "omp", "pi"] as const;
export type SupportedHarnessId = (typeof HARNESS_PICK_ORDER)[number];

const HARNESS_LABELS: Record<SupportedHarnessId, string> = {
  opencode: "OpenCode",
  omp: "OMP",
  pi: "Pi",
};

const HARNESS_BINARIES: Record<SupportedHarnessId, string> = {
  opencode: "opencode",
  omp: "omp",
  pi: "pi",
};

/** Variables that redirect harness config, auth or sessions. Clip clears them before spawning. */
export const CLEARED_HARNESS_ENV = [
  "PI_CONFIG_FILES",
  "OMP_PROFILE",
  "PI_PROFILE",
  "PI_SMOL_MODEL",
  "PI_SLOW_MODEL",
  "PI_PLAN_MODEL",
  "PI_CODING_AGENT_DIR",
] as const;

const GUI_BIN_DIRS = (home: string): string[] => [
  path.join(home, ".local/bin"),
  path.join(home, ".bun/bin"),
  path.join(home, ".opencode/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.join(home, ".npm-global/bin"),
];

const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export class ModelPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelPolicyError";
  }
}

export interface ModelPolicyOptions {
  stateDir: string;
  env?: Record<string, string>;
  /** Replaces installed-harness discovery, for tests and adapters with explicit binaries. */
  harnesses?: HarnessDescriptor[];
  /** Replaces model listing, for tests and adapter-level fakes. */
  listModels?: (harness: string, providers: ApprovedProvider[]) => Promise<ProviderModels[]>;
  /** Explicit harness executable; counts as installed when it is a valid executable. */
  executableOverride?: string;
  /** Explicit argv prefix for the harness; its first element is the executable. */
  commandPrefix?: string[];
}

export interface ModelSelection {
  harness: string;
  provider: string;
  model: string;
  selector: string;
  approvedProviders: ApprovedProvider[];
  installedHarnesses: HarnessDescriptor[];
  saved: { harness?: string; model?: string };
  models: ProviderModels[];
  /** Set when the effective choice differs from the saved choice or existing session model. */
  reason?: string;
}

export interface SessionModelHint {
  /** Keeps this harness when the session already exists. */
  harness?: string;
  /** Session id for the existing harness. */
  sessionId?: string;
  /** Candidate session ids when the harness is chosen from the saved choice. */
  sessionIds?: Record<string, string | undefined>;
  cwd?: string;
}

function envHome(env?: Record<string, string>): string {
  return env?.HOME && env.HOME.length > 0 ? env.HOME : os.homedir();
}

function cleanEnv(env?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (env) for (const [key, value] of Object.entries(env)) out[key] = value;
  return out;
}

function normalizeHost(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
  if (trimmed.length === 0) return undefined;
  if (/[/:\s?#@]/.test(trimmed)) return undefined;
  if (trimmed !== "*" && !trimmed.startsWith("*.") && !/^[a-z0-9.-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeApprovedProviders(raw: unknown): {
  providers: ApprovedProvider[];
  invalid: boolean;
} {
  if (raw === undefined) {
    return { providers: DEFAULT_APPROVED_PROVIDERS.map((p) => ({ ...p, hosts: [...p.hosts] })), invalid: false };
  }
  if (!Array.isArray(raw)) return { providers: [], invalid: true };
  const seen = new Set<string>();
  const providers: ApprovedProvider[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { providers: [], invalid: true };
    }
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id) return { providers: [], invalid: true };
    if (!Array.isArray(record.hosts) || record.hosts.length === 0) {
      return { providers: [], invalid: true };
    }
    const hosts: string[] = [];
    for (const host of record.hosts) {
      if (typeof host !== "string") return { providers: [], invalid: true };
      const normalized = normalizeHost(host);
      if (!normalized) return { providers: [], invalid: true };
      if (!hosts.includes(normalized)) hosts.push(normalized);
    }
    const defaultModel =
      typeof record.defaultModel === "string" && record.defaultModel.trim().length > 0
        ? record.defaultModel.trim()
        : undefined;
    if (seen.has(id)) continue;
    seen.add(id);
    providers.push({ id, hosts, ...(defaultModel ? { defaultModel } : {}) });
  }
  return { providers, invalid: false };
}

export function readApprovedProviders(stateDir: string): {
  providers: ApprovedProvider[];
  error?: string;
} {
  const state = readConfigFileState(stateDir);
  if (state.error) return { providers: [], error: state.error };
  const raw = state.config?.approvedProviders;
  if (raw === undefined) return { providers: normalizeApprovedProviders(undefined).providers };
  const parsed = normalizeApprovedProviders(raw);
  if (parsed.invalid) {
    return {
      providers: [],
      error: "approvedProviders in config.json is invalid; no model provider is allowed.",
    };
  }
  return { providers: parsed.providers };
}

export function hostMatches(host: string, pattern: string): boolean {
  const normalizedHost = host.trim().toLowerCase().replace(/\.$/, "");
  const normalizedPattern = pattern.trim().toLowerCase().replace(/\.$/, "");
  if (!normalizedHost || !normalizedPattern) return false;
  if (normalizedPattern === "*") return true;
  if (normalizedPattern.startsWith("*.")) {
    const suffix = normalizedPattern.slice(1);
    return normalizedHost.endsWith(suffix) && normalizedHost.length > suffix.length;
  }
  return normalizedHost === normalizedPattern;
}

/** The channel a model uses is a hostname; a model without one cannot be checked and is refused. */
export function baseUrlAllowed(baseUrl: string | undefined, provider: ApprovedProvider): boolean {
  if (!baseUrl || typeof baseUrl !== "string") return false;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return provider.hosts.some((pattern) => hostMatches(host, pattern));
}

export function providerAllowedById(providerId: string, providers: readonly ApprovedProvider[]): boolean {
  return providers.some((provider) => provider.id === providerId);
}

export function providerAllowsModel(
  providerId: string,
  baseUrl: string | undefined,
  providers: readonly ApprovedProvider[],
): boolean {
  const provider = providers.find((entry) => entry.id === providerId);
  return Boolean(provider && baseUrlAllowed(baseUrl, provider));
}

function whichInEnv(command: string, env?: Record<string, string>): string | null {
  const home = envHome(env);
  const dirs = new Set<string>();
  for (const dir of (env?.PATH ?? process.env.PATH ?? "").split(path.delimiter)) {
    if (path.isAbsolute(dir)) dirs.add(dir);
  }
  for (const dir of GUI_BIN_DIRS(home)) dirs.add(dir);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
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

function resolveExecutable(command: string | undefined, env?: Record<string, string>): string | undefined {
  const raw = command?.trim();
  if (!raw) return undefined;
  const home = envHome(env);
  const expanded = raw.replace(/^~(?=\/|$)/, home);
  if (path.isAbsolute(expanded) || expanded.includes("/")) {
    const resolved = path.resolve(expanded);
    return isExecutableFile(resolved) ? resolved : undefined;
  }
  return whichInEnv(expanded, env) ?? undefined;
}

function harnessHintFromName(name: string): SupportedHarnessId | undefined {
  const base = path.basename(name).toLowerCase();
  for (const id of HARNESS_PICK_ORDER) {
    const binary = HARNESS_BINARIES[id];
    if (
      base === binary ||
      base.startsWith(`${binary}.`) ||
      base.startsWith(`${binary}-`) ||
      base.startsWith(`${binary}_`) ||
      base.includes(`-${binary}`) ||
      base.includes(`_${binary}`) ||
      base.includes(`${binary}.`)
    ) {
      return id;
    }
  }
  return undefined;
}

function explicitHarnessFor(
  opts: ModelPolicyOptions & { existing?: { harness?: string } },
  savedHarness: string | undefined,
  explicitPath: string | undefined,
): SupportedHarnessId | undefined {
  if (!explicitPath) return undefined;
  if (opts.existing?.harness) {
    return isSupportedHarness(opts.existing.harness) ? opts.existing.harness : undefined;
  }
  if (savedHarness && isSupportedHarness(savedHarness)) return savedHarness;
  for (const candidate of [explicitPath, opts.commandPrefix?.[1]]) {
    if (!candidate) continue;
    const hint = harnessHintFromName(candidate);
    if (hint) return hint;
  }
  if (opts.harnesses?.length === 1 && isSupportedHarness(opts.harnesses[0]!.id)) {
    return opts.harnesses[0]!.id;
  }
  return undefined;
}

function withExplicitHarness(
  installed: HarnessDescriptor[],
  explicitHarness: SupportedHarnessId | undefined,
): HarnessDescriptor[] {
  if (!explicitHarness || installed.some((h) => h.id === explicitHarness)) return installed;
  return [{ id: explicitHarness, label: HARNESS_LABELS[explicitHarness] }, ...installed];
}

export function isSupportedHarness(id: string): id is SupportedHarnessId {
  return (HARNESS_PICK_ORDER as readonly string[]).includes(id);
}

export function installedHarnesses(env?: Record<string, string>): HarnessDescriptor[] {
  const out: HarnessDescriptor[] = [];
  for (const id of HARNESS_PICK_ORDER) {
    if (whichInEnv(HARNESS_BINARIES[id], env)) out.push({ id, label: HARNESS_LABELS[id] });
  }
  return out;
}

export function harnessExecutable(harness: string, env?: Record<string, string>): string | null {
  if (!isSupportedHarness(harness)) return null;
  return whichInEnv(HARNESS_BINARIES[harness], env);
}

/** Environment used both for model listing and for launching a restricted harness. */
export function restrictedHarnessEnv(env: Record<string, string>): Record<string, string> {
  const next = { ...env };
  for (const key of CLEARED_HARNESS_ENV) delete next[key];
  return next;
}

const PROVIDER_ENV_KEYS: Array<[RegExp, string[]]> = [
  [/^OPENAI_(API_KEY|BASE_URL|ORG_ID|PROJECT_ID)$/, ["openai"]],
  [/^OPENAI_CODEX_/, ["openai-codex"]],
  [/^ANTHROPIC_(API_KEY|OAUTH_TOKEN|BASE_URL)$/, ["anthropic"]],
  [/^GEMINI_API_KEY$|^GOOGLE_(API_KEY|GENERATIVE_AI_API_KEY|APPLICATION_CREDENTIALS|CLOUD_PROJECT|CLOUD_LOCATION)$/, ["google", "google-gemini-cli", "google-vertex"]],
  [/^GROQ_API_KEY$/, ["groq"]],
  [/^OPENROUTER_API_KEY$/, ["openrouter"]],
  [/^XAI_API_KEY$/, ["xai"]],
  [/^MISTRAL_API_KEY$/, ["mistral"]],
  [/^DEEPSEEK_API_KEY$/, ["deepseek"]],
  [/^CEREBRAS_API_KEY$/, ["cerebras"]],
  [/^FIREWORKS_API_KEY$/, ["fireworks"]],
  [/^TOGETHER_API_KEY$/, ["together"]],
  [/^NVIDIA_API_KEY$/, ["nvidia"]],
  [/^(HF_TOKEN|HUGGINGFACE_HUB_TOKEN)$/, ["huggingface"]],
  [/^COPILOT_GITHUB_TOKEN$/, ["github-copilot"]],
  [/^AZURE_OPENAI_(API_KEY|ENDPOINT|BASE_URL|RESOURCE_NAME)$/, ["azure-openai-responses", "azure"]],
  [/^AI_GATEWAY_API_KEY$/, ["vercel-ai-gateway", "ai-gateway"]],
  [/^ZAI_(CODING_CN_)?API_KEY$/, ["zai"]],
  [/^KIMI_API_KEY$/, ["kimi"]],
  [/^MOONSHOT_API_KEY$/, ["moonshot"]],
  [/^MINIMAX_API_KEY$/, ["minimax"]],
  [/^PERPLEXITY_API_KEY$/, ["perplexity"]],
];

/** Remove provider credentials and base-URL overrides for providers not approved by policy. */
export function sanitizeProviderEnv(
  env: Record<string, string>,
  providers: readonly ApprovedProvider[],
): Record<string, string> {
  const next = { ...env };
  const allowed = new Set(providers.map((provider) => provider.id));
  for (const [pattern, ids] of PROVIDER_ENV_KEYS) {
    if (ids.some((id) => allowed.has(id))) continue;
    for (const key of Object.keys(next)) {
      if (pattern.test(key)) delete next[key];
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Session model lookup
// ---------------------------------------------------------------------------

function sessionRoot(harness: string, env?: Record<string, string>): string | null {
  const home = envHome(env);
  if (harness === "pi") return path.join(home, ".pi", "agent", "sessions");
  if (harness === "omp") return path.join(home, ".omp", "agent", "sessions");
  return null;
}

function fileExistsAt(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findSessionFiles(dir: string, sessionId: string, depth = 0): string[] {
  if (depth > 4) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findSessionFiles(full, sessionId, depth + 1));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".jsonl") &&
      (entry.name.endsWith(`_${sessionId}.jsonl`) || entry.name === `${sessionId}.jsonl`)
    ) {
      out.push(full);
    }
  }
  return out;
}

/** Last `model_change` selector from a harness session file, if the session exists. */
export function readLastSessionModel(
  harness: string,
  sessionId: string | undefined,
  env?: Record<string, string>,
): string | undefined {
  if (!sessionId) return undefined;
  let files: string[] = [];
  if (path.isAbsolute(sessionId)) {
    if (fileExistsAt(sessionId)) files = [sessionId];
  } else {
    if (!SESSION_ID_RE.test(sessionId)) return undefined;
    const root = sessionRoot(harness, env);
    if (!root) return undefined;
    files = findSessionFiles(root, sessionId).sort();
  }
  // The most recently written matching file wins if a session was forked.
  // Equal mtimes (coarse filesystem clocks) fall back to the newest basename.
  files.sort((a, b) => {
    let diff = 0;
    try {
      diff = fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
    } catch {
      diff = 0;
    }
    if (diff !== 0) return diff;
    const an = path.basename(a);
    const bn = path.basename(b);
    return an < bn ? 1 : an > bn ? -1 : 0;
  });
  for (const file of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split("\n").reverse();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (record.type !== "model_change") continue;
      if (harness === "omp") {
        if (typeof record.model === "string" && record.model.length > 0) return record.model;
      } else if (harness === "pi") {
        if (typeof record.provider === "string" && typeof record.modelId === "string") {
          return `${record.provider}/${record.modelId}`;
        }
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Model listing, async and cached
// ---------------------------------------------------------------------------

interface CacheEntry {
  expiresAt: number;
  value?: ProviderModels[];
  error?: string;
  loading?: Promise<ProviderModels[]>;
}

const modelCache = new Map<string, CacheEntry>();
const MODEL_CACHE_TTL_MS = 60_000;

export function clearModelListCache(): void {
  modelCache.clear();
}

function configSignature(harness: string, env: Record<string, string>): string {
  const home = envHome(env);
  const files: string[] = [];
  if (harness === "opencode") return openCodeConfigSignature(env);
  if (harness === "omp") {
    files.push(path.join(home, ".omp", "agent", "models.yml"), path.join(home, ".omp", "agent", "config.yml"));
  } else if (harness === "pi") {
    files.push(
      path.join(home, ".pi", "agent", "models.json"),
      path.join(home, ".pi", "agent", "settings.json"),
      path.join(home, ".pi", "agent", "auth.json"),
    );
  }
  return files
    .map((file) => {
      try {
        const st = fs.statSync(file);
        return `${file}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${file}:missing`;
      }
    })
    .join("|");
}

function cacheKey(
  harness: string,
  providers: readonly ApprovedProvider[],
  env: Record<string, string>,
  executable?: string,
  commandPrefix?: readonly string[],
): string {
  const explicit = commandPrefix?.length ? commandPrefix.join("\0") : executable ?? "";
  const exe = explicit || (harnessExecutable(harness, env) ?? "");
  const home = envHome(env);
  const pathEnv = env.PATH ?? "";
  return [
    harness,
    exe,
    home,
    pathEnv,
    providers.map((p) => `${p.id}:${p.hosts.join(",")}:${p.defaultModel ?? ""}`).join("|"),
    configSignature(harness, env),
  ].join("\0");
}

function parseOmpModels(raw: string, providers: readonly ApprovedProvider[]): ProviderModels[] {
  const start = raw.indexOf("{");
  if (start === -1) throw new Error("omp models did not return JSON");
  const parsed = JSON.parse(raw.slice(start)) as { models?: unknown };
  const byProvider = new Map<string, string[]>();
  for (const provider of providers) byProvider.set(provider.id, []);
  if (Array.isArray(parsed.models)) {
    for (const model of parsed.models) {
      if (!model || typeof model !== "object") continue;
      const m = model as Record<string, unknown>;
      const provider = typeof m.provider === "string" ? m.provider : "";
      const id = typeof m.id === "string" ? m.id : typeof m.selector === "string" ? m.selector.split("/").slice(1).join("/") : "";
      if (!provider || !id || !byProvider.has(provider)) continue;
      const list = byProvider.get(provider)!;
      if (!list.includes(id)) list.push(id);
    }
  }
  return providers.map((provider) => ({ provider: provider.id, models: byProvider.get(provider.id) ?? [] }));
}

function parsePiModels(raw: string, providers: readonly ApprovedProvider[]): ProviderModels[] {
  const byProvider = new Map<string, string[]>();
  for (const provider of providers) byProvider.set(provider.id, []);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("provider ")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const provider = parts[0]!;
    const model = parts[1]!;
    if (!byProvider.has(provider)) continue;
    const list = byProvider.get(provider)!;
    if (!list.includes(model)) list.push(model);
  }
  return providers.map((provider) => ({ provider: provider.id, models: byProvider.get(provider.id) ?? [] }));
}

async function runListCommand(
  argv: string[],
  env: Record<string, string>,
  timeoutMs = 8_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function listHarnessModelsUncached(
  harness: string,
  providers: readonly ApprovedProvider[],
  inputEnv: Record<string, string>,
  stateDir?: string,
  executable?: string,
  commandPrefix?: readonly string[],
): Promise<ProviderModels[]> {
  if (providers.length === 0) return [];
  const env = sanitizeProviderEnv(inputEnv, providers);
  const defaultExe = harnessExecutable(harness, env);
  const openCodeExe =
    executable ?? (commandPrefix?.length === 1 ? commandPrefix[0] : undefined) ?? defaultExe;
  const prefix = commandPrefix?.length
    ? [...commandPrefix]
    : executable
      ? [executable]
      : defaultExe
        ? [defaultExe]
        : null;
  if (harness === "opencode") {
    if (!openCodeExe) {
      return providers.map((p) => ({ provider: p.id, models: [], error: `${harness} is not installed` }));
    }
    try {
      const result = await listOpenCodeModels(openCodeExe, env, providers);
      const allowed = new Set(providers.map((p) => p.id));
      const unapproved = result.providers.filter((provider) => !allowed.has(provider));
      if (unapproved.length > 0) {
        throw new Error(`OpenCode exposes unapproved provider(s): ${unapproved.join(", ")}. Refusing to launch.`);
      }
      return result.models;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return providers.map((p) => ({ provider: p.id, models: [], error: message }));
    }
  }
  if (!prefix) {
    return providers.map((p) => ({ provider: p.id, models: [], error: `${harness} is not installed` }));
  }
  try {
    if (harness === "omp") {
      const listingConfig = stateDir ? writeOmpListingConfig(stateDir, providers, env) : undefined;
      const res = await runListCommand(
        [
          ...prefix,
          "--offline",
          ...(listingConfig ? ["--config", listingConfig] : []),
          "models",
          "--json",
          // OMP's models subcommand only honors --no-extensions after the subcommand.
          "--no-extensions",
        ],
        env,
      );
      if (res.code !== 0) {
        const error = `omp models failed (exit ${res.code})${res.stderr.trim() ? `: ${res.stderr.trim().slice(-300)}` : ""}`;
        return providers.map((p) => ({ provider: p.id, models: [], error }));
      }
      return parseOmpModels(res.stdout, providers);
    }
    if (harness === "pi") {
      const listEnv = { ...env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
      const res = await runListCommand([...prefix, "--no-extensions", "--list-models"], listEnv);
      if (res.code !== 0) {
        const error = `pi --list-models failed (exit ${res.code})${res.stderr.trim() ? `: ${res.stderr.trim().slice(-300)}` : ""}`;
        return providers.map((p) => ({ provider: p.id, models: [], error }));
      }
      return parsePiModels(res.stdout, providers);
    }
    return providers.map((p) => ({ provider: p.id, models: [], error: `${harness} model listing is not implemented` }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return providers.map((p) => ({ provider: p.id, models: [], error: message }));
  }
}

export function peekModelLists(
  harness: string,
  providers: readonly ApprovedProvider[],
  env: Record<string, string>,
): { models?: ProviderModels[]; loading?: boolean } {
  const key = cacheKey(harness, providers, env);
  const entry = modelCache.get(key);
  if (!entry) return {};
  return { ...(entry.value ? { models: entry.value } : {}), ...(entry.loading ? { loading: true } : {}) };
}

export async function listModels(
  harness: string,
  providers: readonly ApprovedProvider[],
  env: Record<string, string>,
  opts: {
    force?: boolean;
    stateDir?: string;
    executable?: string;
    commandPrefix?: readonly string[];
  } = {},
): Promise<ProviderModels[]> {
  const key = cacheKey(harness, providers, env, opts.executable, opts.commandPrefix);
  const existing = modelCache.get(key);
  if (opts.force) modelCache.delete(key);
  else if (existing && existing.value && existing.expiresAt > Date.now()) return existing.value;
  else if (existing?.loading) return existing.loading;
  const entry: CacheEntry = { expiresAt: 0 };
  const loading = listHarnessModelsUncached(
    harness,
    providers,
    env,
    opts.stateDir,
    opts.executable,
    opts.commandPrefix,
  ).then((value) => {
    entry.value = value;
    entry.expiresAt = Date.now() + MODEL_CACHE_TTL_MS;
    entry.loading = undefined;
    return value;
  });
  entry.loading = loading;
  modelCache.set(key, entry);
  return loading;
}

// ---------------------------------------------------------------------------
// Argument validation
// ---------------------------------------------------------------------------

const FORBIDDEN_ARG_FLAGS = new Set([
  "--model",
  "--models",
  "--provider",
  "--smol",
  "--slow",
  "--plan",
  "--preset",
  "--config",
  "--profile",
  "--agent-dir",
  "--api-key",
  "--extension",
  "--extensions",
  "--plugin-dir",
  "--plugins",
  "--trusted-extension",
  "--hook",
  "--hooks",
  "--approve",
  "--no-approve",
  "--auto-approve",
  "--yolo",
  "--approval-mode",
  "--session",
  "--session-id",
  "--session-dir",
  "--resume",
  "--continue",
  "--fork",
  "--no-session",
  "--no-extensions",
  "--server",
  "--share",
  "--auto",
  "--agent",
  "--standalone",
  "--prompt",
  "--pure",
  "--config-dir",
  "-e",
]);

const VALUE_ARG_FLAGS: Record<string, true> = {
  "--append-system-prompt": true,
  "--system-prompt": true,
  "--system-prompt-template": true,
  "--name": true,
  "-n": true,
  "--thinking": true,
  "--tools": true,
  "-t": true,
  "--exclude-tools": true,
  "-xt": true,
  "--export": true,
  "--skill": true,
  "--prompt-template": true,
  "--theme": true,
  "--use-theme": true,
  "--tui-mode": true,
  "--mode": true,
  "--cwd": true,
  "--goal": true,
  "--max-time": true,
  "--warn-cost": true,
  "--max-cost": true,
  "--service-tier": true,
  "--spinner-interval": true,
  "--max-fps": true,
  "--motion": true,
  "--output-schema-mode": true,
  "--output-schema": true,
  "--plan-yolo-into": true,
  "--prewalk-into": true,
  "--resume-prefix": true,
  "--provider-session-id": true,
  "--prompt-cache-key": true,
  "--agent-name": true,
  "--add-dir": true,
};

/** Refuse user args that can choose a model, provider, config, session, extension or approval. */
export function validateHarnessArgs(args: readonly string[] | undefined): void {
  if (!args) return;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (typeof arg !== "string") continue;
    if (arg === "--") {
      throw new ModelPolicyError(
        'Harness argument "--" is not allowed: an option terminator would turn Clip flags into prompt text.',
      );
    }
    if (arg === "-e" || (arg.startsWith("-e") && !arg.startsWith("--") && arg.length > 2)) {
      throw new ModelPolicyError(`Harness argument ${arg} is not allowed: extension flags are managed by Clip.`);
    }
    if (!arg.startsWith("-") || arg === "-") {
      throw new ModelPolicyError(`Harness argument ${arg} is not allowed: positional arguments are not supported.`);
    }
    const flag = arg.startsWith("--") ? arg.split("=", 1)[0]! : arg;
    if (FORBIDDEN_ARG_FLAGS.has(flag)) {
      const category =
        flag === "--approve" || flag === "--no-approve" || flag === "--auto-approve" || flag === "--yolo" || flag === "--approval-mode"
          ? "approval"
          : flag === "--extension" || flag === "--extensions" || flag === "--plugin-dir" || flag === "--plugins" || flag === "--hook" || flag === "--hooks" || flag === "--trusted-extension"
            ? "extension"
            : "model or configuration";
      throw new ModelPolicyError(`Harness argument ${flag} is not allowed: ${category} flags are managed by Clip.`);
    }
    if (Object.hasOwn(VALUE_ARG_FLAGS, flag)) {
      const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
      if (equals !== -1) {
        if (equals === arg.length - 1) {
          throw new ModelPolicyError(`Harness argument ${flag} requires a value.`);
        }
        continue;
      }
      const value = args[index + 1];
      if (typeof value !== "string" || value.length === 0 || value.startsWith("-")) {
        throw new ModelPolicyError(`Harness argument ${flag} requires a value.`);
      }
      index++;
    }
  }
}

/** Config-level custom command fields are refused for the managed harnesses. */
export function validateHarnessConfigForPolicy(stateDir: string): void {
  const state = readConfigFileState(stateDir);
  if (state.error) throw new ModelPolicyError(state.error);
  const cfg = state.config;
  if (!cfg) return;
  if (typeof cfg.harnessCommand === "string" && cfg.harnessCommand.trim().length > 0) {
    throw new ModelPolicyError("Custom harness commands are not allowed: harnessCommand is set in config.json.");
  }
  if (cfg.harness && typeof cfg.harness === "object") {
    const legacy = cfg.harness as Record<string, unknown>;
    if (typeof legacy.command === "string" && legacy.command.trim().length > 0) {
      throw new ModelPolicyError("Custom harness commands are not allowed: config.json sets harness.command.");
    }
    if (Array.isArray(legacy.args)) validateHarnessArgs(legacy.args.filter((a): a is string => typeof a === "string"));
  }
  validateHarnessArgs(cfg.harnessArgs);
  if (Array.isArray(cfg.harnesses)) {
    for (const entry of cfg.harnesses) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const id = typeof e.id === "string" ? e.id : typeof e.name === "string" ? e.name : "";
      if (!id || !isSupportedHarness(id)) {
        throw new ModelPolicyError(`Custom harness "${id || "unknown"}" is not allowed.`);
      }
      if (typeof e.command === "string" && e.command.trim().length > 0) {
        throw new ModelPolicyError(`Custom harness commands are not allowed: harnesses.${id}.command is set.`);
      }
      if (Array.isArray(e.args)) validateHarnessArgs(e.args.filter((a): a is string => typeof a === "string"));
    }
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

function parseSelector(selector: string | undefined): { provider: string; model: string } | undefined {
  if (!selector) return undefined;
  const trimmed = selector.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

function providerModelList(models: readonly ProviderModels[], providerId: string): ProviderModels | undefined {
  return models.find((entry) => entry.provider === providerId);
}

function pickModelForProvider(provider: ApprovedProvider, models: readonly ProviderModels[]): string | undefined {
  const entry = providerModelList(models, provider.id);
  if (!entry || entry.models.length === 0) return undefined;
  if (provider.defaultModel && entry.models.includes(provider.defaultModel)) return provider.defaultModel;
  return entry.models[0];
}

function resolveHarness(
  opts: ModelPolicyOptions,
  savedHarness: string | undefined,
  existingHarness: string | undefined,
  installed: HarnessDescriptor[],
): { harness: string; reason?: string } {
  if (existingHarness) {
    if (!isSupportedHarness(existingHarness)) {
      throw new ModelPolicyError(`Harness "${existingHarness}" is not supported by model restrictions.`);
    }
    if (!installed.some((h) => h.id === existingHarness)) {
      throw new ModelPolicyError(`Existing session harness "${existingHarness}" is not installed.`);
    }
    return { harness: existingHarness };
  }
  if (savedHarness) {
    if (!isSupportedHarness(savedHarness)) {
      throw new ModelPolicyError(`Saved harness "${savedHarness}" is a custom harness and is not allowed.`);
    }
    if (!installed.some((h) => h.id === savedHarness)) {
      const fallback = installed[0];
      if (!fallback) throw new ModelPolicyError("No supported harness is installed.");
      return { harness: fallback.id, reason: `Saved harness "${savedHarness}" is not installed; using ${fallback.label}.` };
    }
    return { harness: savedHarness };
  }
  const picked = installed[0];
  if (!picked) throw new ModelPolicyError("No supported harness is installed.");
  return { harness: picked.id };
}

function assertHarnessCanRun(harness: string): void {
  if (!isSupportedHarness(harness)) throw new ModelPolicyError(`Harness "${harness}" is not supported.`);
}

/**
 * Resolve the model a launch must use. Never returns a harness/provider default that is
 * outside the approved policy; throws ModelPolicyError when no restricted launch is possible.
 */
export async function resolveModelSelection(
  opts: ModelPolicyOptions & {
    existing?: SessionModelHint;
    /** List models even when the saved/existing provider can be checked by id. */
    forceList?: boolean;
  },
): Promise<ModelSelection> {
  const env = restrictedHarnessEnv(cleanEnv(opts.env));
  validateHarnessConfigForPolicy(opts.stateDir);
  const approved = readApprovedProviders(opts.stateDir);
  if (approved.error) throw new ModelPolicyError(approved.error);
  const providers = approved.providers;
  if (providers.length === 0) {
    throw new ModelPolicyError("No approved model providers are configured in config.json.");
  }
  const savedHarness = readSavedHarnessChoice(opts.stateDir);
  const savedModel = readSavedModelChoice(opts.stateDir);
  const explicitPath = resolveExecutable(opts.executableOverride ?? opts.commandPrefix?.[0], env);
  const explicitHarness = explicitHarnessFor(opts, savedHarness, explicitPath);
  const installed = opts.harnesses ?? withExplicitHarness(installedHarnesses(env), explicitHarness);
  if (installed.length === 0) throw new ModelPolicyError("No supported harness is installed.");
  const harnessPick = resolveHarness(opts, savedHarness, opts.existing?.harness, installed);
  const harness = harnessPick.harness;
  assertHarnessCanRun(harness);
  const reasons: string[] = [];
  if (harnessPick.reason) reasons.push(harnessPick.reason);

  const explicitListArgs =
    explicitHarness === harness
      ? opts.commandPrefix?.length
        ? { commandPrefix: opts.commandPrefix }
        : explicitPath
          ? { executable: explicitPath }
          : {}
      : {};
  const lister =
    opts.listModels ??
    ((h, p) =>
      listModels(h, p, env, {
        stateDir: opts.stateDir,
        ...(h === harness ? explicitListArgs : {}),
      }));
  const models = await lister(harness, providers);
  const modelsForErrors = models.filter((entry) => entry.error);
  const hasAny = models.some((entry) => entry.models.length > 0);

  const savedParsed = parseSelector(savedModel);
  const existingSessionId = opts.existing?.sessionIds?.[harness] ?? opts.existing?.sessionId;
  let existingSelector: string | undefined;
  if (existingSessionId) {
    if (harness === "opencode") {
      const exe =
        explicitHarness === "opencode" &&
        explicitPath &&
        (!opts.commandPrefix || opts.commandPrefix.length === 1)
          ? explicitPath
          : harnessExecutable("opencode", env);
      existingSelector = exe ? await openCodeSessionModel(exe, existingSessionId, env) : undefined;
    } else {
      existingSelector = readLastSessionModel(harness, existingSessionId, env);
    }
  }
  const existingParsed = parseSelector(existingSelector);

  // An existing session keeps its approved model even before considering the saved choice.
  if (existingSelector && existingParsed) {
    const existingProvider = providers.find((p) => p.id === existingParsed.provider);
    if (existingProvider) {
      return {
        harness,
        provider: existingProvider.id,
        model: existingParsed.model,
        selector: `${existingProvider.id}/${existingParsed.model}`,
        approvedProviders: providers,
        installedHarnesses: installed,
        saved: { ...(savedHarness ? { harness: savedHarness } : {}), ...(savedModel ? { model: savedModel } : {}) },
        models,
        ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
      };
    }
    reasons.push(`Existing session model "${existingSelector}" uses an unapproved provider; using the saved choice.`);
  }

  if (!hasAny) {
    const details = modelsForErrors.map((entry) => `${entry.provider}: ${entry.error}`).filter(Boolean);
    throw new ModelPolicyError(
      `No approved model provider is available for ${harness}.${details.length ? ` ${details.join("; ")}` : ""}`,
    );
  }

  // Saved model, when its provider is allowed and has models.
  if (savedParsed) {
    const savedIndex = providers.findIndex((p) => p.id === savedParsed.provider);
    if (savedIndex !== -1) {
      const savedProvider = providers[savedIndex]!;
      const available = models.find((entry) => entry.provider === savedProvider.id);
      if (available && available.models.length > 0) {
        let model = savedParsed.model;
        if (!available.models.includes(model)) {
          const fallbackModel = pickModelForProvider(savedProvider, models);
          if (fallbackModel) {
            reasons.push(`Saved model "${savedModel}" is unavailable; using ${savedProvider.id}/${fallbackModel}.`);
            model = fallbackModel;
          }
        }
        return {
          harness,
          provider: savedProvider.id,
          model,
          selector: `${savedProvider.id}/${model}`,
          approvedProviders: providers,
          installedHarnesses: installed,
          saved: { ...(savedHarness ? { harness: savedHarness } : {}), ...(savedModel ? { model: savedModel } : {}) },
          models,
          ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
        };
      }
      reasons.push(`Saved provider "${savedProvider.id}" is unavailable; using the next approved provider.`);
      // Prefer providers after the saved one, then wrap around to earlier approved entries.
      for (let offset = 1; offset < providers.length; offset++) {
        const candidate = providers[(savedIndex + offset) % providers.length]!;
        const model = pickModelForProvider(candidate, models);
        if (model) {
          reasons.push(`Using ${candidate.id}/${model}.`);
          return {
            harness,
            provider: candidate.id,
            model,
            selector: `${candidate.id}/${model}`,
            approvedProviders: providers,
            installedHarnesses: installed,
            saved: { ...(savedHarness ? { harness: savedHarness } : {}), ...(savedModel ? { model: savedModel } : {}) },
            models,
            reason: reasons.join(" "),
          };
        }
      }
      throw new ModelPolicyError(
        `Saved provider "${savedProvider.id}" is unavailable and no other approved provider is available for ${harness}.`,
      );
    }
    reasons.push(`Saved model "${savedModel}" is not from an approved provider; using the approved preference order.`);
  }

  for (const provider of providers) {
    const model = pickModelForProvider(provider, models);
    if (!model) continue;
    return {
      harness,
      provider: provider.id,
      model,
      selector: `${provider.id}/${model}`,
      approvedProviders: providers,
      installedHarnesses: installed,
      saved: { ...(savedHarness ? { harness: savedHarness } : {}), ...(savedModel ? { model: savedModel } : {}) },
      models,
      ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
    };
  }
  throw new ModelPolicyError(`No approved model provider is available for ${harness}.`);
}

// ---------------------------------------------------------------------------
// State for the UI
// ---------------------------------------------------------------------------

export interface ModelStateOptions {
  env?: Record<string, string>;
  refresh?: boolean;
  /** Test hook for deterministic model lists. */
  listModels?: (harness: string, providers: ApprovedProvider[]) => Promise<ProviderModels[]>;
  harnesses?: HarnessDescriptor[];
}

function savedChoice(stateDir: string): { harness?: string; model?: string } {
  const harness = readSavedHarnessChoice(stateDir);
  const model = readSavedModelChoice(stateDir);
  return { ...(harness ? { harness } : {}), ...(model ? { model } : {}) };
}

export async function buildModelState(stateDir: string, opts: ModelStateOptions = {}): Promise<ModelState> {
  const env = restrictedHarnessEnv(cleanEnv(opts.env));
  const approved = readApprovedProviders(stateDir);
  const providers = approved.providers;
  const installed = opts.harnesses ?? installedHarnesses(env);
  const saved = savedChoice(stateDir);
  let effective: ModelState["effective"];
  let reason = approved.error;
  let selectedHarness: string | undefined;
  try {
    const selection = await resolveModelSelection({
      stateDir,
      env,
      harnesses: installed,
      listModels: opts.listModels,
      forceList: opts.refresh,
    });
    selectedHarness = selection.harness;
    effective = {
      harness: selection.harness,
      provider: selection.provider,
      model: selection.model,
      selector: selection.selector,
    };
    if (selection.reason) reason = reason ? `${reason} ${selection.reason}` : selection.reason;
  } catch (error) {
    selectedHarness = saved.harness && installed.some((h) => h.id === saved.harness) ? saved.harness : installed[0]?.id;
    reason = error instanceof Error ? error.message : String(error);
  }
  const modelsByHarness: Record<string, ProviderModels[]> = {};
  let models: ProviderModels[] = [];
  if (selectedHarness) {
    const lister = opts.listModels ?? ((h, p) => listModels(h, p, env, { stateDir }));
    try {
      models = await lister(selectedHarness, providers);
    } catch (error) {
      models = providers.map((p) => ({
        provider: p.id,
        models: [],
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    modelsByHarness[selectedHarness] = models;
  }
  return {
    approvedProviders: providers,
    harnesses: installed,
    models,
    modelsByHarness,
    saved,
    ...(effective ? { effective } : {}),
    ...(reason ? { reason } : {}),
    updatedAt: Date.now(),
  };
}

/** Synchronous snapshot using only cached model lists; starts background listing elsewhere. */
export function peekModelState(stateDir: string, opts: { env?: Record<string, string> } = {}): ModelState {
  const env = restrictedHarnessEnv(cleanEnv(opts.env));
  const approved = readApprovedProviders(stateDir);
  const providers = approved.providers;
  const installed = installedHarnesses(env);
  const saved = savedChoice(stateDir);
  const targetHarness =
    (saved.harness && installed.some((h) => h.id === saved.harness) ? saved.harness : installed[0]?.id) ?? "opencode";
  const peek = peekModelLists(targetHarness, providers, env);
  return {
    approvedProviders: providers,
    harnesses: installed,
    models: peek.models ?? providers.map((p) => ({ provider: p.id, models: [] })),
    modelsByHarness: peek.models ? { [targetHarness]: peek.models } : undefined,
    saved,
    ...(approved.error ? { reason: approved.error } : {}),
    ...(peek.loading ? { loading: true } : {}),
    updatedAt: Date.now(),
  };
}

export function saveModelChoice(
  stateDir: string,
  patch: { harness?: string | null; model?: string | null },
): void {
  const state = readConfigFileState(stateDir);
  if (state.error) throw new ModelPolicyError(state.error);
  const existingHarness = readSavedHarnessChoice(stateDir);
  const existingModel = readSavedModelChoice(stateDir);
  const harness = patch.harness !== undefined ? (patch.harness?.trim() ?? "") : (existingHarness ?? "");
  if (harness && !isSupportedHarness(harness)) {
    throw new ModelPolicyError(`Harness "${harness}" is not supported.`);
  }
  const model = patch.model !== undefined ? (patch.model?.trim() ?? "") : (existingModel ?? "");
  if (model && !parseSelector(model)) {
    throw new ModelPolicyError(`Model "${model}" must be written as provider/model.`);
  }
  // Only an incoming model is checked, so an old saved one never blocks a harness-only change.
  const incoming = parseSelector(patch.model ?? undefined);
  if (incoming) {
    const approved = readApprovedProviders(stateDir);
    if (approved.error) throw new ModelPolicyError(approved.error);
    if (!providerAllowedById(incoming.provider, approved.providers)) {
      throw new ModelPolicyError(`Provider "${incoming.provider}" is not in approvedProviders.`);
    }
  }
  writeModelChoice(stateDir, patch);
}


/** Pick the harness from the saved choice or installation order without listing models. */
export function chooseConfiguredHarness(
  stateDir: string,
  env?: Record<string, string>,
  harnesses?: HarnessDescriptor[],
): { harness?: string; reason?: string } {
  const clean = restrictedHarnessEnv(cleanEnv(env));
  const installed = harnesses ?? installedHarnesses(clean);
  const saved = readSavedHarnessChoice(stateDir);
  if (saved) {
    if (!isSupportedHarness(saved)) {
      throw new ModelPolicyError(`Saved harness "${saved}" is a custom harness and is not allowed.`);
    }
    if (installed.some((h) => h.id === saved)) return { harness: saved };
    if (installed[0]) {
      return { harness: installed[0].id, reason: `Saved harness "${saved}" is not installed; using ${installed[0].label}.` };
    }
    return {};
  }
  const first = installed[0];
  if (!first) return {};
  return { harness: first.id };
}
