import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseScopedArtifact, type ChangeEntry, type DurableTask, type ServerMessage, type TaskRun } from "@clip/shared";
import { enqueueApproval, loadApprovals, taskApprovalKey } from "../src/approvals.ts";
import { startDaemon } from "../src/daemon.ts";
import { PiRpcAdapter, PiTerminalAdapter } from "../src/harness/index.ts";
import { appendMemoryEntry, ensureArtifactMemory, recordVisitAndComputeDelta } from "../src/memory.ts";
import { configPath, memoryMarkdownPath, memoryViewPath, socketPath } from "../src/paths.ts";
import { setPinnedRepo } from "../src/pins.ts";
import { TaskRuntime } from "../src/runtime.ts";
import { SessionManager, type ClientSink } from "../src/sessions.ts";
import type { SourceCaptureInput } from "../src/sources/index.ts";
import { linkArtifactToWorkstream } from "../src/workstreams.ts";

const FAKE_PI = path.join(import.meta.dir, "fixtures/fake-pi.ts");
const savedEnv = { skip: process.env.CLIP_SKIP_SHELL_ENV, log: process.env.FAKE_PI_LOG };

interface PiRecord {
  type: "launch" | "prompt" | "steer" | "answer";
  session: string;
  message?: string;
  confirmed?: boolean;
  cwd?: string;
  pr?: string;
}

let root: string;
let stateDir: string;
let runtime: TaskRuntime;
let submissions = 0;

function openRuntime(): TaskRuntime {
  return new TaskRuntime({
    stateDir,
    harnessAdapters: new Map([["pi", new PiRpcAdapter({ command: [process.execPath, FAKE_PI], killGraceMs: 500, modelLaunch: { testOnlyUnrestricted: true } })]]),
  });
}

async function restart(): Promise<void> {
  await runtime.shutdown();
  runtime = openRuntime();
}

function piLog(type?: PiRecord["type"]): PiRecord[] {
  if (!fs.existsSync(process.env.FAKE_PI_LOG!)) return [];
  const records = fs
    .readFileSync(process.env.FAKE_PI_LOG!, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PiRecord);
  return type ? records.filter((r) => r.type === type) : records;
}

const open = async (page: SourceCaptureInput) => runtime.invoke("inv", page);

function submit(task: DurableTask, prompt: string, extra: { submissionId?: string; continueTaskId?: string } = {}) {
  return runtime.submitPrompt({ submissionId: `sub-${++submissions}`, taskId: task.taskId, prompt, ...extra });
}

async function until(runId: string, reached: (run: TaskRun) => boolean): Promise<TaskRun> {
  const { promise, resolve, reject } = Promise.withResolvers<TaskRun>();
  const check = () => {
    const run = runtime.store.getRun(runId);
    if (run && reached(run)) resolve(run);
  };
  const unsubscribe = runtime.subscribe(check);
  const timer = setTimeout(() => {
    reject(new Error(`Run stuck: ${JSON.stringify(runtime.store.getRun(runId))}`));
  }, 5_000);
  check();
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

const finished = (runId: string) => until(runId, (r) => r.settledAt !== undefined && runtime.store.getTask(r.taskId)?.activeRunId === undefined);

async function ask(page: SourceCaptureInput, prompt: string): Promise<{ task: DurableTask; run: TaskRun }> {
  const { task, snapshot } = await open(page);
  const accepted = await runtime.submitPrompt({ submissionId: `sub-${++submissions}`, taskId: task.taskId, prompt, snapshot });
  return { task, run: await finished(accepted.runId) };
}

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
  process.env.FAKE_PI_LOG = path.join(root, "pi.log");
  runtime = openRuntime();
});

