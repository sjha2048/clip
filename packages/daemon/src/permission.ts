/**
 * How Clip answers an agent that asks before a tool call (ADR 0005). Ordinary commands run; a push
 * or pull request comment that `clip draft` can send is refused, so that it is drafted; risky ones
 * are the user's to allow. The command is read as text, so this is a guard against accidents, not a
 * sandbox: a script, or a tool the agent does not ask about, can do the same things unseen.
 */
import path from "node:path";
import type { PermissionOption, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { parseShell, type ShellCommand, type ShellNode } from "./shell.ts";

export type Verdict = { action: "allow" } | { action: "ask" | "refuse"; reason: string };

export interface PermissionSession {
  /** The session's folder. */
  cwd: string;
  home?: string;
  /** What `clip` reads from the session's environment: whether, and where, it can draft. */
  env: Record<string, string>;
}

const ask = (reason: string): Verdict => ({ action: "ask", reason });
const ALLOW: Verdict = { action: "allow" };
const PUSH = ask("Pushes to a remote");
const POST = ask("Posts to GitHub");
const CHANGE = ask("Changes something on GitHub");
const PUBLISH = ask("Publishes a package");
const ADMIN = ask("Runs as administrator");
const DISCARD = ask("Discards uncommitted changes");
const DELETE = ask("Deletes files outside this project");
const DANGEROUS = ask("omp marks this command as dangerous");
const UNREAD = ask("Clip cannot tell what this command does");
const SETTINGS = ask("Your omp settings ask about this");
const DRAFT_PUSH: Verdict = { action: "refuse", reason: "Not run: pushes need your approval as a draft" };
const DRAFT_COMMENT: Verdict = { action: "refuse", reason: "Not run: comments need your approval as a draft" };

/** `/`, a system or home folder, or all that is in one: critical for omp to remove. */
const SYSTEM_FOLDER =
  /^(?:\/+(?:\.\/+)*(?:(?:Applications|bin|boot|dev|etc|lib(?:32|64|x32)?|opt|proc|root|sbin|sys|usr|var|Library|System|(?:home|Users)(?:\/+[^/]+)?|private(?:\/+(?:etc|var))?)(?:\/+\.)*(?:\/+\*?)?|[.*])?|(?:~|\$HOME|\$\{HOME\})(?:\/+\.)*(?:\/+\*?)?)$/i;
const SYSTEM_FILE = /^\/(?:etc\/(?:passwd|shadow|sudoers)|dev\/(?:sd[a-z]|r?disk\d))/;
const FORK_BOMB = /:\(\)\s*\{\s*:\s*\|\s*:/;
/** What a line that cannot be read must not mention to run unasked. */
const RISKY =
  /\b(?:push|publish|sudo|shutdown|reboot|mkfs)\b|\breset\b.*--hard|\bclean\b.*\s-\w*f|\brm\s+(?:-\S+\s+)*-\w*[rR]|\bgh\s+(?:pr|issue|release|repo|api)\b/;
const EXPANDED = /[$`]/;
const FETCHED = /(?:\$\(|<\(|`)\s*(?:curl|wget|fetch)\b/;
const DOWNLOADERS = new Set(["curl", "wget", "fetch"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "}", "time", "coproc"]);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
/** Commands that run the one after them, each with its one-letter flags that take a value. */
const WRAPPERS = new Map([
  ["builtin", ""],
  ["command", ""],
  ["exec", "a"],
  ["nohup", ""],
  ["setsid", ""],
  ["caffeinate", "tw"],
  ["env", "uCS"],
  ["nice", "n"],
  ["stdbuf", "ioe"],
  ["timeout", "ks"],
  ["gtimeout", "ks"],
  ["xargs", "adEILnPs"],
  ["sudo", "CDghpRrTtUu"],
  ["doas", "aCu"],
]);
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"]);
/** Flags of a push that `clip draft push` loses nothing by leaving out. */
const PLAIN_PUSH = /^(?:-[uqv]+|--(?:set-upstream|quiet|verbose|verify|no-verify|porcelain|progress|no-progress))$/;
const GH_VALUED = new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "-t", "--title", "--hostname"]);
const GH_API_VALUED = new Set(
  "-X --method -f --raw-field -F --field -H --header -q --jq -t --template -p --preview --input --hostname --cache".split(" "),
);
const COMMENT_ENDPOINT = /^\/?repos\/([^/]+\/[^/]+)\/(?:pulls|issues)\/(\d+)\/comments(?:\/\d+\/replies)?\/?$/;
const THREAD_MUTATION = /\b(?:addPullRequestReviewThreadReply|resolveReviewThread)\b/;

