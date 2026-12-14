import fs from "node:fs";
import type { Socket } from "bun";
import { isClientMessage, type ClientMessage, type ServerMessage } from "@clip/shared";
import { ensureDir, getStateDir, pidPath, socketPath } from "./paths.ts";
import { SessionManager, type ClientSink } from "./sessions.ts";

interface SocketState {
  buffer: string;
  decoder: TextDecoder;
  closed: boolean;
  pending: Uint8Array[];
  sink: ClientSink;
}

const encoder = new TextEncoder();

function flushPending(socket: Socket<SocketState>): void {
  const state = socket.data;
  while (!state.closed && state.pending.length > 0) {
    const head = state.pending[0]!;
    const written = socket.write(head);
    if (written === 0) {
      break;
    }
    if (written < head.byteLength) {
      state.pending[0] = head.subarray(written);
      break;
    }
    state.pending.shift();
  }
}

export function canConnectUnix(sock: string, timeoutMs = 500): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let settled = false;
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(ok);
  };

  const timer = setTimeout(() => finish(false), timeoutMs);
  timer.unref();

  Bun.connect({
    unix: sock,
    socket: {
      open(socket) {
        socket.end();
        finish(true);
      },
      data() {},
      error() {
        finish(false);
      },
      connectError() {
        finish(false);
      },
      close() {},
    },
  }).catch(() => finish(false));

  return promise;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface StartDaemonOptions {
  stateDir?: string;
  registerSignals?: boolean;
}

export type StartDaemonResult =
  | { alreadyRunning: true; stateDir: string; socketPath: string; pidPath: string }
  | {
      alreadyRunning: false;
      stateDir: string;
      socketPath: string;
      pidPath: string;
      manager: SessionManager;
      stop: () => void;
    };

export async function startDaemon(opts: StartDaemonOptions = {}): Promise<StartDaemonResult> {
  const stateDir = getStateDir(opts.stateDir);
  ensureDir(stateDir);

  const sock = socketPath(stateDir);
  const pidFile = pidPath(stateDir);

  // Single-instance check: require both live PID and connectable socket.
  try {
    const existingPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    if (Number.isInteger(existingPid) && existingPid > 0 && isPidAlive(existingPid)) {
      if (await canConnectUnix(sock)) {
        return { alreadyRunning: true, stateDir, socketPath: sock, pidPath: pidFile };
      }
    }
  } catch {
    // No readable pid file; continue startup.
  }

  try {
    fs.unlinkSync(sock);
  } catch {
    // Stale socket absent.
  }

  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });

  const manager = new SessionManager(stateDir);

  const handleMessage = (sink: ClientSink, msg: ClientMessage): void => {
    switch (msg.type) {
      case "attach":
        void manager.attach(sink, msg).catch((err) => {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      case "input": {
        const res = manager.input(msg.key, msg.data);
        if (!res.ok) {
          sink({ type: "error", key: msg.key, message: res.error });
        }
        break;
      }
      case "resize":
        manager.resize(msg.key, msg.cols, msg.rows);
        break;
      case "context":
        manager.updateContext(msg.key, msg.artifact, msg.context);
        break;
      case "detach":
        manager.detach(sink, msg.key);
        break;
      case "kill":
        manager.kill(msg.key);
        break;
      case "restart":
        void manager.restart(sink, msg).catch((err) => {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      case "list":
        sink({ type: "sessions", sessions: manager.list() });
        break;
      case "harnesses":
        sink({ type: "harnesses", ...manager.listHarnesses() });
        break;
      case "repos":
        sink({ type: "repos", repos: manager.listRepos() });
        break;
      case "pin_repo":
        void manager.pinRepo(sink, msg).catch((err) => {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      case "workstreams":
        sink({ type: "workstreams", workstreams: manager.listWorkstreams() });
        break;
      case "link_workstream":
        try {
          const workstreams = manager.linkWorkstream(msg.key, msg.workstream, msg.artifact);
          sink({ type: "workstreams", workstreams });
        } catch (err) {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "pr_threads":
        try {
          const result = manager.getPrThreads(msg.key, msg.artifact);
          sink({ type: "pr_threads", key: msg.key, ...result });
        } catch (err) {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "address_thread":
        void manager.addressThread(sink, msg).catch((err) => {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      case "pr_worktree_remove":
        void manager.removePrWorktree(sink, msg).catch((err) => {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      case "approvals":
        sink({ type: "approvals", key: msg.key, approvals: manager.listApprovals(msg.key) });
        break;
      case "notify_approvals":
        manager.broadcastApprovals(msg.key);
        break;
      case "approval_decide":
        try {
          const approvals = manager.decideApproval(msg.key, msg.id, msg.decision);
          sink({ type: "approvals", key: msg.key, approvals });
        } catch (err) {
          sink({
            type: "error",
            key: msg.key,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "ping":
        sink({ type: "pong" });
        break;
    }
  };

  const server = Bun.listen<SocketState>({
    unix: sock,
    socket: {
      open(socket) {
        const state: SocketState = {
          buffer: "",
          decoder: new TextDecoder("utf-8"),
          closed: false,
          pending: [],
          sink: (msg: ServerMessage) => {
            if (state.closed) return;
            state.pending.push(encoder.encode(`${JSON.stringify(msg)}\n`));
            flushPending(socket);
          },
        };
        socket.data = state;
      },
      data(socket, chunk) {
        const state = socket.data;
        if (!state || state.closed) return;
        state.buffer += state.decoder.decode(chunk, { stream: true });
        let nl = state.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = state.buffer.slice(0, nl).trim();
          state.buffer = state.buffer.slice(nl + 1);
          if (line.length > 0) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              state.sink({ type: "error", message: "Invalid JSON message" });
              nl = state.buffer.indexOf("\n");
              continue;
            }
            if (!isClientMessage(parsed)) {
              state.sink({ type: "error", message: "Invalid client message" });
              nl = state.buffer.indexOf("\n");
              continue;
            }
            handleMessage(state.sink, parsed);
          }
          nl = state.buffer.indexOf("\n");
        }
      },
      drain(socket) {
        if (socket.data) {
          flushPending(socket);
        }
      },
      close(socket) {
        if (socket.data) {
          socket.data.closed = true;
          socket.data.pending.length = 0;
          manager.detachAll(socket.data.sink);
        }
      },
      error(socket) {
        if (socket.data) {
          socket.data.closed = true;
          socket.data.pending.length = 0;
          manager.detachAll(socket.data.sink);
        }
      },
    },
  });

  try {
    fs.chmodSync(sock, 0o600);
  } catch {
    // Ignore if platform rejects chmod on socket.
  }

  let stopped = false;
  const onSignal = () => {
    stop();
    process.exit(0);
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (opts.registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    manager.shutdownAll();
    try {
      server.stop(true);
    } catch {
      // Ignore stop errors.
    }
    try {
      fs.unlinkSync(sock);
    } catch {
      // Ignore if already removed.
    }
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // Ignore if already removed.
    }
  };

  if (opts.registerSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  return {
    alreadyRunning: false,
    stateDir,
    socketPath: sock,
    pidPath: pidFile,
    manager,
    stop,
  };
}

if (import.meta.main) {
  const result = await startDaemon({ registerSignals: true });
  if (result.alreadyRunning) {
    process.exit(0);
  }
}
