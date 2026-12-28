import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  keyToSessionId,
  parseScopedArtifact,
  type ChangeEntry,
  type DurableTask,
  type ServerMessage,
  type SourceSnapshot,
} from "@clip/shared";
import { enqueueApproval, loadApprovals, taskApprovalKey } from "../src/approvals.ts";
import { startDaemon } from "../src/daemon.ts";
import { appendMemoryEntry, ensureArtifactMemory, memoryEntryIds, recordVisitAndComputeDelta } from "../src/memory.ts";
import { configPath, memoryMarkdownPath, memoryViewPath, socketPath, workspaceDir } from "../src/paths.ts";
import { setPinnedRepo } from "../src/pins.ts";
import { TaskRuntime } from "../src/runtime.ts";
import { SessionManager } from "../src/sessions.ts";
import type { SourceCaptureInput } from "../src/sources/index.ts";
import { prepareWorkspace, type Workspace } from "../src/workspace.ts";
import { linkArtifactToWorkstream } from "../src/workstreams.ts";

const CLI = path.join(import.meta.dir, "../src/cli.ts");
const savedSkip = process.env.CLIP_SKIP_SHELL_ENV;

let root: string;
let stateDir: string;
let runtime: TaskRuntime;

const openRuntime = (): TaskRuntime => new TaskRuntime({ stateDir });

function restart(): void {
  runtime.shutdown();
  runtime = openRuntime();
}

const open = async (page: SourceCaptureInput) => runtime.invoke("inv", page);

/** What a message on this task gives the agent, built the way a conversation builds it. */
async function send(task: DurableTask, capture?: SourceSnapshot): Promise<Workspace> {
  const stored = runtime.store.getTask(task.taskId)!;
  const snapshot = capture ?? runtime.getTaskSnapshot(task.taskId)!.snapshot;
  runtime.acceptSnapshot(stored, snapshot);
  stored.objective ??= "Go on";
  runtime.store.upsertTask(stored);
  const shellEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" };
  return prepareWorkspace({ stateDir, store: runtime.store, task: stored, snapshot, shellEnv });
}

const sent = async (task: DurableTask): Promise<string> => (await send(task)).context.text;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clip-rt-")));
  stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir);
  // Keeps checkout matching away from the developer's own repositories.
  fs.writeFileSync(
    configPath(stateDir),
    JSON.stringify({ harness: "pi", repoRoots: [path.join(root, "repos")] }),
  );
  process.env.CLIP_SKIP_SHELL_ENV = "1";
  runtime = openRuntime();
});

afterEach(() => {
  runtime.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
  if (savedSkip === undefined) delete process.env.CLIP_SKIP_SHELL_ENV;
  else process.env.CLIP_SKIP_SHELL_ENV = savedSkip;
});

const PAGE_ID = "0123456789abcdef0123456789abcdef";
const BLOCK_A = "a".repeat(32);
const BLOCK_B = "b".repeat(32);

const notion = (offline: string, extra: SourceCaptureInput = {}): SourceCaptureInput => ({
  url: `https://www.notion.so/acme/Downloads-Spec-${PAGE_ID}`,
  title: "Downloads Spec | Notion",
  structured: { sections: [{ id: BLOCK_A, heading: "Offline", text: offline }, { id: BLOCK_B, heading: "Billing", text: "Monthly" }] },
  ...extra,
});

const jira = (criteria: string[], host = "acme.atlassian.net"): SourceCaptureInput => ({
  url: `https://${host}/browse/APP-7`,
  title: "[APP-7] Downloads - Jira",
  structured: { status: "In Progress", acceptanceCriteria: criteria },
});

interface SourceCase {
  name: string;
  first: SourceCaptureInput;
  /** The same item after an edit, reached through another URL where the source has one. */
  later: SourceCaptureInput;
  other: SourceCaptureInput;
  /** Text only the capture contains, which must reach the agent. */
  evidence: string;
  change: ChangeEntry["kind"];
  suggestion: RegExp;
}

