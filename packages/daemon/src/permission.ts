/**
 * How Clip answers an agent that asks before a tool call (ADR 0005). Ordinary commands run; a push
 * or pull request comment that `clip draft` can send is refused, so that it is drafted. Risky ones
 * are the user's to allow: those that change something elsewhere, discard work, delete or move what
 * is outside the session's folder, or that omp counts as critical. A command is read as text, so this
 * is a guard against accidents, not a sandbox: a script, or a tool the agent does not ask about, can
 * do the same things unseen.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionOption, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { parseShell, type ShellCommand, type ShellNode } from "./shell.ts";
import { isFallbackPrBranch } from "./worktrees.ts";

export type Verdict = { action: "allow" } | { action: "ask" | "refuse"; reason: string };

/** A git work tree with a commit in it. */
export interface Checkout {
  root: string;
  /** Absent when HEAD is detached. */
  branch?: string;
  /** `remote/branch`. */
  upstream?: string;
  dirty: boolean;
}

export interface PermissionSession {
  /** The session's folder. */
  cwd: string;
  home?: string;
  /** What `clip` reads from the session's environment: whether, and where, it can draft. */
  env: Record<string, string>;
  /** Looks at the work tree a folder is in. */
  checkout(dir: string): Checkout | undefined;
}

export function readCheckout(dir: string, env: Record<string, string>): Checkout | undefined {
  const git = (...args: string[]): string | undefined => {
    try {
      const run = Bun.spawnSync(["git", "-C", dir, ...args], { env, stdout: "pipe", stderr: "ignore", timeout: 5_000 });
      return run.success ? run.stdout.toString().trimEnd() : undefined;
    } catch {
      // No git, or no such folder.
      return undefined;
    }
  };
  const root = git("rev-parse", "--show-toplevel");
  const [head, ...changes] =
    (root && git("--no-optional-locks", "status", "--porcelain", "--branch"))?.split("\n") ?? [];
  if (!root || !head || head.startsWith("## No commits")) return undefined;
  const [branch, upstream] = head.slice("## ".length).split(" [", 1)[0]!.split("...");
  return { root, branch: branch === "HEAD (no branch)" ? undefined : branch, upstream, dirty: changes.length > 0 };
}

const ask = (reason: string): Verdict => ({ action: "ask", reason });
const ALLOW: Verdict = { action: "allow" };
const PUSH = ask("Pushes to a remote");
const POST = ask("Posts to GitHub");
const CHANGE = ask("Changes something on GitHub");
const OUTSIDE = ask("Changes something outside this Mac");
const RUN_ELSEWHERE = ask("Runs on another computer");
const SEND = ask("Sends files to another computer");
const PUBLISH = ask("Publishes a package");
const ADMIN = ask("Runs as administrator");
const DISCARD = ask("Discards uncommitted changes");
const DELETE = ask("Deletes files outside this project");
const FILES = ask("Changes files outside this project");
const SYSTEM = ask("Changes system files");
const DANGEROUS = ask("omp marks this command as dangerous");
const UNREAD = ask("Clip cannot tell what this command does");
const SETTINGS = ask("Your omp settings ask about this");
const DRAFT_PUSH: Verdict = { action: "refuse", reason: "Not run: pushes need your approval as a draft" };
const DRAFT_COMMENT: Verdict = { action: "refuse", reason: "Not run: comments need your approval as a draft" };

/** `/`, a system or home folder, or all that is in one: critical for omp to remove. */
const SYSTEM_FOLDER =
  /^(?:\/+(?:\.\/+)*(?:(?:Applications|bin|boot|dev|etc|lib(?:32|64|x32)?|opt|proc|root|sbin|sys|usr|var|Library|System|(?:home|Users)(?:\/+[^/]+)?|private(?:\/+(?:etc|var))?)(?:\/+\.)*(?:\/+\*?)?|[.*])?|(?:~|\$HOME|\$\{HOME\})(?:\/+\.)*(?:\/+\*?)?)$/i;
