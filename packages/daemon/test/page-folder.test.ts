/** What the window is told a session gets from its page, and which folder a new session uses. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DurableTask, PageCapture, ServerMessage, TaskFolder } from "@clip/shared";
import { folderReply, placeOf } from "../src/folder.ts";
import { configPath } from "../src/paths.ts";
import { loadPins } from "../src/pins.ts";
import { TaskRuntime } from "../src/runtime.ts";
import { prepareWorkspace } from "../src/workspace.ts";

const TICKET = "https://acme.atlassian.net/browse/PAY-214";
const NEXT_TICKET = "https://acme.atlassian.net/browse/PAY-215";
const OTHER_PROJECT = "https://acme.atlassian.net/browse/OPS-1";
const GUIDE = "https://example.com/guide";

let root: string;
let stateDir: string;
let runtime: TaskRuntime;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clip-page-")));
  stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir);
  // Keeps the checkout scan away from the developer's own repositories.
  fs.writeFileSync(configPath(stateDir), JSON.stringify({ repoRoots: [path.join(root, "repos")] }));
  runtime = new TaskRuntime({ stateDir });
});

afterEach(() => {
  runtime.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

function checkout(name: string): string {
  const dir = path.join(root, "repos", name);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`);
  return dir;
}

const invoke = (url: string, extra: { text?: string; selection?: string } = {}) =>
  runtime.invoke(crypto.randomUUID(), { url, ...extra });

function folder(taskId: string, chosen?: string | null): TaskFolder | undefined {
  const reply = folderReply(runtime, { type: "task_folder", taskId, path: chosen });
  return (reply as Extract<ServerMessage, { type: "task_folder" }>).folder;
}

/** What a message on the task gives the agent, in a new session or in the one that works in `cwd`. */
async function prepare(task: DurableTask, cwd?: string) {
  const stored = runtime.store.getTask(task.taskId)!;
  const snapshot = runtime.snapshotOf(stored);
  return prepareWorkspace({
    stateDir,
    store: runtime.store,
    task: stored,
    snapshot,
    cwd,
    keepContext: !(snapshot.text || snapshot.selection || snapshot.structured),
    shellEnv: { PATH: process.env.PATH!, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

/** Browser companions that answer each request with what `capture` gives for their profile. */
function browsers(capture: Record<string, Omit<PageCapture, "url"> | undefined>): void {
  for (const [profile, page] of Object.entries(capture)) {
    const sink = (message: ServerMessage): void => {
      if (message.type !== "capture_request") return;
      queueMicrotask(() =>
        runtime.companions.resolve(sink, message.requestId, page && { url: message.url, ...page }),
      );
    };
    runtime.companions.register(sink, profile);
  }
}

describe("what a session gets from its page", () => {
  test("says why only the address was read, as far as the daemon can tell", async () => {
    expect((await invoke(TICKET)).read).toMatchObject({ state: "url-only", missing: "no-extension" });
    browsers({ work: undefined });
    expect((await invoke(TICKET)).read).toMatchObject({ state: "url-only", missing: "no-reply" });
  });

  test("a site the extension may not read, and one that gave no text, are told apart", async () => {
    browsers({ work: { accessState: "denied", coverage: "url-only" } });
    expect((await invoke(TICKET)).read).toMatchObject({ state: "url-only", url: TICKET, missing: "not-allowed" });

    runtime.shutdown();
    runtime = new TaskRuntime({ stateDir });
    browsers({ work: { accessState: "authorized", coverage: "url-only" } });
    expect((await invoke(TICKET)).read).toMatchObject({ state: "url-only", missing: "no-text" });
  });

  test("states the text, the selection and partial coverage with its reason", async () => {
    const full = await invoke(GUIDE, { text: "0123456789", selection: "two\n  words" });
    expect(full.read).toMatchObject({ state: "partial", chars: 10, selection: "two words" });
    expect(full.read!.note).toBeString();
    expect(full.read!.missing).toBeUndefined();

    expect((await invoke(TICKET, { selection: "only this" })).read).toMatchObject({
      state: "selection-only",
      selection: "only this",
    });
    expect((await runtime.invoke("no-page", {})).read).toMatchObject({ state: "nothing" });
  });

  test("an earlier read that a session kept is a saved copy, not a fresh one", async () => {
    const first = await invoke(TICKET, { text: "Retry failed payments" });
    // Nothing was sent yet, so a later read without text has nothing to fall back on.
    expect((await invoke(TICKET)).read).toMatchObject({ state: "url-only" });

    await invoke(TICKET, { text: "Retry failed payments" });
    await prepare(first.task);
    expect((await invoke(TICKET)).read).toMatchObject({ state: "saved", chars: 21, missing: "no-extension" });

    // Opened from the menu bar: the page is not read again.
    const opened = await runtime.invoke("menu", { taskId: first.task.taskId });
    expect(opened.read).toMatchObject({ state: "saved", chars: 21 });
  });

  test("a removed page gives nothing and offers no folder", async () => {
    const repo = checkout("billing");
    const { task } = await invoke(TICKET, { text: "secret" });
    await prepare(task);
    runtime.revokeSource(task.scopedKey);

    const again = await invoke(TICKET, { text: "secret" });
    expect(again.read).toEqual({ state: "nothing", readAt: again.read!.readAt });
    expect((await runtime.invoke("menu", { taskId: task.taskId })).read!.state).toBe("nothing");
    expect(folder(task.taskId, repo)).toBeUndefined();
    expect(loadPins(stateDir)).toEqual({});
  });

  test("each choice of an ambiguous page says what its own profile read", async () => {
    browsers({
      work: { accessState: "authorized", coverage: "full", text: "Signed in" },
      home: { accessState: "denied", coverage: "url-only" },
    });
    const result = await invoke(GUIDE);
    expect(result.bindingStatus).toBe("ambiguous");
    expect(result.candidates!.map((c) => [c.read!.state, c.read!.missing])).toEqual([
      ["full", undefined],
      ["url-only", "not-allowed"],
    ]);
  });
});

describe("the folder of a new session", () => {
  test("a page without a repository has none until the user picks one, which the side panel sees", async () => {
    const billing = checkout("billing");
    const { task } = await invoke(TICKET);
    expect(folder(task.taskId)).toEqual({});

    expect(folder(task.taskId, billing)).toEqual({ path: billing, chosen: true });
    expect(loadPins(stateDir)).toEqual({ [task.scopedKey]: billing });
    expect((await prepare(task)).cwd).toBe(billing);
  });

  test("the last choice is offered on the next page of the same project, and not applied", async () => {
    const billing = checkout("billing");
    folder((await invoke(TICKET)).task.taskId, billing);

    const next = (await invoke(NEXT_TICKET)).task;
    expect(folder(next.taskId)).toEqual({ suggestion: billing });
    expect((await prepare(next)).repoRoot).toBeUndefined();
    expect(folder((await invoke(OTHER_PROJECT)).task.taskId)).toEqual({});
  });

  test("dropping a choice goes back to no repository, also after a session used it", async () => {
    const billing = checkout("billing");
    const { task } = await invoke(TICKET);
    folder(task.taskId, billing);
    await prepare(task);

    expect(folder(task.taskId, null)).toMatchObject({ path: undefined });
    expect((await prepare(task)).repoRoot).toBeUndefined();
  });

  test("an existing session keeps its folder and repository when another is chosen", async () => {
    const billing = checkout("billing");
    const web = checkout("web");
    const { task } = await invoke(TICKET);
    const before = await prepare(task);
    folder(task.taskId, billing);
    const inBilling = await prepare(task);
    folder(task.taskId, web);

    const own = await prepare(task, before.cwd);
    expect(own.cwd).toBe(before.cwd);
    expect(own.env.CLIP_REPO_ROOT).toBeUndefined();
    const kept = await prepare(task, inBilling.cwd);
    expect([kept.cwd, kept.env.CLIP_REPO_ROOT]).toEqual([billing, billing]);
  });

  test("a chosen folder that is gone is said to be gone, and no session starts elsewhere", async () => {
    const billing = checkout("billing");
    const web = checkout("web");
    folder((await invoke(TICKET)).task.taskId, web);
    const { task } = await invoke(NEXT_TICKET);
    folder(task.taskId, billing);
    fs.rmSync(billing, { recursive: true });

    expect(folder(task.taskId)).toEqual({ path: billing, gone: true, chosen: true, suggestion: web });
    await expect(prepare(task)).rejects.toThrow("is gone");
  });

  test("a choice for a page applies to that page after another one is in front", async () => {
    const billing = checkout("billing");
    const picked = (await invoke(TICKET)).task;
    const front = (await invoke(GUIDE)).task;

    folder(picked.taskId, billing);

    expect(folder(front.taskId)!.path).toBeUndefined();
    expect(folder(picked.taskId)!.path).toBe(billing);
  });

  test("a matched checkout is used, can be replaced, and is what dropping the choice returns to", async () => {
    const matched = checkout("billing");
    const other = checkout("web");
    const { task } = await invoke("https://github.com/acme/billing/issues/7");

    expect(folder(task.taskId)).toEqual({ path: matched, automatic: matched });
    expect(folder(task.taskId, other)).toEqual({ path: other, chosen: true, automatic: matched });
    expect(folder(task.taskId, null)).toEqual({ path: matched, automatic: matched });
  });

  test("the choices list every checkout, with what was chosen for this place first", async () => {
    const billing = checkout("billing");
    const web = checkout("web");
    const { task } = await invoke(TICKET);
    folder(task.taskId, billing);
    folder((await invoke(GUIDE)).task.taskId, web);

    const reply = folderReply(runtime, { type: "task_folder", taskId: task.taskId, list: true });
    expect(reply).toMatchObject({
      recent: [billing, web],
      checkouts: [{ name: "billing" }, { name: "web" }],
    });
  });

  test("places are projects, workspaces and sites", () => {
    expect(placeOf(TICKET)).toBe(placeOf(NEXT_TICKET));
    expect(placeOf(OTHER_PROJECT)).not.toBe(placeOf(TICKET)!);
    expect(placeOf("https://acme.atlassian.net/wiki/spaces/ENG/pages/1/A")).toBe("acme.atlassian.net/ENG");
    expect(placeOf("https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=123456")).toBe("acme.atlassian.net");
    expect(placeOf("https://wiki.acme.com/display/ENG/Runbook?pageId=99999")).toBe("wiki.acme.com/ENG");
    expect(placeOf("https://www.notion.so/acme/Plan-0123456789abcdef0123456789abcdef")).toBe("www.notion.so/acme");
    expect(placeOf("https://app.slack.com/client/T1/C2")).toBe("app.slack.com/C2");
    expect(placeOf(GUIDE)).toBe("example.com");
    expect(placeOf("chrome://newtab")).toBeUndefined();
  });
});