const SOURCES: SourceCase[] = [
  {
    name: "Notion",
    first: notion("Offline is optional"),
    later: { ...notion("Offline is required"), url: `https://www.notion.so/Renamed-Spec-${PAGE_ID}`, title: "Renamed Spec | Notion" },
    other: { url: `https://www.notion.so/acme/Downloads-Spec-${"f".repeat(32)}`, title: "Downloads Spec | Notion" },
    evidence: "Offline is optional",
    change: "section-edited",
    suggestion: /Notion section/,
  },
  {
    name: "Jira",
    first: { ...jira(["Downloads resume"]), url: "https://acme.atlassian.net/jira/software/projects/APP/boards/1?selectedIssue=APP-7" },
    later: jira(["Downloads resume", "Works offline"]),
    other: { url: "https://acme.atlassian.net/browse/APP-8", title: "[APP-8] Downloads - Jira" },
    evidence: "Downloads resume",
    change: "criteria-changed",
    suggestion: /acceptance criteria/,
  },
  {
    name: "Slack",
    first: {
      url: "https://app.slack.com/client/T01/C0AAAA111/thread/C0AAAA111-1700000000.123456",
      structured: { replies: [{ id: "1", author: "ana", text: "Ship Friday" }] },
    },
    later: {
      url: "https://acme.slack.com/archives/C0AAAA111/p1700000099000000?thread_ts=1700000000.123456&cid=C0AAAA111",
      structured: { replies: [{ id: "1", author: "ana", text: "Ship Friday" }, { id: "2", author: "bo", text: "Moved to Monday" }] },
    },
    other: { url: "https://acme.slack.com/archives/C0AAAA111/p1700000500000000" },
    evidence: "Ship Friday",
    change: "replies-added",
    suggestion: /new reply/,
  },
  {
    name: "Confluence",
    first: {
      url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/1020304050/Retention",
      revision: "4",
      structured: { sections: [{ heading: "Policy", text: "Keep 30 days" }] },
    },
    later: {
      url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/1020304050/Data+Retention",
      revision: "5",
      structured: { sections: [{ heading: "Policy", text: "Keep 90 days" }] },
    },
    other: { url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/999/Retention" },
    evidence: "Keep 30 days",
    change: "section-edited",
    suggestion: /Confluence section/,
  },
  {
    name: "GitHub",
    first: {
      url: "https://github.com/acme/web/pull/42",
      revision: "1".repeat(40),
      structured: { commits: [{ sha: "1".repeat(40), message: "Add downloads" }] },
    },
    later: {
      url: "https://github.com/acme/web/pull/42/files",
      revision: "2".repeat(40),
      structured: { commits: [{ sha: "1".repeat(40), message: "Add downloads" }, { sha: "2".repeat(40), message: "Retry" }] },
    },
    other: { url: "https://github.com/acme/web/pull/43" },
    evidence: "Add downloads",
    change: "commits-added",
    suggestion: /new commit/,
  },
  {
    name: "Figma",
    first: {
      url: "https://www.figma.com/design/AbCdEf123/App?node-id=1-2",
      structured: { node: { id: "1-2", name: "Button", properties: { fill: "#112233" } } },
    },
    later: {
      url: "https://www.figma.com/file/AbCdEf123/App-v2?node-id=1:2&t=xyz",
      structured: { node: { id: "1-2", name: "Button", properties: { fill: "#445566" } } },
    },
    other: { url: "https://www.figma.com/design/AbCdEf123/App?node-id=9-9" },
    evidence: "#112233",
    change: "node-changed",
    suggestion: /design changes/,
  },
  {
    name: "Other websites",
    first: { url: "https://docs.example.com/guide?version=2&utm_source=mail", text: "Limit is 10 requests", coverage: "full" },
    later: { url: "https://docs.example.com/guide?utm_campaign=x&version=2", text: "Limit is 50 requests", coverage: "full" },
    other: { url: "https://docs.example.com/guide?version=3" },
    evidence: "Limit is 10 requests",
    change: "content-changed",
    suggestion: /Compare what changed/,
  },
];

describe.each(SOURCES)("$name", (source) => {
  test("returns to the same task with its decision and the change after a restart", async () => {
    const { task } = await open(source.first);
    expect(await sent(task)).toContain(source.evidence);
    runtime.recordDecision(task.taskId, { text: "Go with the first option", status: "confirmed" });

    restart();
    const back = await open(source.later);
    expect(back.bindingStatus).toBe("bound");
    expect(back.task.taskId).toBe(task.taskId);
    expect(back.task.decisions.map((d) => [d.text, d.status])).toEqual([["Go with the first option", "confirmed"]]);
    expect(back.pendingChanges.map((c) => c.kind)).toContain(source.change);
    expect(back.suggestions.map((s) => s.label).join("\n")).toMatch(source.suggestion);

    // Looking is not reviewing.
    expect((await open(source.later)).pendingChanges.length).toBe(back.pendingChanges.length);
    runtime.acknowledgeChanges(task.taskId);
    expect((await open(source.later)).pendingChanges).toEqual([]);

    expect((await open(source.other)).task.taskId).not.toBe(task.taskId);

    expect(await sent(task)).toContain("[confirmed by the user] Go with the first option");
  });

  test("what was saved by hand is found again after a restart", async () => {
    const { task } = await open(source.first);
    runtime.recordDecision(task.taskId, { text: "Saved by hand", status: "confirmed" });
    restart();
    expect((await open(source.later)).suggestions.length).toBeGreaterThan(0);
    expect(runtime.searchRecall("saved hand").map((h) => h.excerpt)).toContain("Saved by hand");
  });

  test("does not report unseen content as removed", async () => {
    await open({ ...source.first, coverage: "full" });
    const urlOnly = await open({ url: source.first.url, title: source.first.title });
    expect(urlOnly.pendingChanges).toEqual([]);
    expect(urlOnly.coverage).toBe("url-only");
    const denied = await open({ url: source.first.url, title: source.first.title, accessState: "denied" });
    expect(denied.pendingChanges).toEqual([]);
    expect(denied.coverage).toBe("unavailable");
  });
});

describe("pull requests and drafts", () => {
  const prA: SourceCaptureInput = { url: "https://github.com/acme/web/pull/1", structured: { description: "ALPHA-SECRET" } };
  const prB: SourceCaptureInput = { url: "https://github.com/acme/web/pull/2", structured: { description: "BETA" } };
  const draft = { summary: "Comment", kind: "pr-comment" as const, payload: { body: "Hi" } };

  test("one PR's content is not in what another is told", async () => {
    const a = await open(prA);
    const b = await open(prB);
    expect(await sent(a.task)).toContain("ALPHA-SECRET");
    expect(await sent(b.task)).not.toContain("ALPHA-SECRET");
  });

  test("drafts saved while Clip was not running are announced at the next start", async () => {
    const { task } = await open(prA);
    runtime.shutdown();
    const key = taskApprovalKey(task.taskId);
    const item = enqueueApproval(stateDir, { ...draft, key, taskId: task.taskId });
    runtime = openRuntime();
    const status = runtime.getMenuStatus();
    expect(status.needsInput.map((n) => n.approvals.map((approval) => approval.id))).toEqual([[item.id]]);
    expect(status.notifications.map((n) => [n.kind, n.taskId])).toEqual([["approval", task.taskId]]);
    expect(runtime.openNotification(status.notifications[0]!.id).task.taskId).toBe(task.taskId);
  });

  test("a PR task reopened from the menu after a restart still knows its PR", async () => {
    const { task } = await open(prA);
    restart();
    const reopened = await runtime.invoke("menu", { taskId: task.taskId });
    expect((await send(task, reopened.snapshot)).env.CLIP_PR_NUMBER).toBe("1");
  });

  test("a task's drafts stay out of the page's side panel", async () => {
    const { task } = await open(prA);
    const key = taskApprovalKey(task.taskId);
    const item = enqueueApproval(stateDir, { ...draft, key, taskId: task.taskId });
    runtime.announceApprovals(key);
    expect(loadApprovals(stateDir, task.artifactKey)).toEqual([]);
    expect(runtime.getMenuStatus().needsInput.map((n) => n.approvals[0]?.id)).toEqual([item.id]);
  });
});

describe("identity", () => {
  test("two passages of one page are separate questions, recoverable after a restart", async () => {
    const billing = { selection: "Monthly", focus: { kind: "block" as const, id: BLOCK_B } };
    const offline = { selection: "Optional", focus: { kind: "block" as const, id: BLOCK_A } };
    const first = await open(notion("Optional", offline));
    const second = await open(notion("Optional", billing));
    expect(second.task.taskId).not.toBe(first.task.taskId);

    restart();
    expect((await open(notion("Optional", billing))).task.taskId).toBe(second.task.taskId);
    expect((await open(notion("Optional", offline))).task.taskId).toBe(first.task.taskId);
  });

  test("the same Jira key on two sites shares neither task nor memory file", async () => {
    const acme = (await open(jira(["A"]))).task;
    const globex = (await open(jira(["B"], "globex.atlassian.net"))).task;
    expect(globex.taskId).not.toBe(acme.taskId);
    runtime.recordDecision(acme.taskId, { text: "Acme only", status: "confirmed" });
    expect(globex.memoryId).not.toBe(acme.memoryId);
    expect(fs.existsSync(memoryMarkdownPath(globex.memoryId!, stateDir))).toBe(false);
    expect(runtime.previewBrief(globex.taskId)).not.toContain("Acme only");
  });

  test("an unknown Chrome profile asks, and choosing history from a known one adopts it", async () => {
    const page = notion("Optional");
    const { task } = await open(page);
    runtime.recordDecision(task.taskId, { text: "Before the companion", status: "confirmed" });
    const known = await open({ ...page, scope: { profile: "work" } });
    expect(known.bindingStatus).toBe("ambiguous");
    expect(known.candidates!.map((c) => c.task.taskId)).toEqual([task.taskId, known.task.taskId]);
    await send(task, known.snapshot);

    const settled = await open({ ...page, scope: { profile: "work" } });
    expect([settled.bindingStatus, settled.task.taskId]).toEqual(["bound", task.taskId]);
    // Another profile must not be offered work's history.
    const personal = await open({ ...page, scope: { profile: "personal" } });
    expect(personal.candidates).toBeUndefined();
    expect(personal.task.taskId).not.toBe(task.taskId);
  });

  test("content captured in one Chrome profile cannot be sent to another profile's task", async () => {
    const work = await open({ ...notion("Work text"), scope: { profile: "work" } });
    const personal = await open({ ...notion("Personal text"), scope: { profile: "personal" } });
    await expect(send(personal.task, work.snapshot)).rejects.toThrow(/does not belong/);
  });

  test("the side panel and a task share memory for one Jira site and not for another", async () => {
    const { task } = await open(jira(["A"]));
    const panels = new SessionManager(stateDir, undefined, { testOnlyUnrestricted: true });
    const visit = (host: string) => {
      const url = `https://${host}/browse/APP-7`;
      const artifact = parseScopedArtifact(url, "APP-7");
      const key = artifact.scopedKey!;
      panels.updateContext(key, { ...artifact, key }, { url, title: "APP-7", text: `Text on ${host}`, capturedAt: 1 });
      return key;
    };
    visit("acme.atlassian.net");
    visit("globex.atlassian.net");
    const context = fs.readFileSync(path.join(stateDir, "artifacts", task.memoryId!, "context.md"), "utf8");
    expect(context).toContain("Text on acme.atlassian.net");
    expect(context).not.toContain("globex");

    // A revoked page cannot come back through its side panel.
    panels.access = () => runtime.store.access();
    runtime.revokeSource(task.scopedKey);
    const key = visit("acme.atlassian.net");
    expect(fs.existsSync(path.join(stateDir, "artifacts", task.memoryId!, "context.md"))).toBe(false);
    await expect(panels.attach(() => {}, { key, cols: 80, rows: 24 })).rejects.toThrow(/removed Clip's access/);
  });

  test("data saved by an earlier version is still found under the new keys", async () => {
    const url = "https://docs.example.com/guide?version=2";
    const oldKey = "page:docs.example.com/guide";
    const oldId = "clip-page-docs.example.com-guide";
    recordVisitAndComputeDelta(stateDir, oldId, { key: oldKey, context: { url, title: "Guide", capturedAt: 1 } });
    ensureArtifactMemory(stateDir, oldId, oldKey, "Guide");
    const checkout = path.join(root, "guide");
    fs.mkdirSync(checkout);
    setPinnedRepo(stateDir, oldKey, checkout);

    appendMemoryEntry(memoryMarkdownPath(oldId, stateDir), "notes", "From the old version");

    // Neither the page without a query nor another version may take it.
    for (const other of ["https://docs.example.com/guide", "https://docs.example.com/guide?version=3"]) {
      const { task } = await open({ url: other });
      expect(fs.existsSync(memoryMarkdownPath(task.memoryId!, stateDir))).toBe(false);
    }
    const { task } = await open({ url });
    const workspace = await send(task);
    expect(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8")).toContain("From the old version");
    expect(workspace.cwd).toBe(checkout);
    expect(fs.readFileSync(memoryMarkdownPath(oldId, stateDir), "utf8")).toContain("From the old version");
  });

  test("secrets in a generic page address are not stored", async () => {
    await open({ url: "https://example.com/doc?id=7&access_token=hunter2" });
    expect(JSON.stringify(runtime.store.listTasks())).not.toContain("hunter2");
  });
});

describe("linked sources", () => {
  async function decideWithJira() {
    await open(jira(["Downloads resume", "MARKER-9F2"]));
    const { task } = await open(notion("Optional"));
    await send(task);
    runtime.recordMemory(task.taskId, {
      kind: "decision",
      text: "Offline support is optional",
      evidenceUrl: "https://acme.atlassian.net/browse/APP-7",
    });
    const proposed = runtime.store.getTask(task.taskId)!.decisions[0]!;
    expect(proposed.status).toBe("proposed");
    runtime.decideDecision(task.taskId, proposed.id, "accept");
    return { task, decisionId: proposed.id };
  }

  test("a changed criterion reopens the question and keeps the user's decision", async () => {
    const { task, decisionId } = await decideWithJira();
    expect((await open(notion("Optional"))).discrepancies).toEqual([]);
    await open(jira(["Downloads resume", "Works offline"]));

    restart();
    const back = await open(notion("Optional"));
    expect(back.discrepancies).toHaveLength(1);
    expect(back.discrepancies[0]).toMatchObject({
      decisionText: "Offline support is optional",
      previousExcerpt: "Downloads resume\nMARKER-9F2",
      currentExcerpt: "Downloads resume\nWorks offline",
      linkedSourceUrl: "https://acme.atlassian.net/browse/APP-7",
    });
    expect(back.suggestions[0]!.label).toBe("Recheck scope");
    expect(back.task.decisions[0]!.status).toBe("confirmed");

    const amended = runtime.decideDecision(task.taskId, decisionId, "amend", "Offline support is required");
    expect(amended.decisions.map((d) => [d.text, d.status])).toEqual([
      ["Offline support is optional", "superseded"],
      ["Offline support is required", "confirmed"],
    ]);
    expect((await open(notion("Optional"))).discrepancies).toEqual([]);
    const memory = fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8");
    expect(memory).toContain("Offline support is optional (superseded)");
    expect(memory).toContain("Offline support is required");
  });

  test("revoked content is absent from every later input, and returns with access", async () => {
    const { task } = await decideWithJira();
    runtime.recordDecision(task.taskId, { text: "Unrelated: use pagination", status: "confirmed" });
    expect(await sent(task)).toContain("MARKER-9F2");

    runtime.revokeSource("jira:APP-7");
    restart();
    const memoryFile = memoryViewPath(task.memoryId!, stateDir);
    expect(fs.readFileSync(memoryFile, "utf8")).not.toContain("Offline support is optional");
    // The user's own file is never edited behind their back.
    expect(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8")).toContain("Offline support is optional");
    const after = await sent(task);
    expect(after).not.toContain("MARKER-9F2");
    expect(after).not.toContain("Offline support is optional");
    expect(after).toContain("use pagination");
    expect(runtime.store.getTask(task.taskId)!.sessionTainted).toBe(true);
    expect(runtime.searchRecall("offline optional", task.taskId)).toEqual([]);

    runtime.restoreSource("jira:APP-7");
    expect(fs.readFileSync(memoryFile, "utf8")).toContain("Offline support is optional");
    expect(runtime.searchRecall("offline optional", task.taskId).length).toBeGreaterThan(0);
  });

  test("revoking a page withholds its own history, captures, memory and suggestions", async () => {
    const page = notion("SECRET-77", { selection: "SECRET-77", focus: { kind: "block", id: BLOCK_A } });
    const { task } = await open(page);
    await send(task);
    runtime.recordDecision(task.taskId, { text: "Decided on\n  SECRET-77", status: "confirmed" });
    runtime.revokeSource(task.scopedKey);

    const back = await open(page);
    expect(back.task.taskId).toBe(task.taskId);
    expect(JSON.stringify([back.suggestions, back.snapshot, back.pendingChanges])).not.toContain("SECRET-77");
    expect(await sent(task)).not.toContain("SECRET-77");
    const taskFiles = path.join(stateDir, "artifacts", keyToSessionId(task.taskId));
    for (const name of fs.readdirSync(taskFiles)) {
      const content = fs.readFileSync(path.join(taskFiles, name), "utf8");
      expect(content).not.toContain("SECRET-77");
      expect(content).not.toContain("Downloads Spec");
    }
    const memoryFile = memoryViewPath(task.memoryId!, stateDir);
    expect(fs.existsSync(memoryFile)).toBe(false);
    expect(runtime.searchRecall("secret")).toEqual([]);

    // A profile that opens the page for the first time later is covered too.
    const later = await open({ ...page, scope: { profile: "new" } });
    expect(later.snapshot!.accessState).toBe("revoked");

    runtime.restoreSource(task.scopedKey);
    expect(fs.readFileSync(memoryFile, "utf8")).toContain("Decided on SECRET-77");
  });

  test("removing access deletes the page text the terminal overlay left in the task's folder", async () => {
    const revoked = (await open(jira(["A"]))).task;
    const kept = (await open(notion("Optional"))).task;
    const left = [revoked, kept].map((task) => {
      const folder = workspaceDir(keyToSessionId(task.taskId), stateDir);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, "context.md");
      fs.writeFileSync(file, "Page text");
      return file;
    });
    runtime.revokeSource(revoked.scopedKey);
    expect(left.map((file) => fs.existsSync(file))).toEqual([false, true]);
  });

  test("what an agent saves with the CLI keeps the sources it had seen, and removing one hides it", async () => {
    runtime.shutdown();
    const daemon = await startDaemon({ stateDir, modelLaunch: { testOnlyUnrestricted: true } });
    if (daemon.alreadyRunning) throw new Error("unexpected daemon");
    runtime = daemon.runtime;
    try {
      const { task } = await open(notion("Optional"));
      const sibling = (await open(jira(["A"]))).task;
      runtime.recordDecision(sibling.taskId, { text: "Ship in May", status: "confirmed" });
      for (const item of [task, sibling]) {
        linkArtifactToWorkstream(
          stateDir,
          { key: item.scopedKey, sessionId: item.memoryId!, label: item.label, kind: item.kind, url: item.returnUrl },
          "Launch",
        );
      }
      const { env } = await send(task);
      // Asynchronous: the daemon that answers runs in this process.
      const clip = async (...args: string[]) => {
        const child = Bun.spawn([process.execPath, CLI, ...args], {
          env: { ...process.env, ...env },
          stdout: "ignore",
          stderr: "pipe",
        });
        const stderr = await new Response(child.stderr).text();
        return { code: await child.exited, stderr };
      };

      expect((await clip("memory", "add", "notes", "Session note")).code).toBe(0);
      expect((await clip("memory", "dismiss", "Dismissed finding", "--reason", "checked")).code).toBe(0);
      expect((await clip("memory", "add", "decisions", "Session decision", "--rationale", "from the ticket")).code).toBe(0);

      const stored = runtime.store.getTask(task.taskId)!;
      const proposal = stored.decisions.find((d) => d.text === "Session decision")!;
      expect(proposal).toMatchObject({ status: "proposed", rationale: "from the ticket" });
      expect(proposal.sources).toContain(sibling.scopedKey);
      runtime.decideDecision(task.taskId, proposal.id, "accept");
      const ids = memoryEntryIds(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8"));
      expect(ids.length).toBe(3);
      for (const id of ids) expect(runtime.store.memoryEntrySources(id)).toContain(sibling.scopedKey);

      const saved = ["Session note", "Dismissed finding", "Session decision"];
      const view = () => fs.readFileSync(memoryViewPath(task.memoryId!, stateDir), "utf8");
      for (const text of saved) expect(view()).toContain(text);
      runtime.revokeSource(sibling.scopedKey);
      for (const text of saved) expect(view()).not.toContain(text);
      runtime.restoreSource(sibling.scopedKey);
      for (const text of saved) expect(view()).toContain(text);

      runtime.revokeSource(task.scopedKey);
      const refused = await clip("memory", "add", "decisions", "Blocked write");
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("removed Clip's access");
      expect(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8")).not.toContain("Blocked write");
    } finally {
      await daemon.stop();
      runtime = openRuntime();
    }
  });

  test("a new session after a removal saves what stays visible, and what was drawn from the source returns", async () => {
    const a = (await open(notion("Optional"))).task;
    const b = (await open(jira(["A"]))).task;
    runtime.recordDecision(b.taskId, { text: "Ship in May", status: "confirmed" });
    for (const task of [a, b]) {
      linkArtifactToWorkstream(
        stateDir,
        { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
        "Launch",
      );
    }
    const note = (text: string) => runtime.recordMemory(a.taskId, { kind: "note", section: "notes", text });
    const view = () => fs.readFileSync(memoryViewPath(a.memoryId!, stateDir), "utf8");
    expect(await sent(a)).toContain("Ship in May");
    note("Learned from the ticket");

    runtime.revokeSource(b.scopedKey);
    // A session that is closing still saves with what it had seen.
    note("Saved while closing");
    await send(a);
    note("Written afterwards");
    expect(view()).toContain("Written afterwards");
    expect(view()).not.toContain("Learned from the ticket");
    expect(view()).not.toContain("Saved while closing");

    runtime.restoreSource(b.scopedKey);
    expect(view()).toContain("Learned from the ticket");
    expect(view()).toContain("Saved while closing");
  });

  test("confirming a proposal after its source was revoked does not put it back in memory", async () => {
    await open(jira(["A"]));
    const { task } = await open(notion("Optional"));
    await send(task);
    const entry = { kind: "decision" as const, text: "From the ticket", evidenceUrl: "https://acme.atlassian.net/browse/APP-7" };
    const [proposal] = runtime.recordMemory(task.taskId, entry).decisions;
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    runtime.decideDecision(task.taskId, proposal!.id, "accept");
    const view = () => fs.readFileSync(memoryViewPath(task.memoryId!, stateDir), "utf8");
    expect(view()).not.toContain("From the ticket");

    // Overlapping removals, an entry split over several lines, and unrelated edits in between.
    const file = memoryMarkdownPath(task.memoryId!, stateDir);
    const edited = fs.readFileSync(file, "utf8").replace("From the ticket", "First line\n  From the ticket");
    fs.writeFileSync(file, `${edited}\nMy own paragraph\n`);
    runtime.revokeSource(task.scopedKey);
    runtime.restoreSource(task.scopedKey);
    expect(view()).toContain("My own paragraph");
    expect(view()).not.toContain("First line");
    expect(view()).not.toContain("From the ticket");
    runtime.restoreSource("t=acme.atlassian.net|jira:APP-7");
    expect(view()).toContain("From the ticket");
    expect(fs.readFileSync(file, "utf8")).toContain("My own paragraph");
  });

  test("adopting two profileless tasks into different profiles does not leak decisions between them", async () => {
    const a = await open(notion("Spec", { focus: { kind: "block", id: BLOCK_A } }));
    const b = await open(notion("Spec", { focus: { kind: "block", id: BLOCK_B } }));
    runtime.recordDecision(a.task.taskId, { text: "Work-only decision", status: "confirmed" });
    runtime.recordDecision(b.task.taskId, { text: "Personal-only decision", status: "confirmed" });

    const workSnap = (await open(notion("Spec", { focus: { kind: "block", id: BLOCK_A }, scope: { profile: "work" } }))).snapshot;
    await send(a.task, workSnap);
    const personalSnap = (await open(notion("Spec", { focus: { kind: "block", id: BLOCK_B }, scope: { profile: "personal" } }))).snapshot;
    await send(b.task, personalSnap);

    const workMem = fs.readFileSync(memoryMarkdownPath(runtime.store.getTask(a.task.taskId)!.memoryId!, stateDir), "utf8");
    const personalMem = fs.readFileSync(memoryMarkdownPath(runtime.store.getTask(b.task.taskId)!.memoryId!, stateDir), "utf8");
    expect(workMem).toContain("Work-only decision");
    expect(workMem).not.toContain("Personal-only decision");
    expect(personalMem).toContain("Personal-only decision");
    expect(personalMem).not.toContain("Work-only decision");
  });

  test("side-panel clip workstream and recall hide revoked and other-profile artifacts", async () => {
    const workA = (await open(notion("Work spec", { scope: { profile: "work" } }))).task;
    const workB = (await open({ ...jira(["Secret ticket"]), scope: { profile: "work" } })).task;
    const personalA = (await open(notion("Personal spec", { scope: { profile: "personal" } }))).task;
    runtime.recordDecision(workA.taskId, { text: "Work secret token", status: "confirmed" });
    runtime.recordDecision(workB.taskId, { text: "Revoked ticket detail", status: "confirmed" });
    linkArtifactToWorkstream(stateDir, { key: workA.scopedKey, sessionId: workA.memoryId!, kind: workA.kind, label: workA.label, url: workA.returnUrl }, "Shared");
    linkArtifactToWorkstream(stateDir, { key: workB.scopedKey, sessionId: workB.memoryId!, kind: workB.kind, label: workB.label, url: workB.returnUrl }, "Shared");
    linkArtifactToWorkstream(stateDir, { key: personalA.scopedKey, sessionId: personalA.memoryId!, kind: personalA.kind, label: personalA.label, url: personalA.returnUrl }, "Shared");
    runtime.revokeSource(workB.scopedKey);

    const cliBin = path.resolve(import.meta.dir, "../src/cli.ts");
    const runCli = (key: string, args: string[]) => {
      const res = Bun.spawnSync(["bun", cliBin, ...args], {
        env: { ...process.env, CLIP_STATE_DIR: stateDir, CLIP_ARTIFACT_KEY: key },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).toBe(0);
      return new TextDecoder().decode(res.stdout);
    };

    const wsOut = runCli(workA.scopedKey, ["workstream"]);
    expect(wsOut).toContain("memory.view.md");
    expect(wsOut).not.toContain("memory.md");
    expect(wsOut).not.toContain(workB.memoryId!);
    expect(wsOut).not.toContain(personalA.memoryId!);

    expect(runCli(personalA.scopedKey, ["recall", "Work secret token"])).toContain("No matches");
    expect(runCli(workA.scopedKey, ["recall", "Work secret token"])).toContain("memory.md:");
  });

  test("a second question on a page inherits the sources behind the shared memory", async () => {
    await open(jira(["A"]));
    const first = await open(notion("Optional", { focus: { kind: "block", id: BLOCK_A } }));
    const decision = runtime.recordDecision(first.task.taskId, {
      text: "Per the ticket",
      status: "confirmed",
      evidenceUrl: "https://acme.atlassian.net/browse/APP-7",
    });
    expect(decision.status).toBe("confirmed");
    const second = await open(notion("Optional", { focus: { kind: "block", id: BLOCK_B } }));
    await send(second.task);
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    expect(runtime.store.getTask(second.task.taskId)!.sessionTainted).toBe(true);
  });

  test("an unrelated search does not mark a clean session as having seen a revoked source", async () => {
    const { task } = await decideWithJira();
    runtime.recordDecision(task.taskId, { text: "Use pagination", status: "confirmed" });
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    await send(task);
    expect(runtime.searchRecall("pagination", task.taskId, 20, true).length).toBeGreaterThan(0);
    expect(runtime.store.getTask(task.taskId)!.exposedSources).not.toContain("t=acme.atlassian.net|jira:APP-7");
    expect(runtime.previewBrief(task.taskId)).toContain("Use pagination");
  });

  test("revoking a source reaches sessions that learned of it through another item", async () => {
    const a = (await open(notion("Optional"))).task;
    const b = (await open({ url: "https://example.com/plan", text: "Plan" })).task;
    runtime.recordDecision(b.taskId, {
      text: "Budget is VIA-C",
      status: "confirmed",
      evidenceUrl: "https://acme.atlassian.net/browse/APP-7",
    });
    for (const task of [a, b]) {
      linkArtifactToWorkstream(
        stateDir,
        { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
        "Plan",
      );
    }
    expect(await sent(a)).toContain("VIA-C");
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    expect(runtime.store.getTask(a.taskId)!.sessionTainted).toBe(true);
    expect(await sent(a)).not.toContain("VIA-C");
  });

  test("what an agent recalls counts as seen", async () => {
    const a = (await open(notion("Optional"))).task;
    const b = (await open(jira(["A"]))).task;
    runtime.recordDecision(b.taskId, { text: "Ship in May", status: "confirmed" });
    for (const task of [a, b]) {
      linkArtifactToWorkstream(
        stateDir,
        { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
        "Launch",
      );
    }
    expect(runtime.searchRecall("ship", a.taskId, 20, true).length).toBeGreaterThan(0);
    runtime.revokeSource(b.scopedKey);
    expect(runtime.store.getTask(a.taskId)!.sessionTainted).toBe(true);
  });

  test("revoking a page on one Jira site leaves the same key on another site alone", async () => {
    const acme = (await open({ ...jira(["A"]), scope: { profile: "work" } })).task;
    const globex = (await open(jira(["B"], "globex.atlassian.net"))).task;
    for (const task of [acme, globex]) runtime.recordDecision(task.taskId, { text: `Keep ${task.scopedKey}`, status: "confirmed" });
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    expect(runtime.searchRecall("keep").map((h) => h.taskId).filter(Boolean)).toEqual([globex.taskId]);
  });

  test("an agent's recall reaches linked items only", async () => {
    const a = (await open(notion("Optional"))).task;
    const b = (await open(jira(["A"]))).task;
    const c = (await open({ url: "https://example.com/private", text: "x" })).task;
    for (const task of [b, c]) runtime.recordDecision(task.taskId, { text: `Budget for ${task.label}`, status: "confirmed" });
    const link = (task: DurableTask) =>
      linkArtifactToWorkstream(
        stateDir,
        { key: task.artifactKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
        "Downloads",
      );
    link(a);
    link(b);
    const excerpts = runtime.searchRecall("budget", a.taskId, 20, true).map((h) => h.excerpt).join("\n");
    expect(excerpts).toContain("Budget for APP-7");
    expect(excerpts).not.toContain("Budget for example.com");
    expect(runtime.previewBrief(a.taskId)).toContain("Decided there: Budget for APP-7");
  });

  test("a sibling PR's commit is checked against this PR's captured head", async () => {
    const repo = path.join(root, "repos", "web");
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => {
      const res = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
      if (res.exitCode !== 0) throw new Error(res.stderr.toString());
      return res.stdout.toString().trim();
    };
    const commit = (message: string) => {
      git("commit", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    };
    git("init", "-b", "main");
    git("remote", "add", "origin", "https://github.com/acme/web.git");
    const base = commit("base");
    git("checkout", "-b", "sibling");
    const sibling = commit("sibling work");
    git("checkout", "-b", "stacked");
    const stacked = commit("on top of sibling");

    const pr = (number: number, revision?: string): SourceCaptureInput => ({ url: `https://github.com/acme/web/pull/${number}`, revision });
    const { task } = await open(pr(1, base));
    // What a message would record. Sending one would fetch from github.com.
    runtime.store.upsertTask({ ...runtime.store.getTask(task.taskId)!, repoRoot: repo });
    const other = (await open(pr(2, sibling))).task;
    for (const t of [task, other]) {
      linkArtifactToWorkstream(
        stateDir,
        { key: t.artifactKey, sessionId: t.memoryId!, label: t.label, kind: t.kind, url: t.returnUrl },
        "Rollout",
      );
    }
    const status = async (revision: string) => (await open(pr(1, revision))).prDependencies.map((d) => d.status);
    expect(await status(base)).toEqual(["sibling-only"]);
    expect(await status(stacked)).toEqual(["present-in-head"]);
    expect(await status("9".repeat(40))).toEqual(["unverified"]);
    // Page data must not be read by Git as a local branch.
    expect(await status("HEAD")).toEqual(["unverified"]);
  });
});

test("only one daemon can own a state directory, and the next one can take over", async () => {
  runtime.shutdown();
  const results = await Promise.all([startDaemon({ stateDir }), startDaemon({ stateDir }), startDaemon({ stateDir })]);
  const owners = results.filter((r) => !r.alreadyRunning);
  expect(owners.length).toBe(1);
  const [owner] = owners;
  if (!owner || owner.alreadyRunning) throw new Error("no daemon started");
  await owner.stop();
  const next = await startDaemon({ stateDir });
  expect(next.alreadyRunning).toBe(false);
  if (!next.alreadyRunning) await next.stop();
  runtime = openRuntime();
});

test("the daemon asks the companion for the page and routes errors by request", async () => {
  runtime.shutdown();
  const daemon = await startDaemon({ stateDir, modelLaunch: { testOnlyUnrestricted: true } });
  if (daemon.alreadyRunning) throw new Error("unexpected daemon");
  const connect = async (onMessage: (msg: ServerMessage, send: (msg: object) => void) => void) => {
    let buffer = "";
    const socket = await Bun.connect({
      unix: socketPath(stateDir),
      socket: {
        data(s, chunk) {
          buffer += chunk.toString();
          for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
            const msg = JSON.parse(buffer.slice(0, end)) as ServerMessage;
            buffer = buffer.slice(end + 1);
            onMessage(msg, (reply) => s.write(`${JSON.stringify(reply)}\n`));
          }
        },
      },
    });
    return (msg: object) => socket.write(`${JSON.stringify(msg)}\n`);
  };

  try {
    const companion = await connect((msg, send) => {
      if (msg.type !== "capture_request") return;
      send({ type: "capture_result", requestId: msg.requestId, capture: { url: msg.url, title: "Guide", text: "From the companion" } });
    });
    companion({ type: "companion_hello", profile: "work" });

    const { promise: invoked, resolve: gotInvoked } = Promise.withResolvers<ServerMessage>();
    const { promise: failed, resolve: gotError } = Promise.withResolvers<ServerMessage>();
    const panel = await connect((msg) => {
      if (msg.type === "invoked") gotInvoked(msg);
      if (msg.type === "error") gotError(msg);
    });
    panel({ type: "invoke", invocationId: "i1", url: "https://example.com/guide" });
    expect(await invoked).toMatchObject({
      result: { invocationId: "i1", snapshot: { text: "From the companion" }, task: { scope: { profile: "work" } } },
    });
    panel({ type: "refresh_source", invocationId: "i2", taskId: "task-none", snapshot: {} });
    expect(await failed).toMatchObject({ invocationId: "i2", taskId: "task-none" });
  } finally {
    await daemon.stop();
    runtime = openRuntime();
  }
});
