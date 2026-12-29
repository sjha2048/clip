import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Socket, Subprocess } from "bun";
import {
  isServerMessage,
  keyToSessionId,
  type ClientMessage,
  type ConversationItem,
  type ConversationState,
  type ConversationStatus,
  type ConversationSummary,
  type ServerMessage,
} from "@clip/shared";
import { enqueueApproval, loadApprovals, taskApprovalKey } from "../src/approvals.ts";
import { userMessage } from "../src/conversations.ts";
import { startDaemon, type StartDaemonResult } from "../src/daemon.ts";
import { artifactDirId, taskIdToUuid } from "../src/identity.ts";
import { appendMemoryEntry, ensureArtifactMemory } from "../src/memory.ts";
import { approvalsPath, configPath, workspaceDir, memoryMarkdownPath, memoryViewPath } from "../src/paths.ts";
import { setPinnedRepo } from "../src/pins.ts";
import { OMP_BIN, ompEnv, serveModel, type ModelRequest } from "./fixtures/omp.ts";

setDefaultTimeout(20_000);

const FAKE = path.join(import.meta.dir, "fixtures/fake-acp-agent.ts");
const NOTION = "https://www.notion.so/acme/Launch-plan-0123456789abcdef0123456789abcdef";
const TICKET = "https://acme.atlassian.net/browse/PAY-214";

/** What the terminal stand-in does: adds a turn to the session's history and stays until stdin ends. */
const TERMINAL_TURN = `
const fs = require("fs");
const file = process.env.FAKE_ACP_DIR + "/" + process.argv.at(-1) + ".json";
const history = JSON.parse(fs.readFileSync(file, "utf8"));
history.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "typed in the terminal" } });
fs.writeFileSync(file, JSON.stringify(history));
process.stdin.on("end", () => process.exit(0)).resume();
`;

type Started = Extract<StartDaemonResult, { alreadyRunning: false }>;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A client that keeps what the daemon told it, the way the window does. */
class Window {
  readonly messages: ServerMessage[] = [];
  readonly states = new Map<string, ConversationState>();
  readonly items = new Map<string, ConversationItem[]>();
  private waiting: Array<() => void> = [];
  private socket!: Socket<undefined>;

  static async open(sock: string): Promise<Window> {
    const window = new Window();
    const decoder = new TextDecoder();
    let buffer = "";
    window.socket = await Bun.connect({
      unix: sock,
      socket: {
        data(_socket, bytes) {
          const lines = (buffer + decoder.decode(bytes, { stream: true })).split("\n");
          buffer = lines.pop()!;
          for (const line of lines) window.receive(JSON.parse(line) as ServerMessage);
        },
      },
    });
    return window;
  }

  private receive(message: ServerMessage): void {
    this.messages.push(message);
    if (message.type === "conversation_state") this.states.set(message.state.conversationId, message.state);
    if (message.type === "conversation_opened") {
      this.states.set(message.state.conversationId, message.state);
      this.items.set(message.state.conversationId, message.items);
    }
    if (message.type === "conversation_items") {
      const items = this.items.get(message.conversationId);
      if (!items) throw new Error("items before conversation_opened");
      for (const change of message.changes) {
        const index = items.findIndex((item) => item.id === change.id);
        if ("append" in change) {
          const reply = items[index] as Extract<ConversationItem, { kind: "reply" }>;
          items[index] = { ...reply, text: reply.text + change.append };
        } else if (index === -1) items.push(change);
        else items[index] = change;
      }
    }
    for (const wake of this.waiting.splice(0)) wake();
  }

  send(message: ClientMessage): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  close(): void {
    this.socket.end();
  }

  async until(done: () => boolean): Promise<void> {
    while (!done()) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.waiting.push(resolve);
      await promise;
    }
  }

  /** The first matching message at or after `from`. */
  async next<T extends ServerMessage["type"]>(
    type: T,
    from = 0,
    match: (message: Extract<ServerMessage, { type: T }>) => boolean = () => true,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    for (;;) {
      for (let i = from; i < this.messages.length; i++) {
        const message = this.messages[i]!;
        if (message.type === type && match(message as Extract<ServerMessage, { type: T }>)) {
          return message as Extract<ServerMessage, { type: T }>;
        }
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      this.waiting.push(resolve);
      await promise;
    }
  }

  /** The next state of the conversation with one of these statuses. */
  async reaches(id: string, from: number, ...statuses: ConversationStatus[]): Promise<ConversationState> {
    const message = await this.next(
      "conversation_state",
      from,
      ({ state }) => state.conversationId === id && statuses.includes(state.status),
    );
    return message.state;
  }

  /** Items as one line each. */
  lines(id: string): string[] {
    return (this.items.get(id) ?? []).map((item) => {
      if (item.kind === "tool") return `tool: ${item.tool.title}`;
      return `${item.kind}: ${item.kind === "summary" ? item.parts.map((part) => part.text).join(" · ") : item.text}`;
    });
  }

  async page(url: string, title: string, text?: string, sourceLinks?: Array<{ url: string }>) {
    const from = this.messages.length;
    const invocationId = crypto.randomUUID();
    this.send({ type: "invoke", invocationId, url, title, text, sourceLinks } as ClientMessage);
    const { result } = await this.next("invoked", from, (message) => message.result.invocationId === invocationId);
    return result;
  }

  /** Start a conversation and return its ID once it is no longer busy (or waits for an answer). */
  async start(taskId: string, prompt: string, ...until: ConversationStatus[]): Promise<string> {
    const id = crypto.randomUUID();
    const from = this.messages.length;
    this.send({ type: "conversation_start", conversationId: id, taskId, prompt });
    await this.reaches(id, from, ...(until.length ? until : (["idle"] as const)));
    return id;
  }

  async prompt(id: string, prompt: string, ...until: ConversationStatus[]): Promise<ConversationState> {
    const from = this.messages.length;
    this.send({ type: "conversation_prompt", conversationId: id, prompt });
    return this.reaches(id, from, ...(until.length ? until : (["idle"] as const)));
  }

  async refused(message: ClientMessage): Promise<string> {
    const from = this.messages.length;
    this.send(message);
    return (await this.next("error", from)).message;
  }

  async list(taskId?: string): Promise<{ page: ConversationSummary[]; elsewhere: ConversationSummary[] }> {
    const from = this.messages.length;
    this.send({ type: "conversation_list", taskId });
    return this.next("conversation_list", from, (message) => message.taskId === taskId);
  }
}

interface LogRecord {
  type: string;
  pid: number;
  cwd?: string;
  taskId?: string;
  text?: string;
}

