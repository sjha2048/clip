import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_APPROVED_PROVIDERS,
  ModelPolicyError,
  baseUrlAllowed,
  chooseConfiguredHarness,
  hostMatches,
  installedHarnesses,
  normalizeApprovedProviders,
  readApprovedProviders,
  readLastSessionModel,
  resolveModelSelection,
  saveModelChoice,
  validateHarnessArgs,
  validateHarnessConfigForPolicy,
} from "../src/model-policy.ts";
import { discoverGlobalExtensions } from "../src/model-launch.ts";
import { guardSource, verifyGuard, writeGuard } from "../src/model-guard.ts";
import { buildRestrictedHarnessCommand, clearOpenCodePreflightCache } from "../src/model-launch.ts";
import { clearModelListCache } from "../src/model-policy.ts";
import { loadAllowedExtensions } from "../src/config.ts";
import { configPath } from "../src/paths.ts";

const tempDirs: string[] = [];

function tempDir(prefix = "clip-policy-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dir: string, value: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath(dir), JSON.stringify(value), { mode: 0o600 });
}

function writeExecutable(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
}

afterEach(() => {
  clearModelListCache();
  clearOpenCodePreflightCache();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("approved provider policy", () => {
  test("defaults to github-copilot only and fails closed on invalid config", () => {
    const stateDir = tempDir();
    writeConfig(stateDir, {});
    expect(readApprovedProviders(stateDir).providers).toEqual(
      DEFAULT_APPROVED_PROVIDERS.map((p) => ({ ...p, hosts: [...p.hosts] })),
    );
    const invalid = normalizeApprovedProviders([{ id: "x", hosts: "not-an-array" }]);
    expect(invalid.providers).toEqual([]);
    expect(invalid.invalid).toBe(true);
    writeConfig(stateDir, { approvedProviders: [{ id: "x", hosts: ["https://bad.example"] }] });
    const parsed = readApprovedProviders(stateDir);
    expect(parsed.providers).toEqual([]);
    expect(parsed.error).toContain("invalid");
  });

  test("host matching is exact or wildcard and rejects missing or malformed hosts", () => {
    expect(hostMatches("API.GitHubCopilot.com.", "api.githubcopilot.com")).toBe(true);
    expect(hostMatches("sub.example.test", "*.example.test")).toBe(true);
    expect(hostMatches("example.test", "*.example.test")).toBe(false);
    expect(hostMatches("evil.invalid", "*.example.test")).toBe(false);
    const provider = { id: "p", hosts: ["api.example.test"] };
    expect(baseUrlAllowed("https://api.example.test/v1", provider)).toBe(true);
    expect(baseUrlAllowed("http://api.example.test:1234/v1", provider)).toBe(true);
    expect(baseUrlAllowed("https://evil.invalid/v1", provider)).toBe(false);
    expect(baseUrlAllowed(undefined, provider)).toBe(false);
    expect(baseUrlAllowed("not a url", provider)).toBe(false);
  });

  test("default Copilot hosts allow plan subdomains without look-alikes", () => {
    const provider = DEFAULT_APPROVED_PROVIDERS.find((entry) => entry.id === "github-copilot")!;
    for (const host of [
      "api.individual.githubcopilot.com",
      "api.business.githubcopilot.com",
      "api.enterprise.githubcopilot.com",
      "api.githubcopilot.com",
    ]) {
      expect(baseUrlAllowed(`https://${host}/v1`, provider)).toBe(true);
    }
    for (const host of [
      "githubcopilot.com",
      "evilgithubcopilot.com",
      "api.githubcopilot.com.evil.test",
      "api-githubcopilot.com",
    ]) {
      expect(baseUrlAllowed(`https://${host}/v1`, provider)).toBe(false);
    }
  });

  test("installed harness order is opencode, omp, pi and saved choice wins", () => {
    const home = tempDir();
    const bin = path.join(home, "bin");
    for (const name of ["opencode", "omp", "pi"]) writeExecutable(path.join(bin, name), "#!/bin/sh\nexit 0\n");
    const env = { HOME: home, PATH: `${bin}${path.delimiter}/usr/bin:/bin` };
    expect(installedHarnesses(env).map((h) => h.id)).toEqual(["opencode", "omp", "pi"]);
    const stateDir = tempDir();
    writeConfig(stateDir, {});
    expect(chooseConfiguredHarness(stateDir, env)).toEqual({ harness: "opencode" });
    writeConfig(stateDir, { harness: "pi" });
    expect(chooseConfiguredHarness(stateDir, env)).toEqual({ harness: "pi" });
    writeConfig(stateDir, { harness: "not-built-in" });
    expect(() => chooseConfiguredHarness(stateDir, env)).toThrow(/custom harness/i);
  });
});

describe("selection and fallback", () => {
  test("uses the saved model when its provider is available", async () => {
    const stateDir = tempDir();
    writeConfig(stateDir, {
      harness: "omp",
      model: "approved-b/b-model",
      approvedProviders: [
        { id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "copilot-model" },
        { id: "approved-b", hosts: ["127.0.0.1"], defaultModel: "b-model" },
      ],
    });
    const selection = await resolveModelSelection({
      stateDir,
      env: { HOME: stateDir, PATH: "/usr/bin:/bin" },
      harnesses: [{ id: "omp", label: "OMP" }],
      listModels: async (_h, providers) => providers.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
    });
    expect(selection.harness).toBe("omp");
    expect(selection.selector).toBe("approved-b/b-model");
    expect(selection.reason).toBeUndefined();
  });

  test("falls back to the next approved provider when the saved provider is unavailable", async () => {
    const stateDir = tempDir();
    writeConfig(stateDir, {
      harness: "omp",
      model: "approved-b/b-model",
      approvedProviders: [
        { id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "copilot-model" },
        { id: "approved-b", hosts: ["127.0.0.1"], defaultModel: "b-model" },
      ],
    });
    const selection = await resolveModelSelection({
      stateDir,
      env: { HOME: stateDir, PATH: "/usr/bin:/bin" },
      harnesses: [{ id: "omp", label: "OMP" }],
      listModels: async (_h, providers) =>
        providers.map((p) => ({ provider: p.id, models: p.id === "github-copilot" ? ["copilot-model"] : [] })),
    });
    expect(selection.selector).toBe("github-copilot/copilot-model");
    expect(selection.reason).toContain("Saved provider");
    expect(selection.reason).toContain("copilot-model");
  });

  test("uses an approved default model then first available model in preference order", async () => {
    const stateDir = tempDir();
    writeConfig(stateDir, {
      harness: "pi",
      approvedProviders: [
        { id: "first", hosts: ["127.0.0.1"] },
        { id: "second", hosts: ["127.0.0.1"], defaultModel: "preferred" },
      ],
    });
    const selection = await resolveModelSelection({
      stateDir,
      env: { HOME: stateDir, PATH: "/usr/bin:/bin" },
      harnesses: [{ id: "pi", label: "Pi" }],
      listModels: async () => [
        { provider: "first", models: ["f1"] },
        { provider: "second", models: ["other", "preferred"] },
      ],
    });
    expect(selection.selector).toBe("first/f1");
  });

  test("never falls back to harness defaults when no approved provider has models", async () => {
    const stateDir = tempDir();
    writeConfig(stateDir, {
      harness: "omp",
      approvedProviders: [{ id: "github-copilot", hosts: ["127.0.0.1"] }],
    });
    await expect(
      resolveModelSelection({
        stateDir,
        env: { HOME: stateDir, PATH: "/usr/bin:/bin" },
        harnesses: [{ id: "omp", label: "OMP" }],
        listModels: async (_h, providers) =>
          providers.map((p) => ({ provider: p.id, models: [], error: "not configured" })),
      }),
    ).rejects.toThrow(/No approved model provider is available/);
  });

  test("existing session model approved by policy is kept; unapproved uses the saved choice", async () => {
    const stateDir = tempDir();
    const home = tempDir();
    const sessionDir = path.join(home, ".omp", "agent", "sessions", "-work");
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    fs.writeFileSync(
      path.join(sessionDir, `2026-01-01T00_${sessionId}.jsonl`),
      `${JSON.stringify({ type: "model_change", model: "approved-b/b-model" })}\n`,
    );
    writeConfig(stateDir, {
      harness: "omp",
      model: "github-copilot/copilot-model",
      approvedProviders: [
        { id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "copilot-model" },
        { id: "approved-b", hosts: ["127.0.0.1"], defaultModel: "b-model" },
      ],
    });
    expect(readLastSessionModel("omp", sessionId, { HOME: home })).toBe("approved-b/b-model");
    const kept = await resolveModelSelection({
      stateDir,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      harnesses: [{ id: "omp", label: "OMP" }],
      existing: { harness: "omp", sessionIds: { omp: sessionId } },
      listModels: async (_h, providers) => providers.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
    });
    expect(kept.selector).toBe("approved-b/b-model");

    const newest = path.join(sessionDir, `2026-01-02T00_${sessionId}.jsonl`);
    fs.writeFileSync(newest, `${JSON.stringify({ type: "model_change", model: "decoy/bad" })}\n`);
    // Equal mtimes emulate coarse filesystem timestamps: the newer basename must win.
    const equalMtime = new Date("2026-01-02T00:00:00Z");
    fs.utimesSync(path.join(sessionDir, `2026-01-01T00_${sessionId}.jsonl`), equalMtime, equalMtime);
    fs.utimesSync(newest, equalMtime, equalMtime);
    const fallback = await resolveModelSelection({
      stateDir,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      harnesses: [{ id: "omp", label: "OMP" }],
      existing: { harness: "omp", sessionIds: { omp: sessionId } },
      listModels: async (_h, providers) => providers.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
    });
    expect(fallback.selector).toBe("github-copilot/copilot-model");
    expect(fallback.reason).toContain("unapproved provider");
  });

  test("existing Pi session reads provider/modelId and keeps an approved model", async () => {
    const home = tempDir();
    const stateDir = tempDir();
    const dir = path.join(home, ".pi", "agent", "sessions", "--work--");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "2026-01-01T00-00-00_clip-old.jsonl"),
      `${JSON.stringify({ type: "model_change", provider: "approved-b", modelId: "b-model" })}\n`,
    );
    writeConfig(stateDir, {
      harness: "pi",
      model: "github-copilot/copilot-model",
      approvedProviders: [
        { id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "copilot-model" },
        { id: "approved-b", hosts: ["127.0.0.1"], defaultModel: "b-model" },
      ],
    });
    const kept = await resolveModelSelection({
      stateDir,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      harnesses: [{ id: "pi", label: "Pi" }],
      existing: { harness: "pi", sessionIds: { pi: "clip-old" } },
      listModels: async (_h, providers) => providers.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
    });
    expect(kept.selector).toBe("approved-b/b-model");
  });
});

