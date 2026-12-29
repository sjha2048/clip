import type {
  ArtifactFocus,
  CaptureCoverage,
  IdentityScope,
  SourceAccessState,
  SourceLink,
} from "@clip/shared";

export interface SourceResolveInput {
  url?: string;
  title?: string;
  focus?: ArtifactFocus;
  scope?: IdentityScope;
  /** Stable ID from an authorized integration (e.g. Jira numeric issue ID). */
  stableId?: string;
}

/** Raw capture as delivered by the `invoke` client message. */
export interface SourceCaptureInput extends SourceResolveInput {
  selection?: string;
  text?: string;
  /** Untrusted source-specific fields; normalized into {@link StructuredFields}. */
  structured?: Record<string, unknown>;
  coverage?: CaptureCoverage;
  accessState?: SourceAccessState;
  revision?: string;
  sourceLinks?: SourceLink[];
  capturedAt?: number;
}

export interface SectionField {
  id?: string;
  heading: string;
  text: string;
}

export interface MessageField {
  id?: string;
  author?: string;
  text: string;
  /** Of a review comment whose page says whether its thread is resolved. */
  resolved?: boolean;
  thread?: string;
}

export interface CommitField {
  sha: string;
  message?: string;
}

export interface CheckField {
  name: string;
  status: string;
}

export interface NodeField {
  id?: string;
  name?: string;
  type?: string;
  properties?: Record<string, string>;
}

/**
 * Normalized shape of `SourceSnapshot.structured`. A field is present only when
 * it was captured; an empty array means "captured, and there were none".
 */
export type StructuredFields = {
  sections?: SectionField[];
  description?: string;
  status?: string;
  acceptanceCriteria?: string[];
  comments?: MessageField[];
  /** The message a Slack thread answers. */
  root?: MessageField;
  replies?: MessageField[];
  reviewComments?: MessageField[];
  commits?: CommitField[];
  checks?: CheckField[];
  node?: NodeField;
};
