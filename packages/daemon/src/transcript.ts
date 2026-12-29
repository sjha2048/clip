/**
 * Turns the updates of an ACP agent, live or replayed, into the items the conversation window draws
 * (ADR 0005). Items are replaced and never mutated, so a change that was handed out stays as it was.
 */
import type {
  ContentChunk,
  SessionUpdate,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type { ConversationItem, ConversationItemChange, DiffLine, FileDiff, ToolItem } from "@clip/shared";
import { readResult, stepLabel, turnSummary, type TurnCall } from "./turn.ts";

export const CONTEXT_OPEN = "<clip-context>";
export const CONTEXT_CLOSE = "</clip-context>";

/** No tag inside the text, which may come from a page, can start or end a block. */
export function wrapContext(text: string): string {
  return `${CONTEXT_OPEN}\n${text.replace(/<(?=\/?clip-context)/gi, "<\\")}\n${CONTEXT_CLOSE}`;
}

/**
 * The message without the context blocks before and after it. Tags in the middle are the user's own
 * words and stay.
 */
export function stripContext(message: string): string {
  let text = message.trim();
  while (text.startsWith(CONTEXT_OPEN)) {
    const close = text.indexOf(CONTEXT_CLOSE);
    if (close < 0) break;
    text = text.slice(close + CONTEXT_CLOSE.length).trimStart();
  }
  while (text.endsWith(CONTEXT_CLOSE)) {
    const open = text.lastIndexOf(CONTEXT_OPEN);
    if (open < 0) break;
    text = text.slice(0, open).trimEnd();
  }
  // A message without context keeps its own surrounding space.
  return text === message.trim() ? message : text;
}

/** The fields of a tool call that show, as far as the updates so far have said. */
interface Call extends Omit<TurnCall, "tool" | "refused"> {
  kind?: ToolKind;
  status: ToolItem["status"];
  title?: string;
  name?: string;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
  rawInput?: unknown;
  /** Why Clip rejected the call, which then never ran. */
  refused?: string;
}

interface Entry {
  /** Of its item. */
  index: number;
  call: Call;
}

/** The text item that further chunks still belong to. Any item added after it closes it. */
type Open =
  | { kind: "reply"; index: number; messageId?: string | null }
  /** `raw` includes the context; there is no item while nothing else was said. */
  | { kind: "message"; index?: number; raw: string; messageId?: string | null }
  | { kind: "thought" };

const STATUSES: Record<string, ToolItem["status"] | undefined> = {
  pending: "pending",
  in_progress: "running",
  completed: "done",
  failed: "failed",
};

/** Any other kind is "other". */
const ACTIONS: Record<string, ToolItem["action"] | undefined> = {
  read: "read",
  edit: "edit",
  delete: "delete",
  move: "move",
  search: "search",
  execute: "execute",
  think: "think",
  fetch: "fetch",
};

const COMPACTIONS: Record<string, string | undefined> = {
  in_progress: "Compacting context…",
  completed: "Context compacted",
  failed: "Compaction failed",
  cancelled: "Compaction cancelled",
};

const MAX_OUTPUT_LINES = 200;
const MAX_OUTPUT_BYTES = 16 * 1024;
/** More of an output entry than can ever show: earlier text is not looked at. */
const OUTPUT_WINDOW = 2 * MAX_OUTPUT_BYTES;
const MAX_DIFF_LINES = 2_000;
const CONTEXT_LINES = 3;
/** Past this many added and removed lines, the changed region is shown as replaced as a whole. */
const MAX_EDITS = 2_000;

export class Transcript {
  #items: ConversationItem[] = [];
  #nextId = 1;
  #open?: Open;
  /** Index of this turn's plan line. */
  #plan?: number;
  #calls = new Map<string, Entry>();
  /** The calls still pending or running, in the order they began. */
  #running = new Set<Entry>();
  /** The calls of this turn, and where its items begin. */
  #turn: Entry[] = [];
  #turnStart = 0;
  /** The calls the user was asked about, by the request's ID. */
  #asked = new Map<string, Entry>();
  #notes = new Map<string, number>();
  /** Why calls were rejected, by their ID. The agent's history does not say, so it is kept outside. */
  readonly #refusals?: ReadonlyMap<string, string>;

  constructor(refusals?: ReadonlyMap<string, string>) {
    this.#refusals = refusals;
  }

  get items(): readonly ConversationItem[] {
    return this.#items;
  }

  /** What is under way: the latest open call, else what the agent is writing. */
  get step(): string | undefined {
    let entry: Entry | undefined;
    for (const running of this.#running) entry = running;
    if (entry) {
      const { tool } = this.#items[entry.index] as Extract<ConversationItem, { kind: "tool" }>;
      return stepLabel({ ...entry.call, tool }, entry.call.rawInput);
    }
    if (this.#open?.kind === "reply") return "Replying";
    return this.#open?.kind === "thought" ? "Thinking" : undefined;
  }

  /** The user stopped the turn: how the open calls end from here says nothing about them. */
  interrupt(): void {
    for (const { call } of this.#running) call.interrupted = true;
  }

  /** The call waits for the user: until allowed, it has not started. */
  asked(requestId: string, toolCallId: string): void {
    const entry = this.#calls.get(toolCallId);
    if (!entry) return;
    entry.call.unstarted = true;
    this.#asked.set(requestId, entry);
  }

  allowed(requestId: string): void {
    const entry = this.#asked.get(requestId);
    if (entry) entry.call.unstarted = false;
  }

  /** The user's own message. */
  addMessage(text: string): ConversationItemChange[] {
    this.#plan = undefined;
    return this.#add({ id: this.#id(), kind: "message", text });
  }

  /** Adds a line from Clip, or replaces it in place. */
  setNote(id: string, text: string): ConversationItemChange[] {
    const item: ConversationItem = { id, kind: "note", text };
    const index = this.#notes.get(id);
    if (index === undefined) {
      this.#notes.set(id, this.#items.length);
      return this.#add(item);
    }
    const before = this.#items[index] as Extract<ConversationItem, { kind: "note" }>;
    if (before.text === text) return [];
    this.#items[index] = item;
    return [item];
  }

  apply(update: SessionUpdate): ConversationItemChange[] {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return this.#reply(update);
      case "user_message_chunk":
        return this.#message(update);
      case "agent_thought_chunk": {
        if (this.#open?.kind === "thought") return [];
        const changes = this.#add({
          id: this.#id(),
          kind: "tool",
          tool: { title: "Thinking", action: "think", status: "done" },
        });
        this.#open = { kind: "thought" };
        return changes;
      }
      case "tool_call":
      case "tool_call_update":
        return this.#tool(update);
      case "plan": {
        const steps = update.entries.length;
        if (steps === 0) return [];
        const done = update.entries.filter((entry) => entry.status === "completed").length;
        const title = `Plan: ${steps} ${steps === 1 ? "step" : "steps"}, ${done} done`;
        const tool: ToolItem = { title, action: "think", status: "done" };
        if (this.#plan === undefined) {
          this.#plan = this.#items.length;
          return this.#add({ id: this.#id(), kind: "tool", tool });
        }
        const before = this.#items[this.#plan] as Extract<ConversationItem, { kind: "tool" }>;
        if (before.tool.title === title) return [];
        const item: ConversationItem = { ...before, tool };
        this.#items[this.#plan] = item;
        return [item];
      }
      case "compaction_update": {
        const text = COMPACTIONS[update.status];
        return text ? this.setNote(`compaction-${update.compactionId}`, text) : [];
      }
      default:
        return [];
    }
  }

  /**
   * Tools still pending or running become failed, the reply is complete, the turn's finished lines
   * fold into one, and what it changed and ran is summed up.
   */
  endTurn(): ConversationItemChange[] {
    this.#open = undefined;
    this.#plan = undefined;
    const changes: ConversationItemChange[] = [];
    for (const { index, call } of this.#running) {
      call.status = "failed";
      call.interrupted = true;
      const before = this.#items[index] as Extract<ConversationItem, { kind: "tool" }>;
      const item: ConversationItem = { ...before, tool: toolItem(call, before.tool, true) };
      forget(call);
      this.#items[index] = item;
      changes.push(item);
    }
    this.#running.clear();
    this.#fold(changes);
    const parts = turnSummary(
      this.#turn.map(({ index, call }) => ({
        ...call,
        tool: (this.#items[index] as Extract<ConversationItem, { kind: "tool" }>).tool,
      })),
    );
    if (parts.length > 0) changes.push(...this.#add({ id: this.#id(), kind: "summary", parts }));
    this.#turn = [];
    this.#turnStart = this.#items.length;
    this.#asked.clear();
    return changes;
  }

  /**
   * Marks the lines of the turn that went well and changed no file to show as one. A single line
   * stays as it is.
   */
  #fold(changes: ConversationItemChange[]): void {
    const finished: number[] = [];
    for (let index = this.#turnStart; index < this.#items.length; index++) {
      const item = this.#items[index]!;
      if (item.kind !== "tool") continue;
      const { status, action, diffs } = item.tool;
      if (status === "done" && !diffs && action !== "edit" && action !== "delete" && action !== "move") {
        finished.push(index);
      }
    }
    if (finished.length < 2) return;
    const fold = this.#items[finished[0]!]!.id;
    for (const index of finished) {
      const item = { ...(this.#items[index] as Extract<ConversationItem, { kind: "tool" }>), fold };
      this.#items[index] = item;
      changes.push(item);
    }
  }

  #id(): string {
    return `item-${this.#nextId++}`;
  }

  #add(item: ConversationItem): ConversationItemChange[] {
    this.#open = undefined;
    this.#items.push(item);
    return [item];
  }

  #reply({ content, messageId }: ContentChunk): ConversationItemChange[] {
    if (content.type !== "text" || !content.text) return [];
    const open = this.#open;
    // Only two IDs that differ tell messages apart.
    if (open?.kind === "reply" && (!open.messageId || !messageId || open.messageId === messageId)) {
      open.messageId ??= messageId;
      const before = this.#items[open.index] as Extract<ConversationItem, { kind: "reply" }>;
      this.#items[open.index] = { ...before, text: before.text + content.text };
      return [{ id: before.id, append: content.text }];
    }
    const index = this.#items.length;
    const changes = this.#add({ id: this.#id(), kind: "reply", text: content.text });
    this.#open = { kind: "reply", index, messageId };
    return changes;
  }

  #message({ content, messageId }: ContentChunk): ConversationItemChange[] {
    this.#plan = undefined;
    let open = this.#open;
    if (open?.kind !== "message" || (open.messageId && messageId && open.messageId !== messageId)) {
      open = { kind: "message", raw: "", messageId };
      this.#open = open;
    }
    if (content.type !== "text") return [];
    open.raw += content.text;
    let text = stripContext(open.raw);
    // A block still arriving, its opening tag included, is not something the user said.
    if (CONTEXT_OPEN.startsWith(text) || (text.startsWith(CONTEXT_OPEN) && !text.includes(CONTEXT_CLOSE))) text = "";
    if (open.index === undefined) {
      if (!text) return [];
      // A replayed history says a turn is over only by the message that starts the next one.
      const changes = this.endTurn();
      open.index = this.#items.length;
      changes.push(...this.#add({ id: this.#id(), kind: "message", text }));
      this.#open = open;
      return changes;
    }
    const before = this.#items[open.index] as Extract<ConversationItem, { kind: "message" }>;
    if (before.text === text) return [];
    const item: ConversationItem = { ...before, text };
    this.#items[open.index] = item;
    return [item];
  }

  #tool(update: ToolCall | ToolCallUpdate): ConversationItemChange[] {
    const known = this.#calls.get(update.toolCallId);
    const last = known?.call;
    // An absent field keeps its value; content and locations are replaced as a whole.
    const call: Call = {
      kind: update.kind ?? last?.kind,
      status: STATUSES[update.status ?? ""] ?? last?.status ?? "pending",
      title: update.title ?? last?.title,
      name: update.name ?? last?.name,
      content: update.content ?? last?.content,
      locations: update.locations ?? last?.locations,
      rawInput: update.rawInput ?? last?.rawInput,
      refused: this.#refusals?.get(update.toolCallId),
      path: last?.path,
      command: last?.command,
      hasInput: last?.hasInput,
      result: readResult(update.rawOutput) ?? last?.result,
      interrupted: last?.interrupted,
      unstarted: last?.unstarted,
    };
    const input = update.rawInput as { command?: unknown; path?: unknown } | null | undefined;
    if (input !== undefined) call.hasInput = true;
    if (typeof input?.command === "string") call.command = input.command;
    const file = update.locations?.[0]?.path ?? input?.path;
    if (typeof file === "string") call.path = file;
    const entry = known ?? { index: this.#items.length, call };
    // The agent may never say that a refused call has ended.
    const running = call.refused === undefined && (call.status === "pending" || call.status === "running");
    if (running) this.#running.add(entry);
    else this.#running.delete(entry);
    if (!known) {
      this.#calls.set(update.toolCallId, entry);
      this.#turn.push(entry);
      const changes = this.#add({ id: this.#id(), kind: "tool", tool: toolItem(call) });
      forget(call);
      return changes;
    }
    const before = this.#items[known.index] as Extract<ConversationItem, { kind: "tool" }>;
    // Output can grow with every update while a large diff stays, so the diff is compared alone.
    const tool = toolItem(call, before.tool, sameDiffs(last!, call));
    known.call = call;
    forget(call);
    if (Bun.deepEquals(before.tool, tool)) return [];
    const item: ConversationItem = { ...before, tool };
    // A failure shows on its own.
    if (tool.status === "failed") delete item.fold;
    this.#items[known.index] = item;
    return [item];
  }
}

