/**
 * Typed harness adapter contract: how the daemon drives a coding agent for a task run.
 */

import type { InteractiveRequest } from "@clip/shared";

export interface HarnessCapabilities {
  id: string;
  label: string;
  supportsRpc: boolean;
  supportsPty: boolean;
  supportsSessionResume: boolean;
  supportsInteractiveRequests: boolean;
  supportsCancel: boolean;
  /** Only verified integrations may be offered as selectable. */
  verified: boolean;
}

export interface HarnessDiscoverOptions {
  overridePath?: string;
  env?: Record<string, string>;
}

export interface HarnessDiscoveryResult {
  id: string;
  label: string;
  available: boolean;
  executablePath?: string;
  version?: string;
  verified: boolean;
  /** Why the harness is unavailable, phrased as a setup hint. */
  reason?: string;
}

export interface HarnessStartOptions {
  /** Clip state dir used for policy files and guard work. */
  stateDir?: string;
  taskId: string;
  runId: string;
  submissionId: string;
  cwd: string;
  sessionId?: string;
  resumeSessionRef?: string;
  prompt: string;
  systemPromptFile?: string;
  env?: Record<string, string>;
  mode?: "rpc" | "pty";
}

export interface HarnessDispatchAck {
  commandId: string;
  /** "unread": the run ended first and the agent handed the message back without reading it. */
  state: "started" | "queued" | "handled" | "unread";
  sessionRef?: string;
}

export type HarnessSendMode = "prompt" | "steer" | "follow_up";

/**
 * The message was written but its receipt was never confirmed. The agent may have acted on it, so
 * it must not be sent again. Any other error means the agent did not take the message.
 */
export class DeliveryUncertainError extends Error {}

/** Longest output kept for one run. */
export const MAX_OUTPUT_CHARS = 200_000;

interface HarnessEventBase {
  taskId: string;
  runId: string;
  timestamp: number;
}

export type HarnessStreamEvent = HarnessEventBase &
  (
    | { type: "started"; sessionRef?: string }
    | { type: "delta"; text: string }
    | { type: "tool"; phase: "start"; toolCallId: string; toolName: string; args?: unknown }
    | {
        type: "tool";
        phase: "end";
        toolCallId: string;
        toolName: string;
        result?: unknown;
        isError: boolean;
      }
    | { type: "interactive_request"; request: InteractiveRequest }
    | { type: "request_expired"; requestId: string }
    | { type: "settled"; outputText: string; sessionRef?: string }
    | { type: "failed"; error: string; deliveryUncertain?: boolean; sessionRef?: string }
    | { type: "cancelled"; sessionRef?: string }
    | { type: "exited"; code: number | null; signal?: string }
  );

export type HarnessEventListener = (event: HarnessStreamEvent) => void;

export interface HarnessAdapter {
  readonly id: string;
  readonly label: string;
  readonly capabilities: HarnessCapabilities;
  /** Filesystem check only. Safe on the panel's open path because it starts no process. */
  locate(opts?: HarnessDiscoverOptions): HarnessDiscoveryResult;
  /** `locate` plus running the executable to read its version. */
  discover(opts?: HarnessDiscoverOptions): Promise<HarnessDiscoveryResult>;
  /** Resolves once the harness acknowledges the prompt, not when the run completes. */
  startOrResume(opts: HarnessStartOptions): Promise<HarnessDispatchAck>;
  /** Send to a live run. Defaults to `steer` while the run is busy, else `prompt`. */
  sendOrSteer(runId: string, prompt: string, mode?: HarnessSendMode): Promise<HarnessDispatchAck>;
  /** Returns an unsubscribe function. */
  onEvent(listener: HarnessEventListener): () => void;
  answerRequest(runId: string, requestId: string, answer: string): Promise<void>;
  cancel(runId: string): Promise<void>;
  /** Stop the process behind one run, or every process when `runId` is omitted. */
  shutdown(runId?: string): Promise<void>;
  shutdownAll(): Promise<void>;
}
