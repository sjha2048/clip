import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isClientMessage, type PtyActivity, type PtySessionState, type ServerMessage } from "@clip/shared";
import { ensureHarnessPlugins } from "../src/harness/plugins.ts";
import { PtyManager } from "../src/pty-manager.ts";

const HOME_DIR = os.homedir();
const tempDirs: string[] = [];
const managers: PtyManager[] = [];
const bridges: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeShortTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join("/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

function existsExecutable(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findOpenCode(): string | null {
  const candidates = [
    process.env.CLIP_TEST_OPENCODE_BIN,
    path.join(HOME_DIR, ".opencode/bin/opencode"),
  ];
  for (const candidate of candidates) {
    if (!existsExecutable(candidate)) continue;
    try {
      const res = Bun.spawnSync([candidate, "--help"], { stdout: "pipe", stderr: "pipe" });
      const text = `${new TextDecoder().decode(res.stdout)}${new TextDecoder().decode(res.stderr)}`;
      if (text.includes("--standalone")) return candidate;
    } catch {
      // Ignore broken candidates.
    }
  }
  return null;
}

function findOmp(): string | null {
  const candidates = [
    process.env.CLIP_TEST_OMP_BIN,
    path.join(HOME_DIR, ".local/bin/omp"),
    "/opt/homebrew/bin/omp",
  ];
  for (const candidate of candidates) {
    if (!existsExecutable(candidate)) continue;
    try {
      const res = Bun.spawnSync([candidate, "--version"], { stdout: "pipe", stderr: "pipe" });
      const text = `${new TextDecoder().decode(res.stdout)}${new TextDecoder().decode(res.stderr)}`;
      if (text.includes("19.8.14")) return candidate;
    } catch {
      // Ignore broken candidates.
    }
  }
  return null;
}

function findPi(): string | null {
  const candidates = [
    process.env.CLIP_TEST_PI_BIN,
    path.join(HOME_DIR, ".local/bin/pi"),
    "/opt/homebrew/bin/pi",
  ];
  for (const candidate of candidates) {
    if (existsExecutable(candidate)) return candidate;
  }
  return null;
}

const OPENCODE_BIN = findOpenCode();
const OMP_BIN = findOmp();
const PI_BIN = findPi();
const PI_NODE_BIN = path.join(HOME_DIR, ".local/share/pi-node/current/bin/node");
const HAS_PI_NODE = existsExecutable(PI_NODE_BIN);

const opencodeTest = OPENCODE_BIN ? test : test.skip;
const ompTest = OMP_BIN ? test : test.skip;
const piTest = PI_BIN && HAS_PI_NODE ? test : test.skip;

afterEach(() => {
  for (const manager of managers.splice(0)) manager.closeAll();
  for (const bridge of bridges.splice(0)) bridge.stop(true);
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class LifecycleCollector {
  readonly messages: ServerMessage[] = [];
  private readonly outputs = new Map<string, string>();
  private waiters: Array<{
    predicate: (msg: ServerMessage) => boolean;
    resolve: (msg: ServerMessage) => void;
    reject: (err: Error) => void;
    timer: Timer;
  }> = [];

  readonly sink = (msg: ServerMessage): void => {
    this.messages.push(msg);
    if (msg.type === "pty_output") {
      this.outputs.set(msg.taskId, (this.outputs.get(msg.taskId) ?? "") + msg.data);
    }
    for (let i = 0; i < this.waiters.length; i++) {
      const waiter = this.waiters[i]!;
      if (waiter.predicate(msg)) {
        clearTimeout(waiter.timer);
        this.waiters.splice(i, 1);
        waiter.resolve(msg);
        return;
      }
    }
  };

  waitForNew(predicate: (msg: ServerMessage) => boolean, timeoutMs = 20_000): Promise<ServerMessage> {
    const gate = Promise.withResolvers<ServerMessage>();
    const timer = setTimeout(() => {
      const idx = this.waiters.findIndex((w) => w.timer === timer);
      if (idx !== -1) this.waiters.splice(idx, 1);
      gate.reject(new Error("Timed out waiting for status"));
    }, timeoutMs);
    this.waiters.push({ predicate, resolve: gate.resolve, reject: gate.reject, timer });
    return gate.promise;
  }

  async waitForOutput(taskId: string, needle: string, timeoutMs = 20_000): Promise<void> {
    if ((this.outputs.get(taskId) ?? "").includes(needle)) return;
    await this.waitForNew(
      (msg) =>
        msg.type === "pty_output" &&
        msg.taskId === taskId &&
        (this.outputs.get(taskId) ?? "").includes(needle),
      timeoutMs,
    );
  }

  latestStatus(taskId: string): Extract<ServerMessage, { type: "pty_status" }> | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i]!;
      if (msg.type === "pty_status" && msg.taskId === taskId) return msg;
    }
    return undefined;
  }

  activities(taskId: string): PtyActivity[] {
    const out: PtyActivity[] = [];
    for (const msg of this.messages) {
      if (msg.type !== "pty_status" || msg.taskId !== taskId || !msg.activity) continue;
      if (out[out.length - 1] !== msg.activity) out.push(msg.activity);
    }
    return out;
  }
}

type RawPtyEvent = Record<string, unknown>;

class ClientEventCapture {
  readonly messages: RawPtyEvent[] = [];
  private active = 0;
  private readonly eventWaiters: Array<{
    predicate: (msg: RawPtyEvent) => boolean;
    resolve: (msg: RawPtyEvent) => void;
    reject: (err: Error) => void;
    timer: Timer;
  }> = [];
  private readonly idleWaiters: Array<() => void> = [];
  private readonly countWaiters: Array<{
    count: number;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: Timer;
  }> = [];

  constructor(socketPath: string) {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    const decoder = new TextDecoder();
    let buffer = "";
    const server = Bun.listen({
      unix: socketPath,
      socket: {
        open: () => {
          this.active += 1;
        },
        data: (_socket, data) => {
          buffer += decoder.decode(data, { stream: true });
          for (;;) {
            const newline = buffer.indexOf("\n");
            if (newline === -1) break;
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            try {
              const parsed: unknown = JSON.parse(line);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                this.messages.push(parsed as RawPtyEvent);
                this.resolveWaiters();
              }
            } catch {
              // Ignore malformed plugin messages.
            }
          }
        },
        close: () => {
          this.active = Math.max(0, this.active - 1);
          if (this.active === 0) {
            for (const resolve of this.idleWaiters.splice(0)) resolve();
          }
        },
        error(_socket, _error) {},
      },
    });
    bridges.push(server);
  }

  private resolveWaiters(): void {
    for (let i = 0; i < this.eventWaiters.length; i++) {
      const waiter = this.eventWaiters[i]!;
      const found = this.messages.find(waiter.predicate);
      if (!found) continue;
      clearTimeout(waiter.timer);
      this.eventWaiters.splice(i, 1);
      i--;
      waiter.resolve(found);
    }
    for (let i = 0; i < this.countWaiters.length; i++) {
      const waiter = this.countWaiters[i]!;
      if (this.messages.length < waiter.count) continue;
      clearTimeout(waiter.timer);
      this.countWaiters.splice(i, 1);
      i--;
      waiter.resolve();
    }
  }

  waitForCount(count: number, timeoutMs = 5000): Promise<void> {
    if (this.messages.length >= count) return Promise.resolve();
    const gate = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      const idx = this.countWaiters.findIndex((w) => w.timer === timer);
      if (idx !== -1) this.countWaiters.splice(idx, 1);
      gate.reject(new Error(`Timed out waiting for ${count} plugin events`));
    }, timeoutMs);
    this.countWaiters.push({ count, resolve: gate.resolve, reject: gate.reject, timer });
    return gate.promise;
  }

  async waitFor(predicate: (msg: RawPtyEvent) => boolean, timeoutMs = 5000): Promise<RawPtyEvent> {
    const existing = this.messages.find(predicate);
    if (existing) return existing;
    const gate = Promise.withResolvers<RawPtyEvent>();
    const timer = setTimeout(() => {
      const idx = this.eventWaiters.findIndex((w) => w.timer === timer);
      if (idx !== -1) this.eventWaiters.splice(idx, 1);
      gate.reject(new Error("Timed out waiting for plugin event"));
    }, timeoutMs);
    this.eventWaiters.push({ predicate, resolve: gate.resolve, reject: gate.reject, timer });
    return gate.promise;
  }

  waitIdle(timeoutMs = 5000): Promise<void> {
    if (this.active === 0) return Promise.resolve();
    const gate = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      const idx = this.idleWaiters.indexOf(onIdle);
      if (idx !== -1) this.idleWaiters.splice(idx, 1);
      gate.reject(new Error("Timed out waiting for plugin sockets to close"));
    }, timeoutMs);
    const onIdle = () => {
      clearTimeout(timer);
      gate.resolve();
    };
    this.idleWaiters.push(onIdle);
    return gate.promise;
  }
}

