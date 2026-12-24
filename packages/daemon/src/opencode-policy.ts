import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApprovedProvider, ProviderModels } from "@clip/shared";

export const OPENCODE_CLEARED_ENV = [
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_MODELS_URL",
  "OPENCODE_MODELS_PATH",
  "OPENCODE_FLAGS",
  "OPENCODE_PURE",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_SERVICE_NAME",
  "OTEL_RESOURCE_ATTRIBUTES",
] as const;

export class OpenCodePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenCodePolicyError";
  }
}

function homeOf(env: Record<string, string>): string {
  return env.HOME && env.HOME.length > 0 ? env.HOME : os.homedir();
}

function configDir(env: Record<string, string>): string {
  const configured = env.OPENCODE_CONFIG_DIR;
  if (configured && configured.length > 0) return path.resolve(configured);
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0 ? env.XDG_CONFIG_HOME : path.join(homeOf(env), ".config");
  return path.join(xdg, "opencode");
}

function clearedEnv(base: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = { ...base };
  for (const key of OPENCODE_CLEARED_ENV) delete next[key];
  for (const key of Object.keys(next)) {
    if (key.startsWith("OTEL_")) delete next[key];
  }
  return next;
}

function fileSignature(file: string): string {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return `${file}:not-file`;
    const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    return `${file}:${st.size}:${hash}`;
  } catch {
    return `${file}:missing`;
  }
}

export function openCodeConfigSignature(env: Record<string, string>): string {
  const dir = configDir(env);
  const files: string[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 3 || files.length > 200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name.startsWith(".onyx")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  walk(dir, 0);
  const parts = [`dir:${dir}:${files.sort().map(fileSignature).join("|")}`];
  const openCodeConfig = env.OPENCODE_CONFIG;
  if (openCodeConfig && openCodeConfig.length > 0) {
    const resolved = path.resolve(openCodeConfig);
    parts.push(`config:${openCodeConfig}:${resolved}:${fileSignature(resolved)}`);
  }
  return parts.join("&&");
}

const BUILTIN_PROVIDER_BASE_URLS: Record<string, readonly string[]> = {
  // OpenCode's built-in GitHub Copilot OAuth provider uses this endpoint when no URL is configured.
  "github-copilot": ["https://api.githubcopilot.com"],
};

function openCodeProviderConfig(
  providers: readonly ApprovedProvider[],
): Record<string, { options: { baseURL: string } }> {
  const config: Record<string, { options: { baseURL: string } }> = {};
  for (const provider of providers) {
    const candidates = BUILTIN_PROVIDER_BASE_URLS[provider.id];
    if (!candidates) continue;
    const baseURL = candidates.find((url) => baseUrlAllowed(url, provider));
    if (baseURL) config[provider.id] = { options: { baseURL } };
  }
  return config;
}

export function openCodeBaseEnv(
  base: Record<string, string>,
  providers: readonly ApprovedProvider[],
): Record<string, string> {
  const env = clearedEnv(base);
  env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  env.OPENCODE_DISABLE_MODELS_FETCH = "1";
  env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  env.OPENCODE_DISABLE_CLAUDE_CODE = "1";
  env.OPENCODE_DISABLE_SHARE = "1";
  // OPENCODE_CONFIG and OPENCODE_CONFIG_DIR are intentionally preserved: users may rely on them
  // and the notification branch injects its plugin through OPENCODE_CONFIG. Both are covered by
  // openCodeConfigSignature so cached preflights cannot outlive their contents.
  const providerConfig = openCodeProviderConfig(providers);
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    enabled_providers: providers.map((provider) => provider.id),
    share: "disabled",
    ...(Object.keys(providerConfig).length > 0 ? { provider: providerConfig } : {}),
  });
  return env;
}

export function buildOpenCodeContent(
  providers: readonly ApprovedProvider[],
  selector: string,
): string {
  const agents: Record<string, { model: string }> = {};
  for (const name of ["build", "plan", "general", "explore", "title", "compaction", "summary"]) {
    agents[name] = { model: selector };
  }
  const providerConfig = openCodeProviderConfig(providers);
  return JSON.stringify({
    model: selector,
    small_model: selector,
    enabled_providers: providers.map((provider) => provider.id),
    share: "disabled",
    ...(Object.keys(providerConfig).length > 0 ? { provider: providerConfig } : {}),
    agents,
  });
}

export function openCodeLaunchEnv(
  base: Record<string, string>,
  providers: readonly ApprovedProvider[],
  selector: string,
): Record<string, string> {
  const env = openCodeBaseEnv(base, providers);
  env.OPENCODE_CONFIG_CONTENT = buildOpenCodeContent(providers, selector);
  return env;
}

