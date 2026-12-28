import type { Artifact, ArtifactFocus, ArtifactKind, IdentityScope } from "./artifact.ts";
import type { PendingApproval } from "./protocol.ts";

export type CaptureCoverage =
  | "full"
  | "partial"
  | "selection-only"
  | "url-only"
  | "unavailable";

export type SourceAccessState = "authorized" | "partial" | "denied" | "revoked";

export interface SourceLink {
  key?: string;
  kind?: ArtifactKind;
  url: string;
  label?: string;
  revision?: string;
}

export interface SourceSnapshot {
  artifact: Artifact;
  url?: string;
  title?: string;
  revision?: string;
  selection?: string;
  focus?: ArtifactFocus;
  text?: string;
  /** Source-specific structured fields (acceptance criteria, replies, checks, etc.). */
  structured?: Record<string, unknown>;
  coverage: CaptureCoverage;
  coverageNote?: string;
  accessState: SourceAccessState;
  sourceLinks?: SourceLink[];
  capturedAt: number;
}

export interface ObservedSourceState {
  url?: string;
  title?: string;
  revision?: string;
  contentHash?: string;
  sectionHashes?: Record<string, string>;
  structured?: Record<string, unknown>;
  coverage: CaptureCoverage;
  observedAt: number;
}

export interface ChangeEntry {
  id: string;
  kind:
    | "section-edited"
    | "criteria-changed"
    | "replies-added"
    | "revision-updated"
    | "commits-added"
    | "checks-changed"
    | "node-changed"
    | "content-changed"
    | "title-changed"
    | "url-changed"
    | "linked-source-changed";
  summary: string;
  before?: string;
  after?: string;
  section?: string;
  revision?: string;
  sourceUrl?: string;
  confidence: "verified" | "partial";
}

export interface ActionSuggestion {
  id: string;
  label: string;
  promptTemplate: string;
  kind: "compare" | "check" | "summarize" | "investigate" | "draft" | "recheck" | "attach-context";
  groundedIn: string[];
  partial?: boolean;
}

export interface EvidenceLink {
  id: string;
  sourceKey: string;
  sourceKind: ArtifactKind;
  sourceUrl?: string;
  revision?: string;
  /** Part of the source that `contentHash` covers, e.g. "acceptanceCriteria". */
  locator?: string;
  contentHash?: string;
  excerpt?: string;
  provenance: "user-confirmed" | "agent-proposed" | "observed";
  timestamp: number;
}

export interface DecisionRecord {
  id: string;
  text: string;
  rationale?: string;
  status: "confirmed" | "proposed" | "superseded" | "needs-recheck";
  evidenceLinks: EvidenceLink[];
  /** Sources the proposing agent had seen; its wording may draw on any of them. */
  sources?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface FailedAttempt {
  id: string;
  summary: string;
  reason: string;
  retryCondition?: string;
  sources?: string[];
  timestamp: number;
}

export interface PendingQuestion {
  id: string;
  question: string;
  status: "open" | "answered";
  answer?: string;
  sources?: string[];
  createdAt: number;
}

export interface DurableTask {
  taskId: string;
  artifactKey: string;
  legacyKey?: string;
  scopedKey: string;
  kind: ArtifactKind;
  label: string;
  focus?: ArtifactFocus;
  scope?: IdentityScope;
  objective?: string;
  returnUrl?: string;
  repoRoot?: string;
  harnessId?: string;
  harnessCwd?: string;
  /** Session key of the terminal overlay of earlier versions, listed as "Earlier session". */
  ptySessionKey?: string;
  /** Set when a previously linked source was revoked and the old transcript may contain private content. */
  sessionTainted?: boolean;
  /** Directory ID under artifacts/ holding this item's memory.md. */
  memoryId?: string;
  /** Scoped keys of other sources this task's agents may have seen. */
  exposedSources?: string[];
  decisions: DecisionRecord[];
  failedAttempts: FailedAttempt[];
  pendingQuestions: PendingQuestion[];
  evidenceLinks: EvidenceLink[];
  observedState?: ObservedSourceState;
  reviewedState?: ObservedSourceState;
  pendingChanges: ChangeEntry[];
  /** Background runs of earlier versions. */
  runIds: string[];
  createdAt: number;
  updatedAt: number;
}

/** A background run of an earlier version, as far as it is still read. */
export interface TaskRun {
  runId: string;
  taskId: string;
  status: string;
  prompt: string;
  outputText: string;
  /** Scoped keys of other sources this run may have seen. */
  exposedSources?: string[];
  createdAt: number;
  settledAt?: number;
}

export interface ClipNotification {
  id: string;
  taskId: string;
  artifactKey: string;
  returnUrl?: string;
  /** New ones are only "approval". Earlier versions stored the others too. */
  kind: "needs_input" | "approval" | "completed" | "failed";
  title: string;
  body: string;
  read: boolean;
  acted: boolean;
  createdAt: number;
}

export interface CrossSourceDiscrepancy {
  id: string;
  decisionId: string;
  decisionText: string;
  localSourceUrl?: string;
  linkedSourceKey: string;
  linkedSourceUrl?: string;
  previousRevision?: string;
  currentRevision?: string;
  previousExcerpt?: string;
  currentExcerpt?: string;
  summary: string;
}

export interface PrDependencyStatus {
  siblingKey: string;
  siblingUrl?: string;
  commitSha?: string;
  status: "present-in-head" | "sibling-only" | "unverified";
  evidence: string;
}

/** One target the user can pick when the page alone does not identify the task. */
export interface BindingCandidate {
  task: DurableTask;
  /** What this target's own browser profile captured. Submit this one, never another target's. */
  snapshot: SourceSnapshot;
  /** Text that tells the choices apart. */
  label: string;
}

export interface InvocationResult {
  invocationId: string;
  bindingStatus: "bound" | "ambiguous" | "scratch";
  ambiguityReason?: string;
  /** Every choice, including starting fresh, when `bindingStatus` is "ambiguous". */
  candidates?: BindingCandidate[];
  task: DurableTask;
  siblingTasks: DurableTask[];
  snapshot?: SourceSnapshot;
  pendingChanges: ChangeEntry[];
  suggestions: ActionSuggestion[];
  discrepancies: CrossSourceDiscrepancy[];
  prDependencies: PrDependencyStatus[];
  coverage: CaptureCoverage;
  coverageLabel: string;
}

export interface MenuStatus {
  needsInput: Array<{ task: DurableTask; approvals: PendingApproval[] }>;
  notifications: ClipNotification[];
}

export interface RecallResultItem {
  taskId?: string;
  artifactKey?: string;
  source: string;
  file?: string;
  line?: number;
  excerpt: string;
  score: number;
  provenance?: "user-confirmed" | "agent-proposed" | "observed";
  updatedAt?: number;
  /** Scoped keys of the sources this text may draw on. */
  sources?: string[];
}