async function waitForActivity(
  collector: LifecycleCollector,
  taskId: string,
  activity: PtyActivity,
  fromIndex = 0,
  timeoutMs = 20_000,
): Promise<void> {
  const check = (): boolean => {
    for (let i = fromIndex; i < collector.messages.length; i++) {
      const msg = collector.messages[i]!;
      if (msg.type === "pty_status" && msg.taskId === taskId && msg.activity === activity) return true;
    }
    return false;
  };
  if (check()) return;
  await collector.waitForNew(
    (msg) => msg.type === "pty_status" && msg.taskId === taskId && msg.activity === activity,
    timeoutMs,
  );
}

async function waitForState(
  collector: LifecycleCollector,
  taskId: string,
  state: PtySessionState,
  fromIndex = 0,
  timeoutMs = 20_000,
): Promise<void> {
  const check = (): boolean => {
    for (let i = fromIndex; i < collector.messages.length; i++) {
      const msg = collector.messages[i]!;
      if (msg.type === "pty_status" && msg.taskId === taskId && msg.state === state) return true;
    }
    return false;
  };
  if (check()) return;
  await collector.waitForNew(
    (msg) => msg.type === "pty_status" && msg.taskId === taskId && msg.state === state,
    timeoutMs,
  );
}

async function respondToPrompt(
  manager: PtyManager,
  collector: LifecycleCollector,
  taskId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const latest = collector.latestStatus(taskId);
    if (!latest || (latest.activity !== "permission" && latest.activity !== "question")) return;
    // Integration test against real TUI rendering; wait one frame before sending Enter.
    await Bun.sleep(150);
    manager.input(taskId, "\r");
    try {
      await collector.waitForNew(
        (msg) =>
          msg.type === "pty_status" &&
          msg.taskId === taskId &&
          msg.activity !== undefined &&
          msg.activity !== "permission" &&
          msg.activity !== "question",
        1200,
      );
      return;
    } catch {
      // The prompt may need another key press (option select plus submit).
    }
  }
  throw new Error(`Prompt for ${taskId} was not resolved`);
}

