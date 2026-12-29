/**
 * What a session gets from its page, as the window states it. Only what the capture says, and what
 * an earlier message saved for the agent; nothing is guessed.
 */
import fs from "node:fs";
import { keyToSessionId, type PageContext, type PageRead, type SourceSnapshot } from "@clip/shared";
import { contextJsonPath } from "./paths.ts";
import type { StructuredFields } from "./sources/index.ts";

const EXCERPT_CHARS = 200;

function excerpt(selection: string | undefined): string | undefined {
  const line = selection?.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > EXCERPT_CHARS ? `${line.slice(0, EXCERPT_CHARS).toWellFormed()}…` : line;
}

function partsOf(fields: StructuredFields): string[] | undefined {
  const parts: string[] = [];
  const count = (items: number, one: string, many = `${one}s`): void => {
    if (items > 0) parts.push(`${items} ${items === 1 ? one : many}`);
  };
  if (fields.description) parts.push("description");
  if (fields.status) parts.push("status");
  count(fields.acceptanceCriteria?.length ?? 0, "acceptance criterion", "acceptance criteria");
  count(fields.sections?.length ?? 0, "section");
  count((fields.comments?.length ?? 0) + (fields.reviewComments?.length ?? 0), "comment");
  count(fields.replies?.length ?? 0, "reply", "replies");
  count(fields.commits?.length ?? 0, "commit");
  count(fields.checks?.length ?? 0, "check");
  if (fields.node) parts.push("selected layer");
  return parts.length > 0 ? parts : undefined;
}

/** The page content that $CLIP_CONTEXT_FILE of this task still holds. */
export function savedRead(stateDir: string, taskId: string): PageRead | undefined {
  let context: PageContext | undefined;
  try {
    const file = contextJsonPath(keyToSessionId(taskId), stateDir);
    // Written by `writeArtifactContext`.
    const written: { context?: PageContext } = JSON.parse(fs.readFileSync(file, "utf8"));
    context = written.context;
  } catch {
    return undefined;
  }
  const chars = context?.text?.trim().length || undefined;
  const selection = excerpt(context?.selection);
  if (!context || (!chars && !selection)) return undefined;
  return { state: "saved", url: context.url || undefined, chars, selection, readAt: context.capturedAt };
}

export function pageRead(
  stateDir: string,
  taskId: string,
  snapshot: SourceSnapshot,
  /** `earlier`: the capture was not made now. */
  { earlier, missing }: { earlier?: boolean; missing?: PageRead["missing"] } = {},
): PageRead {
  const { url, capturedAt: readAt, coverage, coverageNote, accessState, text, structured } = snapshot;
  if (accessState === "revoked") return { state: "nothing", readAt };
  const selection = excerpt(snapshot.selection);
  const links = snapshot.sourceLinks?.map((link) => link.label || link.url);
  if (text || structured) {
    return {
      state: earlier ? "saved" : coverage === "full" ? "full" : "partial",
      note: coverage === "full" ? undefined : coverageNote,
      url,
      chars: text?.trim().length,
      parts: structured && partsOf(structured as StructuredFields),
      selection,
      links,
      readAt,
    };
  }
  if (selection) return { state: earlier ? "saved" : "selection-only", url, selection, links, readAt, missing };
  // The agent is not sent an earlier capture, but its context file keeps it.
  const saved = savedRead(stateDir, taskId);
  if (saved) return { ...saved, missing };
  return url ? { state: "url-only", url, readAt, missing } : { state: "nothing", readAt };
}
