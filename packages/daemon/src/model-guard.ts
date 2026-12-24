import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ApprovedProvider } from "@clip/shared";
import { ModelPolicyError } from "./model-policy.ts";

const GUARD_VERSION = 1;

export type GuardHarness = "omp" | "pi";

export interface GuardSpec {
  harness: GuardHarness;
  providers: ApprovedProvider[];
}

function policyJson(providers: ApprovedProvider[]): string {
  return JSON.stringify(providers.map((p) => ({ id: p.id, hosts: p.hosts, ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}) })));
}

function commonGuardPrelude(harness: GuardHarness, providers: ApprovedProvider[]): string {
  return `import fs from "node:fs";
const CLIP_HARNESS = ${JSON.stringify(harness)};
const CLIP_GUARD_VERSION = ${GUARD_VERSION};
const ALLOWED_PROVIDERS = ${policyJson(providers)};
const PROBE_FILE = process.env.CLIP_MODEL_GUARD_PROBE_FILE || "";
const PROBE_NONCE = process.env.CLIP_MODEL_GUARD_PROBE_NONCE || "";
const EXPECT_SELECTOR = process.env.CLIP_MODEL_GUARD_EXPECT || "";
const LOG_PATH = process.env.CLIP_MODEL_GUARD_LOG || "";
function logGuard(event) {
  if (!LOG_PATH) return;
  try { fs.appendFileSync(LOG_PATH, JSON.stringify({ harness: CLIP_HARNESS, ts: Date.now(), ...event }) + "\\n"); } catch {}
}
function writeProbe(ok, detail) {
  if (!PROBE_FILE) return;
  try {
    fs.writeFileSync(PROBE_FILE, JSON.stringify({ ok, nonce: PROBE_NONCE, harness: CLIP_HARNESS, version: CLIP_GUARD_VERSION, detail: detail || "" }), { mode: 0o600 });
  } catch {}
}
function guardFail(message) {
  writeProbe(false, message);
  logGuard({ event: "fail", message });
  process.exit(86);
}
function normalizeHost(value) {
  return String(value || "").trim().toLowerCase().replace(/\\.$/, "");
}
function hostMatches(host, pattern) {
  const h = normalizeHost(host);
  const p = normalizeHost(pattern);
  if (!h || !p) return false;
  if (p === "*") return true;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1);
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return h === p;
}
function approvedProvider(providerId) {
  if (typeof providerId !== "string" || !providerId) return undefined;
  return ALLOWED_PROVIDERS.find((p) => p.id === providerId);
}
function providerIdAllowed(providerId) {
  return Boolean(approvedProvider(providerId));
}
function modelBaseUrlAllowed(baseUrl, providerId) {
  const provider = approvedProvider(providerId);
  if (!provider || typeof baseUrl !== "string" || !baseUrl) return false;
  let host;
  try { host = new URL(baseUrl).hostname; } catch { return false; }
  if (!host) return false;
  return provider.hosts.some((pattern) => hostMatches(host, pattern));
}
function modelAllowed(model) {
  return Boolean(model && providerIdAllowed(model.provider) && modelBaseUrlAllowed(model.baseUrl, model.provider));
}
function blockedError(provider, modelId) {
  const err = new Error("CLIP_BLOCKED_PROVIDER: " + String(provider || "unknown") + (modelId ? "/" + modelId : "") + " is not an approved model provider or host");
  err.code = "CLIP_BLOCKED_PROVIDER";
  return err;
}
function runSelfTest(check) {
  try {
    const ok = check();
    if (!ok) return false;
    if (providerIdAllowed("__clip_unapproved_provider__")) throw new Error("allowlist admitted an unknown provider");
    if (modelBaseUrlAllowed("https://unapproved.invalid/v1", "__clip_unapproved_provider__")) throw new Error("host check admitted an unknown provider");
    if (hostMatches("evil.invalid", "*.approved.invalid") || !hostMatches("sub.approved.invalid", "*.approved.invalid") || !hostMatches("approved.invalid", "approved.invalid")) {
      throw new Error("host matcher self-test failed");
    }
    if (!ALLOWED_PROVIDERS.length) throw new Error("no approved providers");
    return true;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
`;
}

