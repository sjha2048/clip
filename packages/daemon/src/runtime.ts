/**
 * Durable tasks and their runs. `submitPrompt` is the only method that starts or prompts a
 * harness; everything else works from stored state and what the browser companion captured.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  keyToSessionId,
  parseArtifact,
  parseScopedArtifact,
  type Artifact,
  type BindingCandidate,
  type ClipNotification,
  type DecisionRecord,
  type DurableTask,
  type EvidenceLink,
  type HarnessDescriptor,
  type InvocationResult,
  type MemoryEntryInput,
  type MenuStatus,
  type ObservedSourceState,
  type RecallResultItem,
  type RunEvent,
  type ServerMessage,
  type SourceSnapshot,
  type TaskRun,
  type TaskRunStatus,
  type WorktreeInfo,
} from "@clip/shared";
import { loadApprovals, taskApprovalKey } from "./approvals.ts";
import { buildBrief } from "./brief.ts";
import { CompanionHub } from "./companion.ts";
import { resolveShellEnv } from "./config.ts";
import { writeArtifactContext } from "./context.ts";
import { chooseConfiguredHarness, installedHarnesses } from "./model-policy.ts";
import {
  createHarnessAdapters,
  DeliveryUncertainError,
  MAX_OUTPUT_CHARS,
  type HarnessAdapter,
  type HarnessStreamEvent,
  type PiRpcAdapterOptions,
} from "./harness/index.ts";
import { artifactDirId, linkedKey, privateDirId, withoutProfile } from "./identity.ts";
import { findDiscrepancies, findPrDependencies, linkedKeys, materialVersion } from "./links.ts";
import {
  appendMemoryEntry,
  deleteCaptures,
  ensureArtifactMemory,
  filterMemory,
  markMemoryEntrySuperseded,
  memoryEntryIds,
  openItemDir,
  readArtifactState,
  recallAcrossState,
  writeMemoryView,
} from "./memory.ts";
import {
  artifactDir,
  binDir,
  ensureDir,
  memoryMarkdownPath,
  memoryViewPath,
  prWorktreePath,
  workspaceDir,
} from "./paths.ts";
import { loadPins } from "./pins.ts";
import { dirOwner, listArtifactDirs, recallView } from "./recall.ts";
import { matchLocalRepo } from "./repo-match.ts";
import {
  DeterministicSuggestionRanker,
  getSourceAdapter,
  resolveSourceInvocation,
  type SourceCaptureInput,
  type SuggestionRanker,
} from "./sources/index.ts";
import { ClipStore, decisionSources } from "./store.ts";
import { getWorkstreamForArtifact } from "./workstreams.ts";
import { getWorktreeStatus } from "./worktrees.ts";

const FLUSH_INTERVAL_MS = 200;
const MENU_LIMIT = 15;
const MAX_RUN_EVENTS = 300;
const BROADCAST_EVENTS = 20;
const MAX_SNAPSHOTS = 50;

function isRunnableExecutable(file: string, env: Record<string, string>): boolean {
  let candidate = file;
  if (!path.isAbsolute(candidate)) {
    const found = (env.PATH ?? "")
      .split(path.delimiter)
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => path.join(dir, candidate))
      .find((entry) => {
        try {
          return fs.statSync(entry).isFile();
        } catch {
          return false;
        }
      });
    if (!found) return false;
    candidate = found;
  }
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Sources where separate passages are separate questions. Elsewhere the whole item is one task. */
const SPLITS_BY_FOCUS: Partial<Record<Artifact["kind"], true>> = { notion: true, confluence: true, page: true };

const TERMINAL: Partial<Record<TaskRunStatus, true>> = {
  completed: true,
  failed: true,
  cancelled: true,
  unknown: true,
};

export interface TaskRuntimeOptions {
  stateDir: string;
  harnessAdapters?: Map<string, HarnessAdapter>;
  /** Adapters for runs in "pty" mode. */
  terminalAdapters?: Map<string, HarnessAdapter>;
  defaultMode?: TaskRun["mode"];
  piOptions?: PiRpcAdapterOptions;
  suggestionRanker?: SuggestionRanker;
  /** Explicit environment, for tests and the daemon's resolved login shell env. */
  shellEnv?: Record<string, string>;
}

export interface PtyBinding {
  brief: string;
  memoryFile: string;
  env: Record<string, string>;
  sessionKey: string;
}

export interface SubmitInput {
  submissionId: string;
  taskId: string;
  prompt: string;
  continueTaskId?: string;
  harness?: string;
  mode?: "rpc" | "pty";
  snapshot?: SourceSnapshot;
}

interface Binding {
  task: DurableTask;
  snapshot: SourceSnapshot;
  /** Set when the user has to choose, with the reason why. */
  choice?: { reason: string; candidates: BindingCandidate[] };
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
}

function pushEvent(run: TaskRun, type: RunEvent["type"], message?: string, data?: Record<string, unknown>): void {
  if (run.events.length >= MAX_RUN_EVENTS) {
    // Tool activity is only shown live, so it goes first. The first event is the original prompt.
    const oldest = run.events.findIndex((e) => e.type === "tool");
    run.events.splice(oldest === -1 ? 1 : oldest, 1);
  }
  run.events.push({ seq: (run.events.at(-1)?.seq ?? 0) + 1, type, message, data, timestamp: Date.now() });
}

/** Take fields the baseline never had. A first observation is not a change. */
function fillBaseline(reviewed: ObservedSourceState, observed: ObservedSourceState): ObservedSourceState {
  const hadContent = reviewed.contentHash !== undefined || reviewed.structured !== undefined;
  return {
    ...reviewed,
    title: reviewed.title ?? observed.title,
    revision: reviewed.revision ?? observed.revision,
    contentHash: reviewed.contentHash ?? observed.contentHash,
    sectionHashes: reviewed.sectionHashes ?? observed.sectionHashes,
    structured:
      reviewed.structured || observed.structured ? { ...observed.structured, ...reviewed.structured } : undefined,
    coverage: hadContent ? reviewed.coverage : observed.coverage,
  };
}

export class TaskRuntime {
  readonly stateDir: string;
  readonly store: ClipStore;
  readonly companions = new CompanionHub();
  private readonly adapters: Record<TaskRun["mode"], Map<string, HarnessAdapter>>;
  private readonly defaultMode: TaskRun["mode"];
  private readonly ranker: SuggestionRanker;
  private readonly shellEnv?: Record<string, string>;
  private readonly listeners = new Set<(msg: ServerMessage) => void>();
  private readonly snapshots = new Map<string, SourceSnapshot>();
  /** Runs with a process. These objects are authoritative until the run ends. */
  private readonly live = new Map<string, TaskRun>();
  private readonly starts = new Set<Promise<void>>();
  private readonly pendingSubmissions = new Map<string, Promise<TaskRun>>();
  private readonly taskStartQueues = new Map<string, Promise<void>>();
  private readonly flushTimers = new Map<string, Timer>();
  private readonly unsubscribers: Array<() => void>;

  constructor(opts: TaskRuntimeOptions) {
    this.stateDir = opts.stateDir;
    this.store = new ClipStore(opts.stateDir);
    this.adapters = {
      rpc: opts.harnessAdapters ?? createHarnessAdapters(opts.piOptions),
      pty: opts.terminalAdapters ?? new Map(),
    };
    this.defaultMode = opts.defaultMode ?? "rpc";
    this.ranker = opts.suggestionRanker ?? new DeterministicSuggestionRanker();
    this.shellEnv = opts.shellEnv;
    const adapters = [...this.adapters.rpc.values(), ...this.adapters.pty.values()];
    this.unsubscribers = adapters.map((adapter) => adapter.onEvent((event) => this.handleHarnessEvent(event)));

    for (const run of this.store.reconcileInterruptedRuns()) {
      const task = this.store.getTask(run.taskId);
      if (task) this.notify(task, `${run.runId}-unknown`, "failed", `${task.label}: outcome unknown`, run.error!, run);
    }
    // Drafts saved while no daemon was listening have not been announced yet.
    for (const id of listArtifactDirs(this.stateDir)) {
      const taskId = /^clip-task-(task-[0-9a-f]+)$/.exec(id)?.[1];
      if (taskId) this.announceApprovals(taskApprovalKey(taskId));
    }
  }

