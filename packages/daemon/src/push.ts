/**
 * What a drafted push would send, read from git and never taken from the agent's words, and whether
 * the remote branch still is where it was when the push was drafted. Nothing here writes to it.
 */
import type { OutboundActionPayload, PendingApproval, PushChanges, PushPreview } from "@clip/shared";
import { matchingRemoteName, runGit } from "./worktrees.ts";

const MAX_SUBJECTS = 10;
const MAX_DIFF_LINES = 800;
const MAX_DIFF_CHARS = 48 * 1024;
/** Boundaries looked at to find where a new branch leaves what the remote has. */
const MAX_BASES = 8;

type Env = Record<string, string>;
/** Keeps where the remote branch of a draft was first seen. */
type RecordTip = (draft: PendingApproval, tip: string | null) => Promise<void>;

/** The push a draft asks for, with the commit git names it by. */
interface Push {
  worktree: string;
  branch: string;
  commit: string;
  remote: string;
  recorded?: string | null;
}

async function git(cwd: string, args: string[], env: Env): Promise<string> {
  const result = await runGit(cwd, args, env);
  if (!result.ok) throw new Error(result.stderr || result.stdout || `git ${args[0]} failed`);
  return result.stdout;
}

async function resolvePush(p: OutboundActionPayload, env: Env): Promise<Push> {
  // Anything but a commit ID could be read by git as an option.
  if (!p.worktreePath || !p.branch || !p.commitSha || !/^[0-9a-f]{7,64}$/i.test(p.commitSha)) {
    throw new Error("This push draft is incomplete. Ask the agent to draft it again.");
  }
  const repo = p.owner && p.repo ? { host: p.host || "github.com", owner: p.owner, repo: p.repo } : undefined;
  return {
    worktree: p.worktreePath,
    branch: p.branch.trim(),
    commit: await git(p.worktreePath, ["rev-parse", "--verify", `${p.commitSha}^{commit}`], env),
    remote: (await matchingRemoteName(p.worktreePath, repo, env)) ?? "origin",
    recorded: p.remoteSha,
  };
}

/** The branch's commit where the push would go, or null if it is not there. */
async function remoteTip({ worktree, remote, branch }: Push, env: Env): Promise<string | null> {
  const url = await git(worktree, ["remote", "get-url", "--push", remote], env);
  const ref = `refs/heads/${branch}`;
  const listed = await runGit(worktree, ["ls-remote", url, ref], env, { network: true });
  if (!listed.ok) throw new Error(listed.stderr || listed.stdout);
  const line = listed.stdout.split("\n").find((entry) => entry.endsWith(`\t${ref}`));
  return line?.split("\t", 1)[0] ?? null;
}

/** False also for a commit that is not here, which no ancestor of ours can be. */
async function isAncestor(worktree: string, ancestor: string, commit: string, env: Env): Promise<boolean> {
  return (await runGit(worktree, ["merge-base", "--is-ancestor", ancestor, commit], env)).ok;
}

/** Why the commit must not be pushed onto what the remote has now. */
async function refusal(push: Push, tip: string | null, env: Env): Promise<string | undefined> {
  const at = `${push.remote}/${push.branch}`;
  if (tip === push.commit) return `${at} already has this commit.`;
  if (push.recorded !== undefined && push.recorded !== tip) {
    const what = tip === null ? "was deleted" : "moved";
    return `${at} ${what} since this was drafted, so Clip won't push over it.`;
  }
  if (tip !== null && !(await isAncestor(push.worktree, tip, push.commit, env))) {
    return `${at} has commits that this one lacks, so Clip won't push over it.`;
  }
  return undefined;
}

/** The nearest commit the remote already has, or the empty tree for one that shares nothing with it. */
async function newBranchBase({ worktree, commit, remote }: Push, env: Env): Promise<string> {
  const listed = await git(worktree, ["rev-list", "--boundary", commit, "--not", `--remotes=${remote}`], env);
  const bases = listed.split("\n").flatMap((line) => (line.startsWith("-") ? line.slice(1) : []));
  if (bases.length === 0) {
    // Nothing is new, or it all is.
    return listed ? git(worktree, ["hash-object", "-t", "tree", "/dev/null"], env) : commit;
  }
  if (bases.length === 1) return bases[0]!;
  // A branch that merged others has several; the nearest leaves the fewest commits behind it.
  const distances = await Promise.all(
    bases.slice(0, MAX_BASES).map(async (base) => ({
      base,
      count: Number(await git(worktree, ["rev-list", "--count", `${base}..${commit}`], env)),
    })),
  );
  return distances.reduce((near, next) => (next.count < near.count ? next : near)).base;
}

