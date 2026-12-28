import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureHarnessPlugins } from "../src/harness/plugins.ts";

const tempDirs: string[] = [];
const servers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Stands in for the daemon socket the generated extension reports to, one connection per event. */
function capture(socketPath: string): { events: string[]; settled: Promise<void> } {
  const events: string[] = [];
  const settled = Promise.withResolvers<void>();
  let open = 0;
  const done = () => {
    if (open === 0 && events.includes("finished")) settled.resolve();
  };
  servers.push(
    Bun.listen<{ buffer: string }>({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.data = { buffer: "" };
          open += 1;
        },
        data(socket, chunk) {
          const lines = (socket.data.buffer + chunk.toString()).split("\n");
          socket.data.buffer = lines.pop()!;
          for (const line of lines) events.push((JSON.parse(line) as { event: string }).event);
          done();
        },
        close() {
          open -= 1;
          done();
        },
      },
    }),
  );
  return { events, settled: settled.promise };
}

describe("generated OMP extension main-agent gating", () => {
  test("subagent start and continuation reports do not emit working", async () => {
    // Under /tmp: a Unix socket path has to be short.
    const stateDir = fs.mkdtempSync(path.join("/tmp", "clip-omp-gate-"));
    tempDirs.push(stateDir);
    const pluginPaths = ensureHarnessPlugins(stateDir);
    const socketPath = path.join(stateDir, "daemon.sock");
    const { events, settled } = capture(socketPath);
    const env = { CLIP_SOCKET_PATH: socketPath, CLIP_TASK_ID: "task-omp-gate", CLIP_SPAWN_NONCE: "nonce-omp-gate" };
    const previous = Object.keys(env).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, env);
    try {
      // Dynamic import is required here: the test loads the generated temporary extension file.
      const mod = (await import(pathToFileURL(pluginPaths.ompExtensionPath).href)) as {
        default: (pi: unknown) => void;
      };
      const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
      mod.default({
        on(name: string, fn: (event: unknown, ctx: unknown) => void) {
          const list = handlers.get(name) ?? [];
          list.push(fn);
          handlers.set(name, list);
        },
      });
      const emit = (name: string, event: unknown, ctx: unknown): void => {
        for (const fn of handlers.get(name) ?? []) fn(event, ctx);
      };
      const mainCtx = { agent: { kind: "main" } };
      const subCtx = { agent: { kind: "sub" } };
      const stopped = { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] };
      const continuing = { ...stopped, willContinue: true, awaitingAsyncWork: true };

      emit("agent_start", { type: "agent_start" }, mainCtx);
      emit("agent_end", continuing, mainCtx);
      emit("agent_start", { type: "agent_start" }, subCtx);
      emit("agent_end", continuing, subCtx);
      emit("agent_end", stopped, subCtx);
      emit("agent_end", stopped, mainCtx);
      await settled;
      expect([...events].sort()).toEqual(["finished", "working", "working"]);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