/** Once a call has ended, what its updates carried is dropped; its item keeps what shows. */
function forget(call: Call): void {
  if (call.status === "pending" || call.status === "running") return;
  call.content = undefined;
  call.locations = undefined;
  call.rawInput = undefined;
}

function sameDiffs(a: Call, b: Call): boolean {
  if (!Bun.deepEquals(a.locations, b.locations)) return false;
  const before = a.content?.filter((entry) => entry.type === "diff") ?? [];
  const after = b.content?.filter((entry) => entry.type === "diff") ?? [];
  return (
    before.length === after.length &&
    before.every((diff, i) => {
      const next = after[i]!;
      return diff.path === next.path && diff.oldText === next.oldText && diff.newText === next.newText;
    })
  );
}

/**
 * `before` is the item so far. What the call no longer has is kept from it, as are the diffs when
 * `keepDiffs` says they are unchanged, to not compute them again.
 */
function toolItem(call: Call, before?: ToolItem, keepDiffs = false): ToolItem {
  const action = ACTIONS[call.kind ?? ""] ?? "other";
  if (call.refused !== undefined) {
    // No `command`, which the window would say it ran.
    const command = (call.rawInput as { command?: unknown } | null | undefined)?.command;
    const title = typeof command === "string" ? command.split("\n", 1)[0]! : (before?.title ?? call.title ?? "Tool");
    return { title, action, status: "failed", output: call.refused };
  }
  const tool: ToolItem = {
    title: call.title?.split("\n", 1)[0]!.trim() || call.name || "Tool",
    action,
    status: call.status,
  };
  let command: string | undefined;
  if (action === "execute") {
    const input = (call.rawInput as { command?: unknown } | null | undefined)?.command;
    command = typeof input === "string" ? input : (before?.command ?? call.title?.replace(/^\$ /, ""));
    if (command) tool.command = command;
  }
  // Other tools show their text only to say why they failed.
  if (action === "execute" || call.status === "failed") {
    if (!call.content) {
      if (before?.output) tool.output = before.output;
      if (before?.outputCut) tool.outputCut = true;
    } else {
      let output = "";
      let cut = false;
      let first = true;
      for (const entry of call.content) {
        if (entry.type !== "content" || entry.content.type !== "text") continue;
        const { text } = entry.content;
        // omp starts a command's content with the command itself, the same text as the title.
        const echo = first && action === "execute" && (text === call.title || text === `$ ${command}`);
        first = false;
        const part = text.length > OUTPUT_WINDOW ? text.slice(-OUTPUT_WINDOW) : text;
        // It may also end with a trimmed copy of the whole output.
        if (echo || !text || (output && sameEnd(part, output))) continue;
        output += output && !output.endsWith("\n") ? `\n${part}` : part;
        cut ||= part !== text;
        if (output.length > OUTPUT_WINDOW) {
          output = output.slice(-OUTPUT_WINDOW);
          cut = true;
        }
      }
      const shown = tail(output);
      if (shown.output) tool.output = shown.output;
      if (cut || shown.cut) tool.outputCut = true;
    }
  }
  const diffs = keepDiffs || !call.content ? before?.diffs : fileDiffs(call);
  if (diffs) tool.diffs = diffs;
  return tool;
}

