import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  keyToSessionId,
  type ClipNotification,
  type ConversationStatus,
  type DecisionRecord,
  type DurableTask,
  type RecallResultItem,
  type TaskRun,
} from "@clip/shared";
import { bareKey, withoutProfile } from "./identity.ts";
import { ensureDir } from "./paths.ts";
import type { Access } from "./recall.ts";

export interface ConversationRow {
  id: string;
  taskId: string;
  scopedKey: string;
  agent: string;
  sessionId?: string;
  cwd?: string;
  title: string;
  status: ConversationStatus;
  error?: string;
  createdAt: number;
  lastActiveAt: number;
  turnStartedAt?: number;
  turns: number;
  sources: string[];
  contextHash?: string;
}

const CONVERSATION_COLUMNS =
  "id, task_id, scoped_key, agent, session_id, cwd, title, status, error, created_at, last_active_at, turn_started_at, turns, sources, context_hash";

interface ConversationDbRow {
  id: string;
  task_id: string;
  scoped_key: string;
  agent: string;
  session_id: string | null;
  cwd: string | null;
  title: string;
  status: ConversationStatus;
  error: string | null;
  created_at: number;
  last_active_at: number;
  turn_started_at: number | null;
  turns: number;
  sources: string;
  context_hash: string | null;
}

function toConversationRow(row: ConversationDbRow): ConversationRow {
  return {
    id: row.id,
    taskId: row.task_id,
    scopedKey: row.scoped_key,
    agent: row.agent,
    sessionId: row.session_id ?? undefined,
    cwd: row.cwd ?? undefined,
    title: row.title,
    status: row.status,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    turnStartedAt: row.turn_started_at ?? undefined,
    turns: row.turns,
    sources: JSON.parse(row.sources) as string[],
    contextHash: row.context_hash ?? undefined,
  };
}

export interface FactualEventRecord {
  id: number;
  taskId: string;
  runId?: string;
  kind: string;
  summary: string;
  payload?: Record<string, unknown>;
  createdAt: number;
}

/** Everything a decision's wording may draw on. */
export function decisionSources(decision: DecisionRecord): string[] {
  return [...decision.evidenceLinks.map((link) => link.sourceKey), ...(decision.sources ?? [])];
}

export class ClipStore {
  private readonly db: Database;
  readonly dbPath: string;
  readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    ensureDir(stateDir);
    this.dbPath = path.join(stateDir, "clip.db");
    this.db = new Database(this.dbPath, { create: true });
    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        scoped_key TEXT NOT NULL,
        artifact_key TEXT NOT NULL,
        legacy_key TEXT,
        kind TEXT NOT NULL,
        focus_id TEXT,
        return_url TEXT,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_scoped_key ON tasks(scoped_key);
      CREATE INDEX IF NOT EXISTS idx_tasks_artifact_key ON tasks(artifact_key);
      CREATE INDEX IF NOT EXISTS idx_tasks_legacy_key ON tasks(legacy_key);

      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        submission_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

