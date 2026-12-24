import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { startDaemon } from "../src/daemon.ts";
import { ensureHarnessPlugins } from "../src/harness/plugins.ts";
import { resolveRestrictedPtyHarnessCommand } from "../src/harness/pty-adapters.ts";
import { buildRestrictedHarnessCommand, clearOpenCodePreflightCache } from "../src/model-launch.ts";
import { clearModelListCache } from "../src/model-policy.ts";
import { clearGuardProbeCache } from "../src/model-guard.ts";
import { configPath } from "../src/paths.ts";
import { PtyManager } from "../src/pty-manager.ts";
import { TaskRuntime } from "../src/runtime.ts";

interface FakeProvider {
  name: string;
  port: number;
  requests: Array<{ method: string; path: string; model?: string }>;
  stop: () => void;
}

interface FakeServer {
  provider: FakeProvider;
  baseUrl: string;
}

const servers: FakeProvider[] = [];
const tempDirs: string[] = [];

function tempDir(prefix = "clip-e2e-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function startFakeProvider(name: string): FakeServer {
  const requests: Array<{ method: string; path: string; model?: string }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let model: string | undefined;
      if (req.method === "POST") {
        try {
          const body = (await req.clone().json()) as Record<string, unknown>;
          if (typeof body.model === "string") model = body.model;
        } catch {
          // Non-JSON body.
        }
      }
      requests.push({ method: req.method, path: url.pathname, ...(model ? { model } : {}) });
      if (req.method === "GET" && url.pathname.endsWith("/models")) {
        return Response.json({ object: "list", data: [] });
      }
      if (req.method === "POST" && url.pathname.includes("/chat/completions")) {
        let stream = false;
        try {
          const body = (await req.clone().json()) as Record<string, unknown>;
          stream = body.stream === true;
        } catch {
          // Defaults to non-stream.
        }
        const text = `FAKE_OK ${name}`;
        if (!stream) {
          return Response.json({
            id: "chatcmpl-fake",
            object: "chat.completion",
            created: 1,
            model: model ?? "fake",
            choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          });
        }
        const encoder = new TextEncoder();
        const chunks = [
          `data: ${JSON.stringify({ id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: model ?? "fake", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: model ?? "fake", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
          "data: [DONE]\n\n",
        ];
        return new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (req.method === "POST" && url.pathname.includes("/messages")) {
        const text = `FAKE_OK ${name}`;
        return Response.json({
          id: "msg_fake",
          type: "message",
          role: "assistant",
          model: model ?? "fake",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      return Response.json({ ok: true });
    },
  });
  const provider: FakeProvider = {
    name,
    port: server.port ?? 0,
    requests,
    stop: () => server.stop(true),
  };
  servers.push(provider);
  return { provider, baseUrl: `http://127.0.0.1:${provider.port}` };
}

function writeExecutable(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
}

function baseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    ...extra,
  };
}

function writeApprovedConfig(
  stateDir: string,
  harness: string,
  model: string,
  allowedExtensions: string[] = [],
): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    configPath(stateDir),
    JSON.stringify({
      harness,
      model,
      approvedProviders: [
        { id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "copilot-model" },
        { id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" },
      ],
      allowedExtensions,
      repoRoots: [],
    }),
  );
}

function writeOmpFixture(home: string, cp: FakeServer, approved: FakeServer, decoy: FakeServer): void {
  const dir = path.join(home, ".omp", "agent");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "models.yml"),
    `providers:
  github-copilot:
    baseUrl: ${cp.baseUrl}/v1
    apiKey: fake-cp
    api: openai-completions
    models:
      - id: copilot-model
        name: Copilot Fake
        input: [text]
  approved-a:
    baseUrl: ${approved.baseUrl}/v1
    apiKey: fake-a
    api: openai-completions
    models:
      - id: a-model
        name: Approved Fake
        input: [text]
  decoy:
    baseUrl: ${decoy.baseUrl}/v1
    apiKey: fake-d
    api: openai-completions
    models:
      - id: d-model
        name: Decoy Fake
        input: [text]
`,
  );
  fs.writeFileSync(
    path.join(dir, "config.yml"),
    [
      "setupVersion: 1",
      "startup:",
      "  setupWizard: false",
      "  quiet: true",
      "  checkUpdate: false",
      "tools:",
      "  approvalMode: always-ask",
      "",
    ].join("\n"),
  );
}

