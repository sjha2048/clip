/**
 * The conversations the window shows (ADR 0005). Each is a row in clip.db and, while a client has
 * it open or it is busy, its items and its agent session in memory. The agent keeps the history, so
 * what is dropped here is loaded again.
 */
import fs from "node:fs";
import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk";
import {
  parseArtifact,
  type ClientMessage,
  type ConversationItem,
  type ConversationItemChange,
  type ConversationRequest,
  type ConversationState,
  type ConversationStatus,
  type ConversationSummary,
  type DurableTask,
  type PageRead,
  type PendingApproval,
  type ServerMessage,
  type SourceSnapshot,
  type TurnProgress,
} from "@clip/shared";
import type { AcpClient, AcpEvent, AcpOpenOptions, AcpSession } from "./acp.ts";
import {
  approvalTaskId,
  decideApproval,
  draftCard,
  editApproval,
  EMPTY_TEXT,
  loadApprovals,
  recordRemoteBranch,
} from "./approvals.ts";
import { loadAcpAgent } from "./config.ts";
import { repoRootFor, sessionFolder } from "./folder.ts";
import { findCommand } from "./setup-check.ts";
import { taskIdToUuid } from "./identity.ts";
import {
  hasTerminalRecord,
  isOpenInTerminal,
  openInTerminal,
  removeTerminalRecord,
  terminalRecords,
} from "./open-terminal.ts";
import { pageRead, savedRead } from "./page-read.ts";
import { PushPreviews } from "./push.ts";
import type { TaskRuntime } from "./runtime.ts";
import type { ClientSink } from "./sessions.ts";
import { REVOKED_PAGE, type ClipStore, type ConversationRow } from "./store.ts";
import { Transcript, wrapContext } from "./transcript.ts";
import { prepareWorkspace, type Workspace } from "./workspace.ts";

const AGENT = "omp";
const FLUSH_MS = 50;
/** Sessions that are not running, listed for the menu bar. */
const LATEST_LIMIT = 10;
/** How often to look whether a terminal still has a session, while one does. */
const TERMINAL_CHECK_MS = 3_000;
const TITLE_CHARS = 120;
/** The updates of an agent that say what a turn is doing. */
const STEPS: Record<string, true> = {
  agent_message_chunk: true,
  agent_thought_chunk: true,
  tool_call: true,
  tool_call_update: true,
  plan: true,
  compaction_update: true,
};
const ACTIVE: Partial<Record<ConversationStatus, true>> = { starting: true, working: true, waiting: true };
const RUNNING_ELSEWHERE = "Another session on this page is still running";
const IN_TERMINAL = "This session is open in your terminal.";
const REMOVED = "Clip's access to this page was removed.";
const NOT_OPEN = "That request is no longer open.";

export type ConversationMessage = Extract<ClientMessage, { type: `conversation_${string}` }>;

interface Conversation {
  row: ConversationRow;
  transcript: Transcript;
  /** Set only while `transcript` holds the whole history. */
  session?: AcpSession;
  /** The session being started or loaded; `done` settles once it is there, or its process gone. */
  connecting?: { done: Promise<void>; abort: AbortController };
  /** From a message being accepted until the agent is done with it. */
  turn?: AbortController;
  /** How the turn is going, and when its viewers were last told. */
  progress?: TurnProgress & { sentAt: number };
  /** `transcript` holds a message the agent may not have, so nothing else does. */
  unsent?: boolean;
  /** Being opened in the terminal. */
  handingOver?: boolean;
  held?: string;
  /** The turn was ended to deliver what the user said instead of allowing a call, so it is no stop. */
  redirected?: boolean;
  model?: string;
  /** What was last sent of the page. */
  read?: PageRead;
  /** What the agent asks. The task's proposed decisions and drafts are added to each state. */
  requests: ConversationRequest[];
  /** Clients that get the items. */
  viewers: Set<ClientSink>;
  /** Clients that asked to open it and have not had it yet. */
  opening: Set<ClientSink>;
  /** Item changes not yet sent. */
  changes: ConversationItemChange[];
  flush?: Timer;
}

/** A list a client asked for, which it is sent again when that changes. */
interface ListWatch {
  taskId?: string;
  sent?: string;
  queue: Promise<void>;
}

/** A client keeps the overview and one page's list at the same time. */
interface ListWatches {
  overview?: ListWatch;
  page?: ListWatch;
}

export interface ConversationsOptions {
  stateDir: string;
  runtime: TaskRuntime;
  acp: AcpClient;
  shellEnv: Record<string, string>;
  /** Reads the login shell's PATH again, for an agent installed since the daemon started. */
  relook?: () => void;
  /** Replaces the user's terminal app, for tests. */
  openTerminal?: (file: string) => Promise<void>;
  /** Shortens the wait between looks at the terminal, for tests. */
  terminalCheckMs?: number;
}

