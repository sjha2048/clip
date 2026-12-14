import fs from "node:fs";
import path from "node:path";
import type { Artifact, ArtifactKind, PageContext } from "@clip/shared";
import {
  artifactDir,
  artifactStatePath,
  deltaMarkdownPath,
  ensureDir,
  memoryMarkdownPath,
  prevContextSnapshotPath,
  workstreamsDir,
} from "./paths.ts";

export interface ArtifactState {
  key: string;
  sessionId: string;
  label: string;
  kind: ArtifactKind;
  url?: string;
  repoRoot?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  visitCount: number;
  lastTitle?: string;
  lastSelection?: string;
  lastContentHash?: string;
}

export type MemorySection = "decisions" | "dismissed" | "questions" | "notes";

const SECTION_HEADINGS: Record<MemorySection, string> = {
  decisions: "## Decisions",
  dismissed: "## Dismissed Findings",
  questions: "## Open Questions",
  notes: "## Notes",
};

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function hashText(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function formatAge(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function normalizeLines(text?: string): string[] {
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export function ensureArtifactMemory(
  stateDir: string,
  sessionId: string,
  key: string,
  label: string,
): string {
  ensureDir(artifactDir(sessionId, stateDir));
  const memFile = memoryMarkdownPath(sessionId, stateDir);
  if (!fs.existsSync(memFile)) {
    const template = [
      `# Memory: ${label}`,
      "",
      `Artifact: \`${key}\``,
      "",
      "## Decisions",
      "",
      "## Dismissed Findings",
      "",
      "## Open Questions",
      "",
      "## Notes",
      "",
    ].join("\n");
    writeFileAtomic(memFile, template);
  }
  return memFile;
}

export function readArtifactState(stateDir: string, sessionId: string): ArtifactState | null {
  try {
    const raw = fs.readFileSync(artifactStatePath(stateDir ? sessionId : sessionId, stateDir), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as ArtifactState) : null;
  } catch {
    return null;
  }
}

export interface VisitRecordResult {
  memoryFile: string;
  deltaFile?: string;
  state: ArtifactState;
  changed: boolean;
}

export function recordVisitAndComputeDelta(
  stateDir: string,
  sessionId: string,
  input: {
    key: string;
    artifact?: Artifact;
    context?: PageContext;
    repoRoot?: string;
    countVisit?: boolean;
  },
): VisitRecordResult {
  const label = input.artifact?.label ?? input.key;
  const kind = input.artifact?.kind ?? "scratch";
  const memoryFile = ensureArtifactMemory(stateDir, sessionId, input.key, label);

  const now = Date.now();
  const prevState = readArtifactState(stateDir, sessionId);
  const prevSnapshotPath = prevContextSnapshotPath(sessionId, stateDir);
  const deltaPath = deltaMarkdownPath(sessionId, stateDir);

  const url = input.context?.url ?? input.artifact?.url;
  const title = input.context?.title?.trim() || undefined;
  const selection = input.context?.selection?.trim() || undefined;
  const text = input.context?.text?.trim() || undefined;
  const contentHash = text ? hashText(text) : undefined;

  let changed = false;
  let deltaFile: string | undefined;

  if (prevState) {
    const changes: string[] = [];

    if (title && prevState.lastTitle && title !== prevState.lastTitle) {
      changes.push(`- Title changed: "${prevState.lastTitle}" -> "${title}"`);
    }
    if (url && prevState.url && url !== prevState.url) {
      changes.push(`- URL changed: ${prevState.url} -> ${url}`);
    }
    if (selection && selection !== prevState.lastSelection) {
      changes.push(`- New highlighted selection (${selection.length} chars)`);
    }

    const addedLines: string[] = [];
    const removedLines: string[] = [];

    if (contentHash && prevState.lastContentHash && contentHash !== prevState.lastContentHash) {
      let prevText = "";
      try {
        prevText = fs.readFileSync(prevSnapshotPath, "utf8");
      } catch {
        // Previous snapshot absent.
      }
      const prevSet = new Set(normalizeLines(prevText));
      const currLines = normalizeLines(text);
      const currSet = new Set(currLines);

      for (const line of currLines) {
        if (!prevSet.has(line)) {
          addedLines.push(line);
          if (addedLines.length >= 25) break;
        }
      }
      for (const line of prevSet) {
        if (!currSet.has(line)) {
          removedLines.push(line);
          if (removedLines.length >= 25) break;
        }
      }
      changes.push(
        `- Page content changed (+${addedLines.length} added / -${removedLines.length} removed lines sampled)`,
      );
    }

    if (changes.length > 0) {
      changed = true;
      const lines: string[] = [
        `# Delta since last visit (${formatAge(now - prevState.lastSeenAt)})`,
        "",
        `- Artifact: \`${input.key}\``,
        `- Previous visit: ${new Date(prevState.lastSeenAt).toISOString()} (visit #${prevState.visitCount})`,
        `- Current visit: ${new Date(now).toISOString()}`,
        "",
        "## Summary",
        "",
        ...changes,
      ];

      if (addedLines.length > 0) {
        lines.push("", "## Added lines", "", ...addedLines.map((l) => `+ ${l}`));
      }
      if (removedLines.length > 0) {
        lines.push("", "## Removed lines", "", ...removedLines.map((l) => `- ${l}`));
      }
      lines.push("");

      writeFileAtomic(deltaPath, lines.join("\n"));
      deltaFile = deltaPath;
    } else if (fs.existsSync(deltaPath)) {
      deltaFile = deltaPath;
    }
  }

  const nextState: ArtifactState = {
    key: input.key,
    sessionId,
    label,
    kind,
    url: url ?? prevState?.url,
    repoRoot: input.repoRoot ?? prevState?.repoRoot,
    firstSeenAt: prevState?.firstSeenAt ?? now,
    lastSeenAt: now,
    visitCount: (prevState?.visitCount ?? 0) + (input.countVisit === false ? 0 : 1),
    lastTitle: title ?? prevState?.lastTitle,
    lastSelection: selection ?? prevState?.lastSelection,
    lastContentHash: contentHash ?? prevState?.lastContentHash,
  };

  writeFileAtomic(artifactStatePath(sessionId, stateDir), JSON.stringify(nextState, null, 2) + "\n");
  if (text !== undefined) {
    writeFileAtomic(prevSnapshotPath, text);
  }

  return { memoryFile, deltaFile, state: nextState, changed };
}

export function appendMemoryEntry(
  memoryFile: string,
  section: MemorySection,
  text: string,
): void {
  const cleaned = text.trim();
  if (!cleaned) throw new Error("Memory entry text cannot be empty");

  const heading = SECTION_HEADINGS[section];
  const stamp = new Date().toISOString().slice(0, 10);
  const bullet = `- [${stamp}] ${cleaned}`;

  let content = "";
  try {
    content = fs.readFileSync(memoryFile, "utf8");
  } catch {
    content = `# Memory\n\n${heading}\n\n`;
  }

  const lines = content.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase());

  if (headingIdx === -1) {
    const appended = `${content.trimEnd()}\n\n${heading}\n\n${bullet}\n`;
    writeFileAtomic(memoryFile, appended);
    return;
  }

  // Insert right before the next "## " heading (or at EOF), trimming trailing blank lines inside the section.
  let insertAt = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    if (lines[i]!.startsWith("## ")) {
      insertAt = i;
      break;
    }
  }
  while (insertAt > headingIdx + 1 && lines[insertAt - 1]!.trim() === "") {
    insertAt -= 1;
  }

  lines.splice(insertAt, 0, bullet);
  writeFileAtomic(memoryFile, `${lines.join("\n").trimEnd()}\n`);
}

export interface RecallHit {
  source: string;
  file: string;
  line: number;
  text: string;
}

export function recallAcrossState(
  stateDir: string,
  query: string,
  limit = 20,
): RecallHit[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return [];

  const candidates: Array<{ source: string; file: string }> = [];

  const artifactsRoot = path.join(stateDir, "artifacts");
  try {
    for (const entry of fs.readdirSync(artifactsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const name of ["memory.md", "context.md"]) {
        const f = path.join(artifactsRoot, entry.name, name);
        if (fs.existsSync(f)) {
          candidates.push({ source: `${entry.name}/${name}`, file: f });
        }
      }
    }
  } catch {
    // No artifacts dir yet.
  }

  const wsRoot = workstreamsDir(stateDir);
  try {
    for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        candidates.push({
          source: `workstream/${entry.name}`,
          file: path.join(wsRoot, entry.name),
        });
      }
    }
  } catch {
    // No workstreams dir yet.
  }

  const hits: RecallHit[] = [];

  for (const cand of candidates) {
    let raw: string;
    try {
      raw = fs.readFileSync(cand.file, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const lower = line.toLowerCase();
      if (terms.every((t) => lower.includes(t))) {
        hits.push({
          source: cand.source,
          file: cand.file,
          line: i + 1,
          text: line.trim().slice(0, 220),
        });
        if (hits.length >= limit) return hits;
      }
    }
  }

  return hits;
}