/** What belongs to the system, down to the last file. */
const SYSTEM_TREE = /^(?:\/private)?\/(?:etc|bin|sbin|usr|boot|System|Library)(?:\/|$)/;
const SYSTEM_FILE = /^\/(?:etc\/(?:passwd|shadow|sudoers)|dev\/(?:sd[a-z]|r?disk\d))/;
const FORK_BOMB = /:\(\)\s*\{\s*:\s*\|\s*:/;
/** What a line that cannot be read must not mention to run unasked. */
const RISKY =
  /\b(?:push|publish|sudo|shutdown|reboot|mkfs)\b|\breset\b.*--hard|\bclean\b.*\s-\w*f|\brm\s+(?:-\S+\s+)*-\w*[rR]|-delete\b|\bgit\s+(?:checkout|restore|stash|branch|switch|worktree)\b|\b(?:gh|jira|acli|kubectl|helm|terraform|tofu|pulumi|aws|gcloud|az|fly|flyctl|vercel|wrangler|ssh|scp|rsync)\s|\bcurl\b.*\s(?:-[a-zA-Z]*[XdFT]|--(?:data|json|form|upload-file|request))/;
const EXPANDED = /[$`]/;
const FETCHED = /(?:\$\(|<\(|`)\s*(?:curl|wget|fetch)\b/;
/** A substitution that stands for the branch that is checked out. */
const CURRENT_BRANCH = /^(?:\$\(|`)git (?:branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)[)`]$/;
const DOWNLOADERS = new Set(["curl", "wget", "fetch"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "}", "coproc"]);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
/** Commands that run the one after them, each with its one-letter flags that take a value. */
const WRAPPERS = new Map([
  ["builtin", ""],
  ["command", ""],
  ["exec", "a"],
  ["time", "of"],
  ["nohup", ""],
  ["setsid", ""],
  ["noglob", ""],
  ["nocorrect", ""],
  ["busybox", ""],
  ["unbuffer", ""],
  ["chronic", ""],
  ["parallel", "jnPI"],
  ["script", "t"],
  ["arch", ""],
  ["xcrun", ""],
  ["caffeinate", "tw"],
  ["env", "uCSP"],
  ["nice", "n"],
  ["ionice", "cnp"],
  ["stdbuf", "ioe"],
  ["timeout", "ks"],
  ["gtimeout", "ks"],
  ["flock", "wE"],
  ["watch", "n"],
  ["xargs", "adEILnPs"],
  ["sudo", "CDghpRrTtUu"],
  ["doas", "aCu"],
  ["npx", "pc"],
  ["bunx", "p"],
]);
const WRAPPER_LONG = new Set(
  "--signal --kill-after --max-args --max-procs --max-lines --max-chars --replace --delimiter --arg-file --eof --chdir --unset --split-string --adjustment --interval --user --group --host --prompt --input --output --error --sdk --package --call --filter".split(" "),
);

/**
 * A tool that acts on a service: flags, then the words that name a command, then what it works on.
 * Only the words that name a command say whether it reads, and one that is not known to is the user's
 * to allow.
 */
interface Service {
  changes: Verdict;
  /** Matches the words of a command that only reads, from the first one on. */
  reads: RegExp;
  /** Flags that may stand before those words and take a value. */
  valued?: string[];
  /** Flags that may stand there and take none. */
  switches?: string[];
  /** Commands that `--local` keeps on this Mac. */
  local?: RegExp;
  /** With no words it still acts. */
  bare?: boolean;
}

/** A pattern for commands that begin with one of these. */
const commands = (...alternatives: string[]): RegExp => new RegExp(`^(?:${alternatives.join("|")})(?= |$)`);

const KUBE_VALUED = "-n --namespace --context --cluster --kubeconfig -s --server --user --as --as-group --request-timeout -v --v --token --cache-dir --certificate-authority --client-certificate --client-key".split(" ");
const GCLOUD_GROUPS =
  "alpha|beta|auth|compute|instances|disks|images|networks|zones|regions|snapshots|addresses|firewall-rules|forwarding-rules|backend-services|instance-groups|managed|unmanaged|instance-templates|url-maps|health-checks|ssl-certificates|routers|run|services|revisions|jobs|executions|functions|container|clusters|node-pools|sql|operations|backups|databases|storage|buckets|objects|iam|service-accounts|keys|roles|projects|logging|logs|sinks|metrics|secrets|versions|pubsub|topics|subscriptions|artifacts|repositories|docker|packages|tags|app|builds|triggers|dns|managed-zones|record-sets|firestore|indexes|redis|spanner|bigtable|monitoring|scheduler|tasks|queues|dataflow|dataproc|kms|keyrings|endpoints|api-gateway|gateways|apis|billing|accounts|organizations|resource-manager|folders|domains|eventarc|workflows|ai|models";
const AZ_GROUPS =
  "account|group|vm|vmss|aks|nodepool|acr|repository|storage|blob|container|webapp|functionapp|appservice|plan|network|vnet|subnet|nsg|rule|public-ip|sql|server|db|cosmosdb|keyvault|secret|key|certificate|ad|sp|app|user|role|assignment|definition|deployment|monitor|log-analytics|workspace|metrics|activity-log|resource|provider|extension|containerapp|revision|logs|servicebus|eventhubs|redis|postgres|mysql|flexible-server|dns|zone|record-set|lb|disk|snapshot|image|identity|policy|lock|tag|billing|devops|pipelines|repos|boards|management-group";

const TERRAFORM: Service = {
  changes: OUTSIDE,
  reads: commands(
    "plan|show|validate|fmt|init|output|providers|version|graph|console|get|metadata|modules|help",
    "state (?:list|pull|show)",
    "workspace (?:list|show|select)",
  ),
  switches: ["-no-color"],
};
const FLY: Service = {
  changes: OUTSIDE,
  reads: commands(
    "status|logs|version|releases|history|doctor|ping|help",
    "(?:apps|machine|machines|secrets|volumes|ips|certs|orgs|image|checks|services|releases|postgres|redis|storage|tokens) (?:list|show|status)",
    "scale show",
    "config (?:show|validate)",
  ),
  valued: ["-a", "--app", "-c", "--config", "-o", "--org", "-t", "--access-token"],
  switches: ["--verbose", "--debug", "-j", "--json"],
};
const SERVICES = new Map<string, Service>([
  [
    "gh",
    {
      changes: CHANGE,
      reads: commands(
        "search|status|browse|help|version|completion|co",
        "(?:pr|issue|release|repo|gist|workflow|run|cache|ruleset|org|project|secret|variable|label|alias|extension|ssh-key|gpg-key|codespace) (?:list|ls|view)",
        "pr (?:status|diff|checks|checkout)",
        "issue status",
        "run (?:watch|download)",
        "release download",
        "(?:repo|gist) clone",
        "ruleset check",
        "project (?:field-list|item-list)",
        "variable get",
        "config (?:get|list)",
        "auth (?:status|token)",
        "attestation (?:verify|download)",
        "extension search",
      ),
      valued: ["-R", "--repo", "--hostname"],
    },
  ],
  [
    "jira",
    {
      changes: ask("Changes something on Jira"),
      reads: commands("me|open|serverinfo|version|help|completion|init", "(?:issue|epic|sprint|board|project|release)s? (?:list|ls|view)"),
      valued: ["-p", "--project", "-c", "--config"],
      switches: ["--debug"],
    },
  ],
  [
    "acli",
    {
      changes: ask("Changes something on Atlassian"),
      reads: commands(
        "help|version",
        "(?:(?:jira|confluence|admin|rovodev) )?auth status",
        "(?:jira|confluence) (?:workitem|project|board|sprint|filter|dashboard|field|space|page|blog)(?: (?:comment|link|attachment|watcher))? (?:list|view|search|get)(?:-[\\w-]+)?",
      ),
    },
  ],
  [
    "kubectl",
    {
      changes: OUTSIDE,
      reads: commands(
        "get|describe|logs|diff|version|top|explain|events|wait|api-resources|api-versions|cluster-info|help|completion",
        "config (?:view|get-contexts|get-clusters|get-users|current-context)",
        "rollout (?:status|history)",
        "auth (?:can-i|whoami)",
      ),
      valued: KUBE_VALUED,
      switches: ["-A", "--all-namespaces", "--insecure-skip-tls-verify", "--match-server-version", "--warnings-as-errors"],
    },
  ],
  [
    "helm",
    {
      changes: OUTSIDE,
      reads: commands(
        "list|ls|status|get|history|show|search|template|lint|diff|version|env|repo|dependency|dep|package|pull|fetch|verify|create|help|completion",
        "plugin list",
      ),
      valued: [...KUBE_VALUED, "--kube-context", "--kube-apiserver", "--kube-token", "--registry-config", "--repository-cache", "--repository-config"],
      switches: ["--debug", "-A", "--all-namespaces"],
    },
  ],
  ["terraform", TERRAFORM],
  ["tofu", TERRAFORM],
  [
    "pulumi",
    {
      changes: OUTSIDE,
      reads: commands(
        "preview|whoami|version|about|logs|help",
        "plugin ls",
        "stack$|stack (?:ls|list|output|history|select|export)",
        "config$|config get",
      ),
      valued: ["-s", "--stack", "-C", "--cwd", "-v", "--verbose", "--color"],
      switches: ["--non-interactive", "--logtostderr", "--emoji"],
    },
  ],
  [
    "aws",
    {
      changes: OUTSIDE,
      reads: commands(
        "[\\w-]+ (?:describe|list|get|batch-get)(?:-[\\w-]+)?",
        "[\\w-]+ wait",
        "s3 (?:ls|presign)",
        "logs (?:tail|filter-log-events)",
        "dynamodb (?:query|scan)",
        "configure (?:list|get)",
        "help",
      ),
      valued: "--profile --region --output --endpoint-url --query --cli-read-timeout --cli-connect-timeout --ca-bundle --color".split(" "),
      switches: ["--no-cli-pager", "--no-verify-ssl", "--no-paginate", "--debug", "--no-sign-request"],
    },
  ],
  [
    "gcloud",
    {
      changes: OUTSIDE,
      // `config` sets what is kept on this Mac.
      reads: commands(
        "config|version|info|help",
        `(?:(?:${GCLOUD_GROUPS}) )+(?:(?:list|describe|get)(?:-[\\w-]+)?|read|tail)`,
        "auth print-(?:access|identity)-token",
        "(?:(?:alpha|beta) )?storage (?:ls|cat|du)",
      ),
      valued: "--project --account --configuration --format --verbosity --impersonate-service-account --billing-project --region --zone --filter".split(" "),
      switches: ["--quiet", "-q"],
    },
  ],
  [
    "az",
    {
      changes: OUTSIDE,
      reads: commands("version|help|config", `(?:(?:${AZ_GROUPS}) )+(?:list|show|get)(?:-[\\w-]+)?`),
      valued: ["--subscription", "-o", "--output", "--query"],
      switches: ["--only-show-errors", "--debug", "--verbose"],
    },
  ],
  ["fly", FLY],
  ["flyctl", FLY],
  [
    "vercel",
    {
      changes: OUTSIDE,
      reads: commands(
        "ls|list|inspect|logs|whoami|build|dev|pull|link|help",
        "env (?:ls|list|pull)",
        "(?:project|projects|domains|teams|alias|certs) (?:ls|list|inspect)",
      ),
      valued: "--cwd --scope -S --token -t -A --local-config -Q --global-config".split(" "),
      switches: ["--debug", "-d", "--no-color"],
      bare: true,
    },
  ],
  [
    "wrangler",
    {
      changes: OUTSIDE,
      reads: commands(
        "tail|whoami|dev|init|types|build|version|help",
        "deployments (?:list|status|view)",
        "(?:d1|secret|queues|vectorize|versions|workflows|hyperdrive) (?:list|info|view)",
        "(?:kv (?:key|namespace|bulk)|r2 (?:bucket|object)|pages (?:project|deployment)) (?:list|get|info)",
      ),
      valued: ["-c", "--config", "-e", "--env", "--cwd"],
      switches: ["--no-color"],
      local: commands("d1 (?:execute|export|migrations)|kv|r2"),
    },
  ],
]);
/** A flag with which a tool only says how it is used, or what it would do. */
const INSPECTS = /^(?:--?help|-h|--what-if|--dry-?run(?:=(?!none$|false$).*)?)$/;
const DOCKER_VALUED = new Set(["-H", "--host", "--context", "--config", "-f", "--file", "-l", "--log-level", "-p", "--project-name"]);
const DOCKER_PUSH = commands("(?:(?:image|compose|manifest|plugin) )?push");
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|::1|0\.0\.0\.0)?$/i;
const READ_METHOD = /^(?:GET|HEAD)$/i;
const HTTP_METHOD = /^(?:[A-Z]+|get|head|post|put|patch|delete|options)$/i;
const CURL_LONG = new Set(
  "--request --url --header --output --user --data --data-raw --data-binary --data-urlencode --data-ascii --json --form --form-string --upload-file --max-time --connect-timeout --retry --retry-delay --retry-max-time --write-out --user-agent --referer --cookie --cookie-jar --proxy --cacert --cert --key --resolve --connect-to --range --config --dump-header --max-filesize --limit-rate --oauth2-bearer --unix-socket".split(" "),
);
const WGET_LONG = new Set(
  "--method --post-data --post-file --body-data --body-file --header --output-document --output-file --directory-prefix --user --password --user-agent --timeout --tries".split(" "),
);
const HTTPIE_LONG = new Set("--auth --auth-type --timeout --proxy --output --session --verify --cert --print".split(" "));
const RSYNC_LONG = new Set(
  "--rsh --exclude --include --filter --exclude-from --include-from --files-from --log-file --password-file --temp-dir --backup-dir --link-dest --port --timeout --bwlimit --chmod --chown".split(" "),
);
const SSH_VALUED = "BbcDEeFIiJLlmOoPpQRSWw";
/** A path that `scp` and `rsync` take to be on another computer. */
const REMOTE_PATH = /^(?:[a-z][a-z\d+.-]*:\/\/|[^/]*:)/i;
/** Flags of a push that `clip draft push` loses nothing by leaving out. */
const PLAIN_PUSH = /^(?:-[uqv]+|--(?:set-upstream|quiet|verbose|verify|no-verify|porcelain|progress|no-progress))$/;
const GH_VALUED = new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "-t", "--title", "--hostname"]);
const GH_API_LONG = new Set("--method --raw-field --field --header --jq --template --preview --input --hostname --cache".split(" "));
const COMMENT_ENDPOINT = /^repos\/([^/]+\/[^/]+)\/(?:pulls|issues)\/(\d+)\/comments(?:\/\d+\/replies)?\/?$/;
const THREAD_MUTATION = /\b(?:addPullRequestReviewThreadReply|resolveReviewThread)\b/;
/** The fields of a tool call's input that name files, as omp reads them. */
const PATH_FIELDS = ["path", "file", "paths", "oldPath", "newPath", "from", "to", "source", "destination"];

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

