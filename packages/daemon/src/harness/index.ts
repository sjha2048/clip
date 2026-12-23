/**
 * Harness registry. Only `verified` entries are working integrations and may be offered as
 * selectable; the rest describe planned adapters.
 */

import { PI_CAPABILITIES, PiRpcAdapter, type PiRpcAdapterOptions } from "./pi-rpc.ts";
import type { HarnessAdapter, HarnessCapabilities, HarnessDiscoveryResult } from "./types.ts";

export * from "./types.ts";
export * from "./pi-rpc.ts";
export * from "./pi-terminal.ts";

function planned(id: string, label: string): HarnessCapabilities {
  return {
    id,
    label,
    supportsRpc: false,
    supportsPty: false,
    supportsSessionResume: false,
    supportsInteractiveRequests: false,
    supportsCancel: false,
    verified: false,
  };
}

export const HARNESS_REGISTRY: readonly HarnessCapabilities[] = [
  PI_CAPABILITIES,
  planned("omp", "omp"),
  planned("codex", "Codex"),
  planned("claude", "Claude Code"),
  planned("opencode", "OpenCode"),
];

/** Adapters for the verified integrations, keyed by harness ID. */
export function createHarnessAdapters(config: PiRpcAdapterOptions = {}): Map<string, HarnessAdapter> {
  return new Map([[PI_CAPABILITIES.id, new PiRpcAdapter(config)]]);
}

/**
 * Availability of every registered harness. Verified ones are probed locally (no network or
 * model calls) and carry a setup hint in `reason` when unavailable.
 */
export async function discoverHarnesses(config: PiRpcAdapterOptions = {}): Promise<HarnessDiscoveryResult[]> {
  const adapters = createHarnessAdapters(config);
  return Promise.all(
    HARNESS_REGISTRY.map(async ({ id, label, verified }) => {
      const adapter = adapters.get(id);
      return adapter
        ? adapter.discover()
        : { id, label, verified, available: false, reason: `${label} is not supported yet.` };
    }),
  );
}