export function buildPiGuardSource(spec: GuardSpec): string {
  const prelude = commonGuardPrelude("pi", spec.providers);
  const required = [
    "getModels",
    "getAllModels",
    "getProviders",
    "getProvider",
    "getModel",
    "getModelOfType",
    "getModelsOfType",
    "getAvailableOfType",
    "getAllAvailable",
    "getAvailable",
    "getAvailableSnapshot",
    "checkAuth",
    "hasConfiguredAuth",
    "getProviderAuthStatus",
    "getAuth",
    "prepareRequest",
    "stream",
    "streamSimple",
    "complete",
    "classify",
    "generateImages",
    "resolveModel",
    "registerProvider",
    "registerNativeProvider",
    "setRuntimeApiKey",
  ];
  return `${prelude}
const REQUIRED_METHODS = ${JSON.stringify(required)};
const PATCHED = new WeakSet();
function installProto(proto) {
  if (!proto) throw new Error("ModelRuntime prototype is missing");
  if (PATCHED.has(proto)) return;
  for (const name of REQUIRED_METHODS) {
    if (typeof proto[name] !== "function") throw new Error("ModelRuntime." + name + " is missing; the harness version is not compatible with Clip's model guard");
  }
  PATCHED.add(proto);
  const filterModels = (list) => Array.isArray(list) ? list.filter(modelAllowed) : [];
  const filterMaybeAsync = (out) => {
    if (out && typeof out.then === "function") return out.then((value) => filterModels(value));
    return filterModels(out);
  };
  const checkProviderArg = (providerId, name) => {
    if (typeof providerId === "string" && providerId.length > 0 && !providerIdAllowed(providerId)) {
      logGuard({ event: "blocked_" + name, provider: providerId });
      return false;
    }
    return true;
  };
  const wrapModelList = (name, providerIndex) => {
    const orig = proto[name];
    proto[name] = function (...args) {
      const providerId = args[providerIndex];
      if (!checkProviderArg(providerId, name)) return [];
      return filterModels(orig.apply(this, args));
    };
  };
  const wrapModelAsyncList = (name, providerIndex) => {
    const orig = proto[name];
    proto[name] = function (...args) {
      const providerId = args[providerIndex];
      if (!checkProviderArg(providerId, name)) return [];
      return filterMaybeAsync(orig.apply(this, args));
    };
  };
  wrapModelList("getModels", 0);
  wrapModelList("getAllModels", 0);
  wrapModelList("getModelsOfType", 1);
  wrapModelAsyncList("getAvailableOfType", 1);
  wrapModelAsyncList("getAllAvailable", 0);
  const wrapModelLookup = (name, providerIndex) => {
    const orig = proto[name];
    proto[name] = function (...args) {
      const providerId = args[providerIndex];
      if (!checkProviderArg(providerId, name)) return undefined;
      const out = orig.apply(this, args);
      if (out && typeof out === "object" && typeof out.provider === "string" && !modelAllowed(out)) return undefined;
      return out;
    };
  };
  wrapModelLookup("getModel", 0);
  wrapModelLookup("getModelOfType", 1);
  const origGetProviders = proto.getProviders;
  proto.getProviders = function (...args) {
    const out = origGetProviders.apply(this, args);
    if (!Array.isArray(out)) return out;
    return out.filter((provider) => providerIdAllowed(provider?.id ?? provider?.provider ?? provider));
  };
  const origGetProvider = proto.getProvider;
  proto.getProvider = function (providerId, ...rest) {
    if (!providerIdAllowed(providerId)) {
      logGuard({ event: "blocked_getProvider", provider: providerId });
      return undefined;
    }
    const out = origGetProvider.call(this, providerId, ...rest);
    if (out && typeof out === "object" && typeof out.baseUrl === "string" && !modelBaseUrlAllowed(out.baseUrl, providerId)) {
      return undefined;
    }
    return out;
  };

  const origGetAvailable = proto.getAvailable;
  proto.getAvailable = async function (providerId, options) {
    if (typeof providerId === "string" && providerId.length > 0 && !providerIdAllowed(providerId)) {
      logGuard({ event: "blocked_getAvailable", provider: providerId });
      return [];
    }
    return filterModels(await origGetAvailable.call(this, providerId, options));
  };
  const origSnapshot = proto.getAvailableSnapshot;
  proto.getAvailableSnapshot = function (...args) {
    return filterModels(origSnapshot.apply(this, args));
  };
  const origCheckAuth = proto.checkAuth;
  proto.checkAuth = async function (providerId, ...rest) {
    if (!providerIdAllowed(providerId)) {
      logGuard({ event: "blocked_checkAuth", provider: providerId });
      return undefined;
    }
    return origCheckAuth.call(this, providerId, ...rest);
  };
  const origHasAuth = proto.hasConfiguredAuth;
  proto.hasConfiguredAuth = function (providerId, ...rest) {
    return providerIdAllowed(providerId) && origHasAuth.call(this, providerId, ...rest);
  };
  const origAuthStatus = proto.getProviderAuthStatus;
  proto.getProviderAuthStatus = function (providerId, ...rest) {
    if (!providerIdAllowed(providerId)) return { configured: false };
    return origAuthStatus.call(this, providerId, ...rest);
  };
  const origGetAuth = proto.getAuth;
  proto.getAuth = async function (providerOrModel, ...rest) {
    const provider = typeof providerOrModel === "string" ? providerOrModel : providerOrModel?.provider;
    if (!providerIdAllowed(provider)) {
      logGuard({ event: "blocked_getAuth", provider });
      return undefined;
    }
    const out = await origGetAuth.call(this, providerOrModel, ...rest);
    if (out && typeof out === "object" && typeof out.baseUrl === "string" && !modelBaseUrlAllowed(out.baseUrl, provider)) {
      logGuard({ event: "blocked_getAuth_host", provider });
      return undefined;
    }
    return out;
  };
  for (const name of ["prepareRequest", "stream", "streamSimple", "complete", "classify", "generateImages"]) {
    const orig = proto[name];
    proto[name] = function (model, ...rest) {
      if (!modelAllowed(model)) {
        logGuard({ event: "blocked_" + name, provider: model?.provider, model: model?.id, baseUrl: model?.baseUrl });
        throw blockedError(model?.provider, model?.id);
      }
      return orig.call(this, model, ...rest);
    };
  }
  const origResolve = proto.resolveModel;
  proto.resolveModel = async function (model, ...rest) {
    if (!modelAllowed(model)) {
      logGuard({ event: "blocked_resolveModel", provider: model?.provider, model: model?.id });
      throw blockedError(model?.provider, model?.id);
    }
    const out = await origResolve.call(this, model, ...rest);
    if (out?.model && !modelAllowed(out.model)) {
      logGuard({ event: "blocked_resolveModel_route", provider: out.model.provider, model: out.model.id });
      throw blockedError(out.model.provider, out.model.id);
    }
    return out;
  };
  const origRegister = proto.registerProvider;
  proto.registerProvider = function (providerId, config, ...rest) {
    if (!providerIdAllowed(providerId)) {
      logGuard({ event: "blocked_registerProvider", provider: providerId });
      throw blockedError(providerId);
    }
    if (config && typeof config === "object" && typeof config.baseUrl === "string" && !modelBaseUrlAllowed(config.baseUrl, providerId)) {
      logGuard({ event: "blocked_registerProvider_host", provider: providerId });
      throw blockedError(providerId);
    }
    return origRegister.call(this, providerId, config, ...rest);
  };
  const origRegisterNative = proto.registerNativeProvider;
  proto.registerNativeProvider = function (provider, ...rest) {
    if (!provider || !providerIdAllowed(provider.id)) {
      logGuard({ event: "blocked_registerNativeProvider", provider: provider?.id });
      throw blockedError(provider?.id);
    }
    return origRegisterNative.call(this, provider, ...rest);
  };
  const origSetKey = proto.setRuntimeApiKey;
  proto.setRuntimeApiKey = function (providerId, ...rest) {
    if (!providerIdAllowed(providerId)) {
      logGuard({ event: "blocked_setRuntimeApiKey", provider: providerId });
      throw blockedError(providerId);
    }
    return origSetKey.call(this, providerId, ...rest);
  };
}
function pickApproved(runtime) {
  const models = runtime.getAvailableSnapshot();
  for (const provider of ALLOWED_PROVIDERS) {
    const model = models.find((m) => m && m.provider === provider.id && modelAllowed(m));
    if (model) return model;
  }
  return undefined;
}
export default function (pi) {
  logGuard({ event: "loaded" });
  pi.on("session_start", async (_event, ctx) => {
    try {
      const runtime = ctx.modelRegistry && ctx.modelRegistry.runtime;
      if (!runtime) throw new Error("ctx.modelRegistry.runtime is missing");
      installProto(Object.getPrototypeOf(runtime));
      const selfTest = runSelfTest(() => {
        if (runtime.getModel("__clip_unapproved_provider__", "x") !== undefined) throw new Error("getModel admitted an unknown provider");
        if (runtime.hasConfiguredAuth("__clip_unapproved_provider__")) throw new Error("hasConfiguredAuth admitted an unknown provider");
        if (runtime.getProviderAuthStatus("__clip_unapproved_provider__").configured) throw new Error("getProviderAuthStatus admitted an unknown provider");
        const list = runtime.getAvailableSnapshot();
        if (!Array.isArray(list)) throw new Error("getAvailableSnapshot did not return an array");
        if (list.some((m) => m && typeof m.provider === "string" && !modelAllowed(m))) throw new Error("getAvailableSnapshot returned a disallowed model");
        return true;
      });
      if (selfTest !== true) throw new Error(String(selfTest));
      if (PROBE_FILE) {
        if (EXPECT_SELECTOR) {
          const slash = EXPECT_SELECTOR.indexOf("/");
          const provider = slash > 0 ? EXPECT_SELECTOR.slice(0, slash) : "";
          const modelId = slash > 0 ? EXPECT_SELECTOR.slice(slash + 1) : "";
          const selected = runtime.getModel(provider, modelId);
          if (!selected || !modelAllowed(selected)) {
            throw new Error("selected model " + EXPECT_SELECTOR + " is missing or resolves to an unapproved host");
          }
        }
        writeProbe(true, "selftest-ok");
        process.exit(0);
      }
      const current = ctx.model;
      logGuard({ event: "session_start", provider: current?.provider, model: current?.id, mode: ctx.mode });
      if (!modelAllowed(current)) {
        const pick = pickApproved(runtime);
        if (!pick) throw new Error("no approved model is available");
        let switched = false;
        try { switched = await pi.setModel(pick); } catch (err) { logGuard({ event: "switch_error", error: String(err) }); }
        logGuard({ event: "switch_model", from: current ? current.provider + "/" + current.id : null, to: pick.provider + "/" + pick.id, switched });
        if (!switched) throw new Error("could not switch to approved model " + pick.provider + "/" + pick.id);
      }
    } catch (err) {
      guardFail(err instanceof Error ? err.message : String(err));
    }
  });
}
`;
}