function baseEnv(root: string, binDir: string, extra: Record<string, string> = {}): Record<string, string> {
  fs.mkdirSync(binDir, { recursive: true });
  return {
    HOME: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    PATH: `${binDir}:/usr/bin:/bin:/opt/homebrew/bin`,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: "en_US.UTF-8",
    USER: process.env.USER ?? "tester",
    PI_OFFLINE: "1",
    ...extra,
  };
}

function linkBinary(binDir: string, name: string, target: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  const resolved = fs.realpathSync(target);
  fs.symlinkSync(resolved, path.join(binDir, name));
}

function modelEntry(baseURL: string) {
  return {
    id: "probe",
    name: "Probe",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

function writeModelsJson(agentDir: string, baseURL: string): void {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          fake: {
            baseUrl: baseURL,
            api: "openai-completions",
            apiKey: "sk-fake",
            models: [modelEntry(baseURL)],
          },
        },
      },
      null,
      2,
    ),
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (!signal) return Bun.sleep(ms).then(() => true);
  const gate = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => gate.resolve(true), ms);
  const onAbort = () => {
    clearTimeout(timer);
    gate.resolve(false);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return gate.promise.finally(() => signal.removeEventListener("abort", onAbort));
}

class FakeProvider {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly port: number;

  constructor() {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.handle(req),
    });
    this.port = this.server.port!;
  }

  get baseURL(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  stop(): void {
    this.server.stop(true);
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET") {
      if (url.pathname.endsWith("/models")) {
        return Response.json({ object: "list", data: [{ id: "probe", object: "model", owned_by: "fake" }] });
      }
      return Response.json({ ok: true });
    }
    if (req.method !== "POST") return Response.json({ ok: true });
    const body = (await req.json().catch(() => ({}))) as {
      stream?: boolean;
      model?: string;
      messages?: Array<{ role?: string; content?: unknown }>;
      tools?: unknown[];
    };
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = messages
      .filter((m) => m?.role === "user")
      .map((m) => {
        if (typeof m.content === "string") return m.content;
        if (Array.isArray(m.content)) {
          return m.content
            .map((part) => {
              if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
                return part.text;
              }
              return "";
            })
            .join("");
        }
        return "";
      })
      .join("\n");
    const tools = (Array.isArray(body.tools) ? body.tools : [])
      .map((tool) => {
        if (!tool || typeof tool !== "object") return "";
        const record = tool as { type?: string; function?: { name?: string }; name?: string };
        return record.type === "function" && record.function?.name ? record.function.name : record.name ?? "";
      })
      .filter((name) => name.length > 0);
    const hasToolResult = messages.some((m) => m?.role === "tool");
    const isAux =
      lastUser.includes("</title-request>") ||
      lastUser.includes("</composer-prediction>") ||
      lastUser.includes("Reply with only the title.") ||
      lastUser.includes("Generate a title for this conversation:");

    if (isAux) return this.stream(body, { text: "Aux reply." });
    if (lastUser.includes("ERROR400")) {
      return Response.json(
        { error: { message: "fake invalid request", type: "invalid_request_error" } },
        { status: 400 },
      );
    }
    if (lastUser.includes("ERROR500")) {
      return Response.json(
        { error: { message: "fake server exploded", type: "server_error" } },
        { status: 500 },
      );
    }
    if (lastUser.includes("SLOW")) {
      const parts = ["Thinking ", ...Array.from({ length: 20 }, (_, i) => `chunk${i} `), "done."];
      return this.stream(body, { parts, delayMs: 450, signal: req.signal });
    }
    if (lastUser.includes("Say hello in one word.") && !hasToolResult) {
      return this.stream(body, { text: "CHILD_REPLY" });
    }
    if (hasToolResult) return this.stream(body, { text: "TOOLRESULT_OK" });
    if (lastUser.includes("SUBAGENT")) {
      if (tools.includes("subagent")) {
        return this.stream(body, {
          toolCall: {
            name: "subagent",
            args: { agent: "general", description: "child task", prompt: "Say hello in one word." },
          },
        });
      }
      if (tools.includes("task")) {
        return this.stream(body, {
          toolCall: {
            name: "task",
            args: {
              context: "probe context",
              tasks: [{ task: "Say hello in one word.", name: "sub", wake: "all" }],
            },
          },
        });
      }
    }

    if (lastUser.includes("PI_APPROVAL") && tools.includes("clip_permission")) {
      return this.stream(body, { toolCall: { name: "clip_permission", args: {} } });
    }
    if (lastUser.includes("PI_QUESTION") && tools.includes("clip_question")) {
      return this.stream(body, { toolCall: { name: "clip_question", args: {} } });
    }
    if (lastUser.includes("PERMISSION")) {
      const shellTool = tools.find((name) => name === "shell" || name === "bash");
      if (shellTool) {
        return this.stream(body, {
          toolCall: { name: shellTool, args: { command: "echo hello-from-fake-provider" } },
        });
      }
    }
    if (lastUser.includes("QUESTION")) {
      const questionTool = tools.find((name) => name === "question" || name === "ask");
      if (questionTool) {
        return this.stream(body, {
          toolCall: {
            name: questionTool,
            args: {
              questions: [
                {
                  question: "Which color do you prefer?",
                  header: "Color",
                  options: [
                    { label: "Red", description: "red" },
                    { label: "Blue", description: "blue" },
                  ],
                  multiple: false,
                },
              ],
            },
          },
        });
      }
    }
    return this.stream(body, { text: "Hello from fake provider." });
  }

  private async stream(
    body: { stream?: boolean; model?: string },
    opts: {
      text?: string;
      parts?: string[];
      delayMs?: number;
      signal?: AbortSignal;
      toolCall?: { name: string; args: unknown };
    },
  ): Promise<Response> {
    const model = body.model ?? "probe";
    const id = "chatcmpl-fake";
    const created = Math.floor(Date.now() / 1000);
    const parts = opts.parts ?? (opts.text !== undefined ? [opts.text] : []);
    if (body.stream === false) {
      const message: Record<string, unknown> = { role: "assistant", content: parts.join("") || null };
      if (opts.toolCall) {
        message.tool_calls = [
          {
            id: "call_fake_1",
            type: "function",
            function: { name: opts.toolCall.name, arguments: JSON.stringify(opts.toolCall.args) },
          },
        ];
      }
      return Response.json({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: opts.toolCall ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const chunk = (delta: Record<string, unknown>, finish: string | null = null) => {
          const payload = {
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        };
        try {
          chunk({ role: "assistant" });
          for (const part of parts) {
            if (opts.delayMs) {
              const alive = await sleepAbortable(opts.delayMs, opts.signal);
              if (!alive) return;
            }
            if (opts.signal?.aborted) return;
            chunk({ content: part });
          }
          if (opts.toolCall) {
            chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_fake_1",
                  type: "function",
                  function: { name: opts.toolCall.name, arguments: JSON.stringify(opts.toolCall.args) },
                },
              ],
            });
          }
          chunk({}, opts.toolCall ? "tool_calls" : "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch {
          try {
            controller.close();
          } catch {
            // Stream already closed.
          }
        }
      },
      cancel: () => {
        // Client cancelled the stream.
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "close",
      },
    });
  }
}