interface PullRequest {
  /** `owner/repo`, lower case. */
  slug: string;
  number: string;
  branch?: string;
}

/** The arguments that are neither flags nor the values of the flags in `valued`. */
function operands(args: string[], valued: Set<string>): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!args[i]!.startsWith("-")) found.push(args[i]!);
    else if (valued.has(args[i]!)) i++;
  }
  return found;
}

/** Each value given to a flag, however it is written. */
function flagValues(args: string[], short: string, long: string): string[] {
  return args.flatMap((arg, i) => {
    if (arg === `--${long}` || (short && arg === `-${short}`)) return args[i + 1] ?? [];
    if (arg.startsWith(`--${long}=`)) return arg.slice(long.length + 3);
    return short && arg.startsWith(`-${short}`) ? arg.slice(2).replace(/^=/, "") : [];
  });
}

/** The program a command runs, behind the words that only say how. */
function program(words: string[]): { name: string; args: string[]; admin: boolean; open: boolean } {
  let at = 0;
  let admin = false;
  /** More arguments arrive at run time. */
  let open = false;
  for (;;) {
    while (KEYWORDS.has(words[at]!) || ASSIGNMENT.test(words[at] ?? "")) at++;
    const word = words[at] ?? "";
    const name = word.slice(word.lastIndexOf("/") + 1);
    const valued = WRAPPERS.get(name);
    // `command -v git` only looks it up.
    if (valued === undefined || (name === "command" && /^-[vV]/.test(words[at + 1] ?? ""))) {
      return { name, args: words.slice(at + 1), admin, open };
    }
    for (at++; words[at]?.startsWith("-"); at++) {
      const flag = words[at]!;
      if (flag.length === 2 && valued.includes(flag[1]!)) at++;
    }
    // The duration.
    if (name.endsWith("timeout")) at++;
    admin ||= name === "sudo" || name === "doas";
    open ||= name === "xargs";
  }
}

class Line {
  constructor(
    private readonly text: string,
    private readonly session: PermissionSession,
  ) {}

  /** What in `source`, run from `dir`, is not ordinary. */
  *script(source: string, dir: string | undefined): Generator<Verdict> {
    if (FORK_BOMB.test(source)) yield DANGEROUS;
    const nodes = parseShell(source);
    if (nodes) yield* this.commands(nodes, dir);
    else if (RISKY.test(source)) yield UNREAD;
  }

  private *commands(nodes: ShellNode[], dir: string | undefined): Generator<Verdict> {
    for (const node of nodes) {
      if (Array.isArray(node)) {
        yield* this.commands(node, dir);
        continue;
      }
      const { name, args, admin, open } = program(node.words);
      if (admin) yield ADMIN;
      if (node.writes.some((target) => SYSTEM_FILE.test(target))) yield DANGEROUS;
      if (name === "cd" || name === "pushd") {
        const to = args.find((arg) => !arg.startsWith("-"));
        if (args.includes("-")) dir = undefined;
        else dir = to === undefined ? this.session.home : this.locate(to, dir);
      } else {
        yield* this.command(name, args, node, open, dir);
      }
    }
  }