/** Whether two outputs are the same apart from the space around them, as far as they can show. */
function sameEnd(a: string, b: string): boolean {
  const x = a.trim();
  const y = b.trim();
  return x.length > MAX_OUTPUT_BYTES || y.length > MAX_OUTPUT_BYTES
    ? x.slice(-MAX_OUTPUT_BYTES) === y.slice(-MAX_OUTPUT_BYTES)
    : x === y;
}

/** The last lines of a command's output, within both limits. */
function tail(text: string): { output: string; cut: boolean } {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end--;
  // A UTF-16 unit is at least one byte, so no more than this many can fit.
  const from = Math.max(0, end - MAX_OUTPUT_BYTES);
  let output = text.slice(from, end);
  let cut = from > 0;
  let start = output.length;
  for (let lines = 0; lines < MAX_OUTPUT_LINES && start >= 0; lines++) {
    start = start === 0 ? -1 : output.lastIndexOf("\n", start - 1);
  }
  if (start >= 0) {
    output = output.slice(start + 1);
    cut = true;
  }
  if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) {
    const bytes = Buffer.from(output);
    let at = bytes.length - MAX_OUTPUT_BYTES;
    while ((bytes[at]! & 0xc0) === 0x80) at++;
    output = bytes.toString("utf8", at);
    cut = true;
  }
  // Do not start with half a character.
  const head = output.charCodeAt(0);
  if (head >= 0xdc00 && head <= 0xdfff) output = output.slice(1);
  return { output, cut };
}