afterEach(async () => {
  await runtime.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
  for (const [name, value] of [["CLIP_SKIP_SHELL_ENV", savedEnv.skip], ["FAKE_PI_LOG", savedEnv.log]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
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
    const { task, run } = await ask(source.first, "What are we assuming?");
    expect(run.status).toBe("completed");
    expect(run.outputText).toBe("Answer to: What are we assuming?");
    expect(piLog("prompt")[0]!.message).toContain(source.evidence);
    runtime.recordDecision(task.taskId, { text: "Go with the first option", status: "confirmed" });

    await restart();
    const back = await open(source.later);
    expect(back.bindingStatus).toBe("bound");
    expect(back.task.taskId).toBe(task.taskId);
    expect(back.task.decisions.map((d) => [d.text, d.status])).toEqual([["Go with the first option", "confirmed"]]);
    expect(back.activeRun?.outputText).toBe(run.outputText);
    expect(back.pendingChanges.map((c) => c.kind)).toContain(source.change);
    expect(back.suggestions.map((s) => s.label).join("\n")).toMatch(source.suggestion);

    // Looking is not reviewing.
    expect((await open(source.later)).pendingChanges.length).toBe(back.pendingChanges.length);
    runtime.acknowledgeChanges(task.taskId);
    expect((await open(source.later)).pendingChanges).toEqual([]);

    expect((await open(source.other)).task.taskId).not.toBe(task.taskId);

    const again = await finished((await submit(task, "And now?")).runId);
    expect(again.status).toBe("completed");
    const [firstPrompt, secondPrompt] = piLog("prompt");
    expect(secondPrompt!.session).toBe(firstPrompt!.session);
    expect(secondPrompt!.message).toContain("[confirmed by the user] Go with the first option");

    const notes = runtime.getMenuStatus().notifications.filter((n) => n.kind === "completed");
    expect(notes.length).toBe(2);
    expect(runtime.openNotification(notes[0]!.id).task.taskId).toBe(task.taskId);
  });

  test("never starts the agent without a submitted prompt", async () => {
    await open(source.first);
    await open(source.later);
    await open(source.later);
    const { task } = await open({ url: source.first.url });
    runtime.acknowledgeChanges(task.taskId);
    runtime.recordDecision(task.taskId, { text: "Saved by hand", status: "confirmed" });
    runtime.getMenuStatus();
    runtime.previewBrief(task.taskId);
    await restart();
    expect((await open(source.later)).suggestions.length).toBeGreaterThan(0);
    expect(runtime.searchRecall("saved hand").map((h) => h.excerpt)).toContain("Saved by hand");
    expect(piLog()).toEqual([]);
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

describe("runs", () => {
  const prA: SourceCaptureInput = { url: "https://github.com/acme/web/pull/1", structured: { description: "ALPHA-SECRET" } };
  const prB: SourceCaptureInput = { url: "https://github.com/acme/web/pull/2", structured: { description: "BETA" } };

  test("background runs choose an installed harness that has the mode adapter", async () => {
    await runtime.shutdown();
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ["opencode", "omp", "pi"]) {
      fs.writeFileSync(path.join(binDir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    fs.writeFileSync(configPath(stateDir), JSON.stringify({ repoRoots: [path.join(root, "repos")] }), "utf8");
    runtime = new TaskRuntime({
      stateDir,
      shellEnv: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}` },
      harnessAdapters: new Map([
        [
          "pi",
          new PiRpcAdapter({
            command: [process.execPath, FAKE_PI],
            killGraceMs: 500,
            modelLaunch: { testOnlyUnrestricted: true },
          }),
        ],
      ]),
    });
    const { task } = await open(prA);
    const run = await submit(task, "Summarize");
    expect((await finished(run.runId)).status).toBe("completed");
    expect(piLog("launch").length).toBe(1);
  });

  test("SessionManager shares in-flight launches and aborts them on revoke or kill", async () => {
    const script = path.join(root, "fake-harness.sh");
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho READY\nwhile IFS= read -r line; do :; done\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: "pi",
        model: "approved-a/a-model",
        approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
      }),
      "utf8",
    );
    const makeManager = (gate: Promise<void>, onGuard: () => void) =>
      new SessionManager(
        stateDir,
        undefined,
        {
          harnesses: [{ id: "pi", label: "Pi" }],
          executableOverride: script,
          listModels: async (_harness, list) =>
            list.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
          verifyGuardOverride: async () => {
            onGuard();
            await gate;
            return { ok: true, path: "/tmp/fake-guard.ts", hash: "hash" };
          },
        },
        { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      );
    const managers: SessionManager[] = [];
    try {
      const gate1 = Promise.withResolvers<void>();
      const called1 = Promise.withResolvers<void>();
      let guardCalls = 0;
      const manager1 = makeManager(gate1.promise, () => {
        guardCalls += 1;
        called1.resolve();
      });
      managers.push(manager1);
      const key1 = "https://example.test/concurrent";
      const sink1: ClientSink = () => {};
      const sink2: ClientSink = () => {};
      const a1 = manager1.attach(sink1, { key: key1, cols: 80, rows: 24 });
      const a2 = manager1.attach(sink2, { key: key1, cols: 80, rows: 24 });
      await called1.promise;
      gate1.resolve();
      await Promise.all([a1, a2]);
      expect(guardCalls).toBe(1);
      expect(manager1.list().filter((s) => s.key === key1)).toHaveLength(1);

      const gate2 = Promise.withResolvers<void>();
      const called2 = Promise.withResolvers<void>();
      const manager2 = makeManager(gate2.promise, () => called2.resolve());
      managers.push(manager2);
      const key2 = "https://example.test/killed";
      const a3 = manager2.attach(() => {}, { key: key2, cols: 80, rows: 24 });
      manager2.kill(key2);
      await called2.promise;
      gate2.resolve();
      await a3;
      expect(manager2.list().some((s) => s.key === key2)).toBe(false);

      const gate3 = Promise.withResolvers<void>();
      const called3 = Promise.withResolvers<void>();
      const manager3 = makeManager(gate3.promise, () => called3.resolve());
      managers.push(manager3);
      let revoked = false;
      manager3.access = () => ({
        revoked: () => revoked,
        hidden: () => false,
      });
      const key3 = "https://example.test/revoked";
      const a4 = manager3.attach(() => {}, { key: key3, cols: 80, rows: 24 });
      await called3.promise;
      revoked = true;
      manager3.closeRevoked();
      gate3.resolve();
      await expect(a4).rejects.toThrow(/removed Clip's access/i);
      expect(manager3.list().some((s) => s.key === key3)).toBe(false);
    } finally {
      for (const manager of managers) await manager.shutdownAll();
    }
  });

  test("a run keeps its own context and answers while another PR is in front", async () => {
    const a = await open(prA);
    const run = await runtime.submitPrompt({ submissionId: "a", taskId: a.task.taskId, prompt: "ASK first", snapshot: a.snapshot });
    const b = await ask(prB, "Review");
    const waiting = await until(run.runId, (r) => r.status === "needs_input");
    expect(b.run.status).toBe("completed");
    expect(piLog("prompt").find((p) => p.message!.endsWith("Review"))!.message).not.toContain("ALPHA-SECRET");

    const requestId = waiting.pendingRequest!.requestId;
    await expect(runtime.answerRequest(b.task.taskId, run.runId, requestId, "Yes")).rejects.toThrow();
    await runtime.answerRequest(a.task.taskId, run.runId, requestId, "Yes");
    await finished(run.runId);
    await runtime.answerRequest(a.task.taskId, run.runId, requestId, "Yes");
    expect(piLog("answer").map((r) => r.confirmed)).toEqual([true]);
    expect(runtime.getMenuStatus().needsInput).toEqual([]);
  });

  test("the same submission is dispatched once", async () => {
    const { task } = await open(prA);
    const [first, second] = await Promise.all([
      submit(task, "Review", { submissionId: "same" }),
      submit(task, "Review", { submissionId: "same" }),
    ]);
    await finished(first.runId);
    const third = await submit(task, "Review", { submissionId: "same" });
    expect([second.runId, third.runId]).toEqual([first.runId, first.runId]);
    expect(piLog("prompt").length).toBe(1);
  });

  test("a prompt whose delivery is uncertain is never sent again", async () => {
    const { task } = await open(prA);
    const run = await finished((await submit(task, "VANISH", { submissionId: "once" })).runId);
    expect(run.status).toBe("unknown");
    expect((await submit(task, "VANISH", { submissionId: "once" })).runId).toBe(run.runId);
    expect(piLog("prompt").length).toBe(1);
    expect(runtime.getMenuStatus().notifications[0]!.title).toContain("outcome unknown");
  });

  test("a follow-up that arrives as the run settles is resent only if it was not read", async () => {
    const { task } = await open(prA);
    const first = await submit(task, "HOLD");
    await until(first.runId, (r) => r.acknowledged);
    const resent = await finished((await submit(task, "LATE UNREAD")).runId);
    expect(resent.runId).not.toBe(first.runId);
    expect(resent.outputText).toBe("Answer to: LATE UNREAD");
    expect(runtime.store.getRun(first.runId)!.outputText).toBe("Settled first");
    expect(piLog("prompt").map((p) => p.message!.split("\n").at(-1))).toEqual(["HOLD", "LATE UNREAD"]);

    const second = await submit(task, "HOLD");
    await until(second.runId, (r) => r.acknowledged);
    await submit(task, "LATE but read");
    await finished(second.runId);
    expect(piLog("prompt").length).toBe(3);

    // Clearing pi's queue for one sender must not lose another's message.
    const third = await submit(task, "HOLD");
    await until(third.runId, (r) => r.acknowledged);
    await Promise.all([submit(task, "LATE UNREAD one"), submit(task, "LATE UNREAD two")]);
    await until(runtime.store.getTask(task.taskId)!.runIds.at(-1)!, (r) => r.settledAt !== undefined);
    const delivered = piLog().filter((r) => r.type !== "launch").map((r) => r.message!.split("\n").at(-1));
    for (const text of ["LATE UNREAD one", "LATE UNREAD two"]) expect(delivered.filter((m) => m === text).length).toBeGreaterThan(1);
  });

  test("drafts saved while Clip was not running are announced at the next start", async () => {
    const { task, run } = await ask(prA, "Review");
    await runtime.shutdown();
    const key = taskApprovalKey(task.taskId);
    enqueueApproval(stateDir, { summary: "Comment", kind: "pr-comment", payload: { body: "Hi" }, key, taskId: task.taskId, runId: run.runId });
    runtime = openRuntime();
    expect(runtime.getMenuStatus().needsInput.length).toBe(1);
  });

  test("a question asked before the run starts stays visible, even after browsing many pages", async () => {
    const { task } = await open(prA);
    const run = await submit(task, "EARLY");
    await until(run.runId, (r) => r.events.some((e) => e.type === "started"));
    expect(runtime.store.getRun(run.runId)!.status).toBe("needs_input");
    for (let i = 0; i < 120; i++) await open({ url: `https://example.com/page/${i}` });
    expect(runtime.getMenuStatus().needsInput.map((n) => n.pendingRequest?.requestId)).toEqual(["req-1"]);
  });

  test("a PR task reopened from the menu after a restart still knows its PR", async () => {
    const { task } = await ask(prA, "Review");
    await restart();
    const reopened = await runtime.invoke("menu", { taskId: task.taskId });
    await finished(
      (await runtime.submitPrompt({ submissionId: "m", taskId: task.taskId, prompt: "Again", snapshot: reopened.snapshot })).runId,
    );
    expect(piLog("launch").map((l) => l.pr)).toEqual(["1", "1"]);
  });

  test("a run's drafts stay out of the page's side panel", async () => {
    const { task, run } = await ask(prA, "Review");
    const draft = { summary: "Comment", kind: "pr-comment" as const, payload: { body: "Hi" } };
    const key = taskApprovalKey(task.taskId);
    const item = enqueueApproval(stateDir, { ...draft, key, taskId: task.taskId, runId: run.runId });
    runtime.announceApprovals(key);
    expect(loadApprovals(stateDir, task.artifactKey)).toEqual([]);
    expect(runtime.getMenuStatus().needsInput.map((n) => n.approvals?.[0]?.id)).toEqual([item.id]);
  });

  test("a prompt during a run is a follow-up to it, and the run still settles", async () => {
    const { task } = await open(prA);
    const run = await submit(task, "HOLD");
    await until(run.runId, (r) => r.status === "running" && r.acknowledged);
    const followUp = await submit(task, "Also check the tests");
    expect(followUp.runId).toBe(run.runId);
    const done = await finished(run.runId);
    expect(done.outputText).toBe("Steered: Also check the tests");
    expect(piLog("launch").length).toBe(1);
  });

  test("cancel stops the run without a completion notice", async () => {
    const { task } = await open(prA);
    const run = await submit(task, "HOLD");
    await until(run.runId, (r) => r.acknowledged);
    await runtime.cancelRun(task.taskId, run.runId);
    expect((await finished(run.runId)).status).toBe("cancelled");
    expect(runtime.getMenuStatus().notifications).toEqual([]);
  });

  test("cancel or shutdown during Pi launch preparation never starts the process", async () => {
    for (const action of ["cancel", "shutdown"] as const) {
      fs.rmSync(process.env.FAKE_PI_LOG!, { force: true });
      const adapter = new PiRpcAdapter({
        command: [process.execPath, FAKE_PI],
        killGraceMs: 500,
        modelLaunch: { testOnlyUnrestricted: true },
      });
      const runId = `prep-${action}`;
      const start = adapter.startOrResume({
        stateDir,
        taskId: "task-prep",
        runId,
        submissionId: "sub-prep",
        cwd: root,
        sessionId: "clip-prep",
        prompt: "VANISH",
        env: {},
      });
      if (action === "cancel") await adapter.cancel(runId);
      else await adapter.shutdown(runId);
      await expect(start).rejects.toThrow(/cancelled before pi started/);
      expect(piLog()).toEqual([]);
      await adapter.shutdownAll();
    }
  });

  test("a restart mid-run leaves an unknown outcome and replays nothing", async () => {
    const { task } = await open(prA);
    const run = await submit(task, "ASK");
    const waiting = await until(run.runId, (r) => r.status === "needs_input");
    const before = piLog().length;
    await restart();
    const stored = runtime.store.getRun(run.runId)!;
    expect(stored.status).toBe("unknown");
    expect(stored.prompt).toBe("ASK");
    expect(stored.pendingRequest!.status).toBe("expired");
    await expect(runtime.answerRequest(task.taskId, run.runId, waiting.pendingRequest!.requestId, "Yes")).rejects.toThrow(/no longer/);
    expect(piLog().length).toBe(before);
    expect((await finished((await submit(task, "Carry on")).runId)).status).toBe("completed");
  });

  test("shutting down before the harness acknowledges leaves a terminal run", async () => {
    const { task } = await open(prA);
    const run = await submit(task, "HOLD");
    expect(run.acknowledged).toBe(false);
    await runtime.shutdown();
    runtime = openRuntime();
    const stored = runtime.store.getRun(run.runId)!;
    expect(["completed", "failed", "cancelled", "unknown"]).toContain(stored.status);
  });

  test("failures are visible, keep the prompt, and can be retried", async () => {
    const { task } = await open(prA);
    const rejected = await finished((await submit(task, "REJECT", { submissionId: "retry" })).runId);
    expect(rejected).toMatchObject({ status: "failed", acknowledged: false, prompt: "REJECT", error: "No model configured" });
    const retried = await finished((await submit(task, "Try again", { submissionId: "retry" })).runId);
    expect(retried.status).toBe("completed");

    const crashed = await finished((await submit(task, "CRASH")).runId);
    expect(crashed.status).toBe("failed");
    expect(crashed.error).toContain("code 3");
    expect(runtime.store.listEvents(task.taskId).map((e) => e.kind)).toContain("run_failed");
  });

  test("without an agent the panel still works and submitting explains the problem", async () => {
    await runtime.shutdown();
    runtime = new TaskRuntime({
      stateDir,
      piOptions: {
        executablePath: path.join(root, "missing-pi"),
        modelLaunch: { testOnlyUnrestricted: true },
      },
    });
    const { task, harnessReady, harnessHint } = await open(prA);
    expect(harnessReady).toBe(false);
    expect(harnessHint).toContain("missing-pi");
    await expect(submit(task, "Review")).rejects.toThrow(/missing-pi/);
    expect(runtime.store.listRunsForTask(task.taskId)).toEqual([]);
  });

  test("a missing pinned checkout blocks the run instead of guessing", async () => {
    const { task } = await open(prA);
    const checkout = path.join(root, "gone");
    fs.mkdirSync(checkout);
    setPinnedRepo(stateDir, task.artifactKey, checkout);
    fs.rmdirSync(checkout);
    await expect(submit(task, "Fix it")).rejects.toThrow(/is gone/);
    expect(piLog()).toEqual([]);
  });

  test("document tasks run in a neutral directory", async () => {
    await ask(notion("Optional"), "Summarize");
    expect(piLog("launch")[0]!.cwd).toStartWith(path.join(stateDir, "workspaces"));
  });
});

test("a terminal run can be joined, steered and finished in the same process", async () => {
  await runtime.shutdown();
  const terminals = new SessionManager(stateDir, undefined, { testOnlyUnrestricted: true });
  runtime = new TaskRuntime({
    stateDir,
    defaultMode: "pty",
    terminalAdapters: new Map([["pi", new PiTerminalAdapter(terminals, { command: [process.execPath, FAKE_PI], modelLaunch: { testOnlyUnrestricted: true } })]]),
  });
  try {
    const { task } = await open(notion("Optional"));
    const run = await submit(task, "Summarize");
    const key = `run:${run.runId}`;

    const { promise: heard, resolve } = Promise.withResolvers<void>();
    let screen = "";
    await terminals.attach(
      (msg) => {
        if (msg.type !== "out") return;
        screen += msg.data;
        if (screen.includes("fake pi is ready") && screen.includes("heard:")) resolve();
      },
      { key, cols: 100, rows: 30 },
    );
    expect((await submit(task, "Focus on risks")).runId).toBe(run.runId);
    await heard;
    expect(screen).toContain("Focus on risks");
    terminals.input(key, "quit\r");
    expect((await finished(run.runId)).status).toBe("completed");
    expect(piLog("prompt")[0]!.message).toEndWith("Summarize");
    expect(piLog("launch").length).toBe(1);
    await expect(terminals.attach(() => {}, { key, cols: 100, rows: 30 })).rejects.toThrow(/no longer/);
    expect(piLog("launch").length).toBe(1);
  } finally {
    terminals.shutdownAll();
  }
});

describe("identity", () => {
  test("two passages of one page are separate questions, recoverable after a restart", async () => {
    const billing = { selection: "Monthly", focus: { kind: "block" as const, id: BLOCK_B } };
    const offline = { selection: "Optional", focus: { kind: "block" as const, id: BLOCK_A } };
    const first = await open(notion("Optional", offline));
    const run = await submit(first.task, "HOLD");
    const second = await open(notion("Optional", billing));
    expect(second.task.taskId).not.toBe(first.task.taskId);
    expect(second.activeRun).toBeUndefined();
    expect(second.suggestions.find((s) => s.kind === "continue")?.targetTaskId).toBe(first.task.taskId);
    await finished((await submit(second.task, "Billing?")).runId);
    expect(runtime.store.getRun(run.runId)!.settledAt).toBeUndefined();

    await restart();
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
    const { task } = await ask(page, "Before the companion");
    const known = await open({ ...page, scope: { profile: "work" } });
    expect(known.bindingStatus).toBe("ambiguous");
    expect(known.candidates!.map((c) => c.task.taskId)).toEqual([task.taskId, known.task.taskId]);
    const run = await runtime.submitPrompt({ submissionId: "pick", taskId: task.taskId, prompt: "Go on", snapshot: known.snapshot });
    await finished(run.runId);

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
    await expect(
      runtime.submitPrompt({ submissionId: "mix", taskId: personal.task.taskId, prompt: "Go", snapshot: work.snapshot }),
    ).rejects.toThrow(/does not belong/);
    expect(piLog()).toEqual([]);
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
    const { task } = await ask({ url }, "Summarize");
    expect(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8")).toContain("From the old version");
    expect(piLog("launch")[0]!.cwd).toBe(checkout);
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
    const { task, run } = await ask(notion("Optional"), "Scope the work");
    runtime.recordMemory(
      task.taskId,
      {
        kind: "decision",
        text: "Offline support is optional",
        evidenceUrl: "https://acme.atlassian.net/browse/APP-7",
      },
      run.runId,
    );
    const proposed = runtime.store.getTask(task.taskId)!.decisions[0]!;
    expect(proposed.status).toBe("proposed");
    runtime.decideDecision(task.taskId, proposed.id, "accept");
    return { task, decisionId: proposed.id };
  }

  test("a changed criterion reopens the question and keeps the user's decision", async () => {
    const { task, decisionId } = await decideWithJira();
    expect((await open(notion("Optional"))).discrepancies).toEqual([]);
    await open(jira(["Downloads resume", "Works offline"]));

    await restart();
    const calls = piLog().length;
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
    expect(piLog().length).toBe(calls);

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
    await finished((await submit(task, "Use the ticket")).runId);
    const before = piLog("prompt").at(-1)!;
    expect(before.message).toContain("MARKER-9F2");

    runtime.revokeSource("jira:APP-7");
    await restart();
    const memoryFile = memoryViewPath(task.memoryId!, stateDir);
    expect(fs.readFileSync(memoryFile, "utf8")).not.toContain("Offline support is optional");
    // The user's own file is never edited behind their back.
    expect(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8")).toContain("Offline support is optional");
    await finished((await submit(task, "Continue")).runId);
    const after = piLog("prompt").at(-1)!;
    expect(after.message).not.toContain("MARKER-9F2");
    expect(after.message).not.toContain("Offline support is optional");
    expect(after.message).toContain("use pagination");
    expect(after.session).not.toBe(before.session);
    expect(runtime.searchRecall("offline optional", task.taskId)).toEqual([]);

    runtime.restoreSource("jira:APP-7");
    expect(fs.readFileSync(memoryFile, "utf8")).toContain("Offline support is optional");
    expect(runtime.searchRecall("offline optional", task.taskId).length).toBeGreaterThan(0);
  });

  test("revoking a page withholds its own history, captures, memory and suggestions", async () => {
    const page = notion("SECRET-77", { selection: "SECRET-77", focus: { kind: "block", id: BLOCK_A } });
    const { task } = await ask(page, "Repeat SECRET-77");
    runtime.recordDecision(task.taskId, { text: "Decided on\n  SECRET-77", status: "confirmed" });
    runtime.revokeSource(task.scopedKey);

    const back = await open(page);
    expect(back.task.taskId).toBe(task.taskId);
    expect(JSON.stringify([back.suggestions, back.snapshot, back.pendingChanges])).not.toContain("SECRET-77");
    await finished((await submit(task, "Continue")).runId);
    expect(piLog("prompt").at(-1)!.message).not.toContain("SECRET-77");
    const runFiles = path.join(stateDir, "artifacts", `clip-${task.taskId}`);
    for (const name of fs.readdirSync(runFiles)) {
      const content = fs.readFileSync(path.join(runFiles, name), "utf8");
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

  test("confirming a proposal after its source was revoked does not put it back in memory", async () => {
    await open(jira(["A"]));
    const { task, run } = await ask(notion("Optional"), "Scope");
    const entry = { kind: "decision" as const, text: "From the ticket", evidenceUrl: "https://acme.atlassian.net/browse/APP-7" };
    const [proposal] = runtime.recordMemory(task.taskId, entry, run.runId).decisions;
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
    const a = await ask(notion("Spec", { focus: { kind: "block", id: BLOCK_A } }), "Question A");
    const b = await ask(notion("Spec", { focus: { kind: "block", id: BLOCK_B } }), "Question B");
    runtime.recordDecision(a.task.taskId, { text: "Work-only decision", status: "confirmed" });
    runtime.recordDecision(b.task.taskId, { text: "Personal-only decision", status: "confirmed" });

    const workSnap = (await open(notion("Spec", { focus: { kind: "block", id: BLOCK_A }, scope: { profile: "work" } }))).snapshot;
    await finished((await runtime.submitPrompt({ submissionId: `sub-${++submissions}`, taskId: a.task.taskId, snapshot: workSnap, prompt: "Continue A" })).runId);
    const personalSnap = (await open(notion("Spec", { focus: { kind: "block", id: BLOCK_B }, scope: { profile: "personal" } }))).snapshot;
    await finished((await runtime.submitPrompt({ submissionId: `sub-${++submissions}`, taskId: b.task.taskId, snapshot: personalSnap, prompt: "Continue B" })).runId);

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
    const first = await ask(notion("Optional", { focus: { kind: "block", id: BLOCK_A } }), "Offline?");
    const decision = runtime.recordDecision(first.task.taskId, {
      text: "Per the ticket",
      status: "confirmed",
      evidenceUrl: "https://acme.atlassian.net/browse/APP-7",
    });
    expect(decision.status).toBe("confirmed");
    const second = await ask(notion("Optional", { focus: { kind: "block", id: BLOCK_B } }), "Billing?");
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    expect(runtime.store.getTask(second.task.taskId)!.sessionTainted).toBe(true);
  });

  test("an unrelated search does not mark a clean session as having seen a revoked source", async () => {
    const { task } = await decideWithJira();
    runtime.recordDecision(task.taskId, { text: "Use pagination", status: "confirmed" });
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    const run = await finished((await submit(task, "Continue")).runId);
    expect(runtime.searchRecall("pagination", task.taskId, 20, true).length).toBeGreaterThan(0);
    expect(runtime.store.getTask(task.taskId)!.exposedSources).not.toContain("t=acme.atlassian.net|jira:APP-7");
    expect(runtime.previewBrief(task.taskId)).toContain(run.outputText);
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
    await finished((await submit(a, "Use the plan")).runId);
    const before = piLog("prompt").at(-1)!;
    expect(before.message).toContain("VIA-C");
    runtime.revokeSource("t=acme.atlassian.net|jira:APP-7");
    await finished((await submit(a, "Go on")).runId);
    const after = piLog("prompt").at(-1)!;
    expect(after.session).not.toBe(before.session);
    expect(after.message).not.toContain("VIA-C");
  });

  test("what an agent recalls during a run counts as seen", async () => {
    const a = (await open(notion("Optional"))).task;
    const b = (await open(jira(["A"]))).task;
    runtime.recordDecision(b.taskId, { text: "Ship in May", status: "confirmed" });
    const run = await submit(a, "HOLD");
    for (const task of [a, b]) {
      linkArtifactToWorkstream(
        stateDir,
        { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
        "Launch",
      );
    }
    expect(runtime.searchRecall("ship", a.taskId, 20, true).length).toBeGreaterThan(0);
    runtime.revokeSource(b.scopedKey);
    await until(run.runId, (r) => r.acknowledged);
    await expect(submit(a, "Continue")).rejects.toThrow(/removed access/);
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
    const { task } = await ask(pr(1, base), "Review");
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
  await runtime.shutdown();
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
  await runtime.shutdown();
  const daemon = await startDaemon({
    stateDir,
    modelLaunch: { testOnlyUnrestricted: true },
    harnessAdapters: new Map([["pi", new PiRpcAdapter({ command: [process.execPath, FAKE_PI], modelLaunch: { testOnlyUnrestricted: true } })]])
  });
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
    panel({ type: "submit_prompt", submissionId: "s1", taskId: "task-none", prompt: "Hello" });
    expect(await failed).toMatchObject({ submissionId: "s1", taskId: "task-none" });
    expect(piLog()).toEqual([]);
  } finally {
    await daemon.stop();
    runtime = openRuntime();
  }
});
