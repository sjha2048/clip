/**
 * What a turn of the agent is doing, and what it came to: the step under way, and the line that
 * sums up the files it changed and the commands it ran. Only what the agent reported is said.
 */
import path from "node:path";
import type { SummaryPart, ToolItem } from "@clip/shared";
import { program } from "./permission.ts";
import { parseShell, type ShellNode } from "./shell.ts";

/** What a tool's own result says about how its command ended. */
export interface CallResult {
  /** omp leaves it out when it is 0. */
  exit?: number;
  timedOut?: boolean;
  /** The command went on in the background. */
  background?: boolean;
}

/** One tool call of a turn, as far as summing it up needs. */
export interface TurnCall {
  tool: ToolItem;
  /** The file it was about. */
  path?: string;
  /** The shell command in its input. */
  command?: string;
  /** It had an input, so a missing `command` means it ran none. */
  hasInput?: boolean;
  result?: CallResult;
  /** It had not ended when the user stopped the turn, or the turn ended. */
  interrupted?: boolean;
  /** The user was asked about it and has not allowed it. */
  unstarted?: boolean;
  refused?: string;
}

type Outcome = "passed" | "failed" | "unfinished" | "running";

const WORDS: Record<Outcome, string> = {
  passed: "passed",
  failed: "failed",
  unfinished: "did not finish",
  running: "went to background",
};
/** What is wrong or open comes first, so that it is never among the commands left out. */
const RANK: Record<Outcome, number> = { failed: 0, unfinished: 1, running: 2, passed: 3 };

/** The step shows beside the elapsed time on one line. */
const STEP_CHARS = 40;
const COMMAND_CHARS = 32;
const SHOWN_COMMANDS = 3;
/** About what the window shows of the summary on its one line. */
const LINE_CHARS = 72;