/** Splits arguments into the flags, each with its value if it takes one, and the rest. */
function options(args: string[], letters: string, long: Set<string>): { flags: [string, string][]; rest: string[] } {
  const flags: [string, string][] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      if (equals !== -1) flags.push([arg.slice(0, equals), arg.slice(equals + 1)]);
      else flags.push([arg, long.has(arg) ? (args[++i] ?? "") : ""]);
    } else if (arg.length > 1 && arg.startsWith("-")) {
      for (let at = 1; at < arg.length; at++) {
        if (!letters.includes(arg[at]!)) flags.push([`-${arg[at]}`, ""]);
        else {
          flags.push([`-${arg[at]}`, arg.slice(at + 1) || (args[++i] ?? "")]);
          break;
        }
      }
    } else rest.push(arg);
  }
  return { flags, rest };
}

interface Program {
  name: string;
  args: string[];
  admin: boolean;
  /** More arguments arrive at run time. */
  open: boolean;
  /** A wrapper starts it in this folder. */
  chdir?: string;
}

/** The program a command runs, behind the words that only say how. */
export function program(words: string[]): Program {
  let at = 0;
  let admin = false;
  let open = false;
  let chdir: string | undefined;
  for (;;) {
    while (KEYWORDS.has(words[at]!) || ASSIGNMENT.test(words[at] ?? "")) at++;
    const word = words[at] ?? "";
    // Without the version a package runner may name.
    const name = word.slice(word.lastIndexOf("/") + 1).replace(/(?<=.)@[^@]*$/, "");
    const next = words[at + 1] ?? "";
    // `function name { …`
    if (name === "function") {
      at += 2;
      continue;
    }
    // A package manager that only starts another program.
    if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && (SERVICES.has(next) || /^(?:exec|dlx|x)$/.test(next))) {
      at += SERVICES.has(next) ? 1 : 2;
      while (words[at]?.startsWith("-")) at++;
      continue;
    }
    const valued = WRAPPERS.get(name);
    // `command -v git` only looks it up.
    if (valued === undefined || (name === "command" && /^-[vV]/.test(next))) {
      return { name, args: words.slice(at + 1), admin, open, chdir };
    }
    admin ||= name === "sudo" || name === "doas";
    open ||= name === "xargs";
    for (at++; words[at]?.startsWith("-"); at++) {
      const flag = words[at]!;
      const long = flag.startsWith("--");
      const key = long ? flag.split("=", 1)[0]! : flag.slice(0, 2);
      const separate = long ? WRAPPER_LONG.has(flag) : flag.length === 2 && valued.includes(flag[1]!);
      const value = separate ? (words[++at] ?? "") : flag.slice(long ? key.length + 1 : 2);
      if (name === "env" && (key === "-C" || key === "--chdir")) chdir = value;
      // The value is itself a command line.
      if (
        (name === "env" && (key === "-S" || key === "--split-string")) ||
        (name === "npx" && (key === "-c" || key === "--call"))
      ) {
        return { name: "eval", args: [value, ...words.slice(at + 1)], admin, open, chdir };
      }
    }
    // The duration, the file that is locked, or the one `script` writes to.
    if (name.endsWith("timeout") || name === "flock" || name === "script") at++;
    // `watch`, and `flock -c`, hand their words to a shell.
    if (name === "watch" || (name === "flock" && words[at] === "-c")) {
      return { name: "eval", args: words.slice(name === "watch" ? at : at + 1), admin, open, chdir };
    }
  }
}