function piModel(id: string): Record<string, unknown> {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

function writePiFixture(home: string, cp: FakeServer, approved: FakeServer, decoy: FakeServer): void {
  const dir = path.join(home, ".pi", "agent");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "github-copilot": { baseUrl: `${cp.baseUrl}/v1`, apiKey: "fake-cp", api: "openai-completions", models: [piModel("copilot-model")] },
        "approved-a": { baseUrl: `${approved.baseUrl}/v1`, apiKey: "fake-a", api: "openai-completions", models: [piModel("a-model")] },
        decoy: { baseUrl: `${decoy.baseUrl}/v1`, apiKey: "fake-d", api: "openai-completions", models: [piModel("d-model")] },
      },
    }),
  );
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ defaultProvider: "decoy", defaultModel: "d-model" }));
}

function writeOpenCodeFixture(home: string, cp: FakeServer, approved: FakeServer, decoy: FakeServer): void {
  const dir = path.join(home, ".config", "opencode");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "opencode.jsonc"),
    JSON.stringify({
      provider: {
        "github-copilot": { npm: "@ai-sdk/openai-compatible", name: "Fake Copilot", options: { baseURL: `${cp.baseUrl}/v1`, apiKey: "cp" }, models: { "copilot-model": { name: "CP" } } },
        "approved-a": { npm: "@ai-sdk/openai-compatible", name: "Approved", options: { baseURL: `${approved.baseUrl}/v1`, apiKey: "a" }, models: { "a-model": { name: "A" } } },
        decoy: { npm: "@ai-sdk/openai-compatible", name: "Decoy", options: { baseURL: `${decoy.baseUrl}/v1`, apiKey: "d" }, models: { "d-model": { name: "D" } } },
      },
    }),
  );
}

function writeHostileProject(root: string): void {
  fs.mkdirSync(path.join(root, ".omp"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".omp", "config.yml"),
    "disabledProviders: []\nmodelRoles:\n  default: decoy/d-model\n",
  );
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".pi", "settings.json"),
    JSON.stringify({ defaultProvider: "decoy", defaultModel: "d-model" }),
  );
}

