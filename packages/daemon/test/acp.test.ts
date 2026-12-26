import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { AcpClient, type AcpAgent, type AcpEvent, type AcpSession } from "../src/acp.ts";
import { ConfigFileError, loadAcpAgent, readConfigFile } from "../src/config.ts";
import { startDaemon, type StartDaemonResult } from "../src/daemon.ts";

const FAKE: AcpAgent = {
  id: "fake",
  command: process.execPath,
  args: [path.join(import.meta.dir, "fixtures/fake-acp-agent.ts")],
};

const tempDirs: string[] = [];
const clients: AcpClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.shutdown()));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  // Short, because a daemon's socket path has a small limit.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "clip-acp-")));
  tempDirs.push(dir);
  return dir;
}

function text(value: string): ContentBlock[] {
  return [{ type: "text", text: value }];
}

class Events {
  readonly all: AcpEvent[] = [];
  private waiting: Array<() => void> = [];

  readonly push = (event: AcpEvent): void => {
    this.all.push(event);
    for (const wake of this.waiting.splice(0)) wake();
  };

  /** The first event of this type at or after `from`, once there are `count` of them. */
  async next<T extends AcpEvent["type"]>(type: T, from = 0, count = 1): Promise<Extract<AcpEvent, { type: T }>> {
    for (;;) {
      const found = this.all.slice(from).filter((event): event is Extract<AcpEvent, { type: T }> => event.type === type);
      if (found.length >= count) return found[count - 1]!;
      const { promise, resolve } = Promise.withResolvers<void>();
      this.waiting.push(resolve);
      await promise;
    }
  }

  of<T extends AcpEvent["type"]>(type: T, from = 0): Array<Extract<AcpEvent, { type: T }>> {
    return this.all.slice(from).filter((event): event is Extract<AcpEvent, { type: T }> => event.type === type);
  }

  /** Message text in the order it arrived. */
  messages(from = 0): string[] {
    return this.of("update", from).flatMap(({ update }) =>
      "content" in update && update.content && !Array.isArray(update.content) && update.content.type === "text"
        ? [update.content.text]
        : [],
    );
  }
}

function setup(opts: { idleMs?: number; killGraceMs?: number; mode?: string } = {}) {
  const root = makeTempDir();
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd);
  const shellEnv = {
    PATH: process.env.PATH!,
    HOME: root,
    FAKE_ACP_DIR: root,
    ...(opts.mode ? { FAKE_ACP_MODE: opts.mode } : {}),
  };
  /** A client on this state dir. */
  const connect = () => {
    const client = new AcpClient({ shellEnv, stateDir: root, idleMs: opts.idleMs, killGraceMs: opts.killGraceMs });
    clients.push(client);
    return client;
  };
  let made: AcpClient | undefined;
  const events = new Events();
  const options = { agent: FAKE, cwd, env: { CLIP_TASK_ID: "task-1" }, onEvent: events.push };
  const log = (type?: string): Array<Record<string, any>> => {
    const file = path.join(root, "log.jsonl");
    if (!fs.existsSync(file)) return [];
    const records = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return type ? records.filter((record) => record.type === type) : records;
  };
  return {
    root,
    cwd,
    shellEnv,
    connect,
    /** Made on first use, for tests that need the state dir prepared before there is a client. */
    get client() {
      return (made ??= connect());
    },
    events,
    options,
    log,
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Polls, for what has no event: an idle stop is silent, and the agent writes its log from outside. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await Bun.sleep(5);
}

