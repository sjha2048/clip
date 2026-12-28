/**
 * Relations between work items: which other items a task links to, and which part of a source a
 * decision's evidence records.
 */

import crypto from "node:crypto";
import type { DurableTask, EvidenceLink, ObservedSourceState } from "@clip/shared";
import { siblingKey, workstreamSiblings } from "./identity.ts";
import type { StructuredFields } from "./sources/index.ts";
import { getWorkstreamForArtifact } from "./workstreams.ts";

const EXCERPT_CHARS = 400;

/** Explicitly linked items: workstream siblings and sources cited by decisions. */
export function linkedKeys(stateDir: string, task: DurableTask): string[] {
  const keys = new Set<string>();
  for (const entry of workstreamSiblings(getWorkstreamForArtifact(stateDir, task.scopedKey), task.scopedKey)) {
    keys.add(siblingKey(entry, task.scope));
  }
  for (const decision of task.decisions) {
    for (const link of decision.evidenceLinks) keys.add(link.sourceKey);
  }
  keys.delete(task.scopedKey);
  return [...keys];
}

/** The most specific comparable part of an observation. */
export function materialVersion(
  state: ObservedSourceState | undefined,
): Pick<EvidenceLink, "locator" | "contentHash" | "excerpt"> {
  if (!state) return {};
  const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
  const criteria = (state.structured as StructuredFields | undefined)?.acceptanceCriteria;
  if (criteria) {
    return {
      locator: "acceptanceCriteria",
      contentHash: digest(JSON.stringify(criteria)),
      excerpt: criteria.join("\n").slice(0, EXCERPT_CHARS),
    };
  }
  // Partial text or section lists differ between visits without any edit.
  if (state.coverage !== "full") return {};
  if (state.sectionHashes) {
    return { locator: "sections", contentHash: digest(JSON.stringify(Object.entries(state.sectionHashes).sort())) };
  }
  return state.contentHash ? { locator: "text", contentHash: state.contentHash } : {};
}
