import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import {
  DEFAULT_SESSION_KEY,
  parseArtifact,
  type ClientMessage,
  type ServerMessage,
} from "@clip/shared";
import { startDaemon } from "../src/daemon.ts";
import { encodeNativeMessage, NativeFrameReader } from "../src/framing.ts";
import { configPath, pidPath } from "../src/paths.ts";

const HOST_ENTRY = path.resolve(import.meta.dir, "../src/host.ts");

function createTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-t-"));
  fs.writeFileSync(
    configPath(dir),
    JSON.stringify({
      harness: {
        name: "sh",
        command: "/bin/sh",
        args: ["-i"],
      },
    }),
    "utf8",
  );
  return dir;
}

class MessageQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(item: T) => void> = [];

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(item);
    } else {
      this.items.push(item);
    }
  }

  async next(timeoutMs = 5000): Promise<T> {
    if (this.items.length > 0) {
      return this.items.shift()!;
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const onItem = (item: T) => {
      clearTimeout(timer);
      resolve(item);
    };
    const timer = setTimeout(() => {
      const idx = this.waiters.indexOf(onItem);
      if (idx !== -1) this.waiters.splice(idx, 1);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for message`));
    }, timeoutMs);
    this.waiters.push(onItem);
    return promise;
  }

  async waitFor(predicate: (item: T) => boolean, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for matching message`);
      }
      const item = await this.next(remaining);
      if (predicate(item)) return item;
    }
  }
}

interface UnixTestClient {
  send(msg: ClientMessage): void;
  queue: MessageQueue<ServerMessage>;
  close(): Promise<void>;
}

async function connectUnixClient(sock: string): Promise<UnixTestClient> {
  const queue = new MessageQueue<ServerMessage>();
  const closed = Promise.withResolvers<void>();
  let buffer = "";
  const decoder = new TextDecoder("utf-8");

  const socket: Socket<undefined> = await Bun.connect({
    unix: sock,
    socket: {
      open() {},
      data(_s, chunk) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line.length > 0) {
            queue.push(JSON.parse(line) as ServerMessage);
          }
          nl = buffer.indexOf("\n");
        }
      },
      error() {
        closed.resolve();
      },
      close() {
        closed.resolve();
      },
    },
  });

  return {
    send(msg: ClientMessage) {
      socket.write(`${JSON.stringify(msg)}\n`);
    },
    queue,
    close() {
      socket.end();
      return closed.promise;
    },
  };
}

interface NativeHostClient {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  send(msg: ClientMessage): void;
  queue: MessageQueue<ServerMessage>;
  closeStdin(): void;
}

function spawnNativeHost(stateDir: string): NativeHostClient {
  const proc = Bun.spawn([process.execPath, "run", HOST_ENTRY], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      CLIP_STATE_DIR: stateDir,
      CLIP_SKIP_SHELL_ENV: "1",
    },
  });

  const queue = new MessageQueue<ServerMessage>();
  const reader = new NativeFrameReader();

  void (async () => {
    const streamReader = proc.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await streamReader.read();
        if (done) break;
        if (value) {
          for (const msg of reader.push(value)) {
            queue.push(msg as ServerMessage);
          }
        }
      }
    } finally {
      streamReader.releaseLock();
    }
  })();

  return {
    proc,
    send(msg: ClientMessage) {
      proc.stdin.write(encodeNativeMessage(msg));
    },
    queue,
    closeStdin() {
      proc.stdin.end();
    },
  };
}

