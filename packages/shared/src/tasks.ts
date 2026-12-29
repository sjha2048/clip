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
  /** Where to see what changed: for a pull request, the comparison with what was last seen. */
  openUrl?: string;
  confidence: "verified" | "partial";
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
  /** Of the page's session that drafted something, when there is one. */
  conversationId?: string;
  /** New ones are "approval", or "failed" for a draft that was not sent. Earlier versions stored the others too. */
  kind: "needs_input" | "approval" | "completed" | "failed";
  title: string;
  body: string;
  read: boolean;
  acted: boolean;
  createdAt: number;
}

/** What a session gets from its page, in facts the window can state. */
export interface PageRead {
  /**
   * "saved": the page was not read this time, and the agent gets what an earlier read kept.
   * "url-only": the address and title. "nothing": not even those.
   */
  state: "full" | "partial" | "selection-only" | "url-only" | "saved" | "nothing";
  /** Why only part of the page was read. */
  note?: string;
  url?: string;
  /** Length of the page text. */
  chars?: number;
  /** What else was read, e.g. "3 comments". */
  parts?: string[];
  /** The start of the selection. */
  selection?: string;
  /** Labels of the links found on the page. */
  links?: string[];
  readAt: number;
  /**
   * Why the page text was not read this time, as far as the daemon can tell: no browser extension
   * is connected, a connected one did not send this page, it may not read this site, or it sent no text.
   */
  missing?: "no-extension" | "no-reply" | "not-allowed" | "no-text";
}

/** The folder a new session on a page runs in. */
export interface TaskFolder {
  /** Absent: no repository, so the session gets an empty folder. */
  path?: string;
  /** The folder no longer exists, and a session cannot start in it. */
  gone?: boolean;
  /** Chosen by the user, not matched to the page's repository. */
  chosen?: boolean;
  /** The checkout matched to the page, which dropping the choice goes back to. */
  automatic?: string;
  /** Chosen last for another page from the same place. Offered, never applied. */
  suggestion?: string;
}

/** A next step taken from what is on the page. Choosing it puts `text` in the prompt; nothing is sent. */
export interface Suggestion {
  /** The rule that made it; a page is offered at most one of each. */
  id: string;
  text: string;
  /** Hashes of what it was taken from. Once dismissed, it returns only for one not dismissed. */
  signals: string[];
}

/** One target the user can pick when the page alone does not identify the task. */
export interface BindingCandidate {
  task: DurableTask;
  /** What this target's own browser profile captured. Submit this one, never another target's. */
  snapshot: SourceSnapshot;
  read?: PageRead;
  /** Text that tells the choices apart. */
  label: string;
  /** As `InvocationResult.suggestions`, for this choice. */
  suggestions?: Suggestion[];
}

export interface InvocationResult {
  invocationId: string;
  bindingStatus: "bound" | "ambiguous" | "scratch";
  ambiguityReason?: string;
  /** Every choice, including starting fresh, when `bindingStatus` is "ambiguous". */
  candidates?: BindingCandidate[];
  task: DurableTask;
  snapshot?: SourceSnapshot;
  /** What `snapshot` gives a session. */
  read?: PageRead;
  pendingChanges: ChangeEntry[];
  /** At most three, and none unless the page was just read and has a real signal. */
  suggestions: Suggestion[];
}

export interface MenuStatus {
  /** `conversationId` is the task's session that shows the drafts, when there is one. */
  needsInput: Array<{ task: DurableTask; approvals: PendingApproval[]; conversationId?: string }>;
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
