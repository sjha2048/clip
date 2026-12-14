import {
  NATIVE_HOST_NAME,
  isServerMessage,
  type ClientMessage,
  type ServerMessage,
} from "@clip/shared";

export interface NativeClientHandlers {
  onMessage: (message: ServerMessage) => void;
  onDisconnect: (reason: string) => void;
}

export class NativeClient {
  private port: chrome.runtime.Port | null = null;
  private readonly handlers: NativeClientHandlers;

  constructor(handlers: NativeClientHandlers) {
    this.handlers = handlers;
  }

  get connected(): boolean {
    return this.port !== null;
  }

  connect(): void {
    this.disconnect();

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : "Failed to connect to native host.";
      this.handlers.onDisconnect(reason);
      return;
    }

    this.port = port;

    const handleMessage = (raw: unknown): void => {
      if (this.port !== port) return;
      if (!isServerMessage(raw)) return;
      this.handlers.onMessage(raw);
    };

    const handleDisconnect = (): void => {
      if (this.port !== port) return;
      const reason =
        chrome.runtime.lastError?.message || "Native host disconnected.";
      this.port = null;
      this.handlers.onDisconnect(reason);
    };

    port.onMessage.addListener(handleMessage);
    port.onDisconnect.addListener(handleDisconnect);
  }

  send(msg: ClientMessage): boolean {
    const port = this.port;
    if (!port) return false;

    try {
      port.postMessage(msg);
      return true;
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : "Failed to send message to native host.";
      this.port = null;
      try {
        port.disconnect();
      } catch {
        // Port already closed.
      }
      this.handlers.onDisconnect(reason);
      return false;
    }
  }

  disconnect(): void {
    const port = this.port;
    if (!port) return;
    this.port = null;
    try {
      port.disconnect();
    } catch {
      // Ignore already-closed port.
    }
  }
}