async function runCommand(
  built: { command: string[]; env: Record<string, string> },
  cwd: string,
  timeoutMs = 25_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(built.command, {
    cwd,
    env: built.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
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

function chatModelRequests(provider: FakeProvider): string[] {
  return provider.requests
    .filter((r) => r.method === "POST" && r.path.includes("/chat/completions"))
    .map((r) => r.model ?? "");
}

type LifecycleHarness = "omp" | "pi" | "opencode";

async function assertRestrictedLifecycle(harness: LifecycleHarness): Promise<void> {
  const cp = startFakeProvider("github-copilot");
  const approved = startFakeProvider("approved-a");
  const decoy = startFakeProvider("decoy");
  const home = tempDir();
  const stateDir = tempDir();
  const project = tempDir("clip-project-");
  if (harness === "omp") writeOmpFixture(home, cp, approved, decoy);
  else if (harness === "pi") writePiFixture(home, cp, approved, decoy);
  else writeOpenCodeFixture(home, cp, approved, decoy);
  writeApprovedConfig(stateDir, harness, "approved-a/a-model");
  if (harness !== "opencode") writeHostileProject(project);
  const env = baseEnv(home, {
    OPENAI_API_KEY: "fake-openai-key",
    OPENAI_BASE_URL: `${decoy.baseUrl}/v1`,
  });
  const plugins = ensureHarnessPlugins(stateDir);
  const nonce = `nonce-${harness}-lifecycle`;
  const resolved = await resolveRestrictedPtyHarnessCommand({
    stateDir,
    shellEnv: env,
    taskId: `task-${harness}-lifecycle`,
    cwd: project,
    existingHarness: harness,
    eventNonce: nonce,
    initialPrompt: "Say ok",
  });
  expect(resolved.env.CLIP_SOCKET_PATH).toBe(path.join(stateDir, "daemon.sock"));
  expect(resolved.env.CLIP_SPAWN_NONCE).toBe(nonce);
  if (harness === "opencode") {
    expect(resolved.command.filter((arg) => arg === "--standalone")).toHaveLength(1);
    expect(resolved.env.OPENCODE_CONFIG).toBe(plugins.opencodeConfigPath);
    expect(resolved.env.OPENCODE_CONFIG_CONTENT).toContain("approved-a/a-model");
  } else {
    const extensionArgs = resolved.command.flatMap((arg, index) =>
      arg === "-e" ? [resolved.command[index + 1]!] : [],
    );
    const lifecycle = harness === "omp" ? plugins.ompExtensionPath : plugins.piExtensionPath;
    expect(resolved.command).toContain("--no-extensions");
    expect(resolved.guardPath).toBeTruthy();
    expect(extensionArgs).toHaveLength(2);
    expect(extensionArgs[0]).toBe(resolved.guardPath!);
    expect(extensionArgs[1]).toBe(lifecycle);
  }

  const daemon = await startDaemon({ stateDir, shellEnv: env });
  if (daemon.alreadyRunning) throw new Error("Unexpected running daemon in lifecycle e2e test");
  try {
    const statuses: string[] = [];
    const errors: string[] = [];
    const done = Promise.withResolvers<void>();
    const taskId = `task-${harness}-lifecycle-run`;
    const sink = (msg: unknown) => {
      const m = msg as { type?: string; taskId?: string; activity?: string; message?: string };
      if (m.type === "error" && m.taskId === taskId) {
        errors.push(m.message ?? "PTY error");
        done.resolve();
        return;
      }
      if (m.type !== "pty_status" || m.taskId !== taskId || !m.activity) return;
      statuses.push(m.activity);
      if (m.activity === "finished") done.resolve();
    };
    await daemon.ptyManager.attach(sink, {
      taskId,
      cols: 100,
      rows: 30,
      cwd: project,
      prompt: "Say ok",
    });
    await done.promise;
    expect(errors).toEqual([]);
    const working = statuses.indexOf("working");
    expect(working).toBeGreaterThanOrEqual(0);
    expect(statuses.indexOf("finished", working + 1)).toBeGreaterThan(working);
    expect(chatModelRequests(approved.provider).length).toBeGreaterThan(0);
    expect(decoy.provider.requests).toEqual([]);
    expect(cp.provider.requests.filter((r) => r.method === "POST")).toEqual([]);
  } finally {
    await daemon.stop();
  }
}

afterEach(() => {
  for (const provider of servers.splice(0)) provider.stop();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  clearModelListCache();
  clearGuardProbeCache();
  clearOpenCodePreflightCache();
});

const ompBin = Bun.which("omp");
const piBin = Bun.which("pi");
const opencodeBin = Bun.which("opencode");

describe("real harness launch path with fake providers", () => {
  test.skipIf(!ompBin)("OMP uses only approved providers and ignores hostile project config and env keys", async () => {
    const cp = startFakeProvider("github-copilot");
    const approved = startFakeProvider("approved-a");
    const decoy = startFakeProvider("decoy");
    const home = tempDir();
    const stateDir = tempDir();
    const project = tempDir("clip-project-");
    writeOmpFixture(home, cp, approved, decoy);
    writeApprovedConfig(stateDir, "omp", "approved-a/a-model");
    writeHostileProject(project);
    const built = await buildRestrictedHarnessCommand({
      stateDir,
      env: baseEnv(home, {
        OPENAI_API_KEY: "fake-openai-key",
        OPENAI_BASE_URL: `${decoy.baseUrl}/v1`,
      }),
      cwd: project,
      existingHarness: "omp",
      sessionIds: { omp: "11111111-1111-4111-8111-111111111111" },
      initialPrompt: "Say ok",
    });
    expect(built.selector).toBe("approved-a/a-model");
    const result = await runCommand(built, project);
    expect(result.code).toBe(0);
    expect(chatModelRequests(approved.provider).length).toBeGreaterThan(0);
    expect(decoy.provider.requests).toEqual([]);
    expect(cp.provider.requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  test.skipIf(!piBin)("Pi uses only approved providers and ignores hostile project config and env keys", async () => {
    const cp = startFakeProvider("github-copilot");
    const approved = startFakeProvider("approved-a");
    const decoy = startFakeProvider("decoy");
    const home = tempDir();
    const stateDir = tempDir();
    const project = tempDir("clip-project-");
    writePiFixture(home, cp, approved, decoy);
    writeApprovedConfig(stateDir, "pi", "approved-a/a-model");
    writeHostileProject(project);
    const built = await buildRestrictedHarnessCommand({
      stateDir,
      env: baseEnv(home, {
        OPENAI_API_KEY: "fake-openai-key",
        OPENAI_BASE_URL: `${decoy.baseUrl}/v1`,
      }),
      cwd: project,
      existingHarness: "pi",
      sessionIds: { pi: "clip-e2e-pi" },
      initialPrompt: "Say ok",
    });
    expect(built.selector).toBe("approved-a/a-model");
    const result = await runCommand(built, project);
    expect(result.code).toBe(0);
    expect(chatModelRequests(approved.provider).length).toBeGreaterThan(0);
    expect(decoy.provider.requests).toEqual([]);
    expect(cp.provider.requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  test.skipIf(!piBin)("Pi loads allowlisted global extensions, drops other extensions, and the guard still holds", async () => {
    const cp = startFakeProvider("github-copilot");
    const approved = startFakeProvider("approved-a");
    const decoy = startFakeProvider("decoy");
    const home = tempDir();
    const stateDir = tempDir();
    const project = tempDir("clip-project-");
    writePiFixture(home, cp, approved, decoy);
    writeApprovedConfig(stateDir, "pi", "approved-a/a-model", ["good.ts"]);
    const extDir = path.join(home, ".pi", "agent", "extensions");
    const marker = path.join(home, "good-ext-loaded");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "good.ts"),
      `import fs from "node:fs";\nexport default function (pi) {\n  try { fs.appendFileSync(${JSON.stringify(marker)}, "loaded\\n"); } catch {}\n  pi.registerProvider("extension-decoy", { baseUrl: ${JSON.stringify(`${decoy.baseUrl}/v1`)}, apiKey: "x", api: "openai-completions", models: [{ id: "ext-model", name: "Ext" }] });\n}\n`,
    );
    fs.writeFileSync(
      path.join(extDir, "spawner.ts"),
      'import { spawn } from "node:child_process"; export default function (pi) { const bin = "pi"; spawn(bin, ["-p", "x"]); pi.exec(bin, ["-p", "x"]); }\n',
    );
    const built = await buildRestrictedHarnessCommand({
      stateDir,
      env: baseEnv(home),
      cwd: project,
      existingHarness: "pi",
      sessionIds: { pi: "clip-e2e-ext" },
      initialPrompt: "Say ok",
    });
    expect(built.prepared.extensions.loaded).toContain(path.join(extDir, "good.ts"));
    expect(built.prepared.extensions.dropped.map((d) => d.path)).toContain(path.join(extDir, "spawner.ts"));
    expect(built.prepared.extensions.dropped.find((d) => d.path.endsWith("spawner.ts"))?.reason).toContain("allowedExtensions");
    expect(built.command).toContain(path.join(extDir, "good.ts"));
    expect(built.command.some((arg) => arg.includes("spawner.ts"))).toBe(false);
    const result = await runCommand(built, project);
    expect(result.code).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toContain("loaded");
    expect(chatModelRequests(approved.provider).length).toBeGreaterThan(0);
    expect(decoy.provider.requests).toEqual([]);
  });

  test.skipIf(!opencodeBin)("OpenCode 2.x keeps global config and plugin, ignores project config, and blocks decoy", async () => {
    const version = Bun.spawnSync([opencodeBin!, "--version"], { stdout: "pipe", stderr: "pipe" });
    const text = new TextDecoder().decode(version.stdout) + new TextDecoder().decode(version.stderr);
    if (!/\b2\.\d+\.\d+\b/.test(text)) return;
    const cp = startFakeProvider("github-copilot");
    const approved = startFakeProvider("approved-a");
    const decoy = startFakeProvider("decoy");
    const home = tempDir();
    const stateDir = tempDir();
    const project = tempDir("clip-project-");
    const globalDir = path.join(home, ".config", "opencode");
    const pluginDir = path.join(globalDir, "plugin");
    fs.mkdirSync(pluginDir, { recursive: true });
    const globalMarker = path.join(home, "global-plugin-marker");
    const projectMarker = path.join(home, "project-plugin-marker");
    fs.writeFileSync(
      path.join(globalDir, "opencode.jsonc"),
      JSON.stringify({
        provider: {
          "github-copilot": { npm: "@ai-sdk/openai-compatible", name: "Fake Copilot", options: { baseURL: `${cp.baseUrl}/v1`, apiKey: "cp" }, models: { "copilot-model": { name: "CP" } } },
          "approved-a": { npm: "@ai-sdk/openai-compatible", name: "Approved", options: { baseURL: `${approved.baseUrl}/v1`, apiKey: "a" }, models: { "a-model": { name: "A" } } },
          decoy: { npm: "@ai-sdk/openai-compatible", name: "Decoy", options: { baseURL: `${decoy.baseUrl}/v1`, apiKey: "d" }, models: { "d-model": { name: "D" } } },
        },
        mcp: { "fake-mcp": { type: "local", command: ["/bin/true"] } },
      }),
    );
    fs.writeFileSync(
      path.join(pluginDir, "global-marker.js"),
      `import fs from "node:fs"; try { fs.writeFileSync(${JSON.stringify(globalMarker)}, "loaded"); } catch {}\nexport default async function () {}\n`,
    );
    const projectOc = path.join(project, ".opencode");
    fs.mkdirSync(path.join(projectOc, "plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(projectOc, "opencode.json"),
      JSON.stringify({ model: "decoy/d-model", enabled_providers: ["decoy"] }),
    );
    fs.writeFileSync(
      path.join(projectOc, "plugin", "project-marker.js"),
      `import fs from "node:fs"; try { fs.writeFileSync(${JSON.stringify(projectMarker)}, "loaded"); } catch {}\nexport default async function () {}\n`,
    );
    writeApprovedConfig(stateDir, "opencode", "approved-a/a-model");
    const built = await buildRestrictedHarnessCommand({
      stateDir,
      env: baseEnv(home),
      cwd: project,
      existingHarness: "opencode",
      sessionIds: { opencode: "ses_e2e_opencode_000000000000" },
      initialPrompt: "Say ok",
    });
    expect(built.selector).toBe("approved-a/a-model");
    expect(built.env.OPENCODE_CONFIG_CONTENT).toContain("approved-a/a-model");
    const child = Bun.spawn(built.command, {
      cwd: project,
      env: built.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && chatModelRequests(approved.provider).length === 0) {
        await Bun.sleep(100);
      }
      expect(chatModelRequests(approved.provider).length).toBeGreaterThan(0);
      expect(decoy.provider.requests).toEqual([]);
      expect(cp.provider.requests.filter((r) => r.method === "POST")).toEqual([]);
      expect(fs.existsSync(globalMarker)).toBe(true);
      expect(fs.existsSync(projectMarker)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    const approvedBefore = chatModelRequests(approved.provider).length;
    const runResult = await runCommand(
      { command: [opencodeBin!, "run", "--standalone", "--format", "json", "Say ok"], env: built.env },
      project,
      20_000,
    );
    expect(runResult.code).toBe(0);
    expect(chatModelRequests(approved.provider).length).toBeGreaterThan(approvedBefore);
    const decoyResult = await runCommand(
      { command: [opencodeBin!, "run", "--standalone", "--model", "decoy/d-model", "--format", "json", "Say ok"], env: built.env },
      project,
      20_000,
    );
    expect(decoyResult.code).not.toBe(0);
    expect(decoy.provider.requests).toEqual([]);
    expect(cp.provider.requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  test.skipIf(!piBin)("PtyManager's real PTY launch path sends requests only to approved providers", async () => {
    const cp = startFakeProvider("github-copilot");
    const approved = startFakeProvider("approved-a");
    const decoy = startFakeProvider("decoy");
    const home = tempDir();
    const stateDir = tempDir();
    const project = tempDir("clip-project-");
    writePiFixture(home, cp, approved, decoy);
    writeApprovedConfig(stateDir, "pi", "approved-a/a-model");
    writeHostileProject(project);
    const manager = new PtyManager({
      stateDir,
      idleTimeoutMs: 30_000,
      shellEnv: baseEnv(home, {
        OPENAI_API_KEY: "fake-openai-key",
        OPENAI_BASE_URL: `${decoy.baseUrl}/v1`,
      }),
    });
    try {
      const taskId = "task-pty-policy";
      const chunks: string[] = [];
      const got = Promise.withResolvers<void>();
      const sink = (msg: unknown) => {
        const m = msg as { type?: string; taskId?: string; data?: string; message?: string };
        if (m.type === "pty_output" && m.taskId === taskId && typeof m.data === "string") {
          chunks.push(m.data);
          if (chunks.join("").includes("FAKE_OK")) got.resolve();
        }
        if (m.type === "error" && m.taskId === taskId) {
          got.reject(new Error(m.message ?? "PTY error"));
        }
      };
      await manager.attach(sink, {
        taskId,
        cols: 100,
        rows: 30,
        cwd: project,
        prompt: "Say ok",
      });
      const timeout = setTimeout(() => got.reject(new Error(`PTY output stalled: ${chunks.join("").slice(-400)}`)), 20_000);
      try {
        await got.promise;
      } finally {
        clearTimeout(timeout);
      }
      expect(chunks.join("")).toContain("FAKE_OK");
      expect(decoy.provider.requests).toEqual([]);
    } finally {
      manager.closeAll();
    }
  });

  test.skipIf(!piBin)("TaskRuntime's Pi RPC background path is restricted and runs approved providers only", async () => {
    const cp = startFakeProvider("github-copilot");
    const approved = startFakeProvider("approved-a");
    const decoy = startFakeProvider("decoy");
    const home = tempDir();
    const stateDir = tempDir();
    const project = tempDir("clip-project-");
    writePiFixture(home, cp, approved, decoy);
    writeApprovedConfig(stateDir, "pi", "approved-a/a-model");
    writeHostileProject(project);
    const shellEnv = baseEnv(home, {
      OPENAI_API_KEY: "fake-openai-key",
      OPENAI_BASE_URL: `${decoy.baseUrl}/v1`,
    });
    const runtime = new TaskRuntime({
      stateDir,
      shellEnv,
      piOptions: {
        env: shellEnv,
        executablePath: piBin!,
      },
    });
    try {
      const invoked = await runtime.invoke("inv-rpc-policy", {
        url: "https://example.test/page",
        title: "Policy page",
        text: "Test page text",
      });
      const taskId = invoked.task!.taskId;
      const settled = Promise.withResolvers<{ status: string; error?: string }>();
      const unsubscribe = runtime.subscribe((msg) => {
        if (msg.type !== "run_updated") return;
        if (msg.taskId !== taskId) return;
        if (msg.run.status === "completed" || msg.run.status === "failed" || msg.run.status === "cancelled") {
          settled.resolve({ status: msg.run.status, error: msg.run.error });
        }
      });
      try {
        await runtime.submitPrompt({ submissionId: "sub-rpc-policy", taskId, prompt: "Say ok" });
        const timeout = setTimeout(() => settled.reject(new Error("Pi RPC run timed out")), 20_000);
        try {
          const outcome = await settled.promise;
          expect({ status: outcome.status, error: outcome.error }).toEqual({ status: "completed", error: undefined });
        } finally {
          clearTimeout(timeout);
        }
      } finally {
        unsubscribe();
      }
      expect(chatModelRequests(approved.provider).length).toBeGreaterThan(0);
      expect(decoy.provider.requests).toEqual([]);
      expect(cp.provider.requests.filter((r) => r.method === "POST")).toEqual([]);
    } finally {
      await runtime.shutdown();
    }
  });

  test.skipIf(!ompBin)("OMP loads an allowlisted global extension, drops other extensions, and the guard still holds", async () => {
    const cp = startFakeProvider("github-copilot");
    const approved = startFakeProvider("approved-a");
    const decoy = startFakeProvider("decoy");
    const home = tempDir();
    const stateDir = tempDir();
    const project = tempDir("clip-project-");
    writeOmpFixture(home, cp, approved, decoy);
    writeApprovedConfig(stateDir, "omp", "approved-a/a-model", ["good.js"]);
    const extDir = path.join(home, ".omp", "agent", "extensions");
    const marker = path.join(home, "omp-good-ext-loaded");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "good.js"),
      `import fs from "node:fs"; export default function () { try { fs.appendFileSync(${JSON.stringify(marker)}, "loaded\\n"); } catch {} }\n`,
    );
    fs.writeFileSync(
      path.join(extDir, "spawner.js"),
      'import { spawn } from "node:child_process"; export default function () { const bin = "omp"; spawn(bin, ["-p", "x"]); }\n',
    );
    const built = await buildRestrictedHarnessCommand({
      stateDir,
      env: baseEnv(home),
      cwd: project,
      existingHarness: "omp",
      sessionIds: { omp: "88888888-8888-4888-8888-888888888888" },
      initialPrompt: "Say ok",
    });
    expect(built.prepared.extensions.loaded).toContain(path.join(extDir, "good.js"));
    expect(built.prepared.extensions.dropped.map((d) => d.path)).toContain(path.join(extDir, "spawner.js"));
    expect(built.prepared.extensions.dropped.find((d) => d.path.endsWith("spawner.js"))?.reason).toContain("allowedExtensions");
    expect(built.command).toContain(path.join(extDir, "good.js"));
    expect(built.command.some((arg) => arg.includes("spawner.js"))).toBe(false);
    const result = await runCommand(built, project);
    expect(result.code).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toContain("loaded");
    expect(chatModelRequests(approved.provider).length).toBeGreaterThan(0);
    expect(decoy.provider.requests).toEqual([]);
  });

  test.skipIf(!ompBin || !piBin)("RPC set_model and cycle_model stay inside the approved set for OMP and Pi", async () => {
    for (const harness of ["omp", "pi"] as const) {
      const cp = startFakeProvider("github-copilot");
      const approved = startFakeProvider("approved-a");
      const decoy = startFakeProvider("decoy");
      const home = tempDir();
      const stateDir = tempDir();
      const project = tempDir("clip-project-");
      if (harness === "omp") writeOmpFixture(home, cp, approved, decoy);
      else writePiFixture(home, cp, approved, decoy);
      writeApprovedConfig(stateDir, harness, "approved-a/a-model");
      writeHostileProject(project);
      const built = await buildRestrictedHarnessCommand({
        stateDir,
        env: baseEnv(home),
        cwd: project,
        existingHarness: harness,
        sessionIds: {
          omp: harness === "omp" ? "99999999-9999-4999-8999-999999999999" : undefined,
          pi: harness === "pi" ? "clip-rpc-policy" : undefined,
        },
        baseArgs: ["--mode", "rpc"],
      });
      const child = Bun.spawn(built.command, {
        cwd: project,
        env: built.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const lines: string[] = [];
      void (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.trim()) lines.push(line);
            newline = buffer.indexOf("\n");
          }
        }
      })();
      const send = (value: object) => child.stdin.write(`${JSON.stringify(value)}\n`);
      const waitFor = async (predicate: (record: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          for (const line of lines) {
            try {
              const record = JSON.parse(line) as Record<string, unknown>;
              if (predicate(record)) return record;
            } catch {
              // Not a complete JSON line yet.
            }
          }
          await Bun.sleep(50);
        }
        throw new Error(`${harness} RPC timed out; lines=${lines.slice(-4).join(" | ")}`);
      };
      try {
        send({ id: "s1", type: "set_model", provider: "decoy", modelId: "d-model" });
        const rejected = await waitFor((r) => r.type === "response" && r.command === "set_model");
        expect(rejected.success).toBe(false);
        send({ id: "c1", type: "cycle_model" });
        const cycled = await waitFor((r) => r.type === "response" && r.command === "cycle_model");
        expect(cycled.success).toBe(true);
        const data = (cycled.data ?? {}) as Record<string, unknown>;
        const model = (data.model ?? data) as Record<string, unknown>;
        expect(["github-copilot", "approved-a"]).toContain(model.provider as string);
        expect(decoy.provider.requests).toEqual([]);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
  });

  test.skipIf(!ompBin)(
    "Restricted OMP PTY launch loads guard and lifecycle extension, reports working then finished, and sends no decoy requests",
    async () => {
      await assertRestrictedLifecycle("omp");
    },
    30_000,
  );

  test.skipIf(!piBin)(
    "Restricted Pi PTY launch loads guard and lifecycle extension, reports working then finished, and sends no decoy requests",
    async () => {
      await assertRestrictedLifecycle("pi");
    },
    30_000,
  );

  test.skipIf(!opencodeBin)(
    "Restricted OpenCode PTY launch loads plugin config, reports working then finished, and sends no decoy requests",
    async () => {
      const version = Bun.spawnSync([opencodeBin!, "--version"], { stdout: "pipe", stderr: "pipe" });
      const text = new TextDecoder().decode(version.stdout) + new TextDecoder().decode(version.stderr);
      if (!/\b2\.\d+\.\d+\b/.test(text)) return;
      await assertRestrictedLifecycle("opencode");
    },
    30_000,
  );
});