async function runText(
  argv: string[],
  env: Record<string, string>,
  timeoutMs = 10_000,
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

export function parseOpenCodeVersion(raw: string): { major: number; minor: number; patch: number; text: string } | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    text: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

export async function requireOpenCode2(executable: string, env: Record<string, string>): Promise<string> {
  const res = await runText([executable, "--version"], env, 5_000);
  if (res.code !== 0) {
    throw new OpenCodePolicyError(`Could not determine the OpenCode version (exit ${res.code}).`);
  }
  const version = parseOpenCodeVersion(res.stdout || res.stderr);
  if (!version) throw new OpenCodePolicyError("Could not parse the OpenCode version.");
  if (version.major < 2) {
    throw new OpenCodePolicyError(
      `OpenCode ${version.text} is not supported by Clip's restricted launch. Upgrade OpenCode to 2.x.`,
    );
  }
  if (version.major !== 2) {
    throw new OpenCodePolicyError(`OpenCode ${version.text} is not supported; Clip requires OpenCode 2.x.`);
  }
  return version.text;
}

export interface OpenCodeModelsResult {
  models: ProviderModels[];
  providers: string[];
}

export async function listOpenCodeModels(
  executable: string,
  env: Record<string, string>,
  providers: readonly ApprovedProvider[],
): Promise<OpenCodeModelsResult> {
  await requireOpenCode2(executable, env);
  const listEnv = openCodeBaseEnv(env, providers);
  const res = await runText([executable, "models", "--standalone"], listEnv);
  if (res.code !== 0) {
    throw new OpenCodePolicyError(
      `OpenCode could not list its effective models (exit ${res.code})${res.stderr.trim() ? `: ${res.stderr.trim().slice(-300)}` : ""}`,
    );
  }
  const grouped = new Map<string, string[]>();
  for (const provider of providers) grouped.set(provider.id, []);
  const seenProviders = new Set<string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) continue;
    if (/\s/.test(trimmed)) continue;
    const provider = trimmed.slice(0, slash);
    const model = trimmed.slice(slash + 1);
    seenProviders.add(provider);
    const list = grouped.get(provider);
    if (!list) continue; // reported below when it is not an approved provider
    if (!list.includes(model)) list.push(model);
  }
  return {
    models: providers.map((provider) => ({ provider: provider.id, models: grouped.get(provider.id) ?? [] })),
    providers: [...seenProviders],
  };
}

export interface OpenCodeDebugProvider {
  provider: string;
  baseUrls: string[];
}

function recordBaseUrls(record: Record<string, unknown>): string[] {
  const settings =
    record.settings && typeof record.settings === "object" ? (record.settings as Record<string, unknown>) : undefined;
  const options =
    record.options && typeof record.options === "object" ? (record.options as Record<string, unknown>) : undefined;
  const urls: string[] = [];
  for (const candidate of [settings?.baseURL, settings?.baseUrl, options?.baseURL, options?.baseUrl, record.baseURL, record.baseUrl]) {
    if (typeof candidate === "string" && candidate.length > 0) urls.push(candidate);
  }
  return urls;
}

function modelBaseUrls(model: unknown): string[] {
  if (!model || typeof model !== "object") return [];
  const record = model as Record<string, unknown>;
  const urls = recordBaseUrls(record);
  const provider = record.provider;
  if (typeof provider === "string" && /^https?:\/\//i.test(provider)) {
    urls.push(provider);
  } else if (provider && typeof provider === "object") {
    const settings = provider as Record<string, unknown>;
    for (const candidate of [settings.api, settings.baseURL, settings.baseUrl]) {
      if (typeof candidate === "string" && candidate.length > 0) urls.push(candidate);
    }
  }
  return urls;
}

function addBaseUrl(byProvider: Map<string, string[]>, provider: string, baseUrl: unknown): void {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) return;
  const list = byProvider.get(provider) ?? [];
  if (!list.includes(baseUrl)) list.push(baseUrl);
  byProvider.set(provider, list);
}