/** Programs that only look, so that running one is neither a change nor a check. */
const READERS = new Set(
  (
    "basename cat cd clip cmp column command cut date df diff dirname du echo egrep false fd file grep head jq less " +
    "ls nl printf pwd realpath rg sleep sort stat tail test tr tree true type uniq wc which whoami ["
  ).split(" "),
);
const GIT_READERS = new Set(
  "blame cat-file describe diff grep log ls-files ls-remote ls-tree merge-base rev-parse shortlog show status".split(" "),
);
/** These only list when they are given no name. */
const GIT_LISTERS = new Set(["branch", "remote", "tag"]);

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The line of a command that says what it does, without the `cd` in front of it. */
function shortCommand(command: string, max: number): string {
  const lines = command.split("\n").map((line) => line.trim().replace(/^(?:cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*(?:&&|;)\s*)+/, ""));
  return clip(lines.find((line) => line && !/^(?:#|cd\s|set\s)/.test(line)) ?? lines[0]!, max);
}

/** The exit status and the like from a tool's result, in the shape omp reports them. */
export function readResult(rawOutput: unknown): CallResult | undefined {
  const details = (rawOutput as { details?: unknown } | null | undefined)?.details;
  if (typeof details !== "object" || details === null) return undefined;
  const { exitCode, timedOut, async } = details as {
    exitCode?: unknown;
    timedOut?: unknown;
    async?: { state?: unknown };
  };
  return {
    exit: typeof exitCode === "number" ? exitCode : undefined,
    timedOut: timedOut === true,
    background: async?.state === "running",
  };
}

/** The name of the file, without a line selector; an address stays whole. */
function fileName(file: string): string {
  return file.includes("://") ? file : path.basename(file.replace(/(?::(?:\d[\d,+-]*|raw|conflicts))+$/, ""));
}

/** One line for a call that is under way, such as "Reading auth.ts". */
export function stepLabel({ tool, path: file, command }: TurnCall, rawInput: unknown): string {
  const input = (rawInput ?? {}) as { pattern?: unknown; code?: unknown };
  const name = file && fileName(file);
  let step: string | undefined;
  switch (tool.action) {
    case "read":
      step = name && `Reading ${name}`;
      break;
    case "edit":
      step = name && `Editing ${name}`;
      break;
    case "delete":
      step = name && `Deleting ${name}`;
      break;
    case "move":
      step = name && `Moving ${name}`;
      break;
    case "search":
      if (typeof input.pattern === "string" && input.pattern.trim()) step = `Searching for ${input.pattern}`;
      break;
    case "execute":
      if (command) step = `Running ${shortCommand(command, STEP_CHARS)}`;
      else if (typeof input.code === "string") step = "Running code";
      break;
  }
  return clip((step ?? tool.title).replace(/\s+/g, " ").trim(), STEP_CHARS);
}

/** Whether every command of the line only looks, and nothing is written anywhere. */
function looksOnly(nodes: ShellNode[]): boolean {
  return nodes.every((node) => {
    if (Array.isArray(node)) return looksOnly(node);
    if (node.writes.some((target) => !/^(?:\/dev\/null|\d|-)$/.test(target))) return false;
    const { name, args } = program(node.words);
    if (name === "git") {
      let at = 0;
      while (args[at]?.startsWith("-")) at += args[at] === "-C" || args[at] === "-c" ? 2 : 1;
      const sub = args[at] ?? "";
      const rest = args.slice(at + 1);
      if (GIT_LISTERS.has(sub)) return rest.every((arg) => /^-(?:[arv]+|-all|-list|-verbose)$/.test(arg));
      return GIT_READERS.has(sub) && !rest.includes("--check");
    }
    if (name === "gh") {
      const [group, action] = args.filter((arg) => !arg.startsWith("-"));
      if (group === "api") return !args.some((arg) => /^(?:-[XfF]|--(?:method|field|raw-field|input))/.test(arg));
      return group === "search" || /^(?:view|list|diff|status|checks)$/.test(action ?? "");
    }
    if (name === "find") return !args.some((arg) => /^-(?:exec|execdir|ok|okdir|delete)$/.test(arg));
    if (name === "sed") return !args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg));
    return READERS.has(name);
  });
}

/**
 * How a command ended. Failure is said only with an exit status or a time limit behind it: a call
 * that failed without either may never have run, so nothing is said of it.
 */
function outcome({ tool, result, interrupted, unstarted }: TurnCall): Outcome | undefined {
  if (result?.background) return "running";
  if (result?.timedOut || result?.exit) return "failed";
  if (result?.exit === 0 || tool.status === "done") return "passed";
  return interrupted && !unstarted ? "unfinished" : undefined;
}

/**
 * The files the turn changed and the commands it ran, each command with how it last ended. Empty
 * when it did neither.
 */
export function turnSummary(calls: readonly TurnCall[]): SummaryPart[] {
  /** Lines added and removed by file; null when the agent did not say. */
  const files = new Map<string, { added: number; removed: number } | null>();
  const change = (file: string, lines: { added: number; removed: number } | null): void => {
    // Not a file: an agent's scratch space and the like.
    if (file.includes("://")) return;
    // The same file may be named from the root and from the folder.
    const known = [...files.keys()].find(
      (other) => other === file || other.endsWith(`/${file}`) || file.endsWith(`/${other}`),
    );
    if (known === undefined) return void files.set(file, lines && { added: lines.added, removed: lines.removed });
    const before = files.get(known);
    files.set(known, before && lines ? { added: before.added + lines.added, removed: before.removed + lines.removed } : null);
  };
  const commands = new Map<string, Outcome>();

  for (const call of calls) {
    const { tool } = call;
    if (call.refused !== undefined) continue;
    if (tool.status === "done") {
      if (tool.diffs) for (const diff of tool.diffs) change(diff.path, diff);
      else if (call.path && /^(?:edit|delete|move)$/.test(tool.action)) change(call.path, null);
    }
    if (tool.action !== "execute") continue;
    const command = call.command ?? (call.hasInput ? undefined : tool.command);
    if (!command) continue;
    const nodes = parseShell(command);
    if (nodes && looksOnly(nodes)) continue;
    const ended = outcome(call);
    if (!ended) continue;
    commands.delete(command);
    commands.set(command, ended);
  }

  const parts: SummaryPart[] = [];
  if (files.size > 0) {
    let text = `${files.size} ${files.size === 1 ? "file" : "files"} changed`;
    const counts = [...files.values()];
    // A total that leaves a file out would be wrong.
    if (counts.every((count) => count !== null)) {
      const added = counts.reduce((sum, count) => sum + count!.added, 0);
      const removed = counts.reduce((sum, count) => sum + count!.removed, 0);
      text += ` +${added} −${removed}`;
    }
    parts.push({ text });
  }
  const ran = [...commands].sort(([, a], [, b]) => RANK[a] - RANK[b]);
  let length = parts[0]?.text.length ?? 0;
  let shown = 0;
  for (const [command, ended] of ran.slice(0, SHOWN_COMMANDS)) {
    const part: SummaryPart = { text: `${shortCommand(command, COMMAND_CHARS)} ${WORDS[ended]}` };
    length += part.text.length + 3;
    // The first is named however long it is.
    if (shown > 0 && length > LINE_CHARS) break;
    if (ended === "passed" || ended === "failed") part.tone = ended;
    parts.push(part);
    shown++;
  }
  const rest = ran.slice(shown);
  if (rest.length > 0) {
    const failed = rest.filter(([, ended]) => ended === "failed").length;
    parts.push(failed ? { text: `+${rest.length} more, ${failed} failed`, tone: "failed" } : { text: `+${rest.length} more` });
  }
  return parts;
}