/** The start of a diff, which may be far larger than what is shown: git is ended once there is enough. */
async function diffStart(worktree: string, args: string[], env: Env): Promise<{ text: string; cut: boolean }> {
  const proc = Bun.spawn(["git", "-C", worktree, "-c", "core.quotePath=false", "diff", ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of proc.stdout) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length <= MAX_DIFF_CHARS) continue;
    proc.kill();
    return { text: text.slice(0, MAX_DIFF_CHARS), cut: true };
  }
  const [error, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(error.trim() || "git diff failed");
  return { text: text.trimEnd(), cut: false };
}

/** `tip` is where the branch is, if the commit would move it forward from there. */
async function changes(push: Push, tip: string | undefined, env: Env): Promise<PushChanges> {
  const { worktree, commit, remote } = push;
  const range = tip ? [`${tip}..${commit}`] : [commit, "--not", `--remotes=${remote}`];
  const [count, subjects, base] = await Promise.all([
    git(worktree, ["rev-list", "--count", ...range], env),
    git(worktree, ["log", "--no-show-signature", "--format=%s", `--max-count=${MAX_SUBJECTS}`, ...range], env),
    tip ?? newBranchBase(push, env),
  ]);
  // No external diff or text conversion: they run programs, and show other than what is sent.
  const diffArgs = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", base, commit];
  const [numstat, diff] = await Promise.all([
    git(worktree, ["diff", "--numstat", ...diffArgs], env),
    diffStart(worktree, diffArgs, env),
  ]);
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of numstat ? numstat.split("\n") : []) {
    const [plus, minus] = line.split("\t");
    files++;
    // "-" for a binary file.
    added += Number(plus) || 0;
    removed += Number(minus) || 0;
  }
  const lines = diff.text.split("\n");
  const cut = diff.cut || lines.length > MAX_DIFF_LINES;
  return {
    commits: subjects ? subjects.split("\n") : [],
    commitCount: Number(count),
    files,
    added,
    removed,
    diff: lines.slice(0, MAX_DIFF_LINES).join("\n"),
    ...(cut ? { diffCut: true } : {}),
  };
}

/** Throws with the reason when the draft must not be pushed now. Call right before pushing. */
export async function checkPush(payload: OutboundActionPayload, env: Env): Promise<void> {
  const push = await resolvePush(payload, env);
  let tip: string | null;
  try {
    tip = await remoteTip(push, env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not check ${push.remote}/${push.branch}: ${reason}`);
  }
  const reason = await refusal(push, tip, env);
  if (reason) throw new Error(reason);
}

async function preview(draft: PendingApproval, env: Env, record: RecordTip): Promise<PushPreview> {
  try {
    const push = await resolvePush(draft.payload, env);
    let tip: string | null;
    let blocked: string | undefined;
    let problem: string | undefined;
    try {
      tip = await remoteTip(push, env);
      if (push.recorded === undefined) await record(draft, tip);
      blocked = await refusal(push, tip, env);
    } catch {
      problem = `Couldn't check ${push.remote}/${push.branch}. Clip checks again before pushing.`;
      // What was last fetched of it.
      const known = await runGit(push.worktree, ["rev-parse", "--verify", `refs/remotes/${push.remote}/${push.branch}`], env);
      tip = known.ok ? known.stdout : null;
    }
    const forward = tip !== null && (await isAncestor(push.worktree, tip, push.commit, env));
    return { changes: await changes(push, forward ? tip! : undefined, env), blocked, problem };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n", 1)[0]! : String(error);
    return { problem: `Couldn't read this push: ${reason}` };
  }
}

/** The previews of the drafted pushes that are waiting, read once and again when asked. */
export class PushPreviews {
  private readonly known = new Map<string, PushPreview>();
  private readonly reading = new Set<string>();

  /** `changed` is told of a draft whose preview is new or different. */
  constructor(
    private readonly env: Env,
    private readonly record: RecordTip,
    private readonly changed: (draft: PendingApproval) => void,
  ) {}

  /** What is known of the draft's push; it is read if nothing is. */
  get(draft: PendingApproval): PushPreview | undefined {
    const known = this.known.get(draft.id);
    if (!known) void this.read(draft);
    return known;
  }

  /** Read it again: the remote may have moved since. What is known stays until then. */
  async read(draft: PendingApproval): Promise<void> {
    if (this.reading.has(draft.id)) return;
    this.reading.add(draft.id);
    try {
      const next = await preview(draft, this.env, this.record);
      if (JSON.stringify(next) === JSON.stringify(this.known.get(draft.id))) return;
      this.known.set(draft.id, next);
      this.changed(draft);
    } finally {
      this.reading.delete(draft.id);
    }
  }

  forget(id: string): void {
    this.known.delete(id);
  }
}