function fileDiffs({ content, locations }: Call): FileDiff[] | undefined {
  const diffs = content?.filter((entry) => entry.type === "diff");
  if (!diffs?.length) return undefined;
  return diffs.map((diff) => {
    const location =
      locations?.find(({ path }) => path === diff.path || path.endsWith(`/${diff.path}`)) ??
      (diffs.length === 1 ? locations?.[0] : undefined);
    // A new file is its own whole text.
    return fileDiff(diff.path, diff.oldText ?? "", diff.newText, diff.oldText == null ? undefined : location?.line);
  });
}

/** A run of removed old lines `[a, aEnd)` replaced by the new lines `[b, bEnd)`. */
interface Change {
  a: number;
  aEnd: number;
  b: number;
  bEnd: number;
}

function fileDiff(path: string, oldText: string, newText: string, hint: number | null | undefined): FileDiff {
  const before = splitLines(oldText);
  const after = splitLines(newText);
  const changes = lineChanges(before, after);
  const diff: FileDiff = { path, added: 0, removed: 0, lines: [] };
  if (changes.length === 0) return diff;
  const offset = lineOffset(changes[0]!.b + 1, hint);
  const push = (kind: DiffLine["kind"], index: number, text: string): void => {
    if (diff.lines.length === MAX_DIFF_LINES) diff.cut = true;
    else if (offset === undefined || kind === "gap") diff.lines.push({ kind, text });
    else diff.lines.push({ kind, line: index + 1 + offset, text });
  };
  /** Unchanged lines, numbered as in the new text. */
  const context = (from: number, to: number, shift: number): void => {
    for (let i = from; i < to; i++) push("context", i + shift, before[i]!);
  };
  /** The old line after the last one shown. */
  let shown = 0;
  for (const [n, change] of changes.entries()) {
    diff.removed += change.aEnd - change.a;
    diff.added += change.bEnd - change.b;
    if (diff.cut) continue;
    const previous = changes[n - 1];
    // Changes whose context would touch share a hunk.
    if (previous && change.a - previous.aEnd <= 2 * CONTEXT_LINES) {
      context(shown, change.a, change.b - change.a);
    } else {
      if (previous) {
        context(shown, shown + CONTEXT_LINES, previous.bEnd - previous.aEnd);
        const unchanged = change.a - previous.aEnd - 2 * CONTEXT_LINES;
        push("gap", 0, `${unchanged} unchanged ${unchanged === 1 ? "line" : "lines"}`);
      }
      context(Math.max(0, change.a - CONTEXT_LINES), change.a, change.b - change.a);
    }
    for (let i = change.a; i < change.aEnd; i++) push("remove", i, before[i]!);
    for (let i = change.b; i < change.bEnd; i++) push("add", i, after[i]!);
    shown = change.aEnd;
  }
  const end = changes.at(-1)!;
  context(shown, Math.min(before.length, shown + CONTEXT_LINES), end.bEnd - end.aEnd);
  return diff;
}