async function setup(opts: { mode?: string; command?: string } = {}) {
  // Short, because a daemon's socket path has a small limit.
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/clip-conv-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "s");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(agentDir);
  const configure = (command: string) =>
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        repoRoots: [],
        agents: { omp: { command, args: [FAKE], resume: ["-e", TERMINAL_TURN, "{sessionId}"] } },
      }),
    );
  configure(opts.command ?? process.execPath);

  // A git that waits while the gate is closed, to hold the daemon in the middle of its slow work.
  const gateDir = path.join(root, "gate");
  const shut = path.join(gateDir, "shut");
  const waiting = path.join(gateDir, "waiting");
  fs.mkdirSync(gateDir);
  fs.writeFileSync(
    path.join(gateDir, "git"),
    `#!/bin/sh\nif [ -e '${shut}' ]; then : > '${waiting}'; while [ -e '${shut}' ]; do sleep 0.01; done; fi\nexec '${Bun.which("git")}' "$@"\n`,
    { mode: 0o755 },
  );
  const gate = {
    close: () => fs.writeFileSync(shut, ""),
    open: () => fs.rmSync(shut),
    reached: () => until(() => fs.existsSync(waiting)),
  };
  /** Give the item a checkout, so that preparing its folder runs git. */
  const pin = (scopedKey: string): void => {
    const checkout = path.join(root, "checkout");
    fs.mkdirSync(checkout);
    Bun.spawnSync(["git", "init", "-q", checkout]);
    Bun.spawnSync(["git", "-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one"]);
    setPinnedRepo(stateDir, scopedKey, checkout);
  };

  const shellEnv: Record<string, string> = {
    PATH: `${gateDir}${path.delimiter}${process.env.PATH!}`,
    HOME: root,
    FAKE_ACP_DIR: agentDir,
    ...(opts.mode ? { FAKE_ACP_MODE: opts.mode } : {}),
  };
  const scripts: string[] = [];
  let daemon: Started | undefined;

  const connect = async (): Promise<Window> => {
    const window = await Window.open(daemon!.socketPath);
    cleanups.push(() => window.close());
    return window;
  };
  const start = async (): Promise<Window> => {
    const result = await startDaemon({
      stateDir,
      shellEnv,
      openTerminal: async (file) => {
        scripts.push(file);
      },
      terminalCheckMs: 20,
    });
    if (result.alreadyRunning) throw new Error("a daemon is already running");
    daemon = result;
    return connect();
  };
  cleanups.push(async () => daemon?.stop());

  const log = (type: string): LogRecord[] => {
    const file = path.join(agentDir, "log.jsonl");
    if (!fs.existsSync(file)) return [];
    const records: LogRecord[] = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return records.filter((record) => record.type === type);
  };
  const sessionId = (id: string): string => daemon!.runtime.store.getConversation(id)!.sessionId!;
  /** The user messages the agent received in a conversation, context included. */
  const received = (id: string): string[] => {
    const history: Array<{ sessionUpdate: string; content: { text: string } }> = JSON.parse(
      fs.readFileSync(path.join(agentDir, `${sessionId(id)}.json`), "utf8"),
    );
    return history.filter((update) => update.sessionUpdate === "user_message_chunk").map((update) => update.content.text);
  };

  return {
    gate,
    pin,
    root,
    stateDir,
    agentDir,
    shellEnv,
    scripts,
    configure,
    log,
    received,
    sessionId,
    start,
    connect,
    get daemon() {
      return daemon!;
    },
    async restart(): Promise<Window> {
      await daemon!.stop();
      return start();
    },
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

/** For what has no message: a process ending, a file another process writes. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await Bun.sleep(5);
}

function firstRequest(window: Window, id: string) {
  return window.states.get(id)!.requests[0]!;
}

function answer(window: Window, id: string, optionId: string): Promise<ConversationState> {
  const from = window.messages.length;
  window.send({ type: "conversation_answer", conversationId: id, requestId: firstRequest(window, id).id, optionId });
  return window.reaches(id, from, "idle");
}

/** What `clip memory add decisions` sends from inside a session; settles once its card is shown. */
async function propose(window: Window, id: string, text: string, rationale?: string): Promise<string> {
  const { taskId } = window.states.get(id)!;
  window.send({ type: "record_memory", taskId, entry: { kind: "decision", text, rationale } });
  const card = () =>
    window.states.get(id)!.requests.find((request) => request.kind === "decision" && request.text === text);
  await window.until(() => card() !== undefined);
  return card()!.id;
}

/** Puts a `gh` that logs its arguments, and fails while `failing` exists, ahead of the real one. */
function fakeGh(root: string) {
  const file = path.join(root, "gh.log");
  const failing = path.join(root, "gh.fails");
  fs.writeFileSync(
    path.join(root, "gate", "gh"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${file}'\nif [ -e '${failing}' ]; then echo 'HTTP 502: Bad Gateway' >&2; exit 1; fi\necho '{}'\n`,
    { mode: 0o755 },
  );
  return {
    calls: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []),
    fail: () => fs.writeFileSync(failing, ""),
  };
}

/** What `clip draft comment` does from inside a session. */
function queueComment(window: Window, stateDir: string, id: string, body: string): string {
  const { taskId } = window.states.get(id)!;
  const key = taskApprovalKey(taskId);
  const { id: draft } = enqueueApproval(stateDir, {
    key,
    taskId,
    kind: "pr-comment",
    summary: "Comment on app.ts:7",
    payload: { owner: "acme", repo: "web-app", prNumber: 42, path: "app.ts", line: 7, commitSha: "abc1234", body },
  });
  window.send({ type: "notify_approvals", key });
  return draft;
}

/** Settles once the draft's card is shown. */
async function draftComment(window: Window, stateDir: string, id: string, body: string): Promise<string> {
  const draft = queueComment(window, stateDir, id, body);
  await window.until(() => open(window, id, draft));
  return draft;
}

/** A checkout whose `feature` branch is two commits ahead of the one its remote has. */
function pushRepo(root: string) {
  const bare = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const git = (cwd: string, ...args: string[]): string => {
    const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args]);
    if (!result.success) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  };
  const commit = (file: string, text: string, subject: string): void => {
    fs.writeFileSync(path.join(work, file), `${text}\n`);
    git(work, "add", file);
    git(work, "commit", "-qm", subject);
  };
  git(root, "init", "-q", "--bare", bare);
  git(root, "init", "-q", "-b", "feature", work);
  git(work, "remote", "add", "origin", bare);
  commit("app.txt", "one", "Initial");
  commit("app.txt", "two", "Already there");
  git(work, "push", "-q", "origin", "feature");
  commit("app.txt", "three", "First change");
  commit("more.txt", "more", "Second change");
  return {
    work,
    commit,
    head: () => git(work, "rev-parse", "HEAD"),
    remote: (branch: string) => git(bare, "rev-parse", branch),
    rewind: (branch: string) => git(bare, "update-ref", `refs/heads/${branch}`, `${branch}~1`),
  };
}

/** What `clip draft push` does from inside a session; settles once the card says what it sends. */
async function draftPush(
  window: Window,
  stateDir: string,
  id: string,
  worktreePath: string,
  branch: string,
  commitSha: string,
) {
  const { taskId } = window.states.get(id)!;
  const key = taskApprovalKey(taskId);
  const item = enqueueApproval(stateDir, {
    key,
    taskId,
    kind: "git-push",
    summary: `Push to origin/${branch}`,
    payload: { worktreePath, branch, commitSha },
  });
  window.send({ type: "notify_approvals", key });
  const card = () =>
    window.states
      .get(id)!
      .requests.find((request): request is Extract<typeof request, { kind: "draft" }> => request.id === item.id)!;
  await window.until(() => card()?.push !== undefined);
  return { id: item.id, card };
}

function open(window: Window, id: string, requestId: string): boolean {
  return window.states.get(id)!.requests.some((request) => request.id === requestId);
}

