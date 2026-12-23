import crypto from "node:crypto";
import type { PageCapture, ServerMessage } from "@clip/shared";

const CAPTURE_TIMEOUT_MS = 700;

type Sink = (msg: ServerMessage) => void;

interface PendingCapture {
  waiting: Set<Sink>;
  results: CompanionCapture[];
  finish(): void;
}

export interface CompanionCapture {
  profile: string;
  capture: PageCapture;
}

/** Asks connected browser companions for the page the user invoked Clip on. */
export class CompanionHub {
  private readonly companions = new Map<Sink, string>();
  private readonly pending = new Map<string, PendingCapture>();

  register(sink: Sink, profile: string): void {
    this.companions.set(sink, profile);
  }

  unregister(sink: Sink): void {
    if (!this.companions.delete(sink)) return;
    for (const request of this.pending.values()) this.settle(request, sink);
  }

  /** One entry per browser profile that has `url` in front. Empty when none answers in time. */
  request(url: string): Promise<CompanionCapture[]> {
    if (this.companions.size === 0) return Promise.resolve([]);
    const requestId = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<CompanionCapture[]>();
    const request: PendingCapture = {
      waiting: new Set(this.companions.keys()),
      results: [],
      finish: () => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(request.results);
      },
    };
    const timer = setTimeout(request.finish, CAPTURE_TIMEOUT_MS);
    this.pending.set(requestId, request);
    for (const sink of this.companions.keys()) sink({ type: "capture_request", requestId, url });
    return promise;
  }

  /** Late, unknown and repeated replies are ignored. */
  resolve(sink: Sink, requestId: string, capture?: PageCapture): void {
    const request = this.pending.get(requestId);
    const profile = this.companions.get(sink);
    if (!request?.waiting.has(sink) || !profile) return;
    if (capture) request.results.push({ profile, capture });
    this.settle(request, sink);
  }

  private settle(request: PendingCapture, sink: Sink): void {
    if (request.waiting.delete(sink) && request.waiting.size === 0) request.finish();
  }
}