describe("ACP client with a scripted agent", () => {
  test("starts a session, prompts it and passes its updates through", async () => {
    const { client, events, options, log, cwd } = setup();
    const session = await client.start(options);
    expect(log("new")).toMatchObject([{ cwd, taskId: "task-1" }]);

    const page: ContentBlock = { type: "resource", resource: { uri: "https://example.com/pr/1", text: "PAGE" } };
    expect(await session.prompt([page, ...text("hello")])).toBe("end_turn");
    expect(events.all).toEqual([
      {
        type: "update",
        replay: false,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Answer to: hello [https://example.com/pr/1: PAGE]" },
        },
      },
    ]);
  });

  test("answers approvals with the chosen option, also several at once", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);

    const turn = session.prompt(text("APPROVE"));
    const approval = await events.next("approval");
    expect(approval.toolCall).toMatchObject({ toolCallId: "rm", title: "Run rm" });
    expect(approval.options).toEqual([
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ]);
    expect(() => session.approve(approval.requestId, "reject_always")).toThrow("not offered");
    expect(() => session.approve("unknown", "allow_once")).toThrow("No open approval");
    session.approve(approval.requestId, "allow_always");
    expect(() => session.approve(approval.requestId, "allow_always")).toThrow("No open approval");
    expect(await turn).toBe("end_turn");
    expect(events.of("approval_closed")).toEqual([{ type: "approval_closed", requestId: approval.requestId }]);
    expect(events.messages()).toEqual(["Chose allow_always"]);

    const from = events.all.length;
    const both = session.prompt(text("TWO"));
    const second = await events.next("approval", from, 2);
    const first = await events.next("approval", from);
    session.approve(second.requestId, "reject_once");
    session.approve(first.requestId, "allow_once");
    expect(await both).toBe("end_turn");
    expect(events.messages(from)).toEqual(["Chose allow_once and reject_once"]);
  });

  test("closes an approval the agent withdraws", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("WITHDRAW"));
    const approval = await events.next("approval");
    expect(await events.next("approval_closed")).toEqual({ type: "approval_closed", requestId: approval.requestId });
    expect(await turn).toBe("end_turn");
    expect(() => session.approve(approval.requestId, "allow_once")).toThrow("No open approval");
  });

  test("stops a running turn, with or without an open approval, and keeps the process", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    await session.stop();

    const streaming = session.prompt(text("STREAM"));
    await events.next("update");
    await session.stop();
    expect(await streaming).toBe("cancelled");

    const asking = session.prompt(text("APPROVE"));
    const approval = await events.next("approval");
    await session.stop();
    expect(await asking).toBe("cancelled");
    expect(events.of("approval_closed")).toEqual([{ type: "approval_closed", requestId: approval.requestId }]);
    await until(() => log("outcome").length === 1);
    expect(log("outcome")[0]!.outcome).toEqual({ outcome: "cancelled" });
    expect(log("cancel")).toHaveLength(2);

    expect(await session.prompt(text("still there"))).toBe("end_turn");
    expect(new Set(log().map((record) => record.pid)).size).toBe(1);
    expect(events.of("exited")).toEqual([]);
  });

  test("closes a session mid-turn and loads it again with its history", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    await session.prompt(text("hello"));
    const turn = session.prompt(text("STREAM"));
    await events.next("update", 1);
    const pid = log("new")[0]!.pid;

    await session.close();
    await session.close();
    expect(await turn).toBe("cancelled");
    expect(alive(pid)).toBe(false);
    expect(events.of("exited")).toEqual([{ type: "exited" }]);
    await expect(session.prompt(text("gone"))).rejects.toThrow("closed");

    const replay = new Events();
    const loaded = await client.load(session.id, { ...options, onEvent: replay.push });
    expect(loaded.id).toBe(session.id);
    expect(replay.messages()).toEqual(["hello", "Answer to: hello", "STREAM", "working"]);
    expect(replay.of("update").every((event) => event.replay)).toBe(true);

    const from = replay.all.length;
    expect(await loaded.prompt(text("again"))).toBe("end_turn");
    expect(replay.of("update", from)).toMatchObject([{ replay: false }]);
    expect(replay.messages(from)).toEqual(["Answer to: again"]);
  });

  test("reports a crash mid-turn once and reloads on the next prompt", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("CRASH"));
    await expect(turn).rejects.toThrow("Agent fake exited with code 3: boom: the model exploded");

    const approval = await events.next("approval");
    expect(events.of("approval_closed")).toEqual([{ type: "approval_closed", requestId: approval.requestId }]);
    expect(events.of("exited")).toEqual([
      { type: "exited", error: "Agent fake exited with code 3: boom: the model exploded" },
    ]);
    // Closed before the session is reported gone.
    expect(events.all.findIndex((e) => e.type === "approval_closed")).toBeLessThan(
      events.all.findIndex((e) => e.type === "exited"),
    );

    const from = events.all.length;
    expect(await session.prompt(text("back"))).toBe("end_turn");
    expect(events.messages(from)).toEqual(["Answer to: back"]);
    expect(log("load")[0]!.pid).not.toBe(log("new")[0]!.pid);
    expect(log("load")[0]!.taskId).toBe("task-1");
  });

  test("notices an agent that dies between turns", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    process.kill(log("new")[0]!.pid, "SIGKILL");
    expect(await events.next("exited")).toEqual({ type: "exited", error: "Agent fake exited on SIGKILL" });
    expect(await session.prompt(text("back"))).toBe("end_turn");
  });

  test("reports a message past the size limit instead of losing the session silently", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    await expect(session.prompt(text("HUGE"))).rejects.toThrow("33554432 byte limit");
    expect((await events.next("exited")).error).toContain("33554432 byte limit");
    expect(alive(log("new")[0]!.pid)).toBe(false);
    expect(await session.prompt(text("smaller"))).toBe("end_turn");
  });

  test("fails clearly on a missing command or folder, leaving no process", async () => {
    const { client, options, log, root } = setup();
    await expect(client.start({ ...options, agent: { ...FAKE, command: "no-such-agent" } })).rejects.toThrow(
      "Agent command not found: no-such-agent",
    );
    const missing = path.join(root, "nope");
    await expect(client.start({ ...options, cwd: missing })).rejects.toThrow(
      `Working directory does not exist: ${missing}`,
    );
    fs.writeFileSync(missing, "a file");
    await expect(client.load("any", { ...options, cwd: missing })).rejects.toThrow("Working directory does not exist");
    expect(log()).toEqual([]);
  });

  test("shows the real reason for agent errors", async () => {
    const { client, events, options, log } = setup();
    await expect(client.load("nope", options)).rejects.toThrow("Internal error: ACP session not found: nope");
    // The failed load released the ID, and its process is gone.
    await expect(client.load("nope", options)).rejects.toThrow("ACP session not found: nope");
    expect(log("load").map((record) => alive(record.pid))).toEqual([false, false]);

    const session = await client.start(options);
    await expect(session.prompt(text("FAIL"))).rejects.toThrow("Internal error: model unavailable");
    expect(await session.prompt(text("hello"))).toBe("end_turn");
    expect(events.of("exited")).toEqual([]);
  });

  test.each([
    ["no-load", "Agent fake cannot load sessions"],
    ["future", "speaks ACP version 2; Clip needs version 1"],
  ])("refuses a %s agent", async (mode, message) => {
    const { client, options } = setup({ mode });
    await expect(client.load("any", options)).rejects.toThrow(message);
  });

  test("refuses a second prompt without disturbing the first", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("APPROVE"));
    await expect(session.prompt(text("second"))).rejects.toThrow("A turn is already running");
    const approval = await events.next("approval");
    session.approve(approval.requestId, "allow_once");
    expect(await turn).toBe("end_turn");
    expect(log("prompt").map((record) => record.text)).toEqual(["APPROVE"]);
  });

  test("does not open one session twice, even when two loads race", async () => {
    const { client, options } = setup();
    const session = await client.start(options);
    await expect(client.load(session.id, options)).rejects.toThrow("already open");
    await session.close();

    const [first, second] = await Promise.allSettled([
      client.load(session.id, options),
      client.load(session.id, options),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: { message: `Session ${session.id} is already open` } });
  });

  test("ends an agent that ignores the cancel, and can prompt it again", async () => {
    const { client, events, options, log } = setup({ killGraceMs: 100 });
    const session = await client.start(options);
    const turn = session.prompt(text("STUBBORN"));
    await events.next("update");
    const pid = log("new")[0]!.pid;

    await session.stop();
    expect(await turn).toBe("cancelled");
    expect(alive(pid)).toBe(false);
    expect(log("sigterm")).toHaveLength(1);
    expect(events.of("exited")).toEqual([]);
    expect(await session.prompt(text("again"))).toBe("end_turn");
  });

  test("stops an idle process quietly and reloads it without repeating the history", async () => {
    const { client, events, options, log } = setup({ idleMs: 30 });
    const session = await client.start(options);
    await session.prompt(text("hello"));
    await until(() => !alive(log("new")[0]!.pid));
    expect(events.of("exited")).toEqual([]);

    const from = events.all.length;
    expect(await session.prompt(text("again"))).toBe("end_turn");
    expect(events.messages(from)).toEqual(["Answer to: again"]);
    expect(log("load")).toHaveLength(1);
  });

  test("does not stop a process that is waiting for an approval", async () => {
    const { client, events, options, log } = setup({ idleMs: 30 });
    const session = await client.start(options);
    const turn = session.prompt(text("APPROVE"));
    const approval = await events.next("approval");
    // Real time: nothing happens when an idle timer rightly stays unarmed, and the agent is a process.
    await Bun.sleep(100);
    session.approve(approval.requestId, "allow_once");
    expect(await turn).toBe("end_turn");
    expect(log("load")).toEqual([]);
  });

  test("waits for an idle process to be gone before loading the session again", async () => {
    const { client, options, log } = setup({ idleMs: 30 });
    const session = await client.start(options);
    await session.prompt(text("LINGER"));
    await until(() => log("sigterm").length === 1);

    expect(await session.prompt(text("again"))).toBe("end_turn");
    expect(log().map((record) => record.type).slice(2, 5)).toEqual(["sigterm", "exit", "load"]);
  });

  test("shutdown ends sessions that are still starting and refuses new ones", async () => {
    const { client, options, log } = setup({ mode: "hang" });
    const starting = client.start(options);
    const failed = expect(starting).rejects.toThrow("closed while it was being opened");
    await until(() => log("new").length === 1);

    await client.shutdown();
    await failed;
    expect(alive(log("new")[0]!.pid)).toBe(false);
    await expect(client.start(options)).rejects.toThrow("shut down");
  });

  test("does not reuse a process that answered after being told to end", async () => {
    const { client, events, options, log } = setup({ idleMs: 30, killGraceMs: 500 });
    const session = await client.start(options);
    const turn = session.prompt(text("TARDY"));
    await events.next("update");
    const pid = log("new")[0]!.pid;

    await session.stop();
    expect(await turn).toBe("cancelled");
    expect(alive(pid)).toBe(true);
    expect(await session.prompt(text("again"))).toBe("end_turn");
    expect(log().map((record) => record.type).slice(3, 6)).toEqual(["sigterm", "exit", "load"]);
    expect(events.of("exited")).toEqual([]);
  });

  test("reports the end once when the agent dies while being closed", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("DIE"));
    await events.next("update");

    await session.close();
    expect(await turn).toBe("cancelled");
    expect(events.of("exited")).toEqual([{ type: "exited" }]);
  });

  test("closes at once while a session is being reloaded", async () => {
    // A grace period far past the test's time limit, so that waiting it out fails.
    const { client, events, options, log } = setup({ idleMs: 30, killGraceMs: 60_000, mode: "hang-load" });
    const session = await client.start(options);
    await session.prompt(text("hello"));
    await until(() => !alive(log("new")[0]!.pid));
    const turn = session.prompt(text("again"));
    await until(() => log("load").length === 1);

    // Already cancelled by the time of the close, which must not wait for the grace either.
    const stopped = session.stop();
    await session.close();
    await stopped;
    expect(await turn).toBe("cancelled");
    expect(alive(log("load")[0]!.pid)).toBe(false);
    expect(events.of("exited")).toEqual([{ type: "exited" }]);
  });

  test("starts no process for a turn stopped while the last one is still leaving", async () => {
    const { client, options, log } = setup({ idleMs: 30 });
    const session = await client.start(options);
    await session.prompt(text("LINGER"));
    await until(() => log("sigterm").length === 1);

    const turn = session.prompt(text("never sent"));
    await session.stop();
    expect(await turn).toBe("cancelled");
    expect(log("load")).toEqual([]);
    expect(await session.prompt(text("again"))).toBe("end_turn");
    expect(log("prompt").map((record) => record.text)).toEqual(["LINGER", "again"]);
  });

  test.each(["STAY", "STUBBORN"])("ends the agent a killed daemon left running before loading (%s)", async (word) => {
    const context = setup({ killGraceMs: 500 });
    const { root, shellEnv, options, log } = context;
    // Stands in for the daemon: opens a session, gets the agent busy, and waits to be killed.
    const script = path.join(root, "daemon.ts");
    fs.writeFileSync(
      script,
      `import { AcpClient } from ${JSON.stringify(path.join(import.meta.dir, "../src/acp.ts"))};
const client = new AcpClient({ shellEnv: ${JSON.stringify(shellEnv)}, stateDir: ${JSON.stringify(root)} });
const session = await client.start({
  ...${JSON.stringify({ agent: FAKE, cwd: context.cwd, env: {} })},
  onEvent: (event) => {
    if (event.type === "approval" || event.type === "update") console.log(session.id);
  },
});
await session.prompt([{ type: "text", text: ${JSON.stringify(word)} }]);
`,
    );
    const daemon = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
    let pid: number | undefined;
    try {
      const { value } = await daemon.stdout.getReader().read();
      const sessionId = new TextDecoder().decode(value).trim();
      pid = log("new")[0]!.pid as number;
      daemon.kill("SIGKILL");
      await daemon.exited;
      expect(alive(pid)).toBe(true);
      expect(fs.readdirSync(path.join(root, "agents"))).toEqual([String(pid)]);

      const next = context.connect();
      const session = await next.load(sessionId, options);
      expect(alive(pid)).toBe(false);
      expect(log("sigterm")).toHaveLength(word === "STUBBORN" ? 1 : 0);
      await session.close();
      expect(fs.readdirSync(path.join(root, "agents"))).toEqual([]);
    } finally {
      daemon.kill("SIGKILL");
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  test("leaves a process alone that only has a recorded pid", async () => {
    const context = setup();
    const bystander = Bun.spawn(["sleep", "30"]);
    try {
      const records = path.join(context.root, "agents");
      fs.mkdirSync(records);
      fs.writeFileSync(path.join(records, String(bystander.pid)), "Thu Jan 1 00:00:00 1970");

      const session = await context.client.start(context.options);
      expect(bystander.signalCode).toBeNull();
      expect(alive(bystander.pid)).toBe(true);
      expect(fs.readdirSync(records)).not.toContain(String(bystander.pid));
      await session.close();
    } finally {
      bystander.kill("SIGKILL");
    }
  });

  test("survives a listener that throws", async () => {
    const { client, options } = setup();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const seen: string[] = [];
      const session: AcpSession = await client.start({
        ...options,
        onEvent: (event) => {
          seen.push(event.type);
          if (event.type === "approval") session.approve(event.requestId, "allow_once");
          throw new Error("listener bug");
        },
      });
      expect(await session.prompt(text("APPROVE"))).toBe("end_turn");
      await session.close();
      expect(seen).toEqual(["approval", "approval_closed", "update", "exited"]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("loadAcpAgent", () => {
  const write = (config: unknown): string => {
    const stateDir = makeTempDir();
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify(config));
    return stateDir;
  };

  test("knows omp without any config", () => {
    expect(loadAcpAgent(makeTempDir(), "omp")).toEqual({
      id: "omp",
      command: "omp",
      args: ["acp"],
      resume: ["--resume", "{sessionId}"],
    });
  });

  test("lets an entry in config.json replace the default and add agents", () => {
    const stateDir = write({ agents: { omp: { command: "/opt/omp" }, other: { command: "other", args: ["--acp"] } } });
    expect(loadAcpAgent(stateDir, "omp")).toEqual({ id: "omp", command: "/opt/omp", args: [] });
    expect(loadAcpAgent(stateDir, "other")).toEqual({ id: "other", command: "other", args: ["--acp"] });
  });

  test("rejects unknown agents and malformed entries", () => {
    expect(() => loadAcpAgent(write({}), "nope")).toThrow('Unknown agent "nope"');
    expect(() => loadAcpAgent(write({}), "toString")).toThrow('Unknown agent "toString"');
    for (const entry of [null, "omp acp", { args: ["acp"] }, { command: "omp", args: "acp" }]) {
      expect(() => loadAcpAgent(write({ agents: { omp: entry } }), "omp")).toThrow(ConfigFileError);
    }
    expect(() => loadAcpAgent(write({ agents: [] }), "omp")).toThrow(ConfigFileError);
  });
});

const OMP_BIN = Bun.which("omp");

/** An OpenAI-style model that asks to delete a file once, and records what it was sent. */
function fakeModel() {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return Response.json({ object: "list", data: [{ id: "probe", object: "model" }] });
      const body = (await req.json()) as { messages: Array<{ role: string }>; tools?: unknown[] };
      const all = JSON.stringify(body.messages);
      // Requests without tools are side jobs, such as naming the session.
      let delta: object = { content: "Aux reply." };
      let finish = "stop";
      if (body.tools?.length) {
        requests.push(all);
        if (all.includes("AGAIN")) delta = { content: "Second reply." };
        else if (body.messages.some((m) => m.role === "tool")) delta = { content: "Removed it." };
        else {
          const args = JSON.stringify({ command: "rm gone.txt", i: "Removing file" });
          delta = { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: args } }] };
          finish = "tool_calls";
        }
      }
      const chunk = (d: object, reason: string | null) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "probe", choices: [{ index: 0, delta: d, finish_reason: reason }] })}\n\n`;
      return new Response(`${chunk({ role: "assistant", ...delta }, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { requests, stop: () => server.stop(true), baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

/** An environment that shares nothing with the user's: omp only finds what is under `root`. */
function ompEnv(root: string, baseUrl: string): Record<string, string> {
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl,
          api: "openai-completions",
          apiKey: "sk-fake",
          models: [
            {
              id: "probe",
              name: "Probe",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(agentDir, "config.yml"),
    "setupVersion: 1\nstartup:\n  setupWizard: false\n  quiet: true\n  checkUpdate: false\n",
  );
  const dir = (name: string) => {
    const full = path.join(root, name);
    fs.mkdirSync(full);
    return full;
  };
  return {
    HOME: dir("home"),
    PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: dir("config"),
    XDG_DATA_HOME: dir("data"),
    XDG_STATE_HOME: dir("xdg-state"),
    XDG_CACHE_HOME: dir("cache"),
    PATH: `${path.dirname(OMP_BIN!)}:/usr/bin:/bin`,
    PI_OFFLINE: "1",
    LANG: "en_US.UTF-8",
    USER: "tester",
  };
}

(OMP_BIN ? test : test.skip)(
  "a real omp session survives a daemon restart",
  async () => {
    const root = makeTempDir();
    const model = fakeModel();
    const env = ompEnv(root, model.baseUrl);
    const stateDir = path.join(root, "state");
    const cwd = path.join(root, "work");
    fs.mkdirSync(cwd);
    const doomed = path.join(cwd, "gone.txt");
    fs.writeFileSync(doomed, "bye\n");
    let daemon: StartDaemonResult | undefined;
    const boot = async () => {
      daemon = await startDaemon({ stateDir, shellEnv: env });
      if (daemon.alreadyRunning) throw new Error("a daemon is already running");
      return daemon;
    };
    try {
      const first = await boot();
      const events = new Events();
      const agent = loadAcpAgent(stateDir, "omp");
      const session = await first.acp.start({ agent, cwd, env: {}, onEvent: events.push });
      const turn = session.prompt([
        { type: "resource", resource: { uri: "https://example.com/pr/1", text: "PAGE-MARKER" } },
        ...text("REMOVE the file"),
      ]);
      const approval = await events.next("approval");
      expect(JSON.stringify(approval.toolCall)).toContain("rm gone.txt");
      expect(fs.existsSync(doomed)).toBe(true);
      session.approve(approval.requestId, "allow_once");
      expect(await turn).toBe("end_turn");
      expect(fs.existsSync(doomed)).toBe(false);
      expect(events.messages().join("")).toContain("Removed it.");

      const children = Bun.spawnSync(["pgrep", "-P", String(process.pid)]).stdout.toString();
      const pids = children.split("\n").filter(Boolean).map(Number);
      expect(pids.length).toBeGreaterThan(0);
      await first.stop();
      expect(pids.filter(alive)).toEqual([]);

      const second = await boot();
      const replay = new Events();
      const loaded = await second.acp.load(session.id, { agent, cwd, env: {}, onEvent: replay.push });
      const history = replay.of("update").filter((event) => event.replay);
      const said = (kind: string) =>
        JSON.stringify(history.filter((event) => event.update.sessionUpdate === kind).map((event) => event.update));
      expect(said("user_message_chunk")).toContain("PAGE-MARKER");
      expect(said("user_message_chunk")).toContain("REMOVE the file");
      expect(said("tool_call")).toContain("rm gone.txt");
      expect(said("agent_message_chunk")).toContain("Removed it.");

      const from = replay.all.length;
      expect(await loaded.prompt(text("AGAIN please"))).toBe("end_turn");
      expect(replay.messages(from).join("")).toContain("Second reply.");
      const sent = model.requests.at(-1)!;
      for (const earlier of ["PAGE-MARKER", "REMOVE the file", "rm gone.txt", "Removed it.", "AGAIN please"]) {
        expect(sent).toContain(earlier);
      }
      // The provider lock plays no part: nothing approves this provider.
      expect(readConfigFile(stateDir)?.approvedProviders).toBeUndefined();
    } finally {
      if (daemon && !daemon.alreadyRunning) await daemon.stop();
      model.stop();
    }
  },
  60_000,
);