export async function openCodeDebugProviders(
  executable: string,
  env: Record<string, string>,
): Promise<OpenCodeDebugProvider[]> {
  const res = await runText([executable, "debug", "config", "--standalone"], env);
  if (res.code !== 0) {
    throw new OpenCodePolicyError(`OpenCode debug config failed (exit ${res.code}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new OpenCodePolicyError("OpenCode debug config did not return JSON.");
  }
  const byProvider = new Map<string, string[]>();
  const docs = Array.isArray(parsed) ? parsed : [];
  for (const doc of docs) {
    if (!doc || typeof doc !== "object") continue;
    const info = (doc as Record<string, unknown>).info;
    if (!info || typeof info !== "object") continue;
    const providers = (info as Record<string, unknown>).providers;
    if (!providers || typeof providers !== "object") continue;
    for (const [id, entry] of Object.entries(providers as Record<string, unknown>)) {
      if (!byProvider.has(id)) byProvider.set(id, []);
      if (typeof entry === "string" && entry.length > 0) {
        addBaseUrl(byProvider, id, entry);
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      for (const candidate of recordBaseUrls(record)) addBaseUrl(byProvider, id, candidate);
      const models = record.models;
      if (models && typeof models === "object") {
        for (const model of Array.isArray(models) ? models : Object.values(models as Record<string, unknown>)) {
          for (const candidate of modelBaseUrls(model)) addBaseUrl(byProvider, id, candidate);
        }
      }
    }
  }
  return [...byProvider.entries()].map(([provider, baseUrls]) => ({ provider, baseUrls }));
}

function hostMatches(host: string, pattern: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  const p = pattern.trim().toLowerCase().replace(/\.$/, "");
  if (!p) return false;
  if (p === "*") return true;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1);
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return h === p;
}

function baseUrlAllowed(baseUrl: string, provider: ApprovedProvider): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  return provider.hosts.some((pattern) => hostMatches(host, pattern));
}

export interface OpenCodePreflightResult {
  models: ProviderModels[];
  selector?: string;
}

export async function preflightOpenCode(
  executable: string,
  env: Record<string, string>,
  providers: readonly ApprovedProvider[],
  selector?: string,
): Promise<OpenCodePreflightResult> {
  await requireOpenCode2(executable, env);
  const listed = await listOpenCodeModels(executable, env, providers);
  const allowedIds = new Set(providers.map((provider) => provider.id));
  const unapproved = listed.providers.filter((provider) => !allowedIds.has(provider));
  if (unapproved.length > 0) {
    throw new OpenCodePolicyError(
      `OpenCode's effective model list includes unapproved provider(s): ${unapproved.join(", ")}. Refusing to launch.`,
    );
  }
  const debugProviders = await openCodeDebugProviders(executable, env);
  const debugById = new Map(debugProviders.map((entry) => [entry.provider, entry.baseUrls]));
  for (const approved of providers) {
    const baseUrls = debugById.get(approved.id);
    if (!baseUrls || baseUrls.length === 0) {
      const effective = listed.models.some((entry) => entry.provider === approved.id && entry.models.length > 0);
      if (baseUrls !== undefined || effective) {
        throw new OpenCodePolicyError(
          `OpenCode provider "${approved.id}" has no base URL in its effective config. Refusing to launch.`,
        );
      }
      continue;
    }
    for (const baseUrl of baseUrls) {
      if (!baseUrlAllowed(baseUrl, approved)) {
        throw new OpenCodePolicyError(
          `OpenCode provider "${approved.id}" resolves to a host outside the approved policy. Refusing to launch.`,
        );
      }
    }
  }
  if (selector) {
    const slash = selector.indexOf("/");
    const provider = slash > 0 ? selector.slice(0, slash) : "";
    const model = slash > 0 ? selector.slice(slash + 1) : "";
    const found = listed.models.find((entry) => entry.provider === provider)?.models.includes(model);
    if (!found) {
      throw new OpenCodePolicyError(`Selected model "${selector}" is not in OpenCode's effective model list.`);
    }
  }
  return { models: listed.models, selector };
}

export async function openCodeSessionModel(
  executable: string,
  sessionId: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  try {
    const version = await requireOpenCode2(executable, env);
    void version;
    const cmd = sessionId.startsWith("ses_")
      ? [executable, "session", "export", sessionId, "--standalone"]
      : [executable, "export", sessionId, "--standalone"];
    const safeEnv = clearedEnv(env);
    safeEnv.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
    safeEnv.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    safeEnv.OPENCODE_DISABLE_MODELS_FETCH = "1";
    safeEnv.OPENCODE_DISABLE_AUTOUPDATE = "1";
    safeEnv.OPENCODE_DISABLE_SHARE = "1";
    safeEnv.OPENCODE_DISABLE_CLAUDE_CODE = "1";
    const res = await runText(cmd, safeEnv, 10_000);
    if (res.code !== 0) return undefined;
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      const model = record.model && typeof record.model === "object" ? (record.model as Record<string, unknown>) : undefined;
      const provider = model?.providerID ?? model?.provider ?? record.providerID ?? record.provider;
      const id = model?.id ?? model?.modelID ?? model?.modelId ?? record.modelID ?? record.modelId;
      if (typeof provider === "string" && typeof id === "string") return `${provider}/${id}`;
      const info = record.info && typeof record.info === "object" ? (record.info as Record<string, unknown>) : undefined;
      const infoModel = info?.model && typeof info.model === "object" ? (info.model as Record<string, unknown>) : undefined;
      const infoProvider = infoModel?.providerID ?? infoModel?.provider;
      const infoId = infoModel?.id ?? infoModel?.modelID ?? infoModel?.modelId;
      if (typeof infoProvider === "string" && typeof infoId === "string") return `${infoProvider}/${infoId}`;
    }
    const info = parsed.info && typeof parsed.info === "object" ? (parsed.info as Record<string, unknown>) : undefined;
    const infoModel = info?.model && typeof info.model === "object" ? (info.model as Record<string, unknown>) : undefined;
    if (typeof infoModel?.providerID === "string" && typeof infoModel?.id === "string") {
      return `${infoModel.providerID}/${infoModel.id}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