function startEventBridge(stateDir: string, manager: PtyManager): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const decoder = new TextDecoder();
  let buffer = "";
  const server = Bun.listen({
    unix: path.join(stateDir, "daemon.sock"),
    socket: {
      data(_socket, data) {
        buffer += decoder.decode(data, { stream: true });
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline === -1) break;
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (isClientMessage(parsed) && parsed.type === "pty_event") {
              manager.reportEvent(
                parsed.taskId,
                parsed.nonce,
                parsed.event,
                parsed.requestId,
                parsed.sessionId,
                parsed.parentId,
              );
            }
          } catch {
            // Ignore malformed bridge input.
          }
        }
      },
      open(_socket) {},
      close(_socket) {},
      error(_socket, _error) {},
    },
  });
  bridges.push(server);
}

function makeManager(stateDir: string, env: Record<string, string>): PtyManager {
  fs.mkdirSync(stateDir, { recursive: true });
  const manager = new PtyManager({
    stateDir,
    idleTimeoutMs: 1000,
    shellEnv: env,
    modelLaunch: { testOnlyUnrestricted: true },
  });
  managers.push(manager);
  startEventBridge(stateDir, manager);
  return manager;
}

async function interruptTask(manager: PtyManager, taskId: string): Promise<void> {
  manager.input(taskId, "\x1b");
  // Integration test against real TUI key handling: the harness needs one frame between Escapes.
  await Bun.sleep(200);
  manager.input(taskId, "\x1b");
}

function piUiExtensionSource(): string {
  return [
    "export default function (pi) {",
    "  pi.registerTool({",
    "    name: 'clip_permission',",
    "    label: 'Clip permission',",
    "    description: 'Ask the user to approve an action',",
    "    parameters: { type: 'object', properties: {}, additionalProperties: false },",
    "    async execute(toolCallId, params, signal, onUpdate, ctx) {",
    "      const ok = await ctx.ui.confirm('Approve?', 'Allow the fake action?');",
    "      return { content: [{ type: 'text', text: ok ? 'approved' : 'denied' }], details: {} };",
    "    },",
    "  });",
    "  pi.registerTool({",
    "    name: 'clip_question',",
    "    label: 'Clip question',",
    "    description: 'Ask the user a question',",
    "    parameters: { type: 'object', properties: {}, additionalProperties: false },",
    "    async execute(toolCallId, params, signal, onUpdate, ctx) {",
    "      const choice = await ctx.ui.select('Which color do you prefer?', ['Red', 'Blue']);",
    "      return { content: [{ type: 'text', text: String(choice) }], details: {} };",
    "    },",
    "  });",
    "}",
    "",
  ].join("\n");
}

