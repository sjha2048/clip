import type { Artifact, ObservedSourceState, SourceSnapshot } from "@clip/shared";
import { buildObservedState, buildSnapshot } from "./capture.ts";
import type { SourceCaptureInput } from "./types.ts";

export { formatCoverageLabel } from "./capture.ts";
export { detectChanges } from "./changes.ts";
export { suggestActions } from "./suggestions.ts";
export type * from "./types.ts";

export interface SourceInvocation {
  artifact: Artifact;
  snapshot: SourceSnapshot;
  observedState: ObservedSourceState;
}

export function resolveSourceInvocation(input: SourceCaptureInput): SourceInvocation {
  const snapshot = buildSnapshot(input);
  return {
    artifact: snapshot.artifact,
    snapshot,
    observedState: buildObservedState(snapshot),
  };
}