  private *command(
    name: string,
    args: string[],
    command: ShellCommand,
    open: boolean,
    dir: string | undefined,
  ): Generator<Verdict> {
    const shell = SHELLS.has(name);
    if (EXPANDED.test(name)) {
      if (RISKY.test(this.text)) yield UNREAD;
    } else if (shell || name === "eval" || name === "source" || name === ".") {
      const piped = shell && command.piped.some((before) => DOWNLOADERS.has(program(before.words).name));
      if (piped || command.words.some((word) => FETCHED.test(word))) yield DANGEROUS;
      const flag = shell ? args.findIndex((arg) => /^-[a-z]*c$/.test(arg)) : -1;
      if (name === "eval") yield* this.script(args.join(" "), dir);
      else if (shell) yield* this.script(flag === -1 ? command.input.join("\n") : (args[flag + 1] ?? ""), dir);
    } else if (name === "git") yield* this.git(args);
    else if (name === "gh") yield* this.gh(args);
    else if (name === "rm") yield* this.remove(args, open, dir);
    else if (name === "find") yield* this.find(args, dir);
    else if (/^(?:npm|pnpm|yarn|bun|cargo)$/.test(name)) {
      const valued = ["--filter", "--registry", "--prefix", "--dir", "--cwd", "--workspace", "-C"];
      // `-w` names a workspace for npm; for pnpm it is a switch.
      const words = operands(args, new Set(name === "npm" ? [...valued, "-w"] : valued)).filter((w) => !w.startsWith("+"));
      let at = words[0] === "workspace" && name === "yarn" ? 2 : 0;
      if (words[at] === "npm" && name === "yarn") at++;
      if (words[at] === "publish" && !args.includes("--dry-run")) yield PUBLISH;
    } else if (
      /^(?:shutdown|reboot|halt|poweroff|cryptsetup)$|^mkfs(?:\.|$)/.test(name) ||
      (name === "init" && args[0] === "0") ||
      (name === "kill" && args.includes("-9") && args.includes("1")) ||
      (name === "dd" && args.some((arg) => /^of=\/dev\/(?!(?:null|zero|stdout|stderr|tty|fd\/\d+)$)/.test(arg))) ||
      (name === "shred" && args.some((arg) => arg.startsWith("/dev/"))) ||
      (name === "tee" && args.some((arg) => SYSTEM_FILE.test(arg))) ||
      (name === "nc" && args.some((arg) => /^-[a-zA-Z]*[ec]/.test(arg))) ||
      ((name === "chmod" || name === "chown") &&
        args.some((arg) => arg === "--recursive" || /^-[^-]*R/.test(arg)) &&
        args.some((arg) => SYSTEM_FOLDER.test(arg)))
    ) {
      yield DANGEROUS;
    }
  }

  private *git(args: string[]): Generator<Verdict> {
    let at = 0;
    while (args[at]?.startsWith("-")) at += GIT_VALUED.has(args[at]!) ? 2 : 1;
    const sub = args[at];
    const rest = args.slice(at + 1);
    const dry = rest.some((arg) => arg === "--dry-run" || /^-[a-zA-Z]*n/.test(arg));
    if (sub === "push" && !dry) {
      // `clip draft push` sends one branch to the session's remote, never by force.
      const [remote = "origin", ref = "", ...more] = rest.filter((arg) => !arg.startsWith("-"));
      const draftable =
        this.session.env.CLIP_TASK_ID !== undefined &&
        rest.every((arg) => !arg.startsWith("-") || PLAIN_PUSH.test(arg)) &&
        remote === "origin" &&
        more.length === 0 &&
        !/^[+:]|^tag$|refs\/tags\//.test(ref);
      yield draftable ? DRAFT_PUSH : PUSH;
    } else if ((sub === "subtree" || sub === "lfs") && rest.includes("push")) yield PUSH;
    else if (sub === "reset" && rest.includes("--hard")) yield DISCARD;
    else if (sub === "clean" && !dry && rest.some((arg) => arg === "--force" || /^-[a-zA-Z]*f/.test(arg))) yield DISCARD;
  }

  /** The pull request that `clip draft reply` and `clip draft comment` post to, if any. */
  private pullRequest(): PullRequest | undefined {
    const { CLIP_TASK_ID, CLIP_PR_OWNER, CLIP_PR_REPO, CLIP_PR_NUMBER, CLIP_PR_BRANCH } = this.session.env;
    if (!CLIP_TASK_ID || !CLIP_PR_OWNER || !CLIP_PR_REPO || !CLIP_PR_NUMBER) return undefined;
    return { slug: `${CLIP_PR_OWNER}/${CLIP_PR_REPO}`.toLowerCase(), number: CLIP_PR_NUMBER, branch: CLIP_PR_BRANCH };
  }