  private availableHarnesses(env: Record<string, string>): HarnessDescriptor[] {
    const installed = installedHarnesses(env);
    const seen = new Set(installed.map((harness) => harness.id));
    for (const adapters of [this.adapters.rpc, this.adapters.pty]) {
      for (const [id, adapter] of adapters) {
        if (seen.has(id)) continue;
        const located = adapter.locate({ env });
        const executable = located.executablePath;
        if (!located.available || !executable || !isRunnableExecutable(executable, env)) continue;
        seen.add(id);
        installed.push({ id, label: located.label });
      }
    }
    return installed;
  }

  subscribe(listener: (msg: ServerMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Runs still working are left open in the store, so the next start reports them as unknown. */
  async shutdown(): Promise<void> {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
    for (const run of this.live.values()) this.store.upsertRun(run);
    await Promise.all(Array.from(this.adapters.rpc.values(), (adapter) => adapter.shutdownAll()));
    await Promise.all(this.starts);
    this.store.close();
  }

  // ---- Invocation ----

  async invoke(
    invocationId: string,
    input: SourceCaptureInput & { taskId?: string },
  ): Promise<InvocationResult> {
    // Opened from a notification or the menu bar: the page in front is irrelevant.
    if (input.taskId) {
      const task = this.requireTask(input.taskId);
      return this.describe(invocationId, { task, snapshot: this.snapshotOf(task) });
    }

    const captured = input.text || input.selection || input.structured;
    const captures = input.url && !captured ? await this.companions.request(input.url) : [];
    if (captures.length === 0) return this.describe(invocationId, this.bind(input));

    const bindings = captures.map(({ profile, capture }) =>
      this.bind({ ...input, ...capture, scope: { ...input.scope, profile } }),
    );
    const [first] = bindings;
    if (bindings.length === 1) return this.describe(invocationId, first!);
    const candidates = bindings.map(({ task, snapshot }, index) => {
      const work = this.hasHistory(task) ? `continue "${task.objective ?? task.decisions[0]?.text}"` : "no earlier work";
      return { task, snapshot, label: `Chrome profile ${index + 1}: ${work}` };
    });
    return this.describe(invocationId, {
      ...first!,
      choice: { reason: "This page is open in more than one Chrome profile.", candidates },
    });
  }

  /** Apply a later capture of the same item, for example text the user attaches by hand. */
  async refreshSource(
    invocationId: string,
    taskId: string,
    update: Partial<SourceSnapshot>,
  ): Promise<InvocationResult> {
    const task = this.requireTask(taskId);
    const previous = this.snapshotOf(task);
    const { snapshot, observedState } = resolveSourceInvocation({
      ...previous,
      ...update,
      url: update.url ?? previous.url ?? task.returnUrl,
      scope: task.scope,
      capturedAt: Date.now(),
    });
    if ((snapshot.artifact.scopedKey ?? snapshot.artifact.key) !== task.scopedKey) {
      throw new Error("That text is from a different page, so it was not attached.");
    }
    if (this.store.revocations()([task.scopedKey])) {
      throw new Error("You removed Clip's access to this page. Restore it before attaching content.");
    }
    this.observe(task, snapshot, observedState);
    return this.describe(invocationId, { task, snapshot });
  }

  acknowledgeChanges(taskId: string): DurableTask {
    const task = this.requireTask(taskId);
    task.reviewedState = task.observedState;
    task.pendingChanges = [];
    task.updatedAt = Date.now();
    const { observed } = this.store.getSourceText(taskId);
    this.store.setSourceText(taskId, { reviewed: observed, observed });
    this.store.upsertTask(task);
    this.store.recordEvent(taskId, "changes_reviewed", "User marked changes as reviewed");
    return task;
  }

  private hasHistory(task: DurableTask): boolean {
    return task.runIds.length > 0 || task.decisions.length > 0 || this.store.hasConversations(task.taskId);
  }

  private bind(input: SourceCaptureInput): Binding {
    let resolved = resolveSourceInvocation(input);
    const scopedKey = resolved.artifact.scopedKey ?? resolved.artifact.key;
    if (this.store.revocations()([scopedKey])) {
      resolved = resolveSourceInvocation({ url: input.url, scope: input.scope, accessState: "revoked" });
    }
    const { artifact, snapshot, observedState } = resolved;
    const own = this.store.findTasksByScopedKey(scopedKey);

    const splits = SPLITS_BY_FOCUS[artifact.kind];
    let focus = artifact.focus;
    if (splits && !focus?.id && snapshot.selection) {
      const id = crypto.createHash("sha256").update(snapshot.selection).digest("hex").slice(0, 12);
      focus = { kind: "selection", id: `sel-${id}`, excerpt: snapshot.selection.slice(0, 200) };
    }

    let task: DurableTask | undefined;
    if (!splits) {
      task = own[0];
    } else if (!focus?.id) {
      task = own.find((t) => t.activeRunId) ?? own.find((t) => !t.focus?.id) ?? own[0];
    } else {
      // An unused page-level task can take the first focus; any other task keeps its own subject.
      task =
        own.find((t) => t.focus?.id === focus.id) ?? own.find((t) => !t.focus?.id && !this.hasHistory(t));
      if (task) task.focus = { ...focus, excerpt: focus.excerpt ?? snapshot.selection?.slice(0, 200) };
    }

    if (!task) {
      const now = Date.now();
      task = {
        taskId: makeId("task"),
        artifactKey: artifact.key,
        scopedKey,
        kind: artifact.kind,
        label: artifact.label,
        focus: splits ? focus : artifact.focus,
        scope: artifact.scope,
        memoryId: this.openMemory(scopedKey, artifact),
        decisions: [],
        failedAttempts: [],
        pendingQuestions: [],
        evidenceLinks: [],
        pendingChanges: [],
        runIds: [],
        createdAt: now,
        updatedAt: now,
      };
    }
    this.observe(task, snapshot, observedState);

    // The same item may have history under another profile. Never pick that silently: without a
    // companion the profile is unknown, and with one only profile-less history can be adopted.
    if (own.some((t) => this.hasHistory(t))) return { task, snapshot };
    const earlier = this.store
      .findTasksByArtifactKey(artifact.key)
      .filter(
        (t) =>
          t.scopedKey !== scopedKey &&
          withoutProfile(t.scopedKey) === withoutProfile(scopedKey) &&
          (!artifact.scope?.profile || !t.scope?.profile) &&
          this.hasHistory(t),
      );
    if (earlier.length === 0) return { task, snapshot };
    return {
      task,
      snapshot,
      choice: {
        reason: "This page has earlier work, but Clip cannot tell which Chrome profile it belongs to.",
        candidates: [
          ...earlier.map((t) => ({ task: t, snapshot, label: `Continue "${t.objective ?? t.decisions[0]?.text}"` })),
          { task, snapshot, label: "Start fresh" },
        ],
      },
    };
  }

  /** Record what is visible now without marking anything as reviewed. */
  private observe(task: DurableTask, snapshot: SourceSnapshot, observed: ObservedSourceState): void {
    this.snapshots.delete(task.taskId);
    this.snapshots.set(task.taskId, snapshot);
    if (this.snapshots.size > MAX_SNAPSHOTS) this.snapshots.delete(this.snapshots.keys().next().value!);
    task.label = snapshot.title || !task.observedState ? snapshot.artifact.label : task.label;
    task.returnUrl = snapshot.url ?? task.returnUrl;
    task.updatedAt = Date.now();

    // Denied and revoked pages are "unavailable", so nothing about them is recorded.
    if (observed.coverage !== "unavailable") {
      const text = this.store.getSourceText(task.taskId);
      if (!task.reviewedState) {
        task.reviewedState = observed;
        task.observedState = observed;
        this.store.setSourceText(task.taskId, { reviewed: snapshot.text, observed: snapshot.text });
      } else {
        const changes = getSourceAdapter(task.kind).detectChanges(
          task.reviewedState,
          observed,
          text.reviewed,
          snapshot.text,
        );
        // A partial look cannot retract a change that was seen earlier.
        const kept =
          observed.coverage === "full"
            ? []
            : task.pendingChanges.filter((old) => !changes.some((c) => c.kind === old.kind && c.section === old.section));
        task.pendingChanges = [...changes, ...kept];
        task.reviewedState = fillBaseline(task.reviewedState, observed);

        const last = task.observedState;
        const sawContent = observed.contentHash !== undefined || observed.structured !== undefined;
        task.observedState =
          sawContent || !last
            ? { ...observed, structured: observed.structured && { ...last?.structured, ...observed.structured } }
            : { ...last, url: observed.url, title: observed.title ?? last.title, revision: observed.revision ?? last.revision };
        this.store.setSourceText(task.taskId, {
          reviewed: text.reviewed ?? snapshot.text,
          observed: snapshot.text ?? text.observed,
        });
      }
    }
    this.store.upsertTask(task);
  }

  private snapshotOf(task: DurableTask): SourceSnapshot {
    return (
      this.snapshots.get(task.taskId) ?? {
        artifact: {
          ...parseScopedArtifact(task.returnUrl, task.label, { scope: task.scope }),
          key: task.artifactKey,
          scopedKey: task.scopedKey,
          kind: task.kind,
          label: task.label,
          url: task.returnUrl,
          focus: task.focus,
          scope: task.scope,
        },
        url: task.returnUrl,
        title: task.observedState?.title,
        revision: task.observedState?.revision,
        coverage: "url-only",
        coverageNote: "Showing saved context; the page has not been read again.",
        accessState: "authorized",
        capturedAt: task.observedState?.observedAt ?? task.updatedAt,
      }
    );
  }

  /** The parts of a task that may be quoted in a prompt. */
  private withoutRevoked(task: DurableTask): DurableTask {
    const revoked = this.store.revocations();
    if (revoked([task.scopedKey])) {
      return { ...task, objective: undefined, decisions: [], failedAttempts: [], pendingQuestions: [], pendingChanges: [] };
    }
    return {
      ...task,
      decisions: task.decisions.filter((d) => !revoked(decisionSources(d))),
      pendingQuestions: task.pendingQuestions.filter((q) => !revoked(q.sources ?? [])),
    };
  }

  private async describe(invocationId: string, { task, snapshot, choice }: Binding): Promise<InvocationResult> {
    const revoked = this.store.revocations();
    const siblingTasks = this.store.findTasksByScopedKey(task.scopedKey).filter((t) => t.taskId !== task.taskId);
    const discrepancies = findDiscrepancies(this.store, task, revoked);
    // Suggestions become prompts, so they are built only from content that may be sent.
    const usable = this.withoutRevoked(task);
    const context = {
      artifact: { ...snapshot.artifact, focus: task.focus },
      snapshot,
      task: usable,
      changes: usable.pendingChanges,
      discrepancies,
      siblingTasks,
    };
    const base = getSourceAdapter(task.kind).suggestActions(context);
    const [suggestions, prDependencies] = await Promise.all([
      this.ranker.rankSuggestions(context, base),
      findPrDependencies(this.store, this.stateDir, task, revoked),
    ]);
    const harness = this.adapters[this.defaultMode].get(task.harnessId ?? "pi")?.locate();
    const latestRun = task.activeRunId ?? task.runIds.at(-1);

    return {
      invocationId,
      bindingStatus: choice ? "ambiguous" : task.kind === "scratch" ? "scratch" : "bound",
      ambiguityReason: choice?.reason,
      candidates: choice?.candidates,
      task,
      activeRun: latestRun ? this.findRun(latestRun) : undefined,
      siblingTasks,
      snapshot,
      pendingChanges: usable.pendingChanges,
      suggestions,
      discrepancies,
      prDependencies,
      harnessReady: harness?.available ?? false,
      harnessHint: harness ? harness.reason : "No supported agent is configured.",
      coverage: snapshot.coverage,
      coverageLabel: snapshot.coverageNote ?? "",
    };
  }

  /** Directory for an item's memory.md. The side panel uses the same one for the same profile. */
  private openMemory(scopedKey: string, item: Pick<Artifact, "label" | "kind" | "url">): string {
    const id = privateDirId(scopedKey);
    openItemDir(this.stateDir, id, { key: scopedKey, label: item.label, kind: item.kind, url: item.url });
    return id;
  }

  private memoryFile(task: DurableTask): string {
    return ensureArtifactMemory(this.stateDir, task.memoryId!, task.artifactKey, task.label);
  }

  /** Save an entry for people to read and edit, with the sources that decide who else may read it. */
  private addMemoryEntry(
    task: DurableTask,
    section: "decisions" | "notes" | "dismissed",
    text: string,
    id: string,
    sources: string[],
  ): void {
    this.store.recordMemoryEntry(id, sources);
    appendMemoryEntry(this.memoryFile(task), section, text.replace(/\s+/g, " "), id);
    writeMemoryView(this.stateDir, task.memoryId!, this.store.access().hidden);
  }

  // ---- Memory ----

  recordMemory(taskId: string, entry: MemoryEntryInput, runId?: string): DurableTask {
    const task = this.requireTask(taskId);
    const run = runId ? this.requireRun(taskId, runId) : undefined;
    const sources = run ? run.exposedSources : (task.exposedSources ?? []);
    const now = Date.now();
    task.updatedAt = now;
    switch (entry.kind) {
      case "decision":
        this.recordDecision(taskId, { ...entry, status: "proposed", sources });
        return this.requireTask(taskId);
      case "failed-attempt":
        task.failedAttempts.push({
          id: makeId("fail"),
          summary: entry.text,
          reason: entry.reason,
          retryCondition: entry.retryCondition,
          runId: run?.runId,
          sources,
          timestamp: now,
        });
        break;
      case "question":
        task.pendingQuestions.push({
          id: makeId("q"),
          question: entry.text,
          status: "open",
          runId: run?.runId,
          sources,
          createdAt: now,
        });
        break;
      case "note":
        this.addMemoryEntry(task, entry.section, entry.text, makeId("note"), [task.scopedKey, ...(sources ?? [])]);
        break;
    }
    this.store.upsertTask(task);
    return task;
  }

  recordDecision(
    taskId: string,
    input: {
      text: string;
      rationale?: string;
      status: "proposed" | "confirmed";
      evidenceUrl?: string;
      evidenceExcerpt?: string;
      sources?: string[];
    },
  ): DecisionRecord {
    const task = this.requireTask(taskId);
    const now = Date.now();
    const provenance = input.status === "confirmed" ? "user-confirmed" : "agent-proposed";
    const evidenceLinks: EvidenceLink[] = [
      {
        id: makeId("ev"),
        sourceKey: task.scopedKey,
        sourceKind: task.kind,
        sourceUrl: task.returnUrl,
        excerpt: task.focus?.excerpt,
        provenance,
        timestamp: now,
      },
    ];
    if (input.evidenceUrl) {
      const artifact = parseScopedArtifact(input.evidenceUrl, undefined, { scope: { profile: task.scope?.profile, account: task.scope?.account } });
      evidenceLinks.push({
        id: makeId("ev"),
        sourceKey: artifact.scopedKey ?? artifact.key,
        sourceKind: artifact.kind,
        sourceUrl: artifact.url,
        excerpt: input.evidenceExcerpt,
        provenance,
        timestamp: now,
      });
    }
    const decision: DecisionRecord = {
      id: makeId("dec"),
      text: input.text.trim(),
      rationale: input.rationale?.trim(),
      status: input.status,
      evidenceLinks,
      sources: input.sources,
      createdAt: now,
      updatedAt: now,
    };
    this.pinEvidence(decision);
    task.decisions.push(decision);
    task.updatedAt = now;
    this.store.upsertTask(task);
    if (decision.status === "confirmed") this.mirrorDecision(task, decision);
    this.store.recordEvent(taskId, "decision_recorded", decision.text, { status: decision.status });
    return decision;
  }

  /** The user's verdict on a proposal, or on a confirmed decision whose evidence changed. */
  decideDecision(
    taskId: string,
    decisionId: string,
    verdict: "accept" | "reject" | "amend",
    text?: string,
  ): DurableTask {
    const task = this.requireTask(taskId);
    const decision = task.decisions.find((d) => d.id === decisionId);
    if (!decision) throw new Error("That decision no longer exists.");
    const wasConfirmed = decision.status === "confirmed";
    const now = Date.now();
    decision.updatedAt = now;

    if (verdict === "accept") {
      decision.status = "confirmed";
      this.pinEvidence(decision);
      if (!wasConfirmed) this.mirrorDecision(task, decision);
    } else {
      decision.status = "superseded";
      if (wasConfirmed) markMemoryEntrySuperseded(this.memoryFile(task), decision.id);
      if (verdict === "amend") {
        const amended: DecisionRecord = {
          ...decision,
          id: makeId("dec"),
          text: text!.trim(),
          status: "confirmed",
          // The wording is now the user's own, but a rationale is still the run's.
          sources: decision.rationale ? decision.sources : undefined,
          evidenceLinks: decision.evidenceLinks.map((link) => ({ ...link })),
          createdAt: now,
        };
        this.pinEvidence(amended);
        task.decisions.push(amended);
        this.mirrorDecision(task, amended);
      }
    }
    task.updatedAt = now;
    this.store.upsertTask(task);
    this.store.recordEvent(taskId, "decision_reviewed", `${verdict}: ${decision.text}`);
    return task;
  }

  /** Remember how each cited source reads now, so a later edit can be noticed. */
  private pinEvidence(decision: DecisionRecord): void {
    for (const link of decision.evidenceLinks) {
      const observed = this.store.findTasksByScopedKey(link.sourceKey).find((t) => t.observedState)?.observedState;
      const version = materialVersion(observed);
      link.revision = observed?.revision;
      link.locator = version.locator;
      link.contentHash = version.contentHash;
      link.excerpt = version.excerpt ?? link.excerpt;
    }
  }

  private mirrorDecision(task: DurableTask, decision: DecisionRecord): void {
    const entry = decision.rationale ? `${decision.text} (${decision.rationale})` : decision.text;
    this.addMemoryEntry(task, "decisions", entry, decision.id, decisionSources(decision));
  }

  revokeSource(sourceKey: string): void {
    for (const task of this.store.revokeSource(sourceKey)) {
      this.snapshots.delete(task.taskId);
      fs.rmSync(artifactDir(keyToSessionId(task.taskId), this.stateDir), { recursive: true, force: true });
    }
    this.refreshViews();
  }

  restoreSource(sourceKey: string): void {
    this.store.restoreSourceAccess(sourceKey);
    this.refreshViews();
  }

  /** Bring every file agents read in line with current access. memory.md itself is never touched. */
  private refreshViews(): void {
    const access = this.store.access();
    for (const id of listArtifactDirs(this.stateDir)) {
      const owner = dirOwner(this.stateDir, id);
      if (!owner) continue;
      if (access.revoked([owner])) deleteCaptures(this.stateDir, id);
      else writeMemoryView(this.stateDir, id, access.hidden);
    }
  }

  searchRecall(query: string, taskId?: string, limit = 20, linkedOnly = false): RecallResultItem[] {
    const task = taskId ? this.requireTask(taskId) : undefined;
    const linked = task ? linkedKeys(this.stateDir, task) : [];
    const hits = this.store.searchRecall(query, { taskId, linkedKeys: linked, limit, linkedOnly });
    const view = recallView(
      this.stateDir,
      this.store.access(),
      linkedOnly && task
        ? {
            keys: new Set([task.scopedKey, ...linked]),
            workstreamId: getWorkstreamForArtifact(this.stateDir, task.scopedKey)?.id,
          }
        : undefined,
    );
    const seen = new Set(hits.map((h) => h.excerpt));
    for (const { source, file, line, text, entryIds } of recallAcrossState(this.stateDir, query, limit, view)) {
      if (hits.length >= limit) break;
      if (seen.has(text)) continue;
      const owner = dirOwner(this.stateDir, source.split("/")[0]!);
      const sources = [...(owner ? [owner] : []), ...entryIds.flatMap((id) => this.store.memoryEntrySources(id))];
      hits.push({ source, file, line, excerpt: text, score: 1, sources });
    }
    if (linkedOnly && task) this.recordExposure(task, hits.flatMap((h) => h.sources ?? []));
    return hits;
  }

  /** Note what a running agent has just been shown, so revoking any of it reaches this session. */
  private recordExposure(task: DurableTask, sources: string[]): void {
    const seen = new Set([...(task.exposedSources ?? []), ...sources]);
    seen.delete(task.scopedKey);
    task.exposedSources = [...seen];
    this.store.upsertTask(task);
    const run = task.activeRunId ? this.live.get(task.activeRunId) : undefined;
    if (!run) return;
    run.exposedSources = task.exposedSources;
    this.store.upsertRun(run);
  }

  // ---- Runs ----

  previewBrief(taskId: string): string {
    const task = this.requireTask(taskId);
    return buildBrief({ store: this.store, stateDir: this.stateDir, task, snapshot: this.snapshotOf(task) }).text;
  }

  /** Brief, filtered memory view, and environment for a Mac PTY session on a known task. */
  ptyBinding(taskId: string): PtyBinding | undefined {
    const task = this.store.getTask(taskId);
    if (!task) return undefined;
    const access = this.store.access();
    const ownRevoked = access.revoked([task.scopedKey]);
    const brief = buildBrief({
      store: this.store,
      stateDir: this.stateDir,
      task,
      snapshot: this.snapshotOf(task),
    });

    const memoryId = task.memoryId ?? privateDirId(task.scopedKey);
    let memory = "";
    if (!ownRevoked) {
      const memoryPath = ensureArtifactMemory(this.stateDir, memoryId, task.artifactKey, task.label);
      const taskMemory = fs.readFileSync(memoryPath, "utf8");
      memory = filterMemory(taskMemory, access.hidden);
      const sideId = artifactDirId(task.scopedKey);
      const sidePath = memoryMarkdownPath(sideId, this.stateDir);
      if (sideId !== memoryId && fs.existsSync(sidePath)) {
        const side = filterMemory(fs.readFileSync(sidePath, "utf8"), access.hidden);
        const present = new Set(taskMemory.split("\n").filter((line) => line.startsWith("- ")));
        const extra = side
          .split("\n")
          .filter((line) => line.startsWith("- ") && !present.has(line));
        if (extra.length > 0) {
          memory = `${memory.trimEnd()}\n\n## Side panel memory\n\n${extra.join("\n")}\n`;
        }
      }
    }

    const runDir = keyToSessionId(task.taskId);
    ensureDir(artifactDir(runDir, this.stateDir));
    const memoryFile = memoryViewPath(runDir, this.stateDir);
    fs.writeFileSync(memoryFile, memory, { mode: 0o600 });

    const workstream = ownRevoked ? undefined : getWorkstreamForArtifact(this.stateDir, task.scopedKey);
    const env: Record<string, string> = {
      CLIP_ARTIFACT_KEY: task.scopedKey,
      CLIP_ARTIFACT_ID: memoryId,
      CLIP_ARTIFACT_KIND: task.kind,
      CLIP_MEMORY_FILE: memoryFile,
    };
    if (workstream) {
      env.CLIP_WORKSTREAM = workstream.id;
      env.CLIP_WORKSTREAM_FILE = workstream.memoryFile;
    }

    const sources = new Set(brief.sources);
    for (const id of memoryEntryIds(memory)) {
      for (const source of this.store.memoryEntrySources(id)) sources.add(source);
    }
    this.recordExposure(task, [...sources]);

    return {
      brief: brief.text,
      memoryFile,
      env,
      sessionKey: task.ptySessionKey ?? taskId,
    };
  }

  /**
   * Accept a prompt. Resolves once it is stored, before the harness has started; a harness that
   * then fails to start ends the run as failed. The same submission is never dispatched twice.
   */
  async submitPrompt(input: SubmitInput): Promise<TaskRun> {
    const pending = this.pendingSubmissions.get(input.submissionId);
    if (pending) return pending;

    const priorId = this.store.getRunIdBySubmission(input.submissionId);
    const prior = priorId ? this.findRun(priorId) : undefined;
    if (prior) {
      // Only a prompt the agent never accepted can be sent again.
      if (prior.status !== "failed" || prior.acknowledged) return prior;
      this.store.forgetSubmission(input.submissionId);
    }

    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("Type a prompt first.");
    const task = this.requireTask(input.continueTaskId ?? input.taskId);
    const active = task.activeRunId ? this.live.get(task.activeRunId) : undefined;
    const mode = active?.mode ?? input.mode ?? this.defaultMode;
    let harnessId = active?.harnessId ?? input.harness ?? task.harnessId;
    if (!harnessId) {
      const env = this.shellEnv ?? resolveShellEnv();
      const adapters = this.adapters[mode];
      const installed = this.availableHarnesses(env);
      const chosen = chooseConfiguredHarness(this.stateDir, env, installed);
      if (chosen.harness && adapters.has(chosen.harness)) {
        harnessId = chosen.harness;
      } else {
        const fallback = installed.find((h) => adapters.has(h.id));
        if (fallback) {
          harnessId = fallback.id;
        } else {
          const configured = adapters.keys().next().value;
          if (!configured) {
            throw new Error(
              chosen.harness
                ? `"${chosen.harness}" is not supported for ${mode} background runs.`
                : "No supported harness is installed.",
            );
          }
          harnessId = configured;
        }
      }
    }
    const adapter = this.adapters[mode].get(harnessId);
    if (!adapter) throw new Error(`"${harnessId}" is not supported for ${mode} background runs.`);
    if (active) return this.followUp(task, active, adapter, input.submissionId, prompt);

    const reservation = Promise.withResolvers<TaskRun>();
    // Joined callers still receive this rejection; the handler prevents Bun from reporting it
    // as unhandled when the original caller is the only one awaiting the submission.
    void reservation.promise.catch(() => {});
    this.pendingSubmissions.set(input.submissionId, reservation.promise);
    let handingOff = false;
    try {
      const outcome = await this.startNewRunSerialized(input, task.taskId, prompt);
      if (outcome.kind === "run") {
        reservation.resolve(outcome.run);
        return outcome.run;
      }
      // Let the follow-up recurse under the same submission id if the run ended before reading it.
      handingOff = true;
      if (this.pendingSubmissions.get(input.submissionId) === reservation.promise) {
        this.pendingSubmissions.delete(input.submissionId);
      }
      const follow = this.followUp(
        outcome.task,
        outcome.run,
        outcome.adapter,
        input.submissionId,
        prompt,
      );
      reservation.resolve(follow);
      return await follow;
    } catch (error) {
      if (!handingOff) reservation.reject(error);
      throw error;
    } finally {
      if (
        !handingOff &&
        this.pendingSubmissions.get(input.submissionId) === reservation.promise
      ) {
        this.pendingSubmissions.delete(input.submissionId);
      }
    }
  }

  private async withTaskStartLock<T>(taskId: string, action: () => Promise<T>): Promise<T> {
    const prev = this.taskStartQueues.get(taskId) ?? Promise.resolve();
    const gate = Promise.withResolvers<void>();
    const tail = prev.then(() => gate.promise);
    this.taskStartQueues.set(taskId, tail);
    try {
      await prev;
      return await action();
    } finally {
      gate.resolve();
      if (this.taskStartQueues.get(taskId) === tail) this.taskStartQueues.delete(taskId);
    }
  }

  private async startNewRunSerialized(
    input: SubmitInput,
    taskId: string,
    prompt: string,
  ): Promise<
    | { kind: "run"; run: TaskRun }
    | { kind: "followUp"; task: DurableTask; run: TaskRun; adapter: HarnessAdapter }
  > {
    return this.withTaskStartLock(taskId, async () => {
      const priorId = this.store.getRunIdBySubmission(input.submissionId);
      const prior = priorId ? this.findRun(priorId) : undefined;
      if (prior && (prior.status !== "failed" || prior.acknowledged)) {
        return { kind: "run", run: prior };
      }
      if (prior) this.store.forgetSubmission(input.submissionId);

      const task = this.requireTask(taskId);
      const active = task.activeRunId ? this.live.get(task.activeRunId) : undefined;
      const mode = active?.mode ?? input.mode ?? this.defaultMode;
      const harnessId = active?.harnessId ?? input.harness ?? task.harnessId ?? "pi";
      const adapter = this.adapters[mode].get(harnessId);
      if (!adapter) throw new Error(`"${harnessId}" is not a supported agent.`);
      if (active) return { kind: "followUp", task, run: active, adapter };

      const located = adapter.locate();
      if (!located.available) throw new Error(located.reason);
      const access = this.store.access();
      const revoked = access.revoked([task.scopedKey]);
      let snapshot: SourceSnapshot;
      if (revoked) {
        // Nothing that names the page: titles and addresses can hold its content.
        snapshot = {
          artifact: { key: task.artifactKey, kind: task.kind, label: task.kind },
          coverage: "unavailable",
          accessState: "revoked",
          capturedAt: Date.now(),
        };
      } else {
        // The snapshot from invocation time wins: the user may have changed tabs since.
        snapshot = input.snapshot && !input.continueTaskId ? input.snapshot : this.snapshotOf(task);
        this.acceptSnapshot(task, snapshot);
      }
      const { cwd, repoRoot, worktree } = await this.resolveWorkingDirectory(task);
      const brief = buildBrief({ store: this.store, stateDir: this.stateDir, task, snapshot, checkout: worktree });
      const resumes = task.harnessSessionId && !task.sessionTainted;
    const sessionId = resumes
      ? task.harnessSessionId!
      : keyToSessionId(`${task.taskId}-${crypto.randomBytes(3).toString("hex")}`);
    const memory = revoked ? "" : filterMemory(fs.readFileSync(this.memoryFile(task), "utf8"), access.hidden);
    // A resumed transcript still holds everything its earlier runs were shown.
    const exposed = new Set([...(resumes ? (task.exposedSources ?? []) : []), ...brief.sources]);
    for (const id of memoryEntryIds(memory)) {
      for (const source of this.store.memoryEntrySources(id)) exposed.add(source);
    }
    exposed.delete(task.scopedKey);
    const exposedSources = [...exposed];

    const runDir = keyToSessionId(task.taskId);
    ensureDir(artifactDir(runDir, this.stateDir));
    const memoryFile = memoryViewPath(runDir, this.stateDir);
    fs.writeFileSync(memoryFile, memory, { mode: 0o600 });
    const { contextFile, promptFile } = writeArtifactContext(this.stateDir, runDir, {
      key: task.artifactKey,
      artifact: snapshot.artifact,
      context: {
        url: snapshot.url ?? "",
        title: snapshot.title ?? snapshot.artifact.label,
        selection: snapshot.selection,
        text: snapshot.text,
        capturedAt: snapshot.capturedAt,
      },
      repoRoot,
      memoryFile,
      background: true,
    });

    const now = Date.now();
    const run: TaskRun = {
      runId: makeId("run"),
      taskId: task.taskId,
      artifactKey: task.artifactKey,
      harnessId: adapter.id,
      mode,
      status: "starting",
      prompt,
      submissionId: input.submissionId,
      acknowledged: false,
      sessionRef: sessionId,
      cwd,
      exposedSources,
      outputText: "",
      events: [],
      createdAt: now,
    };
    pushEvent(run, "submitted", prompt);

    task.harnessId = adapter.id;
    task.harnessSessionId = sessionId;
    task.harnessCwd = cwd;
    task.sessionTainted = false;
    task.exposedSources = exposedSources;
    task.repoRoot = repoRoot;
    task.branch = worktree?.branch;
    task.headSha = worktree?.headSha;
    task.objective ??= prompt.slice(0, 240);
    task.activeRunId = run.runId;
    task.runIds.push(run.runId);
    task.updatedAt = now;

    this.store.transaction(() => {
      this.store.recordSubmission(input.submissionId, run);
      this.store.upsertTask(task);
      this.store.recordEvent(task.taskId, "prompt_submitted", prompt, undefined, run.runId);
    });
    this.live.set(run.runId, run);

      const env = this.runEnv(task, run, snapshot, { contextFile, memoryFile, repoRoot, worktree });
      const started = this.start(adapter, run, `${brief.text}\n\n---\n\nThe user's request:\n${prompt}`, promptFile, env);
      this.starts.add(started);
      void started.finally(() => this.starts.delete(started));
      return { kind: "run", run };
    });
  }

  private async start(
    adapter: HarnessAdapter,
    run: TaskRun,
    prompt: string,
    systemPromptFile: string,
    env: Record<string, string>,
  ): Promise<void> {
    try {
      const ack = await adapter.startOrResume({
        stateDir: this.stateDir,
        taskId: run.taskId,
        runId: run.runId,
        submissionId: run.submissionId,
        cwd: run.cwd,
        sessionId: run.sessionRef,
        prompt,
        systemPromptFile,
        env,
        mode: run.mode,
      });
      run.acknowledged = true;
      run.commandId = ack.commandId;
      run.startedAt = Date.now();
      if (run.status === "starting") run.status = "running";
      pushEvent(run, "acknowledged", ack.state);
      if (ack.sessionRef) this.setSessionRef(run, ack.sessionRef);
      this.flush(run);
    } catch (error) {
      this.fail(run, (error as Error).message, error instanceof DeliveryUncertainError);
    }
  }

  private fail(run: TaskRun, error: string, deliveryUncertain = false): void {
    if (deliveryUncertain && !run.acknowledged) {
      this.finish(run, "unknown", `The agent stopped before confirming this prompt and may have acted on it. ${error}`);
    } else {
      this.finish(run, "failed", error);
    }
  }

  private async followUp(
    task: DurableTask,
    run: TaskRun,
    adapter: HarnessAdapter,
    submissionId: string,
    prompt: string,
  ): Promise<TaskRun> {
    if (task.sessionTainted) {
      throw new Error("This run has seen a source you removed access to. Cancel it, then ask again to start clean.");
    }
    pushEvent(run, "submitted", prompt, { followUp: true });
    this.store.recordSubmission(submissionId, run);
    let unread: boolean;
    try {
      const ack = await adapter.sendOrSteer(run.runId, prompt);
      pushEvent(run, "acknowledged", ack.state, { followUp: true });
      this.flush(run);
      unread = ack.state === "unread";
    } catch (error) {
      if (error instanceof DeliveryUncertainError) {
        throw new Error(`This may or may not have reached the agent, so it will not be sent again. ${error.message}`);
      }
      this.store.forgetSubmission(submissionId);
      throw error;
    }
    if (!unread) return run;

    // The run ended before reading this, so it becomes a new run under today's access rules.
    this.store.forgetSubmission(submissionId);
    if (run.status === "cancelled") throw new Error("The run was cancelled before it read this message.");
    return this.submitPrompt({ submissionId, taskId: task.taskId, continueTaskId: task.taskId, prompt });
  }

  async answerRequest(taskId: string, runId: string, requestId: string, answer: string): Promise<TaskRun> {
    const run = this.requireRun(taskId, runId);
    const request = [run.pendingRequest, ...(run.queuedRequests ?? [])].find((r) => r?.requestId === requestId);
    if (!request) throw new Error("That request does not belong to this run.");
    if (request.status === "answered") return run;
    if (request.status === "expired" || !this.live.has(runId)) {
      throw new Error("This request can no longer be answered because its run has ended.");
    }

    // Marked before sending so a second click cannot deliver a second answer.
    request.status = "answered";
    request.answer = answer;
    request.answeredAt = Date.now();
    try {
      await this.adapters[run.mode].get(run.harnessId)!.answerRequest(runId, requestId, answer);
    } catch (error) {
      request.status = "expired";
      request.answer = undefined;
      this.advanceRequests(run);
      this.flush(run);
      throw new Error(`Your answer was not delivered: ${(error as Error).message}`);
    }
    pushEvent(run, "request_answered", answer, { requestId });
    this.store.recordEvent(taskId, "request_answered", request.title, { requestId }, runId);
    this.markActed(`${runId}-${requestId}`);
    this.advanceRequests(run);
    this.flush(run);
    return run;
  }

  /** Show the next waiting request, or carry on when there is none. */
  private advanceRequests(run: TaskRun): void {
    if (run.pendingRequest?.status === "pending") return;
    const next = run.queuedRequests?.findIndex((r) => r.status === "pending") ?? -1;
    if (next !== -1) [run.pendingRequest] = run.queuedRequests!.splice(next, 1);
    else if (run.status === "needs_input") run.status = "running";
  }

  async cancelRun(taskId: string, runId: string): Promise<TaskRun> {
    const run = this.requireRun(taskId, runId);
    if (TERMINAL[run.status]) return run;
    await this.adapters[run.mode].get(run.harnessId)?.cancel(runId);
    this.finish(run, "cancelled");
    return run;
  }

  private handleHarnessEvent(event: HarnessStreamEvent): void {
    const run = this.findRun(event.runId);
    if (!run || run.taskId !== event.taskId) return;

    switch (event.type) {
      case "started":
        // A follow-up that lands just after the run settled starts it again.
        if (TERMINAL[run.status]) {
          const task = this.requireTask(run.taskId);
          task.activeRunId = run.runId;
          this.store.upsertTask(task);
          this.live.set(run.runId, run);
          run.settledAt = undefined;
          run.outputText += "\n\n";
        }
        run.status = run.pendingRequest?.status === "pending" ? "needs_input" : "running";
        // Work has begun, so the prompt arrived even if its confirmation has not.
        run.acknowledged = true;
        pushEvent(run, "started");
        break;
      case "delta":
        run.outputText = (run.outputText + event.text).slice(0, MAX_OUTPUT_CHARS);
        this.scheduleFlush(run);
        return;
      case "tool":
        pushEvent(run, "tool", `${event.toolName} ${event.phase}`, { toolCallId: event.toolCallId });
        this.scheduleFlush(run);
        return;
      case "request_expired": {
        const request = [run.pendingRequest, ...(run.queuedRequests ?? [])].find((r) => r?.requestId === event.requestId);
        if (request?.status !== "pending") return;
        request.status = "expired";
        this.markActed(`${run.runId}-${request.requestId}`);
        this.advanceRequests(run);
        break;
      }
      case "interactive_request": {
        const { request } = event;
        if (run.pendingRequest?.status === "pending") (run.queuedRequests ??= []).push(request);
        else run.pendingRequest = request;
        run.status = "needs_input";
        pushEvent(run, "request", request.message, { requestId: request.requestId });
        const task = this.requireTask(run.taskId);
        this.notify(task, `${run.runId}-${request.requestId}`, "needs_input", `${task.label}: ${request.title}`, request.message, run);
        break;
      }
      case "settled":
        if (!run.outputText) run.outputText = event.outputText;
        this.finish(run, "completed");
        return;
      case "failed":
        this.fail(run, event.error, event.deliveryUncertain);
        return;
      case "cancelled":
        this.finish(run, "cancelled");
        return;
      case "exited":
        // Adapters report the outcome first, so this only matters if one did not.
        this.finish(run, "failed", `The agent exited${event.code === null ? "" : ` with code ${event.code}`}.`);
        return;
    }
    this.flush(run);
  }

  private finish(run: TaskRun, status: "completed" | "failed" | "cancelled" | "unknown", error?: string): void {
    if (TERMINAL[run.status]) return;
    run.status = status;
    run.error = error;
    run.settledAt = Date.now();
    for (const request of [run.pendingRequest, ...(run.queuedRequests ?? [])]) {
      if (request?.status === "pending") {
        request.status = "expired";
        this.markActed(`${run.runId}-${request.requestId}`);
      }
    }
    pushEvent(run, status === "completed" ? "settled" : status === "unknown" ? "reconciled" : status, error);
    this.live.delete(run.runId);
    this.flush(run);

    const task = this.requireTask(run.taskId);
    if (task.activeRunId === run.runId) task.activeRunId = undefined;
    task.updatedAt = run.settledAt;
    this.store.upsertTask(task);
    this.announceApprovals(taskApprovalKey(task.taskId));
    // A factual record exists even when the agent saved no memory.
    this.store.recordEvent(task.taskId, `run_${status}`, error ?? run.outputText.slice(0, 400), undefined, run.runId);
    if (status === "cancelled") return;
    this.notify(
      task,
      `${run.runId}-${run.events.length}`,
      status === "completed" ? "completed" : "failed",
      `${task.label}: ${{ completed: "finished", failed: "failed", unknown: "outcome unknown" }[status]}`,
      error ?? (run.outputText.trim().slice(0, 160) || "The run finished without a message."),
      run,
    );
  }

  private scheduleFlush(run: TaskRun): void {
    if (this.flushTimers.has(run.runId)) return;
    this.flushTimers.set(run.runId, setTimeout(() => this.flush(run), FLUSH_INTERVAL_MS));
  }

  private flush(run: TaskRun): void {
    clearTimeout(this.flushTimers.get(run.runId));
    this.flushTimers.delete(run.runId);
    this.store.upsertRun(run);
    this.broadcast({
      type: "run_updated",
      taskId: run.taskId,
      run: { ...run, events: run.events.slice(-BROADCAST_EVENTS) },
    });
  }

  private setSessionRef(run: TaskRun, sessionRef: string): void {
    run.sessionRef = sessionRef;
    const task = this.requireTask(run.taskId);
    // Access may have been revoked while the agent was starting.
    if (task.sessionTainted || task.harnessSessionId === sessionRef) return;
    task.harnessSessionId = sessionRef;
    this.store.upsertTask(task);
  }

  /**
   * Take a capture as the task's page before its content is sent anywhere: one of another item is
   * refused, and history made without a browser profile moves to the capture's. The caller saves
   * the task.
   */
  acceptSnapshot(task: DurableTask, snapshot: SourceSnapshot): void {
    this.requireOwnSnapshot(task, snapshot);
    this.adoptProfile(task, snapshot);
  }

  /** What the browser showed of the task's page, if this daemon has seen it. */
  capturedSnapshot(taskId: string): SourceSnapshot | undefined {
    return this.snapshots.get(taskId);
  }

  /** Refuse page content captured from another item or another browser profile. */
  private requireOwnSnapshot(task: DurableTask, snapshot: SourceSnapshot): void {
    const { key, scopedKey = key, scope } = snapshot.artifact;
    const otherProfile = scope?.profile && task.scope?.profile && scope.profile !== task.scope.profile;
    if (otherProfile || withoutProfile(scopedKey) !== withoutProfile(task.scopedKey)) {
      throw new Error("The captured page does not belong to this task, so nothing was sent. Open Clip again on the page.");
    }
  }

  /** History made before the profile was known moves to the profile the user chose it from. */
  private adoptProfile(task: DurableTask, snapshot: SourceSnapshot): void {
    const { scope, scopedKey } = snapshot.artifact;
    if (!scope?.profile || !scopedKey || task.scope?.profile || scopedKey === task.scopedKey) return;
    for (const other of this.store.findTasksByScopedKey(scopedKey)) {
      if (!this.hasHistory(other)) this.store.deleteTask(other.taskId);
    }
    this.store.moveConversations(task.taskId, scopedKey);

    const previousKey = task.scopedKey;
    const previousMemory = fs.readFileSync(this.memoryFile(task), "utf8");
    // Decisions of any other task (still here or already moved to another profile) stay out.
    const ownDecisions = new Set(task.decisions.map((d) => d.id));
    for (const decision of task.decisions) {
      for (const link of decision.evidenceLinks) {
        if (link.sourceKey === previousKey) link.sourceKey = scopedKey;
        else if (link.sourceUrl) link.sourceKey = linkedKey(link.sourceUrl, scope);
      }
    }
    task.scopedKey = scopedKey;
    task.scope = scope;
    task.memoryId = this.openMemory(scopedKey, { label: task.label, kind: task.kind, url: task.returnUrl });

    const target = memoryMarkdownPath(task.memoryId, this.stateDir);
    if (!fs.existsSync(target)) {
      fs.writeFileSync(
        target,
        filterMemory(previousMemory, (id) => id.startsWith("dec-") && !ownDecisions.has(id)),
        { mode: 0o600 },
      );
      writeMemoryView(this.stateDir, task.memoryId, this.store.access().hidden);
      return;
    }
    // This profile already has its own file, so only the task's decisions are added to it.
    const present = new Set(memoryEntryIds(fs.readFileSync(target, "utf8")));
    for (const decision of task.decisions) {
      if (decision.status === "confirmed" && !present.has(decision.id)) this.mirrorDecision(task, decision);
    }
  }

  private async resolveWorkingDirectory(task: DurableTask): Promise<{
    cwd: string;
    repoRoot?: string;
    worktree?: WorktreeInfo;
  }> {
    const pinned = loadPins(this.stateDir)[task.scopedKey];
    const repo = parseArtifact(task.returnUrl).repo;
    const repoRoot = pinned ?? (repo ? matchLocalRepo(repo, this.stateDir) : undefined);
    const expected = pinned ?? (repoRoot ? undefined : task.repoRoot);
    if (expected && !fs.existsSync(expected)) {
      throw new Error(`The checkout at ${expected} is gone. Pin another checkout for this item, then try again.`);
    }
    const env = { ...(this.shellEnv ?? resolveShellEnv()) };
    const worktreeId = readArtifactState(this.stateDir, task.memoryId!)?.legacyId ?? task.memoryId!;
    const worktree =
      (await getWorktreeStatus(prWorktreePath(worktreeId, this.stateDir), env)) ??
      (repoRoot ? await getWorktreeStatus(repoRoot, env) : undefined);
    if (worktree) return { cwd: worktree.path, repoRoot, worktree };
    if (repoRoot) return { cwd: repoRoot, repoRoot };
    const cwd = workspaceDir(keyToSessionId(task.taskId), this.stateDir);
    ensureDir(cwd);
    return { cwd };
  }

  private runEnv(
    task: DurableTask,
    run: TaskRun,
    snapshot: SourceSnapshot,
    files: { contextFile: string; memoryFile: string; repoRoot?: string; worktree?: WorktreeInfo },
  ): Record<string, string> {
    const env = { ...(this.shellEnv ?? resolveShellEnv()) };
    const values: Record<string, string | undefined> = {
      PATH: `${binDir(this.stateDir)}${path.delimiter}${env.PATH ?? "/usr/bin:/bin"}`,
      CLIP_STATE_DIR: this.stateDir,
      CLIP_TASK_ID: task.taskId,
      CLIP_RUN_ID: run.runId,
      CLIP_ARTIFACT_KEY: task.scopedKey,
      CLIP_ARTIFACT_ID: task.memoryId,
      CLIP_ARTIFACT_KIND: task.kind,
      CLIP_CONTEXT_FILE: files.contextFile,
      CLIP_MEMORY_FILE: files.memoryFile,
      CLIP_PAGE_URL: snapshot.url,
      CLIP_PAGE_TITLE: snapshot.title,
      CLIP_REPO_ROOT: files.repoRoot,
      CLIP_WORKTREE_PATH:
        files.worktree && files.worktree.path !== files.repoRoot ? files.worktree.path : undefined,
    };
    const { repo, number } = snapshot.artifact;
    if (task.kind === "github-pr" && repo && number) {
      values.CLIP_PR_HOST = repo.host;
      values.CLIP_PR_OWNER = repo.owner;
      values.CLIP_PR_REPO = repo.repo;
      values.CLIP_PR_NUMBER = String(number);
    }
    for (const [name, value] of Object.entries(values)) {
      if (value !== undefined) env[name] = value;
    }
    return env;
  }

  // ---- Notifications and menu ----

  /** Announce approvals drafted by a run. Each one is announced once. */
  announceApprovals(key: string): void {
    for (const approval of loadApprovals(this.stateDir, key)) {
      const task = approval.taskId ? this.store.getTask(approval.taskId) : null;
      if (!task) continue;
      if (approval.status !== "pending") {
        this.markActed(approval.id);
        continue;
      }
      const run = approval.runId ? this.findRun(approval.runId) : undefined;
      this.notify(task, approval.id, "approval", `${task.label}: approval needed`, approval.summary, run);
    }
  }

  private notify(
    task: DurableTask,
    subject: string,
    kind: ClipNotification["kind"],
    title: string,
    body: string,
    run?: TaskRun,
  ): void {
    const id = `notif-${subject}`;
    if (this.store.getNotification(id)) return;
    const notification: ClipNotification = {
      id,
      taskId: task.taskId,
      runId: run?.runId,
      artifactKey: task.artifactKey,
      returnUrl: task.returnUrl,
      kind,
      title,
      body,
      read: false,
      acted: false,
      createdAt: Date.now(),
    };
    this.store.upsertNotification(notification);
    this.broadcast({ type: "notification", notification });
  }

  private markActed(subject: string): void {
    const notification = this.store.getNotification(`notif-${subject}`);
    if (notification) this.store.upsertNotification({ ...notification, read: true, acted: true });
  }

  openNotification(notificationId: string): { task: DurableTask; runs: TaskRun[] } {
    const notification = this.store.getNotification(notificationId);
    if (!notification) throw new Error("That notification no longer exists.");
    this.store.upsertNotification({ ...notification, read: true });
    return this.getTaskDetail(notification.taskId);
  }

  dismissNotification(notificationId: string): void {
    const notification = this.store.getNotification(notificationId);
    if (notification) this.store.upsertNotification({ ...notification, read: true });
  }

  getTaskDetail(taskId: string): { task: DurableTask; runs: TaskRun[] } {
    return {
      task: this.requireTask(taskId),
      runs: this.store.listRunsForTask(taskId).map((run) => this.live.get(run.runId) ?? run),
    };
  }

  getTaskSnapshot(taskId: string): { task: DurableTask; snapshot: SourceSnapshot } | undefined {
    const task = this.store.getTask(taskId);
    if (!task) return undefined;
    return { task, snapshot: this.snapshotOf(task) };
  }

  markPtySession(
    taskId: string,
    info: { harnessId: string; cwd: string; repoRoot?: string },
  ): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    task.harnessId = info.harnessId;
    task.harnessSessionId = task.harnessSessionId ?? taskId;
    task.ptySessionKey = task.ptySessionKey ?? taskId;
    task.harnessCwd = info.cwd;
    if (info.repoRoot) {
      task.repoRoot = info.repoRoot;
    }
    task.updatedAt = Date.now();
    this.store.upsertTask(task);
  }

  getMenuStatus(): MenuStatus {
    const status: MenuStatus = {
      needsInput: [],
      running: [],
      recentlyFinished: [],
      notifications: this.store.listNotifications(30),
    };
    for (const taskId of this.store.listTasksAwaitingApproval()) {
      const task = this.store.getTask(taskId);
      const approvals = loadApprovals(this.stateDir, taskApprovalKey(taskId)).filter((a) => a.status === "pending");
      if (task && approvals.length > 0) status.needsInput.push({ task, approvals });
    }
    for (const stored of [...this.store.listOpenRuns(), ...this.store.listFinishedRuns(MENU_LIMIT)]) {
      const task = this.store.getTask(stored.taskId);
      if (!task) continue;
      const full = this.live.get(stored.runId) ?? stored;
      // The menu shows one line per run; the task view loads the rest.
      const run = { ...full, events: [], outputText: full.outputText.slice(0, 300) };
      if (run.status === "needs_input") status.needsInput.push({ task, run, pendingRequest: run.pendingRequest });
      else if (TERMINAL[run.status]) status.recentlyFinished.push({ task, run });
      else status.running.push({ task, run });
    }
    return status;
  }

  // ---- Lookup ----

  private broadcast(msg: ServerMessage): void {
    for (const listener of this.listeners) listener(msg);
  }

  private findRun(runId: string): TaskRun | undefined {
    return this.live.get(runId) ?? this.store.getRun(runId) ?? undefined;
  }

  private requireTask(taskId: string): DurableTask {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error("That task no longer exists.");
    return task;
  }

  private requireRun(taskId: string, runId: string): TaskRun {
    const run = this.findRun(runId);
    if (!run || run.taskId !== taskId) throw new Error("That run does not belong to this task.");
    return run;
  }
}
