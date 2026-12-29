/**
 * The folder a page's sessions run in. The user's choice is a pin, which the side panel reads too.
 * What was chosen lately is offered for other pages from the same place, and never applied by itself.
 */
import fs from "node:fs";
import path from "node:path";
import {
  parseArtifact,
  type ClientMessage,
  type DurableTask,
  type RepoRef,
  type ServerMessage,
  type SessionFolder,
  type TaskFolder,
} from "@clip/shared";
import { ensureDir, worktreesDir, writeFileAtomic } from "./paths.ts";
import { loadPins, setPinnedRepo } from "./pins.ts";
import { listLocalRepos, matchLocalRepo } from "./repo-match.ts";
import type { TaskRuntime } from "./runtime.ts";

/** In the state directory, newest first. */
const CHOICES_FILE = "recent-repos.json";
const MAX_REMEMBERED = 20;
const MAX_OFFERED = 3;

interface Choice {
  place: string;
  path: string;
}

/**
 * The checkout a new session on the task's page uses, whether or not it still exists. `key` is the one
 * the task is about to have.
 */
export function repoRootFor(
  stateDir: string,
  task: DurableTask,
  repo: RepoRef | undefined,
  key = task.scopedKey,
): string | undefined {
  const pins = loadPins(stateDir);
  return pins[key] ?? pins[task.scopedKey] ?? (repo ? matchLocalRepo(repo, stateDir) : undefined) ?? task.repoRoot;
}

/** The checkout a worktree belongs to: its `.git` file points at `<checkout>/.git/worktrees/<id>`. */
function primaryCheckout(worktree: string): string | undefined {
  try {
    const gitDir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(worktree, ".git"), "utf8"))?.[1];
    return gitDir ? path.resolve(worktree, gitDir.trim(), "..", "..", "..") : undefined;
  } catch {
    return undefined;
  }
}

/** How an existing session's folder is named to the user. */
export function sessionFolder(stateDir: string, cwd: string): SessionFolder {
  const parent = path.dirname(cwd);
  // Clip's own folders hold no repository.
  if (parent === path.join(stateDir, "workspaces")) return {};
  if (parent !== worktreesDir(stateDir)) return { path: cwd };
  return { path: primaryCheckout(cwd) ?? cwd, worktree: true };
}

/** A Confluence page's space key, when its URL has one. */
function confluenceSpace(segments: string[]): string | undefined {
  const i = segments.indexOf("spaces");
  if (i >= 0) return segments[i + 1];
  return segments[0] === "display" ? segments[1] : undefined;
}

/** Where a page is from: the project, workspace, channel or site whose pages tend to share a checkout. */
export function placeOf(url: string | undefined): string | undefined {
  const artifact = parseArtifact(url);
  if (!artifact.url) return undefined;
  const { host, pathname } = new URL(artifact.url);
  const segments = pathname.split("/").filter(Boolean);
  const { kind, repo, externalId = "" } = artifact;
  const within = repo
    ? `${repo.owner}/${repo.repo}`
    : kind === "jira"
      ? externalId.split("-")[0]
      : kind === "slack"
        ? externalId.split("/")[0]
        : kind === "confluence"
          ? confluenceSpace(segments)
          : kind !== "figma" && segments.length > 1
            ? (confluenceSpace(segments) ?? (segments[0] === "wiki" ? undefined : segments[0]))
            : undefined;
  return within ? `${host}/${within}` : host;
}

function loadChoices(stateDir: string): Choice[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(stateDir, CHOICES_FILE), "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Choice => typeof item?.place === "string" && typeof item?.path === "string",
    );
  } catch {
    return [];
  }
}

function isFolder(dir: string): boolean {
  return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Folders chosen lately that still exist, those for pages from the same place first. */
export function recentFolders(stateDir: string, url: string | undefined): string[] {
  const place = placeOf(url);
  const choices = loadChoices(stateDir);
  const ordered = [...choices.filter((c) => c.place === place), ...choices.filter((c) => c.place !== place)];
  return [...new Set(ordered.map((c) => c.path))].filter(isFolder).slice(0, MAX_OFFERED);
}

export function taskFolder(stateDir: string, task: DurableTask, repo: RepoRef | undefined): TaskFolder {
  const chosen = loadPins(stateDir)[task.scopedKey] !== undefined;
  const root = repoRootFor(stateDir, task, repo);
  const gone = root !== undefined && !isFolder(root);
  const place = placeOf(task.returnUrl);
  return {
    path: root,
    gone: gone || undefined,
    chosen: chosen || undefined,
    automatic: repo ? matchLocalRepo(repo, stateDir) : undefined,
    suggestion:
      root === undefined || gone
        ? loadChoices(stateDir).find((c) => c.place === place && c.path !== root && isFolder(c.path))?.path
        : undefined,
  };
}

/** Pin a folder for the task's page, or drop the pin. New sessions only: a session keeps its folder. */
export function chooseFolder(runtime: TaskRuntime, task: DurableTask, chosen: string | null): void {
  const { stateDir, store } = runtime;
  setPinnedRepo(stateDir, task.scopedKey, chosen);
  // What an earlier session used must not stand in for a choice that was dropped or replaced.
  if (task.repoRoot !== undefined) {
    task.repoRoot = undefined;
    store.upsertTask(task);
  }
  const place = placeOf(task.returnUrl);
  if (chosen === null || !place) return;
  const resolved = path.resolve(chosen);
  const rest = loadChoices(stateDir).filter((c) => c.place !== place || c.path !== resolved);
  ensureDir(stateDir);
  const choices = [{ place, path: resolved }, ...rest].slice(0, MAX_REMEMBERED);
  writeFileAtomic(path.join(stateDir, CHOICES_FILE), JSON.stringify(choices));
}

/** Answer a `task_folder` request, choosing first when it names a folder. */
export function folderReply(
  runtime: TaskRuntime,
  { taskId, path: chosen, list }: Extract<ClientMessage, { type: "task_folder" }>,
): ServerMessage {
  const { stateDir, store } = runtime;
  const task = store.getTask(taskId);
  if (!task) throw new Error("That page is no longer known to Clip. Open Clip again on it.");
  // A removed page's repository is not looked at.
  if (store.revocations()([task.scopedKey])) return { type: "task_folder", taskId };
  if (chosen !== undefined) chooseFolder(runtime, task, chosen);
  const folder = taskFolder(stateDir, task, runtime.snapshotOf(task).artifact.repo);
  if (!list) return { type: "task_folder", taskId, folder };
  return {
    type: "task_folder",
    taskId,
    folder,
    checkouts: listLocalRepos(stateDir),
    recent: recentFolders(stateDir, task.returnUrl),
  };
}
