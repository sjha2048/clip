/**
 * Durable tasks: what the browser companion captured, their memory and decisions, and the
 * notifications about drafts waiting for the user. Nothing here starts an agent.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  keyToSessionId,
  parseScopedArtifact,
  type Artifact,
  type BindingCandidate,
  type ClipNotification,
  type DecisionRecord,
  type DurableTask,
  type EvidenceLink,
  type InvocationResult,
  type MemoryEntryInput,
  type MenuStatus,
  type PageRead,
  type PendingApproval,
  type ObservedSourceState,
  type RecallResultItem,
  type ServerMessage,
  type SourceSnapshot,
  type Suggestion,
} from "@clip/shared";
import { failInterrupted, loadApprovals, taskApprovalKey } from "./approvals.ts";
import { buildBrief } from "./brief.ts";
import { CompanionHub } from "./companion.ts";
import { linkedKey, privateDirId, withoutProfile } from "./identity.ts";
import { linkedKeys, materialVersion } from "./links.ts";
import {
  appendMemoryEntry,
  deleteCaptures,
  ensureArtifactMemory,
  filterMemory,
  listArtifactDirs,
  markMemoryEntrySuperseded,
  memoryEntryIds,
  openItemDir,
  recallAcrossState,
  writeMemoryView,
} from "./memory.ts";
import { pageRead } from "./page-read.ts";
import { artifactDir, memoryMarkdownPath, workspaceDir } from "./paths.ts";
import { copyPin } from "./pins.ts";
import { dirOwner, recallView } from "./recall.ts";
import { detectChanges, resolveSourceInvocation, type SourceCaptureInput } from "./sources/index.ts";
import { ClipStore, decisionSources } from "./store.ts";
import { suggest } from "./suggestions.ts";
import { getWorkstreamForArtifact } from "./workstreams.ts";

const MAX_SNAPSHOTS = 50;

/** Sources where separate passages are separate questions. Elsewhere the whole item is one task. */
const SPLITS_BY_FOCUS: Partial<Record<Artifact["kind"], true>> = { notion: true, confluence: true, page: true };

export interface TaskRuntimeOptions {
  stateDir: string;
}

interface Binding {
  task: DurableTask;
  snapshot: SourceSnapshot;
  /** Set when the user has to choose, with the reason why. */
  choice?: { reason: string; candidates: BindingCandidate[] };
  /** The snapshot was not captured now. */
  earlier?: boolean;
  /** Why the browser gave no page text, should it turn out that there is none. */
  missing?: PageRead["missing"];
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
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
  private readonly listeners = new Set<(msg: ServerMessage) => void>();
  private readonly snapshots = new Map<string, SourceSnapshot>();

  constructor(opts: TaskRuntimeOptions) {
    this.stateDir = opts.stateDir;
    this.store = new ClipStore(opts.stateDir);
    // Drafts saved while no daemon was listening have not been announced yet.
    for (const id of listArtifactDirs(this.stateDir)) {
      const taskId = /^clip-task-(task-[0-9a-f]+)$/.exec(id)?.[1];
      if (!taskId) continue;
      for (const draft of failInterrupted(this.stateDir, taskApprovalKey(taskId))) {
        this.announceUnsent(taskId, draft, draft.error!);
      }
      this.announceApprovals(taskApprovalKey(taskId));
    }
  }

