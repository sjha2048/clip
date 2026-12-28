import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ClipStore, type ConversationRow } from "../src/store.ts";

let root: string;
let stateDir: string;
let store: ClipStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-conversations-"));
  stateDir = path.join(root, "state");
  store = new ClipStore(stateDir);
});

afterEach(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function conversation(overrides: Partial<ConversationRow> = {}): ConversationRow {
  return {
    id: "conv-1",
    taskId: "task-1",
    scopedKey: "jira:APP-7",
    agent: "omp",
    title: "Check the retry logic",
    status: "working",
    createdAt: 100,
    lastActiveAt: 100,
    turns: 1,
    sources: [],
    ...overrides,
  };
}

const ids = (rows: ConversationRow[]) => rows.map((row) => row.id);

describe("conversations", () => {
  test("round trips with and without optional fields", () => {
    const full = conversation({
      id: "conv-full",
      sessionId: "sess-123",
      cwd: "/tmp/worktree",
      title: "Review the retry logic",
      status: "waiting",
      error: "Permission needed",
      createdAt: 1000,
      lastActiveAt: 2000,
      turnStartedAt: 1500,
      turns: 3,
      sources: ["github:pr:1", "p=work;t=acme.atlassian.net|jira:APP-7"],
      contextHash: "abc123",
    });
    store.upsertConversation(full);
    expect(store.getConversation("conv-full")).toEqual(full);

    const minimal = conversation({ id: "conv-min", scopedKey: "page:doc-1" });
    store.upsertConversation(minimal);
    expect(store.getConversation("conv-min")).toEqual(minimal);
    const got = store.getConversation("conv-min");
    expect(got?.sessionId).toBeUndefined();
    expect(got?.cwd).toBeUndefined();
    expect(got?.error).toBeUndefined();
    expect(got?.turnStartedAt).toBeUndefined();
    expect(got?.contextHash).toBeUndefined();
    expect(got?.sources).toEqual([]);

    store.upsertConversation({
      ...full,
      status: "idle",
      sessionId: undefined,
      cwd: undefined,
      error: undefined,
      turnStartedAt: undefined,
      contextHash: undefined,
      turns: 0,
      sources: [],
    });
    const updated = store.getConversation("conv-full");
    expect(updated?.status).toBe("idle");
    expect(updated?.turns).toBe(0);
    expect(updated?.sessionId).toBeUndefined();
    expect(updated?.cwd).toBeUndefined();
    expect(updated?.error).toBeUndefined();
    expect(updated?.turnStartedAt).toBeUndefined();
    expect(updated?.contextHash).toBeUndefined();
    expect(updated?.sources).toEqual([]);

    expect(store.getConversation("missing")).toBeNull();
  });

  test("orders active conversations first, then by latest activity", () => {
    const page = "jira:APP-7";
    store.upsertConversation(conversation({ id: "failed", status: "failed", lastActiveAt: 900 }));
    store.upsertConversation(conversation({ id: "stopped", status: "stopped", lastActiveAt: 800 }));
    store.upsertConversation(conversation({ id: "idle", status: "idle", lastActiveAt: 700 }));
    store.upsertConversation(conversation({ id: "working", status: "working", lastActiveAt: 500 }));
    store.upsertConversation(conversation({ id: "starting", status: "starting", lastActiveAt: 400 }));
    store.upsertConversation(conversation({ id: "waiting", status: "waiting", lastActiveAt: 300 }));
    store.upsertConversation(conversation({ id: "other-working", scopedKey: "notion:doc-1", status: "working", lastActiveAt: 600 }));
    store.upsertConversation(conversation({ id: "other-starting", scopedKey: "notion:doc-1", status: "starting", lastActiveAt: 450 }));
    store.upsertConversation(conversation({ id: "other-failed", scopedKey: "notion:doc-1", status: "failed", lastActiveAt: 1000 }));

    expect(ids(store.listConversations(page))).toEqual([
      "working",
      "starting",
      "waiting",
      "failed",
      "stopped",
      "idle",
    ]);
    expect(ids(store.listActiveConversations())).toEqual([
      "other-working",
      "working",
      "other-starting",
      "starting",
      "waiting",
    ]);
    expect(store.listConversations("github:pr:2")).toEqual([]);
  });

  test("finds a running conversation on a page, excepting one id", () => {
    store.upsertConversation(conversation({ id: "idle", status: "idle", lastActiveAt: 900 }));
    store.upsertConversation(conversation({ id: "working", status: "working", lastActiveAt: 500 }));
    store.upsertConversation(conversation({ id: "starting", status: "starting", lastActiveAt: 400 }));
    store.upsertConversation(conversation({ id: "waiting", scopedKey: "notion:doc-1", status: "waiting", lastActiveAt: 300 }));
    store.upsertConversation(conversation({ id: "failed", scopedKey: "github:pr:2", status: "failed", lastActiveAt: 800 }));

    expect(store.findRunningConversation("jira:APP-7")?.id).toBe("working");
    expect(store.findRunningConversation("jira:APP-7", "working")?.id).toBe("starting");
    expect(store.findRunningConversation("jira:APP-7", "starting")?.id).toBe("working");
    expect(store.findRunningConversation("notion:doc-1")?.id).toBe("waiting");
    expect(store.findRunningConversation("notion:doc-1", "waiting")).toBeNull();
    expect(store.findRunningConversation("github:pr:2")).toBeNull();
  });

  test("reconciles interrupted conversations to failed", () => {
    store.upsertConversation(conversation({ id: "starting", status: "starting", turnStartedAt: 10, lastActiveAt: 500, turns: 2 }));
    store.upsertConversation(conversation({ id: "working", status: "working", turnStartedAt: 20, lastActiveAt: 400, turns: 3 }));
    store.upsertConversation(conversation({ id: "waiting", status: "waiting", lastActiveAt: 300, turns: 4 }));
    store.upsertConversation(conversation({ id: "idle", status: "idle", lastActiveAt: 200 }));
    store.upsertConversation(conversation({ id: "stopped", status: "stopped", lastActiveAt: 100 }));
    store.upsertConversation(conversation({ id: "failed", status: "failed", error: "old error", lastActiveAt: 50 }));

    const reconciled = store.reconcileInterruptedConversations();
    expect(ids(reconciled)).toEqual(["starting", "working", "waiting"]);
    for (const row of reconciled) {
      expect(row.status).toBe("failed");
      expect(row.error).toBe("Clip restarted while this was running.");
      expect(row.turnStartedAt).toBeUndefined();
      expect(store.getConversation(row.id)).toEqual(row);
    }
    expect(store.getConversation("working")?.turns).toBe(3);
    expect(store.getConversation("idle")?.status).toBe("idle");
    expect(store.getConversation("stopped")?.status).toBe("stopped");
    expect(store.getConversation("failed")?.error).toBe("old error");
    expect(store.reconcileInterruptedConversations()).toEqual([]);
  });

  test("deletes conversations on the page or that saw the source", () => {
    store.upsertConversation(conversation({ id: "on-page", scopedKey: "p=work;t=acme.atlassian.net|jira:APP-7" }));
    store.upsertConversation(conversation({ id: "on-page-other-profile", scopedKey: "p=personal;t=acme.atlassian.net|jira:APP-7" }));
    store.upsertConversation(
      conversation({
        id: "saw-source",
        scopedKey: "notion:doc-1",
        sources: ["p=personal;t=acme.atlassian.net|jira:APP-7"],
      }),
    );
    store.upsertConversation(conversation({ id: "unrelated", scopedKey: "notion:doc-2", sources: ["notion:page:doc-3"] }));

    const deleted = store.deleteConversationsTouching("p=another;t=acme.atlassian.net|jira:APP-7");
    expect(ids(deleted).sort()).toEqual(["on-page", "on-page-other-profile", "saw-source"]);
    expect(deleted.find((row) => row.id === "saw-source")?.sources).toEqual([
      "p=personal;t=acme.atlassian.net|jira:APP-7",
    ]);
    expect(store.getConversation("on-page")).toBeNull();
    expect(store.getConversation("on-page-other-profile")).toBeNull();
    expect(store.getConversation("saw-source")).toBeNull();
    expect(store.getConversation("unrelated")?.id).toBe("unrelated");
    expect(store.deleteConversationsTouching("p=another;t=acme.atlassian.net|jira:APP-7")).toEqual([]);

    store.upsertConversation(conversation({ id: "bare-page", scopedKey: "jira:APP-8" }));
    store.upsertConversation(conversation({ id: "saw-bare", scopedKey: "github:pr:2", sources: ["jira:APP-8"] }));
    store.upsertConversation(
      conversation({
        id: "saw-scoped",
        scopedKey: "github:pr:3",
        sources: ["p=work;t=acme.atlassian.net|jira:APP-8"],
      }),
    );
    store.upsertConversation(conversation({ id: "keep", scopedKey: "notion:doc-4" }));

    expect(ids(store.deleteConversationsTouching("jira:APP-8")).sort()).toEqual(["bare-page", "saw-bare", "saw-scoped"]);
    expect(store.getConversation("keep")?.id).toBe("keep");
    expect(store.getConversation("unrelated")?.id).toBe("unrelated");
  });

  test("opens a database from before the conversations table and keeps its data", () => {
    const oldDir = path.join(root, "old-state");
    fs.mkdirSync(oldDir);
    const old = new Database(path.join(oldDir, "clip.db"), { create: true });
    old.exec(`
      CREATE TABLE factual_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    old.prepare("INSERT INTO factual_events (task_id, kind, summary, created_at) VALUES (?, ?, ?, ?)").run(
      "task-old",
      "note",
      "before upgrade",
      123,
    );
    old.close();

    const events = (): unknown[] => {
      const db = new Database(path.join(oldDir, "clip.db"));
      const rows = db.query("SELECT summary FROM factual_events WHERE task_id = ?").all("task-old");
      db.close();
      return rows;
    };

    const reopened = new ClipStore(oldDir);
    expect(events()).toEqual([{ summary: "before upgrade" }]);
    reopened.upsertConversation(conversation({ id: "conv-old", scopedKey: "github:pr:5" }));
    reopened.close();

    const again = new ClipStore(oldDir);
    expect(again.getConversation("conv-old")?.scopedKey).toBe("github:pr:5");
    expect(events()).toEqual([{ summary: "before upgrade" }]);
    again.close();
  });
});