/** `target` as the system reaches it from `dir`: links followed, and `..` taken after them, as far as it exists. */
function real(dir: string, target: string): string {
  let at = path.isAbsolute(target) ? "/" : dir;
  for (const part of target.split("/")) {
    if (part === "..") at = path.dirname(at);
    else if (part && part !== ".") {
      at = path.join(at, part);
      try {
        at = fs.realpathSync(at);
      } catch {
        // Not there, so there is nothing to follow.
      }
    }
  }
  return at;
}

/** Where commands keep files they throw away. */
const TEMPORARY = ["/tmp", os.tmpdir()].map((dir) => `${real("/", dir)}/`);

/** The script after a shell's `-c`: its first argument that is not an option. */
function shellScript(args: string[]): string {
  let at = 0;
  while (/^[-+]/.test(args[at] ?? "")) {
    const option = args[at++]!;
    if (option === "--") break;
    if (/^[-+][oO]$/.test(option)) at++;
  }
  return args[at] ?? "";
}

/** One tool call being judged. */
class Request {
  private readonly folder: string;
  /** The command line, once it is being read. */
  private text = "";
  /** The line commits before what follows. */
  private commits = false;
  /** The branch the line has made and switched to. */
  private switched?: string;

  constructor(private readonly session: PermissionSession) {
    this.folder = real("/", session.cwd);
  }

