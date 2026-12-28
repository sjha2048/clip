import type { ModelState } from "@clip/shared";
import {
  buildModelState,
  clearModelListCache,
  listModels,
  peekModelState,
  restrictedHarnessEnv,
  saveModelChoice,
} from "./model-policy.ts";
import { discoverGlobalExtensions } from "./model-launch.ts";
import { loadAllowedExtensions } from "./config.ts";

/** Async model-list cache surfaced to clients; never blocks the daemon event loop. */
export class ModelStateController {
  private state: ModelState;
  /** The most recently started recompute, until it settles. */
  private pending?: Promise<ModelState>;

  constructor(
    private readonly stateDir: string,
    private readonly env: Record<string, string>,
  ) {
    this.state = peekModelState(stateDir, { env });
  }

  /** `force` re-lists every installed harness; otherwise a pending recompute or cached lists serve. */
  async refresh(force = false): Promise<ModelState> {
    if (force) clearModelListCache();
    else if (this.pending) return this.pending;
    return this.recompute();
  }

  /** Apply a saved choice change, then recompute the effective state from the cached lists. */
  async setChoice(patch: { harness?: string | null; model?: string | null }): Promise<ModelState> {
    saveModelChoice(this.stateDir, patch);
    return this.recompute();
  }

  private recompute(): Promise<ModelState> {
    const work: Promise<ModelState> = this.build()
      .catch((error): ModelState => ({
        ...this.state,
        loading: false,
        reason: error instanceof Error ? error.message : String(error),
        updatedAt: Date.now(),
      }))
      .then((state) => {
        // A newer recompute owns the state; callers of this one get its result.
        if (this.pending !== work) return this.pending ?? this.state;
        this.pending = undefined;
        this.state = state;
        return state;
      });
    this.pending = work;
    return work;
  }

  private async build(): Promise<ModelState> {
    const env = restrictedHarnessEnv(this.env);
    const state = await buildModelState(this.stateDir, { env });
    const modelsByHarness: Record<string, ModelState["models"]> = { ...(state.modelsByHarness ?? {}) };
    const loadedExtensions: Record<string, string[]> = {};
    const droppedExtensions: NonNullable<ModelState["droppedExtensions"]> = {};
    const allowedExtensions = loadAllowedExtensions(this.stateDir);
    for (const harness of state.harnesses) {
      if (!modelsByHarness[harness.id]) {
        try {
          modelsByHarness[harness.id] = await listModels(harness.id, state.approvedProviders, env, { stateDir: this.stateDir });
        } catch {
          // Leave the model list empty; the harness-specific command reports its own errors.
        }
      }
      if (harness.id === "omp" || harness.id === "pi") {
        const ext = discoverGlobalExtensions(harness.id, env, allowedExtensions);
        loadedExtensions[harness.id] = ext.loaded;
        if (ext.dropped.length > 0) droppedExtensions[harness.id] = ext.dropped;
      }
    }
    state.modelsByHarness = modelsByHarness;
    state.loadedExtensions = loadedExtensions;
    state.droppedExtensions = droppedExtensions;
    return state;
  }
}
