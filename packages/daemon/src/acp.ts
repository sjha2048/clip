/**
 * Client for agents that speak the Agent Client Protocol (ADR 0005). Each open session has its own
 * child process, because a session's environment tells `clip` which task it works on. The agent
 * keeps the history, so a process that is gone, idle or crashed, is replaced and the session loaded
 * again on the next prompt. Running processes are noted in the state dir, because an agent can
 * outlive a daemon that dies without ending it.
 */
import fs from "node:fs";
import path from "node:path";
import type { QuestionField, QuestionValue } from "@clip/shared";
import {
  client as acpApp,
  CreateElicitationRequest,
  MessageTooLargeError,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type CreateElicitationResponse,
  type ElicitationContentValue,
  type ElicitationSchema,
  type EnumOption,
  type PermissionOption,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import pkg from "../package.json" with { type: "json" };
import { decidePermission, readCheckout } from "./permission.ts";

const DEFAULT_IDLE_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const INITIALIZE_TIMEOUT_MS = 30_000;
/** How long an agent gets to finish exiting once its output has ended, and the reverse. */
const DRAIN_MS = 1_000;
const STDERR_TAIL_CHARS = 4_000;
const ORPHAN_POLL_MS = 100;
const CANCELLED: RequestPermissionOutcome = { outcome: "cancelled" };
const CLOSED_WHILE_OPENING = "Session was closed while it was being opened";

export interface AcpAgent {
  id: string;
  command: string;
  args: string[];
}

export type AcpEvent =
  /** `replay` marks the history an agent sends while `load` runs. */
  | { type: "update"; update: SessionUpdate; replay: boolean }
  /** A tool call that waits for the user, with why. The options only allow or reject it this once. */
  | { type: "approval"; requestId: string; toolCall: ToolCallUpdate; options: PermissionOption[]; reason: string }
  /** A tool call Clip rejected itself, with why. */
  | { type: "refused"; toolCall: ToolCallUpdate; reason: string }
  | { type: "question"; requestId: string; message: string; fields: QuestionField[] }
  /** An approval or question was answered or cancelled, or the process ended. */
  | { type: "request_closed"; requestId: string }
  /** The model the agent says it uses: when a session opens, and whenever it changes. */
  | { type: "model"; name: string }
  /** After `close()` without an error, after an unexpected end with one. An idle stop is silent. */
  | { type: "exited"; error?: string };

export interface AcpOpenOptions {
  agent: AcpAgent;
  cwd: string;
  /** Added on top of the shell environment. */
  env: Record<string, string>;
  onEvent: (event: AcpEvent) => void;
  /** Gives up on a session that is still opening. It has no effect once the session is there. */
  signal?: AbortSignal;
}

interface SessionSettings {
  shellEnv: Record<string, string>;
  idleMs: number;
  killGraceMs: number;
  /** One file per running agent, named after its pid and holding its start time. */
  records: string;
}

type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

/** One agent process and the connection to it. */
interface AgentLink {
  child: Child;
  connection: ClientConnection;
  /** Resolves once the child is gone and what it sent has been handled. */
  done: Promise<void>;
  /** Resolves once the child is noted in the state dir. */
  recorded: Promise<void>;
  /** The session is open in it, so losing it is worth an `exited` event. */
  ready: boolean;
  /** Clip is ending it on purpose. */
  ending: boolean;
  /** What to do with updates while `session/load` replays the history. */
  replay?: "send" | "drop";
  /** How it ended; set before `done` resolves. */
  failure?: Error;
}

interface Turn {
  cancelled: boolean;
  ended: Promise<void>;
}

/** An approval or question waiting for the user. */
type OpenRequest =
  | { kind: "approval"; options: PermissionOption[]; reply(response: RequestPermissionResponse): void }
  | {
      kind: "question";
      fields: QuestionField[];
      schema: ElicitationSchema;
      reply(response: CreateElicitationResponse): void;
    };

/** The parts of a form property that decide how it is asked. Agents may send other kinds. */
interface FormProperty {
  type: string;
  title?: string | null;
  description?: string | null;
  default?: unknown;
  enum?: string[] | null;
  oneOf?: EnumOption[] | null;
  items?: { enum?: string[]; anyOf?: EnumOption[] };
}

/** What the window draws for one property of a form. A kind it cannot draw is typed in. */
function questionField(name: string, property: FormProperty, required: boolean): QuestionField {
  const { title, description, items } = property;
  const many = property.type === "array";
  const values = many ? items?.enum : property.enum;
  const options = (many ? items?.anyOf : property.oneOf)?.map((o) => ({ value: o.const, label: o.title })) ??
    values?.map((value) => ({ value, label: value }));
  let type: QuestionField["type"] = "text";
  if (many && options) type = "choices";
  else if (property.type === "string" && options) type = "choice";
  else if (property.type === "number" || property.type === "integer") type = "number";
  else if (property.type === "boolean") type = "boolean";
  const field: QuestionField = { name, label: title || name, required, type };
  if (description) field.hint = description;
  if (options && type !== "text") field.options = options;
  // The SDK has checked the defaults of the kinds it knows; any other may hold anything.
  if (property.default != null && (type !== "text" || typeof property.default === "string")) {
    field.initial = property.default as QuestionValue;
  }
  return field;
}

/** The user's answer as the form expects it. Throws with a reason the user can act on. */
function formContent(
  fields: QuestionField[],
  schema: ElicitationSchema,
  values: Record<string, QuestionValue>,
): Record<string, ElicitationContentValue> {
  const content: [string, ElicitationContentValue][] = [];
  for (const { name, label, type, required, options } of fields) {
    const value = Object.hasOwn(values, name) ? values[name]! : "";
    if (value === "" || (Array.isArray(value) && value.length === 0)) {
      if (required) throw new Error(`"${label}" needs an answer`);
      continue;
    }
    const offered = (choice: unknown) => options!.some((option) => option.value === choice);
    let wanted: string | undefined;
    if (type === "text" && typeof value !== "string") wanted = "text";
    else if (type === "boolean" && typeof value !== "boolean") wanted = "true or false";
    else if (type === "number" && !Number.isFinite(value)) wanted = "a number";
    else if (schema.properties![name]!.type === "integer" && !Number.isInteger(value)) wanted = "a whole number";
    else if (type === "choice" && !offered(value)) wanted = "one of the choices";
    else if (type === "choices" && !(Array.isArray(value) && value.every(offered))) wanted = "a list of the choices";
    if (wanted) throw new Error(`"${label}" must be ${wanted}`);
    content.push([name, value]);
  }
  return Object.fromEntries(content);
}

/** True if `promise` settles within `ms`. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise: expired, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(resolve, ms, false);
  try {
    return await Promise.race([promise.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Closing stdin is not enough: an agent may carry on with its turn without a reader. */
async function terminate(child: Child, graceMs: number): Promise<void> {
  child.kill("SIGTERM");
  if (!(await within(child.exited, graceMs))) child.kill("SIGKILL");
}

/**
 * When a running process started, or "" if there is none. With the pid this names one process, so a
 * reused pid is not taken for it. The locale and zone are fixed so that every daemon reads it alike.
 */
export async function startedAt(pid: number): Promise<string> {
  const ps = Bun.spawn(["/bin/ps", "-o", "stat=,lstart=", "-p", String(pid)], {
    env: { LC_ALL: "C", TZ: "UTC" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stat, ...started] = (await new Response(ps.stdout).text()).trim().split(/\s+/);
  // A zombie runs nothing, and can wait long for someone to reap it.
  return stat!.startsWith("Z") ? "" : started.join(" ");
}

async function record(dir: string, pid: number): Promise<void> {
  const started = await startedAt(pid);
  if (!started) return;
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(path.join(dir, String(pid)), started, { mode: 0o600 });
}

/** Ends the agents a daemon that died left running: they would share their sessions with ours. */
async function endOrphans(dir: string, graceMs: number): Promise<void> {
  const names = await fs.promises.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  await Promise.all(
    names.map(async (name) => {
      const file = path.join(dir, name);
      const pid = Number(name);
      const started = await fs.promises.readFile(file, "utf8");
      const killAt = Date.now() + graceMs;
      let sent: NodeJS.Signals | undefined;
      // Not our child, so there is no exit to await. The start time is checked before each signal.
      while (started && (await startedAt(pid)) === started) {
        const signal = Date.now() < killAt ? "SIGTERM" : "SIGKILL";
        if (signal !== sent) {
          try {
            process.kill(pid, signal);
          } catch (error) {
            // It exited since we looked.
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
          sent = signal;
        }
        await Bun.sleep(ORPHAN_POLL_MS);
      }
      await fs.promises.rm(file, { force: true });
    }),
  );
}

/** JSON-RPC errors may keep the real reason in `data`, behind a message like "Internal error". */
function readable(error: unknown): unknown {
  if (!(error instanceof RequestError) || error.data == null) return error;
  const data = error.data as { details?: unknown };
  const details = typeof data === "string" ? data : typeof data.details === "string" ? data.details : JSON.stringify(data);
  return new Error(`${error.message}: ${details}`, { cause: error });
}

export class AcpClient {
  private readonly settings: SessionSettings;
  /** Open sessions, including those still being opened. */
  private readonly sessions = new Set<AcpSession>();
  /** Settles once no agent of an earlier daemon is left running. */
  private readonly orphansEnded: Promise<void>;
  private stopped = false;

  /** The caller must hold the state dir's daemon lock: agents recorded there are ended. */
  constructor(opts: { shellEnv: Record<string, string>; stateDir: string; idleMs?: number; killGraceMs?: number }) {
    this.settings = {
      shellEnv: opts.shellEnv,
      idleMs: opts.idleMs ?? DEFAULT_IDLE_MS,
      killGraceMs: opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      records: path.join(opts.stateDir, "agents"),
    };
    this.orphansEnded = endOrphans(this.settings.records, this.settings.killGraceMs);
    // A failure is reported to whoever opens a session.
    this.orphansEnded.catch(() => {});
  }

  start(opts: AcpOpenOptions): Promise<AcpSession> {
    return this.open(opts);
  }

  load(sessionId: string, opts: AcpOpenOptions): Promise<AcpSession> {
    return this.open(opts, sessionId);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await Promise.all(Array.from(this.sessions, (session) => session.close()));
    await this.orphansEnded.catch(() => {});
  }

  private async open(opts: AcpOpenOptions, sessionId?: string): Promise<AcpSession> {
    if (this.stopped) throw new Error("The agent client is shut down");
    opts.signal?.throwIfAborted();
    for (const other of this.sessions) {
      if (sessionId !== undefined && other.id === sessionId) throw new Error(`Session ${sessionId} is already open`);
    }
    const session = new AcpSession(this.settings, opts, () => this.sessions.delete(session), sessionId);
    // Reserved before the first await, so that a second load of the same session is refused.
    this.sessions.add(session);
    // Closing ends a process that is still starting.
    const abort = () => void session.close();
    opts.signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.orphansEnded;
      await session.connect("send");
      opts.signal?.throwIfAborted();
    } catch (error) {
      if (opts.signal?.aborted) {
        // Rejected only once the process is gone, so that the session can be opened again.
        await session.close();
        throw opts.signal.reason;
      }
      this.sessions.delete(session);
      throw error;
    } finally {
      opts.signal?.removeEventListener("abort", abort);
    }
    return session;
  }
}

export class AcpSession {
  private readonly settings: SessionSettings;
  private readonly opts: AcpOpenOptions;
  private readonly forget: () => void;
  /** Unset until a new session has been created. */
  private sessionId?: string;
  private link?: AgentLink;
  /** An idle process on its way out. It must be gone before another one opens the same history. */
  private retiring?: Promise<void>;
  private turn?: Turn;
  private readonly requests = new Map<string, OpenRequest>();
  private idleTimer?: Timer;
  private closing?: Promise<void>;
  private embeddedContext = false;
  private model?: string;

  /** Use `AcpClient.start` or `AcpClient.load`. */
  constructor(settings: SessionSettings, opts: AcpOpenOptions, forget: () => void, sessionId?: string) {
    this.settings = settings;
    this.opts = opts;
    this.forget = forget;
    this.sessionId = sessionId;
  }

  get id(): string {
    return this.sessionId!;
  }

  /** Whether the agent that last ran this session accepts embedded resources in a prompt. */
  get takesContext(): boolean {
    return this.embeddedContext;
  }

  /** Starts an agent process and opens the session in it: a new one, or this one loaded again. */
  async connect(replay: "send" | "drop"): Promise<AgentLink> {
    if (this.closing) throw new Error(CLOSED_WHILE_OPENING);
    const link = this.spawn();
    const { id } = this.opts.agent;
    try {
      // Noted before it is given a session, so that no unrecorded process ever holds one.
      await link.recorded;
      const { agent } = link.connection;
      // No file system or terminal: the agent reads, writes and runs commands itself.
      const initialized = agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "clip", version: pkg.version },
        clientCapabilities: { elicitation: { form: {} }, session: { compaction: {} } },
      });
      if (!(await within(initialized, INITIALIZE_TIMEOUT_MS))) {
        throw new Error(`Agent ${id} did not answer initialize within ${INITIALIZE_TIMEOUT_MS / 1000} s`);
      }
      const { protocolVersion, agentCapabilities } = await initialized;
      if (protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(`Agent ${id} speaks ACP version ${protocolVersion}; Clip needs version ${PROTOCOL_VERSION}`);
      }
      this.embeddedContext = agentCapabilities?.promptCapabilities?.embeddedContext === true;
      const { cwd } = this.opts;
      if (this.sessionId === undefined) {
        const created = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
        this.sessionId = created.sessionId;
        this.noteModel(created.configOptions);
      } else {
        if (!agentCapabilities?.loadSession) throw new Error(`Agent ${id} cannot load sessions`);
        link.replay = replay;
        const loaded = await agent.request(methods.agent.session.load, {
          sessionId: this.sessionId,
          cwd,
          mcpServers: [],
        });
        link.replay = undefined;
        this.noteModel(loaded.configOptions);
      }
      if (this.closing) throw new Error(CLOSED_WHILE_OPENING);
      link.ready = true;
      this.armIdle();
      return link;
    } catch (error) {
      const reason = this.closing ? new Error(CLOSED_WHILE_OPENING) : await this.explain(link, error);
      await this.end(link);
      throw reason;
    }
  }

  async prompt(content: ContentBlock[]): Promise<StopReason> {
    if (this.closing) throw new Error("Session is closed");
    // Refused here: some agents silently cancel the running turn on a second prompt.
    if (this.turn) throw new Error("A turn is already running in this session");
    const ended = Promise.withResolvers<void>();
    const turn: Turn = { cancelled: false, ended: ended.promise };
    this.turn = turn;
    clearTimeout(this.idleTimer);
    let link: AgentLink | undefined;
    try {
      link = await this.live(turn);
      if (!link || turn.cancelled) return "cancelled";
      const response = await link.connection.agent.request(methods.agent.session.prompt, {
        sessionId: this.id,
        prompt: content,
      });
      return response.stopReason;
    } catch (error) {
      const reason = link ? await this.explain(link, error) : error;
      // The process was ended for ignoring the cancel, or the agent fails a cancelled turn.
      if (turn.cancelled) return "cancelled";
      throw reason;
    } finally {
      this.turn = undefined;
      ended.resolve();
      this.armIdle();
    }
  }

  approve(requestId: string, optionId: string): void {
    const request = this.requests.get(requestId);
    if (request?.kind !== "approval") throw new Error(`No open approval ${requestId}`);
    if (!request.options.some((option) => option.optionId === optionId)) {
      throw new Error(`Option ${optionId} was not offered for this approval`);
    }
    request.reply({ outcome: { outcome: "selected", optionId } });
    this.closeRequest(requestId);
  }

  /** Rejects the call and ends the turn, so that what the user says instead is heard at once. */
  async redirect(requestId: string): Promise<void> {
    const request = this.requests.get(requestId);
    if (request?.kind !== "approval") throw new Error(`No open approval ${requestId}`);
    const turn = this.turn;
    const reject = request.options.find(({ kind }) => kind === "reject_once");
    // Without a way to say no, cancelling the turn answers for it.
    if (reject) this.approve(requestId, reject.optionId);
    // The SDK writes the answer a few microtasks on, and the cancel must not overtake it.
    await Bun.sleep(0);
    if (turn && this.turn === turn && !turn.cancelled) this.cancel(turn);
  }

  /** `null` declines. A wrong or missing value throws and leaves the question open. */
  answer(requestId: string, values: Record<string, QuestionValue> | null): void {
    const request = this.requests.get(requestId);
    if (request?.kind !== "question") throw new Error(`No open question ${requestId}`);
    request.reply(
      values === null
        ? { action: "decline" }
        : { action: "accept", content: formContent(request.fields, request.schema, values) },
    );
    this.closeRequest(requestId);
  }

  async stop(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    if (!turn.cancelled) this.cancel(turn);
    await turn.ended;
  }

  close(): Promise<void> {
    // Deferred so that `closing` is set before any event listener can call back in.
    this.closing ??= Promise.resolve().then(async () => {
      // A process still starting has no turn to wind down.
      if (this.link && !this.link.ready) void this.end(this.link);
      await this.stop();
      clearTimeout(this.idleTimer);
      this.cancelRequests();
      if (this.link) await this.end(this.link);
      await this.retiring;
      this.forget();
      this.emit({ type: "exited" });
    });
    return this.closing;
  }

  private cancel(turn: Turn): void {
    turn.cancelled = true;
    this.cancelRequests();
    // While a process is still starting for this turn, there is nothing to tell it.
    if (this.link?.ready) {
      void this.link.connection.agent.notify(methods.agent.session.cancel, { sessionId: this.id }).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (this.link) void this.end(this.link);
    }, this.settings.killGraceMs);
    void turn.ended.then(() => clearTimeout(timer));
  }

  /** The process holding this session, or a new one if the last is gone. None for a cancelled turn. */
  private async live(turn: Turn): Promise<AgentLink | undefined> {
    await this.retiring;
    const current = this.link;
    if (current) {
      const { child, connection, ending } = current;
      if (!ending && child.exitCode === null && child.signalCode === null && !connection.signal.aborted) return current;
      // Two processes must never hold one session.
      await current.done;
    }
    if (turn.cancelled) return undefined;
    if (this.closing) throw new Error("Session is closed");
    // The caller already has the history, so the replay is dropped.
    return this.connect("drop");
  }

  private spawn(): AgentLink {
    const { agent, cwd } = this.opts;
    const env = { ...this.settings.shellEnv, ...this.opts.env };
    if (!path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }
    const command = Bun.which(agent.command, { PATH: env.PATH ?? "", cwd });
    if (!command) throw new Error(`Agent command not found: ${agent.command}`);
    const child: Child = Bun.spawn([command, ...agent.args], {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const input = new WritableStream<Uint8Array>({
      async write(chunk) {
        child.stdin.write(chunk);
        await child.stdin.flush();
      },
    });
    const connection = acpApp({ name: "clip" })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (link.replay === "drop") return;
        const { update } = params;
        this.emit({ type: "update", update, replay: link.replay === "send" });
        if (update.sessionUpdate === "config_option_update") this.noteModel(update.configOptions);
      })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) => this.askApproval(params, signal))
      .onRequest(methods.client.elicitation.create, ({ params, signal }) => this.askQuestion(params, signal))
      // A message past the SDK's size limit closes the connection; `supervise` reports it.
      .connect(ndJsonStream(input, child.stdout));
    const link: AgentLink = {
      child,
      connection,
      done: Promise.resolve(),
      recorded: record(this.settings.records, child.pid),
      ready: false,
      ending: false,
    };
    link.done = this.supervise(link);
    this.link = link;
    return link;
  }

  private async supervise(link: AgentLink): Promise<void> {
    const { child, connection } = link;
    const stderr = child.stderr.getReader();
    let tail = "";
    const drained = (async () => {
      const decoder = new TextDecoder();
      for (let chunk = await stderr.read(); !chunk.done; chunk = await stderr.read()) {
        tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-STDERR_TAIL_CHARS);
      }
    })().catch(() => {});
    // A process can outlive its connection, which is useless without it.
    void connection.closed.then(async () => {
      if (!(await within(child.exited, DRAIN_MS))) await terminate(child, this.settings.killGraceMs);
    });

    await child.exited;
    await link.recorded
      .then(() => fs.promises.rm(path.join(this.settings.records, String(child.pid)), { force: true }))
      // A record left behind names no running process, and the next daemon drops it.
      .catch(() => {});
    // Handle what it sent before it went. A grandchild can hold the pipes open for longer.
    if (!(await within(Promise.all([connection.closed, drained]), DRAIN_MS))) {
      connection.close();
      void stderr.cancel();
    }

    const reason: unknown = connection.signal.reason;
    const how =
      reason instanceof MessageTooLargeError
        ? `sent a message Clip cannot read (${reason.message})`
        : child.signalCode
          ? `exited on ${child.signalCode}`
          : `exited with code ${child.exitCode}`;
    const detail = tail.trim();
    link.failure = new Error(`Agent ${this.opts.agent.id} ${how}${detail ? `: ${detail}` : ""}`);
    if (this.link === link) this.link = undefined;
    // Once the session is closing, `close()` alone reports the end.
    if (link.ready && !link.ending && !this.closing) {
      clearTimeout(this.idleTimer);
      this.emit({ type: "exited", error: link.failure.message });
    }
  }

  private end(link: AgentLink): Promise<void> {
    link.ending = true;
    void terminate(link.child, this.settings.killGraceMs);
    return link.done;
  }

  /** A dropped connection means the process is ending, and how it ends says why. */
  private async explain(link: AgentLink, error: unknown): Promise<unknown> {
    if (!link.connection.signal.aborted) return readable(error);
    await link.done;
    return link.failure;
  }

  /**
   * The agent asks before a tool call. Ordinary ones are allowed and some refused at once (see
   * permission.ts); for the rest, resolves when the user answers or the request is moot.
   */
  private askApproval(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): RequestPermissionResponse | Promise<RequestPermissionResponse> {
    // A cancelled turn answers every request, including ones that were already on their way.
    if (this.turn?.cancelled || this.closing) return { outcome: CANCELLED };
    const { toolCall } = params;
    const verdict = decidePermission(params, {
      cwd: this.opts.cwd,
      home: this.settings.shellEnv.HOME,
      env: this.opts.env,
      checkout: (dir) => readCheckout(dir, { ...this.settings.shellEnv, ...this.opts.env }),
    });
    // Only this once: after "always" the agent would stop asking, and Clip would see nothing more.
    const options = params.options.filter(({ kind }) => kind === "allow_once" || kind === "reject_once");
    if (verdict.action !== "ask") {
      const wanted = verdict.action === "allow" ? "allow_once" : "reject_once";
      const option = options.find(({ kind }) => kind === wanted);
      if (verdict.action === "refuse") this.emit({ type: "refused", toolCall, reason: verdict.reason });
      return { outcome: option ? { outcome: "selected", optionId: option.optionId } : CANCELLED };
    }
    if (options.length === 0) return { outcome: CANCELLED };
    const requestId = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<RequestPermissionResponse>();
    this.holdRequest(requestId, { kind: "approval", options, reply: resolve }, signal);
    this.emit({ type: "approval", requestId, toolCall, options, reason: verdict.reason });
    return promise;
  }

  /** The agent asks the user to fill in a form. */
  private askQuestion(
    params: CreateElicitationRequest,
    signal: AbortSignal,
  ): CreateElicitationResponse | Promise<CreateElicitationResponse> {
    // Only forms, and only this session's: not ones tied to a request such as signing in.
    if (!CreateElicitationRequest.isForm(params) || !("sessionId" in params) || params.sessionId !== this.sessionId) {
      return { action: "decline" };
    }
    if (this.turn?.cancelled || this.closing) return { action: "cancel" };
    const { message, requestedSchema: schema } = params;
    const fields = Object.entries(schema.properties ?? {}).map(([name, property]) =>
      questionField(name, property as FormProperty, schema.required?.includes(name) ?? false),
    );
    const requestId = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<CreateElicitationResponse>();
    this.holdRequest(requestId, { kind: "question", fields, schema, reply: resolve }, signal);
    this.emit({ type: "question", requestId, message, fields });
    return promise;
  }

  private holdRequest(requestId: string, request: OpenRequest, signal: AbortSignal): void {
    this.requests.set(requestId, request);
    clearTimeout(this.idleTimer);
    // The agent withdrew the request, or the connection closed.
    signal.addEventListener("abort", () => this.cancelRequest(requestId), { once: true });
  }

  private cancelRequest(requestId: string): void {
    const request = this.requests.get(requestId);
    if (!request) return;
    if (request.kind === "approval") request.reply({ outcome: CANCELLED });
    else request.reply({ action: "cancel" });
    this.closeRequest(requestId);
  }

  private cancelRequests(): void {
    for (const requestId of this.requests.keys()) this.cancelRequest(requestId);
  }

  private closeRequest(requestId: string): void {
    this.requests.delete(requestId);
    this.emit({ type: "request_closed", requestId });
    this.armIdle();
  }

  /** Reports the model named by the agent's model setting, if it has one and it changed. */
  private noteModel(configOptions: SessionConfigOption[] | null | undefined): void {
    const setting = configOptions?.find((option) => option.category === "model");
    if (setting?.type !== "select") return;
    const choices = setting.options.flatMap((entry) => ("group" in entry ? entry.options : [entry]));
    const name = choices.find((choice) => choice.value === setting.currentValue)?.name ?? setting.currentValue;
    if (name === this.model) return;
    this.model = name;
    this.emit({ type: "model", name });
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer);
    if (!this.link?.ready || this.link.ending || this.turn || this.requests.size > 0 || this.closing) return;
    this.idleTimer = setTimeout(() => {
      const link = this.link;
      if (!link) return;
      this.link = undefined;
      this.retiring = this.end(link);
    }, this.settings.idleMs);
  }

  private emit(event: AcpEvent): void {
    try {
      this.opts.onEvent(event);
    } catch (error) {
      // A faulty listener must not stall the protocol stream.
      console.error("[clip] ACP event listener failed:", error);
    }
  }
}
