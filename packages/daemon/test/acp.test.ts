import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { AcpClient, type AcpAgent, type AcpEvent, type AcpSession } from "../src/acp.ts";
import { ConfigFileError, loadAcpAgent, readConfigFile } from "../src/config.ts";
import { startDaemon, type StartDaemonResult } from "../src/daemon.ts";
import { OMP_BIN, ompEnv } from "./fixtures/omp.ts";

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
    // Forms and compaction only: no file system, no terminal, no URL elicitation.
    expect(log("initialize")[0]!.capabilities).toMatchObject({
      elicitation: { form: {} },
      session: { compaction: {} },
    });
    expect(log("initialize")[0]!.capabilities.elicitation.url).toBeUndefined();
    expect(log("initialize")[0]!.capabilities.terminal).toBeFalsy();
    expect(session.takesContext).toBe(true);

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

  test("answers approvals with the chosen option, also several at once, and never for good", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);

    const turn = session.prompt(text("APPROVE"));
    const approval = await events.next("approval");
    expect(approval.toolCall).toMatchObject({ toolCallId: "rm", title: "Run rm" });
    expect(approval.reason).toBe("Runs as administrator");
    expect(approval.options).toEqual([
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ]);
    expect(() => session.approve(approval.requestId, "allow_always")).toThrow("not offered");
    expect(() => session.approve(approval.requestId, "reject_always")).toThrow("not offered");
    expect(() => session.approve("unknown", "allow_once")).toThrow("No open approval");
    session.approve(approval.requestId, "allow_once");
    expect(() => session.approve(approval.requestId, "allow_once")).toThrow("No open approval");
    expect(await turn).toBe("end_turn");
    expect(events.of("request_closed")).toEqual([{ type: "request_closed", requestId: approval.requestId }]);
    expect(events.messages()).toEqual(["Chose allow_once"]);

    const from = events.all.length;
    const both = session.prompt(text("TWO"));
    const second = await events.next("approval", from, 2);
    const first = await events.next("approval", from);
    session.approve(second.requestId, "reject_once");
    session.approve(first.requestId, "allow_once");
    expect(await both).toBe("end_turn");
    expect(events.messages(from)).toEqual(["Chose allow_once and reject_once"]);
  });

  test("allows ordinary commands and refuses a push towards a draft, without asking", async () => {
    const { client, events, options, log, cwd, shellEnv } = setup();
    // A push is refused only where `clip draft push` would work: in a work tree with a commit.
    for (const args of [["init", "-q"], ["commit", "-q", "--allow-empty", "-m", "one"]]) {
      Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: shellEnv });
    }
    const session = await client.start(options);
    expect(await session.prompt(text("RUN git status\ngit push\nbun test"))).toBe("end_turn");
    // "Always allow" is offered too: taking it would end the asking, and pushes would pass unseen.
    expect(log("outcome").map((record) => record.outcome.optionId)).toEqual(["allow_once", "reject_once", "allow_once"]);
    expect(events.of("approval")).toEqual([]);
    expect(events.of("refused")).toMatchObject([
      { toolCall: { rawInput: { command: "git push" } }, reason: "Not run: pushes need your approval as a draft" },
    ]);
  });

  test("asks again about a risky command that was just allowed", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("RUN sudo true\nsudo true"));
    session.approve((await events.next("approval")).requestId, "allow_once");
    session.approve((await events.next("approval", 0, 2)).requestId, "reject_once");
    expect(await turn).toBe("end_turn");
    expect(events.messages()).toEqual(["Chose allow_once reject_once"]);
  });

  test("asks what omp's approval settings ask", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("SETTINGS"));
    const approval = await events.next("approval");
    expect(approval.reason).toBe("Your omp settings ask about this");
    expect(approval.options.map((option) => option.kind)).toEqual(["allow_once", "reject_once"]);
    session.approve(approval.requestId, "reject_once");
    expect(await turn).toBe("end_turn");
  });

  test("cancels, not allows, what is asked after a stop", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("LATE"));
    await events.next("update");
    await session.stop();
    expect(await turn).toBe("cancelled");
    expect(log("outcome").map((record) => record.outcome)).toEqual([{ outcome: "cancelled" }]);
  });

  test("closes an approval the agent withdraws", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("WITHDRAW"));
    const approval = await events.next("approval");
    expect(await events.next("request_closed")).toEqual({ type: "request_closed", requestId: approval.requestId });
    expect(await turn).toBe("end_turn");
    expect(() => session.approve(approval.requestId, "allow_once")).toThrow("No open approval");
  });

  test("turns a form into a question and checks the answer before sending it", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    const turn = session.prompt(text("ASK"));
    const question = await events.next("question");
    const letters = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
    const plain = [{ value: "x", label: "x" }, { value: "y", label: "y" }];
    expect(question.message).toBe("Fill in the form");
    expect(question.fields).toEqual([
      { name: "name", label: "Name", hint: "Who you are", required: false, type: "text", initial: "Ann" },
      { name: "pick", label: "Which?", required: true, type: "choice", options: letters },
      { name: "plain", label: "plain", required: false, type: "choice", options: plain },
      { name: "many", label: "Many", required: false, type: "choices", options: letters },
      { name: "tags", label: "tags", required: false, type: "choices", options: plain },
      { name: "count", label: "Count", required: true, type: "number", initial: 2 },
      { name: "ratio", label: "ratio", required: false, type: "number" },
      { name: "sure", label: "sure", required: false, type: "boolean", initial: false },
      { name: "odd", label: "Odd", required: false, type: "text" },
    ]);

    const { requestId } = question;
    const good = { pick: "a", count: 3 };
    expect(() => session.answer(requestId, { count: 3 })).toThrow('"Which?" needs an answer');
    expect(() => session.answer(requestId, { ...good, pick: "" })).toThrow('"Which?" needs an answer');
    expect(() => session.answer(requestId, { ...good, pick: "c" })).toThrow('"Which?" must be one of the choices');
    expect(() => session.answer(requestId, { ...good, many: ["a", "z"] })).toThrow('"Many" must be a list');
    expect(() => session.answer(requestId, { ...good, count: 1.5 })).toThrow('"Count" must be a whole number');
    expect(() => session.answer(requestId, { ...good, count: "3" })).toThrow('"Count" must be a number');
    expect(() => session.answer(requestId, { ...good, sure: "yes" })).toThrow('"sure" must be true or false');
    expect(() => session.answer(requestId, { ...good, name: 1 })).toThrow('"Name" must be text');
    expect(() => session.approve(requestId, "allow_once")).toThrow("No open approval");
    expect(events.of("request_closed")).toEqual([]);

    session.answer(requestId, { ...good, name: "", many: [], tags: ["y"], ratio: 1.5, sure: false });
    expect(await turn).toBe("end_turn");
    expect(events.of("request_closed")).toEqual([{ type: "request_closed", requestId }]);
    expect(log("response")[0]!.response).toEqual({
      action: "accept",
      content: { pick: "a", count: 3, tags: ["y"], ratio: 1.5, sure: false },
    });
    expect(() => session.answer(requestId, good)).toThrow("No open question");

    const from = events.all.length;
    const declined = session.prompt(text("ASK"));
    session.answer((await events.next("question", from)).requestId, null);
    expect(await declined).toBe("end_turn");
    expect(events.messages(from)).toEqual(["decline"]);
  });

  test("declines URL requests and forms of another session without asking", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    expect(await session.prompt(text("DECLINED"))).toBe("end_turn");
    expect(events.messages()).toEqual(["decline decline"]);
    expect(events.of("question")).toEqual([]);
  });

  test("cancels an open question on stop and close, and when it is withdrawn", async () => {
    const { client, events, options, log } = setup();
    const session = await client.start(options);
    for (const [index, end] of [() => session.stop(), () => session.close()].entries()) {
      const from = events.all.length;
      const turn = session.prompt(text("ASK"));
      const { requestId } = await events.next("question", from);
      await end();
      expect(await turn).toBe("cancelled");
      expect(events.of("request_closed", from)).toEqual([{ type: "request_closed", requestId }]);
      // The second agent may be gone before it can note the answer.
      if (index === 0) {
        await until(() => log("response").length === 1);
        expect(log("response")[0]!.response).toEqual({ action: "cancel" });
      }
    }

    const other = new Events();
    const second = await client.start({ ...options, onEvent: other.push });
    const turn = second.prompt(text("WITHDRAW question"));
    const { requestId } = await other.next("question");
    expect(await other.next("request_closed")).toEqual({ type: "request_closed", requestId });
    expect(await turn).toBe("end_turn");
    expect(() => second.answer(requestId, null)).toThrow("No open question");
  });

  test("closes an open question when the agent crashes", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    await expect(session.prompt(text("CRASH question"))).rejects.toThrow("exited with code 3");
    const { requestId } = await events.next("question");
    expect(events.of("request_closed")).toEqual([{ type: "request_closed", requestId }]);
  });

  test("passes compaction updates through", async () => {
    const { client, events, options } = setup();
    const session = await client.start(options);
    await session.prompt(text("COMPACT"));
    expect(events.of("update").map((event) => event.update)).toEqual([
      { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" },
    ]);
  });

  test("says which model the agent uses, and when that changes", async () => {
    const { client, events, options, log, root } = setup({ idleMs: 30, mode: "models" });
    const session = await client.start(options);
    const names = () => events.of("model").map((event) => event.name);
    expect(names()).toEqual(["Small"]);

    await session.prompt(text("MODEL large"));
    await session.prompt(text("MODEL large"));
    expect(names()).toEqual(["Small", "Large"]);

    // A silent reload that finds the same model says nothing.
    await until(() => !alive(log("initialize")[0]!.pid));
    await session.prompt(text("hello"));
    expect(names()).toEqual(["Small", "Large"]);

    // One that finds another, changed outside Clip, does.
    await until(() => !alive(log("load")[0]!.pid));
    fs.writeFileSync(path.join(root, "model"), "small");
    await session.prompt(text("hello"));
    expect(names()).toEqual(["Small", "Large", "Small"]);
  });

  test("knows when the agent takes no embedded context", async () => {
    const { client, options } = setup({ mode: "no-context" });
    expect((await client.start(options)).takesContext).toBe(false);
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
    expect(events.of("request_closed")).toEqual([{ type: "request_closed", requestId: approval.requestId }]);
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
    expect(events.of("request_closed")).toEqual([{ type: "request_closed", requestId: approval.requestId }]);
    expect(events.of("exited")).toEqual([
      { type: "exited", error: "Agent fake exited with code 3: boom: the model exploded" },
    ]);
    // Closed before the session is reported gone.
    expect(events.all.findIndex((e) => e.type === "request_closed")).toBeLessThan(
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

  test.each(["approval", "question"] as const)("does not stop a process that is waiting on a %s", async (kind) => {
    const { client, events, options, log } = setup({ idleMs: 30 });
    const session = await client.start(options);
    const turn = session.prompt(text(kind === "approval" ? "APPROVE" : "ASK"));
    const { requestId } = await events.next(kind);
    // Real time: nothing happens when an idle timer rightly stays unarmed, and the agent is a process.
    await Bun.sleep(100);
    if (kind === "approval") session.approve(requestId, "allow_once");
    else session.answer(requestId, null);
    expect(await turn).toBe("end_turn");
    expect(log("load")).toEqual([]);
  });

  test("waits for an idle process to be gone before loading the session again", async () => {
    const { client, options, log } = setup({ idleMs: 30 });
    const session = await client.start(options);
    await session.prompt(text("LINGER"));
    await until(() => log("sigterm").length === 1);

    expect(await session.prompt(text("again"))).toBe("end_turn");
    const order = log().map((record) => record.type);
    expect(order.filter((type) => ["sigterm", "exit", "load"].includes(type))).toEqual(["sigterm", "exit", "load"]);
  });

  test("gives up on an opening session when told to, leaving no process and nothing registered", async () => {
    const { client, options, log } = setup({ mode: "hang-load-once" });
    const session = await client.start(options);
    await session.prompt(text("hello"));
    await session.close();
    const abort = new AbortController();
    const loading = client.load(session.id, { ...options, signal: abort.signal });
    await until(() => log("load").length === 1);

    abort.abort();

    await expect(loading).rejects.toThrow("aborted");
    expect(alive(log("load")[0]!.pid)).toBe(false);
    const again = await client.load(session.id, options);
    expect(await again.prompt(text("back"))).toBe("end_turn");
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
    const order = log().map((record) => record.type);
    expect(order.filter((type) => ["sigterm", "exit", "load"].includes(type))).toEqual(["sigterm", "exit", "load"]);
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
      expect(seen).toEqual(["approval", "request_closed", "update", "exited"]);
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
        const call = (id: string, name: string, args: object) => {
          delta = { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
          finish = "tool_calls";
        };
        const asked = body.messages.findLastIndex((m) => JSON.stringify(m).includes("QUESTION please"));
        if (asked !== -1) {
          if (body.messages.slice(asked).some((m) => m.role === "tool")) delta = { content: "Noted." };
          else {
            const html =
              "<form><p>Which?</p><label><input type=radio name=q value=a>A</label><label><input type=radio name=q value=b>B</label></form>";
            call("call_2", "ask", { html, i: "Asking" });
          }
        } else if (all.includes("AGAIN")) delta = { content: "Second reply." };
        else if (body.messages.some((m) => m.role === "tool")) delta = { content: "Removed it." };
        else call("call_1", "bash", { command: "rm gone.txt", i: "Removing file" });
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
      expect(await turn).toBe("end_turn");
      // omp asked before this ordinary command, and Clip allowed it.
      expect(events.of("approval")).toEqual([]);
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
      expect(loaded.takesContext).toBe(true);
      expect(replay.of("model").map((event) => event.name)).toEqual(["Probe"]);

      const asking = loaded.prompt(text("QUESTION please"));
      const question = await replay.next("question");
      expect(question.fields[0]).toMatchObject({
        name: "q",
        type: "choice",
        options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
      });
      loaded.answer(question.requestId, { q: "b" });
      expect(await asking).toBe("end_turn");
      expect(replay.messages(from).join("")).toContain("Noted.");
      const messages = JSON.parse(model.requests.at(-1)!) as Array<{ role: string; content: unknown }>;
      expect(JSON.stringify(messages.findLast((m) => m.role === "tool")!.content)).toContain('\\"q\\": \\"b\\"');
      // The provider lock plays no part: nothing approves this provider.
      expect(readConfigFile(stateDir)?.approvedProviders).toBeUndefined();
    } finally {
      if (daemon && !daemon.alreadyRunning) await daemon.stop();
      model.stop();
    }
  },
  60_000,
);