async function waitForOutputContaining(
  queue: MessageQueue<ServerMessage>,
  needle: string,
  opts: { replayOnly?: boolean; liveOnly?: boolean; timeoutMs?: number } = {},
): Promise<string> {
  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  let acc = "";
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for output containing "${needle}". Collected: ${JSON.stringify(acc)}`);
    }
    const msg = await queue.next(remaining);
    if (msg.type !== "out") continue;
    if (opts.replayOnly && !msg.replay) continue;
    if (opts.liveOnly && msg.replay) continue;
    acc += msg.data;
    if (acc.includes(needle)) {
      return acc;
    }
  }
}

async function stopPid(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await Bun.sleep(25);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already dead.
  }
}

describe("framing", () => {
  test("round-trips split bytes, concatenated frames, and multi-byte UTF-8", () => {
    const msg1 = { type: "ping" };
    const msg2 = { type: "out", key: "scratch", data: "héllo 🚀 日本語 — café" };
    const msg3 = { type: "input", key: "scratch", data: "echo ok\n" };

    const f1 = encodeNativeMessage(msg1);
    const f2 = encodeNativeMessage(msg2);
    const f3 = encodeNativeMessage(msg3);

    // Concatenate all three frames, then feed in irregular splits (including 1-byte header splits).
    const combined = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);
    combined.set(f3, f1.byteLength + f2.byteLength);

    const reader = new NativeFrameReader();
    const decoded: unknown[] = [];

    // Feed byte-by-byte through first frame + partial header of second, then bulk remainder.
    const splitPoint = f1.byteLength + 2;
    for (let i = 0; i < splitPoint; i++) {
      decoded.push(...reader.push(combined.subarray(i, i + 1)));
    }
    decoded.push(...reader.push(combined.subarray(splitPoint)));

    expect(decoded).toEqual([msg1, msg2, msg3]);
  });

  test("rejects oversized encode and decode frames", () => {
    const huge = "a".repeat(1024 * 1024 + 10);
    expect(() => encodeNativeMessage({ data: huge })).toThrow();

    const badHeader = new Uint8Array(4);
    new DataView(badHeader.buffer).setUint32(0, 5 * 1024 * 1024, true);
    const reader = new NativeFrameReader();
    expect(() => reader.push(badHeader)).toThrow();
  });
});

describe("daemon Unix socket survival", () => {
  test("PTY survives client disconnect and replays screen on reattach", async () => {
    const prevSkip = process.env.CLIP_SKIP_SHELL_ENV;
    process.env.CLIP_SKIP_SHELL_ENV = "1";
    const stateDir = createTempStateDir();
    let stopDaemon: (() => void) | null = null;

    try {
      const started = await startDaemon({ modelLaunch: { testOnlyUnrestricted: true }, stateDir, registerSignals: false });
      expect(started.alreadyRunning).toBe(false);
      if (started.alreadyRunning) throw new Error("unexpected alreadyRunning");
      stopDaemon = started.stop;

      const c1 = await connectUnixClient(started.socketPath);
      c1.send({ type: "attach", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24 });

      const attached1 = await c1.queue.waitFor((m) => m.type === "attached");
      expect(attached1.type).toBe("attached");
      if (attached1.type !== "attached") throw new Error("unreachable");
      expect(attached1.reattached).toBe(false);
      expect(attached1.session.alive).toBe(true);
      expect(typeof attached1.session.pid).toBe("number");
      const firstPid = attached1.session.pid!;

      c1.send({ type: "input", key: DEFAULT_SESSION_KEY, data: "echo MARKER_$$\n" });
      await waitForOutputContaining(c1.queue, `MARKER_${firstPid}`);

      // Completely close client 1; daemon and PTY must stay alive.
      await c1.close();

      const c2 = await connectUnixClient(started.socketPath);
      c2.send({ type: "attach", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24 });

      const attached2 = await c2.queue.waitFor((m) => m.type === "attached");
      if (attached2.type !== "attached") throw new Error("unreachable");
      expect(attached2.reattached).toBe(true);
      expect(attached2.session.pid).toBe(firstPid);

      await waitForOutputContaining(c2.queue, `MARKER_${firstPid}`, { replayOnly: true });

      c2.send({ type: "input", key: DEFAULT_SESSION_KEY, data: "echo SECOND_OK\n" });
      await waitForOutputContaining(c2.queue, "SECOND_OK", { liveOnly: true });

      // Verify DEC private modes dropped by SerializeAddon (notably ?1006h SGR mouse)
      // are restored on reattach so fullscreen TUIs like pi remain scrollable.
      c2.send({
        type: "input",
        key: DEFAULT_SESSION_KEY,
        data: "printf '\\033[?1049h\\033[?1000h\\033[?1006hSGR_READY\\r\\n'\n",
      });
      await waitForOutputContaining(c2.queue, "SGR_READY", { liveOnly: true });
      await c2.close();

      const c3 = await connectUnixClient(started.socketPath);
      c3.send({ type: "attach", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24 });
      const attached3 = await c3.queue.waitFor((m) => m.type === "attached");
      if (attached3.type !== "attached") throw new Error("unreachable");
      expect(attached3.reattached).toBe(true);
      await waitForOutputContaining(c3.queue, "\x1b[?1006h", { replayOnly: true });
      await c3.close();
    } finally {
      stopDaemon?.();
      if (prevSkip === undefined) {
        delete process.env.CLIP_SKIP_SHELL_ENV;
      } else {
        process.env.CLIP_SKIP_SHELL_ENV = prevSkip;
      }
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("daemon Unix socket lifecycle events", () => {
  test("routes pty_event messages through the socket and honors the live nonce", async () => {
    const prevSkip = process.env.CLIP_SKIP_SHELL_ENV;
    process.env.CLIP_SKIP_SHELL_ENV = "1";
    const stateDir = createTempStateDir();
    let stopDaemon: (() => void) | null = null;
    const scriptPath = path.join(stateDir, "lifecycle-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        'echo "READY NONCE=$CLIP_SPAWN_NONCE"',
        "while IFS= read -r line; do",
        '  echo "ECHO:$line"',
        "done",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({ harness: { name: "life", command: "/bin/sh", args: [scriptPath] } }),
      "utf8",
    );
    try {
      const started = await startDaemon({
        stateDir,
        registerSignals: false,
        modelLaunch: { testOnlyUnrestricted: true },
      });
      if (started.alreadyRunning) throw new Error("unexpected alreadyRunning");
      stopDaemon = started.stop;
      const taskId = "task-daemon-pty-event";
      const client = await connectUnixClient(started.socketPath);
      client.send({ type: "pty_attach", taskId, cols: 80, rows: 24 });
      await client.queue.waitFor(
        (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
      );

      let output = "";
      let nonce = "";
      while (!nonce) {
        const msg = await client.queue.next();
        if (msg.type === "pty_output" && msg.taskId === taskId) {
          output += msg.data;
          const match = output.match(/NONCE=([0-9a-f-]+)/);
          if (match) nonce = match[1]!;
        }
      }

      const reporter = await connectUnixClient(started.socketPath);
      reporter.send({ type: "pty_event", taskId, nonce: "stale", event: "working" });
      reporter.send({
        type: "pty_event",
        taskId,
        nonce,
        event: "permission",
        requestId: "req-daemon-1",
      });
      const waiting = await client.queue.waitFor(
        (m) => m.type === "pty_status" && m.taskId === taskId && m.activity === "permission",
      );
      if (waiting.type !== "pty_status") throw new Error("unreachable");
      expect(waiting.state).toBe("idle");
      expect(waiting.activity).toBe("permission");

      reporter.send({
        type: "pty_event",
        taskId,
        nonce,
        event: "resolved",
        requestId: "req-daemon-1",
      });
      const resumed = await client.queue.waitFor(
        (m) =>
          m.type === "pty_status" &&
          m.taskId === taskId &&
          m.state === "running" &&
          m.activity === "working",
      );
      if (resumed.type !== "pty_status") throw new Error("unreachable");
      expect(resumed.activity).toBe("working");

      await reporter.close();
      await client.close();
    } finally {
      stopDaemon?.();
      if (prevSkip === undefined) delete process.env.CLIP_SKIP_SHELL_ENV;
      else process.env.CLIP_SKIP_SHELL_ENV = prevSkip;
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("native host shim end-to-end", () => {
  test("auto-spawns daemon, survives host exit, and replays on second host attach", async () => {
    const stateDir = createTempStateDir();
    const prevSkip = process.env.CLIP_SKIP_SHELL_ENV;
    const prevPath = process.env.PATH;
    process.env.CLIP_SKIP_SHELL_ENV = "1";
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: "omp",
        model: "github-copilot/fake-model",
        approvedProviders: [{ id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "fake-model" }],
      }),
      "utf8",
    );
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "clip-omp-bin-"));
    const fakeOmp = path.join(fakeBin, "omp");
    fs.writeFileSync(
      fakeOmp,
      `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "models" ]; then
    printf '%s' '{"models":[{"provider":"github-copilot","kind":"chat","id":"fake-model","selector":"github-copilot/fake-model","name":"Fake","contextWindow":128000,"maxTokens":16384,"input":["text"]}]}'
    exit 0
  fi
