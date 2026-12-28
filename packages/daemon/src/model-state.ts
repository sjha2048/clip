import type { ModelState } from "@clip/shared";
import { buildModelState, listModels, peekModelState, saveModelChoice } from "./model-policy.ts";
import { discoverGlobalExtensions } from "./model-launch.ts";
import { loadAllowedExtensions } from "./config.ts";

/** Async model-list cache surfaced to clients; never blocks the daemon event loop. */
export class ModelStateController {
  private state: ModelState;
  private pending?: Promise<ModelState>;

  constructor(
    private readonly stateDir: string,
    private readonly env: Record<string, string>,
  ) {
    this.state = peekModelState(stateDir, { env });
  }

  async refresh(force = false): Promise<ModelState> {
    if (this.pending && !force) return this.pending;
    const previous = this.state;
    const work = buildModelState(this.stateDir, { env: this.env })
      .then(async (state) => {
        const modelsByHarness: Record<string, ModelState["models"]> = { ...(state.modelsByHarness ?? {}) };
        const loadedExtensions: Record<string, string[]> = {};
        const droppedExtensions: NonNullable<ModelState["droppedExtensions"]> = {};
        const allowedExtensions = loadAllowedExtensions(this.stateDir);
        for (const harness of state.harnesses) {
          if (!modelsByHarness[harness.id]) {
            try {
              modelsByHarness[harness.id] = await listModels(harness.id, state.approvedProviders, this.env, { force, stateDir: this.stateDir });
            } catch {
              // Leave the model list empty; the harness-specific command reports its own errors.
            }
          }
          if (harness.id === "omp" || harness.id === "pi") {
            const ext = discoverGlobalExtensions(harness.id, this.env, allowedExtensions);
            loadedExtensions[harness.id] = ext.loaded;
            if (ext.dropped.length > 0) droppedExtensions[harness.id] = ext.dropped;
          }
        }
        state.modelsByHarness = modelsByHarness;
        state.loadedExtensions = loadedExtensions;
        state.droppedExtensions = droppedExtensions;
        this.state = state;
        return state;
      })
      .catch((error) => {
        this.state = {
          ...previous,
          loading: false,
          reason: error instanceof Error ? error.message : String(error),
          updatedAt: Date.now(),
        };
        return this.state;
      })
      .finally(() => {
        if (this.pending === work) this.pending = undefined;
      });
    this.pending = work;
    return work;
  }

  /** Apply a saved choice change, then refresh the effective state. */
  async setChoice(patch: { harness?: string | null; model?: string | null }): Promise<ModelState> {
    saveModelChoice(this.stateDir, patch);
    return this.refresh(true);
  }
}