describe("generated OMP extension main-agent gating", () => {
  test("subagent start and continuation reports do not emit working", async () => {
    const stateDir = makeShortTempDir("clip-omp-gate-");
    const pluginPaths = ensureHarnessPlugins(stateDir);
    const socketPath = path.join(stateDir, "daemon.sock");
    const capture = new ClientEventCapture(socketPath);
    const previous = {
      socket: process.env.CLIP_SOCKET_PATH,
      task: process.env.CLIP_TASK_ID,
      nonce: process.env.CLIP_SPAWN_NONCE,
    };
    process.env.CLIP_SOCKET_PATH = socketPath;
    process.env.CLIP_TASK_ID = "task-omp-gate";
    process.env.CLIP_SPAWN_NONCE = "nonce-omp-gate";
    try {
      // Dynamic import is required here: the test loads the generated temporary extension file.
      const mod = (await import(pathToFileURL(pluginPaths.ompExtensionPath).href)) as {
        default: (pi: unknown) => void;
      };
      const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
      mod.default({
        on(name: string, fn: (event: unknown, ctx: unknown) => void) {
          const list = handlers.get(name) ?? [];
          list.push(fn);
          handlers.set(name, list);
        },
      });
      const emit = (name: string, event: unknown, ctx: unknown): void => {
        for (const fn of handlers.get(name) ?? []) fn(event, ctx);
      };
      const mainCtx = { agent: { kind: "main" } };
      const subCtx = { agent: { kind: "sub" } };

      emit("agent_start", { type: "agent_start" }, mainCtx);
      emit(
        "agent_end",
        {
          type: "agent_end",
          messages: [{ role: "assistant", stopReason: "stop" }],
          willContinue: true,
          awaitingAsyncWork: true,
        },
        mainCtx,
      );
      await capture.waitForCount(2);

      emit("agent_start", { type: "agent_start" }, subCtx);
      emit(
        "agent_end",
        {
          type: "agent_end",
          messages: [{ role: "assistant", stopReason: "stop" }],
          willContinue: true,
          awaitingAsyncWork: true,
        },
        subCtx,
      );
      emit(
        "agent_end",
        { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] },
        subCtx,
      );
      emit(
        "agent_end",
        { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] },
        mainCtx,
      );
      await capture.waitFor((msg) => msg.event === "finished");
      await capture.waitIdle();
      expect(capture.messages.map((msg) => msg.event)).toEqual(["working", "working", "finished"]);
    } finally {
      if (previous.socket === undefined) delete process.env.CLIP_SOCKET_PATH;
      else process.env.CLIP_SOCKET_PATH = previous.socket;
      if (previous.task === undefined) delete process.env.CLIP_TASK_ID;
      else process.env.CLIP_TASK_ID = previous.task;
      if (previous.nonce === undefined) delete process.env.CLIP_SPAWN_NONCE;
      else process.env.CLIP_SPAWN_NONCE = previous.nonce;
    }
  });
});