export function buildOmpGuardSource(spec: GuardSpec): string {
  const prelude = commonGuardPrelude("omp", spec.providers);
  const required = [
    "getAll",
    "getAvailable",
    "getAvailableForProviders",
    "find",
    "getProviderModels",
    "getDiscoverableProviders",
    "hasProvider",
    "getApiKey",
    "getApiKeyForProvider",
    "getApiKeyAndHeaders",
    "getApiKeyWithCredentialForProvider",
    "resolver",
    "getProviderBaseUrl",
    "registerProvider",
  ];
  return `${prelude}
const REQUIRED_METHODS = ${JSON.stringify(required)};
const ORIGINALS = new WeakMap();
function install(reg) {
  if (!reg) throw new Error("ctx.modelRegistry is missing");
  if (ORIGINALS.has(reg)) return ORIGINALS.get(reg);
  for (const name of REQUIRED_METHODS) {
    if (typeof reg[name] !== "function") throw new Error("ModelRegistry." + name + " is missing; the harness version is not compatible with Clip's model guard");
  }
  const orig = {};
  for (const name of REQUIRED_METHODS) orig[name] = reg[name].bind(reg);
  ORIGINALS.set(reg, orig);
  const filterModels = (list) => Array.isArray(list) ? list.filter(modelAllowed) : [];
  reg.getAll = (...args) => filterModels(orig.getAll(...args));
  reg.getAvailable = (...args) => filterModels(orig.getAvailable(...args));
  reg.getAvailableForProviders = (providers, kind) => {
    const filtered = new Set([...providers].map((p) => String(p).trim()).filter(providerIdAllowed));
    if (filtered.size === 0) return [];
    return filterModels(orig.getAvailableForProviders(filtered, kind));
  };
  reg.find = (provider, id) => {
    if (!providerIdAllowed(provider)) return undefined;
    const found = orig.find(provider, id);
    return found && modelAllowed(found) ? found : undefined;
  };
  reg.getProviderModels = (provider, ...rest) => {
    if (!providerIdAllowed(provider)) return [];
    return filterModels(orig.getProviderModels(provider, ...rest));
  };
  reg.getDiscoverableProviders = () => {
    const out = orig.getDiscoverableProviders();
    return Array.isArray(out) ? out.filter((p) => providerIdAllowed(typeof p === "string" ? p : p?.id)) : [];
  };
  reg.hasProvider = (provider) => providerIdAllowed(provider) && orig.hasProvider(provider);
  reg.getProviderBaseUrl = (provider) => {
    if (!providerIdAllowed(provider)) return undefined;
    const url = orig.getProviderBaseUrl(provider);
    return url && modelBaseUrlAllowed(url, provider) ? url : undefined;
  };
  reg.getApiKey = async (model, ...rest) => {
    if (!modelAllowed(model)) {
      logGuard({ event: "blocked_getApiKey", provider: model?.provider, model: model?.id, baseUrl: model?.baseUrl });
      return undefined;
    }
    return orig.getApiKey(model, ...rest);
  };
  reg.getApiKeyForProvider = async (provider, ...rest) => {
    if (!providerIdAllowed(provider)) {
      logGuard({ event: "blocked_getApiKeyForProvider", provider });
      return undefined;
    }
    return orig.getApiKeyForProvider(provider, ...rest);
  };
  reg.getApiKeyAndHeaders = async (model) => {
    if (!modelAllowed(model)) {
      logGuard({ event: "blocked_getApiKeyAndHeaders", provider: model?.provider, model: model?.id });
      return { ok: false, error: "CLIP_BLOCKED_PROVIDER: " + String(model?.provider || "unknown") };
    }
    return orig.getApiKeyAndHeaders(model);
  };
  reg.getApiKeyWithCredentialForProvider = async (provider, ...rest) => {
    if (!providerIdAllowed(provider)) {
      logGuard({ event: "blocked_getApiKeyWithCredentialForProvider", provider });
      return undefined;
    }
    return orig.getApiKeyWithCredentialForProvider(provider, ...rest);
  };
  reg.resolver = (model, ...rest) => {
    const provider = typeof model === "string" ? model : model?.provider;
    if (typeof model === "string" ? !providerIdAllowed(provider) : !modelAllowed(model)) {
      logGuard({ event: "blocked_resolver", provider, model: typeof model === "string" ? undefined : model?.id });
      return async () => undefined;
    }
    return orig.resolver(model, ...rest);
  };
  reg.registerProvider = (providerId, config, ...rest) => {
    if (!providerIdAllowed(providerId)) {
      logGuard({ event: "blocked_registerProvider", provider: providerId });
      throw blockedError(providerId);
    }
    if (config && typeof config === "object" && typeof config.baseUrl === "string" && !modelBaseUrlAllowed(config.baseUrl, providerId)) {
      logGuard({ event: "blocked_registerProvider_host", provider: providerId });
      throw blockedError(providerId);
    }
    return orig.registerProvider(providerId, config, ...rest);
  };
  return orig;
}
function pickApproved(reg) {
  const models = reg.getAvailable();
  for (const provider of ALLOWED_PROVIDERS) {
    const model = models.find((m) => m && m.provider === provider.id && modelAllowed(m));
    if (model) return model;
  }
  return undefined;
}
export default function (pi) {
  logGuard({ event: "loaded" });
  pi.on("session_start", async (_event, ctx) => {
    try {
      const reg = ctx.modelRegistry;
      install(reg);
      const selfTest = runSelfTest(() => {
        if (reg.find("__clip_unapproved_provider__", "x") !== undefined) throw new Error("find admitted an unknown provider");
        if (reg.hasProvider("__clip_unapproved_provider__")) throw new Error("hasProvider admitted an unknown provider");
        if (reg.getProviderBaseUrl("__clip_unapproved_provider__") !== undefined) throw new Error("getProviderBaseUrl admitted an unknown provider");
        const list = reg.getAvailable();
        if (!Array.isArray(list)) throw new Error("getAvailable did not return an array");
        if (list.some((m) => m && typeof m.provider === "string" && !modelAllowed(m))) throw new Error("getAvailable returned a disallowed model");
        const all = reg.getAll();
        if (!Array.isArray(all)) throw new Error("getAll did not return an array");
        if (all.some((m) => m && typeof m.provider === "string" && !modelAllowed(m))) throw new Error("getAll returned a disallowed model");
        return true;
      });
      if (selfTest !== true) throw new Error(String(selfTest));
      if (PROBE_FILE) {
        if (EXPECT_SELECTOR) {
          const slash = EXPECT_SELECTOR.indexOf("/");
          const provider = slash > 0 ? EXPECT_SELECTOR.slice(0, slash) : "";
          const modelId = slash > 0 ? EXPECT_SELECTOR.slice(slash + 1) : "";
          const selected = reg.find(provider, modelId);
          if (!selected || !modelAllowed(selected)) {
            throw new Error("selected model " + EXPECT_SELECTOR + " is missing or resolves to an unapproved host");
          }
        }
        writeProbe(true, "selftest-ok");
        process.exit(0);
      }
      const current = ctx.model;
      logGuard({ event: "session_start", provider: current?.provider, model: current?.id });
      if (!modelAllowed(current)) {
        const pick = pickApproved(reg);
        if (!pick) throw new Error("no approved model is available");
        let switched = false;
        try { switched = await pi.setModel(pick); } catch (err) { logGuard({ event: "switch_error", error: String(err) }); }
        logGuard({ event: "switch_model", from: current ? current.provider + "/" + current.id : null, to: pick.provider + "/" + pick.id, switched });
        if (!switched) throw new Error("could not switch to approved model " + pick.provider + "/" + pick.id);
      }
    } catch (err) {
      guardFail(err instanceof Error ? err.message : String(err));
    }
  });
}
`;
}

