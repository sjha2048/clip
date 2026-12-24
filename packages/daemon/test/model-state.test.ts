import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ServerMessage } from "@clip/shared";
import { startDaemon } from "../src/daemon.ts";
import { clearModelListCache } from "../src/model-policy.ts";
import { clearOpenCodePreflightCache } from "../src/model-launch.ts";
import { configPath, socketPath } from "../src/paths.ts";

const tempDirs: string[] = [];
function tempDir(prefix = "clip-model-state-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function writeExecutable(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
}
afterEach(() => {
  clearModelListCache();
  clearOpenCodePreflightCache();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function connect(sock: string): Promise<{
  send(msg: object): void;
  next(predicate: (msg: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage>;
  close(): void;
}> {
  const queue: ServerMessage[] = [];
  const waiters: Array<{ predicate: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void; timer: Timer }> = [];
  const socket = await Bun.connect({
    unix: sock,
    socket: {
      data(_s, chunk) {
        for (const line of chunk.toString().split("\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as ServerMessage;
          const idx = waiters.findIndex((w) => w.predicate(msg));
          if (idx !== -1) {
            const [w] = waiters.splice(idx, 1);
            clearTimeout(w!.timer);
            w!.resolve(msg);
          } else queue.push(msg);
        }
      },
    },
  });
  return {
    send(msg) {
      socket.write(`${JSON.stringify(msg)}\n`);
    },
    next(predicate, timeoutMs = 8000) {
      const existing = queue.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for model_state")), timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    close() {
      socket.end();
    },
  };
}

describe("model state protocol", () => {
  test("sends installed harnesses, models per approved provider, saved and effective choice, and persists changes", async () => {
    const root = tempDir();
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    writeExecutable(
      path.join(binDir, "omp"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "omp/9.9.9"; exit 0; fi
for a in "$@"; do
  if [ "$a" = "models" ]; then
    echo '{"models":[{"provider":"github-copilot","id":"cp-model"},{"provider":"approved-a","id":"a-model"},{"provider":"decoy","id":"d-model"}]}'
    exit 0
  fi
done
exit 0
`,
    );
    writeExecutable(
      path.join(binDir, "pi"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.10.0"; exit 0; fi
for a in "$@"; do
  if [ "$a" = "--list-models" ]; then
  printf 'provider model context max-out thinking images\\n'
  printf 'github-copilot cp-model 128K 4.1K no no\\n'
  printf 'approved-a a-model 128K 4.1K no no\\n'
  printf 'decoy d-model 128K 4.1K no no\\n'
  exit 0
  fi
done
exit 0
`,
    );
    writeExecutable(
      path.join(binDir, "opencode"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "opencode v2.4.1"; exit 0; fi
if [ "$1" = "models" ]; then
  printf 'github-copilot/cp-model\\napproved-a/a-model\\ndecoy/d-model\\n'
  exit 0
fi
if [ "$1" = "debug" ]; then
  echo '[{"type":"document","info":{"providers":{"github-copilot":{"settings":{"baseURL":"http://127.0.0.1:9/v1"}},"approved-a":{"settings":{"baseURL":"http://127.0.0.1:10/v1"}},"decoy":{"settings":{"baseURL":"http://127.0.0.1:11/v1"}}}}}]'
  exit 0
fi
exit 0
`,
    );
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: "omp",
        model: "approved-a/a-model",
        approvedProviders: [
          { id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "cp-model" },
          { id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" },
        ],
        repoRoots: [],
      }),
    );
    const shellEnv = {
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
    };
    const daemon = await startDaemon({ stateDir, registerSignals: false, shellEnv });
    if (daemon.alreadyRunning) throw new Error("unexpected daemon");
    const client = await connect(socketPath(stateDir));
    try {
      client.send({ type: "model_state" });
      const reply = await client.next((m) => m.type === "model_state");
      if (reply.type !== "model_state") throw new Error("unreachable");
      const state = reply.state;
      expect(state.harnesses.map((h) => h.id).sort()).toEqual(["omp", "opencode", "pi"]);
      expect(state.approvedProviders.map((p) => p.id)).toEqual(["github-copilot", "approved-a"]);
      expect(state.saved).toEqual({ harness: "omp", model: "approved-a/a-model" });
      expect(state.effective?.selector).toBe("approved-a/a-model");
      expect(state.modelsByHarness?.omp).toEqual([
        { provider: "github-copilot", models: ["cp-model"] },
        { provider: "approved-a", models: ["a-model"] },
      ]);
      expect(JSON.stringify(state.modelsByHarness)).not.toContain("d-model");
      expect(state.droppedExtensions).toBeDefined();

      client.send({ type: "set_model_choice", harness: "pi", model: "github-copilot/cp-model" });
      const updated = await client.next(
        (m) => m.type === "model_state" && m.state.effective?.harness === "pi" && m.state.saved.model === "github-copilot/cp-model",
      );
      if (updated.type !== "model_state") throw new Error("unreachable");
      expect(updated.state.saved).toEqual({ harness: "pi", model: "github-copilot/cp-model" });
      expect(updated.state.effective?.selector).toBe("github-copilot/cp-model");
      const onDisk = JSON.parse(fs.readFileSync(configPath(stateDir), "utf8")) as Record<string, unknown>;
      expect(onDisk.harness).toBe("pi");
      expect(onDisk.model).toBe("github-copilot/cp-model");
      expect(Array.isArray(onDisk.approvedProviders)).toBe(true);
    } finally {
      client.close();
      await daemon.stop();
    }
  });
});
