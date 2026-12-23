import type {
  ActionSuggestion,
  Artifact,
  ArtifactKind,
  DurableTask,
  ObservedSourceState,
  SourceSnapshot,
} from "@clip/shared";
import { buildObservedState, buildSnapshot, resolveIdentity } from "./capture.ts";
import { detectChanges } from "./changes.ts";
import { MAX_SUGGESTIONS, suggestActions } from "./suggestions.ts";
import type { SourceAdapter, SourceCaptureInput, SuggestionContext, SuggestionRanker } from "./types.ts";

export { buildObservedState, formatCoverageLabel } from "./capture.ts";
export type * from "./types.ts";

function returnTarget(task: DurableTask): string | undefined {
  const url = task.returnUrl ?? task.observedState?.url ?? task.reviewedState?.url;
  return url && /^https?:\/\//i.test(url) ? url : undefined;
}

// Source differences are data-driven (structured fields, kind tables), so every
// adapter shares one implementation.
function adapter(...kinds: ArtifactKind[]): SourceAdapter {
  return { kinds, resolveIdentity, buildSnapshot, detectChanges, suggestActions, returnTarget };
}

const github = adapter("github-pr", "github-issue", "github-run", "github-repo");

const ADAPTERS: Record<ArtifactKind, SourceAdapter> = {
  "github-pr": github,
  "github-issue": github,
  "github-run": github,
  "github-repo": github,
  notion: adapter("notion"),
  jira: adapter("jira"),
  slack: adapter("slack"),
  confluence: adapter("confluence"),
  figma: adapter("figma"),
  page: adapter("page"),
  scratch: adapter("scratch"),
};

export function getSourceAdapter(kind: ArtifactKind): SourceAdapter {
  return ADAPTERS[kind];
}

export interface SourceInvocation {
  adapter: SourceAdapter;
  artifact: Artifact;
  snapshot: SourceSnapshot;
  observedState: ObservedSourceState;
}

export function resolveSourceInvocation(input: SourceCaptureInput): SourceInvocation {
  const snapshot = buildSnapshot(input);
  return {
    adapter: getSourceAdapter(snapshot.artifact.kind),
    artifact: snapshot.artifact,
    snapshot,
    observedState: buildObservedState(snapshot),
  };
}

/** Default ranker: keeps rule order. No model or network calls. */
export class DeterministicSuggestionRanker implements SuggestionRanker {
  rankSuggestions(_ctx: SuggestionContext, baseSuggestions: ActionSuggestion[]): ActionSuggestion[] {
    return baseSuggestions.slice(0, MAX_SUGGESTIONS);
  }
}
