import fs from "node:fs";
import path from "node:path";
import type { WorkstreamArtifactEntry, WorkstreamInfo } from "@clip/shared";
import { sameItem } from "./identity.ts";
import { ensureDir, workstreamsDir } from "./paths.ts";

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function slugifyWorkstream(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) {
    throw new Error("Workstream name must include letters or numbers");
  }
  return slug;
}

function workstreamJsonPath(stateDir: string, id: string): string {
  return path.join(workstreamsDir(stateDir), `${id}.json`);
}

function workstreamMarkdownPath(stateDir: string, id: string): string {
  return path.join(workstreamsDir(stateDir), `${id}.md`);
}

function ensureWorkstreamMarkdown(stateDir: string, id: string, name: string): string {
  const mdPath = workstreamMarkdownPath(stateDir, id);
  if (!fs.existsSync(mdPath)) {
    writeFileAtomic(
      mdPath,
      [`# Workstream: ${name}`, "", "## Shared Decisions", "", "## Rollout / Merge Order", "", "## Notes", ""].join(
        "\n",
      ),
    );
  }
  return mdPath;
}

function readWorkstreamFile(filePath: string): WorkstreamInfo | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") return null;
    return parsed as WorkstreamInfo;
  } catch {
    return null;
  }
}

export function listWorkstreams(stateDir: string): WorkstreamInfo[] {
  const dir = workstreamsDir(stateDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: WorkstreamInfo[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const ws = readWorkstreamFile(path.join(dir, entry.name));
    if (ws) out.push(ws);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getWorkstreamForArtifact(
  stateDir: string,
  key: string,
): WorkstreamInfo | undefined {
  for (const ws of listWorkstreams(stateDir)) {
    if (ws.artifacts.some((a) => sameItem(key, a.key, a.url))) {
      return ws;
    }
  }
  return undefined;
}

export function linkArtifactToWorkstream(
  stateDir: string,
  entry: WorkstreamArtifactEntry,
  workstreamNameOrId: string | null,
): { workstream?: WorkstreamInfo; affectedKeys: string[] } {
  ensureDir(workstreamsDir(stateDir));
  const affected = new Set<string>([entry.key]);

  // 1. Remove from any other workstream it currently belongs to.
  const targetId = workstreamNameOrId ? slugifyWorkstream(workstreamNameOrId) : null;
  for (const ws of listWorkstreams(stateDir)) {
    if (ws.id === targetId) continue;
    if (ws.artifacts.some((a) => sameItem(entry.key, a.key, a.url))) {
      ws.artifacts = ws.artifacts.filter((a) => !sameItem(entry.key, a.key, a.url));
      ws.updatedAt = Date.now();
      for (const a of ws.artifacts) affected.add(a.key);
      writeFileAtomic(workstreamJsonPath(stateDir, ws.id), JSON.stringify(ws, null, 2) + "\n");
    }
  }

  if (!targetId || !workstreamNameOrId) {
    return { workstream: undefined, affectedKeys: Array.from(affected) };
  }

  // 2. Load or create target workstream.
  const jsonPath = workstreamJsonPath(stateDir, targetId);
  const existing = readWorkstreamFile(jsonPath);
  const name = existing?.name ?? workstreamNameOrId.trim();
  const memoryFile = ensureWorkstreamMarkdown(stateDir, targetId, name);

  const artifacts = existing ? existing.artifacts.filter((a) => !sameItem(entry.key, a.key, a.url)) : [];
  artifacts.push(entry);

  const updated: WorkstreamInfo = {
    id: targetId,
    name,
    artifacts,
    memoryFile,
    updatedAt: Date.now(),
  };

  for (const a of updated.artifacts) affected.add(a.key);
  writeFileAtomic(jsonPath, JSON.stringify(updated, null, 2) + "\n");

  return { workstream: updated, affectedKeys: Array.from(affected) };
}
