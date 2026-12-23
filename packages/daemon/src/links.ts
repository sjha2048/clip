/**
 * Relations between work items: which stored task a link points at, whether evidence behind a
 * decision has changed, and whether a sibling PR's commit is in this PR.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import type {
  CrossSourceDiscrepancy,
  DurableTask,
  EvidenceLink,
  ObservedSourceState,
  PrDependencyStatus,
} from "@clip/shared";
import { siblingKey, workstreamSiblings } from "./identity.ts";
import type { StructuredFields } from "./sources/index.ts";
import { decisionSources, type ClipStore } from "./store.ts";
import { getWorkstreamForArtifact } from "./workstreams.ts";

const EXCERPT_CHARS = 400;
/** Anything else could be read by Git as a branch name or an option. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;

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

/** Decisions whose cited source now reads differently from when they were recorded. */
export function findDiscrepancies(
  store: ClipStore,
  task: DurableTask,
  revoked: (keys: Iterable<string>) => boolean,
): CrossSourceDiscrepancy[] {
  const out: CrossSourceDiscrepancy[] = [];
  for (const decision of task.decisions) {
    if (decision.status === "superseded" || revoked([task.scopedKey, ...decisionSources(decision)])) continue;
    for (const link of decision.evidenceLinks) {
      if (link.sourceKey === task.scopedKey || !link.contentHash) continue;
      const linked = store.findTasksByScopedKey(link.sourceKey).find((t) => t.observedState);
      const current = materialVersion(linked?.observedState);
      if (!linked || current.locator !== link.locator || current.contentHash === link.contentHash) continue;
      out.push({
        id: `disc-${decision.id}-${linked.taskId}`,
        decisionId: decision.id,
        decisionText: decision.text,
        localSourceUrl: task.returnUrl,
        linkedSourceKey: link.sourceKey,
        linkedSourceUrl: linked.returnUrl ?? link.sourceUrl,
        previousRevision: link.revision,
        currentRevision: linked.observedState?.revision,
        previousExcerpt: link.excerpt,
        currentExcerpt: current.excerpt,
        summary: `${linked.label} changed after this was decided.`,
      });
    }
  }
  return out;
}

async function isAncestor(repoRoot: string, commit: string, head: string): Promise<boolean | undefined> {
  const child = Bun.spawn(["git", "-C", repoRoot, "merge-base", "--is-ancestor", commit, head], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 2_000,
  });
  const code = await child.exited;
  return code === 0 ? true : code === 1 ? false : undefined;
}

/** Whether each sibling PR's latest known commit is contained in this PR's observed head. */
export async function findPrDependencies(
  store: ClipStore,
  stateDir: string,
  task: DurableTask,
  revoked: (keys: Iterable<string>) => boolean,
): Promise<PrDependencyStatus[]> {
  if (task.kind !== "github-pr") return [];
  const siblings = workstreamSiblings(getWorkstreamForArtifact(stateDir, task.scopedKey), task.scopedKey).filter(
    (a) => a.kind === "github-pr" && !revoked([siblingKey(a, task.scope)]),
  );
  const head = task.observedState?.revision;
  const repoRoot = task.repoRoot && fs.existsSync(task.repoRoot) ? task.repoRoot : undefined;

  return Promise.all(
    siblings.map(async (sibling): Promise<PrDependencyStatus> => {
      const observed = store
        .findTasksByScopedKey(siblingKey(sibling, task.scope))
        .find((t) => t.observedState)?.observedState;
      const commits = (observed?.structured as StructuredFields | undefined)?.commits;
      const commitSha = observed?.revision ?? commits?.at(-1)?.sha;
      const base = { siblingKey: sibling.key, siblingUrl: sibling.url, commitSha };
      const missing = !commitSha || !COMMIT_ID.test(commitSha)
        ? `No commit has been captured for ${sibling.label}.`
        : !head || !COMMIT_ID.test(head)
          ? "The current head of this PR has not been captured."
          : !repoRoot
            ? "No local checkout is available to compare commits."
            : undefined;
      if (missing) return { ...base, status: "unverified", evidence: missing };

      const contained = await isAncestor(repoRoot!, commitSha!, head!);
      const short = commitSha!.slice(0, 7);
      if (contained === undefined) {
        return { ...base, status: "unverified", evidence: `Git could not compare ${short} with this PR locally.` };
      }
      return contained
        ? { ...base, status: "present-in-head", evidence: `${short} from ${sibling.label} is in this PR's head.` }
        : { ...base, status: "sibling-only", evidence: `${short} is in ${sibling.label} but not in this PR's head.` };
    }),
  );
}