done
if [ -n "$CLIP_MODEL_GUARD_PROBE_FILE" ]; then
  printf '{"ok":true,"nonce":"%s","harness":"omp","version":1}' "$CLIP_MODEL_GUARD_PROBE_NONCE" > "$CLIP_MODEL_GUARD_PROBE_FILE"
  exit 0
fi
exec /bin/sh -i
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? "/usr/bin:/bin"}`;

    try {
      const host1 = spawnNativeHost(stateDir);
      host1.send({ type: "attach", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24 });

      const attached1 = await host1.queue.waitFor((m) => m.type === "attached", 8000);
      if (attached1.type !== "attached") throw new Error("unreachable");
      expect(attached1.reattached).toBe(false);
      expect(typeof attached1.session.pid).toBe("number");
      const firstPid = attached1.session.pid!;

      host1.send({ type: "input", key: DEFAULT_SESSION_KEY, data: "echo HOST_SURVIVE_$$\n" });
      await waitForOutputContaining(host1.queue, `HOST_SURVIVE_${firstPid}`);

      host1.closeStdin();
      const exit1 = await host1.proc.exited;
      expect(exit1).toBe(0);

      // Spawn second native host; daemon + PTY should still be alive.
      const host2 = spawnNativeHost(stateDir);
      host2.send({ type: "attach", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24 });

      const attached2 = await host2.queue.waitFor((m) => m.type === "attached", 5000);
      if (attached2.type !== "attached") throw new Error("unreachable");
      expect(attached2.reattached).toBe(true);
      expect(attached2.session.pid).toBe(firstPid);

      await waitForOutputContaining(host2.queue, `HOST_SURVIVE_${firstPid}`, { replayOnly: true });

      host2.send({ type: "kill", key: DEFAULT_SESSION_KEY });
      host2.send({ type: "list" });
      const sessionsMsg = await host2.queue.waitFor((m) => m.type === "sessions");
      if (sessionsMsg.type !== "sessions") throw new Error("unreachable");
      expect(sessionsMsg.sessions).toEqual([]);

      host2.closeStdin();
      const exit2 = await host2.proc.exited;
      expect(exit2).toBe(0);
    } finally {
      if (prevSkip === undefined) delete process.env.CLIP_SKIP_SHELL_ENV;
      else process.env.CLIP_SKIP_SHELL_ENV = prevSkip;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      try {
        const daemonPid = Number.parseInt(fs.readFileSync(pidPath(stateDir), "utf8").trim(), 10);
        if (Number.isInteger(daemonPid) && daemonPid > 0) {
          await stopPid(daemonPid);
        }
      } catch {
        // Daemon already stopped or pid file absent.
      }
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(fakeBin, { recursive: true, force: true });
    }
  });
});

describe("harness switcher", () => {
  test("lists harnesses, switches via restart, and preserves switched harness across reattach", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-h-"));
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        defaultHarness: "first",
        harnesses: [
          { id: "first", label: "first", command: "/bin/sh", args: ["-i"] },
          { id: "second", label: "second", command: "/bin/sh", args: ["-i"] },
        ],
      }),
      "utf8",
    );

    const prevSkip = process.env.CLIP_SKIP_SHELL_ENV;
    process.env.CLIP_SKIP_SHELL_ENV = "1";
    const started = await startDaemon({ modelLaunch: { testOnlyUnrestricted: true }, stateDir, registerSignals: false });
    if (started.alreadyRunning) throw new Error("expected fresh daemon");

    try {
      const c1 = await connectUnixClient(started.socketPath);
      c1.send({ type: "harnesses" });
      const catalog = await c1.queue.waitFor((m) => m.type === "harnesses");
      if (catalog.type !== "harnesses") throw new Error("unreachable");
      expect(catalog.defaultHarness).toBe("first");
      expect(catalog.harnesses.some((h) => h.id === "first")).toBe(true);
      expect(catalog.harnesses.some((h) => h.id === "second")).toBe(true);

      c1.send({ type: "attach", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24 });
      const a1 = await c1.queue.waitFor((m) => m.type === "attached");
      if (a1.type !== "attached") throw new Error("unreachable");
      expect(a1.session.harness).toBe("first");
      const firstPid = a1.session.pid!;

      // Switch to second harness.
      c1.send({ type: "restart", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24, harness: "second" });
      const a2 = await c1.queue.waitFor((m) => m.type === "attached");
      if (a2.type !== "attached") throw new Error("unreachable");
      expect(a2.reattached).toBe(false);
      expect(a2.session.harness).toBe("second");
      expect(a2.session.pid).not.toBe(firstPid);
      const secondPid = a2.session.pid!;

      await c1.close();

      // Reattaching with a different preferred harness must keep the live session ("second").
      const c2 = await connectUnixClient(started.socketPath);
      c2.send({ type: "attach", key: DEFAULT_SESSION_KEY, cols: 80, rows: 24, harness: "first" });
      const a3 = await c2.queue.waitFor((m) => m.type === "attached");
      if (a3.type !== "attached") throw new Error("unreachable");
      expect(a3.reattached).toBe(true);
      expect(a3.session.harness).toBe("second");
      expect(a3.session.pid).toBe(secondPid);

      await c2.close();
    } finally {
      started.stop();
      if (prevSkip === undefined) delete process.env.CLIP_SKIP_SHELL_ENV;
      else process.env.CLIP_SKIP_SHELL_ENV = prevSkip;
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("artifact binding and live context", () => {
  test("matches local git checkout, injects CLIP_* env + context files, and updates context live", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-s2-"));
    const stateDir = path.join(root, "state");
    const repoDir = path.join(root, "repos", "web-app");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".git", "config"),
      `[remote "origin"]\n\turl = git@github.com:acme/web-app.git\n`,
      "utf8",
    );
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: { name: "sh", command: "/bin/sh", args: ["-i"] },
        repoRoots: [path.join(root, "repos")],
      }),
      "utf8",
    );

    const prevSkip = process.env.CLIP_SKIP_SHELL_ENV;
    process.env.CLIP_SKIP_SHELL_ENV = "1";
    const started = await startDaemon({ modelLaunch: { testOnlyUnrestricted: true }, stateDir, registerSignals: false });
    if (started.alreadyRunning) throw new Error("expected fresh daemon");

    try {
      const artifact = parseArtifact(
        "https://github.com/acme/web-app/pull/42/changes",
        "fix(auth): validate scopes",
      );
      const client = await connectUnixClient(started.socketPath);
      client.send({
        type: "attach",
        key: artifact.key,
        cols: 80,
        rows: 24,
        artifact,
        context: {
          url: artifact.url!,
          title: "fix(auth): validate scopes",
          selection: "gateway/scopes.write",
          text: "diff --git a/src/auth.ts b/src/auth.ts",
          capturedAt: Date.now(),
        },
      });

      const attached = await client.queue.waitFor((m) => m.type === "attached");
      if (attached.type !== "attached") throw new Error("unreachable");
      expect(attached.session.cwd).toBe(repoDir);
      expect(attached.session.repoRoot).toBe(repoDir);
      expect(attached.session.contextFile).toBeDefined();

      const ctxMd = fs.readFileSync(attached.session.contextFile!, "utf8");
      expect(ctxMd).toContain("gh:acme/web-app#42");
      expect(ctxMd).toContain("gateway/scopes.write");

      const promptTxt = fs.readFileSync(
        path.join(path.dirname(attached.session.contextFile!), "prompt.txt"),
        "utf8",
      );
      expect(promptTxt).toContain(attached.session.contextFile!);
      expect(promptTxt).toContain(repoDir);

      // Verify env vars are live inside the PTY.
      client.send({
        type: "input",
        key: artifact.key,
        data: 'echo "ENV=$CLIP_ARTIFACT_KEY|$CLIP_REPO_ROOT"\n',
      });
      await waitForOutputContaining(client.queue, `ENV=gh:acme/web-app#42|${repoDir}`);

      // Live context update must update context.md without restarting the PTY.
      const originalPid = attached.session.pid;
      client.send({
        type: "context",
        key: artifact.key,
        artifact,
        context: {
          url: "https://github.com/acme/web-app/pull/42/commits",
          title: "fix(auth): validate scopes",
          selection: "UPDATED_SELECTION_MARKER",
          capturedAt: Date.now(),
        },
      });
      client.send({ type: "list" });
      const listed = await client.queue.waitFor((m) => m.type === "sessions");
      if (listed.type !== "sessions") throw new Error("unreachable");
      expect(listed.sessions[0]?.pid).toBe(originalPid);

      const updatedMd = fs.readFileSync(attached.session.contextFile!, "utf8");
      expect(updatedMd).toContain("UPDATED_SELECTION_MARKER");

      // Test repos listing and pinning a repo to a Notion artifact.
      client.send({ type: "repos" });
      const reposMsg = await client.queue.waitFor((m) => m.type === "repos");
      if (reposMsg.type !== "repos") throw new Error("unreachable");
      expect(reposMsg.repos.some((r) => r.path === repoDir)).toBe(true);

      const notion = parseArtifact(
        "https://app.notion.com/p/acme/Auth-TDD-0123456789abcdef0123456789abcdef",
        "Auth TDD",
      );
      client.send({
        type: "pin_repo",
        key: notion.key,
        repoRoot: repoDir,
        cols: 80,
        rows: 24,
        artifact: notion,
      });
      const pinnedAttach = await client.queue.waitFor(
        (m) => m.type === "attached" && m.session.key === notion.key,
      );
      if (pinnedAttach.type !== "attached") throw new Error("unreachable");
      expect(pinnedAttach.session.cwd).toBe(repoDir);
      expect(pinnedAttach.session.repoRoot).toBe(repoDir);

      await client.close();
    } finally {
      started.stop();
      if (prevSkip === undefined) delete process.env.CLIP_SKIP_SHELL_ENV;
      else process.env.CLIP_SKIP_SHELL_ENV = prevSkip;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
