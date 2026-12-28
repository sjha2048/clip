/** Harness adapters for the integrations the daemon can drive. */

import { PI_CAPABILITIES, PiRpcAdapter, type PiRpcAdapterOptions } from "./pi-rpc.ts";
import type { HarnessAdapter } from "./types.ts";

export * from "./types.ts";
export * from "./pi-rpc.ts";
export * from "./pi-terminal.ts";

/** Adapters for the supported integrations, keyed by harness ID. */
export function createHarnessAdapters(config: PiRpcAdapterOptions = {}): Map<string, HarnessAdapter> {
  return new Map([[PI_CAPABILITIES.id, new PiRpcAdapter(config)]]);
}