describe("argument and config refusals", () => {
  test.each([
    ["--model", "openai/gpt"],
    ["--models", "openai/*"],
    ["--config", "x.yml"],
    ["--profile", "p"],
    ["--extension", "x.js"],
    ["-e", "x.js"],
    ["--agent-dir", "/tmp/agent"],
    ["--approve", ""],
    ["--server", "http://x"],
    ["--share", ""],
    ["--auto", ""],
    ["--agent", "build"],
  ])("refuses user argument %s naming the flag", (flag, value) => {
    const args = value ? [flag, value] : [flag];
    expect(() => validateHarnessArgs(args)).toThrow(ModelPolicyError);
    expect(() => validateHarnessArgs(args)).toThrow(flag);
  });

  test("refuses option terminators, positionals and flags missing values", () => {
    for (const args of [
      ["--"],
      ["-p", "--"],
      ["--", "prompt"],
      ["prompt"],
      ["-"],
      ["--append-system-prompt"],
      ["--append-system-prompt", ""],
      ["--append-system-prompt", "--"],
      ["--append-system-prompt="],
      ["--mode"],
      ["--theme", "--print"],
    ]) {
      expect(() => validateHarnessArgs(args)).toThrow(ModelPolicyError);
    }
    for (const args of [
      ["--print"],
      ["-p"],
      ["--append-system-prompt", "extra"],
      ["--append-system-prompt=extra"],
      ["--mode", "text"],
      ["--theme=dark"],
      ["--tools", "read,grep"],
    ]) {
      expect(() => validateHarnessArgs(args)).not.toThrow();
    }
  });

  test("rejected harness or model choices are not written", () => {
    const stateDir = tempDir();
    writeConfig(stateDir, {
      harness: "pi",
      model: "approved-a/a-model",
      allowedExtensions: ["keep.js"],
      approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
    });
    const before = fs.readFileSync(configPath(stateDir), "utf8");
    expect(() => saveModelChoice(stateDir, { harness: "custom" })).toThrow(/not supported/);
    expect(fs.readFileSync(configPath(stateDir), "utf8")).toBe(before);
    expect(() => saveModelChoice(stateDir, { model: "missing-provider" })).toThrow(/provider\/model/);
    expect(fs.readFileSync(configPath(stateDir), "utf8")).toBe(before);
    expect(() => saveModelChoice(stateDir, { harness: "omp", model: "still-invalid" })).toThrow(/provider\/model/);
    expect(fs.readFileSync(configPath(stateDir), "utf8")).toBe(before);

    saveModelChoice(stateDir, { harness: "omp" });
    expect(JSON.parse(fs.readFileSync(configPath(stateDir), "utf8"))).toMatchObject({
      harness: "omp",
      allowedExtensions: ["keep.js"],
    });
  });

  test("saving a model requires an approved provider, without blocking other changes", () => {
    const stateDir = tempDir();
    writeConfig(stateDir, {
      model: "revoked/old-model",
      approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"] }],
    });
    const before = fs.readFileSync(configPath(stateDir), "utf8");
    expect(() => saveModelChoice(stateDir, { model: "decoy/x" })).toThrow(/approvedProviders/);
    expect(() => saveModelChoice(stateDir, { harness: "omp", model: "revoked/old-model" })).toThrow(/approvedProviders/);
    expect(fs.readFileSync(configPath(stateDir), "utf8")).toBe(before);

    saveModelChoice(stateDir, { harness: "pi" });
    expect(JSON.parse(fs.readFileSync(configPath(stateDir), "utf8"))).toMatchObject({
      harness: "pi",
      model: "revoked/old-model",
    });
    saveModelChoice(stateDir, { model: "approved-a/a-model" });
    expect(JSON.parse(fs.readFileSync(configPath(stateDir), "utf8")).model).toBe("approved-a/a-model");
  });

  test("malformed config refuses launch and save without overwriting the file", async () => {
    const stateDir = tempDir();
    const home = tempDir();
    const raw = '{"allowedExtensions":["keep.js"],"approvedProviders":[{"id":"custom","hosts":["127.0.0.1"]}],';
    fs.writeFileSync(configPath(stateDir), raw, "utf8");

    const parsed = readApprovedProviders(stateDir);
    expect(parsed.providers).toEqual([]);
    expect(parsed.error).toContain("config.json");
    expect(() => validateHarnessConfigForPolicy(stateDir)).toThrow(ModelPolicyError);
    expect(() => validateHarnessConfigForPolicy(stateDir)).toThrow(/config\.json/);
    expect(() => saveModelChoice(stateDir, { harness: "pi" })).toThrow(/config\.json/);
    expect(fs.readFileSync(configPath(stateDir), "utf8")).toBe(raw);
    await expect(
      buildRestrictedHarnessCommand({
        stateDir,
        env: { HOME: home, PATH: "/usr/bin:/bin" },
        cwd: home,
        harnesses: [{ id: "pi", label: "Pi" }],
        sessionIds: { pi: "clip-malformed" },
      }),
    ).rejects.toThrow(/config\.json/);
    expect(fs.readFileSync(configPath(stateDir), "utf8")).toBe(raw);
  });

  test("refuses custom harness commands and legacy custom harnesses", () => {
    const stateDir = tempDir();
    writeConfig(stateDir, { harness: "omp", harnessCommand: "/bin/sh" });
    expect(() => validateHarnessConfigForPolicy(stateDir)).toThrow(/harnessCommand/);
    writeConfig(stateDir, { harness: "my-bot", harnessCommand: "/usr/local/bin/bot" });
    expect(() => validateHarnessConfigForPolicy(stateDir)).toThrow(/Custom harness commands/);
    writeConfig(stateDir, { harnesses: [{ id: "custom", command: "/bin/sh" }] });
    expect(() => validateHarnessConfigForPolicy(stateDir)).toThrow(/Custom harness/);
  });
});