      -- One row per user submission. A follow-up points at the run it was sent to.
      CREATE TABLE IF NOT EXISTS submissions (
        submission_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      -- Page text at the last review and at the last observation.
      CREATE TABLE IF NOT EXISTS source_text (
        task_id TEXT PRIMARY KEY,
        reviewed TEXT,
        observed TEXT
      );

      -- Sources behind each entry Clip wrote to a memory.md, by the ID in its comment.
      CREATE TABLE IF NOT EXISTS memory_entries (
        entry_id TEXT PRIMARY KEY,
        sources TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT,
        acted INTEGER NOT NULL DEFAULT 0,
        read INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_task_id ON notifications(task_id);

      CREATE TABLE IF NOT EXISTS revoked_sources (
        source_key TEXT PRIMARY KEY,
        revoked_at INTEGER NOT NULL,
        reason TEXT
      );

      CREATE TABLE IF NOT EXISTS factual_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_task_id ON factual_events(task_id);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        scoped_key TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT,
        cwd TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        turn_started_at INTEGER,
        turns INTEGER NOT NULL,
        sources TEXT NOT NULL,
        context_hash TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_scoped_key_status ON conversations(scoped_key, status);
      CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations(status);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        task_id UNINDEXED,
        artifact_key UNINDEXED,
        source UNINDEXED,
        sources UNINDEXED,
        provenance UNINDEXED,
        updated_at UNINDEXED,
        body
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  // ---- Tasks ----

  upsertTask(task: DurableTask): void {
    const stmt = this.db.prepare(`
      INSERT INTO tasks (task_id, scoped_key, artifact_key, legacy_key, kind, focus_id, return_url, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        scoped_key = excluded.scoped_key,
        artifact_key = excluded.artifact_key,
        legacy_key = excluded.legacy_key,
        kind = excluded.kind,
        focus_id = excluded.focus_id,
        return_url = excluded.return_url,
        updated_at = excluded.updated_at,
        data = excluded.data
    `);
    stmt.run(
      task.taskId,
      task.scopedKey,
      task.artifactKey,
      task.legacyKey ?? null,
      task.kind,
      task.focus?.id ?? null,
      task.returnUrl ?? null,
      task.updatedAt,
      JSON.stringify(task),
    );
    this.reindexTaskMemory(task);
  }

  getTask(taskId: string): DurableTask | null {
    const row = this.db
      .prepare("SELECT data FROM tasks WHERE task_id = ?")
      .get(taskId) as { data: string } | null;
    return row ? (JSON.parse(row.data) as DurableTask) : null;
  }

  findTasksByScopedKey(scopedKey: string): DurableTask[] {
    const rows = this.db
      .prepare("SELECT data FROM tasks WHERE scoped_key = ? ORDER BY updated_at DESC")
      .all(scopedKey) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as DurableTask);
  }

  /** Every task on an item regardless of tenant or profile; callers must filter by scope. */
  findTasksByArtifactKey(artifactKey: string): DurableTask[] {
    const rows = this.db
      .prepare("SELECT data FROM tasks WHERE artifact_key = ? ORDER BY updated_at DESC")
      .all(artifactKey) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as DurableTask);
  }

