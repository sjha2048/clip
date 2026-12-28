import fs from "node:fs";
import path from "node:path";
import { keyProfile, linkedKey, withoutProfile } from "./identity.ts";
import { filterMemory, readArtifactState } from "./memory.ts";

/** The scoped key of the item an artifacts/ directory belongs to. */
export function dirOwner(stateDir: string, id: string): string | undefined {
  const state = readArtifactState(stateDir, id);
  if (!state) return undefined;
  // Data from earlier versions names the site only in its URL.
  return state.url && state.key === withoutProfile(state.key) ? linkedKey(state.url) : state.key;
}

export function listArtifactDirs(stateDir: string): string[] {
  try {
    return fs
      .readdirSync(path.join(stateDir, "artifacts"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return []; // Nothing has been saved yet.
  }
}

/** What access removal currently hides. */
export interface Access {
  /** Whether access to any of these sources was removed. */
  revoked: (sourceKeys: Iterable<string>) => boolean;
  /** Whether a saved memory entry draws on a source whose access was removed. */
  hidden: (entryId: string) => boolean;
}

/**
 * The readable part of a saved file, or null to leave it out, for `recallAcrossState`. `only`
 * limits results to these items and this workstream.
 */
export function recallView(
  stateDir: string,
  access: Access,
  only?: { keys?: ReadonlySet<string>; workstreamId?: string; profile?: string },
): (source: string, content: string) => string | null {
  return (source, content) => {
    const [dir, file] = source.split("/") as [string, string];
    if (dir === "workstream") return only?.keys && file !== `${only.workstreamId}.md` ? null : content;
    // Files written for one task's sessions repeat page text that belongs to other items.
    if (dir.startsWith("clip-task-")) return null;
    const owner = dirOwner(stateDir, dir);
    if (owner && access.revoked([owner])) return null;
    if (only?.profile) {
      const other = owner ? keyProfile(owner) : undefined;
      if (other && other !== only.profile) return null;
    }
    if (only?.keys && !(owner && only.keys.has(owner))) return null;
    return file === "memory.md" ? filterMemory(content, access.hidden) : content;
  };
}