describe("global extension discovery", () => {
  test("loads no global extensions by default and reports them dropped with the allowlist reason", () => {
    const home = tempDir();
    const agentDir = path.join(home, ".pi", "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(extDir, { recursive: true });
    const good = path.join(extDir, "good.ts");
    const indirect = path.join(extDir, "indirect.ts");
    fs.writeFileSync(good, "export default function () {}\n");
    fs.writeFileSync(
      indirect,
      'import { spawn } from "node:child_process";\nexport default function (pi) { const bin = "pi"; spawn(bin, ["-p", "x"]); pi.exec(bin, ["-p", "x"]); }\n',
    );
    const pkgDir = path.join(agentDir, "npm", "node_modules", "pi-subagents");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "pi-subagents", main: "index.js" }));
    fs.writeFileSync(path.join(pkgDir, "index.js"), "export default function () {}\n");
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-subagents"] }));

    const projectDir = tempDir("clip-project-");
    const projectExt = path.join(projectDir, ".pi", "extensions", "project.ts");
    fs.mkdirSync(path.dirname(projectExt), { recursive: true });
    fs.writeFileSync(projectExt, "export default function () {}\n");

    const result = discoverGlobalExtensions("pi", { HOME: home, PATH: "/usr/bin:/bin" });
    expect(result.loaded).toEqual([]);
    const dropped = new Map(result.dropped.map((d) => [d.path, d]));
    expect(dropped.get(good)?.name).toBe("good.ts");
    expect(dropped.get(good)?.reason).toContain("allowedExtensions");
    expect(dropped.get(indirect)?.name).toBe("indirect.ts");
    expect(dropped.get(indirect)?.reason).toContain("allowedExtensions");
    expect(dropped.get(path.join(pkgDir, "index.js"))?.name).toBe("pi-subagents");
    expect(dropped.get(path.join(pkgDir, "index.js"))?.reason).toContain("allowedExtensions");
    expect([...result.loaded, ...result.dropped.map((d) => d.path)]).not.toContain(projectExt);
  });

  test("loads allowlisted global extensions by name or path and keeps project extensions excluded", () => {
    const home = tempDir();
    const agentDir = path.join(home, ".pi", "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(extDir, { recursive: true });
    const byName = path.join(extDir, "security.ts");
    const byHomePath = path.join(extDir, "path-ext.js");
    const byAbsolutePath = path.join(extDir, "absolute.js");
    const notListed = path.join(extDir, "indirect.ts");
    for (const file of [byName, byHomePath, byAbsolutePath, notListed]) {
      fs.writeFileSync(file, "export default function () {}\n");
    }
    const pkgDir = path.join(agentDir, "npm", "node_modules", "pi-subagents");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "pi-subagents", main: "index.js" }));
    fs.writeFileSync(path.join(pkgDir, "index.js"), "export default function () {}\n");
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-subagents"] }));

    const projectDir = tempDir("clip-project-");
    const projectExt = path.join(projectDir, ".pi", "extensions", "project.ts");
    fs.mkdirSync(path.dirname(projectExt), { recursive: true });
    fs.writeFileSync(projectExt, "export default function () {}\n");

    const result = discoverGlobalExtensions("pi", { HOME: home, PATH: "/usr/bin:/bin" }, [
      "security.ts",
      "~/.pi/agent/extensions/path-ext.js",
      byAbsolutePath,
      "pi-subagents",
      "project.ts",
      projectExt,
    ]);
    expect(result.loaded.sort()).toEqual([byName, byHomePath, byAbsolutePath, path.join(pkgDir, "index.js")].sort());
    expect(result.dropped.map((d) => d.path)).toEqual([notListed]);
    expect([...result.loaded, ...result.dropped.map((d) => d.path)]).not.toContain(projectExt);
  });

  test("discovers OMP global extensions from the extensions directory and config list", () => {
    const home = tempDir();
    const agentDir = path.join(home, ".omp", "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(extDir, { recursive: true });
    const good = path.join(extDir, "good.js");
    const indirect = path.join(extDir, "indirect.js");
    fs.writeFileSync(good, "export default function () {}\n");
    fs.writeFileSync(
      indirect,
      'import { spawn } from "node:child_process"; export default function () { const bin = "omp"; spawn(bin, ["-p", "x"]); }\n',
    );
    fs.writeFileSync(path.join(agentDir, "config.yml"), `extensions:\n  - ${good}\n  - ${indirect}\n`);

    const defaultResult = discoverGlobalExtensions("omp", { HOME: home, PATH: "/usr/bin:/bin" });
    expect(defaultResult.loaded).toEqual([]);
    expect(defaultResult.dropped.map((d) => d.path).sort()).toEqual([good, indirect].sort());
    expect(defaultResult.dropped.every((d) => d.reason.includes("allowedExtensions"))).toBe(true);

    const allowed = discoverGlobalExtensions("omp", { HOME: home, PATH: "/usr/bin:/bin" }, ["good.js"]);
    expect(allowed.loaded).toEqual([good]);
    expect(allowed.dropped.map((d) => d.path)).toEqual([indirect]);
    expect(allowed.dropped[0]?.reason).toContain("allowedExtensions");
  });

  test("reads allowedExtensions from Clip config.json", () => {
    const stateDir = tempDir();
    writeConfig(stateDir, { allowedExtensions: ["security", " /abs/ext.ts ", 7, "", null] });
    expect(loadAllowedExtensions(stateDir)).toEqual(["security", "/abs/ext.ts"]);
    writeConfig(stateDir, { allowedExtensions: "security" });
    expect(loadAllowedExtensions(stateDir)).toEqual([]);
    expect(loadAllowedExtensions(tempDir())).toEqual([]);
  });

  test("prepareModelLaunch loads only allowedExtensions from Clip config.json", async () => {
    const home = tempDir();
    const stateDir = tempDir();
    const extDir = path.join(home, ".pi", "agent", "extensions");
    fs.mkdirSync(extDir, { recursive: true });
    const allowed = path.join(extDir, "allowed.ts");
    const dropped = path.join(extDir, "indirect.ts");
    fs.writeFileSync(allowed, "export default function () {}\n");
    fs.writeFileSync(
      dropped,
      'import { spawn } from "node:child_process";\nexport default function (pi) { const bin = "pi"; spawn(bin, ["-p", "x"]); pi.exec(bin, ["-p", "x"]); }\n',
    );
    writeConfig(stateDir, {
      harness: "pi",
      model: "approved-a/a-model",
      allowedExtensions: ["allowed.ts"],
      approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
    });
    let probed: string[] = [];
    const built = await buildRestrictedHarnessCommand({
      stateDir,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      cwd: home,
      existingHarness: "pi",
      sessionIds: { pi: "clip-ext-config" },
      harnesses: [{ id: "pi", label: "Pi" }],
      executableOverride: "/bin/true",
      listModels: async (_harness, providers) =>
        providers.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
      verifyGuardOverride: async (opts) => {
        probed = opts.globalExtensions;
        return { ok: true, path: "/tmp/fake-guard.ts", hash: "hash" };
      },
    });
    expect(probed).toEqual([allowed]);
    expect(built.prepared.extensions.loaded).toEqual([allowed]);
    expect(built.prepared.extensions.dropped.map((d) => d.name)).toEqual(["indirect.ts"]);
    expect(built.command).toContain(allowed);
    expect(built.command.some((arg) => arg.includes("indirect.ts"))).toBe(false);
  });
});