describe("OpenCode 2.x lifecycle end to end", () => {
  function setupOpenCode(provider: FakeProvider) {
    const root = makeTempDir("clip-e2e-oc-");
    const binDir = path.join(root, "bin");
    linkBinary(binDir, "opencode", OPENCODE_BIN!);
    const env = baseEnv(root, binDir, { FAKE_API_KEY: "sk-fake" });
    const configDir = path.join(env.XDG_CONFIG_HOME!, "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "opencode.json"),
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          model: "fake/probe",
          providers: {
            fake: {
              name: "Fake",
              env: ["FAKE_API_KEY"],
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: provider.baseURL },
              models: { probe: { name: "Probe" } },
            },
          },
          permissions: [{ action: "shell", resource: "*", effect: "ask" }],
          update: "disable",
        },
        null,
        2,
      ),
    );
    const stateDir = makeShortTempDir("clip-oc-state-");
    const cwd = path.join(root, "work");
    fs.mkdirSync(cwd, { recursive: true });
    return { root, env, stateDir, cwd };
  }

  async function attach(
    manager: PtyManager,
    collector: LifecycleCollector,
    taskId: string,
    cwd: string,
    prompt: string,
  ): Promise<void> {
    await manager.attach(collector.sink, {
      taskId,
      cols: 120,
      rows: 40,
      harness: "opencode",
      cwd,
      prompt,
      title: "OpenCode E2E",
    });
  }

  opencodeTest(
    "normal turn, permission, question, error, interrupt",
    async () => {
      const provider = new FakeProvider();
      try {
        const normal = setupOpenCode(provider);
        const manager = makeManager(normal.stateDir, normal.env);
        const c1 = new LifecycleCollector();
        await attach(manager, c1, "task-oc-normal", normal.cwd, "HELLO please");
        await waitForActivity(c1, "task-oc-normal", "finished");
        expect(c1.activities("task-oc-normal")).toEqual(["working", "finished"]);
        manager.closeAll();

        const perm = setupOpenCode(provider);
        const permManager = makeManager(perm.stateDir, perm.env);
        const c2 = new LifecycleCollector();
        await attach(permManager, c2, "task-oc-perm", perm.cwd, "PERMISSION please");
        await waitForActivity(c2, "task-oc-perm", "permission");
        await respondToPrompt(permManager, c2, "task-oc-perm");
        await waitForActivity(c2, "task-oc-perm", "finished");
        expect(c2.activities("task-oc-perm")).toEqual(["working", "permission", "working", "finished"]);
        permManager.closeAll();

        const question = setupOpenCode(provider);
        const qManager = makeManager(question.stateDir, question.env);
        const c3 = new LifecycleCollector();
        await attach(qManager, c3, "task-oc-question", question.cwd, "QUESTION please");
        await waitForActivity(c3, "task-oc-question", "question");
        await respondToPrompt(qManager, c3, "task-oc-question");
        await waitForActivity(c3, "task-oc-question", "finished");
        expect(c3.activities("task-oc-question")).toEqual(["working", "question", "working", "finished"]);
        qManager.closeAll();

        const errorCase = setupOpenCode(provider);
        const eManager = makeManager(errorCase.stateDir, errorCase.env);
        const c4 = new LifecycleCollector();
        await attach(eManager, c4, "task-oc-error", errorCase.cwd, "ERROR400 please");
        await waitForActivity(c4, "task-oc-error", "failed");
        expect(c4.activities("task-oc-error")).toEqual(["working", "failed"]);
        eManager.closeAll();

        const slow = setupOpenCode(provider);
        const sManager = makeManager(slow.stateDir, slow.env);
        const c5 = new LifecycleCollector();
        await attach(sManager, c5, "task-oc-interrupt", slow.cwd, "SLOW please");
        await waitForActivity(c5, "task-oc-interrupt", "working");
        await interruptTask(sManager, "task-oc-interrupt");
        await waitForActivity(c5, "task-oc-interrupt", "interrupted");
        expect(c5.activities("task-oc-interrupt")).toEqual(["working", "interrupted"]);
        sManager.closeAll();

        const dismissPerm = setupOpenCode(provider);
        const dpManager = makeManager(dismissPerm.stateDir, dismissPerm.env);
        const c6 = new LifecycleCollector();
        await attach(dpManager, c6, "task-oc-dismiss-perm", dismissPerm.cwd, "PERMISSION please");
        await waitForActivity(c6, "task-oc-dismiss-perm", "permission");
        dpManager.input("task-oc-dismiss-perm", "\x1b");
        await waitForActivity(c6, "task-oc-dismiss-perm", "interrupted");
        expect(c6.activities("task-oc-dismiss-perm").at(-1)).toBe("interrupted");
        expect(c6.latestStatus("task-oc-dismiss-perm")?.activity).toBe("interrupted");
        dpManager.closeAll();

        const dismissQuestion = setupOpenCode(provider);
        const dqManager = makeManager(dismissQuestion.stateDir, dismissQuestion.env);
        const c7 = new LifecycleCollector();
        await attach(
          dqManager,
          c7,
          "task-oc-dismiss-question",
          dismissQuestion.cwd,
          "QUESTION please",
        );
        await waitForActivity(c7, "task-oc-dismiss-question", "question");
        dqManager.input("task-oc-dismiss-question", "\x1b");
        await waitForActivity(c7, "task-oc-dismiss-question", "interrupted");
        expect(c7.activities("task-oc-dismiss-question").at(-1)).toBe("interrupted");
        expect(c7.latestStatus("task-oc-dismiss-question")?.activity).toBe("interrupted");
        dqManager.closeAll();
      } finally {
        provider.stop();
      }
    },
    90_000,
  );
});

