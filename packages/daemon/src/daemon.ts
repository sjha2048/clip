import fs from "node:fs";
import type { Socket } from "bun";
import { isClientMessage, type ClientMessage, type ServerMessage } from "@clip/shared";
import { AcpClient } from "./acp.ts";
import { loadHarnessCatalog, loadRunMode, resolveShellEnv } from "./config.ts";
import { Conversations } from "./conversations.ts";
import { PiTerminalAdapter, type HarnessAdapter } from "./harness/index.ts";
import { refreshHostLauncher } from "./install-host.ts";
import { ModelStateController } from "./model-state.ts";
import type { HarnessLaunchOverrides } from "./model-launch.ts";
import { DaemonLock } from "./lock.ts";
import { ensureDir, getStateDir, pidPath, socketPath } from "./paths.ts";
import { PtyManager } from "./pty-manager.ts";
import { TaskRuntime } from "./runtime.ts";
import { SessionManager, type ClientSink } from "./sessions.ts";

interface SocketState {
  buffer: string;
  decoder: TextDecoder;
  closed: boolean;
  pending: Uint8Array[];
  sink: ClientSink;
}

const encoder = new TextEncoder();
/** A client this far behind is not reading; keeping its backlog would grow without limit. */
const MAX_CLIENT_BACKLOG_BYTES = 32 * 1024 * 1024;
/** How long to wait for a daemon that is still stopping its agents. */
const PREDECESSOR_WAIT_MS = 12_000;

/** Text cut inside an emoji is not valid Unicode, and strict JSON readers reject the whole line. */
function wellFormed(_key: string, value: unknown): unknown {
  return typeof value === "string" && !value.isWellFormed() ? value.toWellFormed() : value;
}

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

export interface StartDaemonOptions {
  stateDir?: string;
  registerSignals?: boolean;
  /** Replaces the installed agents, for tests. */
  harnessAdapters?: Map<string, HarnessAdapter>;
  /** Test-only legacy harness injection. Production leaves this unset. */
  modelLaunch?: HarnessLaunchOverrides;
  /** Explicit environment, for tests; production resolves the login shell. */
  shellEnv?: Record<string, string>;
  /** Replaces the user's terminal app, for tests. */
  openTerminal?: (file: string) => Promise<void>;
  /** Shortens the wait between looks at a session open in the terminal, for tests. */
  terminalCheckMs?: number;
}

export type StartDaemonResult =
  | { alreadyRunning: true; stateDir: string; socketPath: string; pidPath: string }
  | {
      alreadyRunning: false;
      stateDir: string;
      socketPath: string;
      pidPath: string;
      manager: SessionManager;
      ptyManager: PtyManager;
      runtime: TaskRuntime;
      acp: AcpClient;
      stop: () => Promise<void>;
    };