export function guardSource(spec: GuardSpec): string {
  return spec.harness === "omp" ? buildOmpGuardSource(spec) : buildPiGuardSource(spec);
}

export function guardHash(source: string): string {
  return crypto.createHash("sha256").update(source).digest("hex").slice(0, 16);
}

export function guardFilePath(stateDir: string, harness: GuardHarness): string {
  const dir = path.join(stateDir, "guards");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${harness}-guard.js`);
}

export function writeGuard(stateDir: string, spec: GuardSpec): { path: string; source: string; hash: string } {
  const source = guardSource(spec);
  const file = guardFilePath(stateDir, spec.harness);
  fs.writeFileSync(file, source, { mode: 0o600 });
  return { path: file, source, hash: guardHash(source) };
}

export interface GuardProbeResult {
  ok: boolean;
  path: string;
  hash: string;
  error?: string;
}

export interface GuardProbeOptions {
  stateDir: string;
  harness: GuardHarness;
  executable: string;
  env: Record<string, string>;
  globalExtensions: string[];
  /** Clip's own lifecycle extension, loaded with the same extension set as the launch. */
  lifecycleExtension?: string;
  /** Overrides guard source (for broken-guard tests). */
  sourceOverride?: string;
  /** The model selected by Clip; the probe verifies its resolved host is approved. */
  expectSelector?: string;
  /** OMP policy overlay to load during the probe, so env-key providers stay disabled. */
  ompConfigPath?: string;
  timeoutMs?: number;
}

const probeCache = new Map<string, Promise<GuardProbeResult>>();

export function clearGuardProbeCache(): void {
  probeCache.clear();
}

function harnessConfigSignature(harness: GuardHarness, env: Record<string, string>): string {
  const home = env.HOME || "";
  const files =
    harness === "pi"
      ? [".pi/agent/models.json", ".pi/agent/settings.json", ".pi/agent/auth.json"]
      : [".omp/agent/models.yml", ".omp/agent/config.yml"];
  return files
    .map((rel) => {
      const file = home ? `${home}/${rel}` : rel;
      try {
        const st = fs.statSync(file);
        return `${file}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${file}:missing`;
      }
    })
    .join("|");
}

function statSignature(file: string | undefined): string {
  if (!file) return "";
  try {
    const st = fs.statSync(file);
    return `${file}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${file}:missing`;
  }
}

/**
 * Load the guard with the real harness in --no-session, --mode rpc and self-test mode.
 * Nothing is prompted; a guard that fails to load, throws, or detects a missing method
 * writes a failure marker or never writes a success marker, and this rejects the launch.
 */
export function verifyGuard(opts: GuardProbeOptions): Promise<GuardProbeResult> {
  const source = opts.sourceOverride ?? fs.readFileSync(guardFilePath(opts.stateDir, opts.harness), "utf8");
  const hash = guardHash(source);
  const key = [
    opts.harness,
    opts.executable,
    statSignature(opts.executable),
    hash,
    opts.globalExtensions.join("|"),
    opts.lifecycleExtension ? statSignature(opts.lifecycleExtension) : "",
    opts.expectSelector ?? "",
    opts.ompConfigPath ? statSignature(opts.ompConfigPath) : "",
    harnessConfigSignature(opts.harness, opts.env),
    opts.env.HOME ?? "",
    opts.env.XDG_CONFIG_HOME ?? "",
    opts.env.PATH ?? "",
  ].join("\0");
  const cached = probeCache.get(key);
  if (cached) return cached;
  const holder: { tracked?: Promise<GuardProbeResult> } = {};
  const tracked = runGuardProbe(opts, source, hash)
    .catch((error) => ({
      ok: false,
      path: guardFilePath(opts.stateDir, opts.harness),
      hash,
      error: error instanceof Error ? error.message : String(error),
    }))
    .then((result) => {
      if (!result.ok && probeCache.get(key) === holder.tracked) probeCache.delete(key);
      return result;
    });
  holder.tracked = tracked;
  probeCache.set(key, tracked);
  return tracked;
}

async function runGuardProbe(opts: GuardProbeOptions, source: string, hash: string): Promise<GuardProbeResult> {
  const probeDir = path.join(opts.stateDir, "guards", "probe");
  fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
  const nonce = crypto.randomBytes(8).toString("hex");
  const marker = path.join(probeDir, `${opts.harness}-${process.pid}-${nonce}.json`);
  const guardPath = opts.sourceOverride ? path.join(probeDir, `${opts.harness}-${hash}.js`) : guardFilePath(opts.stateDir, opts.harness);
  if (opts.sourceOverride) fs.writeFileSync(guardPath, source, { mode: 0o600 });
  try {
    const extArgs: string[] = ["-e", guardPath];
    if (opts.lifecycleExtension) extArgs.push("-e", opts.lifecycleExtension);
    for (const ext of opts.globalExtensions) extArgs.push("-e", ext);
    const args =
      opts.harness === "omp"
        ? [
            "--offline",
            ...(opts.ompConfigPath ? ["--config", opts.ompConfigPath] : []),
            "--no-session",
            "--no-extensions",
            ...extArgs,
            "--mode",
            "rpc",
          ]
        : ["--no-session", "--no-extensions", ...extArgs, "--no-approve", "--mode", "rpc"];
    const env: Record<string, string> = {
      ...opts.env,
      CLIP_MODEL_GUARD_PROBE_FILE: marker,
      CLIP_MODEL_GUARD_PROBE_NONCE: nonce,
      ...(opts.expectSelector ? { CLIP_MODEL_GUARD_EXPECT: opts.expectSelector } : {}),
    };
    delete env.CLIP_MODEL_GUARD_LOG;
    const child = Bun.spawn([opts.executable, ...args], {
      cwd: opts.stateDir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: opts.timeoutMs ?? 12_000,
      killSignal: "SIGKILL",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    let markerData: { ok?: boolean; nonce?: string; harness?: string; detail?: string } | undefined;
    try {
      if (fs.existsSync(marker)) markerData = JSON.parse(fs.readFileSync(marker, "utf8"));
    } catch {
      // Treated as missing.
    }
    if (markerData?.ok === true && markerData.nonce === nonce && markerData.harness === opts.harness && code === 0) {
      return { ok: true, path: guardPath, hash };
    }
    const detail =
      (markerData?.detail || "").trim() ||
      stderr.trim().slice(-300) ||
      stdout.trim().slice(-300) ||
      `guard probe exited with code ${code} without a success marker`;
    return { ok: false, path: guardPath, hash, error: detail };
  } finally {
    try { fs.rmSync(marker, { force: true }); } catch {}
    if (opts.sourceOverride) {
      try { fs.rmSync(guardPath, { force: true }); } catch {}
    }
  }
}

/** Convenience used before accessing the network: throws a ModelPolicyError when the guard is unsafe. */
export async function requireVerifiedGuard(opts: GuardProbeOptions): Promise<{ path: string; hash: string }> {
  const result = await verifyGuard(opts);
  if (!result.ok) {
    throw new ModelPolicyError(`Model guard self-test failed: ${result.error ?? "unknown error"}`);
  }
  return { path: result.path, hash: result.hash };
}