describe("conversations", () => {
  test("a take-back reply is a server message, with or without returned text", () => {
    expect(isServerMessage({ type: "conversation_taken_back", conversationId: "c" })).toBe(true);
    expect(isServerMessage({ type: "conversation_taken_back", conversationId: "c", held: "text" })).toBe(true);
    expect(isServerMessage({ type: "conversation_taken_back", conversationId: 1 })).toBe(false);
    expect(isServerMessage({ type: "conversation_taken_back", conversationId: "c", held: 1 })).toBe(false);
  });

  test("ordinary commands run unasked, and a refused push says why, also once loaded again", async () => {
    const { start, log, pin } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    pin(task.scopedKey);
    const id = await window.start(task.taskId, "RUN ls\ngit push\nwc -l notes");

    expect(window.messages.filter((m) => m.type === "conversation_state" && m.state.status === "waiting")).toEqual([]);
    const refused = {
      title: "git push",
      action: "execute",
      status: "failed",
      output: "Not run: pushes need your approval as a draft",
    } as const;
    const tools = () => window.items.get(id)!.flatMap((item) => (item.kind === "tool" ? [item.tool] : []));
    // What the agent said of the call afterwards did not replace the reason.
    expect(tools()[1]).toEqual(refused);
    expect(tools().map((tool) => tool.status)).toEqual(["done", "failed", "done"]);
    expect(window.lines(id).at(-1)).toBe("reply: Chose allow_once reject_once allow_once");

    window.send({ type: "conversation_leave", conversationId: id });
    const from = window.messages.length;
    window.send({ type: "conversation_open", conversationId: id });
    await window.next("conversation_opened", from);
    expect(log("load")).toHaveLength(1);
    expect(tools()[1]).toEqual(refused);
    expect(tools().map((tool) => tool.status)).toEqual(["done", "failed", "done"]);
  });

  test("a risky command waits on a card each time", async () => {
    const { start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "RUN sudo true\nsudo true", "waiting");

    const first = firstRequest(window, id);
    expect(first).toMatchObject({ kind: "approval", command: "sudo true", reason: "Runs as administrator" });
    window.send({ type: "conversation_answer", conversationId: id, requestId: first.id, optionId: "allow_once" });
    await window.until(() => {
      const [request] = window.states.get(id)!.requests;
      return request !== undefined && request.id !== first.id;
    });
    expect(window.states.get(id)!.status).toBe("waiting");
    await answer(window, id, "reject_once");
    expect(window.lines(id).at(-1)).toBe("reply: Chose allow_once reject_once");
  });

  test("a start is shown at once, then the approval is answered and the turn finishes", async () => {
    const { stateDir, start, log, received } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "Ship on Friday");
    const id = crypto.randomUUID();

    window.send({ type: "conversation_start", conversationId: id, taskId: task.taskId, prompt: "APPROVE rm\nplease" });
    const opened = await window.next("conversation_opened");
    expect(opened.state).toMatchObject({ conversationId: id, taskId: task.taskId, title: "APPROVE rm", status: "starting" });
    expect(opened.items).toEqual([{ id: "item-1", kind: "message", text: "APPROVE rm\nplease" }]);

    await window.reaches(id, 0, "waiting");
    expect(firstRequest(window, id)).toMatchObject({
      kind: "approval",
      title: "Run rm",
      command: "sudo rm",
      reason: "Runs as administrator",
      options: [
        { id: "allow_once", name: "Allow once", kind: "allow_once" },
        { id: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
    const wrong = await window.refused({
      type: "conversation_answer",
      conversationId: id,
      requestId: firstRequest(window, id).id,
      optionId: "allow_always",
    });
    expect(wrong).toContain("not offered");

    const done = await answer(window, id, "allow_once");

    expect(done.requests).toEqual([]);
    expect(window.lines(id)).toEqual(["message: APPROVE rm\nplease", "reply: Chose allow_once"]);
    const cwd = workspaceDir(keyToSessionId(task.taskId), stateDir);
    expect(log("new")).toMatchObject([{ cwd, taskId: task.taskId }]);
    const [message] = received(id);
    expect(message).toStartWith("<clip-context>\n");
    expect(message).toContain("Ship on Friday");
    expect(message).toEndWith("</clip-context>\n\nAPPROVE rm\nplease");
  });

  test("a proposal waits beside an idle session, and saving it puts it in memory.md", async () => {
    const { stateDir, start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    const file = memoryMarkdownPath(task.memoryId!, stateDir);

    const decision = await propose(window, id, "Cap the cache", "Phones fill up");
    expect(window.states.get(id)).toMatchObject({
      status: "idle",
      requests: [{ id: decision, kind: "decision", text: "Cap the cache", rationale: "Phones fill up" }],
    });
    const answered = { type: "conversation_answer", conversationId: id, requestId: decision } as const;
    expect(await window.refused({ ...answered, optionId: "allow_once" })).toBe("Choose one of the options.");
    window.send({ ...answered, optionId: "accept" });
    await window.until(() => !open(window, id, decision));

    expect(window.states.get(id)!.status).toBe("idle");
    expect(fs.readFileSync(file, "utf8")).toContain("Cap the cache (Phones fill up)");
    expect(await window.refused({ ...answered, decline: true })).toBe("That request is no longer open.");

    // Decided by another client.
    const next = await propose(window, id, "Sync on Wi-Fi only");
    window.send({ type: "decide_decision", taskId: task.taskId, decisionId: next, decision: "reject" });
    await window.until(() => !open(window, id, next));
  });

  test("a proposal holds up no turn and outlasts it, and discarding one writes nothing", async () => {
    const { stateDir, start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "STREAM", "working");
    const file = memoryMarkdownPath(task.memoryId!, stateDir);
    const before = fs.readFileSync(file, "utf8");

    const dropped = await propose(window, id, "Drop the old endpoint");
    const kept = await propose(window, id, "Keep the old endpoint");
    expect(window.states.get(id)!.status).toBe("working");
    window.send({ type: "conversation_answer", conversationId: id, requestId: dropped, decline: true });
    await window.until(() => !open(window, id, dropped));
    expect(window.states.get(id)!.status).toBe("working");
    expect(fs.readFileSync(file, "utf8")).toBe(before);

    let from = window.messages.length;
    window.send({ type: "conversation_stop", conversationId: id });
    expect((await window.reaches(id, from, "stopped")).requests).toMatchObject([{ id: kept }]);

    // What the agent asks comes first.
    const waiting = await window.prompt(id, "APPROVE", "waiting");
    expect(waiting.requests).toMatchObject([{ kind: "approval" }, { id: kept }]);
    from = window.messages.length;
    await answer(window, id, "allow_once");
    expect((await window.reaches(id, from, "idle")).requests).toMatchObject([{ id: kept }]);
  });

  test("a proposal survives restarts and can be saved with no agent running", async () => {
    const { stateDir, start, restart, log } = await setup();
    let window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    const decision = await propose(window, id, "Ship in May");

    window = await restart();
    window.send({ type: "conversation_open", conversationId: id });
    expect((await window.next("conversation_opened")).state.requests).toMatchObject([{ id: decision }]);

    window = await restart();
    const processes = log("new").length + log("load").length;
    window.send({ type: "conversation_answer", conversationId: id, requestId: decision, optionId: "accept" });
    window.send({ type: "conversation_open", conversationId: id });
    expect((await window.next("conversation_opened")).state.requests).toEqual([]);
    expect(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8")).toContain("Ship in May");
    // Only opening it loaded the agent's session.
    expect(log("new").length + log("load").length).toBe(processes + 1);
  });

  test("a proposal that draws on a removed source is hidden and cannot be saved", async () => {
    const { start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    window.send({
      type: "record_memory",
      taskId: task.taskId,
      entry: { kind: "decision", text: "From the ticket", evidenceUrl: "https://acme.atlassian.net/browse/APP-7" },
    });
    await window.until(() => window.states.get(id)!.requests.length === 1);
    const decision = firstRequest(window, id).id;

    window.send({ type: "revoke_source", sourceKey: "jira:APP-7" });
    await window.until(() => !open(window, id, decision));
    expect(
      await window.refused({ type: "conversation_answer", conversationId: id, requestId: decision, optionId: "accept" }),
    ).toBe("That request is no longer open.");
  });

  test("a draft is shown in full and sent once, only when approved", async () => {
    const { stateDir, root, start } = await setup();
    const gh = fakeGh(root);
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");

    const draft = await draftComment(window, stateDir, id, "Off by one.\n\nSee the loop.");
    expect(window.states.get(id)).toMatchObject({
      status: "idle",
      requests: [
        {
          id: draft,
          kind: "draft",
          title: "Post this comment?",
          text: "Off by one.\n\nSee the loop.",
          note: "web-app#42, app.ts:7",
          action: "Post",
        },
      ],
    });
    const answered = { type: "conversation_answer", conversationId: id, requestId: draft } as const;
    expect(await window.refused({ ...answered, optionId: "allow_once" })).toBe("Choose one of the options.");
    expect(gh.calls()).toEqual([]);

    // Clicked twice before the first is done.
    window.send({ ...answered, optionId: "accept" });
    window.send({ ...answered, optionId: "accept" });
    await window.until(() => window.lines(id).includes("note: Posted inline comment on app.ts:7"));
    expect(open(window, id, draft)).toBe(false);
    expect(await window.refused({ ...answered, optionId: "accept" })).toBe("That request is no longer open.");
    expect(gh.calls().filter((call) => call.includes("pulls/42/comments"))).toHaveLength(1);
    expect(window.states.get(id)!.status).toBe("idle");
    const from = window.messages.length;
    window.send({ type: "menu_status" });
    expect((await window.next("menu_status", from)).status.needsInput).toEqual([]);
  });

  test("drafts are shown one at a time, and a discarded one is never sent, also while the agent works", async () => {
    const { stateDir, root, start } = await setup();
    const gh = fakeGh(root);
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "STREAM", "working");

    const draft = await draftComment(window, stateDir, id, "Never mind");
    const from = window.messages.length;
    const second = queueComment(window, stateDir, id, "This one");
    await window.next("notification", from);
    expect(window.states.get(id)).toMatchObject({ status: "working", requests: [{ id: draft }] });
    window.send({ type: "conversation_answer", conversationId: id, requestId: draft, decline: true });
    await window.until(() => open(window, id, second));

    expect(window.states.get(id)).toMatchObject({ status: "working", requests: [{ id: second }] });
    const statuses = loadApprovals(stateDir, taskApprovalKey(task.taskId)).map((item) => item.status);
    expect(statuses).toEqual(["rejected", "pending"]);
    expect(gh.calls()).toEqual([]);
  });

  test("a draft that cannot be sent says why, in the conversation and in a notification", async () => {
    const { stateDir, root, start } = await setup();
    const gh = fakeGh(root);
    gh.fail();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    const draft = await draftComment(window, stateDir, id, "Off by one");

    const from = window.messages.length;
    window.send({ type: "conversation_answer", conversationId: id, requestId: draft, optionId: "accept" });
    const { notification } = await window.next("notification", from);
    expect(notification).toMatchObject({ kind: "failed", taskId: task.taskId, conversationId: id });
    expect(notification.body).toEndWith("HTTP 502: Bad Gateway");
    const outcome = "note: Not posted to web-app#42, app.ts:7: Failed to post inline comment: HTTP 502: Bad Gateway";
    await window.until(() => window.lines(id).at(-1) === outcome);
    expect(open(window, id, draft)).toBe(false);
    // The window would take an error for its latest message's.
    expect(window.messages.slice(from).filter((message) => message.type === "error")).toEqual([]);
  });

  test("a draft that was being sent when Clip stopped is reported, not offered again", async () => {
    const { stateDir, root, start, restart } = await setup();
    const gh = fakeGh(root);
    let window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    await draftComment(window, stateDir, id, "Off by one");
    const file = approvalsPath(artifactDirId(taskApprovalKey(task.taskId)), stateDir);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"pending"', '"sending"'));

    window = await restart();
    window.send({ type: "menu_status" });
    const { status } = await window.next("menu_status");
    expect(status.needsInput).toEqual([]);
    const failed = status.notifications.filter(({ kind }) => kind === "failed");
    expect(failed).toMatchObject([{ conversationId: id, read: false }]);
    expect(failed[0]!.body).toContain("Check GitHub before you send it again.");
    window.send({ type: "conversation_open", conversationId: id });
    expect((await window.next("conversation_opened")).state.requests).toEqual([]);
    expect(gh.calls()).toEqual([]);
  });

  test("saying what to do instead rejects the command and is heard at once, not as a stop", async () => {
    const { start, log, received } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "CARRYON", "waiting");

    const from = window.messages.length;
    const request = firstRequest(window, id).id;
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "Move it to the trash", rejects: request });
    await window.until(() => window.lines(id).includes("reply: Answer to: Move it to the trash"));
    await window.reaches(id, from, "idle");

    expect(window.lines(id)).toEqual(["message: CARRYON", "message: Move it to the trash", "reply: Answer to: Move it to the trash"]);
    expect(received(id).at(-1)).toBe("Move it to the trash");
    expect(log("outcome")).toMatchObject([{ outcome: { outcome: "selected", optionId: "reject_once" } }]);
    expect(log("cancel")).toHaveLength(1);
  });

  test("what was to be done instead can be taken back, which leaves the turn stopped and says so", async () => {
    const { start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "CARRYON", "waiting");

    const from = window.messages.length;
    const request = firstRequest(window, id).id;
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "Move it", rejects: request });
    window.send({ type: "conversation_take_back", conversationId: id });
    expect((await window.next("conversation_taken_back", from)).held).toBe("Move it");
    await window.reaches(id, from, "stopped");
    expect(window.lines(id)).toEqual(["message: CARRYON", "note: Stopped"]);
  });

  test("what was to be done instead still arrives when the turn fails or has already ended", async () => {
    const { start, log } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "ASKFAIL", "waiting");

    const request = firstRequest(window, id).id;
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "Try another way", rejects: request });
    await window.until(() => window.lines(id).includes("reply: Answer to: Try another way"));
    await window.until(() => window.states.get(id)!.status === "idle");

    // Sent from a card whose turn is over: an ordinary message, which rejects and cancels nothing.
    const cancels = log("cancel").length;
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "And this", rejects: request });
    await window.until(() => window.lines(id).includes("reply: Answer to: And this"));
    expect(log("cancel")).toHaveLength(cancels);
    expect(log("outcome")).toHaveLength(1);
  });

  test("a changed draft is kept, and exactly the approved text is posted, never an empty one", async () => {
    const { stateDir, root, start } = await setup();
    const gh = fakeGh(root);
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    const draft = await draftComment(window, stateDir, id, "Drafted by the agent");
    const stored = () => loadApprovals(stateDir, taskApprovalKey(task.taskId))[0]!;
    const card = () => window.states.get(id)!.requests[0] as { text: string; editable?: boolean };
    expect(card().editable).toBe(true);
    const answered = { type: "conversation_answer", conversationId: id, requestId: draft } as const;

    window.send({ ...answered, text: "Half changed" });
    await window.until(() => card().text === "Half changed");
    expect(stored()).toMatchObject({ status: "pending", edited: true, payload: { body: "Half changed" } });

    expect(await window.refused({ ...answered, optionId: "accept", text: " \n " })).toBe("An empty text cannot be posted.");
    expect(stored().status).toBe("pending");
    expect(gh.calls()).toEqual([]);

    window.send({ ...answered, optionId: "accept", text: "@final, as I wrote it " });
    await window.until(() => window.lines(id).includes("note: Posted inline comment on app.ts:7"));
    expect(fs.readFileSync(path.join(root, "gh.log"), "utf8")).toContain("-f body=@final, as I wrote it  -f commit_id=");
    expect(stored()).toMatchObject({ status: "approved", edited: true, payload: { body: "@final, as I wrote it " } });
  });

  test("a push card shows what git says is sent, and sends exactly the drafted commit", async () => {
    const { stateDir, root, start } = await setup();
    const repo = pushRepo(root);
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    const drafted = repo.head();
    const first = await draftPush(window, stateDir, id, repo.work, "feature", drafted);

    expect(first.card().title).toBe("Push these 2 commits?");
    expect(first.card().push).toMatchObject({
      changes: { commits: ["Second change", "First change"], commitCount: 2, files: 2, added: 2, removed: 1 },
    });
    expect(first.card().push!.changes!.diff).toContain("+more");
    expect(first.card().push!.blocked).toBeUndefined();

    // Committed after the draft: it stays here.
    repo.commit("late.txt", "late", "Committed afterwards");
    window.send({ type: "conversation_answer", conversationId: id, requestId: first.id, optionId: "accept" });
    await window.until(() => window.lines(id).some((line) => line.startsWith("note: Pushed ")));
    expect(repo.remote("feature")).toBe(drafted);

    // A branch the remote does not have gains what the remote has nowhere.
    const second = await draftPush(window, stateDir, id, repo.work, "topic", repo.head());
    expect(second.card().push).toMatchObject({
      changes: { commits: ["Committed afterwards"], commitCount: 1, files: 1, added: 1, removed: 0 },
    });

    // Only the start of a very large diff is read. Drafts show one at a time, so the last one goes first.
    window.send({ type: "conversation_answer", conversationId: id, requestId: second.id, decline: true });
    repo.commit("big.txt", "a line\n".repeat(200_000), "Big file");
    const third = await draftPush(window, stateDir, id, repo.work, "big", repo.head());
    const { diff, diffCut, added } = third.card().push!.changes!;
    expect(diffCut).toBe(true);
    // With the line of the commit before it, which was not sent, and the file's last, empty one.
    expect(added).toBe(200_002);
    expect(diff.length).toBeLessThanOrEqual(48 * 1024);
  });

  test("a push is not made over a remote branch that moved, even back to an older commit", async () => {
    const { stateDir, root, start } = await setup();
    const repo = pushRepo(root);
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    const draft = await draftPush(window, stateDir, id, repo.work, "feature", repo.head());

    // Someone removed a commit from the branch: a plain push would put it back.
    repo.rewind("feature");
    const rewound = repo.remote("feature");
    window.send({ type: "conversation_leave", conversationId: id });
    window.send({ type: "conversation_open", conversationId: id });
    const moved = "origin/feature moved since this was drafted, so Clip won't push over it.";
    await window.until(() => draft.card()?.push?.blocked === moved);

    // Approved all the same, as by a client that did not look.
    window.send({ type: "conversation_answer", conversationId: id, requestId: draft.id, optionId: "accept" });
    await window.until(() => window.lines(id).some((line) => line.startsWith("note: Not pushed ")));
    expect(window.lines(id).at(-1)).toEndWith(moved);
    expect(repo.remote("feature")).toBe(rewound);
  });

  test("removing access to a page withdraws its drafts from the menu", async () => {
    const { stateDir, start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    await draftComment(window, stateDir, id, "Off by one");

    window.send({ type: "revoke_source", sourceKey: task.artifactKey });
    await window.next("error", 0, (error) => error.conversationId === id);
    window.send({ type: "menu_status" });
    expect((await window.next("menu_status")).status).toEqual({ needsInput: [], notifications: [] });
  });

  test("a waiting draft survives a restart, and its menu entry leads to its session", async () => {
    const { stateDir, root, start, restart } = await setup();
    const gh = fakeGh(root);
    let window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    const draft = await draftComment(window, stateDir, id, "Off by one");

    window = await restart();
    window.send({ type: "menu_status" });
    const { status } = await window.next("menu_status");
    expect(status.needsInput).toMatchObject([{ conversationId: id, approvals: [{ id: draft }] }]);
    expect(status.notifications).toMatchObject([{ kind: "approval", conversationId: id }]);

    window.send({ type: "conversation_open", conversationId: id });
    expect((await window.next("conversation_opened")).state.requests).toMatchObject([{ id: draft, kind: "draft" }]);
    window.send({ type: "conversation_answer", conversationId: id, requestId: draft, optionId: "accept" });
    await window.until(() => !open(window, id, draft));
    expect(gh.calls()).toHaveLength(1);
  });

  test("a question is filled in or declined", async () => {
    const { start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "ASK", "waiting");

    const question = firstRequest(window, id);
    expect(question).toMatchObject({ kind: "question", message: "Fill in the form" });
    let from = window.messages.length;
    window.send({
      type: "conversation_answer",
      conversationId: id,
      requestId: question.id,
      values: { pick: "a", count: 3 },
    });
    await window.reaches(id, from, "idle");
    expect(window.lines(id).at(-1)).toBe("reply: accept");

    await window.prompt(id, "ASK", "waiting");
    from = window.messages.length;
    window.send({ type: "conversation_answer", conversationId: id, requestId: firstRequest(window, id).id, decline: true });
    await window.reaches(id, from, "idle");
    expect(window.lines(id).at(-1)).toBe("reply: decline");
  });

  test("a message typed during a turn is held and sent after it, and stop drops it", async () => {
    const { start, log } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "APPROVE", "waiting");

    window.send({ type: "conversation_prompt", conversationId: id, prompt: "and this" });
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "and that" });
    await window.until(() => window.states.get(id)!.held === "and this\n\nand that");
    let from = window.messages.length;
    await answer(window, id, "allow_once");

    // The page is unchanged, so the second message goes without it.
    expect(window.lines(id)).toEqual([
      "message: APPROVE",
      "reply: Chose allow_once",
      "message: and this\n\nand that",
      "reply: Answer to: and this\n\nand that",
    ]);
    // Never idle between the two turns.
    const idles = window.messages.slice(from).filter((m) => m.type === "conversation_state" && m.state.status === "idle");
    expect(idles).toHaveLength(1);
    expect((await window.list(task.taskId)).page).toMatchObject([{ conversationId: id, turns: 2 }]);

    await window.prompt(id, "STREAM", "working");
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "never sent" });
    await window.until(() => window.states.get(id)!.held === "never sent");
    await window.until(() => window.lines(id).at(-1) === "reply: working");
    from = window.messages.length;
    window.send({ type: "conversation_stop", conversationId: id });
    const stopped = await window.reaches(id, from, "stopped");

    expect(stopped.held).toBeUndefined();
    expect(window.lines(id).slice(-2)).toEqual(["reply: working", "note: Stopped"]);
    expect(log("prompt").map((record) => record.text)).toEqual(["APPROVE", "and this\n\nand that", "STREAM"]);
  });

  test("a held message can be taken back, and taking it back after the turn sent it returns nothing", async () => {
    const { start, log } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "APPROVE", "waiting");

    window.send({ type: "conversation_prompt", conversationId: id, prompt: "held once" });
    await window.until(() => window.states.get(id)!.held === "held once");
    let from = window.messages.length;
    window.send({ type: "conversation_take_back", conversationId: id });
    const taken = await window.next("conversation_taken_back", from, (m) => m.conversationId === id);
    expect(taken.held).toBe("held once");
    await window.until(() => window.states.get(id)!.held === undefined);

    await answer(window, id, "allow_once");
    expect(log("prompt").map((record) => record.text)).toEqual(["APPROVE"]);
    expect(window.lines(id)).toEqual(["message: APPROVE", "reply: Chose allow_once"]);

    // Once a turn ends, the held message has already started the next one.
    await window.prompt(id, "APPROVE", "waiting");
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "held twice" });
    await window.until(() => window.states.get(id)!.held === "held twice");
    window.send({
      type: "conversation_answer",
      conversationId: id,
      requestId: firstRequest(window, id).id,
      optionId: "allow_once",
    });
    await until(() => log("prompt").some((record) => record.text === "held twice"));
    from = window.messages.length;
    window.send({ type: "conversation_take_back", conversationId: id });
    const late = await window.next("conversation_taken_back", from, (m) => m.conversationId === id);
    expect(late.held).toBeUndefined();
    expect(log("prompt").filter((record) => record.text === "held twice")).toHaveLength(1);
    expect(window.lines(id).filter((line) => line === "message: held twice")).toHaveLength(1);
  });

  test("taking a held message back as the turn ends either sends or returns it, never both", async () => {
    const { start, log } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "APPROVE", "waiting");

    window.send({ type: "conversation_prompt", conversationId: id, prompt: "held race" });
    await window.until(() => window.states.get(id)!.held === "held race");
    const from = window.messages.length;
    window.send({
      type: "conversation_answer",
      conversationId: id,
      requestId: firstRequest(window, id).id,
      optionId: "allow_once",
    });
    window.send({ type: "conversation_take_back", conversationId: id });
    const taken = await window.next("conversation_taken_back", from, (m) => m.conversationId === id);

    await window.until(() => window.states.get(id)!.status === "idle");
    if (taken.held === undefined) {
      expect(log("prompt").filter((record) => record.text === "held race")).toHaveLength(1);
      expect(window.lines(id).filter((line) => line === "message: held race")).toHaveLength(1);
    } else {
      expect(taken.held).toBe("held race");
      expect(log("prompt").filter((record) => record.text === "held race")).toHaveLength(0);
      expect(window.lines(id).filter((line) => line === "message: held race")).toHaveLength(0);
    }
  });

  test("another window joins mid-turn, and leaving and opening again show the same", async () => {
    const { start, connect, log } = await setup();
    const first = await start();
    const { task } = await first.page(NOTION, "Launch plan", "body");
    const id = await first.start(task.taskId, "STREAM", "working");
    await first.until(() => first.lines(id).at(-1) === "reply: working");

    const second = await connect();
    second.send({ type: "conversation_open", conversationId: id });
    const joined = await second.next("conversation_opened");
    expect(joined.state.status).toBe("working");
    expect(second.lines(id)).toEqual(["message: STREAM", "reply: working"]);
    // Whoever opens it later is told since when the turn runs and what it was last doing.
    const { startedAt, activeAt, step } = joined.state.progress!;
    expect(step).toBe("Replying");
    expect(startedAt).toBeLessThanOrEqual(activeAt);
    expect(startedAt).toBe((await second.list(task.taskId)).page[0]!.startedAt!);
    const progress = first.messages.filter((message) => message.type === "conversation_progress");
    expect(progress.at(-1)?.progress).toMatchObject({ startedAt, step: "Replying" });

    first.send({ type: "conversation_leave", conversationId: id });
    let from = first.messages.length;
    second.send({ type: "conversation_stop", conversationId: id });
    await second.until(() => second.lines(id).at(-1) === "note: Stopped");
    await first.reaches(id, from, "stopped");
    // It left, so it is told the state and gets no items.
    expect(first.messages.slice(from).some((m) => m.type === "conversation_items")).toBe(false);
    from = first.messages.length;
    first.send({ type: "conversation_open", conversationId: id });
    await first.next("conversation_opened", from);
    expect(first.lines(id)).toEqual(second.lines(id));

    // With nobody looking, the idle session is let go and read back from the agent.
    first.send({ type: "conversation_leave", conversationId: id });
    second.send({ type: "conversation_leave", conversationId: id });
    await until(() => !alive(log("new")[0]!.pid));
    from = first.messages.length;
    first.send({ type: "conversation_open", conversationId: id });
    await first.next("conversation_opened", from);
    expect(first.lines(id)).toEqual(["message: STREAM", "reply: working"]);
    expect(log("load")).toHaveLength(1);
  });

  test("after a restart, sessions are listed, opened without the page block, and continued", async () => {
    const { stateDir, start, restart, received } = await setup();
    let window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "The first version");
    const other = await window.page(TICKET, "PAY-214 Refunds", "Refunds fail");
    const done = await window.start(task.taskId, "hello");
    const cut = await window.start(other.task.taskId, "STREAM", "working");
    await window.until(() => window.lines(cut).at(-1) === "reply: working");

    window = await restart();

    const menu = await window.list();
    expect(menu.page).toEqual([]);
    // Both may have been active in the same millisecond, so their order is not asserted.
    const listed = menu.elsewhere.map((row) => [row.conversationId, row.status, row.pageLabel]);
    expect(listed).toHaveLength(2);
    expect(listed).toContainEqual([cut, "failed", "PAY-214"]);
    expect(listed).toContainEqual([done, "idle", "Launch plan"]);
    expect((await window.list(task.taskId)).page).toMatchObject([{ conversationId: done, title: "hello", turns: 1 }]);
    window.send({ type: "conversation_open", conversationId: cut });
    expect((await window.next("conversation_opened")).state.error).toBe("Clip restarted while this was running.");

    let from = window.messages.length;
    window.send({ type: "conversation_open", conversationId: done });
    await window.next("conversation_opened", from);
    expect(window.lines(done)).toHaveLength(2);
    expect(window.lines(done)[0]).toBe("message: hello");

    // The daemon has not seen the page since, so it keeps what it had and sends nothing again.
    await window.prompt(done, "again");
    expect(received(done).at(-1)).toBe("again");
    const contextFile = path.join(stateDir, "artifacts", keyToSessionId(task.taskId), "context.md");
    expect(fs.readFileSync(contextFile, "utf8")).toContain("The first version");

    await window.page(NOTION, "Launch plan", "The second version");
    await window.prompt(done, "and now");
    expect(received(done).at(-1)).toContain("The second version");
    expect(window.lines(done).at(-2)).toBe("message: and now");

    from = window.messages.length;
    await window.prompt(cut, "carry on");
    expect(window.lines(cut)).toContain("message: carry on");
  });

  test("the page context is sent again after compaction", async () => {
    const { start, received } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "one");
    await window.prompt(id, "two");
    await window.prompt(id, "COMPACT");
    await window.prompt(id, "three");

    expect(received(id).map((message) => message.includes("<clip-context>"))).toEqual([true, false, false, true]);
    expect(window.lines(id)).toContain("note: Context compacted");
  });

  test("an agent without embedded context gets it as text", async () => {
    const { start, log } = await setup({ mode: "no-context" });
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    await window.start(task.taskId, "hello");

    expect(log("prompt")[0]!.text).toStartWith("<clip-context>\n");
  });

  test("a session says what it was sent of its page and where it runs, whatever is chosen later", async () => {
    const env = await setup();
    const window = await env.start();
    const { task } = await window.page(TICKET, "PAY-214", "Retry failed payments");
    const id = await window.start(task.taskId, "plan it");
    expect(window.states.get(id)).toMatchObject({ read: { state: "partial", chars: 21 }, folder: {} });

    const chosen = path.join(env.root, "billing");
    fs.mkdirSync(chosen);
    const from = window.messages.length;
    window.send({ type: "task_folder", taskId: task.taskId, path: chosen });
    expect((await window.next("task_folder", from)).folder).toEqual({ path: chosen, chosen: true });

    // A later read without text: the session has what it was sent, in the folder it had.
    await window.page(TICKET, "PAY-214");
    const state = await window.prompt(id, "go on");
    expect(state).toMatchObject({ read: { state: "partial", chars: 21 }, folder: {} });

    const next = await window.start(task.taskId, "again");
    expect(window.states.get(next)).toMatchObject({ read: { state: "saved", chars: 21 }, folder: { path: chosen } });
  });

  test("one conversation runs per page, and different pages run at once", async () => {
    const { start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const other = await window.page(TICKET, "PAY-214 Refunds", "body");
    const idle = await window.start(task.taskId, "one");
    const running = await window.start(task.taskId, "STREAM", "working");
    const elsewhere = await window.start(other.task.taskId, "STREAM", "working");

    const second = crypto.randomUUID();
    const refusal = "Another session on this page is still running";
    expect(
      await window.refused({ type: "conversation_start", conversationId: second, taskId: task.taskId, prompt: "x" }),
    ).toBe(refusal);
    expect(await window.refused({ type: "conversation_prompt", conversationId: idle, prompt: "x" })).toBe(refusal);
    expect(window.messages.at(-1)).toMatchObject({ type: "error", conversationId: idle });

    const list = await window.list(task.taskId);
    expect(list.page.map((row) => row.conversationId)).toEqual([running, idle]);
    expect(list.elsewhere.map((row) => row.conversationId)).toEqual([elsewhere]);
    // A watched list is sent again when a row changes.
    const from = window.messages.length;
    window.send({ type: "conversation_stop", conversationId: elsewhere });
    await window.next("conversation_list", from, (message) => message.elsewhere.length === 0);
  });

  test("a client keeps the overview and a page's list, and each is sent again when it changes", async () => {
    const { start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    await window.list();
    await window.list(task.taskId);
    const from = window.messages.length;

    const id = await window.start(task.taskId, "hello");

    await window.next("conversation_list", from, (message) =>
      message.taskId === undefined && message.elsewhere.some((row) => row.conversationId === id && row.status === "idle"),
    );
    await window.next("conversation_list", from, (message) =>
      message.taskId === task.taskId && message.page.some((row) => row.conversationId === id && row.status === "idle"),
    );
  });

  test("a pinned folder that is gone refuses a new session before it is created", async () => {
    const env = await setup();
    const window = await env.start();
    const { task } = await window.page(TICKET, "PAY-214", "Refunds fail");
    const checkout = path.join(env.root, "gone-checkout");
    fs.mkdirSync(checkout);
    setPinnedRepo(env.stateDir, task.scopedKey, checkout);
    fs.rmSync(checkout, { recursive: true });

    const id = crypto.randomUUID();
    const refused = `The checkout at ${checkout} is gone. Choose another folder for this page, then try again.`;
    expect(
      await window.refused({ type: "conversation_start", conversationId: id, taskId: task.taskId, prompt: "try" }),
    ).toBe(refused);
    expect(window.states.has(id)).toBe(false);
    expect(env.daemon.runtime.store.getConversation(id)).toBeNull();
    expect((await window.list(task.taskId)).page).toEqual([]);
    expect(env.log("new")).toEqual([]);

    const chosen = path.join(env.root, "good-checkout");
    fs.mkdirSync(chosen);
    const from = window.messages.length;
    window.send({ type: "task_folder", taskId: task.taskId, path: chosen });
    expect((await window.next("task_folder", from)).folder).toMatchObject({ path: chosen, chosen: true });
    const started = await window.start(task.taskId, "try");
    expect(window.states.get(started)?.status).toBe("idle");
  });

  test("a refused start changes nothing about the page's earlier sessions", async () => {
    const env = await setup();
    const window = await env.start();
    const { runtime } = env.daemon;
    const { task } = await window.page(TICKET, "PAY-214", "Refunds fail");
    const earlier = await window.start(task.taskId, "hello");
    const checkout = path.join(env.root, "gone-checkout");
    fs.mkdirSync(checkout);
    setPinnedRepo(env.stateDir, task.scopedKey, checkout);
    fs.rmSync(checkout, { recursive: true });

    // The same page in a Chrome profile, where the user picks the work done before it was known.
    const known = await runtime.invoke("inv", { url: TICKET, title: "PAY-214", text: "Refunds fail", scope: { profile: "work" } });
    expect(known.bindingStatus).toBe("ambiguous");
    const start = { type: "conversation_start", taskId: task.taskId, prompt: "try", snapshot: known.snapshot } as const;
    expect(await window.refused({ ...start, conversationId: crypto.randomUUID() })).toContain("is gone");
    expect(runtime.store.getTask(task.taskId)!.scopedKey).toBe(task.scopedKey);
    expect(runtime.store.listConversations(task.scopedKey).map((row) => row.id)).toEqual([earlier]);

    fs.mkdirSync(checkout);
    const id = crypto.randomUUID();
    const from = window.messages.length;
    window.send({ ...start, conversationId: id });
    await window.reaches(id, from, "idle");
    const { scopedKey } = runtime.store.getTask(task.taskId)!;
    expect(scopedKey).not.toBe(task.scopedKey);
    expect(runtime.store.listConversations(scopedKey).map((row) => row.id).sort()).toEqual([earlier, id].sort());
  });

  test("a session on an address-only page keeps its read line after being left and reopened", async () => {
    const { start, log } = await setup();
    const window = await start();
    const { task } = await window.page(TICKET, "PAY-214");
    const id = await window.start(task.taskId, "what happens next?");
    expect(window.states.get(id)).toMatchObject({ read: { state: "url-only", url: TICKET } });

    window.send({ type: "conversation_leave", conversationId: id });
    await until(() => !alive(log("new")[0]!.pid));
    await window.page(NOTION, "Launch plan", "body");
    const from = window.messages.length;
    window.send({ type: "conversation_open", conversationId: id });
    const opened = await window.next("conversation_opened", from);
    expect(opened.state.read).toMatchObject({ state: "url-only", url: TICKET });
  });

  test("a session whose folder is gone can be read but not continued, and the folder stays gone", async () => {
    const { stateDir, start, restart } = await setup();
    let window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    window = await restart();
    const cwd = workspaceDir(keyToSessionId(task.taskId), stateDir);
    fs.rmSync(cwd, { recursive: true });

    const reason = `The folder this session worked in is gone: ${cwd}`;
    expect((await window.list(task.taskId)).page).toMatchObject([{ readOnly: reason }]);
    window.send({ type: "conversation_open", conversationId: id });
    await window.next("conversation_opened");
    expect(window.lines(id)[0]).toBe("message: hello");
    expect(await window.refused({ type: "conversation_prompt", conversationId: id, prompt: "more" })).toBe(reason);
    expect(fs.existsSync(cwd)).toBe(false);
  });

  test("revoking the page closes its sessions and takes them off the list", async () => {
    const { start, log } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "STREAM", "working");
    await window.list(task.taskId);

    let from = window.messages.length;
    window.send({ type: "revoke_source", sourceKey: task.scopedKey });
    const removed = await window.next("error", from);
    expect(removed).toMatchObject({ conversationId: id, message: "Clip's access to this page was removed." });
    await window.next("conversation_list", from, (message) => message.page.length === 0);
    await until(() => !alive(log("new")[0]!.pid));
    expect(await window.refused({ type: "conversation_open", conversationId: id })).toBe("That session no longer exists.");
    from = window.messages.length;
    expect(
      await window.refused({
        type: "conversation_start",
        conversationId: crypto.randomUUID(),
        taskId: task.taskId,
        prompt: "x",
      }),
    ).toContain("You removed Clip's access to this page");
  });

  test("revoking a source an agent was shown through recall removes that session", async () => {
    const setupResult = await setup();
    const { stateDir, start } = setupResult;
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "STREAM", "working");
    // Saved after the session began, so only recall shows it.
    const file = ensureArtifactMemory(stateDir, task.memoryId!, task.artifactKey, task.label);
    setupResult.daemon.runtime.store.recordMemoryEntry("note-000000000001", ["jira:CAP-9"]);
    appendMemoryEntry(file, "notes", "Refunds are capped", "note-000000000001");

    let from = window.messages.length;
    window.send({ type: "recall_query", query: "capped", taskId: task.taskId, linkedOnly: true });
    expect((await window.next("recall_results", from)).results).not.toEqual([]);
    from = window.messages.length;
    window.send({ type: "revoke_source", sourceKey: "jira:CAP-9" });

    expect(await window.next("error", from)).toMatchObject({ conversationId: id });
    expect((await window.list(task.taskId)).page).toEqual([]);
  });

  test("an idle session that never saw a removed source saves what stays visible when prompted again", async () => {
    const setupResult = await setup();
    const { stateDir, start } = setupResult;
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const idle = await window.start(task.taskId, "hello");
    window.send({ type: "conversation_leave", conversationId: idle });
    const other = await window.start(task.taskId, "STREAM", "working");
    const { runtime } = setupResult.daemon;
    const file = ensureArtifactMemory(stateDir, task.memoryId!, task.artifactKey, task.label);
    runtime.store.recordMemoryEntry("note-000000000001", ["jira:CAP-9"]);
    appendMemoryEntry(file, "notes", "Refunds are capped", "note-000000000001");
    let from = window.messages.length;
    window.send({ type: "recall_query", query: "capped", taskId: task.taskId, linkedOnly: true });
    await window.next("recall_results", from);
    from = window.messages.length;
    window.send({ type: "revoke_source", sourceKey: "jira:CAP-9" });
    expect(await window.next("error", from)).toMatchObject({ conversationId: other });

    await window.prompt(idle, "again");
    runtime.recordMemory(task.taskId, { kind: "note", section: "notes", text: "Written afterwards" });

    expect((await window.list(task.taskId)).page.map((row) => row.conversationId)).toEqual([idle]);
    const view = fs.readFileSync(memoryViewPath(task.memoryId!, stateDir), "utf8");
    expect(view).toContain("Written afterwards");
    expect(view).not.toContain("Refunds are capped");
  });

  test("sending a message marks the page's changes as seen, and opening alone does not", async () => {
    const { start, received } = await setup();
    const window = await start();
    await window.page(NOTION, "Launch plan", "Ship on Friday");
    const changed = await window.page(NOTION, "Launch plan", "Ship on Monday");
    expect(changed.pendingChanges).not.toEqual([]);

    const id = await window.start(changed.task.taskId, "what moved?");

    expect(received(id)[0]).toContain("Changed since the user's last review");
    expect((await window.page(NOTION, "Launch plan", "Ship on Monday")).pendingChanges).toEqual([]);
    // Having seen the changes is no news about the page, so it is not sent again for that.
    await window.prompt(id, "thanks");
    expect(received(id).at(-1)).toBe("thanks");

    expect((await window.page(NOTION, "Launch plan", "Ship in May")).pendingChanges).not.toEqual([]);
    window.send({ type: "conversation_open", conversationId: id });
    await window.next("conversation_opened", window.messages.length);
    expect((await window.page(NOTION, "Launch plan", "Ship in May")).pendingChanges).not.toEqual([]);
  });

  test("a repeated start does not start twice, and another page's capture is refused", async () => {
    const { start, log } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const other = await window.page(TICKET, "PAY-214 Refunds", "other body");

    const refused = await window.refused({
      type: "conversation_start",
      conversationId: crypto.randomUUID(),
      taskId: task.taskId,
      prompt: "x",
      snapshot: other.snapshot,
    });
    expect(refused).toContain("does not belong to this task");

    const id = crypto.randomUUID();
    const message = { type: "conversation_start", conversationId: id, taskId: task.taskId, prompt: "once" } as const;
    window.send(message);
    window.send(message);
    await window.reaches(id, 0, "idle");
    await window.until(() => window.messages.filter((m) => m.type === "conversation_opened").length === 2);

    expect(window.lines(id).filter((line) => line.startsWith("message: "))).toEqual(["message: once"]);
    expect(log("new")).toHaveLength(1);
    expect(log("prompt")).toHaveLength(1);
  });

  test("a start without its agent is refused and keeps nothing, so the window keeps the text", async () => {
    const world = await setup({ command: "/nonexistent/agent" });
    const { start, configure, log } = world;
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = crypto.randomUUID();
    const message = { type: "conversation_start", conversationId: id, taskId: task.taskId, prompt: "hello" } as const;
    expect(await window.refused(message)).toBe(
      "Clip can't find /nonexistent/agent, so this wasn't sent. Choose Set Up Clip… in the menu bar.",
    );
    expect(world.daemon.runtime.store.getConversation(id)).toBeNull();
    expect((await window.list(task.taskId)).page).toEqual([]);

    configure(process.execPath);
    const from = window.messages.length;
    window.send(message);
    await window.reaches(id, from, "idle");
    expect(log("new")).toHaveLength(1);
  });

  test("a start that fails is tried again by the next message", async () => {
    const { start, configure, log } = await setup({ command: "/usr/bin/false" });
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello", "failed");
    expect(window.states.get(id)!.error).toBe("Agent omp exited with code 1");

    configure(process.execPath);
    await window.prompt(id, "try again");

    expect(window.states.get(id)!.error).toBeUndefined();
    expect(window.lines(id).slice(0, 2)).toEqual(["message: hello", "message: try again"]);
    expect(log("new")).toHaveLength(1);
  });

  test("a start that hangs can be stopped: its process ends and the next message works", async () => {
    const { start, log } = await setup({ mode: "hang-once" });
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello", "starting");
    await until(() => log("new").length === 1);

    const from = window.messages.length;
    window.send({ type: "conversation_stop", conversationId: id });
    await window.reaches(id, from, "stopped");

    expect(window.lines(id)).toEqual(["message: hello", "note: Stopped"]);
    await until(() => !alive(log("new")[0]!.pid));
    await window.prompt(id, "again");
    expect(window.lines(id).at(-2)).toBe("message: again");
    expect(window.lines(id).at(-1)).toStartWith("reply: Answer to: again");
  });

  test("a load that hangs can be stopped: its process ends and the session opens again", async () => {
    const { start, restart, log } = await setup({ mode: "hang-load-once" });
    let window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    window = await restart();

    window.send({ type: "conversation_prompt", conversationId: id, prompt: "more" });
    await until(() => log("load").length === 1);
    let from = window.messages.length;
    window.send({ type: "conversation_stop", conversationId: id });
    await window.reaches(id, from, "stopped");
    await until(() => !alive(log("load")[0]!.pid));

    from = window.messages.length;
    await window.prompt(id, "once more");
    window.send({ type: "conversation_open", conversationId: id });
    await window.next("conversation_opened", from);
    expect(window.lines(id)[0]).toBe("message: hello");
    expect(window.states.get(id)!.error).toBeUndefined();
  });

  test("a failed turn's error stays in view when a held message goes straight on", async () => {
    const { start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "ASKFAIL", "waiting");
    window.send({ type: "conversation_prompt", conversationId: id, prompt: "next" });
    await window.until(() => window.states.get(id)!.held === "next");

    await answer(window, id, "allow_once");

    expect(window.lines(id).slice(0, 3)).toEqual([
      "message: ASKFAIL",
      "note: Internal error: model unavailable",
      "message: next",
    ]);
  });

  test("a failed message is kept in memory only while the agent may not have it", async () => {
    const { start, restart, log } = await setup();
    let window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const failed = await window.start(task.taskId, "FAIL", "failed");
    window.send({ type: "conversation_leave", conversationId: failed });
    let from = window.messages.length;
    window.send({ type: "conversation_open", conversationId: failed });
    await window.next("conversation_opened", from);
    // Not read back from the agent: it is still here.
    expect(log("load")).toEqual([]);
    const other = await window.page(TICKET, "PAY-214 Refunds", "body");
    const cut = await window.start(other.task.taskId, "STREAM", "working");

    window = await restart();
    window.send({ type: "conversation_open", conversationId: cut });
    expect((await window.next("conversation_opened")).state.status).toBe("failed");
    window.send({ type: "conversation_leave", conversationId: cut });

    // Marked failed by the restart, it holds nothing the agent lacks and is let go.
    await until(() => !alive(log("load")[0]!.pid));
  });

  test("a load that fails leaves what another window shows, and tells it", async () => {
    const { stateDir, agentDir, start, connect, sessionId } = await setup();
    const first = await start();
    const { task } = await first.page(NOTION, "Launch plan", "body");
    const id = await first.start(task.taskId, "hello");
    await first.list(task.taskId);
    let from = first.messages.length;
    first.send({ type: "conversation_terminal", conversationId: id });
    await first.next("conversation_list", from, (message) => message.page[0]!.readOnly !== undefined);
    // The terminal is done, and the agent no longer has the session.
    fs.rmSync(path.join(stateDir, "terminal", `${id}.pid`));
    fs.rmSync(path.join(agentDir, `${sessionId(id)}.json`));

    const second = await connect();
    from = first.messages.length;
    second.send({ type: "conversation_open", conversationId: id });
    await second.next("conversation_opened");

    await first.until(() => first.lines(id).at(-1)!.startsWith("note: Could not load this session."));
    expect(first.lines(id)[0]).toBe("message: hello");
    expect(second.lines(id)).toEqual(first.lines(id));
  });

  test("a terminal that takes a session while git is still working gets it alone", async () => {
    const { stateDir, gate, start, log, pin } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    pin(task.scopedKey);
    const id = await window.start(task.taskId, "hello");
    window.send({ type: "conversation_leave", conversationId: id });
    await until(() => !alive(log("new")[0]!.pid));

    gate.close();
    window.send({ type: "conversation_open", conversationId: id });
    await gate.reached();
    fs.mkdirSync(path.join(stateDir, "terminal"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "terminal", `${id}.pid`), `opening\n${Date.now()}`);
    gate.open();
    await window.next("conversation_opened", window.messages.length);

    await until(() => !alive(log("load")[0]!.pid));
    const refused = await window.refused({ type: "conversation_prompt", conversationId: id, prompt: "more" });
    expect(refused).toBe("This session is open in your terminal.");
  });

  test("revoking while the terminal is being prepared opens nothing", async () => {
    const { gate, scripts, start, pin } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    pin(task.scopedKey);
    const id = await window.start(task.taskId, "hello");

    gate.close();
    window.send({ type: "conversation_terminal", conversationId: id });
    await gate.reached();
    const from = window.messages.length;
    window.send({ type: "revoke_source", sourceKey: task.scopedKey });
    await window.next("menu_status", from);
    gate.open();

    await window.next("error", from, (message) => message.conversationId === id);
    // Both the removal and the refused handover are reported.
    await window.until(() => window.messages.slice(from).filter((m) => m.type === "error").length === 2);
    expect(scripts).toEqual([]);
  });

  test("shutting down while the terminal is being prepared opens nothing", async () => {
    const context = await setup();
    const { gate, scripts, start, pin } = context;
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    pin(task.scopedKey);
    const id = await window.start(task.taskId, "hello");

    gate.close();
    window.send({ type: "conversation_terminal", conversationId: id });
    await gate.reached();
    const stopping = context.daemon.stop();
    gate.open();
    await stopping;

    expect(scripts).toEqual([]);
  });

  test("revoking a page whose session went to the terminal removes the script that names it", async () => {
    const { stateDir, scripts, start } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    await window.list(task.taskId);
    let from = window.messages.length;
    window.send({ type: "conversation_terminal", conversationId: id });
    await window.next("conversation_list", from, (message) => message.page[0]!.readOnly !== undefined);
    expect(fs.readFileSync(scripts[0]!, "utf8")).toContain("Launch plan");

    from = window.messages.length;
    window.send({ type: "revoke_source", sourceKey: task.scopedKey });
    await window.next("menu_status", from);

    expect(fs.readdirSync(path.join(stateDir, "terminal"))).toEqual([]);
  });

  test("agent errors reach the window without their JSON", () => {
    for (const [message, shown] of [
      ['Internal error: {"code":1}', "Internal error"],
      ['Request failed: { "status": 500 }', "Request failed"],
      ["Bad reply: {", "Bad reply"],
      ["Bad list [", "Bad list"],
      ['Rejected [ {"at": 1} ]', "Rejected"],
      ["Agent omp exited with code 3: TypeError: x is not a function\n    at run (a.ts:1)", "Agent omp exited with code 3: TypeError: x is not a function"],
    ]) {
      expect(userMessage(new Error(message))).toBe(shown!);
    }
  });

  test("the agent's model is part of the state", async () => {
    const { start } = await setup({ mode: "models" });
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");

    expect(window.states.get(id)!.model).toBe("Small");
  });

  test("`clip memory failed` in a session saves the attempt on its task", async () => {
    const setupResult = await setup();
    const { stateDir, shellEnv, start } = setupResult;
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    await window.start(task.taskId, "hello");

    const cli = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, "../src/cli.ts"), "memory", "failed", "Retried", "--reason", "flaky"],
      {
        env: {
          ...shellEnv,
          CLIP_STATE_DIR: stateDir,
          CLIP_TASK_ID: task.taskId,
          CLIP_ARTIFACT_KEY: task.scopedKey,
          CLIP_ARTIFACT_ID: task.memoryId!,
        },
        stdout: "ignore",
        stderr: "inherit",
      },
    );

    expect(await cli.exited).toBe(0);
    expect(setupResult.daemon.runtime.store.getTask(task.taskId)!.failedAttempts).toMatchObject([
      { summary: "Retried", reason: "flaky" },
    ]);
  });

  test("a session handed to the terminal is refused until the terminal is done, then shows its turns", async () => {
    const { stateDir, shellEnv, scripts, start, log } = await setup();
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    const id = await window.start(task.taskId, "hello");
    await window.list(task.taskId);

    let from = window.messages.length;
    window.send({ type: "conversation_terminal", conversationId: id });
    const taken = "This session is open in your terminal.";
    await window.next("conversation_list", from, (message) => message.page[0]!.readOnly === taken);
    expect(alive(log("new")[0]!.pid)).toBe(false);
    expect(await window.refused({ type: "conversation_prompt", conversationId: id, prompt: "more" })).toBe(taken);

    // The terminal app runs the script.
    const terminal = Bun.spawn(["/bin/sh", scripts[0]!], { env: shellEnv, stdin: "pipe", stdout: "ignore" });
    cleanups.push(() => terminal.kill("SIGKILL"));
    const record = path.join(stateDir, "terminal", `${id}.pid`);
    await until(() => fs.readFileSync(record, "utf8").startsWith(`${terminal.pid}\n`));
    expect(await window.refused({ type: "conversation_prompt", conversationId: id, prompt: "more" })).toBe(taken);
    from = window.messages.length;
    window.send({ type: "conversation_open", conversationId: id });
    await window.next("conversation_opened", from);

    from = window.messages.length;
    terminal.stdin.end();
    await terminal.exited;
    // Without anything being asked, the list says it can be continued again.
    await window.next("conversation_list", from, (message) => message.page[0]?.readOnly === undefined);
    from = window.messages.length;
    window.send({ type: "conversation_open", conversationId: id });
    await window.next("conversation_opened", from);
    expect(window.lines(id).at(-1)).toBe("message: typed in the terminal");
    await window.prompt(id, "back again");
    expect(window.lines(id).at(-2)).toBe("message: back again");
  });

  test("a session from the terminal overlay is listed as earlier and can be continued", async () => {
    const setupResult = await setup();
    const { root, agentDir, start, log } = setupResult;
    const window = await start();
    const { task } = await window.page(NOTION, "Launch plan", "body");
    expect((await window.list(task.taskId)).page).toEqual([]);
    const cwd = path.join(root, "overlay");
    fs.mkdirSync(cwd);
    // What the terminal overlay of an earlier version left on a task.
    const { store } = setupResult.daemon.runtime;
    store.upsertTask({ ...store.getTask(task.taskId)!, harnessId: "omp", ptySessionKey: task.taskId, harnessCwd: cwd });
    fs.writeFileSync(
      path.join(agentDir, `${taskIdToUuid(task.taskId)}.json`),
      JSON.stringify([{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "from the overlay" } }]),
    );

    const [earlier] = (await window.list(task.taskId)).page;
    expect(earlier).toMatchObject({ title: "Earlier session", status: "idle" });
    expect(earlier!.turns).toBeUndefined();
    const id = earlier!.conversationId;
    window.send({ type: "conversation_open", conversationId: id });
    await window.next("conversation_opened");
    expect(window.lines(id)).toEqual(["message: from the overlay"]);
    await window.prompt(id, "continue");

    expect(window.lines(id).slice(0, 2)).toEqual(["message: from the overlay", "message: continue"]);
    expect(log("load")).toMatchObject([{ cwd }]);
    expect((await window.list(task.taskId)).page.map((row) => row.conversationId)).toEqual([id]);
  });

  (OMP_BIN ? test : test.skip)(
    "with a real omp: a PR is reviewed in its worktree, and continued after a restart",
    async () => {
      const root = fs.realpathSync(fs.mkdtempSync("/tmp/clip-conv-"));
      cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
      const sent: string[] = [];
      const model = serveModel(({ messages, tools }: ModelRequest) => {
        // Requests without tools are side jobs, such as naming the session.
        if (!tools?.length) return { content: "Aux reply." };
        sent.push(JSON.stringify(messages));
        const asked = messages.findLastIndex((message) => message.role === "user");
        if (JSON.stringify(messages[asked]).includes("CONTINUE-NOW")) return { content: "Second reply." };
        const done = messages.slice(asked).filter((message) => message.role === "tool").length;
        if (done === 0) return { tool: "bash", args: { command: "rm gone.txt", i: "Removing file" } };
        if (done === 1) return { tool: "read", args: { path: "app.ts", i: "Reading" } };
        const edit = ["@@:open app.ts", "@@:find", "export const v = 2;", "@@:rep", "export const v = 3;", ""];
        if (done === 2) return { tool: "edit", args: { input: edit.join("\n"), i: "Editing" } };
        return { content: "Reviewed." };
      });
      cleanups.push(() => model.stop());

      const env = {
        ...ompEnv(root, model.baseUrl),
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const git = (cwd: string, ...args: string[]): void => {
        const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env, stderr: "pipe" });
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
      };
      // A checkout of acme/demo-repo, with PR 42 on a local bare remote.
      const remote = path.join(root, "remote.git");
      const checkout = path.join(root, "repos", "demo-repo");
      const stateDir = path.join(root, "s");
      for (const dir of [remote, checkout, stateDir]) fs.mkdirSync(dir, { recursive: true });
      git(remote, "init", "--bare", "-b", "main");
      git(checkout, "init", "-b", "main");
      git(checkout, "remote", "add", "origin", "https://github.com/acme/demo-repo.git");
      git(checkout, "config", `url.${remote}.insteadOf`, "https://github.com/acme/demo-repo.git");
      fs.writeFileSync(path.join(checkout, "app.ts"), "export const v = 1;\n");
      git(checkout, "add", ".");
      git(checkout, "commit", "-m", "initial");
      git(checkout, "push", "origin", "main");
      git(checkout, "checkout", "-b", "feature");
      fs.writeFileSync(path.join(checkout, "app.ts"), "export const v = 2;\n");
      fs.writeFileSync(path.join(checkout, "gone.txt"), "bye\n");
      git(checkout, "add", ".");
      git(checkout, "commit", "-m", "the change");
      git(checkout, "push", "origin", "feature", "feature:refs/pull/42/head");
      git(checkout, "checkout", "main");
      fs.writeFileSync(configPath(stateDir), JSON.stringify({ repoRoots: [path.join(root, "repos")] }));

      let daemon: Started | undefined;
      cleanups.push(async () => daemon?.stop());
      const boot = async (): Promise<Window> => {
        const result = await startDaemon({ stateDir, shellEnv: env });
        if (result.alreadyRunning) throw new Error("a daemon is already running");
        daemon = result;
        const window = await Window.open(result.socketPath);
        cleanups.push(() => window.close());
        return window;
      };

      let window = await boot();
      const url = "https://github.com/acme/demo-repo/pull/42";
      const { task } = await window.page(url, "The change", "PAGE-MARKER");
      const id = await window.start(task.taskId, "REMOVE-AND-EDIT please", "idle", "failed");
      const worktree = daemon!.runtime.store.getConversation(id)!.cwd!;
      expect(worktree).toStartWith(path.join(stateDir, "worktrees"));
      // Removing a file in the worktree is ordinary.
      expect(window.messages.filter((m) => m.type === "conversation_state" && m.state.status === "waiting")).toEqual([]);

      const edited = () =>
        window.items.get(id)!.flatMap((item) => (item.kind === "tool" ? (item.tool.diffs ?? []) : []));
      expect(fs.existsSync(path.join(worktree, "gone.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(worktree, "app.ts"), "utf8")).toBe("export const v = 3;\n");
      expect(fs.readFileSync(path.join(checkout, "app.ts"), "utf8")).toBe("export const v = 1;\n");
      expect(edited()).toMatchObject([{ added: 1, removed: 1 }]);
      const ended = ["reply: Reviewed.", "summary: 1 file changed +1 −1 · rm gone.txt passed"];
      expect(window.lines(id).slice(-2)).toEqual(ended);
      expect(window.states.get(id)!.model).toBe("Probe");

      await daemon!.stop();
      window = await boot();
      window.send({ type: "conversation_open", conversationId: id });
      await window.next("conversation_opened");

      expect(window.lines(id)[0]).toBe("message: REMOVE-AND-EDIT please");
      expect(edited()).toMatchObject([{ added: 1, removed: 1 }]);
      // The replayed history is summed up as the turn was.
      expect(window.lines(id).slice(-2)).toEqual(ended);
      await window.prompt(id, "CONTINUE-NOW");
      expect(window.lines(id).at(-1)).toBe("reply: Second reply.");
      for (const earlier of ["PAGE-MARKER", "REMOVE-AND-EDIT", "rm gone.txt", "Reviewed."]) {
        expect(sent.at(-1)).toContain(earlier);
      }
    },
    60_000,
  );
});