export async function startDaemon(opts: StartDaemonOptions = {}): Promise<StartDaemonResult> {
  const stateDir = getStateDir(opts.stateDir);
  ensureDir(stateDir);

  const sock = socketPath(stateDir);
  const pidFile = pidPath(stateDir);

  // The socket check also finds daemons from versions that did not take the lock.
  const deadline = Date.now() + PREDECESSOR_WAIT_MS;
  let lock: DaemonLock | undefined;
  while (!lock) {
    if (await canConnectUnix(sock)) return { alreadyRunning: true, stateDir, socketPath: sock, pidPath: pidFile };
    lock = DaemonLock.tryAcquire(stateDir);
    if (lock) break;
    // Its owner is starting, or still stopping agents that hold our sessions.
    if (Date.now() > deadline) throw new Error("Another Clip daemon is running but does not respond.");
    await Bun.sleep(100);
  }

  try {
    fs.unlinkSync(sock);
  } catch {
    // Stale socket absent.
  }

  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });

  const env = opts.shellEnv ?? resolveShellEnv();
  const manager = new SessionManager(stateDir, undefined, opts.modelLaunch, env);
  refreshHostLauncher(stateDir);
  const modelState = new ModelStateController(stateDir, env);
  const pi = loadHarnessCatalog(stateDir, env).harnesses.find((h) => h.id === "pi")?.command;
  const piOptions = {
    env,
    executablePath: pi && pi !== "pi" ? pi : undefined,
    ...(opts.modelLaunch ? { modelLaunch: opts.modelLaunch } : {}),
  };
  const runtime = new TaskRuntime({
    stateDir,
    harnessAdapters: opts.harnessAdapters,
    terminalAdapters: new Map([["pi", new PiTerminalAdapter(manager, piOptions)]]),
    defaultMode: loadRunMode(stateDir),
    piOptions,
    shellEnv: env,
  });
  manager.access = () => runtime.store.access();
  const ptyManager = new PtyManager({
    stateDir,
    runtime,
    shellEnv: env,
    ...(opts.modelLaunch ? { modelLaunch: opts.modelLaunch } : {}),
  });
  const acp = new AcpClient({ shellEnv: env, stateDir });
  const conversations = new Conversations({
    stateDir,
    runtime,
    acp,
    shellEnv: env,
    openTerminal: opts.openTerminal,
    terminalCheckMs: opts.terminalCheckMs,
  });
  const subscriptions = new Map<ClientSink, () => void>();
  const ptySubscriptions = new Map<ClientSink, () => void>();
  const clients = new Set<ClientSink>();

  /** Reply to one request, tagging failures so the client can match them. */
  const respond = async (
    sink: ClientSink,
    ids: { invocationId?: string; submissionId?: string; taskId?: string },
    work: () => Promise<ServerMessage> | ServerMessage,
  ): Promise<void> => {
    try {
      sink(await work());
    } catch (err) {
      sink({ type: "error", ...ids, message: err instanceof Error ? err.message : String(err) });
    }
  };

  const closeClient = (sink: ClientSink): void => {
    clients.delete(sink);
    conversations.closeClient(sink);
    manager.detachAll(sink);
    ptyManager.detachAll(sink);
    runtime.companions.unregister(sink);
    subscriptions.get(sink)?.();
    subscriptions.delete(sink);
    ptySubscriptions.get(sink)?.();
    ptySubscriptions.delete(sink);
  };

  const handleMessage = (sink: ClientSink, msg: ClientMessage): void => {
    switch (msg.type) {
      case "invoke":
      case "menu_status":
        // The desktop shell sends these; other clients should not receive task updates.
        if (!subscriptions.has(sink)) subscriptions.set(sink, runtime.subscribe(sink));
        if (!ptySubscriptions.has(sink)) ptySubscriptions.set(sink, ptyManager.subscribe(sink));
        conversations.subscribe(sink);
        if (msg.type === "menu_status") {
          void respond(sink, {}, () => ({ type: "menu_status", status: runtime.getMenuStatus() }));
          break;
        }
        void respond(sink, { invocationId: msg.invocationId, taskId: msg.taskId }, async () => ({
          type: "invoked",
          result: await runtime.invoke(msg.invocationId, msg),
        }));
        break;
      case "refresh_source":
        void respond(sink, { invocationId: msg.invocationId, taskId: msg.taskId }, async () => ({
          type: "invoked",
          result: await runtime.refreshSource(msg.invocationId, msg.taskId, msg.snapshot),
        }));
        break;
      case "submit_prompt":
        void respond(sink, { submissionId: msg.submissionId, taskId: msg.taskId }, async () => {
          const run = await runtime.submitPrompt(msg);
          return { type: "run_accepted", submissionId: msg.submissionId, taskId: run.taskId, run };
        });
        break;
      case "answer_request":
        void respond(sink, { taskId: msg.taskId }, async () => ({
          type: "run_updated",
          taskId: msg.taskId,
          run: await runtime.answerRequest(msg.taskId, msg.runId, msg.requestId, msg.answer),
        }));
        break;
      case "cancel_run":
        void respond(sink, { taskId: msg.taskId }, async () => ({
          type: "run_updated",
          taskId: msg.taskId,
          run: await runtime.cancelRun(msg.taskId, msg.runId),
        }));
        break;
      case "acknowledge_changes":
        void respond(sink, { taskId: msg.taskId }, () => {
          runtime.acknowledgeChanges(msg.taskId);
          return { type: "task_detail", ...runtime.getTaskDetail(msg.taskId) };
        });
        break;
      case "decide_decision":
        void respond(sink, { taskId: msg.taskId }, () => {
          runtime.decideDecision(msg.taskId, msg.decisionId, msg.decision, msg.text);
          return { type: "task_detail", ...runtime.getTaskDetail(msg.taskId) };
        });
        break;
      case "record_memory":
        void respond(sink, { taskId: msg.taskId }, () => {
          runtime.recordMemory(msg.taskId, msg.entry, msg.runId);
          return { type: "task_detail", ...runtime.getTaskDetail(msg.taskId) };
        });
        break;
      case "get_task":
        void respond(sink, { taskId: msg.taskId }, () => ({
          type: "task_detail",
          ...runtime.getTaskDetail(msg.taskId),
        }));
        break;
      case "preview_brief":
        void respond(sink, { taskId: msg.taskId }, () => ({
          type: "brief_preview",
          taskId: msg.taskId,
          brief: runtime.previewBrief(msg.taskId),
        }));
        break;
      case "notification_open":
        void respond(sink, {}, () => ({ type: "task_detail", ...runtime.openNotification(msg.notificationId) }));
        break;
      case "notification_dismiss":
        runtime.dismissNotification(msg.notificationId);
        break;
      case "recall_query":
        void respond(sink, { taskId: msg.taskId }, () => {
          const results = runtime.searchRecall(msg.query, msg.taskId, msg.limit, msg.linkedOnly);
          // Asked by an agent in a session, which has now seen these sources.
          if (msg.linkedOnly && msg.taskId) {
            conversations.addSources(msg.taskId, results.flatMap((hit) => hit.sources ?? []));
          }
          return { type: "recall_results", query: msg.query, results };
        });
        break;
      case "conversation_start":
      case "conversation_prompt":
      case "conversation_open":
      case "conversation_leave":
      case "conversation_answer":
      case "conversation_stop":
      case "conversation_list":
      case "conversation_terminal":
        conversations.handle(sink, msg);
        break;
      case "revoke_source":
      case "restore_source":
        void respond(sink, {}, () => {
          if (msg.type === "revoke_source") {
            runtime.revokeSource(msg.sourceKey);
            conversations.revoke(msg.sourceKey);
            manager.closeRevoked();
            ptyManager.closeRevoked(msg.sourceKey);
          } else {
            runtime.restoreSource(msg.sourceKey);
          }
          return { type: "menu_status", status: runtime.getMenuStatus() };
        });
        break;
      case "companion_hello":
        runtime.companions.register(sink, msg.profile);
        break;
      case "capture_result":
        runtime.companions.resolve(sink, msg.requestId, msg.capture);
        break;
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
      case "model_state":
        void respond(sink, {}, async () => ({
          type: "model_state",
          state: await modelState.refresh(msg.refresh === true),
        }));
        break;
      case "set_model_choice":
        void respond(sink, {}, async () => {
          const state = await modelState.setChoice({ harness: msg.harness, model: msg.model });
          for (const client of clients) {
            if (client !== sink) client({ type: "model_state", state });
          }
          return { type: "model_state", state };
        });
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
        void manager
          .getPrThreads(msg.key, msg.artifact)
          .then((result) => {
            sink({ type: "pr_threads", key: msg.key, ...result });
          })
          .catch((err) => {
            sink({
              type: "error",
              key: msg.key,
              message: err instanceof Error ? err.message : String(err),
            });
          });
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
        runtime.announceApprovals(msg.key);
        break;
      case "approval_decide":
        void manager
          .decideApproval(msg.key, msg.id, msg.decision)
          .then((approvals) => {
            runtime.announceApprovals(msg.key);
            sink({ type: "approvals", key: msg.key, approvals });
          })
          .catch((err) => {
            sink({
              type: "error",
              key: msg.key,
              message: err instanceof Error ? err.message : String(err),
            });
          });
        break;
      case "pty_attach":
        if (!ptySubscriptions.has(sink)) ptySubscriptions.set(sink, ptyManager.subscribe(sink));
        void ptyManager.attach(sink, msg).catch((err) => {
          sink({
            type: "error",
            taskId: msg.taskId,
            message: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      case "pty_detach":
        ptyManager.detach(sink, msg.taskId);
        break;
      case "pty_input": {
        const res = ptyManager.input(msg.taskId, msg.data, msg.encoding);
        if (!res.ok) {
          sink({ type: "error", taskId: msg.taskId, message: res.error });
        }
        break;
      }
      case "pty_resize":
        ptyManager.resize(msg.taskId, msg.cols, msg.rows);
        break;
      case "pty_kill":
        ptyManager.kill(msg.taskId);
        break;
      case "pty_list":
        if (!ptySubscriptions.has(sink)) ptySubscriptions.set(sink, ptyManager.subscribe(sink));
        sink({ type: "pty_sessions", sessions: ptyManager.list() });
        break;
      case "pty_event":
        ptyManager.reportEvent(
          msg.taskId,
          msg.nonce,
          msg.event,
          msg.requestId,
          msg.sessionId,
          msg.parentId,
        );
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
            state.pending.push(encoder.encode(`${JSON.stringify(msg, wellFormed)}\n`));
            flushPending(socket);
            if (state.pending.length < 2) return;
            const backlog = state.pending.reduce((bytes, chunk) => bytes + chunk.byteLength, 0);
            if (backlog > MAX_CLIENT_BACKLOG_BYTES) socket.terminate();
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
            clients.add(state.sink);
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
          closeClient(socket.data.sink);
        }
      },
      error(socket) {
        if (socket.data) {
          socket.data.closed = true;
          socket.data.pending.length = 0;
          closeClient(socket.data.sink);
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
    void stop().finally(() => process.exit(0));
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (opts.registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    try {
      server.stop(true);
    } catch {
      // Ignore stop errors.
    }
    ptyManager.closeAll();
    conversations.shutdown();
    await Promise.all([manager.shutdownAll(), runtime.shutdown(), acp.shutdown()]);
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
    // Last, so that no other daemon starts while our agents still hold their sessions.
    lock.release();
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
    ptyManager,
    runtime,
    acp,
    stop,
  };
}

if (import.meta.main) {
  const result = await startDaemon({ registerSignals: true });
  if (result.alreadyRunning) {
    process.exit(0);
  }
}