  subscribe(listener: (msg: ServerMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  shutdown(): void {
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
      // Nothing was read now, so nothing is suggested.
      return {
        ...this.describe(invocationId, { task, snapshot: this.snapshotOf(task), earlier: true }),
        suggestions: [],
      };
    }

    const captured = input.text || input.selection || input.structured;
    const asked = Boolean(input.url) && !captured;
    const captures = asked ? await this.companions.request(input.url!) : [];
    if (captures.length === 0) {
      const missing = !asked ? undefined : this.companions.connected ? "no-reply" : "no-extension";
      return this.describe(invocationId, { ...this.bind(input), missing });
    }

    const bindings = captures.map(({ profile, capture }): Binding => ({
      ...this.bind({ ...input, ...capture, scope: { ...input.scope, profile } }),
      missing: capture.accessState === "denied" ? "not-allowed" : "no-text",
    }));
    const [first] = bindings;
    if (bindings.length === 1) return this.describe(invocationId, first!);
    const candidates = bindings.map(({ task, snapshot, missing }, index) => {
      const work = this.hasHistory(task) ? `continue "${task.objective ?? task.decisions[0]?.text}"` : "no earlier work";
      const read = this.readOf(task, snapshot, { missing });
      return { task, snapshot, read, label: `Chrome profile ${index + 1}: ${work}` };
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
      task = own.find((t) => !t.focus?.id) ?? own[0];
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
        const changes = detectChanges(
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

  /** The page as last captured, or what the saved task says about it. */
  snapshotOf(task: DurableTask): SourceSnapshot {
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

  /** The decisions the user has yet to confirm, without those that draw on removed pages. */
  proposedDecisions(taskId: string): DecisionRecord[] {
    const task = this.store.getTask(taskId);
    if (!task) return [];
    const revoked = this.store.revocations();
    return task.decisions.filter((d) => d.status === "proposed" && !revoked([task.scopedKey, ...decisionSources(d)]));
  }

  private describe(invocationId: string, { task, snapshot, choice, earlier, missing }: Binding): InvocationResult {
    const revoked = this.store.revocations();
    // Changes quote the page, so removed access withholds them.
    const shown = (of: DurableTask): DurableTask => (revoked([of.scopedKey]) ? { ...of, pendingChanges: [] } : of);
    return {
      invocationId,
      bindingStatus: choice ? "ambiguous" : task.kind === "scratch" ? "scratch" : "bound",
      ambiguityReason: choice?.reason,
      candidates: choice?.candidates.map((candidate) => ({
        ...candidate,
        task: shown(candidate.task),
        read: candidate.read ?? this.readOf(candidate.task, candidate.snapshot, { missing }),
        suggestions: this.suggestions(candidate.task, candidate.snapshot),
      })),
      task: shown(task),
      snapshot,
      read: this.readOf(task, snapshot, { earlier, missing }),
      pendingChanges: shown(task).pendingChanges,
      suggestions: this.suggestions(task, snapshot),
    };
  }

  private readOf(
    task: DurableTask,
    snapshot: SourceSnapshot,
    options: { earlier?: boolean; missing?: PageRead["missing"] },
  ): PageRead {
    if (this.store.revocations()([task.scopedKey])) return { state: "nothing", readAt: snapshot.capturedAt };
    return pageRead(this.stateDir, task.taskId, snapshot, options);
  }

  /** A removed page was never read into `snapshot`, so it gets none. */
  private suggestions(task: DurableTask, snapshot: SourceSnapshot): Suggestion[] {
    const page = withoutProfile(task.scopedKey);
    return suggest({
      snapshot,
      changes: task.pendingChanges,
      reviewedAt: task.reviewedState?.observedAt,
      now: Date.now(),
      dismissed: (id) => this.store.dismissedSignals(page, id),
    });
  }

  dismissSuggestion(taskId: string, suggestionId: string, signals: string[]): void {
    const task = this.store.getTask(taskId);
    if (task) this.store.addDismissedSignals(withoutProfile(task.scopedKey), suggestionId, signals);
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

  recordMemory(taskId: string, entry: MemoryEntryInput): DurableTask {
    const task = this.requireTask(taskId);
    const sources = task.exposedSources ?? [];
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
          sources,
          timestamp: now,
        });
        break;
      case "question":
        task.pendingQuestions.push({
          id: makeId("q"),
          question: entry.text,
          status: "open",
          sources,
          createdAt: now,
        });
        break;
      case "note":
        this.addMemoryEntry(task, entry.section, entry.text, makeId("note"), [task.scopedKey, ...sources]);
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
          // The wording is now the user's own, but a rationale is still the agent's.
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
      const id = keyToSessionId(task.taskId);
      fs.rmSync(artifactDir(id, this.stateDir), { recursive: true, force: true });
      // The terminal overlay of earlier versions wrote the page into the task's folder.
      fs.rmSync(path.join(workspaceDir(id, this.stateDir), "context.md"), { force: true });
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

  /** Note what an agent has just been shown, so revoking any of it reaches this task. */
  private recordExposure(task: DurableTask, sources: string[]): void {
    const seen = new Set([...(task.exposedSources ?? []), ...sources]);
    seen.delete(task.scopedKey);
    task.exposedSources = [...seen];
    this.store.upsertTask(task);
  }

  previewBrief(taskId: string): string {
    const task = this.requireTask(taskId);
    return buildBrief({ store: this.store, stateDir: this.stateDir, task, snapshot: this.snapshotOf(task) }).text;
  }

  /**
   * Take a capture as the task's page before its content is sent anywhere: one of another item is
   * refused, and history made without a browser profile moves to the capture's. The caller saves
   * the task.
   */
  acceptSnapshot(task: DurableTask, snapshot: SourceSnapshot): void {
    this.adoptProfile(task, snapshot, this.keyWith(task, snapshot));
  }

  /** The key the task will have once the snapshot is accepted. Throws if the snapshot is not its own. */
  keyWith(task: DurableTask, snapshot: SourceSnapshot): string {
    this.requireOwnSnapshot(task, snapshot);
    const { scope, scopedKey } = snapshot.artifact;
    return scope?.profile && scopedKey && !task.scope?.profile ? scopedKey : task.scopedKey;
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
  private adoptProfile(task: DurableTask, { artifact: { scope } }: SourceSnapshot, scopedKey: string): void {
    if (scopedKey === task.scopedKey) return;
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
    // The folder chosen for the page comes along.
    copyPin(this.stateDir, previousKey, scopedKey);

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

  // ---- Notifications and menu ----

  /** What the task's agents drafted and the user has not decided. Nothing for a removed page. */
  pendingDrafts(taskId: string): PendingApproval[] {
    const task = this.store.getTask(taskId);
    if (!task || this.store.revocations()([task.scopedKey])) return [];
    return loadApprovals(this.stateDir, taskApprovalKey(taskId)).filter((draft) => draft.status === "pending");
  }

  /** Announce the drafts waiting for the user. Each one is announced once. */
  announceApprovals(key: string): void {
    for (const approval of loadApprovals(this.stateDir, key)) {
      const task = approval.taskId ? this.store.getTask(approval.taskId) : null;
      if (!task) continue;
      if (approval.status !== "pending") {
        this.markActed(approval.id);
        continue;
      }
      const id = `notif-${approval.id}`;
      if (this.store.getNotification(id)) continue;
      const notification: ClipNotification = {
        id,
        taskId: task.taskId,
        conversationId: this.store.latestConversationId(task.taskId),
        artifactKey: task.artifactKey,
        returnUrl: task.returnUrl,
        kind: "approval",
        title: `${task.label}: approval needed`,
        body: approval.summary,
        read: false,
        acted: false,
        createdAt: Date.now(),
      };
      this.store.upsertNotification(notification);
      this.broadcast({ type: "notification", notification });
    }
  }

  /** The user approved a draft and may be gone by the time it turns out that it was not sent. */
  announceUnsent(taskId: string, draft: PendingApproval, reason: string): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    const notification: ClipNotification = {
      id: `notif-${draft.id}-unsent`,
      taskId: task.taskId,
      conversationId: this.store.latestConversationId(taskId),
      artifactKey: task.artifactKey,
      returnUrl: task.returnUrl,
      kind: "failed",
      title: `${task.label}: not sent`,
      body: `${draft.summary}: ${reason}`,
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

  openNotification(notificationId: string): { task: DurableTask } {
    const notification = this.store.getNotification(notificationId);
    if (!notification) throw new Error("That notification no longer exists.");
    this.store.upsertNotification({ ...notification, read: true });
    return this.getTaskDetail(notification.taskId);
  }

  dismissNotification(notificationId: string): void {
    const notification = this.store.getNotification(notificationId);
    if (notification) this.store.upsertNotification({ ...notification, read: true });
  }

  getTaskDetail(taskId: string): { task: DurableTask } {
    return { task: this.requireTask(taskId) };
  }

  getMenuStatus(): MenuStatus {
    const revoked = this.store.revocations();
    const notifications = this.store.listDraftNotifications(30).filter(({ taskId }) => {
      const task = this.store.getTask(taskId);
      return task && !revoked([task.scopedKey]);
    });
    const status: MenuStatus = { needsInput: [], notifications };
    for (const taskId of this.store.listTasksAwaitingApproval()) {
      const task = this.store.getTask(taskId);
      const approvals = this.pendingDrafts(taskId);
      if (!task || approvals.length === 0) continue;
      status.needsInput.push({ task, approvals, conversationId: this.store.latestConversationId(taskId) });
    }
    return status;
  }

  // ---- Lookup ----

  private broadcast(msg: ServerMessage): void {
    for (const listener of this.listeners) listener(msg);
  }

  private requireTask(taskId: string): DurableTask {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error("That task no longer exists.");
    return task;
  }
}