  private *gh(args: string[]): Generator<Verdict> {
    const [group, action = "", target] = operands(args, GH_VALUED);
    const pr = this.pullRequest();
    /** Whether a `-R` value or an address names the session's repository. */
    const here = (repo: string) => repo.toLowerCase().replace(/\.git$|\/+$/, "").split("/").slice(-2).join("/") === pr!.slug;
    if ((group === "pr" || group === "issue") && action === "comment") {
      const [, repo, number] = /\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(target ?? "") ?? [];
      const draftable =
        pr !== undefined &&
        !args.includes("--edit-last") &&
        !args.includes("--delete-last") &&
        flagValues(args, "R", "repo").every(here) &&
        (target === undefined
          ? group === "pr"
          : target === pr.number || (repo !== undefined && here(repo) && number === pr.number) || target === pr.branch);
      yield draftable ? DRAFT_COMMENT : POST;
    } else if (group === "pr" && action === "review") yield POST;
    else if (
      (group === "pr" && /^(?:create|merge|close)$/.test(action)) ||
      (group === "release" && action !== "" && !/^(?:list|view|download)$/.test(action)) ||
      (group === "repo" && action === "delete")
    ) {
      yield CHANGE;
    } else if (group === "api") {
      const endpoint = (operands(args, GH_API_VALUED)[1] ?? "").replace(/^https?:\/\/[^/]+\//, "");
      const fields = [...flagValues(args, "f", "raw-field"), ...flagValues(args, "F", "field")];
      const input = flagValues(args, "", "input").length > 0;
      if (endpoint === "graphql") {
        const query = fields.find((field) => field.startsWith("query="))?.slice("query=".length) ?? "";
        // One from a file or a variable cannot be read.
        if (!input && !/^[@$`]/.test(query) && !/\bmutation\b/.test(query)) return;
        yield pr && THREAD_MUTATION.test(query) ? DRAFT_COMMENT : CHANGE;
        return;
      }
      const method = (flagValues(args, "X", "method")[0] ?? (fields.length || input ? "POST" : "GET")).toUpperCase();
      if (method === "GET" || method === "HEAD") return;
      const [, repo, number] = COMMENT_ENDPOINT.exec(endpoint) ?? [];
      if (repo === undefined) yield CHANGE;
      else if (pr && method === "POST" && number === pr.number && (repo === "{owner}/{repo}" || here(repo))) {
        yield DRAFT_COMMENT;
      } else yield POST;
    }
  }

  private *remove(args: string[], open: boolean, dir: string | undefined): Generator<Verdict> {
    const end = args.indexOf("--");
    const flags = args.slice(0, end === -1 ? args.length : end).filter((arg) => arg.startsWith("-"));
    const targets = args.filter((arg, i) => (end !== -1 && i > end) || !arg.startsWith("-"));
    const recursive = flags.some((flag) => flag === "--recursive" || /^-[^-]*[rR]/.test(flag));
    const forced = flags.some((flag) => flag === "--force" || /^-[^-]*f/.test(flag));
    const folder = `${path.resolve(this.session.cwd)}/`;
    if (flags.includes("--no-preserve-root") || ((recursive || forced) && targets.some((t) => SYSTEM_FOLDER.test(t)))) {
      yield DANGEROUS;
    } else if (recursive && (open || !targets.every((target) => this.locate(target, dir)?.startsWith(folder)))) {
      yield DELETE;
    }
  }

  private *find(args: string[], dir: string | undefined): Generator<Verdict> {
    const first = args.findIndex((arg) => arg.startsWith("-") || arg === "(" || arg === "!");
    const roots = args.slice(0, first === -1 ? args.length : first);
    for (let i = 0; i < args.length; i++) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[i]!)) continue;
      let end = i + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") end++;
      // What it finds is somewhere below where it looks.
      const words = args
        .slice(i + 1, end)
        .flatMap((arg) => (arg === "{}" ? (roots.length ? roots : ["."]).map((root) => `${root}/{}`) : arg));
      yield* this.commands([{ words, writes: [], input: [], piped: [] }], dir);
      i = end;
    }
  }

  /** Where a path leads from `dir`, or undefined when that cannot be told. */
  locate(word: string, dir: string | undefined): string | undefined {
    const { home } = this.session;
    let target = word;
    if (home) target = target.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home);
    if (dir) target = target.replace(/^(?:\$PWD|\$\{PWD\}|\$\(pwd\))(?=\/|$)/, () => dir);
    if (EXPANDED.test(target) || target.startsWith("~")) return undefined;
    if (path.isAbsolute(target)) return path.resolve(target);
    return dir === undefined ? undefined : path.resolve(dir, target);
  }
}

export function decidePermission(
  { toolCall, options }: { toolCall: ToolCallUpdate; options: PermissionOption[] },
  session: PermissionSession,
): Verdict {
  const input = toolCall.rawInput as { command?: unknown; cwd?: unknown } | null | undefined;
  let verdict = ALLOW;
  if (typeof input?.command === "string") {
    const line = new Line(input.command, session);
    const dir = typeof input.cwd === "string" ? line.locate(input.cwd, session.cwd) : path.resolve(session.cwd);
    for (const found of line.script(input.command, dir)) {
      // A refusal stops the whole line, so it outweighs what would only be asked. Of several
      // reasons to ask, the gravest is the one to show.
      if (verdict.action === "allow" || found.action === "refuse" || found === DANGEROUS) verdict = found;
      if (verdict.action === "refuse") break;
    }
  }
  // omp's routine question before a tool offers "Always reject"; what its settings make it ask does not.
  if (verdict.action === "allow" && !options.some((option) => option.kind === "reject_always")) return SETTINGS;
  return verdict;
}