  deleteTask(taskId: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM tasks WHERE task_id = ?").run(taskId);
      this.db.prepare("DELETE FROM source_text WHERE task_id = ?").run(taskId);
      this.db.prepare("DELETE FROM memory_fts WHERE task_id = ?").run(taskId);
    })();
  }

  getSourceText(taskId: string): { reviewed?: string; observed?: string } {
    const row = this.db
      .prepare("SELECT reviewed, observed FROM source_text WHERE task_id = ?")
      .get(taskId) as { reviewed: string | null; observed: string | null } | null;
    return { reviewed: row?.reviewed ?? undefined, observed: row?.observed ?? undefined };
  }

  setSourceText(taskId: string, text: { reviewed?: string; observed?: string }): void {
    this.db
      .prepare("INSERT OR REPLACE INTO source_text (task_id, reviewed, observed) VALUES (?, ?, ?)")
      .run(taskId, text.reviewed ?? null, text.observed ?? null);
  }

  /** Run several writes as one: all of them happen or none do. */
  transaction(work: () => void): void {
    this.db.transaction(work)();
  }

  listTasks(limit = 200): DurableTask[] {
    const rows = this.db
      .prepare("SELECT data FROM tasks ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as DurableTask);
  }

  // ---- Runs ----

  upsertRun(run: TaskRun): void {
    const stmt = this.db.prepare(`
      INSERT INTO runs (run_id, task_id, submission_id, status, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        updated_at = excluded.updated_at,
        data = excluded.data
    `);
    stmt.run(
      run.runId,
      run.taskId,
      run.submissionId,
      run.status,
      run.settledAt ?? run.startedAt ?? run.createdAt,
      JSON.stringify(run),
    );
  }

  getRun(runId: string): TaskRun | null {
    const row = this.db
      .prepare("SELECT data FROM runs WHERE run_id = ?")
      .get(runId) as { data: string } | null;
    return row ? (JSON.parse(row.data) as TaskRun) : null;
  }

  getRunIdBySubmission(submissionId: string): string | undefined {
    const row = this.db
      .prepare("SELECT run_id FROM submissions WHERE submission_id = ?")
      .get(submissionId) as { run_id: string } | null;
    return row?.run_id;
  }

  /** Persist a submission together with the run that will carry it. */
  recordSubmission(submissionId: string, run: TaskRun): void {
    this.db.transaction(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO submissions (submission_id, run_id, created_at) VALUES (?, ?, ?)")
        .run(submissionId, run.runId, Date.now());
      this.upsertRun(run);
    })();
  }

  forgetSubmission(submissionId: string): void {
    this.db.prepare("DELETE FROM submissions WHERE submission_id = ?").run(submissionId);
  }

  listRunsForTask(taskId: string): TaskRun[] {
    const rows = this.db
      .prepare("SELECT data FROM runs WHERE task_id = ? ORDER BY updated_at DESC")
      .all(taskId) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as TaskRun);
  }

  /** Every unfinished run, however old. */
  listOpenRuns(): TaskRun[] {
    const rows = this.db
      .prepare("SELECT data FROM runs WHERE status IN ('queued', 'starting', 'running', 'needs_input') ORDER BY updated_at DESC")
      .all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as TaskRun);
  }

  listFinishedRuns(limit: number): TaskRun[] {
    const rows = this.db
      .prepare("SELECT data FROM runs WHERE status IN ('completed', 'failed', 'unknown') ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as TaskRun);
  }

  /** Tasks with an announced approval that is still undecided. */
  listTasksAwaitingApproval(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT task_id FROM notifications WHERE acted = 0 AND json_extract(data, '$.kind') = 'approval'")
      .all() as Array<{ task_id: string }>;
    return rows.map((r) => r.task_id);
  }

  /**
   * Close runs whose process died with a previous daemon. Their side effects cannot be known, so
   * they become "unknown" and nothing is replayed.
   */
  reconcileInterruptedRuns(): TaskRun[] {
    const rows = this.db
      .prepare(
        "SELECT data FROM runs WHERE status IN ('queued', 'starting', 'running', 'needs_input')",
      )
      .all() as Array<{ data: string }>;

    const reconciled: TaskRun[] = [];
    const now = Date.now();

    for (const row of rows) {
      const run = JSON.parse(row.data) as TaskRun;
      const waiting = run.pendingRequest?.status === "pending";
      run.status = "unknown";
      run.settledAt = now;
      run.error = waiting
        ? "Clip restarted while this run was waiting for your answer. The request can no longer be answered and nothing was repeated."
        : run.acknowledged
          ? "Clip restarted while this run was working. Check what it finished before asking again; nothing was repeated."
          : "Clip restarted before the agent confirmed this prompt. It may not have started; nothing was repeated.";
      for (const request of [run.pendingRequest, ...(run.queuedRequests ?? [])]) {
        if (request?.status === "pending") request.status = "expired";
      }
      run.events.push({ seq: run.events.length + 1, type: "reconciled", message: run.error, timestamp: now });

      this.upsertRun(run);
      this.recordEvent(run.taskId, "run_reconciled", run.error, { status: run.status }, run.runId);

      const task = this.getTask(run.taskId);
      if (task && task.activeRunId === run.runId) {
        task.activeRunId = undefined;
        task.updatedAt = now;
        this.upsertTask(task);
      }

      reconciled.push(run);
    }

    return reconciled;
  }

  // ---- Conversations ----

  getConversation(id: string): ConversationRow | null {
    const row = this.db
      .prepare(`SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = ?`)
      .get(id) as ConversationDbRow | null;
    return row ? toConversationRow(row) : null;
  }

  upsertConversation(row: ConversationRow): void {
    this.db
      .prepare(`
        INSERT INTO conversations (
          id, task_id, scoped_key, agent, session_id, cwd, title, status, error,
          created_at, last_active_at, turn_started_at, turns, sources, context_hash
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          task_id = excluded.task_id,
          scoped_key = excluded.scoped_key,
          agent = excluded.agent,
          session_id = excluded.session_id,
          cwd = excluded.cwd,
          title = excluded.title,
          status = excluded.status,
          error = excluded.error,
          created_at = excluded.created_at,
          last_active_at = excluded.last_active_at,
          turn_started_at = excluded.turn_started_at,
          turns = excluded.turns,
          sources = excluded.sources,
          context_hash = excluded.context_hash
      `)
      .run(
        row.id,
        row.taskId,
        row.scopedKey,
        row.agent,
        row.sessionId ?? null,
        row.cwd ?? null,
        row.title,
        row.status,
        row.error ?? null,
        row.createdAt,
        row.lastActiveAt,
        row.turnStartedAt ?? null,
        row.turns,
        JSON.stringify(row.sources),
        row.contextHash ?? null,
      );
  }

  /** Running or waiting conversations first, then latest activity. */
  listConversations(scopedKey: string): ConversationRow[] {
    const rows = this.db
      .prepare(
        `SELECT ${CONVERSATION_COLUMNS} FROM conversations
         WHERE scoped_key = ?
         ORDER BY CASE WHEN status IN ('starting', 'working', 'waiting') THEN 0 ELSE 1 END, last_active_at DESC`,
      )
      .all(scopedKey) as ConversationDbRow[];
    return rows.map(toConversationRow);
  }

  listActiveConversations(): ConversationRow[] {
    const rows = this.db
      .prepare(
        `SELECT ${CONVERSATION_COLUMNS} FROM conversations
         WHERE status IN ('starting', 'working', 'waiting')
         ORDER BY last_active_at DESC`,
      )
      .all() as ConversationDbRow[];
    return rows.map(toConversationRow);
  }

  findRunningConversation(scopedKey: string, exceptId?: string): ConversationRow | null {
    const row = this.db
      .prepare(
        `SELECT ${CONVERSATION_COLUMNS} FROM conversations
         WHERE scoped_key = ? AND status IN ('starting', 'working', 'waiting') AND (? IS NULL OR id != ?)
         ORDER BY last_active_at DESC
         LIMIT 1`,
      )
      .get(scopedKey, exceptId ?? null, exceptId ?? null) as ConversationDbRow | null;
    return row ? toConversationRow(row) : null;
  }

  reconcileInterruptedConversations(): ConversationRow[] {
    const rows = this.db
      .prepare(
        `SELECT ${CONVERSATION_COLUMNS} FROM conversations
         WHERE status IN ('starting', 'working', 'waiting')
         ORDER BY last_active_at DESC`,
      )
      .all() as ConversationDbRow[];
    const reconciled: ConversationRow[] = [];
    for (const row of rows) {
      const conversation = toConversationRow(row);
      conversation.status = "failed";
      conversation.error = "Clip restarted while this was running.";
      conversation.turnStartedAt = undefined;
      this.upsertConversation(conversation);
      reconciled.push(conversation);
    }
    return reconciled;
  }

  /** The latest conversations that are not running, on every page. */
  listLatestConversations(limit: number): ConversationRow[] {
    const rows = this.db
      .prepare(
        `SELECT ${CONVERSATION_COLUMNS} FROM conversations
         WHERE status NOT IN ('starting', 'working', 'waiting')
         ORDER BY last_active_at DESC
         LIMIT ?`,
      )
      .all(limit) as ConversationDbRow[];
    return rows.map(toConversationRow);
  }

  hasConversations(taskId: string): boolean {
    return this.db.prepare("SELECT 1 FROM conversations WHERE task_id = ? LIMIT 1").get(taskId) !== null;
  }

  /** A task moved to another key (the browser profile became known) takes its conversations along. */
  moveConversations(taskId: string, scopedKey: string): void {
    this.db.prepare("UPDATE conversations SET scoped_key = ? WHERE task_id = ?").run(scopedKey, taskId);
  }

  /** Conversations on the page, or that saw the source; returns them so processes can be closed. */
  deleteConversationsTouching(sourceKey: string): ConversationRow[] {
    const matches = this.sourceMatcher(sourceKey);
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(`SELECT ${CONVERSATION_COLUMNS} FROM conversations`)
        .all() as ConversationDbRow[];
      const doomed = rows
        .map(toConversationRow)
        .filter((row) => matches(row.scopedKey) || row.sources.some(matches));
      const remove = this.db.prepare("DELETE FROM conversations WHERE id = ?");
      for (const row of doomed) remove.run(row.id);
      return doomed;
    })();
  }

  // ---- Notifications ----

  upsertNotification(notification: ClipNotification): void {
    const stmt = this.db.prepare(`
      INSERT INTO notifications (id, task_id, run_id, acted, read, created_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        acted = excluded.acted,
        read = excluded.read,
        data = excluded.data
    `);
    stmt.run(
      notification.id,
      notification.taskId,
      notification.runId ?? null,
      notification.acted ? 1 : 0,
      notification.read ? 1 : 0,
      notification.createdAt,
      JSON.stringify(notification),
    );
  }

  getNotification(id: string): ClipNotification | null {
    const row = this.db
      .prepare("SELECT data FROM notifications WHERE id = ?")
      .get(id) as { data: string } | null;
    return row ? (JSON.parse(row.data) as ClipNotification) : null;
  }

  listNotifications(limit = 50): ClipNotification[] {
    const rows = this.db
      .prepare("SELECT data FROM notifications ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as ClipNotification);
  }

  // ---- Revocation ----

  /**
   * Returns the tasks whose memory or transcript may hold content from the source. Access is
   * removed for the item in every browser profile, including ones that open it later.
   */
  revokeSource(sourceKey: string, reason?: string): DurableTask[] {
    const key = withoutProfile(sourceKey);
    return this.db.transaction(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO revoked_sources (source_key, revoked_at, reason) VALUES (?, ?, ?)")
        .run(key, Date.now(), reason ?? null);
      const touched = this.tasksTouching(key);
      for (const task of touched) {
        task.sessionTainted = true;
        task.ptySessionKey = keyToSessionId(`${task.taskId}-${crypto.randomBytes(3).toString("hex")}`);
        // Also rebuilds this task's search rows without the revoked content.
        this.upsertTask(task);
      }
      return touched;
    })();
  }

  restoreSourceAccess(sourceKey: string): DurableTask[] {
    const key = withoutProfile(sourceKey);
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM revoked_sources WHERE source_key = ?").run(key);
      const touched = this.tasksTouching(key);
      for (const task of touched) this.upsertTask(task);
      return touched;
    })();
  }

  private tasksTouching(key: string): DurableTask[] {
    const rows = this.db.prepare("SELECT data FROM tasks").all() as Array<{ data: string }>;
    const matches = this.sourceMatcher(key);
    return rows
      .map((r) => JSON.parse(r.data) as DurableTask)
      .filter((task) => [...this.knowledgeOf(task)].some(matches));
  }

  /** Whether a stored key refers to the same item as `sourceKey`, ignoring profile and account. */
  private sourceMatcher(sourceKey: string): (candidate: string) => boolean {
    const key = withoutProfile(sourceKey);
    return (candidate) => withoutProfile(candidate) === key || bareKey(candidate) === key;
  }

  /** Every source whose content this task's saved data may contain, its own page included. */
  knowledgeOf(task: DurableTask): Set<string> {
    const keys = new Set([task.scopedKey, ...(task.exposedSources ?? [])]);
    for (const entry of [...task.decisions, ...task.failedAttempts, ...task.pendingQuestions]) {
      for (const key of entry.sources ?? []) keys.add(key);
    }
    for (const decision of task.decisions) {
      for (const link of decision.evidenceLinks) keys.add(link.sourceKey);
    }
    for (const run of this.listRunsForTask(task.taskId)) {
      for (const key of run.exposedSources ?? []) keys.add(key);
    }
    return keys;
  }

  recordMemoryEntry(entryId: string, sources: Iterable<string>): void {
    this.db
      .prepare("INSERT OR REPLACE INTO memory_entries (entry_id, sources) VALUES (?, ?)")
      .run(entryId, JSON.stringify([...new Set(sources)]));
  }

  memoryEntrySources(entryId: string): string[] {
    const row = this.db.prepare("SELECT sources FROM memory_entries WHERE entry_id = ?").get(entryId) as {
      sources: string;
    } | null;
    return row ? (JSON.parse(row.sources) as string[]) : [];
  }

  /** What access removal hides right now. */
  access(): Access {
    const revoked = this.revocations();
    return { revoked, hidden: (entryId) => revoked(this.memoryEntrySources(entryId)) };
  }

  /** The one test for removed access: true if any of the given sources is revoked. */
  revocations(): (sourceKeys: Iterable<string>) => boolean {
    const rows = this.db.prepare("SELECT source_key FROM revoked_sources").all() as Array<{ source_key: string }>;
    const revoked = new Set(rows.map((r) => r.source_key));
    return (sourceKeys) => {
      if (revoked.size === 0) return false;
      for (const key of sourceKeys) {
        if (revoked.has(withoutProfile(key)) || revoked.has(bareKey(key))) return true;
      }
      return false;
    };
  }

  // ---- Factual Events ----

  recordEvent(
    taskId: string,
    kind: string,
    summary: string,
    payload?: Record<string, unknown>,
    runId?: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO factual_events (task_id, run_id, kind, summary, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        runId ?? null,
        kind,
        summary,
        payload ? JSON.stringify(payload) : null,
        Date.now(),
      );
  }

  listEvents(taskId: string, limit = 50): FactualEventRecord[] {
    const rows = this.db
      .prepare(
        "SELECT id, task_id, run_id, kind, summary, payload, created_at FROM factual_events WHERE task_id = ? ORDER BY id DESC LIMIT ?",
      )
      .all(taskId, limit) as Array<{
      id: number;
      task_id: string;
      run_id: string | null;
      kind: string;
      summary: string;
      payload: string | null;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      runId: r.run_id ?? undefined,
      kind: r.kind,
      summary: r.summary,
      payload: r.payload ? (JSON.parse(r.payload) as Record<string, unknown>) : undefined,
      createdAt: r.created_at,
    }));
  }

  // ---- FTS5 Offline Recall ----

  private reindexTaskMemory(task: DurableTask): void {
    this.db.prepare("DELETE FROM memory_fts WHERE task_id = ?").run(task.taskId);
    const revoked = this.revocations();
    if (revoked([task.scopedKey])) return;

    const statement = this.db.prepare(
      "INSERT INTO memory_fts (task_id, artifact_key, source, provenance, updated_at, body, sources) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const add = (source: string, provenance: string, updatedAt: number, body: string, sources: string[] = []) => {
      if (revoked(sources)) return;
      statement.run(task.taskId, task.scopedKey, `${task.label}/${source}`, provenance, updatedAt, body, JSON.stringify(sources));
    };

    const runs = this.listRunsForTask(task.taskId);
    // The objective is the first prompt, which may quote what a suggestion showed at the time.
    if (task.objective) add("objective", "user-confirmed", task.updatedAt, task.objective, runs.at(-1)?.exposedSources);

    for (const run of runs.slice(0, 5)) {
      if (!run.outputText) continue;
      const body = `${run.prompt}\n${run.outputText.slice(0, 1_000)}`;
      add("run", "agent-proposed", run.settledAt ?? run.createdAt, body, run.exposedSources);
    }

    for (const d of task.decisions) {
      const provenance = d.status === "confirmed" ? "user-confirmed" : "agent-proposed";
      add("decision", provenance, d.updatedAt, d.rationale ? `${d.text}: ${d.rationale}` : d.text, decisionSources(d));
    }

    for (const f of task.failedAttempts) {
      const body = f.retryCondition
        ? `Failed: ${f.summary} (${f.reason}). Retry when: ${f.retryCondition}`
        : `Failed: ${f.summary} (${f.reason})`;
      add("failed-attempt", "observed", f.timestamp, body, f.sources);
    }

    for (const q of task.pendingQuestions) {
      add("question", "observed", q.createdAt, q.answer ? `Q: ${q.question} A: ${q.answer}` : `Open question: ${q.question}`, q.sources);
    }
  }

  searchRecall(
    query: string,
    opts: { taskId?: string; linkedKeys?: string[]; limit?: number; linkedOnly?: boolean } = {},
  ): RecallResultItem[] {
    const terms = query
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_\-\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (terms.length === 0) return [];

    const limit = opts.limit ?? 20;
    const ftsQuery = terms.map((t) => `"${t}"*`).join(" OR ");
    const revoked = this.revocations();
    const linkedSet = new Set(opts.linkedKeys ?? []);

    let rows: Array<{
      task_id: string;
      artifact_key: string;
      source: string;
      sources: string;
      provenance: string;
      updated_at: number;
      body: string;
      rank: number;
    }> = [];

    try {
      rows = this.db
        .prepare(
          `SELECT task_id, artifact_key, source, sources, provenance, updated_at, body, bm25(memory_fts) as rank
           FROM memory_fts
           WHERE memory_fts MATCH ?
           ORDER BY rank
           LIMIT ?`,
        )
        .all(ftsQuery, opts.linkedOnly ? -1 : limit * 3) as typeof rows;
    } catch {
      return [];
    }

    const now = Date.now();
    const scored: RecallResultItem[] = [];
    for (const r of rows) {
      if (revoked([r.artifact_key])) continue;
      if (opts.linkedOnly && r.task_id !== opts.taskId && !linkedSet.has(r.artifact_key)) continue;

      // bm25 is negative, and further from zero is a better match.
      let score = Math.min(10, Math.abs(r.rank));
      if (opts.taskId && r.task_id === opts.taskId) score += 20;
      if (linkedSet.has(r.artifact_key)) score += 10;
      if (r.provenance === "user-confirmed") score += 4;
      else if (r.provenance === "observed") score += 2;

      const ageDays = Math.max(0, (now - (Number(r.updated_at) || now)) / 86_400_000);
      score += Math.max(0, 3 - ageDays * 0.1);

      scored.push({
        taskId: r.task_id,
        artifactKey: r.artifact_key,
        source: r.source,
        excerpt: r.body,
        score,
        sources: [r.artifact_key, ...(JSON.parse(r.sources) as string[])],
        provenance: r.provenance as RecallResultItem["provenance"],
        updatedAt: Number(r.updated_at) || undefined,
      });
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