/** Errors reach the window as text: the first line, without the JSON an agent may attach. */
export function userMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split("\n", 1)[0]!.replace(/:?\s*(?:\{[\s"].*|\[\s*\{.*|[{[]\s*)$/, "");
  return line || "The agent failed without saying why.";
}

/** The line of git's or gh's output that says what went wrong. */
function unsentReason(error: string): string {
  const lines = error
    .replace(/^git push failed: /, "")
    .split("\n")
    .map((line) => line.trim().replace(/\s+/g, " "));
  return userMessage(lines.find((line) => /^(!|fatal:|error:)/.test(line)) ?? error);
}

/** Settles with `promise`, or rejects as soon as the signal aborts. */
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function folderGone(row: ConversationRow): string | undefined {
  if (!row.cwd || fs.statSync(row.cwd, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  return `The folder this session worked in is gone: ${row.cwd}`;
}

/** The ID under which a task's session from the terminal overlay is listed. */
function earlierId(taskId: string): string {
  return taskIdToUuid(`earlier:${taskId}`);
}

export class Conversations {
  private readonly live = new Map<string, Conversation>();
  /**
   * Why calls were rejected, by conversation and call ID. It outlasts the conversation in memory,
   * whose history is loaded again from the agent.
   */
  private readonly refusals = new Map<string, Map<string, string>>();
  /** Drafts the user has decided whose outcome is not saved yet. */
  private readonly deciding = new Set<string>();
  private readonly pushes: PushPreviews;
  /** Desktop clients, which are told about every conversation's state. */
  private readonly clients = new Set<ClientSink>();
  private readonly lists = new Map<ClientSink, ListWatches>();
  /** Sessions a terminal may have, which are looked after until it has let go. */
  private readonly inTerminal: Set<string>;
  private terminalTimer?: Timer;
  /** Sessions on their way out; the agent's session must not be loaded again before they are gone. */
  private readonly closing = new Map<string, Promise<void>>();
  private readonly store: ClipStore;
  private listTimer?: Timer;
  /** Aborted at shutdown, after which the store is closed and nothing may be started. */
  private readonly lifetime = new AbortController();

  constructor(private readonly opts: ConversationsOptions) {
    this.store = opts.runtime.store;
    this.store.reconcileInterruptedConversations();
    this.pushes = new PushPreviews(
      opts.shellEnv,
      (draft, tip) => recordRemoteBranch(opts.stateDir, draft.key, draft.id, tip),
      (draft) => {
        if (!this.lifetime.signal.aborted && draft.taskId) this.publishTask(draft.taskId);
      },
    );
    // A terminal outlives the daemon that opened it.
    this.inTerminal = new Set(terminalRecords(opts.stateDir));
    this.watchTerminals();
  }

  subscribe(sink: ClientSink): void {
    this.clients.add(sink);
  }

  closeClient(sink: ClientSink): void {
    this.clients.delete(sink);
    this.lists.delete(sink);
    for (const conversation of this.live.values()) this.leave(sink, conversation);
  }

  handle(sink: ClientSink, msg: ConversationMessage): void {
    this.subscribe(sink);
    void this.route(sink, msg).catch((error) => {
      const conversationId = msg.type === "conversation_list" ? undefined : msg.conversationId;
      sink({ type: "error", conversationId, message: userMessage(error) });
    });
  }

  /** Forget every conversation on the page, or that saw the source. */
  revoke(sourceKey: string): void {
    for (const { id } of this.store.deleteConversationsTouching(sourceKey)) {
      // The terminal's script names the page.
      removeTerminalRecord(this.opts.stateDir, id);
      this.inTerminal.delete(id);
      this.refusals.delete(id);
      const conversation = this.live.get(id);
      if (!conversation) continue;
      this.live.delete(id);
      conversation.turn?.abort();
      conversation.connecting?.abort.abort();
      clearTimeout(conversation.flush);
      for (const sink of new Set([...conversation.viewers, ...conversation.opening])) {
        sink({ type: "error", conversationId: id, message: REMOVED });
      }
      this.closeSession(conversation);
    }
    // A proposal that drew on the source goes from the sessions that stay.
    for (const conversation of this.live.values()) this.publish(conversation);
    this.refreshLists();
  }

  /** A decision or draft was added or decided: the task's sessions show or drop its card. */
  publishTask(taskId: string): void {
    for (const conversation of this.live.values()) {
      if (conversation.row.taskId === taskId) this.publish(conversation);
    }
  }

  /** Drafts were added or decided under this approval key. */
  draftsChanged(key: string): void {
    // Read now, so that where a push's remote branch stands is noted when it is drafted.
    for (const draft of loadApprovals(this.opts.stateDir, key)) {
      if (draft.status === "pending" && draft.kind === "git-push") this.pushes.get(draft);
    }
    const taskId = approvalTaskId(key);
    if (taskId) this.publishTask(taskId);
  }

  /** An agent of this task was shown more, through `clip recall`. */
  addSources(taskId: string, sources: string[]): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    const others = sources.filter((source) => source !== task.scopedKey);
    if (others.length === 0) return;
    for (const stored of this.store.listConversations(task.scopedKey)) {
      const conversation = this.live.get(stored.id);
      const running = conversation?.session || conversation?.turn || hasTerminalRecord(this.opts.stateDir, stored.id);
      if (stored.taskId !== taskId || !running) continue;
      const row = conversation?.row ?? stored;
      row.sources = [...new Set([...row.sources, ...others])];
      this.store.upsertConversation(row);
    }
  }

  /** Rows stay as they are, so that the next start knows which were interrupted. */
  shutdown(): void {
    this.lifetime.abort();
    clearTimeout(this.listTimer);
    clearInterval(this.terminalTimer);
    for (const conversation of this.live.values()) {
      clearTimeout(conversation.flush);
      conversation.turn?.abort();
    }
  }

  private async route(sink: ClientSink, msg: ConversationMessage): Promise<void> {
    switch (msg.type) {
      case "conversation_start":
        return this.start(sink, msg);
      case "conversation_prompt":
        return this.prompt(msg.conversationId, msg.prompt, msg.rejects);
      case "conversation_open":
        return this.show(sink, msg.conversationId);
      case "conversation_leave": {
        const conversation = this.live.get(msg.conversationId);
        if (conversation) this.leave(sink, conversation);
        return;
      }
      case "conversation_answer":
        return this.answer(msg);
      case "conversation_stop":
        return this.stop(msg.conversationId);
      case "conversation_take_back":
        return this.takeBack(sink, msg.conversationId);
      case "conversation_terminal":
        return this.terminal(msg.conversationId);
      case "conversation_list": {
        const watches = this.lists.get(sink) ?? {};
        const slot = msg.taskId === undefined ? "overview" : "page";
        const watch: ListWatch = { taskId: msg.taskId, queue: watches[slot]?.queue ?? Promise.resolve() };
        watches[slot] = watch;
        this.lists.set(sink, watches);
        return this.sendList(sink, watch);
      }
    }
  }

  // ---- Commands ----

  private async start(sink: ClientSink, msg: Extract<ConversationMessage, { type: "conversation_start" }>): Promise<void> {
    const { conversationId: id, taskId, prompt, snapshot } = msg;
    if (this.live.has(id) || this.store.getConversation(id)) return this.show(sink, id);
    const task = this.store.getTask(taskId);
    if (!task) throw new Error("That page is no longer known to Clip. Open Clip again on it.");
    if (this.store.revocations()([task.scopedKey])) throw new Error(REVOKED_PAGE);
    if (snapshot && !snapshot.artifact?.key) throw new Error("The captured page is incomplete. Open Clip again on it.");
    // Refused before anything is kept, so that the window gets the text back.
    const { command } = loadAcpAgent(this.opts.stateDir, AGENT);
    if (!findCommand(command, this.opts.shellEnv, this.opts.relook)) {
      throw new Error(`Clip can't find ${command}, so this wasn't sent. Choose Set Up Clip… in the menu bar.`);
    }

    // Accepting the page moves the task's sessions to its profile, so every refusal comes before it.
    const { runtime, stateDir } = this.opts;
    const capture = snapshot ?? runtime.snapshotOf(task);
    const key = runtime.keyWith(task, capture);
    const root = repoRootFor(stateDir, task, capture.artifact?.repo, key);
    if (root !== undefined && fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new Error(`The checkout at ${root} is gone. Choose another folder for this page, then try again.`);
    }
    if (this.store.findRunningConversation(key) ?? this.store.findRunningConversation(task.scopedKey)) {
      throw new Error(RUNNING_ELSEWHERE);
    }

    runtime.acceptSnapshot(task, capture);
    task.objective ??= prompt.slice(0, 240);
    this.store.upsertTask(task);
    for (const other of this.live.values()) {
      if (other.row.taskId === taskId) other.row.scopedKey = task.scopedKey;
    }

    const now = Date.now();
    const conversation = this.add({
      id,
      taskId,
      scopedKey: task.scopedKey,
      agent: AGENT,
      title: prompt.trim().split("\n", 1)[0]!.slice(0, TITLE_CHARS),
      status: "starting",
      createdAt: now,
      lastActiveAt: now,
      turns: 0,
      sources: [],
    });
    this.startTurn(conversation, prompt, snapshot);
    this.attach(conversation, sink);
  }

  private async prompt(id: string, prompt: string, rejects?: string): Promise<void> {
    const conversation = this.find(id);
    if (!conversation.turn) {
      try {
        const reason = folderGone(conversation.row);
        if (reason) throw new Error(reason);
        // No await unless a terminal was asked for, so that messages are taken in the order sent.
        const inTerminal = hasTerminalRecord(this.opts.stateDir, id) && (await isOpenInTerminal(this.opts.stateDir, id));
        this.requireLive(conversation);
        if (inTerminal || conversation.handingOver) throw new Error(IN_TERMINAL);
        // Another message may have started a turn while the terminal was looked at.
        if (!conversation.turn) {
          if (this.store.findRunningConversation(conversation.row.scopedKey, id)) throw new Error(RUNNING_ELSEWHERE);
          this.startTurn(conversation, prompt);
          return;
        }
      } catch (error) {
        this.release(conversation);
        throw error;
      }
    }
    conversation.held = conversation.held === undefined ? prompt : `${conversation.held}\n\n${prompt}`;
    // Held first, so that the message is safe however the turn now ends.
    if (rejects !== undefined) this.redirect(conversation, rejects);
    this.publish(conversation);
  }

  /** An approval answered or withdrawn meanwhile leaves the message to wait for the turn. */
  private redirect(conversation: Conversation, requestId: string): void {
    const { session, requests } = conversation;
    if (!session || !requests.some((open) => open.id === requestId && open.kind === "approval")) return;
    conversation.redirected = true;
    void session.redirect(requestId);
  }

  private async show(sink: ClientSink, id: string): Promise<void> {
    const conversation = this.find(id);
    conversation.opening.add(sink);
    if (!conversation.session && conversation.row.sessionId) {
      try {
        await this.loadHistory(conversation);
      } catch (error) {
        // An agent may refuse to load from anywhere but the folder the session worked in.
        const reason = folderGone(conversation.row) ?? userMessage(error);
        const note = `Could not load this session. ${reason}`;
        this.push(conversation, conversation.transcript.setNote("clip-load", note));
      }
    }
    // Gone: the client left again, or access was removed while the history was loading.
    if (!conversation.opening.delete(sink) || this.live.get(id) !== conversation) return;
    this.attach(conversation, sink);
    // The remote may have moved since a waiting push was last read.
    for (const draft of this.openDrafts(conversation.row.taskId)) {
      if (draft.kind === "git-push") void this.pushes.read(draft);
    }
  }

  private answer(msg: Extract<ConversationMessage, { type: "conversation_answer" }>): Promise<void> | void {
    if (msg.optionId === undefined && !msg.values && !msg.decline) return this.keepText(msg);
    const conversation = this.live.get(msg.conversationId);
    const request = conversation?.requests.find((open) => open.id === msg.requestId);
    if (!request) return this.decide(msg);
    const session = conversation!.session;
    if (!session) throw new Error(NOT_OPEN);
    if (request.kind === "approval") {
      if (msg.optionId === undefined) throw new Error("Choose one of the options.");
      session.approve(request.id, msg.optionId);
      if (request.options.some((option) => option.id === msg.optionId && option.kind.startsWith("allow"))) {
        conversation!.transcript.allowed(request.id);
      }
    } else if (msg.decline) {
      session.answer(request.id, null);
    } else {
      if (!msg.values) throw new Error("Fill in the form, or decline it.");
      session.answer(request.id, msg.values);
    }
  }

  /**
   * The user changed a draft's text and has not decided. Never an error: the client would take it
   * for the refusal of a message, and it still has the text.
   */
  private async keepText(msg: Extract<ConversationMessage, { type: "conversation_answer" }>): Promise<void> {
    const row = this.live.get(msg.conversationId)?.row ?? this.store.getConversation(msg.conversationId);
    const draft = row && this.openDrafts(row.taskId).find((open) => open.id === msg.requestId);
    if (!draft) return;
    await editApproval(this.opts.stateDir, draft.key, draft.id, msg.text!);
    if (!this.lifetime.signal.aborted) this.publishTask(row.taskId);
  }

  /** The user's verdict on a proposal or draft. It is the task's, so no agent process is needed. */
  private decide(msg: Extract<ConversationMessage, { type: "conversation_answer" }>): Promise<void> | void {
    const { conversationId, requestId, optionId, decline } = msg;
    const row = this.live.get(conversationId)?.row ?? this.store.getConversation(conversationId);
    if (!row) throw new Error(NOT_OPEN);
    // The other of two quick clicks.
    if (this.deciding.has(requestId)) return;
    const { runtime } = this.opts;
    const draft = this.openDrafts(row.taskId).find((open) => open.id === requestId);
    if (!draft && !runtime.proposedDecisions(row.taskId).some((decision) => decision.id === requestId)) {
      throw new Error(NOT_OPEN);
    }
    if (!decline && optionId !== "accept") throw new Error("Choose one of the options.");
    if (draft) {
      const text = draftCard(draft).editable && !decline ? msg.text : undefined;
      if (text !== undefined && !text.trim()) throw new Error(EMPTY_TEXT);
      return this.decideDraft(conversationId, row.taskId, draft, decline ? "reject" : "approve", text);
    }
    runtime.decideDecision(row.taskId, requestId, decline ? "reject" : "accept");
    this.publishTask(row.taskId);
  }

  /** The task's drafts that still wait for the user. */
  private openDrafts(taskId: string): PendingApproval[] {
    return this.opts.runtime.pendingDrafts(taskId).filter((draft) => !this.deciding.has(draft.id));
  }

  /**
   * Sending can outlast the window's interest, so its outcome is a line in the conversation, and a
   * notification when it failed. It is no error, which the window would take for its latest message's.
   */
  private async decideDraft(
    conversationId: string,
    taskId: string,
    draft: PendingApproval,
    verdict: "approve" | "reject",
    text?: string,
  ): Promise<void> {
    const { stateDir, runtime, shellEnv: env } = this.opts;
    const { action, text: body, note } = draftCard(draft);
    const push = action === "Push";
    const what = push ? ` ${body}` : note ? ` to ${note}` : "";
    const say = (text: string): void => {
      const conversation = this.live.get(conversationId);
      if (conversation) this.push(conversation, conversation.transcript.setNote(`clip-draft-${draft.id}`, text));
    };
    this.deciding.add(draft.id);
    try {
      if (verdict === "approve") say(`${push ? "Pushing" : "Posting"}${what}…`);
      this.publishTask(taskId);
      const decided = await decideApproval(stateDir, draft.key, draft.id, verdict, { env, body: text });
      // Sending may take long enough for the daemon to have stopped.
      if (this.lifetime.signal.aborted) return;
      const { status, result, error, edited, payload } = decided.find((item) => item.id === draft.id)!;
      if (status === "approved") say(push ? `Pushed${what}` : result!);
      if (status === "failed") {
        const reason = unsentReason(error!);
        // The card is gone, and with it the only place the user's own words were shown.
        const lost = edited ? `\n\nYour text:\n${payload.body}` : "";
        say(`Not ${push ? "pushed" : "posted"}${what}: ${reason}${lost}`);
        runtime.announceUnsent(taskId, draft, reason);
      }
      runtime.announceApprovals(draft.key);
    } finally {
      this.deciding.delete(draft.id);
      this.pushes.forget(draft.id);
      if (!this.lifetime.signal.aborted) this.publishTask(taskId);
    }
  }

  /** Hands the held message back to the client that asked, unless the turn already sent it. */
  private takeBack(sink: ClientSink, id: string): void {
    const conversation = this.live.get(id);
    const held = conversation?.held;
    if (conversation && held !== undefined) {
      conversation.held = undefined;
      this.publish(conversation);
    }
    sink({ type: "conversation_taken_back", conversationId: id, held });
  }

  private async stop(id: string): Promise<void> {
    const conversation = this.live.get(id);
    if (!conversation?.turn) return;
    conversation.held = undefined;
    conversation.turn.abort();
    conversation.transcript.interrupt();
    // Ends a process that has not answered yet; the next message waits until it is gone.
    conversation.connecting?.abort.abort();
    this.publish(conversation);
    await conversation.session?.stop();
  }

  private async terminal(id: string): Promise<void> {
    const conversation = this.find(id);
    const { row } = conversation;
    try {
      if (conversation.turn) throw new Error("Wait for this turn to finish, or stop it, before opening the terminal.");
      if (conversation.handingOver) return;
      conversation.handingOver = true;
      try {
        if (!row.sessionId) throw new Error("This session has nothing to open yet.");
        const reason = folderGone(row);
        if (reason) throw new Error(reason);
        if (await isOpenInTerminal(this.opts.stateDir, id)) throw new Error(IN_TERMINAL);
        const { workspace } = await this.prepare(conversation, undefined, this.lifetime.signal);
        await conversation.connecting?.done.catch(() => {});
        // Clip's own process goes first: two must not write one history.
        this.closeSession(conversation);
        await this.closing.get(id);
        // Any of the waits above may have outlived the daemon or the user's access.
        this.requireLive(conversation);
        await openInTerminal(
          this.opts.stateDir,
          {
            id,
            agent: loadAcpAgent(this.opts.stateDir, row.agent),
            sessionId: row.sessionId,
            cwd: workspace.cwd,
            env: workspace.env,
          },
          { shellEnv: this.opts.shellEnv, open: this.opts.openTerminal },
        );
        // Revoked while the terminal app was starting: the script must not stay.
        if (this.live.get(id) !== conversation) removeTerminalRecord(this.opts.stateDir, id);
        this.requireLive(conversation);
        this.inTerminal.add(id);
        this.watchTerminals();
      } finally {
        conversation.handingOver = false;
      }
      this.refreshLists();
    } finally {
      this.release(conversation);
    }
  }

  private watchTerminals(): void {
    if (this.inTerminal.size === 0) return;
    this.terminalTimer ??= setInterval(
      () => void this.checkTerminals(),
      this.opts.terminalCheckMs ?? TERMINAL_CHECK_MS,
    );
  }

  private async checkTerminals(): Promise<void> {
    for (const id of this.inTerminal) {
      if (await isOpenInTerminal(this.opts.stateDir, id)) continue;
      // Only the first of two overlapping checks acts.
      if (this.lifetime.signal.aborted || !this.inTerminal.delete(id)) continue;
      // What is in memory lacks the terminal's turns. Whoever opens it next gets them.
      const conversation = this.live.get(id);
      if (conversation && !conversation.session && this.idle(conversation)) this.live.delete(id);
      this.refreshLists();
    }
    if (this.inTerminal.size > 0) return;
    clearInterval(this.terminalTimer);
    this.terminalTimer = undefined;
  }

  // ---- Turns ----

  private startTurn(conversation: Conversation, prompt: string, snapshot?: SourceSnapshot): void {
    const turn = new AbortController();
    conversation.turn = turn;
    conversation.redirected = false;
    const { row } = conversation;
    row.turns += 1;
    row.error = undefined;
    row.status = conversation.session ? "working" : "starting";
    row.turnStartedAt = row.lastActiveAt = Date.now();
    conversation.progress = { startedAt: row.turnStartedAt, activeAt: row.turnStartedAt, sentAt: 0 };
    // A history still to be loaded has to come before the new message.
    const added = conversation.session !== undefined || row.sessionId === undefined;
    if (added) this.push(conversation, conversation.transcript.addMessage(prompt));
    this.save(conversation);
    void this.runTurn(conversation, turn.signal, prompt, snapshot, added);
  }

  private async runTurn(
    conversation: Conversation,
    signal: AbortSignal,
    prompt: string,
    snapshot: SourceSnapshot | undefined,
    added: boolean,
  ): Promise<void> {
    const { row } = conversation;
    const previousHash = row.contextHash;
    const previousRead = conversation.read;
    let sentHash: string | undefined;
    let status: ConversationStatus = "idle";
    let failure: string | undefined;
    let note: string | undefined;
    let handed = false;
    try {
      const { workspace, capture, keepContext } = await untilAborted(
        this.prepare(conversation, snapshot, signal),
        signal,
      );
      if (workspace.note) {
        this.push(conversation, conversation.transcript.setNote("clip-folder", workspace.note));
      }
      await untilAborted(this.connect(conversation, workspace.cwd, workspace.env, true), signal);
      if (!added) {
        added = true;
        this.push(conversation, conversation.transcript.addMessage(prompt));
      }
      signal.throwIfAborted();
      const { session } = conversation;
      // A session that a terminal took while it was being loaded is not kept.
      if (!session) throw new Error(IN_TERMINAL);

      const content: ContentBlock[] = [{ type: "text", text: prompt }];
      // Sent with the first message, after compaction, and when the page has changed since.
      if (row.contextHash === undefined || (!keepContext && workspace.context.hash !== row.contextHash)) {
        sentHash = row.contextHash = workspace.context.hash;
        conversation.read = pageRead(this.opts.stateDir, row.taskId, capture);
        const text = wrapContext(workspace.context.text);
        content.unshift(
          session.takesContext
            ? { type: "resource", resource: { uri: workspace.context.uri, mimeType: "text/markdown", text } }
            : { type: "text", text },
        );
      }
      row.status = "working";
      this.save(conversation);
      // The message goes out with the changes named, so the next visit need not report them again.
      if (this.opts.runtime.capturedSnapshot(row.taskId)) this.opts.runtime.acknowledgeChanges(row.taskId);

      const reason = await session.prompt(content);
      handed = true;
      if (reason === "cancelled") status = "stopped";
      else if (reason === "refusal") note = "The agent declined to continue.";
      else if (reason !== "end_turn") note = "The agent stopped at a limit before it was done.";
    } catch (error) {
      if (signal.aborted) {
        status = "stopped";
      } else {
        status = "failed";
        failure = userMessage(error);
        // Not known to have arrived, unless compaction has cleared it in the meantime.
        if (sentHash !== undefined && row.contextHash === sentHash) {
          row.contextHash = previousHash;
          conversation.read = previousRead;
        }
      }
    }
    if (this.lifetime.signal.aborted || this.live.get(row.id) !== conversation) return;

    const { held } = conversation;
    if (!handed) conversation.unsent = true;
    if (!added) this.push(conversation, conversation.transcript.addMessage(prompt));
    this.push(conversation, conversation.transcript.endTurn());
    // Said instead, a message takes the place of the note, unless it was taken back since.
    if (status === "stopped" && (signal.aborted || !conversation.redirected || held === undefined)) note = "Stopped";
    // The held message starts a turn at once, which would clear the error unseen.
    if (status === "failed" && held !== undefined) note = failure;
    if (note) this.push(conversation, conversation.transcript.setNote(`clip-turn-${row.turns}`, note));

    conversation.turn = undefined;
    conversation.progress = undefined;
    conversation.requests = [];
    row.status = status;
    row.error = failure;
    row.turnStartedAt = undefined;
    row.lastActiveAt = Date.now();
    conversation.held = undefined;
    // Straight into the next turn: a moment of "idle" would be taken for the end of the work.
    if (held !== undefined) return this.startTurn(conversation, held);
    this.save(conversation);
    this.release(conversation);
  }

  /** The folder, environment and page context as they are now. */
  private async prepare(
    conversation: Conversation,
    snapshot: SourceSnapshot | undefined,
    signal: AbortSignal,
  ): Promise<{ workspace: Workspace; capture: SourceSnapshot; keepContext: boolean }> {
    const { row } = conversation;
    const { runtime, stateDir, shellEnv } = this.opts;
    const task = this.store.getTask(row.taskId);
    if (!task) throw new Error("The page of this session is no longer known to Clip. Open Clip again on it.");
    const capture = snapshot ?? runtime.snapshotOf(task);
    const keepContext = !(capture.text || capture.selection || capture.structured);
    const workspace = await prepareWorkspace({
      stateDir,
      store: this.store,
      task,
      snapshot: capture,
      shellEnv,
      cwd: row.cwd,
      keepContext,
      signal,
    });
    signal.throwIfAborted();
    if (this.live.get(row.id) !== conversation) throw new Error(REMOVED);
    row.scopedKey = task.scopedKey;
    row.cwd = workspace.cwd;
    row.sources = [...new Set([...row.sources, ...workspace.context.sources])];
    this.store.upsertConversation(row);
    return { workspace, capture, keepContext };
  }

  // ---- Sessions ----

  private async loadHistory(conversation: Conversation): Promise<void> {
    const { row } = conversation;
    const { stateDir } = this.opts;
    const readOnly = async () =>
      folderGone(row) !== undefined || conversation.handingOver || (await isOpenInTerminal(stateDir, row.id));
    if (!(await readOnly())) {
      const { workspace } = await this.prepare(conversation, undefined, this.lifetime.signal);
      // Git can take long, and a terminal may have taken the session meanwhile.
      if (!(await readOnly())) return this.connect(conversation, workspace.cwd, workspace.env, true);
    }
    this.requireLive(conversation);
    // Read and let go: it cannot be continued here, and the terminal may still add to it.
    const env = { CLIP_STATE_DIR: stateDir, CLIP_TASK_ID: row.taskId };
    // Never the folder that is gone, which must not come back unnoticed.
    await this.connect(conversation, folderGone(row) ? stateDir : row.cwd!, env, false);
  }

  /** After a wait: the daemon may be shutting down, or the access to the page removed. */
  private requireLive(conversation: Conversation): void {
    this.lifetime.signal.throwIfAborted();
    if (this.live.get(conversation.row.id) !== conversation) throw new Error(REMOVED);
  }

  /** Start or load the agent's session, unless it is there already. */
  private async connect(
    conversation: Conversation,
    cwd: string,
    env: Record<string, string>,
    keep: boolean,
  ): Promise<void> {
    while (conversation.connecting) await conversation.connecting.done.catch(() => {});
    if (conversation.session) return;
    this.lifetime.signal.throwIfAborted();
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, this.lifetime.signal]);
    const done = this.openSession(conversation, cwd, env, keep, signal).finally(() => {
      conversation.connecting = undefined;
      this.release(conversation);
    });
    conversation.connecting = { done, abort };
    await done;
  }

  private async openSession(
    conversation: Conversation,
    cwd: string,
    env: Record<string, string>,
    keep: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const { row } = conversation;
    await this.closing.get(row.id);
    const agent = loadAcpAgent(this.opts.stateDir, row.agent);
    let session: AcpSession;
    if (row.sessionId === undefined) {
      const options: AcpOpenOptions = {
        agent,
        cwd,
        env,
        signal,
        onEvent: (event) => this.onEvent(conversation, conversation.transcript, event),
      };
      session = await this.opts.acp.start(options);
    } else {
      const history = new Transcript(this.refusalsOf(row.id));
      session = await this.opts.acp.load(row.sessionId, {
        agent,
        cwd,
        env,
        signal,
        onEvent: (event) => this.onEvent(conversation, history, event),
      });
      history.endTurn();
      // Replaced only now, so that a load that fails leaves what is shown.
      conversation.transcript = history;
      conversation.changes = [];
      conversation.unsent = false;
      if (this.live.get(row.id) === conversation) {
        for (const viewer of conversation.viewers) viewer(this.opened(conversation));
      }
    }
    // A terminal may have taken the session while the process was starting.
    const taken =
      keep && hasTerminalRecord(this.opts.stateDir, row.id) && (await isOpenInTerminal(this.opts.stateDir, row.id));
    if (keep && !taken && !conversation.handingOver && !signal.aborted && this.live.get(row.id) === conversation) {
      conversation.session = session;
      // Recorded as soon as it exists, so that no live session is ever unknown.
      row.sessionId = session.id;
      this.store.upsertConversation(row);
    } else {
      await session.close();
    }
  }

  private onEvent(conversation: Conversation, history: Transcript, event: AcpEvent): void {
    const { row } = conversation;
    if (this.lifetime.signal.aborted || this.live.get(row.id) !== conversation) return;
    switch (event.type) {
      case "update": {
        const { update } = event;
        if (event.replay) {
          history.apply(update);
          this.heard(conversation);
          return;
        }
        // Clip has added the prompt itself; what an agent sends this way live are its own notices.
        if (update.sessionUpdate === "user_message_chunk") return;
        if (update.sessionUpdate === "compaction_update" && update.status === "completed") {
          // The page context may be gone from the agent's memory, so the next message has it again.
          row.contextHash = undefined;
          this.store.upsertConversation(row);
        }
        this.push(conversation, conversation.transcript.apply(update));
        this.heard(conversation, update);
        return;
      }
      case "approval": {
        const input = event.toolCall.rawInput as { command?: unknown; code?: unknown; path?: unknown } | undefined;
        // A shell command, or the code of a tool that runs some.
        const command = [input?.command, input?.code].find((value) => typeof value === "string");
        const file = typeof input?.path === "string" ? input.path : undefined;
        conversation.requests.push({
          id: event.requestId,
          kind: "approval",
          title: event.toolCall.title || command || file || "Permission needed",
          command,
          reason: event.reason,
          options: event.options.map((option) => ({ id: option.optionId, name: option.name, kind: option.kind })),
        });
        conversation.transcript.asked(event.requestId, event.toolCall.toolCallId);
        this.heard(conversation);
        this.requestsChanged(conversation);
        return;
      }
      case "refused": {
        const { toolCall, reason } = event;
        this.refusalsOf(row.id).set(toolCall.toolCallId, reason);
        const update = { ...toolCall, sessionUpdate: "tool_call_update" as const };
        this.push(conversation, conversation.transcript.apply(update));
        this.heard(conversation, update);
        return;
      }
      case "question":
        conversation.requests.push({
          id: event.requestId,
          kind: "question",
          message: event.message,
          fields: event.fields,
        });
        this.heard(conversation);
        this.requestsChanged(conversation);
        return;
      case "request_closed":
        conversation.requests = conversation.requests.filter((open) => open.id !== event.requestId);
        // Silence counts from the answer, not from when the question was asked.
        this.heard(conversation);
        this.requestsChanged(conversation);
        return;
      case "model":
        conversation.model = event.name;
        this.publish(conversation);
        return;
      // "exited": the session starts a new process for the next prompt.
    }
  }

  /**
   * The agent said something during a turn: `update` may move the step that is under way. Viewers
   * are told at once of a new step, and otherwise once a second, which is all that shows.
   */
  private heard(conversation: Conversation, update?: SessionUpdate): void {
    const { progress } = conversation;
    if (!progress) return;
    let { step } = progress;
    if (update && STEPS[update.sessionUpdate]) {
      step =
        update.sessionUpdate === "compaction_update" && update.status === "in_progress"
          ? "Compacting context"
          : (conversation.transcript.step ?? "Working");
    }
    const moved = step !== progress.step;
    progress.step = step;
    progress.activeAt = Date.now();
    if (conversation.viewers.size === 0 || (!moved && progress.activeAt - progress.sentAt < 1000)) return;
    progress.sentAt = progress.activeAt;
    const { startedAt, activeAt } = progress;
    for (const viewer of conversation.viewers) {
      viewer({ type: "conversation_progress", conversationId: conversation.row.id, progress: { startedAt, step, activeAt } });
    }
  }

  private requestsChanged(conversation: Conversation): void {
    if (conversation.turn) conversation.row.status = conversation.requests.length > 0 ? "waiting" : "working";
    this.save(conversation);
  }

  private closeSession(conversation: Conversation): void {
    const { session } = conversation;
    if (!session) return;
    conversation.session = undefined;
    const { id } = conversation.row;
    this.closing.set(
      id,
      session.close().finally(() => this.closing.delete(id)),
    );
  }

  // ---- Conversations in memory ----

  private refusalsOf(id: string): Map<string, string> {
    let refused = this.refusals.get(id);
    if (!refused) this.refusals.set(id, (refused = new Map()));
    return refused;
  }

  private add(row: ConversationRow): Conversation {
    // Of a session from before this run of the daemon, only the saved copy is known.
    const task = this.store.getTask(row.taskId);
    const read: PageRead | undefined =
      row.contextHash === undefined
        ? undefined
        : (savedRead(this.opts.stateDir, row.taskId) ??
          (task?.returnUrl
            ? { state: "url-only", url: task.returnUrl, readAt: row.lastActiveAt }
            : { state: "nothing", readAt: row.lastActiveAt }));
    const conversation: Conversation = {
      row,
      transcript: new Transcript(this.refusalsOf(row.id)),
      read,
      requests: [],
      viewers: new Set(),
      opening: new Set(),
      changes: [],
    };
    this.live.set(row.id, conversation);
    this.store.upsertConversation(row);
    return conversation;
  }

  private find(id: string): Conversation {
    const known = this.live.get(id);
    const row = known?.row ?? this.store.getConversation(id) ?? this.adoptEarlier(id);
    if (!row) throw new Error("That session no longer exists.");
    if (this.store.revocations()([row.scopedKey, ...row.sources])) throw new Error(REMOVED);
    return known ?? this.add(row);
  }

  private leave(sink: ClientSink, conversation: Conversation): void {
    const viewed = conversation.viewers.delete(sink);
    if (conversation.opening.delete(sink) || viewed) this.release(conversation);
  }

  /** Nobody is looking at it and nothing is working on it. */
  private idle({ turn, connecting, handingOver, viewers, opening }: Conversation): boolean {
    return !turn && !connecting && !handingOver && viewers.size === 0 && opening.size === 0;
  }

  /** Drop what nobody is looking at and nothing is working on. */
  private release(conversation: Conversation): void {
    const { row } = conversation;
    if (!this.idle(conversation)) return;
    // A message the agent may not have exists only here.
    if (!row.sessionId || conversation.unsent || this.live.get(row.id) !== conversation) return;
    clearTimeout(conversation.flush);
    this.live.delete(row.id);
    this.closeSession(conversation);
  }

  // ---- What clients are sent ----

  private attach(conversation: Conversation, sink: ClientSink): void {
    // Others get what is pending before this one gets a snapshot that already holds it.
    this.flushItems(conversation);
    conversation.viewers.add(sink);
    sink(this.opened(conversation));
  }

  private opened(conversation: Conversation): ServerMessage {
    const items = conversation.transcript.items as ConversationItem[];
    return { type: "conversation_opened", state: this.state(conversation), items };
  }

  private state({ row, model, held, requests, read, progress }: Conversation): ConversationState {
    const { id: conversationId, taskId, title, agent, status, error, cwd } = row;
    const folder = cwd === undefined ? undefined : sessionFolder(this.opts.stateDir, cwd);
    const { runtime } = this.opts;
    const added = [
      // One at a time, oldest first: nothing waits for them, so they must not bury the conversation.
      ...this.openDrafts(taskId)
        .slice(0, 1)
        .map((draft) => draftCard(draft, draft.kind === "git-push" ? this.pushes.get(draft) : undefined)),
      ...runtime
        .proposedDecisions(taskId)
        .map(({ id, text, rationale }): ConversationRequest => ({ id, kind: "decision", text, rationale })),
    ];
    return {
      conversationId,
      taskId,
      title,
      agent,
      model,
      status,
      error,
      held,
      read,
      folder,
      requests: [...requests, ...added],
      progress: progress && { startedAt: progress.startedAt, step: progress.step, activeAt: progress.activeAt },
    };
  }

  private push(conversation: Conversation, changes: ConversationItemChange[]): void {
    if (conversation.viewers.size === 0 || changes.length === 0) return;
    for (const change of changes) {
      const last = conversation.changes.at(-1);
      if (last && "append" in last && "append" in change && last.id === change.id) {
        conversation.changes[conversation.changes.length - 1] = { id: last.id, append: last.append + change.append };
      } else {
        conversation.changes.push(change);
      }
    }
    conversation.flush ??= setTimeout(() => this.flushItems(conversation), FLUSH_MS);
  }

  private flushItems(conversation: Conversation): void {
    clearTimeout(conversation.flush);
    conversation.flush = undefined;
    const { changes } = conversation;
    if (changes.length === 0) return;
    conversation.changes = [];
    for (const viewer of conversation.viewers) {
      viewer({ type: "conversation_items", conversationId: conversation.row.id, changes });
    }
  }

  private save(conversation: Conversation): void {
    if (this.lifetime.signal.aborted || this.live.get(conversation.row.id) !== conversation) return;
    this.store.upsertConversation(conversation.row);
    this.publish(conversation);
  }

  private publish(conversation: Conversation): void {
    // The items first, so that a client never sees a turn end before its last words.
    this.flushItems(conversation);
    const state = this.state(conversation);
    for (const client of this.clients) client({ type: "conversation_state", state });
    this.refreshLists();
  }

  // ---- Lists ----

  private refreshLists(): void {
    if (this.lifetime.signal.aborted || this.lists.size === 0) return;
    this.listTimer ??= setTimeout(() => {
      this.listTimer = undefined;
      for (const [sink, { overview, page }] of this.lists) {
        for (const watch of [overview, page]) {
          if (!watch) continue;
          void this.sendList(sink, watch).catch((error) => sink({ type: "error", message: userMessage(error) }));
        }
      }
    }, FLUSH_MS);
  }

  /** One at a time per client, so that an older list never overtakes a newer one. */
  private sendList(sink: ClientSink, watch: ListWatch): Promise<void> {
    const sent = watch.queue.then(async () => {
      const list = await this.list(watch.taskId);
      const text = JSON.stringify(list);
      const watches = this.lists.get(sink);
      const current = watch.taskId === undefined ? watches?.overview : watches?.page;
      // A newer request for the same list has its own reply.
      if (this.lifetime.signal.aborted || current !== watch || text === watch.sent) return;
      watch.sent = text;
      sink(list);
    });
    watch.queue = sent.catch(() => {});
    return sent;
  }

  private async list(taskId: string | undefined): Promise<ServerMessage> {
    const task = taskId ? this.store.getTask(taskId) : undefined;
    let page: ConversationRow[] = [];
    if (task) {
      const stored = this.store.listConversations(task.scopedKey);
      const earlier = this.store
        .findTasksByScopedKey(task.scopedKey)
        .flatMap((other) => this.earlierRow(other) ?? [])
        .filter((row) => !stored.some((known) => known.id === row.id));
      // Running ones first, then the latest.
      page = [...stored, ...earlier].sort(
        (a, b) => Number(!ACTIVE[a.status]) - Number(!ACTIVE[b.status]) || b.lastActiveAt - a.lastActiveAt,
      );
    }
    const elsewhere = this.store.listActiveConversations().filter((row) => row.scopedKey !== task?.scopedKey);
    if (!taskId) elsewhere.push(...this.store.listLatestConversations(LATEST_LIMIT));
    return {
      type: "conversation_list",
      taskId,
      page: await this.summaries(page),
      elsewhere: await this.summaries(elsewhere),
    };
  }

  private async summaries(rows: ConversationRow[]): Promise<ConversationSummary[]> {
    const taken = await Promise.all(rows.map((row) => isOpenInTerminal(this.opts.stateDir, row.id)));
    // Asked after the wait: access may have been removed during it.
    const revoked = this.store.revocations();
    const summaries: ConversationSummary[] = [];
    for (const [i, row] of rows.entries()) {
      const task = this.store.getTask(row.taskId);
      if (!task || revoked([row.scopedKey, ...row.sources])) continue;
      const { focus } = task;
      summaries.push({
        conversationId: row.id,
        taskId: row.taskId,
        title: row.title,
        status: row.status,
        passage: focus?.id ? (focus.label ?? focus.excerpt?.slice(0, TITLE_CHARS)) : undefined,
        pageLabel: parseArtifact(task.returnUrl).repo ? task.label.replace("#", " #") : task.label,
        lastActiveAt: row.lastActiveAt,
        startedAt: ACTIVE[row.status] ? row.turnStartedAt : undefined,
        turns: row.id === earlierId(row.taskId) ? undefined : row.turns,
        readOnly: taken[i] ? IN_TERMINAL : folderGone(row),
      });
    }
    return summaries;
  }

  // ---- Sessions of the terminal overlay ----

  /** The row a task's overlay session would have, if it has one that may be shown. */
  private earlierRow(task: DurableTask): ConversationRow | undefined {
    const { harnessId, ptySessionKey, harnessCwd, sessionTainted, taskId, scopedKey } = task;
    // Earlier versions also gave a task a session key when access was removed, so the folder
    // tells whether a terminal ever ran.
    if (harnessId !== AGENT || !ptySessionKey || !harnessCwd || sessionTainted) return undefined;
    const sources = this.store.knowledgeOf(task);
    sources.delete(scopedKey);
    return {
      id: earlierId(taskId),
      taskId,
      scopedKey,
      agent: AGENT,
      sessionId: taskIdToUuid(ptySessionKey),
      cwd: harnessCwd,
      title: "Earlier session",
      status: "idle",
      createdAt: task.createdAt,
      lastActiveAt: task.createdAt,
      turns: 0,
      sources: [...sources],
    };
  }

  /** An "Earlier session" gets its row when it is first opened. */
  private adoptEarlier(id: string): ConversationRow | undefined {
    // Every task, however old: a negative limit is none.
    const task = this.store.listTasks(-1).find((candidate) => earlierId(candidate.taskId) === id);
    return task && this.earlierRow(task);
  }
}