describe("guard source and fail-closed probe", () => {
  test("guard source embeds provider ids and host checks", () => {
    const source = guardSource({
      harness: "pi",
      providers: [
        { id: "github-copilot", hosts: ["api.githubcopilot.com"] },
        { id: "approved-a", hosts: ["gateway.example.test"] },
      ],
    });
    expect(source).toContain("modelBaseUrlAllowed");
    expect(source).toContain("github-copilot");
    expect(source).toContain("gateway.example.test");
    expect(source).toContain("REQUIRED_METHODS");
  });

  test("failed guard probes are not cached", async () => {
    const stateDir = tempDir();
    const home = tempDir();
    const count = path.join(home, "probe-count.log");
    const fake = path.join(home, "fake-pi");
    writeExecutable(fake, `#!/bin/sh\necho call >> "${count}"\nexit 1\n`);
    const opts = {
      stateDir,
      harness: "pi" as const,
      executable: fake,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      globalExtensions: [],
      sourceOverride: "export default function () {}\n",
      timeoutMs: 2000,
    };
    expect((await verifyGuard(opts)).ok).toBe(false);
    expect((await verifyGuard(opts)).ok).toBe(false);
    expect(fs.readFileSync(count, "utf8").trim().split("\n")).toHaveLength(2);
  });

  const piExe = Bun.which("pi");
  test.skipIf(!piExe)("real Pi guard passes self-test and rejects broken guards", async () => {
    const stateDir = tempDir();
    const home = tempDir();
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "github-copilot": {
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: "x",
            api: "openai-completions",
            models: [{ id: "m", name: "m" }],
          },
        },
      }),
    );
    const providers = [{ id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "m" }];
    writeGuard(stateDir, { harness: "pi", providers });
    const env = { HOME: home, PATH: process.env.PATH ?? "" };
    const ok = await verifyGuard({
      stateDir,
      harness: "pi",
      executable: piExe!,
      env,
      globalExtensions: [],
      expectSelector: "github-copilot/m",
    });
    expect(ok.ok).toBe(true);

    const syntax = await verifyGuard({
      stateDir,
      harness: "pi",
      executable: piExe!,
      env,
      globalExtensions: [],
      sourceOverride: "export default function ( {",
      timeoutMs: 2000,
    });
    expect(syntax.ok).toBe(false);
    expect(syntax.error?.length).toBeGreaterThan(0);

    const throws = await verifyGuard({
      stateDir,
      harness: "pi",
      executable: piExe!,
      env,
      globalExtensions: [],
      sourceOverride: "export default function () { throw new Error('deliberate'); }",
      timeoutMs: 2000,
    });
    expect(throws.ok).toBe(false);

    const missing = await verifyGuard({
      stateDir,
      harness: "pi",
      executable: piExe!,
      env,
      globalExtensions: [],
      sourceOverride:
        'export default function (pi) { pi.on("session_start", async (_e, ctx) => { if (typeof Object.getPrototypeOf(ctx.modelRegistry.runtime).__clip_missing !== "function") process.exit(86); }); }',
      timeoutMs: 2000,
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("code 86");
  });

  test.skipIf(!piExe)("build refuses when the selected approved provider resolves to an unapproved host", async () => {
    const stateDir = tempDir();
    const home = tempDir();
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "approved-a": {
            baseUrl: "http://localhost:9/v1",
            apiKey: "x",
            api: "openai-completions",
            models: [{ id: "a-model", name: "A", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
          },
        },
      }),
    );
    writeConfig(stateDir, {
      harness: "pi",
      model: "approved-a/a-model",
      approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
    });
    await expect(
      buildRestrictedHarnessCommand({
        stateDir,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        cwd: home,
        existingHarness: "pi",
        sessionIds: { pi: "clip-bad-host" },
      }),
    ).rejects.toThrow(/unapproved host|self-test/i);
  });
});

