import {
  parseArtifact,
  parseScopedArtifact,
  type ArtifactKind,
  type CaptureCoverage,
  type ObservedSourceState,
  type SourceAccessState,
  type SourceLink,
  type SourceSnapshot,
} from "@clip/shared";
import type {
  CheckField,
  CommitField,
  MessageField,
  NodeField,
  SectionField,
  SourceCaptureInput,
  SourceResolveInput,
  StructuredFields,
} from "./types.ts";

const MAX_LINKS = 50;

export function hashText(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function resolveIdentity(input: SourceResolveInput) {
  return parseScopedArtifact(input.url, input.title, {
    scope: input.scope,
    focus: input.focus,
    stableId: input.stableId,
  });
}

function str(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return undefined;
  return value.trim() || undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Undefined when the field was not captured at all. */
function list<T>(value: unknown, map: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: T[] = [];
  for (const item of value) {
    const mapped = map(item);
    if (mapped !== undefined) out.push(mapped);
  }
  return out;
}

function toMessage(item: unknown): MessageField | undefined {
  const r = record(item);
  const text = r ? str(r.text ?? r.body) : str(item);
  if (!text) return undefined;
  const message: MessageField = { id: str(r?.id ?? r?.ts), author: str(r?.author), text };
  if (typeof r?.resolved === "boolean") {
    message.resolved = r.resolved;
    message.thread = str(r.thread);
  }
  return message;
}

function toSection(item: unknown): SectionField | undefined {
  const r = record(item);
  if (!r) return undefined;
  const heading = str(r.heading ?? r.title) ?? str(r.id);
  if (!heading) return undefined;
  return { id: str(r.id), heading, text: str(r.text) ?? "" };
}

function toCommit(item: unknown): CommitField | undefined {
  const r = record(item);
  const sha = r ? str(r.sha ?? r.oid) : str(item);
  return sha ? { sha, message: str(r?.message) } : undefined;
}

function toCheck(item: unknown): CheckField | undefined {
  const r = record(item);
  const name = str(r?.name);
  const status = str(r?.conclusion ?? r?.status ?? r?.state);
  return name && status ? { name, status: status.toLowerCase() } : undefined;
}

function toNode(value: unknown): NodeField | undefined {
  const r = record(value);
  if (!r) return undefined;
  let properties: Record<string, string> | undefined;
  for (const [key, raw] of Object.entries(record(r.properties) ?? {})) {
    const v = typeof raw === "boolean" ? String(raw) : str(raw);
    if (v !== undefined) (properties ??= {})[key] = v;
  }
  const node: NodeField = { id: str(r.id), name: str(r.name), type: str(r.type), properties };
  return node.id || node.name || node.type || properties ? node : undefined;
}

function normalizeStructured(raw: Record<string, unknown> | undefined): StructuredFields {
  if (!raw) return {};
  const fields: StructuredFields = {
    sections: list(raw.sections, toSection),
    description: str(raw.description),
    status: str(raw.status),
    acceptanceCriteria: list(raw.acceptanceCriteria, (i) => str(record(i)?.text ?? i)),
    comments: list(raw.comments, toMessage),
    root: toMessage(raw.root),
    replies: list(raw.replies, toMessage),
    reviewComments: list(raw.reviewComments, toMessage),
    commits: list(raw.commits, toCommit),
    checks: list(raw.checks, toCheck),
    node: toNode(raw.node),
  };
  for (const key of Object.keys(fields) as Array<keyof StructuredFields>) {
    if (fields[key] === undefined) delete fields[key];
  }
  return fields;
}

/** Bulleted/numbered lines under a visible "Acceptance Criteria" heading. */
function criteriaFromText(text: string): string[] | undefined {
  const heading = /^[ \t#*]*acceptance criteria[ \t*:]*$/im.exec(text);
  if (!heading) return undefined;
  const items: string[] = [];
  for (const line of text.slice(heading.index + heading[0].length).split("\n")) {
    if (!line.trim()) continue;
    const bullet = /^\s*(?:[-*•]|\d+[.)]|\[[ xX]\])\s+(.+)$/.exec(line);
    if (!bullet) break;
    items.push(bullet[1]!.trim());
  }
  return items.length > 0 ? items : undefined;
}

/** Split on markdown headings; text without headings yields no sections. */
function sectionsFromText(text: string): SectionField[] {
  const sections: SectionField[] = [];
  let heading: string | undefined;
  let body: string[] = [];
  const flush = () => {
    if (heading) sections.push({ heading, text: body.join("\n").trim() });
    body = [];
  };
  for (const line of text.split("\n")) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      heading = match[1]!;
    } else {
      body.push(line);
    }
  }
  flush();
  return sections;
}

