/** A state directory left by a version that still had background runs and the terminal overlay. */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseScopedArtifact, type DurableTask } from "@clip/shared";
import { taskApprovalKey } from "../src/approvals.ts";
import { startDaemon } from "../src/daemon.ts";
import { artifactDirId } from "../src/identity.ts";
import { artifactDir, configPath } from "../src/paths.ts";
import { ClipStore } from "../src/store.ts";

const PAGE_URL = "https://www.notion.so/acme/Launch-plan-0123456789abcdef0123456789abcdef";

let root: string | undefined;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** The tables as the old version created them, with a task whose runs never ended. */
function writeOldState(stateDir: string): { taskId: string; runSource: string } {
  const db = new Database(path.join(stateDir, "clip.db"), { create: true });
  db.exec(`
    CREATE TABLE runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, submission_id TEXT NOT NULL,
      status TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE submissions (submission_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE notifications (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, run_id TEXT,
      acted INTEGER NOT NULL DEFAULT 0, read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, data TEXT NOT NULL);
  `);

  const artifact = parseScopedArtifact(PAGE_URL, "Launch plan");
  const taskId = "task-0a1b2c3d4e5f";
  const runSource = "jira:OLD-1";
  const runs = [
    { runId: "run-done", status: "completed", prompt: "Summarize the plan", outputText: "Ship the importer first" },
    { runId: "run-open", status: "running", prompt: "Check the risks", outputText: "Looking at the rollout" },
    {
      runId: "run-asking",
      status: "needs_input",
      prompt: "Post a note",
      outputText: "",
      pendingRequest: { requestId: "req-1", status: "pending", title: "Allow?", message: "Post it?" },
    },
  ];
  runs.forEach((run, i) => {
    const data = { ...run, taskId, mode: "rpc", submissionId: `sub-${i}`, events: [], createdAt: i, exposedSources: [runSource] };
    db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)").run(run.runId, taskId, `sub-${i}`, run.status, i, JSON.stringify(data));
    db.prepare("INSERT INTO submissions VALUES (?, ?, ?)").run(`sub-${i}`, run.runId, i);
  });
  const notifications = [
    { id: "notif-req-1", kind: "needs_input", runId: "run-asking" },
    { id: "notif-run-done", kind: "completed", runId: "run-done" },
    { id: "notif-run-failed", kind: "failed", runId: "run-open" },
    { id: "notif-draft-1", kind: "approval", runId: "run-done" },
  ];
  for (const note of notifications) {
    const data = { ...note, taskId, artifactKey: artifact.key, title: note.kind, body: "", read: false, acted: false, createdAt: 1 };
    db.prepare("INSERT INTO notifications VALUES (?, ?, ?, 0, 0, 1, ?)").run(note.id, taskId, note.runId, JSON.stringify(data));
  }
  db.close();

  // Saving the task through the store also indexes its runs for recall, as the old version did.
  const task = {
    taskId,
    artifactKey: artifact.key,
    scopedKey: artifact.scopedKey!,
    kind: artifact.kind,
    label: artifact.label,
    returnUrl: PAGE_URL,
    activeRunId: "run-asking",
    harnessSessionId: "clip-old-session",
    branch: "main",
    runIds: runs.map((run) => run.runId),
    decisions: [],
    failedAttempts: [],
    pendingQuestions: [],
    evidenceLinks: [],
    pendingChanges: [],
    createdAt: 1,
    updatedAt: 1,
  } satisfies DurableTask & Record<string, unknown>;
  const store = new ClipStore(stateDir);
  store.upsertTask(task);
  store.close();

  const drafts = artifactDir(artifactDirId(taskApprovalKey(taskId)), stateDir);
  fs.mkdirSync(drafts, { recursive: true });
  fs.writeFileSync(
    path.join(drafts, "approvals.json"),
    JSON.stringify([
      {
        id: "draft-1",
        key: taskApprovalKey(taskId),
        taskId,
        runId: "run-done",
        kind: "pr-comment",
        summary: "Comment on the PR",
        payload: { body: "Hi" },
        status: "pending",
        createdAt: 1,
      },
    ]),
  );
  return { taskId, runSource };
}

test("an old state directory starts cleanly, shows only its drafts, and keeps what runs found readable", async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-up-"));
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir);
  fs.writeFileSync(configPath(stateDir), JSON.stringify({ runMode: "terminal", repoRoots: [path.join(root, "repos")] }));
  const { taskId, runSource } = writeOldState(stateDir);

  const daemon = await startDaemon({ stateDir, shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root } });
  if (daemon.alreadyRunning) throw new Error("unexpected daemon");
  try {
    const { runtime } = daemon;
    const status = runtime.getMenuStatus();
    expect(Object.keys(status).sort()).toEqual(["needsInput", "notifications"]);
    expect(status.needsInput.map((n) => [n.task.taskId, n.approvals.map((a) => a.id)])).toEqual([[taskId, ["draft-1"]]]);
    expect(status.notifications.map((n) => n.id)).toEqual(["notif-draft-1"]);

    const brief = runtime.previewBrief(taskId);
    expect(brief).toContain("Outcome (completed): Ship the importer first");
    // It was still working when the old daemon stopped, and nothing runs it now.
    expect(brief).toContain("Outcome (interrupted): Looking at the rollout");
    expect(runtime.searchRecall("importer").map((hit) => hit.taskId)).toContain(taskId);

    // History from runs alone still counts when a browser profile first asks about the page.
    const known = await runtime.invoke("inv", { url: PAGE_URL, title: "Launch plan", scope: { profile: "work" } });
    expect(known.candidates?.map((c) => c.task.taskId)).toContain(taskId);

    // What only a run had seen is still known to be in the task.
    runtime.revokeSource(runSource);
    expect(runtime.store.getTask(taskId)!.sessionTainted).toBe(true);
    expect(runtime.previewBrief(taskId)).not.toContain("Ship the importer first");
    expect(runtime.searchRecall("importer")).toEqual([]);
  } finally {
    await daemon.stop();
  }
});