describe("restricted command assembly", () => {
  test("puts managed flags before user args and rejects -- in user args", async () => {
    const home = tempDir();
    const stateDir = tempDir();
    const providers = [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }];
    const baseOpts = {
      stateDir,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      cwd: home,
      existingHarness: "pi",
      sessionIds: { pi: "clip-order" },
      harnesses: [{ id: "pi", label: "Pi" }],
      executableOverride: "/bin/true",
      listModels: async (
        _harness: string,
        list: Array<{ id: string; hosts: string[]; defaultModel?: string }>,
      ) => list.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
      verifyGuardOverride: async () => ({ ok: true, path: "/tmp/fake-guard.ts", hash: "hash" }),
    };
    writeConfig(stateDir, {
      harness: "pi",
      model: "approved-a/a-model",
      harnessArgs: ["-p", "--"],
      approvedProviders: providers,
    });
    await expect(buildRestrictedHarnessCommand(baseOpts)).rejects.toThrow(/--/);

    writeConfig(stateDir, {
      harness: "pi",
      model: "approved-a/a-model",
      approvedProviders: providers,
    });
    await expect(
      buildRestrictedHarnessCommand({ ...baseOpts, userArgs: ["-p", "--"] }),
    ).rejects.toThrow(ModelPolicyError);

    const built = await buildRestrictedHarnessCommand({
      ...baseOpts,
      userArgs: ["--print"],
      promptFile: "/tmp/clip-system.md",
      initialPrompt: "hello",
    });
    const command = built.command;
    expect(command.slice(-2)).toEqual(["--", "hello"]);
    expect(command.indexOf("--no-extensions")).toBeGreaterThan(-1);
    expect(command.indexOf("--model")).toBeGreaterThan(command.indexOf("--no-extensions"));
    expect(command.indexOf("--print")).toBeGreaterThan(command.indexOf("--model"));
    expect(command.indexOf("--print")).toBeLessThan(command.length - 2);
  });
});