function extractLinks(input: SourceCaptureInput, selfKey: string, content: string[]): SourceLink[] {
  const links = new Map<string, SourceLink>();
  const add = (link: SourceLink) => {
    if (links.size >= MAX_LINKS) return;
    const parsed = parseArtifact(link.url);
    if (parsed.kind === "scratch" || parsed.key === selfKey || links.has(parsed.key)) return;
    links.set(parsed.key, {
      ...link,
      key: parsed.key,
      kind: parsed.kind,
      url: parsed.url!,
      label: link.label ?? parsed.label,
    });
  };
  for (const link of input.sourceLinks ?? []) add(link);
  const structuredLinks = input.structured?.links;
  if (Array.isArray(structuredLinks)) {
    for (const item of structuredLinks) {
      const r = record(item);
      const url = str(r ? r.url : item);
      if (url) add({ url, label: str(r?.label) });
    }
  }
  for (const chunk of content) {
    for (const match of chunk.matchAll(/https?:\/\/[^\s<>"'`|\\)\]}]+/g)) {
      add({ url: match[0].replace(/[.,;:!?]+$/, "") });
    }
  }
  return [...links.values()];
}

const VIRTUALIZED: Partial<Record<ArtifactKind, string>> = {
  notion: "Off-screen Notion blocks and collapsed toggles may be missing.",
  confluence: "Collapsed or lazy-loaded Confluence sections may be missing.",
  slack: "Only loaded Slack messages were captured.",
  figma: "Only visible Figma panel and node details were captured; the canvas is not readable.",
  "github-pr": "Collapsed diffs and hidden conversations may be missing.",
};

export function buildSnapshot(input: SourceCaptureInput): SourceSnapshot {
  const artifact = resolveIdentity(input);
  const accessState: SourceAccessState = input.accessState ?? "authorized";
  const blocked =
    accessState === "denied" || accessState === "revoked" || input.coverage === "unavailable";

  const text = !blocked && input.text?.trim() ? input.text : undefined;
  const selection = !blocked && input.selection?.trim() ? input.selection : undefined;
  const structured = blocked ? {} : normalizeStructured(input.structured);
  if (!blocked && artifact.kind === "jira" && !structured.acceptanceCriteria && text) {
    const criteria = criteriaFromText(text);
    if (criteria) structured.acceptanceCriteria = criteria;
  }
  const hasStructured = Object.keys(structured).length > 0;

  let coverage: CaptureCoverage;
  let coverageNote: string | undefined;
  if (blocked) {
    coverage = "unavailable";
    coverageNote =
      accessState === "revoked"
        ? "Access to this source was revoked."
        : accessState === "denied"
          ? "Access to this source was denied."
          : "Page content could not be read.";
  } else if (text || hasStructured) {
    // Completeness is only claimed when the capturer declares it.
    coverage = input.coverage === "full" && accessState === "authorized" ? "full" : "partial";
    if (coverage === "partial") {
      coverageNote = VIRTUALIZED[artifact.kind] ?? "Only the visible part of this source was captured.";
    }
  } else if (selection) {
    coverage = "selection-only";
    coverageNote = "Only the highlighted selection was captured.";
  } else if (artifact.url) {
    coverage = "url-only";
    coverageNote = "Only the address and title were captured; page content was not read.";
  } else {
    coverage = "unavailable";
    coverageNote = "No page content is attached.";
  }

  const links = blocked
    ? []
    : extractLinks(input, artifact.key, [text, selection].filter((v): v is string => !!v));

  return {
    artifact,
    url: artifact.url,
    title: input.title,
    revision: input.revision,
    selection,
    focus: artifact.focus,
    text,
    structured: hasStructured ? structured : undefined,
    coverage,
    coverageNote,
    accessState,
    sourceLinks: links.length > 0 ? links : undefined,
    capturedAt: input.capturedAt ?? Date.now(),
  };
}

export function sectionKey(section: SectionField): string {
  return section.id ?? section.heading;
}

export function buildObservedState(snapshot: SourceSnapshot): ObservedSourceState {
  const structured = (snapshot.structured ?? {}) as StructuredFields;
  const kind = snapshot.artifact.kind;
  const sections =
    structured.sections ??
    (snapshot.text && (kind === "notion" || kind === "confluence")
      ? sectionsFromText(snapshot.text)
      : []);
  let sectionHashes: Record<string, string> | undefined;
  for (const section of sections) {
    (sectionHashes ??= {})[sectionKey(section)] = hashText(section.text);
  }
  return {
    url: snapshot.url,
    title: snapshot.title,
    revision: snapshot.revision,
    contentHash: snapshot.text ? hashText(snapshot.text) : undefined,
    sectionHashes,
    structured: snapshot.structured,
    coverage: snapshot.coverage,
    observedAt: snapshot.capturedAt,
  };
}

const COVERAGE_LABELS: Record<CaptureCoverage, string> = {
  full: "Full content",
  partial: "Partial content",
  "selection-only": "Selection only",
  "url-only": "URL only",
  unavailable: "Content unavailable",
};

export function formatCoverageLabel(coverage: CaptureCoverage, note?: string): string {
  return note ? `${COVERAGE_LABELS[coverage]}: ${note}` : COVERAGE_LABELS[coverage];
}