describe("OMP 19.8.14 lifecycle end to end", () => {
  function setupOmp(provider: FakeProvider) {
    const root = makeTempDir("clip-e2e-omp-");
    const binDir = path.join(root, "bin");
    linkBinary(binDir, "omp", OMP_BIN!);
    const agentDir = path.join(root, "agent");
    writeModelsJson(agentDir, provider.baseURL);
    fs.writeFileSync(
      path.join(agentDir, "config.yml"),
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
    const env = baseEnv(root, binDir, { PI_CODING_AGENT_DIR: agentDir });
    const stateDir = makeShortTempDir("clip-omp-state-");
    const cwd = path.join(root, "work");
    fs.mkdirSync(cwd, { recursive: true });
    return { root, env, stateDir, cwd };
  }

  async function attach(
    manager: PtyManager,
    collector: LifecycleCollector,
    taskId: string,
    cwd: string,
    prompt: string,
  ): Promise<void> {
    await manager.attach(collector.sink, {
      taskId,
      cols: 120,
      rows: 40,
      harness: "omp",
      cwd,
      prompt,
      title: "OMP E2E",
    });
  }

  ompTest(
    "normal turn, approval, ask tool, error, interrupt",
    async () => {
      const provider = new FakeProvider();
      try {
        const normal = setupOmp(provider);
        const manager = makeManager(normal.stateDir, normal.env);
        const c1 = new LifecycleCollector();
        await attach(manager, c1, "task-omp-normal", normal.cwd, "HELLO please");
        await waitForActivity(c1, "task-omp-normal", "finished");
        expect(c1.activities("task-omp-normal")).toEqual(["working", "finished"]);
        manager.closeAll();

        const sub = setupOmp(provider);
        const subManager = makeManager(sub.stateDir, sub.env);
        const cSub = new LifecycleCollector();
        await attach(subManager, cSub, "task-omp-subagent", sub.cwd, "SUBAGENT please");
        await waitForActivity(cSub, "task-omp-subagent", "permission");
        await respondToPrompt(subManager, cSub, "task-omp-subagent");
        await cSub.waitForOutput("task-omp-subagent", "TOOLRESULT_OK");
        await waitForActivity(cSub, "task-omp-subagent", "finished");
        expect(cSub.activities("task-omp-subagent")).toEqual([
          "working",
          "permission",
          "working",
          "finished",
        ]);
        subManager.closeAll();

        const perm = setupOmp(provider);
        const permManager = makeManager(perm.stateDir, perm.env);
        const c2 = new LifecycleCollector();
        await attach(permManager, c2, "task-omp-perm", perm.cwd, "PERMISSION please");
        await waitForActivity(c2, "task-omp-perm", "permission");
        await respondToPrompt(permManager, c2, "task-omp-perm");
        await waitForActivity(c2, "task-omp-perm", "finished");
        expect(c2.activities("task-omp-perm")).toEqual(["working", "permission", "working", "finished"]);
        permManager.closeAll();

        const question = setupOmp(provider);
        const qManager = makeManager(question.stateDir, question.env);
        const c3 = new LifecycleCollector();
        await attach(qManager, c3, "task-omp-question", question.cwd, "QUESTION please");
        await waitForActivity(c3, "task-omp-question", "question");
        await respondToPrompt(qManager, c3, "task-omp-question");
        await waitForActivity(c3, "task-omp-question", "finished");
        expect(c3.activities("task-omp-question")).toEqual(["working", "question", "working", "finished"]);
        qManager.closeAll();

        const errorCase = setupOmp(provider);
        const eManager = makeManager(errorCase.stateDir, errorCase.env);
        const c4 = new LifecycleCollector();
        await attach(eManager, c4, "task-omp-error", errorCase.cwd, "ERROR400 please");
        await waitForActivity(c4, "task-omp-error", "failed");
        expect(c4.activities("task-omp-error")).toEqual(["working", "failed"]);
        eManager.closeAll();

        const slow = setupOmp(provider);
        const sManager = makeManager(slow.stateDir, slow.env);
        const c5 = new LifecycleCollector();
        await attach(sManager, c5, "task-omp-interrupt", slow.cwd, "SLOW please");
        await waitForActivity(c5, "task-omp-interrupt", "working");
        await interruptTask(sManager, "task-omp-interrupt");
        await waitForActivity(c5, "task-omp-interrupt", "interrupted");
        expect(c5.activities("task-omp-interrupt")).toEqual(["working", "interrupted"]);
        sManager.closeAll();

        const deny = setupOmp(provider);
        const denyManager = makeManager(deny.stateDir, deny.env);
        const c6 = new LifecycleCollector();
        await attach(denyManager, c6, "task-omp-deny", deny.cwd, "PERMISSION please");
        await waitForActivity(c6, "task-omp-deny", "permission");
        denyManager.input("task-omp-deny", "\x1b");
        await waitForActivity(c6, "task-omp-deny", "finished");
        expect(c6.activities("task-omp-deny")).toEqual(["working", "permission", "working", "finished"]);
        denyManager.closeAll();

        const askDismiss = setupOmp(provider);
        const askManager = makeManager(askDismiss.stateDir, askDismiss.env);
        const c7 = new LifecycleCollector();
        await attach(askManager, c7, "task-omp-ask-dismiss", askDismiss.cwd, "QUESTION please");
        await waitForActivity(c7, "task-omp-ask-dismiss", "question");
        await interruptTask(askManager, "task-omp-ask-dismiss");
        await waitForActivity(c7, "task-omp-ask-dismiss", "interrupted");
        expect(c7.activities("task-omp-ask-dismiss").at(-1)).toBe("interrupted");
        expect(c7.latestStatus("task-omp-ask-dismiss")?.activity).toBe("interrupted");
        askManager.closeAll();
      } finally {
        provider.stop();
      }
    },
    90_000,
  );
});

describe("Pi 1.10.0 lifecycle end to end", () => {
  function setupPi(provider: FakeProvider) {
    const root = makeTempDir("clip-e2e-pi-");
    const binDir = path.join(root, "bin");
    linkBinary(binDir, "pi", PI_BIN!);
    const piNodeDir = path.dirname(PI_NODE_BIN);
    const agentDir = path.join(root, "agent");
    writeModelsJson(agentDir, provider.baseURL);
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ quietStartup: true }));
    const extensionsDir = path.join(agentDir, "extensions");
    fs.mkdirSync(extensionsDir, { recursive: true });
    fs.writeFileSync(path.join(extensionsDir, "clip-ui-test.js"), piUiExtensionSource());
    const env = baseEnv(root, binDir, {
      PI_CODING_AGENT_DIR: agentDir,
      PATH: `${binDir}:${piNodeDir}:/usr/bin:/bin:/opt/homebrew/bin`,
    });
    const stateDir = makeShortTempDir("clip-pi-state-");
    const cwd = path.join(root, "work");
    fs.mkdirSync(cwd, { recursive: true });
    return { root, env, stateDir, cwd };
  }

  async function attach(
    manager: PtyManager,
    collector: LifecycleCollector,
    taskId: string,
    cwd: string,
    prompt: string,
  ): Promise<void> {
    await manager.attach(collector.sink, {
      taskId,
      cols: 120,
      rows: 40,
      harness: "pi",
      cwd,
      prompt,
      title: "Pi E2E",
    });
  }

  piTest(
    "normal turn, extension UI confirm and select, error, interrupt",
    async () => {
      const provider = new FakeProvider();
      try {
        const normal = setupPi(provider);
        const manager = makeManager(normal.stateDir, normal.env);
        const c1 = new LifecycleCollector();
        await attach(manager, c1, "task-pi-normal", normal.cwd, "HELLO please");
        await waitForActivity(c1, "task-pi-normal", "finished");
        expect(c1.activities("task-pi-normal")).toEqual(["working", "finished"]);
        manager.closeAll();

        const approval = setupPi(provider);
        const aManager = makeManager(approval.stateDir, approval.env);
        const c2 = new LifecycleCollector();
        await attach(aManager, c2, "task-pi-approval", approval.cwd, "PI_APPROVAL please");
        await waitForActivity(c2, "task-pi-approval", "permission");
        await respondToPrompt(aManager, c2, "task-pi-approval");
        await waitForActivity(c2, "task-pi-approval", "finished");
        expect(c2.activities("task-pi-approval")).toEqual(["working", "permission", "working", "finished"]);
        aManager.closeAll();

        const question = setupPi(provider);
        const qManager = makeManager(question.stateDir, question.env);
        const c3 = new LifecycleCollector();
        await attach(qManager, c3, "task-pi-question", question.cwd, "PI_QUESTION please");
        await waitForActivity(c3, "task-pi-question", "question");
        await respondToPrompt(qManager, c3, "task-pi-question");
        await waitForActivity(c3, "task-pi-question", "finished");
        expect(c3.activities("task-pi-question")).toEqual(["working", "question", "working", "finished"]);
        qManager.closeAll();

        const errorCase = setupPi(provider);
        const eManager = makeManager(errorCase.stateDir, errorCase.env);
        const c4 = new LifecycleCollector();
        await attach(eManager, c4, "task-pi-error", errorCase.cwd, "ERROR400 please");
        await waitForActivity(c4, "task-pi-error", "failed");
        expect(c4.activities("task-pi-error")).toEqual(["working", "failed"]);
        eManager.closeAll();

        const slow = setupPi(provider);
        const sManager = makeManager(slow.stateDir, slow.env);
        const c5 = new LifecycleCollector();
        await attach(sManager, c5, "task-pi-interrupt", slow.cwd, "SLOW please");
        await waitForActivity(c5, "task-pi-interrupt", "working");
        await interruptTask(sManager, "task-pi-interrupt");
        await waitForActivity(c5, "task-pi-interrupt", "interrupted");
        expect(c5.activities("task-pi-interrupt")).toEqual(["working", "interrupted"]);
        sManager.closeAll();

        const dismissConfirm = setupPi(provider);
        const dcManager = makeManager(dismissConfirm.stateDir, dismissConfirm.env);
        const c6 = new LifecycleCollector();
        await attach(
          dcManager,
          c6,
          "task-pi-dismiss-confirm",
          dismissConfirm.cwd,
          "PI_APPROVAL please",
        );
        await waitForActivity(c6, "task-pi-dismiss-confirm", "permission");
        dcManager.input("task-pi-dismiss-confirm", "\x1b");
        await waitForActivity(c6, "task-pi-dismiss-confirm", "finished");
        expect(c6.activities("task-pi-dismiss-confirm")).toEqual([
          "working",
          "permission",
          "working",
          "finished",
        ]);
        dcManager.closeAll();

        const dismissSelect = setupPi(provider);
        const dsManager = makeManager(dismissSelect.stateDir, dismissSelect.env);
        const c7 = new LifecycleCollector();
        await attach(
          dsManager,
          c7,
          "task-pi-dismiss-select",
          dismissSelect.cwd,
          "PI_QUESTION please",
        );
        await waitForActivity(c7, "task-pi-dismiss-select", "question");
        dsManager.input("task-pi-dismiss-select", "\x1b");
        await waitForActivity(c7, "task-pi-dismiss-select", "finished");
        expect(c7.activities("task-pi-dismiss-select")).toEqual([
          "working",
          "question",
          "working",
          "finished",
        ]);
        dsManager.closeAll();
      } finally {
        provider.stop();
      }
    },
    90_000,
  );
});