  /** What in a command line, run from `cwd`, is not ordinary. */
  line(command: string, cwd: string | undefined): Generator<Verdict> {
    this.text = command;
    return this.script(command, cwd === undefined ? this.folder : this.locate(cwd, this.folder));
  }

  /** omp's own delete, move and edit tools name files instead of running a command. */
  *files({ locations, rawInput }: ToolCallUpdate): Generator<Verdict> {
    const input = rawInput as Record<string, unknown> | null | undefined;
    const named = [
      ...(locations ?? []).map((location) => location.path),
      ...PATH_FIELDS.flatMap((field) => input?.[field] ?? []).filter((value) => typeof value === "string"),
    ];
    if (named.length === 0) yield UNREAD;
    const { home } = this.session;
    for (const file of named) {
      // A name as it is, not a word of a command: "$id.tsx" stands for itself.
      const found = real(this.folder, home ? file.replace(/^~(?=\/|$)/, () => home) : file);
      if (found.startsWith(`${this.folder}/`)) continue;
      yield SYSTEM_FOLDER.test(file) || SYSTEM_TREE.test(found) ? SYSTEM : FILES;
    }
  }

  /** Where a path leads from `dir`, or undefined when that cannot be told. */
  private locate(word: string, dir: string | undefined): string | undefined {
    const { home } = this.session;
    let target = word;
    if (home) target = target.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home);
    if (dir) target = target.replace(/^(?:\$PWD|\$\{PWD\}|\$\(pwd\))(?=\/|$)/, () => dir);
    // Braces that expand stand for several paths.
    if (EXPANDED.test(target) || target.startsWith("~") || /\{[^}]*(?:,|\.\.)[^}]*\}/.test(target)) return undefined;
    if (path.isAbsolute(target)) return real("/", target);
    return dir === undefined ? undefined : real(dir, target);
  }

  /** Whether a path is the session's folder or inside it. False when that cannot be told. */
  private inFolder(word: string, dir: string | undefined): boolean {
    const found = this.locate(word, dir);
    return found !== undefined && `${found}/`.startsWith(`${this.folder}/`);
  }

  private *script(source: string, dir: string | undefined): Generator<Verdict> {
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
      const { name, args, admin, open, chdir } = program(node.words);
      if (admin) yield ADMIN;
      if (node.writes.some((target) => SYSTEM_FILE.test(target))) yield DANGEROUS;
      if (name === "cd" || name === "pushd") {
        const to = args.find((arg) => !arg.startsWith("-"));
        if (args.includes("-")) dir = undefined;
        else dir = to === undefined ? this.session.home : this.locate(to, dir);
      } else {
        yield* this.command(name, args, node, open, chdir === undefined ? dir : this.locate(chdir, dir));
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
    if (EXPANDED.test(name)) {
      if (RISKY.test(this.text)) yield UNREAD;
      return;
    }
    const shell = SHELLS.has(name);
    if (shell || name === "eval" || name === "source" || name === ".") {
      const piped = shell && command.piped.some((before) => DOWNLOADERS.has(program(before.words).name));
      if (piped || command.words.some((word) => FETCHED.test(word))) yield DANGEROUS;
      if (name === "eval") yield* this.script(args.join(" "), dir);
      if (!shell) return;
      const flag = args.findIndex((arg) => /^-[a-zA-Z]*c/.test(arg));
      if (flag !== -1) {
        yield* this.script(shellScript(args.slice(flag + 1)), dir);
        return;
      }
      // What else a shell reads: its here-documents, and what is written to it through the pipe.
      const written = command.piped.flatMap((before) => {
        const source = program(before.words);
        if (source.name !== "echo" && source.name !== "printf") return before.input;
        return source.args.filter((arg) => !/^(?:-[neE]+$|%)/.test(arg)).join(" ").replace(/\\n/g, "\n");
      });
      yield* this.script([...command.input, ...written].join("\n"), dir);
      return;
    }
    switch (name) {
      case "trap":
        yield* this.script(args.find((arg) => !arg.startsWith("-")) ?? "", dir);
        break;
      case "git":
        yield* this.git(args, command, dir);
        break;
      case "gh":
        yield* this.gh(args, dir);
        break;
      case "rm":
        yield* this.remove(args, open, dir);
        break;
      case "find":
        yield* this.find(args, dir);
        break;
      case "curl":
      case "wget":
      case "http":
      case "https":
      case "xh":
      case "xhs":
        yield* this.request(name, args, command);
        break;
      case "ssh":
        yield* this.ssh(args, command);
        break;
      case "scp":
      case "rsync":
        yield* this.copy(name, args, dir);
        break;
      case "docker":
      case "podman":
        // Only a push leaves this Mac.
        if (args.includes("--push") || DOCKER_PUSH.test(operands(args, DOCKER_VALUED).join(" "))) yield OUTSIDE;
        break;
      case "npm":
      case "pnpm":
      case "yarn":
      case "bun":
      case "cargo": {
        const valued = ["--filter", "--registry", "--prefix", "--dir", "--cwd", "--workspace", "-C"];
        // `-w` names a workspace for npm; for pnpm it is a switch, and `-F` is its filter.
        const own = name === "npm" ? ["-w"] : name === "pnpm" ? ["-F"] : [];
        const words = operands(args, new Set([...valued, ...own])).filter((w) => !w.startsWith("+"));
        let at = words[0] === "workspace" && name === "yarn" ? 2 : 0;
        if (words[at] === "npm" && name === "yarn") at++;
        if (words[at] === "publish" && !args.includes("--dry-run")) yield PUBLISH;
        break;
      }
      default: {
        const service = SERVICES.get(name);
        if (service) yield* this.service(name, service, args, dir);
        else if (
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
    }
  }

  private *service(name: string, service: Service, args: string[], dir: string | undefined): Generator<Verdict> {
    const { changes, reads, valued = [], switches = [], local, bare } = service;
    // What follows `--` is for something else.
    const end = args.indexOf("--");
    const own = end === -1 ? args : args.slice(0, end);
    if (own.length === 0 ? !bare : own.length === 1 && /^--?version$/.test(own[0]!)) return;
    const inspects = own.some(
      (arg, i) =>
        INSPECTS.test(arg) &&
        // For `gh`, `-h` names a host.
        !(name === "gh" && arg === "-h") &&
        !(arg.startsWith("--dry") && /^(?:none|false)$/.test(own[i + 1] ?? "")),
    );
    if (inspects) return;
    const words: string[] = [];
    for (let i = 0; i < own.length; i++) {
      const arg = own[i]!;
      if (!arg.startsWith("-")) words.push(arg);
      else if (valued.includes(arg)) i++;
      // Of any other flag it cannot be told whether the next word is its value, so the words end here.
      else if (!switches.includes(arg) && !arg.includes("=") && !(arg[1] !== "-" && valued.includes(arg.slice(0, 2)))) {
        break;
      }
    }
    const said = words.join(" ");
    if (reads.test(said) || (local?.test(said) && own.includes("--local"))) return;
    if (name === "aws" && (words[0] === "s3" && (words[1] === "cp" || words[1] === "sync"))) {
      // A copy out of a bucket only reads it, but `--delete` then removes what the bucket lacks.
      const [, , from, to] = operands(own, new Set(valued));
      if (from?.startsWith("s3://") && to !== undefined && !to.startsWith("s3://")) {
        if (own.includes("--delete") && !this.inFolder(to, dir)) yield DELETE;
        return;
      }
    }
    yield changes;
  }

  /** A request by `curl`, `wget` or httpie that writes to a server which is not on this Mac. */
  private *request(name: string, args: string[], command: ShellCommand): Generator<Verdict> {
    let method: string | undefined;
    let body: boolean;
    let urls: string[];
    if (name === "curl") {
      const { flags, rest } = options(args, "AbcCdDeEFhHKmoPQrtTuUwxXyYz", CURL_LONG);
      method = flags.findLast(([flag]) => flag === "-X" || flag === "--request")?.[1];
      // `-G` sends the data in the address.
      body =
        flags.some(([flag]) => /^(?:-[dFT]|--(?:data.*|json|form.*|upload-file))$/.test(flag)) &&
        !flags.some(([flag]) => flag === "-G" || flag === "--get");
      urls = [...rest, ...flags.filter(([flag]) => flag === "--url").map(([, url]) => url)];
    } else if (name === "wget") {
      const { flags, rest } = options(args, "aoOiBtTwQPlDAREXIUe", WGET_LONG);
      method = flags.findLast(([flag]) => flag === "--method")?.[1];
      body = flags.some(([flag]) => /^--(?:post|body)-(?:data|file)$/.test(flag));
      urls = rest;
    } else {
      const { flags, rest } = options(args, "aAopsP", HTTPIE_LONG);
      if (rest.length > 1 && HTTP_METHOD.test(rest[0]!)) method = rest.shift();
      const [url, ...items] = rest;
      body =
        command.input.length > 0 ||
        command.piped.length > 0 ||
        flags.some(([flag]) => flag === "-f" || flag === "--form" || flag === "--raw") ||
        items.some((item) => /^[^=:@]*(?::=|@|=(?!=))/.test(item));
      urls = url === undefined ? [] : [url];
    }
    if (method === undefined ? !body : READ_METHOD.test(method)) return;
    const hosts = urls.map((url) => {
      const authority = url.replace(/^[a-z][a-z\d+.-]*:\/\//i, "").split(/[/?#]/, 1)[0]!.replace(/^.*@/, "");
      return authority.startsWith("[") ? authority.slice(1, authority.indexOf("]")) : authority.replace(/:[^:]*$/, "");
    });
    const host = hosts.length === 0 ? "" : hosts.find((one) => !LOCAL_HOST.test(one));
    if (host === undefined) return;
    yield ask(`Changes something on ${host === "" || EXPANDED.test(host) ? "a server" : host}`);
  }

  private *ssh(args: string[], command: ShellCommand): Generator<Verdict> {
    let at = 0;
    while (args[at]?.startsWith("-")) {
      const flag = args[at++]!;
      // The value of a flag that takes one is attached to it, or is the next word.
      if ([...flag.slice(1)].findIndex((letter) => SSH_VALUED.includes(letter)) === flag.length - 2) at++;
    }
    const [host, ...remote] = args.slice(at);
    const runs = [remote, command.input, command.reads, command.piped].some((source) => source.length > 0);
    if (host !== undefined && runs && !LOCAL_HOST.test(host.replace(/^.*@/, ""))) yield RUN_ELSEWHERE;
  }

  private *copy(name: string, args: string[], dir: string | undefined): Generator<Verdict> {
    const { flags, rest } = options(args, name === "scp" ? "cDFiJloPSX" : "efBMT", RSYNC_LONG);
    if (flags.some(([flag]) => flag === "--dry-run" || (flag === "-n" && name === "rsync"))) return;
    const to = rest.at(-1);
    if (rest.length < 2 || to === undefined) return;
    if (REMOTE_PATH.test(to)) yield SEND;
    else if (name === "rsync") {
      const emptied = flags.some(([flag]) => flag.startsWith("--delete")) && !this.inFolder(to, dir);
      const moved = flags.some(([flag]) => flag === "--remove-source-files");
      if (emptied || (moved && !rest.slice(0, -1).every((from) => this.inFolder(from, dir)))) yield DELETE;
    }
  }

  private *git(args: string[], command: ShellCommand, dir: string | undefined): Generator<Verdict> {
    let at = 0;
    const configs: string[] = [];
    /** Told to use a repository other than the one of its folder. */
    let redirected = command.words.some((word) => /^GIT_(?:DIR|WORK_TREE|NAMESPACE)=/.test(word));
    for (; args[at]?.startsWith("-"); at++) {
      const flag = args[at]!;
      if (flag === "-C") dir = this.locate(args[++at] ?? "", dir);
      else if (flag === "-c") configs.push(args[++at] ?? "");
      else if (/^--(?:git-dir|work-tree|namespace)(?:=|$)/.test(flag)) {
        redirected = true;
        if (!flag.includes("=")) at++;
      } else if (flag === "--config-env" || flag === "--exec-path") at++;
    }
    const sub = args[at] ?? "";
    const rest = args.slice(at + 1);
    // An alias, or a name that is only known at run time, can stand for anything.
    if (EXPANDED.test(sub) || configs.some((config) => config.startsWith("alias."))) {
      if (RISKY.test(this.text)) yield UNREAD;
      return;
    }
    if (rest.includes("--help")) return;
    const dry = rest.some((arg) => arg === "--dry-run" || /^-[a-zA-Z]*n/.test(arg));
    const short = (letter: string) => rest.some((arg) => /^-[a-zA-Z]+$/.test(arg) && arg.includes(letter));
    const forced = rest.includes("--force") || short("f");
    if (sub === "commit") this.commits = true;
    const made = rest.findIndex((arg) => (sub === "checkout" && /^-[bB]$/.test(arg)) || (sub === "switch" && /^-[cC]$/.test(arg)));
    if (made !== -1) this.switched = rest[made + 1];
    if (sub === "send-pack") yield PUSH;
    else if (sub === "push") {
      const redirects = redirected || configs.some((config) => /^(?:remote|push|url|branch)\./.test(config));
      if (!dry) yield !redirects && this.draftable(rest, dir) ? DRAFT_PUSH : PUSH;
    } else if ((sub === "subtree" || sub === "lfs") && rest.includes("push")) yield PUSH;
    else if (
      (sub === "reset" && rest.includes("--hard")) ||
      (sub === "clean" && !dry && forced) ||
      // Paths after `--`, or `.`, are overwritten with what git has.
      (sub === "checkout" &&
        (forced || rest.some((arg) => /^\.\/?$/.test(arg)) || (rest.includes("--") && rest.at(-1) !== "--"))) ||
      (sub === "switch" && (forced || rest.includes("--discard-changes"))) ||
      // `--staged` alone only takes changes out of the index.
      (sub === "restore" && (rest.includes("--worktree") || short("W") || !(rest.includes("--staged") || short("S")))) ||
      (sub === "stash" && (rest[0] === "drop" || rest[0] === "clear")) ||
      (sub === "branch" && (short("D") || (forced && (short("d") || rest.includes("--delete"))))) ||
      (sub === "worktree" && rest[0] === "remove" && forced)
    ) {
      yield DISCARD;
    }
  }

  /**
   * Whether `clip draft push` would work in this session, and send what this push sends to where it
   * sends it: the commit at HEAD, to one branch of `origin`, never by force.
   */
  private draftable(args: string[], dir: string | undefined): boolean {
    const { env, cwd, checkout } = this.session;
    const [remote, ref = "", ...more] = args.filter((arg) => !arg.startsWith("-"));
    if (!env.CLIP_TASK_ID || dir === undefined || more.length > 0 || (remote ?? "origin") !== "origin") return false;
    if (args.some((arg) => arg.startsWith("-") && !PLAIN_PUSH.test(arg))) return false;
    // `clip draft push` looks at the pull request's work tree, and elsewhere at the folder it runs in.
    const from = env.CLIP_WORKTREE_PATH ?? cwd;
    const drafted = checkout(from);
    if (!drafted || (real("/", from) !== dir && checkout(dir)?.root !== drafted.root)) return false;
    if (remote === undefined && drafted.upstream && !drafted.upstream.startsWith("origin/")) return false;
    const branch = this.switched ?? drafted.branch;
    const colon = ref.indexOf(":");
    const source = colon === -1 ? ref : ref.slice(0, colon);
    const named = colon === -1 ? "" : ref.slice(colon + 1).replace(/^refs\/heads\//, "");
    // A draft always goes to a branch.
    if (colon !== -1 && (!source || !named || named.startsWith("refs/"))) return false;
    if (source && source !== "HEAD" && source !== "@" && source !== branch && !CURRENT_BRANCH.test(source)) return false;
    const target = named || env.CLIP_PR_BRANCH || branch;
    // It takes no work tree with uncommitted changes, unless the line commits them first.
    return target !== undefined && !isFallbackPrBranch(target) && (this.commits || !drafted.dirty);
  }

  /** The pull request that `clip draft reply` and `clip draft comment` post to, if any. */
  private pullRequest(): PullRequest | undefined {
    const { CLIP_TASK_ID, CLIP_PR_OWNER, CLIP_PR_REPO, CLIP_PR_NUMBER, CLIP_PR_BRANCH } = this.session.env;
    if (!CLIP_TASK_ID || !CLIP_PR_OWNER || !CLIP_PR_REPO || !CLIP_PR_NUMBER) return undefined;
    return { slug: `${CLIP_PR_OWNER}/${CLIP_PR_REPO}`.toLowerCase(), number: CLIP_PR_NUMBER, branch: CLIP_PR_BRANCH };
  }

  private *gh(args: string[], dir: string | undefined): Generator<Verdict> {
    if (args.includes("--help")) return;
    const [group, action, target] = operands(args, GH_VALUED);
    const pr = this.pullRequest();
    /** Whether a `-R` value or an address names the session's repository. */
    const here = (repo: string) => repo.toLowerCase().replace(/\.git$|\/+$/, "").split("/").slice(-2).join("/") === pr!.slug;
    if ((group === "pr" || group === "issue") && action === "comment") {
      const [, repo, number] = /\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(target ?? "") ?? [];
      const elsewhere = options(args, "RbFt", new Set(["--repo", "--body", "--body-file", "--title"])).flags;
      const draftable =
        pr !== undefined &&
        !args.includes("--edit-last") &&
        !args.includes("--delete-last") &&
        elsewhere.every(([flag, value]) => (flag !== "-R" && flag !== "--repo") || here(value.replace(/^=/, ""))) &&
        (target === undefined
          ? group === "pr"
          : target === pr.number || (repo !== undefined && here(repo) && number === pr.number) || target === pr.branch);
      yield draftable ? DRAFT_COMMENT : POST;
    } else if (group === "pr" && action === "review") yield POST;
    else if (group === "api") {
      const { flags, rest } = options(args, "XfFHqtp", GH_API_LONG);
      const endpoint = (rest[1] ?? "").replace(/^https?:\/\/[^/]+/, "").replace(/^\//, "");
      const fields = flags.filter(([flag]) => /^(?:-[fF]|--(?:raw-)?field)$/.test(flag)).map(([, value]) => value);
      const input = flags.some(([flag]) => flag === "--input");
      if (endpoint === "graphql") {
        const query = fields.find((field) => field.startsWith("query="))?.slice("query=".length) ?? "";
        // One from a file or a variable cannot be read.
        if (!input && !/^[@$`]/.test(query) && !/\bmutation\b/.test(query)) return;
        yield pr && THREAD_MUTATION.test(query) ? DRAFT_COMMENT : CHANGE;
        return;
      }
      const method = flags.findLast(([flag]) => flag === "-X" || flag === "--method")?.[1];
      if (READ_METHOD.test(method ?? (fields.length || input ? "POST" : "GET"))) return;
      const [, repo, number] = COMMENT_ENDPOINT.exec(endpoint) ?? [];
      if (repo === undefined) yield CHANGE;
      else if (
        pr &&
        (method ?? "POST").toUpperCase() === "POST" &&
        number === pr.number &&
        (repo === "{owner}/{repo}" || here(repo))
      ) {
        yield DRAFT_COMMENT;
      } else yield POST;
    } else yield* this.service("gh", SERVICES.get("gh")!, args, dir);
  }

  private *remove(args: string[], open: boolean, dir: string | undefined): Generator<Verdict> {
    const end = args.indexOf("--");
    const flags = args.slice(0, end === -1 ? args.length : end).filter((arg) => arg.startsWith("-"));
    const targets = args.filter((arg, i) => (end !== -1 && i > end) || !arg.startsWith("-"));
    const recursive = flags.some((flag) => flag === "--recursive" || /^-[^-]*[rR]/.test(flag));
    const forced = flags.some((flag) => flag === "--force" || /^-[^-]*f/.test(flag));
    if (flags.includes("--no-preserve-root") || ((recursive || forced) && targets.some((t) => SYSTEM_FOLDER.test(t)))) {
      yield DANGEROUS;
    } else if (recursive) {
      if (open || !targets.every((t) => this.locate(t, dir)?.startsWith(`${this.folder}/`))) yield DELETE;
    } else {
      // Single files are asked about where they can be told to matter.
      const known = targets.flatMap((target) => this.locate(target, dir) ?? []);
      if (known.some((at) => ![`${this.folder}/`, ...TEMPORARY].some((place) => at.startsWith(place)))) yield DELETE;
    }
  }

  private *find(args: string[], dir: string | undefined): Generator<Verdict> {
    const roots: string[] = [];
    let at = 0;
    // Options come before the places to look in.
    for (; /^-(?:[HLPEXdsx]+|O\d*|D|f)$/.test(args[at] ?? ""); at++) {
      if (args[at] === "-D") at++;
      else if (args[at] === "-f") roots.push(args[++at] ?? "");
    }
    for (; at < args.length && !/^[-!()]/.test(args[at]!); at++) roots.push(args[at]!);
    if (roots.length === 0) roots.push(".");
    const outside = !roots.every((root) => this.inFolder(root, dir));
    if (args.includes("-delete") && outside) yield DELETE;
    for (; at < args.length; at++) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[at]!)) continue;
      let end = at + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") end++;
      // What it finds is somewhere below where it looks.
      const words = args.slice(at + 1, end).flatMap((arg) => (arg === "{}" ? roots.map((root) => `${root}/{}`) : arg));
      // Removing what it finds is `-delete` by another name.
      if (outside && /^(?:rm|unlink|shred)$/.test(program(words).name)) yield DELETE;
      yield* this.commands([{ words, writes: [], reads: [], input: [], piped: [] }], dir);
      at = end;
    }
  }
}

export function decidePermission(
  { toolCall, options }: { toolCall: ToolCallUpdate; options: PermissionOption[] },
  session: PermissionSession,
): Verdict {
  const input = toolCall.rawInput as { command?: unknown; cwd?: unknown } | null | undefined;
  // omp's routine question before a tool offers "Always reject"; what its settings make it ask does not.
  const routine = options.some((option) => option.kind === "reject_always");
  const request = new Request(session);
  let found: Iterable<Verdict> = [];
  if (typeof input?.command === "string") {
    found = request.line(input.command, typeof input.cwd === "string" ? input.cwd : undefined);
  } else if (routine) found = request.files(toolCall);
  let verdict = ALLOW;
  for (const one of found) {
    // A refusal stops the whole line, so it outweighs what would only be asked. Of several reasons to
    // ask, the gravest is the one to show.
    if (verdict.action === "allow" || one.action === "refuse" || one === DANGEROUS || one === SYSTEM) verdict = one;
    if (verdict.action === "refuse") break;
  }
  return verdict.action === "allow" && !routine ? SETTINGS : verdict;
}