/**
 * What to add to a position in the diffed text to get the line in the file, or undefined when that
 * cannot be told. The text may be the whole file or a snippet of it, and `hint` (the tool call's
 * location) may be the first changed line, as in omp, or the line where the snippet starts.
 */
function lineOffset(first: number, hint: number | null | undefined): number | undefined {
  if (!hint || hint === first || hint === 1) return 0;
  // With the change on its first line, both readings of the hint agree.
  return first === 1 ? hint - 1 : undefined;
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Myers' shortest edit script between the common start and end, with a bound on its length. */
function lineChanges(before: string[], after: string[]): Change[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let aEnd = before.length;
  let bEnd = after.length;
  while (aEnd > start && bEnd > start && before[aEnd - 1] === after[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const n = aEnd - start;
  const m = bEnd - start;
  if (n === 0 && m === 0) return [];
  const whole = [{ a: start, aEnd, b: start, bEnd }];
  if (n === 0 || m === 0 || Math.abs(n - m) > MAX_EDITS) return whole;

  const max = Math.min(n + m, MAX_EDITS);
  /** The furthest old line reached on each diagonal `k = x - y`, at `k + max + 1`. */
  const furthest = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      const at = k + max + 1;
      let x = k === -d || (k !== d && furthest[at - 1]! < furthest[at + 1]!) ? furthest[at + 1]! : furthest[at - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && before[start + x] === after[start + y]) {
        x++;
        y++;
      }
      furthest[at] = x;
      if (x >= n && y >= m) return backtrack(trace, start, n, m);
    }
    trace.push(furthest.slice(max + 1 - d, max + 2 + d));
  }
  return whole;
}

/** Walks the search back from the end; `trace[d]` holds the diagonals `-d…d` after `d` edits. */
function backtrack(trace: Int32Array[], start: number, x: number, y: number): Change[] {
  const changes: Change[] = [];
  for (let d = trace.length; d > 0; d--) {
    const last = trace[d - 1]!;
    const k = x - y;
    // Diagonal k sits at index k + d - 1 of `last`.
    const inserted = k === -d || (k !== d && last[k + d - 2]! < last[k + d]!);
    const lastK = inserted ? k + 1 : k - 1;
    x = last[lastK + d - 1]!;
    y = x - lastK;
    const a = start + x;
    const b = start + y;
    const aEnd = inserted ? a : a + 1;
    const bEnd = inserted ? b + 1 : b;
    const next = changes.at(-1);
    if (next && next.a === aEnd && next.b === bEnd) {
      next.a = a;
      next.b = b;
    } else {
      changes.push({ a, aEnd, b, bEnd });
    }
  }
  return changes.reverse();
}
