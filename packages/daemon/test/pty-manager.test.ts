import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keyToSessionId, type ServerMessage } from "@clip/shared";
import {
  DEFAULT_REPO_ROOTS,
  loadHarnessCatalog,
  readUserConfig,
  writeUserConfig,
} from "../src/config.ts";
import { PiRpcAdapter } from "../src/harness/index.ts";
import { ensureHarnessPlugins } from "../src/harness/plugins.ts";
import {
  opencodeSupportsStandalone,
  resetOpenCodeCapabilityCache,
  resolvePtyHarnessCommand,
  taskIdToOpenCodeSessionId,
  taskIdToUuid,
} from "../src/harness/pty-adapters.ts";
import { startDaemon } from "../src/daemon.ts";
import { artifactDirId, privateDirId } from "../src/identity.ts";
import { ensureCliLauncher } from "../src/install-host.ts";
import { appendMemoryEntry, ensureArtifactMemory, memoryEntryIds } from "../src/memory.ts";
import {
  configPath,
  contextMarkdownPath,
  memoryMarkdownPath,
  memoryViewPath,
  promptFilePath,
  prWorktreePath,
  workspaceDir,
} from "../src/paths.ts";
import { PtyManager } from "../src/pty-manager.ts";
import { TaskRuntime } from "../src/runtime.ts";
import { SessionManager } from "../src/sessions.ts";
import { linkArtifactToWorkstream } from "../src/workstreams.ts";

const tempDirs: string[] = [];
const managers: PtyManager[] = [];
const runtimes: TaskRuntime[] = [];
const daemonStops: Array<() => Promise<void>> = [];
const FAKE_PI = path.join(import.meta.dir, "fixtures/fake-pi.ts");

// PR worktree tests exercise local remotes; never let them fall through to the user's real gh.
const ghStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-test-gh-"));
fs.writeFileSync(path.join(ghStubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
const originalProcessPath = process.env.PATH;
process.env.PATH = `${ghStubDir}${path.delimiter}${originalProcessPath ?? ""}`;
afterAll(() => {
  if (originalProcessPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalProcessPath;
  fs.rmSync(ghStubDir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(res.stderr)}`);
  }
  return new TextDecoder().decode(res.stdout).trim();
}

interface PrFixture {
  bareRemote: string;
  repoParent: string;
  repoDir: string;
  authorDir: string;
  fork: boolean;
  prSha: string;
}

function setupPrRepo(root: string, opts: { fork?: boolean } = {}): PrFixture {
  const bareRemote = path.join(root, "remote.git");
  const repoParent = path.join(root, "repos");
  const repoDir = path.join(repoParent, "demo-repo");
  const authorDir = path.join(root, "author");
  fs.mkdirSync(bareRemote, { recursive: true });
  git(bareRemote, ["init", "--bare"]);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["remote", "add", "origin", bareRemote]);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  git(repoDir, ["add", "app.ts"]);
  git(repoDir, ["commit", "-m", "initial"]);
  git(repoDir, ["push", "-u", "origin", "main"]);
  git(bareRemote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["clone", "-b", "main", bareRemote, authorDir]);
  git(authorDir, ["checkout", "-b", "feature", "origin/main"]);
  fs.writeFileSync(path.join(authorDir, "app.ts"), "export const v = 2;\n");
  git(authorDir, ["add", "app.ts"]);
  git(authorDir, ["commit", "-m", "pr commit"]);
  if (!opts.fork) git(authorDir, ["push", "-u", "origin", "feature"]);
  git(authorDir, ["push", "origin", "HEAD:refs/pull/42/head"]);
  return {
    bareRemote,
    repoParent,
    repoDir,
    authorDir,
    fork: opts.fork === true,
    prSha: git(authorDir, ["rev-parse", "HEAD"]),
  };
}

function advancePr(repo: PrFixture, content: string): string {
  fs.writeFileSync(path.join(repo.authorDir, "app.ts"), content);
  git(repo.authorDir, ["add", "app.ts"]);
  git(repo.authorDir, ["commit", "-m", `pr commit ${content.trim()}`]);
  const sha = git(repo.authorDir, ["rev-parse", "HEAD"]);
  if (!repo.fork) git(repo.authorDir, ["push", "origin", "HEAD:refs/heads/feature"]);
  git(repo.authorDir, ["push", "origin", "HEAD:refs/pull/42/head"]);
  return sha;
}

function writePrConfig(
  stateDir: string,
  repo: PrFixture,
  script: string,
): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    configPath(stateDir),
    JSON.stringify({
      harness: "test-sh",
      harnessCommand: "/bin/sh",
      harnessArgs: ["-c", script],
      repoRoots: [repo.repoParent],
      repoOverrides: { "acme/demo-repo": repo.repoDir },
    }),
    "utf8",
  );
}

function makePrManager(stateDir: string, runtime?: TaskRuntime): PtyManager {
  const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
    stateDir,
    runtime,
    idleTimeoutMs: 200,
    shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  managers.push(manager);
  return manager;
}

// External git child processes need real-time polling; fake timers cannot observe them.
async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${filePath}`);
    }
    await Bun.sleep(10);
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
      throw err;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for process ${pid} to exit`);
    }
    await Bun.sleep(10);
  }
}

async function drainEventLoop(): Promise<void> {
  const first = Promise.withResolvers<void>();
  setImmediate(first.resolve);
  await first.promise;
  const second = Promise.withResolvers<void>();
  setImmediate(second.resolve);
  await second.promise;
}

function makeGatedFetchWrapper(root: string): {
  wrapperDir: string;
  startedFile: string;
  releaseFile: string;
  pidFile: string;
  fetchLog: string;
} {
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found in PATH");
  const wrapperDir = path.join(root, "gated-git");
  fs.mkdirSync(wrapperDir, { recursive: true });
  const startedFile = path.join(root, "fetch.started");
  const releaseFile = path.join(root, "fetch.release");
  const pidFile = path.join(root, "fetch.pid");
  const fetchLog = path.join(root, "fetch.log");
  fs.writeFileSync(
    path.join(wrapperDir, "git"),
    [
      "#!/bin/sh",
      'case " $* " in',
      '  *" fetch "*)',
      `    printf '%s\\n' "$$" > ${JSON.stringify(pidFile)}`,
      `    printf '%s\\n' "$*" >> ${JSON.stringify(fetchLog)}`,
      `    : > ${JSON.stringify(startedFile)}`,
      `    while [ ! -f ${JSON.stringify(releaseFile)} ]; do sleep 0.02; done`,
      "    ;;",
      "esac",
      `exec ${JSON.stringify(realGit)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { wrapperDir, startedFile, releaseFile, pidFile, fetchLog };
}

function makeGatedPrManager(stateDir: string, wrapperDir: string): PtyManager {
  const manager = new PtyManager({
    modelLaunch: { testOnlyUnrestricted: true },
    stateDir,
    idleTimeoutMs: 5000,
    shellEnv: {
      PATH: `${wrapperDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: process.env.HOME ?? "",
    },
  });
  managers.push(manager);
  return manager;
}

afterEach(async () => {
  for (const stop of daemonStops.splice(0)) {
    await stop();
  }
  for (const m of managers.splice(0)) {
    m.closeAll();
  }
  for (const runtime of runtimes.splice(0)) {
    await runtime.shutdown();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class MessageCollector {
  readonly messages: ServerMessage[] = [];
  private waiters: Array<{
    predicate: (msg: ServerMessage) => boolean;
    resolve: (msg: ServerMessage) => void;
    reject: (err: Error) => void;
    timer: Timer;
  }> = [];

  readonly sink = (msg: ServerMessage): void => {
    this.messages.push(msg);
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i]!;
      if (w.predicate(msg)) {
        clearTimeout(w.timer);
        this.waiters.splice(i, 1);
        w.resolve(msg);
        return;
      }
    }
  };

  waitFor(predicate: (msg: ServerMessage) => boolean, timeoutMs = 4000): Promise<ServerMessage> {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    const { promise, resolve, reject } = Promise.withResolvers<ServerMessage>();
    // Integration safety timeout for real PTY child-process events.
    const timer = setTimeout(() => {
      const idx = this.waiters.findIndex((w) => w.timer === timer);
      if (idx !== -1) this.waiters.splice(idx, 1);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for message`));
    }, timeoutMs);
    this.waiters.push({ predicate, resolve, reject, timer });
    return promise;
  }

  waitForOutput(taskId: string, substring: string, timeoutMs = 4000): Promise<ServerMessage | void> {
    if (this.outputFor(taskId).includes(substring)) return Promise.resolve();
    return this.waitFor(
      (m) => m.type === "pty_output" && m.taskId === taskId && this.outputFor(taskId).includes(substring),
      timeoutMs,
    );
  }

  outputFor(taskId: string): string {
    return this.messages
      .filter((m): m is Extract<ServerMessage, { type: "pty_output" }> => m.type === "pty_output" && m.taskId === taskId)
      .map((m) => m.data)
      .join("");
  }

  replayOutputFor(taskId: string): string {
    return this.messages
      .filter(
        (m): m is Extract<ServerMessage, { type: "pty_output" }> =>
          m.type === "pty_output" && m.taskId === taskId && m.replay === true,
      )
      .map((m) => m.data)
      .join("");
  }
}

describe("config: readUserConfig & writeUserConfig", () => {
  test("returns defaults when config.json does not exist", () => {
    const stateDir = makeTempDir("clip-cfg-");
    const cfg = readUserConfig(stateDir);
    expect(cfg.harness).toBe("omp");
    expect(cfg.repoRoots).toEqual([...DEFAULT_REPO_ROOTS]);
    expect(cfg.harnessCommand).toBeUndefined();
    expect(cfg.harnessArgs).toBeUndefined();
  });

  test("writes harness presets & repoRoots while preserving unknown keys", () => {
    const stateDir = makeTempDir("clip-cfg-");
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        runMode: "terminal",
        repoOverrides: { "acme/web": "/tmp/web" },
        customKey: { nested: true },
      }),
      "utf8",
    );

    const updated = writeUserConfig(stateDir, {
      harness: "opencode",
      repoRoots: ["~/src", "~/projects"],
    });
    expect(updated.harness).toBe("opencode");
    expect(updated.repoRoots).toEqual(["~/src", "~/projects"]);

    const raw = JSON.parse(fs.readFileSync(configPath(stateDir), "utf8"));
    expect(raw.runMode).toBe("terminal");
    expect(raw.repoOverrides).toEqual({ "acme/web": "/tmp/web" });
    expect(raw.customKey).toEqual({ nested: true });

    const piUpdated = writeUserConfig(stateDir, { harness: "pi" });
    expect(piUpdated.harness).toBe("pi");
    expect(piUpdated.repoRoots).toEqual(["~/src", "~/projects"]);

    const catalog = loadHarnessCatalog(stateDir, { PATH: "/nonexistent" });
    expect(catalog.defaultHarness).toBe("pi");
    expect(catalog.harnesses.some((h) => h.id === "pi")).toBe(true);
  });
});

describe("pty-adapters: resolvePtyHarnessCommand", () => {
  const baseEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

  test("taskIdToUuid produces deterministic lowercase v4-shaped UUID", () => {
    const u1 = taskIdToUuid("task-abc123");
    const u2 = taskIdToUuid("task-abc123");
    const u3 = taskIdToUuid("task-xyz999");
    expect(u1).toBe(u2);
    expect(u1).not.toBe(u3);
    expect(u1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("taskIdToOpenCodeSessionId produces deterministic ses_-prefixed ID", () => {
    const id1 = taskIdToOpenCodeSessionId("task-abc123");
    const id2 = taskIdToOpenCodeSessionId("task-abc123");
    const id3 = taskIdToOpenCodeSessionId("task-xyz999");
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).toMatch(/^ses_[0-9a-f]{24}$/);
  });

  test("resolves omp, pi, and opencode preset commands", () => {
    const stateDir = makeTempDir("clip-adapt-");
    const taskId = "task-pr-42";
    const cwd = "/tmp/my-repo";
    const promptFile = "/tmp/prompt.txt";
    const contextFile = "/tmp/context.md";

    const omp = resolvePtyHarnessCommand({
      harnessId: "omp",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd,
      promptFile,
      initialPrompt: "--help",
    });
    const pluginPaths = ensureHarnessPlugins(stateDir);
    expect(omp.harnessId).toBe("omp");
    expect(omp.command).toEqual([
      "omp",
      "--session-id",
      taskIdToUuid(taskId),
      "--append-system-prompt",
      promptFile,
      "-e",
      pluginPaths.ompExtensionPath,
      "--",
      "--help",
    ]);

    const pi = resolvePtyHarnessCommand({
      harnessId: "pi",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd,
      promptFile,
      initialPrompt: "--help",
    });
    expect(pi.harnessId).toBe("pi");
    expect(pi.command).toEqual([
      "pi",
      "--session-id",
      keyToSessionId(taskId),
      "--append-system-prompt",
      promptFile,
      "-e",
      pluginPaths.piExtensionPath,
      "--",
      "--help",
    ]);

    const opencode = resolvePtyHarnessCommand({
      harnessId: "opencode",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd,
      contextFile,
      initialPrompt: "fix tests",
      opencodeStandalone: false,
    });
    expect(opencode.harnessId).toBe("opencode");
    expect(opencode.command).toEqual([
      "opencode",
      "--session",
      taskIdToOpenCodeSessionId(taskId),
      "--prompt",
      `fix tests\n\n(Page context: ${contextFile})`,
      cwd,
    ]);
    expect(opencode.env.OPENCODE_CONFIG).toBeUndefined();
    expect(opencode.env.CLIP_SOCKET_PATH).toBe(path.join(stateDir, "daemon.sock"));
  });

  test("opencode 2.x adds --standalone and generated OPENCODE_CONFIG, and respects existing flags and config", () => {
    const stateDir = makeTempDir("clip-adapt-oc-v2-");
    const taskId = "task-oc-v2";
    const pluginPaths = ensureHarnessPlugins(stateDir);
    const v2 = resolvePtyHarnessCommand({
      harnessId: "opencode",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd: "/tmp/oc-repo",
      initialPrompt: "hello",
      opencodeStandalone: true,
      eventNonce: "nonce-1",
    });
    expect(v2.command).toEqual([
      "opencode",
      "--standalone",
      "--session",
      taskIdToOpenCodeSessionId(taskId),
      "--prompt",
      "hello",
      "/tmp/oc-repo",
    ]);
    expect(v2.env.OPENCODE_CONFIG).toBe(pluginPaths.opencodeConfigPath);
    expect(v2.env.CLIP_SPAWN_NONCE).toBe("nonce-1");
    expect(v2.env.CLIP_SOCKET_PATH).toBe(path.join(stateDir, "daemon.sock"));
    const configText = fs.readFileSync(pluginPaths.opencodeConfigPath, "utf8");
    expect(JSON.parse(configText).plugins).toEqual([pluginPaths.opencodePluginDir]);
    expect(fs.existsSync(path.join(pluginPaths.opencodePluginDir, "server.js"))).toBe(true);

    const oneNine = resolvePtyHarnessCommand({
      harnessId: "opencode",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd: "/tmp/oc-repo",
      opencodeStandalone: false,
    });
    expect(oneNine.command).not.toContain("--standalone");
    expect(oneNine.env.OPENCODE_CONFIG).toBeUndefined();

    const userConfig = "/tmp/user-opencode.json";
    const preserved = resolvePtyHarnessCommand({
      harnessId: "opencode",
      stateDir,
      shellEnv: { ...baseEnv, OPENCODE_CONFIG: userConfig },
      taskId,
      cwd: "/tmp/oc-repo",
      opencodeStandalone: true,
    });
    expect(preserved.command).toContain("--standalone");
    expect(preserved.env.OPENCODE_CONFIG).toBe(userConfig);

    writeUserConfig(stateDir, {
      harness: "opencode",
      harnessArgs: ["--session", "{sessionId}", "--server", "http://127.0.0.1:4096", "{workspace}"],
    });
    const withServer = resolvePtyHarnessCommand({
      harnessId: "opencode",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd: "/tmp/oc-repo",
      opencodeStandalone: true,
    });
    expect(withServer.command).not.toContain("--standalone");
    expect(withServer.command).toContain("--server");

    writeUserConfig(stateDir, {
      harness: "opencode",
      harnessArgs: ["--session", "{sessionId}", "{workspace}"],
    });
    const customV2 = resolvePtyHarnessCommand({
      harnessId: "opencode",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd: "/tmp/oc-repo",
      initialPrompt: "hi",
      opencodeStandalone: true,
    });
    expect(customV2.command.slice(0, 2)).toEqual(["opencode", "--standalone"]);
    expect(customV2.command).toContain("--prompt");
  });

  test("opencode capability probe is synchronous, cached by real path/mtime/size, and re-probes replaced binaries", () => {
    resetOpenCodeCapabilityCache();
    const stateDir = makeTempDir("clip-adapt-oc-cap-");
    const binDir = makeTempDir("clip-adapt-oc-bin-");
    const counter = path.join(stateDir, "count.txt");
    const helper = path.join(binDir, "opencode");
    fs.writeFileSync(
      helper,
      [
        "#!/bin/sh",
        `echo x >> "${counter}"`,
        'printf "%s\\n" "--standalone Run with a private server"',
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    const env = { PATH: `${binDir}:/usr/bin:/bin` };
    const first = opencodeSupportsStandalone("opencode", env);
    const second = opencodeSupportsStandalone("opencode", env);
    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(fs.readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);

    // Symlinks share the cache key of the real binary.
    const alias = path.join(binDir, "opencode-alias");
    fs.symlinkSync(helper, alias);
    expect(opencodeSupportsStandalone(alias, env)).toBe(true);
    expect(fs.readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);

    // Replacing the binary changes its mtime/size and forces a fresh probe.
    fs.writeFileSync(
      helper,
      ["#!/bin/sh", `echo x >> "${counter}"`, "echo '--session --prompt'"].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    expect(opencodeSupportsStandalone("opencode", env)).toBe(false);
    expect(fs.readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(2);

    const oldBin = path.join(binDir, "opencode-old");
    fs.writeFileSync(oldBin, "#!/bin/sh\necho '--session --prompt'\n", { encoding: "utf8", mode: 0o755 });
    expect(opencodeSupportsStandalone(oldBin, env)).toBe(false);
  });

  test("opencode capability probe never caches spawn failures or timeouts", () => {
    resetOpenCodeCapabilityCache();
    const stateDir = makeTempDir("clip-adapt-oc-fail-");
    const binDir = makeTempDir("clip-adapt-oc-fail-bin-");
    const env = { PATH: `${binDir}:/usr/bin:/bin` };

    const nonExec = path.join(binDir, "opencode-noexec");
    fs.writeFileSync(nonExec, "#!/bin/sh\necho --standalone\n", {
      encoding: "utf8",
      mode: 0o644,
    });
    expect(opencodeSupportsStandalone(nonExec, env)).toBe(false);
    // chmod keeps mtime and size, so a cached spawn failure would mask this recovery.
    fs.chmodSync(nonExec, 0o755);
    expect(opencodeSupportsStandalone(nonExec, env)).toBe(true);

    const flag = path.join(stateDir, "slow.flag");
    const slow = path.join(binDir, "opencode-timeout");
    fs.writeFileSync(
      slow,
      [
        "#!/bin/sh",
        `if [ -f "${flag}" ]; then exec sleep 5; fi`,
        'echo "--standalone"',
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    fs.writeFileSync(flag, "1", "utf8");
    expect(opencodeSupportsStandalone(slow, env)).toBe(false);
    // The binary is unchanged; only the external flag changed, so the timeout result must not be cached.
    fs.rmSync(flag);
    expect(opencodeSupportsStandalone(slow, env)).toBe(true);
  });

  test("omp and pi custom harnessArgs keep working and unknown harnesses get no extension", () => {
    const stateDir = makeTempDir("clip-adapt-ext-custom-");
    const pluginPaths = ensureHarnessPlugins(stateDir);
    writeUserConfig(stateDir, {
      harness: "omp",
      harnessArgs: ["--session-id", "{sessionUuid}", "{workspace}"],
    });
    const omp = resolvePtyHarnessCommand({
      harnessId: "omp",
      stateDir,
      shellEnv: baseEnv,
      taskId: "task-omp-custom",
      cwd: "/tmp/repo",
      initialPrompt: "hi",
    });
    expect(omp.command).toEqual([
      "omp",
      "--session-id",
      taskIdToUuid("task-omp-custom"),
      "/tmp/repo",
      "-e",
      pluginPaths.ompExtensionPath,
      "--",
      "hi",
    ]);

    writeUserConfig(stateDir, {
      harness: "pi",
      harnessArgs: ["--session-id", "{sessionId}", "{workspace}"],
    });
    const pi = resolvePtyHarnessCommand({
      harnessId: "pi",
      stateDir,
      shellEnv: baseEnv,
      taskId: "task-pi-custom",
      cwd: "/tmp/repo",
      initialPrompt: "hi",
    });
    expect(pi.command).toEqual([
      "pi",
      "--session-id",
      keyToSessionId("task-pi-custom"),
      "/tmp/repo",
      "-e",
      pluginPaths.piExtensionPath,
      "--",
      "hi",
    ]);

    writeUserConfig(stateDir, {
      harness: "custom-bot",
      harnessArgs: ["--x", "{taskId}"],
    });
    const custom = resolvePtyHarnessCommand({
      stateDir,
      shellEnv: baseEnv,
      taskId: "task-custom-noext",
      cwd: "/tmp/repo",
      initialPrompt: "hi",
    });
    expect(custom.command).toEqual(["custom-bot", "--x", "task-custom-noext", "hi"]);
  });

  test("omp and pi pass -e after wrapper args and before the prompt separator", () => {
    const stateDir = makeTempDir("clip-adapt-ext-wrapper-");
    const pluginPaths = ensureHarnessPlugins(stateDir);

    writeUserConfig(stateDir, {
      harness: "omp",
      harnessCommand: "npx",
      harnessArgs: ["-y", "@example/omp", "--session-id", "{sessionUuid}", "{workspace}"],
    });
    const npxOmp = resolvePtyHarnessCommand({
      harnessId: "omp",
      stateDir,
      shellEnv: baseEnv,
      taskId: "task-omp-npx",
      cwd: "/tmp/repo",
      initialPrompt: "hi",
    });
    expect(npxOmp.command).toEqual([
      "npx",
      "-y",
      "@example/omp",
      "--session-id",
      taskIdToUuid("task-omp-npx"),
      "/tmp/repo",
      "-e",
      pluginPaths.ompExtensionPath,
      "--",
      "hi",
    ]);

    writeUserConfig(stateDir, {
      harness: "omp",
      harnessCommand: "mise",
      harnessArgs: ["exec", "--", "omp", "--session-id", "{sessionUuid}", "{workspace}"],
    });
    const miseOmp = resolvePtyHarnessCommand({
      harnessId: "omp",
      stateDir,
      shellEnv: baseEnv,
      taskId: "task-omp-mise",
      cwd: "/tmp/repo",
      initialPrompt: "hi",
    });
    expect(miseOmp.command).toEqual([
      "mise",
      "exec",
      "--",
      "omp",
      "--session-id",
      taskIdToUuid("task-omp-mise"),
      "/tmp/repo",
      "-e",
      pluginPaths.ompExtensionPath,
      "--",
      "hi",
    ]);

    writeUserConfig(stateDir, {
      harness: "pi",
      harnessCommand: "npx",
      harnessArgs: ["-y", "@example/pi", "--"],
    });
    const trailing = resolvePtyHarnessCommand({
      harnessId: "pi",
      stateDir,
      shellEnv: baseEnv,
      taskId: "task-pi-trailing",
      cwd: "/tmp/repo",
      initialPrompt: "hi",
    });
    expect(trailing.command).toEqual([
      "npx",
      "-y",
      "@example/pi",
      "--",
      "-e",
      pluginPaths.piExtensionPath,
      "--",
      "hi",
    ]);
  });

  test("opencode with custom harnessArgs still passes --prompt with contextFile and ses_ sessionId", () => {
    const stateDir = makeTempDir("clip-adapt-oc-custom-");
    writeUserConfig(stateDir, {
      harness: "opencode",
      harnessArgs: ["--session", "{sessionId}", "--model", "anthropic/claude-sonnet", "{workspace}"],
    });

    const taskId = "task-oc-custom";
    const resolved = resolvePtyHarnessCommand({
      harnessId: "opencode",
      stateDir,
      shellEnv: baseEnv,
      taskId,
      cwd: "/tmp/oc-repo",
      contextFile: "/tmp/oc-context.md",
      initialPrompt: "summarize diff",
      opencodeStandalone: false,
    });

    expect(resolved.harnessId).toBe("opencode");
    expect(resolved.command).toEqual([
      "opencode",
      "--session",
      taskIdToOpenCodeSessionId(taskId),
      "--model",
      "anthropic/claude-sonnet",
      "/tmp/oc-repo",
      "--prompt",
      "summarize diff\n\n(Page context: /tmp/oc-context.md)",
    ]);
  });

  test("resolves custom binary and substituted args from config.json", () => {
    const stateDir = makeTempDir("clip-adapt-custom-");
    writeUserConfig(stateDir, {
      harness: "custom-bot",
      harnessCommand: "/usr/local/bin/my-bot",
      harnessArgs: [
        "--id",
        "{sessionId}",
        "--uuid",
        "{sessionUuid}",
        "--dir",
        "{workspace}",
        "--prompt-file",
        "{promptFile}",
        "--ctx",
        "{contextFile}",
        "--task",
        "{taskId}",
      ],
    });

    const resolved = resolvePtyHarnessCommand({
      stateDir,
      shellEnv: baseEnv,
      taskId: "task-custom-1",
      cwd: "/tmp/work",
      promptFile: "/tmp/p.txt",
      contextFile: "/tmp/c.md",
      initialPrompt: "hello bot",
    });

    expect(resolved.harnessId).toBe("custom-bot");
    expect(resolved.command).toEqual([
      "/usr/local/bin/my-bot",
      "--id",
      keyToSessionId("task-custom-1"),
      "--uuid",
      taskIdToUuid("task-custom-1"),
      "--dir",
      "/tmp/work",
      "--prompt-file",
      "/tmp/p.txt",
      "--ctx",
      "/tmp/c.md",
      "--task",
      "task-custom-1",
      "hello bot",
    ]);
  });
});

describe("PtyManager smart repo & context binding", () => {
  test("GitHub PR URL opens a PR worktree and ignores cached msg.cwd; live reattach runs no git", async () => {
    const stateDir = makeTempDir("clip-pty-repo-state-");
    const root = makeTempDir("clip-pty-roots-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    const realGit = Bun.which("git");
    if (!realGit) throw new Error("git not found in PATH");
    const wrapperDir = path.join(root, "git-wrapper");
    fs.mkdirSync(wrapperDir, { recursive: true });
    const gitLog = path.join(root, "git-calls.log");
    fs.writeFileSync(
      path.join(wrapperDir, "git"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${JSON.stringify(gitLog)}`,
        `exec ${JSON.stringify(realGit)} "$@"`,
      ].join("\n"),
      { mode: 0o755 },
    );
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 200,
      shellEnv: { PATH: `${wrapperDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
    });
    managers.push(manager);

    const taskId = "task-gh-pr-42";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const expectedWt = prWorktreePath(artifactDirId("gh:acme/demo-repo#42"), stateDir);
    const client = new MessageCollector();
    await manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url,
      title: "Fix race condition",
      cwd: repo.repoDir,
    });

    const status = await client.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
    );
    if (status.type !== "pty_status") throw new Error("unreachable");
    expect(fs.realpathSync(status.cwd!)).toBe(fs.realpathSync(expectedWt));
    expect(fs.realpathSync(status.repoRoot!)).toBe(fs.realpathSync(repo.repoDir));
    expect(fs.realpathSync(status.cwd!)).not.toBe(fs.realpathSync(repo.repoDir));

    await client.waitForOutput(taskId, expectedWt);
    // Neither the primary checkout nor the worktree gets a context.md.
    expect(fs.existsSync(path.join(repo.repoDir, "context.md"))).toBe(false);
    expect(fs.existsSync(path.join(expectedWt, "context.md"))).toBe(false);
    expect(fs.readFileSync(gitLog, "utf8").length).toBeGreaterThan(0);

    // Break the remote: reattaching to the live session must not run git.
    git(repo.repoDir, ["remote", "set-url", "origin", path.join(root, "missing-remote.git")]);
    const originalPath = process.env.PATH;
    process.env.PATH = `${wrapperDir}:${originalPath ?? "/usr/bin:/bin"}`;
    try {
      fs.writeFileSync(gitLog, "");
      const second = new MessageCollector();
      await manager.attach(second.sink, {
        taskId,
        cols: 80,
        rows: 24,
        url,
        title: "Fix race condition",
        cwd: repo.repoDir,
      });
      const reattached = await second.waitFor(
        (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
      );
      if (reattached.type !== "pty_status") throw new Error("unreachable");
      expect(fs.realpathSync(reattached.cwd!)).toBe(fs.realpathSync(expectedWt));
      expect(fs.readFileSync(gitLog, "utf8")).toBe("");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  test("slug-colliding unscoped PR keys open separate worktrees with their own ids", async () => {
    const stateDir = makeTempDir("clip-pty-collide-state-");
    const root = makeTempDir("clip-pty-collide-roots-");
    const repoA = setupPrRepo(path.join(root, "a"));
    const repoB = setupPrRepo(path.join(root, "b"));
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: "test-sh",
        harnessCommand: "/bin/sh",
        harnessArgs: ["-c", 'printf "WID:%s\\n" "$CLIP_WORKTREE_ID"; sleep 10'],
        repoRoots: [path.join(root, "a"), path.join(root, "b")],
        repoOverrides: {
          "acme/web-app": repoA.repoDir,
          "acme-web/app": repoB.repoDir,
        },
      }),
      "utf8",
    );
    const manager = makePrManager(stateDir);
    const keyA = "gh:acme/web-app#42";
    const keyB = "gh:acme-web/app#42";
    expect(artifactDirId(keyA)).toBe(artifactDirId(keyB));
    const expectedA = prWorktreePath(artifactDirId(keyA), stateDir);
    const expectedB = prWorktreePath(privateDirId(keyB), stateDir);
    const commonOf = (dir: string): string => {
      const raw = git(dir, ["rev-parse", "--git-common-dir"]);
      return fs.realpathSync(path.isAbsolute(raw) ? raw : path.resolve(dir, raw));
    };

    const taskA = "task-collide-a";
    const clientA = new MessageCollector();
    await manager.attach(clientA.sink, {
      taskId: taskA,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme/web-app/pull/42",
      title: "Collide A",
      cwd: repoA.repoDir,
    });
    const statusA = await clientA.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskA && m.state === "running",
    );
    if (statusA.type !== "pty_status") throw new Error("unreachable");
    expect(fs.realpathSync(statusA.cwd!)).toBe(fs.realpathSync(expectedA));
    await clientA.waitForOutput(taskA, `WID:${path.basename(expectedA)}`);

    const taskB = "task-collide-b";
    const clientB = new MessageCollector();
    await manager.attach(clientB.sink, {
      taskId: taskB,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme-web/app/pull/42",
      title: "Collide B",
      cwd: repoB.repoDir,
    });
    const statusB = await clientB.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskB && m.state === "running",
    );
    if (statusB.type !== "pty_status") throw new Error("unreachable");
    expect(fs.realpathSync(statusB.cwd!)).toBe(fs.realpathSync(expectedB));
    expect(fs.realpathSync(statusB.cwd!)).not.toBe(fs.realpathSync(expectedA));
    expect(commonOf(statusB.cwd!)).toBe(commonOf(repoB.repoDir));
    await clientB.waitForOutput(taskB, `WID:${path.basename(expectedB)}`);
  });

  test("PR session exports CLIP_* worktree env and clip pr worktree resolves the same worktree", async () => {
    const stateDir = makeTempDir("clip-pty-pr-env-");
    const root = makeTempDir("clip-pty-pr-env-root-");
    const repo = setupPrRepo(root);
    ensureCliLauncher(stateDir);
    writePrConfig(
      stateDir,
      repo,
      'echo "ENV:$CLIP_ARTIFACT_KEY|$CLIP_WORKTREE_ID|$CLIP_WORKTREE_PATH|$CLIP_REPO_ROOT|$CLIP_PR_HOST|$CLIP_PR_OWNER|$CLIP_PR_REPO|$CLIP_PR_NUMBER|$CLIP_PR_BRANCH|AID:${CLIP_ARTIFACT_ID:-unset}"; clip pr worktree status; sleep 10',
    );
    const manager = makePrManager(stateDir);

    const taskId = "task-gh-pr-env";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const key = "gh:acme/demo-repo#42";
    const expectedWt = prWorktreePath(artifactDirId(key), stateDir);
    const client = new MessageCollector();
    await manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url,
      title: "Fix race condition",
    });

    await client.waitForOutput(
      taskId,
      `ENV:${key}|${artifactDirId(key)}|${expectedWt}|${repo.repoDir}|github.com|acme|demo-repo|42|feature|AID:unset`,
      8000,
    );
    await client.waitForOutput(taskId, `path:   ${expectedWt}`, 8000);
    await client.waitForOutput(taskId, "branch: feature", 8000);
  });

  test("SessionManager attach serializes concurrent attaches and can be canceled by kill", async () => {
    const stateDir = makeTempDir("clip-session-attach-state-");
    const startLog = path.join(stateDir, "starts.log");
    const scriptPath = path.join(stateDir, "session-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        `printf 'START\\n' >> ${JSON.stringify(startLog)}`,
        "echo READY",
        "while IFS= read -r line; do echo \"GOT:$line\"; done",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    const manager = new SessionManager(
      stateDir,
      {
        id: "test-sh",
        name: "test-sh",
        label: "Test shell",
        command: "/bin/sh",
        args: [scriptPath],
      },
      { testOnlyUnrestricted: true },
    );
    const key = "gh:acme/demo-repo#77";
    try {
      const first = new MessageCollector();
      const second = new MessageCollector();
      await Promise.all([
        manager.attach(first.sink, { key, cols: 80, rows: 24, cwd: stateDir }),
        manager.attach(second.sink, { key, cols: 80, rows: 24, cwd: stateDir }),
      ]);
      const firstAttached = await first.waitFor((m) => m.type === "attached");
      const secondAttached = await second.waitFor((m) => m.type === "attached");
      expect(firstAttached.type === "attached" && firstAttached.reattached).toBe(false);
      expect(secondAttached.type === "attached" && secondAttached.reattached).toBe(true);
      await waitForFile(startLog);
      await Bun.sleep(100);
      expect(fs.readFileSync(startLog, "utf8").trim().split("\n")).toHaveLength(1);
      expect(manager.list().filter((session) => session.key === key)).toHaveLength(1);

      const canceled = manager.attach(new MessageCollector().sink, {
        key: "gh:acme/demo-repo#78",
        cols: 80,
        rows: 24,
        cwd: stateDir,
      });
      manager.kill("gh:acme/demo-repo#78");
      await canceled;
      await Bun.sleep(100);
      expect(fs.readFileSync(startLog, "utf8").trim().split("\n")).toHaveLength(1);
      expect(manager.list().filter((session) => session.key === "gh:acme/demo-repo#78")).toHaveLength(0);
    } finally {
      await manager.shutdownAll();
    }
  });

  test("PR worktree uses the task scopedKey so it matches the side panel", async () => {
    const stateDir = makeTempDir("clip-pty-pr-scoped-");
    const root = makeTempDir("clip-pty-pr-scoped-root-");
    const repo = setupPrRepo(root);
    const url = "https://github.com/acme/demo-repo/pull/42";
    const scopedKey = "p=Work|gh:acme/demo-repo#42";
    const expectedWt = prWorktreePath(artifactDirId(scopedKey), stateDir);
    writePrConfig(
      stateDir,
      repo,
      'echo "SCOPED:$CLIP_ARTIFACT_KEY|$CLIP_WORKTREE_ID|$CLIP_WORKTREE_PATH"; sleep 10',
    );
    let marked: { cwd: string; repoRoot?: string } | undefined;
    const runtime = {
      getTaskSnapshot: (taskId: string) => ({
        task: {
          taskId,
          scopedKey,
          repoRoot: repo.repoDir,
          label: "demo-repo#42",
          returnUrl: url,
        },
        snapshot: {
          artifact: { key: "gh:acme/demo-repo#42", scopedKey, kind: "github-pr", label: "demo-repo#42" },
          url,
          title: "Fix race condition",
          coverage: "url-only",
          accessState: "authorized",
          capturedAt: Date.now(),
        },
      }),
      markPtySession: (_taskId: string, info: { cwd: string; repoRoot?: string }) => {
        marked = info;
      },
      store: { getTask: () => undefined },
      ptyBinding: () => undefined,
    } as unknown as TaskRuntime;
    const manager = makePrManager(stateDir, runtime);

    const taskId = "task-gh-pr-scoped";
    const client = new MessageCollector();
    await manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url,
      title: "Fix race condition",
      cwd: repo.repoDir,
    });

    await client.waitForOutput(
      taskId,
      `SCOPED:${scopedKey}|${artifactDirId(scopedKey)}|${expectedWt}`,
      8000,
    );
    const status = await client.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
    );
    if (status.type !== "pty_status") throw new Error("unreachable");
    expect(fs.realpathSync(status.cwd!)).toBe(fs.realpathSync(expectedWt));
    expect(marked?.cwd && fs.realpathSync(marked.cwd)).toBe(fs.realpathSync(expectedWt));
    expect(marked?.repoRoot && fs.realpathSync(marked.repoRoot)).toBe(fs.realpathSync(repo.repoDir));
  });

  test("non-repo URL spawns in workspace dir and writes context.md with URL, title, and clipboard", async () => {
    const stateDir = makeTempDir("clip-pty-ws-state-");
    writeUserConfig(stateDir, {
      harness: "test-sh",
      harnessCommand: "/bin/sh",
      harnessArgs: ["-c", "pwd; sleep 5"],
      repoRoots: [makeTempDir("clip-empty-roots-")],
    });

    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 200,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);

    const taskId = "task-jira-eng-123";
    const client = new MessageCollector();
    await manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url: "https://acme.atlassian.net/browse/ENG-123",
      title: "ENG-123: Investigate latency spike",
      clipboardText: "p99 latency jumped from 40ms to 420ms",
    });

    const status = await client.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
    );
    if (status.type !== "pty_status") throw new Error("unreachable");
    const expectedWs = workspaceDir(keyToSessionId(taskId), stateDir);
    expect(status.cwd).toBe(expectedWs);
    expect(status.repoRoot).toBeUndefined();

    const contextPath = path.join(expectedWs, "context.md");
    expect(fs.existsSync(contextPath)).toBe(true);
    const contextBody = fs.readFileSync(contextPath, "utf8");
    expect(contextBody).toContain("https://acme.atlassian.net/browse/ENG-123");
    expect(contextBody).toContain("ENG-123: Investigate latency spike");
    expect(contextBody).toContain("p99 latency jumped from 40ms to 420ms");
  });

  test("reopening a clean PR worktree fast-forwards it to the new PR head", async () => {
    const stateDir = makeTempDir("clip-pty-pr-ff-");
    const root = makeTempDir("clip-pty-pr-ff-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    const manager = makePrManager(stateDir);
    const taskId = "task-pr-ff";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const expectedWt = prWorktreePath(artifactDirId("gh:acme/demo-repo#42"), stateDir);

    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24, url, title: "Fix race condition" });
    await c1.waitFor((m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running");
    expect(git(expectedWt, ["rev-parse", "HEAD"])).toBe(repo.prSha);
    manager.kill(taskId);

    const nextSha = advancePr(repo, "export const v = 3;\n");
    const c2 = new MessageCollector();
    await manager.attach(c2.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url,
      title: "Fix race condition",
      cwd: repo.repoDir,
    });
    const status = await c2.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
    );
    if (status.type !== "pty_status") throw new Error("unreachable");
    expect(fs.realpathSync(status.cwd!)).toBe(fs.realpathSync(expectedWt));
    expect(git(expectedWt, ["rev-parse", "HEAD"])).toBe(nextSha);
  });

  test("reopening a dirty PR worktree leaves it untouched and notes it in context.md", async () => {
    const stateDir = makeTempDir("clip-pty-pr-dirty-");
    const root = makeTempDir("clip-pty-pr-dirty-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    const manager = makePrManager(stateDir);
    const taskId = "task-pr-dirty";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const expectedWt = prWorktreePath(artifactDirId("gh:acme/demo-repo#42"), stateDir);

    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24, url, title: "Fix race condition" });
    await c1.waitFor((m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running");
    manager.kill(taskId);

    const dirtyContent = "local uncommitted work\n";
    fs.writeFileSync(path.join(expectedWt, "app.ts"), dirtyContent);
    advancePr(repo, "export const v = 3;\n");

    const c2 = new MessageCollector();
    await manager.attach(c2.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url,
      title: "Fix race condition",
      cwd: repo.repoDir,
    });
    await c2.waitFor((m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running");
    expect(git(expectedWt, ["rev-parse", "HEAD"])).toBe(repo.prSha);
    expect(fs.readFileSync(path.join(expectedWt, "app.ts"), "utf8")).toBe(dirtyContent);
    const context = fs.readFileSync(contextMarkdownPath(keyToSessionId(taskId), stateDir), "utf8");
    expect(context).toContain("not at the PR head");
  });

  test("reopening an ahead PR worktree leaves local commits untouched and notes it in context.md", async () => {
    const stateDir = makeTempDir("clip-pty-pr-ahead-");
    const root = makeTempDir("clip-pty-pr-ahead-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    const manager = makePrManager(stateDir);
    const taskId = "task-pr-ahead";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const expectedWt = prWorktreePath(artifactDirId("gh:acme/demo-repo#42"), stateDir);

    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24, url, title: "Fix race condition" });
    await c1.waitFor((m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running");
    manager.kill(taskId);

    fs.writeFileSync(path.join(expectedWt, "app.ts"), "local ahead commit\n");
    git(expectedWt, ["add", "app.ts"]);
    git(expectedWt, ["commit", "-m", "local work"]);
    const localSha = git(expectedWt, ["rev-parse", "HEAD"]);

    const c2 = new MessageCollector();
    await manager.attach(c2.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url,
      title: "Fix race condition",
      cwd: repo.repoDir,
    });
    await c2.waitFor((m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running");
    expect(git(expectedWt, ["rev-parse", "HEAD"])).toBe(localSha);
    const context = fs.readFileSync(contextMarkdownPath(keyToSessionId(taskId), stateDir), "utf8");
    expect(context).toContain("not at the PR head");
  });

  test("reopening a PR worktree reuses it with a stale note when fetch fails", async () => {
    const stateDir = makeTempDir("clip-pty-pr-stale-");
    const root = makeTempDir("clip-pty-pr-stale-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    const manager = makePrManager(stateDir);
    const taskId = "task-pr-stale";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const expectedWt = prWorktreePath(artifactDirId("gh:acme/demo-repo#42"), stateDir);

    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24, url, title: "Fix race condition" });
    await c1.waitFor((m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running");
    manager.kill(taskId);

    git(repo.repoDir, ["remote", "set-url", "origin", path.join(root, "missing-remote.git")]);
    const c2 = new MessageCollector();
    await manager.attach(c2.sink, { taskId, cols: 80, rows: 24, url, title: "Fix race condition" });
    const status = await c2.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
    );
    if (status.type !== "pty_status") throw new Error("unreachable");
    expect(fs.realpathSync(status.cwd!)).toBe(fs.realpathSync(expectedWt));
    const context = fs.readFileSync(contextMarkdownPath(keyToSessionId(taskId), stateDir), "utf8");
    expect(context).toContain("may be stale");
  });

  test("PR attach opens the primary checkout with a warning when the PR head cannot be fetched and no worktree exists", async () => {
    const stateDir = makeTempDir("clip-pty-pr-fetch-fail-");
    const root = makeTempDir("clip-pty-pr-fetch-fail-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    git(repo.bareRemote, ["update-ref", "-d", "refs/pull/42/head"]);
    const manager = makePrManager(stateDir);
    const taskId = "task-pr-fetch-fail";
    const client = new MessageCollector();

    await manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme/demo-repo/pull/42",
      title: "Fix race condition",
      cwd: repo.repoDir,
    });
    const status = await client.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
    );
    if (status.type !== "pty_status") throw new Error("unreachable");
    expect(fs.realpathSync(status.cwd!)).toBe(fs.realpathSync(repo.repoDir));
    const context = fs.readFileSync(contextMarkdownPath(keyToSessionId(taskId), stateDir), "utf8");
    expect(context).toContain("Could not fetch PR #42 head");
    expect(context).toContain("primary checkout");
    expect(
      fs.existsSync(prWorktreePath(artifactDirId("gh:acme/demo-repo#42"), stateDir)),
    ).toBe(false);
    expect(manager.hasSession(taskId)).toBe(true);
  });

  test("PR attach fetches from the remote whose URL matches the PR repo in a fork checkout", async () => {
    const stateDir = makeTempDir("clip-pty-pr-upstream-");
    const root = makeTempDir("clip-pty-pr-upstream-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    const forkBare = path.join(root, "fork.git");
    fs.mkdirSync(forkBare, { recursive: true });
    git(forkBare, ["init", "--bare"]);
    git(forkBare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    git(repo.repoDir, ["remote", "set-url", "origin", forkBare]);
    git(repo.repoDir, ["push", "origin", "main"]);
    git(repo.repoDir, ["push", "origin", "main:refs/pull/42/head"]);
    const canonicalUrl = "https://github.com/acme/demo-repo.git";
    git(repo.repoDir, ["remote", "add", "upstream", canonicalUrl]);
    git(repo.repoDir, ["config", `url.${repo.bareRemote}.insteadOf`, canonicalUrl]);
    const manager = makePrManager(stateDir);
    const taskId = "task-pr-upstream";
    const client = new MessageCollector();

    await manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme/demo-repo/pull/42",
      title: "Fix race condition",
      cwd: repo.repoDir,
    });
    await client.waitFor((m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running");
    const expectedWt = prWorktreePath(artifactDirId("gh:acme/demo-repo#42"), stateDir);
    expect(git(expectedWt, ["rev-parse", "HEAD"])).toBe(repo.prSha);
    expect(git(expectedWt, ["branch", "--show-current"])).toBe("feature");
  });

  test("PR worktree git commands receive the resolved shell env", async () => {
    const stateDir = makeTempDir("clip-pty-pr-env-");
    const root = makeTempDir("clip-pty-pr-env-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    const realGit = Bun.which("git");
    if (!realGit) throw new Error("git not found");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const envLog = path.join(root, "ssh-auth-sock.txt");
    fs.writeFileSync(
      path.join(binDir, "git"),
      [
        "#!/bin/sh",
        'if [ "$#" -ge 3 ] && [ "$1" = "-C" ] && [ "$3" = "ls-remote" ]; then',
        `  printf '%s' "$SSH_AUTH_SOCK" > ${JSON.stringify(envLog)}`,
        "fi",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousSock = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = "/tmp/inherited-wrong.sock";
    try {
      const manager = new PtyManager({
        modelLaunch: { testOnlyUnrestricted: true },
        stateDir,
        idleTimeoutMs: 200,
        shellEnv: {
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          SSH_AUTH_SOCK: "/tmp/resolved-shell.sock",
          HOME: process.env.HOME ?? "",
        },
      });
      managers.push(manager);
      const taskId = "task-pr-env";
      const client = new MessageCollector();
      await manager.attach(client.sink, {
        taskId,
        cols: 80,
        rows: 24,
        url: "https://github.com/acme/demo-repo/pull/42",
        title: "Fix race condition",
      });
      await client.waitFor(
        (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "running",
      );
      expect(fs.readFileSync(envLog, "utf8")).toBe("/tmp/resolved-shell.sock");
    } finally {
      if (previousSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = previousSock;
    }
  });

  test("PR attach preparation is async, deduplicates reattach, and keeps the event loop running against a hung remote", async () => {
    const stateDir = makeTempDir("clip-pty-pending-dedup-state-");
    const root = makeTempDir("clip-pty-pending-dedup-root-");
    const repo = setupPrRepo(root);
    const startLog = path.join(root, "harness-starts.log");
    writePrConfig(
      stateDir,
      repo,
      `printf 'START\\n' >> ${JSON.stringify(startLog)}; echo READY_PENDING; while IFS= read -r line; do echo "GOT:$line"; done`,
    );
    const wrapper = makeGatedFetchWrapper(root);
    const manager = makeGatedPrManager(stateDir, wrapper.wrapperDir);
    const taskId = "task-pr-pending-dedup";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const first = new MessageCollector();
    const second = new MessageCollector();
    let settled = 0;
    const firstAttach = manager
      .attach(first.sink, { taskId, cols: 80, rows: 24, url, title: "Fix race condition" })
      .then(() => {
        settled += 1;
      });
    await waitForFile(wrapper.startedFile);

    // A real timer tick is the assertion that the hung git child does not block the daemon loop;
    // fake timers would never exercise the loop.
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 50);
    await tick.promise;
    expect(settled).toBe(0);
    expect(manager.hasSession(taskId)).toBe(false);

    const secondAttach = manager
      .attach(second.sink, { taskId, cols: 80, rows: 24, url, title: "Fix race condition" })
      .then(() => {
        settled += 1;
      });
    expect(settled).toBe(0);
    expect(manager.hasSession(taskId)).toBe(false);

    fs.writeFileSync(wrapper.releaseFile, "go");
    await Promise.all([firstAttach, secondAttach]);
    await first.waitForOutput(taskId, "READY_PENDING");
    await second.waitForOutput(taskId, "READY_PENDING");
    expect(settled).toBe(2);
    expect(fs.readFileSync(wrapper.fetchLog, "utf8").trim().split("\n")).toHaveLength(1);
    expect(fs.readFileSync(startLog, "utf8").trim().split("\n")).toHaveLength(1);
    expect(manager.list().filter((session) => session.taskId === taskId)).toHaveLength(1);
    await waitForProcessExit(Number(fs.readFileSync(wrapper.pidFile, "utf8").trim()));
  });

  test("kill cancels pending PR worktree preparation", async () => {
    const stateDir = makeTempDir("clip-pty-pending-kill-state-");
    const root = makeTempDir("clip-pty-pending-kill-root-");
    const repo = setupPrRepo(root);
    const startLog = path.join(root, "harness-starts.log");
    writePrConfig(
      stateDir,
      repo,
      `printf 'START\\n' >> ${JSON.stringify(startLog)}; echo READY; while IFS= read -r line; do :; done`,
    );
    const wrapper = makeGatedFetchWrapper(root);
    const manager = makeGatedPrManager(stateDir, wrapper.wrapperDir);
    const taskId = "task-pr-pending-kill";
    const client = new MessageCollector();
    const attach = manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme/demo-repo/pull/42",
      title: "Fix race condition",
    });
    await waitForFile(wrapper.startedFile);
    const pid = Number(fs.readFileSync(wrapper.pidFile, "utf8").trim());

    manager.kill(taskId);
    await attach;
    expect(manager.hasSession(taskId)).toBe(false);
    expect(manager.list()).toHaveLength(0);
    expect(fs.existsSync(startLog)).toBe(false);

    fs.writeFileSync(wrapper.releaseFile, "go");
    await waitForProcessExit(pid);
    await drainEventLoop();
    expect(fs.existsSync(startLog)).toBe(false);
    expect(manager.hasSession(taskId)).toBe(false);
  });

  test("revocation cancels pending PR worktree preparation", async () => {
    const stateDir = makeTempDir("clip-pty-pending-revoke-state-");
    const root = makeTempDir("clip-pty-pending-revoke-root-");
    const repo = setupPrRepo(root);
    const startLog = path.join(root, "harness-starts.log");
    writePrConfig(
      stateDir,
      repo,
      `printf 'START\\n' >> ${JSON.stringify(startLog)}; echo READY; while IFS= read -r line; do :; done`,
    );
    const wrapper = makeGatedFetchWrapper(root);
    const manager = makeGatedPrManager(stateDir, wrapper.wrapperDir);
    const taskId = "task-pr-pending-revoke";
    const url = "https://github.com/acme/demo-repo/pull/42";
    const client = new MessageCollector();
    const attach = manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url,
      title: "Fix race condition",
    });
    await waitForFile(wrapper.startedFile);
    const pid = Number(fs.readFileSync(wrapper.pidFile, "utf8").trim());

    manager.closeRevoked(url);
    await attach;
    expect(manager.hasSession(taskId)).toBe(false);
    expect(fs.existsSync(startLog)).toBe(false);

    fs.writeFileSync(wrapper.releaseFile, "go");
    await waitForProcessExit(pid);
    await drainEventLoop();
    expect(fs.existsSync(startLog)).toBe(false);
  });

  test("shutdown cancels pending PR worktree preparation", async () => {
    const stateDir = makeTempDir("clip-pty-pending-shutdown-state-");
    const root = makeTempDir("clip-pty-pending-shutdown-root-");
    const repo = setupPrRepo(root);
    const startLog = path.join(root, "harness-starts.log");
    writePrConfig(
      stateDir,
      repo,
      `printf 'START\\n' >> ${JSON.stringify(startLog)}; echo READY; while IFS= read -r line; do :; done`,
    );
    const wrapper = makeGatedFetchWrapper(root);
    const manager = makeGatedPrManager(stateDir, wrapper.wrapperDir);
    const taskId = "task-pr-pending-shutdown";
    const client = new MessageCollector();
    const attach = manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme/demo-repo/pull/42",
      title: "Fix race condition",
    });
    await waitForFile(wrapper.startedFile);
    const pid = Number(fs.readFileSync(wrapper.pidFile, "utf8").trim());

    manager.closeAll();
    await attach;
    expect(manager.hasSession(taskId)).toBe(false);
    expect(fs.existsSync(startLog)).toBe(false);

    fs.writeFileSync(wrapper.releaseFile, "go");
    await waitForProcessExit(pid);
    await drainEventLoop();
    expect(fs.existsSync(startLog)).toBe(false);
  });

  test("detaching during pending PR preparation keeps a session whose attach carried a prompt", async () => {
    const stateDir = makeTempDir("clip-pty-pending-prompt-state-");
    const root = makeTempDir("clip-pty-pending-prompt-root-");
    const repo = setupPrRepo(root);
    const startLog = path.join(root, "harness-starts.log");
    const promptLog = path.join(root, "harness-prompt.log");
    writePrConfig(
      stateDir,
      repo,
      `printf 'START\\n' >> ${JSON.stringify(startLog)}; printf '%s' "$0" >> ${JSON.stringify(promptLog)}; echo READY_PROMPT; while IFS= read -r line; do echo "GOT:$line"; done`,
    );
    const wrapper = makeGatedFetchWrapper(root);
    const manager = makeGatedPrManager(stateDir, wrapper.wrapperDir);
    const taskId = "task-pr-pending-prompt";
    const client = new MessageCollector();
    const attach = manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme/demo-repo/pull/42",
      title: "Fix race condition",
      prompt: "keep-this-prompt",
    });
    await waitForFile(wrapper.startedFile);
    const pid = Number(fs.readFileSync(wrapper.pidFile, "utf8").trim());

    manager.detach(client.sink, taskId);
    fs.writeFileSync(wrapper.releaseFile, "go");
    await attach;
    await waitForFile(startLog);
    await waitForFile(promptLog);
    expect(fs.readFileSync(promptLog, "utf8")).toBe("keep-this-prompt");
    const session = manager.list().find((info) => info.taskId === taskId);
    expect(session?.state).toBe("running");
    await waitForProcessExit(pid);
  });

  test("resize and input during pending PR preparation apply once the session spawns", async () => {
    const stateDir = makeTempDir("clip-pty-pending-input-state-");
    const root = makeTempDir("clip-pty-pending-input-root-");
    const repo = setupPrRepo(root);
    const sizeLog = path.join(root, "pty-size.log");
    writePrConfig(
      stateDir,
      repo,
      `stty size > ${JSON.stringify(sizeLog)}; echo READY_INPUT; while IFS= read -r line; do echo "GOT:$line"; done`,
    );
    const wrapper = makeGatedFetchWrapper(root);
    const manager = makeGatedPrManager(stateDir, wrapper.wrapperDir);
    const taskId = "task-pr-pending-input";
    const client = new MessageCollector();
    const attach = manager.attach(client.sink, {
      taskId,
      cols: 80,
      rows: 24,
      url: "https://github.com/acme/demo-repo/pull/42",
      title: "Fix race condition",
    });
    await waitForFile(wrapper.startedFile);
    const pid = Number(fs.readFileSync(wrapper.pidFile, "utf8").trim());

    manager.resize(taskId, 120, 40);
    expect(manager.input(taskId, "queued-input\r").ok).toBe(true);
    fs.writeFileSync(wrapper.releaseFile, "go");
    await attach;
    await client.waitForOutput(taskId, "GOT:queued-input");
    expect(fs.readFileSync(sizeLog, "utf8").trim()).toBe("40 120");
    await waitForProcessExit(pid);
  });
});

describe("PtyManager PTY lifecycle", () => {
  test("attach, UTF-8 & base64 input, resize, detach/reattach replay, idle transition, and kill", async () => {
    const stateDir = makeTempDir("clip-pty-life-");
    const scriptPath = path.join(stateDir, "echo-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        "echo READY_BANNER",
        "while IFS= read -r line; do",
        '  echo "ECHO:$line"',
        "done",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    writeUserConfig(stateDir, {
      harness: "echo-harness",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath],
    });

    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 180,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);

    const taskId = "task-lifecycle-1";
    const c1 = new MessageCollector();
    const unsub = manager.subscribe(c1.sink);

    await manager.attach(c1.sink, {
      taskId,
      cols: 80,
      rows: 24,
      title: "Lifecycle test",
    });

    await c1.waitForOutput(taskId, "READY_BANNER");
    expect(manager.hasSession(taskId)).toBe(true);

    // Send UTF-8 input.
    const r1 = manager.input(taskId, "hello-utf8\r");
    expect(r1.ok).toBe(true);
    await c1.waitForOutput(taskId, "ECHO:hello-utf8");

    // Send base64 input.
    const b64 = Buffer.from("hello-b64\r", "utf8").toString("base64");
    const r2 = manager.input(taskId, b64, "base64");
    expect(r2.ok).toBe(true);
    await c1.waitForOutput(taskId, "ECHO:hello-b64");

    // Resize.
    manager.resize(taskId, 120, 40);

    // Wait for idle transition (running -> idle).
    const idleMsg = await c1.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "idle",
      2000,
    );
    expect(idleMsg.type).toBe("pty_status");

    // New output while idle transitions back to running.
    manager.input(taskId, "wake-up\r");
    await c1.waitForOutput(taskId, "ECHO:wake-up");
    const runningAgain = c1.messages
      .filter((m): m is Extract<ServerMessage, { type: "pty_status" }> => m.type === "pty_status" && m.taskId === taskId)
      .at(-1);
    expect(runningAgain?.state).toBe("running");

    // Detach c1 and reattach with a fresh client c2 -> receives replay: true scrollback.
    manager.detach(c1.sink, taskId);
    const c2 = new MessageCollector();
    await manager.attach(c2.sink, { taskId, cols: 100, rows: 30 });

    const replay = c2.replayOutputFor(taskId);
    expect(replay).toContain("READY_BANNER");
    expect(replay).toContain("ECHO:hello-utf8");
    expect(replay).toContain("ECHO:hello-b64");
    expect(replay).toContain("ECHO:wake-up");

    // Kill -> transitions to exited and broadcasts pty_sessions.
    manager.kill(taskId);
    const exitedMsg = await c1.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.state === "exited",
      2000,
    );
    expect(exitedMsg.type).toBe("pty_status");

    const sessionsMsg = await c1.waitFor((m) => m.type === "pty_sessions", 2000);
    if (sessionsMsg.type !== "pty_sessions") throw new Error("unreachable");
    expect(sessionsMsg.sessions.length).toBe(1);
    expect(sessionsMsg.sessions[0]!.taskId).toBe(taskId);
    expect(sessionsMsg.sessions[0]!.state).toBe("exited");

    unsub();
  });

  test("attach to already-live session delivers non-empty prompt after replay", async () => {
    const stateDir = makeTempDir("clip-pty-live-prompt-");
    const scriptPath = path.join(stateDir, "echo-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        "echo READY_LIVE",
        "while IFS= read -r line; do",
        '  echo "GOT:$line"',
        "done",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    writeUserConfig(stateDir, {
      harness: "echo-harness",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath],
    });

    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);

    const taskId = "task-live-prompt";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY_LIVE");

    const c2 = new MessageCollector();
    await manager.attach(c2.sink, {
      taskId,
      cols: 80,
      rows: 24,
      prompt: "late-compact-prompt",
    });

    expect(c2.replayOutputFor(taskId)).toContain("READY_LIVE");
    await c2.waitForOutput(taskId, "GOT:late-compact-prompt");
  });

  test("detach or kill during in-flight attach aborts without adding sink or respawning", async () => {
    const stateDir = makeTempDir("clip-pty-race-");
    const scriptPath = path.join(stateDir, "echo-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        "echo READY_RACE",
        "while IFS= read -r line; do",
        '  echo "LINE:$line"',
        "done",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    writeUserConfig(stateDir, {
      harness: "echo-harness",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath],
    });

    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);

    const taskId = "task-race-1";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY_RACE");

    // Race 1: detach(c2, taskId) before c2's attach drain resolves.
    const c2 = new MessageCollector();
    const attachC2 = manager.attach(c2.sink, { taskId, cols: 80, rows: 24 });
    manager.detach(c2.sink, taskId);
    await attachC2;

    expect(c2.messages.length).toBe(0);
    manager.input(taskId, "after-detach\r");
    await c1.waitForOutput(taskId, "LINE:after-detach");
    expect(c2.messages.length).toBe(0);

    // Race 2: detachAll(c3) before c3's attach drain resolves.
    const c3 = new MessageCollector();
    const attachC3 = manager.attach(c3.sink, { taskId, cols: 80, rows: 24 });
    manager.detachAll(c3.sink);
    await attachC3;

    expect(c3.messages.length).toBe(0);

    // Race 3: kill(taskId) before c4's attach drain resolves -> must not attach or respawn.
    const c4 = new MessageCollector();
    const attachC4 = manager.attach(c4.sink, { taskId, cols: 80, rows: 24 });
    manager.kill(taskId);
    await attachC4;

    expect(c4.messages.length).toBe(0);
    const listed = manager.list().find((s) => s.taskId === taskId);
    expect(listed?.state).toBe("exited");
  });

  test("opencode probe is synchronous and pending attach input, resize, detach, and revocation behave", async () => {
    resetOpenCodeCapabilityCache();
    const stateDir = makeTempDir("clip-pty-oc-sync-");
    const binDir = makeTempDir("clip-pty-oc-bin-");
    const startedLog = path.join(stateDir, "started.txt");
    const helper = path.join(binDir, "opencode");
    fs.writeFileSync(
      helper,
      [
        "#!/bin/sh",
        'if [ "$1" = "--help" ]; then',
        "  sleep 0.2",
        '  echo "--standalone"',
        "  exit 0",
        "fi",
        `printf '%s\\n' "$*" > "${startedLog}"`,
        "echo READY_OC",
        "while IFS= read -r line; do",
        '  echo "OC:$line"',
        "done",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    writeUserConfig(stateDir, {
      harness: "opencode",
      repoRoots: [makeTempDir("clip-pty-oc-roots-")],
    });
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 5000,
      shellEnv: { PATH: `${binDir}:/usr/bin:/bin` },
    });
    managers.push(manager);

    // The delayed probe runs synchronously while the launch is still pending.
    const taskId = "task-oc-sync";
    const c1 = new MessageCollector();
    const attach1 = manager.attach(c1.sink, {
      taskId,
      cols: 80,
      rows: 24,
      prompt: "first prompt",
    });
    expect(manager.hasSession(taskId)).toBe(false);
    expect(manager.input(taskId, "typed-early\r")).toEqual({ ok: true });
    manager.resize(taskId, 100, 30);
    await attach1;
    expect(manager.hasSession(taskId)).toBe(true);
    await c1.waitForOutput(taskId, "OC:typed-early");
    expect(fs.readFileSync(startedLog, "utf8")).toContain("first prompt");

    // Detach during the probe must not drop the session or its prompt.
    resetOpenCodeCapabilityCache();
    const detachTaskId = "task-oc-detach";
    const c2 = new MessageCollector();
    const attach2 = manager.attach(c2.sink, {
      taskId: detachTaskId,
      cols: 80,
      rows: 24,
      prompt: "prompt-survives-detach",
    });
    manager.detach(c2.sink, detachTaskId);
    await attach2;
    expect(manager.list().find((s) => s.taskId === detachTaskId)?.state).toBe("running");
    expect(manager.input(detachTaskId, "still-alive\r")).toEqual({ ok: true });
    const c2b = new MessageCollector();
    await manager.attach(c2b.sink, { taskId: detachTaskId, cols: 80, rows: 24 });
    await c2b.waitForOutput(detachTaskId, "OC:still-alive");
    expect(fs.readFileSync(startedLog, "utf8")).toContain("prompt-survives-detach");

    // closeRevoked during the probe must still kill the session that was just spawned.
    resetOpenCodeCapabilityCache();
    const revokedTaskId = "task-oc-revoked";
    const c3 = new MessageCollector();
    const attach3 = manager.attach(c3.sink, {
      taskId: revokedTaskId,
      cols: 80,
      rows: 24,
      url: "https://acme.atlassian.net/browse/SEC-99",
      title: "SEC-99: Confidential",
    });
    manager.closeRevoked("t=acme.atlassian.net|jira:SEC-99");
    await attach3;
    expect(manager.list().find((s) => s.taskId === revokedTaskId)).toBeUndefined();
    expect(fs.existsSync(startedLog) ? fs.readFileSync(startedLog, "utf8") : "").not.toContain("SEC-99");
  });

  test("simultaneous attaches share one launch and a pending kill prevents spawning", async () => {
    const stateDir = makeTempDir("clip-pty-inflight-");
    const log = path.join(stateDir, "launches.log");
    const script = path.join(stateDir, "launch-log.sh");
    fs.writeFileSync(script, `#!/bin/sh\necho launch >> "${log}"\necho READY\nsleep 5\n`, {
      mode: 0o755,
    });
    writeUserConfig(stateDir, {
      harness: "echo-harness",
      harnessCommand: "/bin/sh",
      harnessArgs: [script],
    });
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);

    const taskId = "task-inflight-1";
    const c1 = new MessageCollector();
    const c2 = new MessageCollector();
    const a1 = manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    const a2 = manager.attach(c2.sink, { taskId, cols: 80, rows: 24 });
    await Promise.all([a1, a2]);
    await c1.waitForOutput(taskId, "READY");
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    expect(manager.list().filter((s) => s.taskId === taskId)).toHaveLength(1);

    const taskId2 = "task-inflight-kill";
    const c3 = new MessageCollector();
    const a3 = manager.attach(c3.sink, { taskId: taskId2, cols: 80, rows: 24 });
    manager.kill(taskId2);
    await a3;
    expect(manager.list().some((s) => s.taskId === taskId2)).toBe(false);
  });

  test("detaching does not cancel a pending launch carrying a prompt", async () => {
    const stateDir = makeTempDir("clip-pty-detach-");
    writeUserConfig(stateDir, {
      harness: "echo-harness",
      harnessCommand: "/bin/sh",
      harnessArgs: ["-c", "echo READY; sleep 5"],
    });
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);

    const taskId = "task-detach-prompt";
    const c1 = new MessageCollector();
    const attach = manager.attach(c1.sink, { taskId, cols: 80, rows: 24, prompt: "KEEP-ME" });
    manager.detach(c1.sink, taskId);
    await attach;
    expect(manager.list().find((s) => s.taskId === taskId)?.state).toBe("running");
  });

  test("closeRevoked kills matching overlay PTY session and deletes workspace context.md", async () => {
    const stateDir = makeTempDir("clip-pty-revoke-");
    writeUserConfig(stateDir, {
      harness: "test-sh",
      harnessCommand: "/bin/sh",
      harnessArgs: ["-c", "echo RUNNING; sleep 10"],
      repoRoots: [makeTempDir("clip-empty-roots-")],
    });

    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);

    const revokedTaskId = "task-revoke-jira";
    const keptTaskId = "task-keep-other";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, {
      taskId: revokedTaskId,
      cols: 80,
      rows: 24,
      url: "https://acme.atlassian.net/browse/SEC-99",
      title: "SEC-99: Confidential",
    });
    await manager.attach(c1.sink, {
      taskId: keptTaskId,
      cols: 80,
      rows: 24,
      url: "https://example.com/public",
      title: "Public page",
    });

    const revokedWsContext = path.join(workspaceDir(keyToSessionId(revokedTaskId), stateDir), "context.md");
    const keptWsContext = path.join(workspaceDir(keyToSessionId(keptTaskId), stateDir), "context.md");
    expect(fs.existsSync(revokedWsContext)).toBe(true);
    expect(fs.existsSync(keptWsContext)).toBe(true);

    manager.closeRevoked("t=acme.atlassian.net|jira:SEC-99");

    const revokedSession = manager.list().find((s) => s.taskId === revokedTaskId);
    const keptSession = manager.list().find((s) => s.taskId === keptTaskId);
    expect(revokedSession?.state).toBe("exited");
    expect(keptSession?.state).toBe("running");
    expect(fs.existsSync(revokedWsContext)).toBe(false);
    expect(fs.existsSync(keptWsContext)).toBe(true);
  });

  test("known task PTY receives brief, saved memory, workstream env, and can add memory without a run id", async () => {
    const stateDir = makeTempDir("clip-pty-memory-state-");
    const emptyRoots = makeTempDir("clip-pty-memory-roots-");
    const scriptPath = path.join(stateDir, "memory-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        'echo "CLIP_TASK_ID=$CLIP_TASK_ID"',
        'echo "CLIP_RUN_ID=${CLIP_RUN_ID:-unset}"',
        'echo "CLIP_ARTIFACT_KEY=$CLIP_ARTIFACT_KEY"',
        'echo "CLIP_ARTIFACT_ID=$CLIP_ARTIFACT_ID"',
        'echo "CLIP_ARTIFACT_KIND=$CLIP_ARTIFACT_KIND"',
        'echo "CLIP_MEMORY_FILE=$CLIP_MEMORY_FILE"',
        'echo "CLIP_WORKSTREAM=$CLIP_WORKSTREAM"',
        'echo "CLIP_WORKSTREAM_FILE=$CLIP_WORKSTREAM_FILE"',
        'echo "MEMORY_BEGIN"',
        'cat "$CLIP_MEMORY_FILE"',
        'echo "MEMORY_END"',
        'echo "CONTEXT_BEGIN"',
        'cat "$CLIP_CONTEXT_FILE"',
        'echo "CONTEXT_END"',
        'clip memory add decisions "Added from the PTY session"',
        'echo "CLIP_ADD_EXIT=$?"',
        "sleep 5",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    writeUserConfig(stateDir, {
      harness: "test-sh",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath],
      repoRoots: [emptyRoots],
    });
    ensureCliLauncher(stateDir);

    const daemon = await startDaemon({ stateDir, modelLaunch: { testOnlyUnrestricted: true } });
    if (daemon.alreadyRunning) throw new Error("unexpected running daemon");
    daemonStops.push(daemon.stop);
    const runtime = daemon.runtime;
    const url = `https://www.notion.so/acme/Downloads-Spec-${"a".repeat(32)}`;
    const { task } = await runtime.invoke("inv-memory", { url, title: "Downloads Spec | Notion" });
    const sibling = (
      await runtime.invoke("inv-sibling", {
        url: "https://acme.atlassian.net/browse/ENG-9",
        title: "ENG-9: Shared rollout - Jira",
      })
    ).task;
    runtime.recordDecision(task.taskId, { text: "Use cached index for downloads", status: "confirmed" });
    runtime.recordDecision(sibling.taskId, { text: "Rollout starts Monday", status: "confirmed" });
    linkArtifactToWorkstream(
      stateDir,
      { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
      "Downloads Launch",
    );
    linkArtifactToWorkstream(
      stateDir,
      {
        key: sibling.scopedKey,
        sessionId: sibling.memoryId!,
        label: sibling.label,
        kind: sibling.kind,
        url: sibling.returnUrl,
      },
      "Downloads Launch",
    );
    const sideId = artifactDirId(task.scopedKey);
    expect(sideId).not.toBe(task.memoryId);
    const sideMemory = ensureArtifactMemory(stateDir, sideId, task.scopedKey, task.label);
    appendMemoryEntry(sideMemory, "notes", "Side panel only note about cache headers");

    const manager = daemon.ptyManager;
    const client = new MessageCollector();
    await manager.attach(client.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await client.waitForOutput(task.taskId, "CLIP_ADD_EXIT=0", 8000);

    const sessionId = keyToSessionId(task.taskId);
    const viewPath = memoryViewPath(sessionId, stateDir);
    const output = client.outputFor(task.taskId);
    expect(output).toContain(`CLIP_ARTIFACT_KEY=${task.scopedKey}`);
    expect(output).toContain(`CLIP_ARTIFACT_ID=${task.memoryId}`);
    expect(output).toContain(`CLIP_ARTIFACT_KIND=${task.kind}`);
    expect(output).toContain(`CLIP_MEMORY_FILE=${viewPath}`);
    expect(output).toContain("CLIP_WORKSTREAM=downloads-launch");
    expect(output).toContain(
      `CLIP_WORKSTREAM_FILE=${path.join(stateDir, "workstreams", "downloads-launch.md")}`,
    );
    expect(output).toContain("CLIP_RUN_ID=unset");

    const context = fs.readFileSync(
      path.join(workspaceDir(sessionId, stateDir), "context.md"),
      "utf8",
    );
    expect(context).toContain("Use cached index for downloads");
    expect(context).toContain("Downloads Launch");
    expect(context).toContain("Rollout starts Monday");
    expect(fs.existsSync(path.join(stateDir, "artifacts", task.memoryId!, "context.md"))).toBe(false);

    const memoryView = fs.readFileSync(viewPath, "utf8");
    expect(memoryView).toContain("Use cached index for downloads");
    expect(memoryView).toContain("Side panel only note about cache headers");

    const prompt = fs.readFileSync(promptFilePath(sessionId, stateDir), "utf8");
    expect(prompt).toContain(viewPath);
    expect(prompt).toContain("Do not repeat dismissed findings");
    expect(prompt).toContain("clip memory add");

    const stored = runtime.store.getTask(task.taskId)!;
    expect(
      stored.decisions.some(
        (d) => d.text === "Added from the PTY session" && d.status === "proposed",
      ),
    ).toBe(true);
  }, 15_000);

  test("PTY session hides revoked sources, closes on sibling revocation, and refuses revoked attach and memory writes", async () => {
    const stateDir = makeTempDir("clip-pty-revoked-memory-");
    const emptyRoots = makeTempDir("clip-pty-revoked-roots-");
    const scriptPath = path.join(stateDir, "revoked-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        'cat "$CLIP_MEMORY_FILE"',
        'echo "CONTEXT_BEGIN"',
        'cat "$CLIP_CONTEXT_FILE"',
        'echo "REVOKE_DONE"',
        "sleep 5",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    writeUserConfig(stateDir, {
      harness: "test-sh",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath],
      repoRoots: [emptyRoots],
    });

    const runtime = new TaskRuntime({ stateDir });
    runtimes.push(runtime);
    const url = `https://www.notion.so/acme/Plan-${"b".repeat(32)}`;
    const { task } = await runtime.invoke("inv-plan", { url, title: "Plan | Notion" });
    const sibling = (
      await runtime.invoke("inv-ticket", {
        url: "https://acme.atlassian.net/browse/SEC-7",
        title: "SEC-7: Secret rollout - Jira",
      })
    ).task;
    runtime.recordDecision(sibling.taskId, { text: "Secret sibling decision", status: "confirmed" });
    linkArtifactToWorkstream(
      stateDir,
      { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
      "Rollout",
    );
    linkArtifactToWorkstream(
      stateDir,
      {
        key: sibling.scopedKey,
        sessionId: sibling.memoryId!,
        label: sibling.label,
        kind: sibling.kind,
        url: sibling.returnUrl,
      },
      "Rollout",
    );

    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      runtime,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
    const first = new MessageCollector();
    await manager.attach(first.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await first.waitForOutput(task.taskId, "REVOKE_DONE");
    expect(first.outputFor(task.taskId)).toContain("Secret sibling decision");

    runtime.revokeSource(sibling.scopedKey);
    manager.closeRevoked(sibling.scopedKey);
    expect(manager.list().find((s) => s.taskId === task.taskId)?.state).toBe("exited");

    const second = new MessageCollector();
    await manager.attach(second.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await second.waitForOutput(task.taskId, "REVOKE_DONE");
    const secondOutput = second.outputFor(task.taskId);
    expect(secondOutput).not.toContain("Secret sibling decision");
    expect(secondOutput).not.toContain("SEC-7: Secret rollout");

    runtime.revokeSource(task.scopedKey);
    await expect(
      manager.attach(new MessageCollector().sink, { taskId: task.taskId, cols: 80, rows: 24 }),
    ).rejects.toThrow(
      "You removed Clip's access to this page. To use it again, run: clip restore <page-url>",
    );

    const cli = ensureCliLauncher(stateDir);
    const env: Record<string, string | undefined> = {
      ...process.env,
      CLIP_STATE_DIR: stateDir,
      CLIP_TASK_ID: task.taskId,
      CLIP_ARTIFACT_KEY: task.scopedKey,
      CLIP_ARTIFACT_ID: task.memoryId,
      CLIP_ARTIFACT_KIND: task.kind,
      CLIP_PAGE_TITLE: task.label,
    };
    delete env.CLIP_RUN_ID;
    const res = Bun.spawnSync([cli, "memory", "add", "decisions", "Blocked write"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(res.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(res.stderr)).toContain("removed Clip's access");
    expect(fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8")).not.toContain(
      "Blocked write",
    );
  }, 15_000);

  function writeLifecycleHarness(stateDir: string): void {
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
    writeUserConfig(stateDir, {
      harness: "life-harness",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath],
    });
  }

  function nonceFrom(output: string): string {
    const match = output.match(/NONCE=([0-9a-f-]+)/);
    if (!match) throw new Error(`No nonce in output: ${output}`);
    return match[1]!;
  }

  test("drops stale nonce events after kill and respawn", async () => {
    const stateDir = makeTempDir("clip-pty-nonce-");
    writeLifecycleHarness(stateDir);
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 5000,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
    const taskId = "task-lifecycle-nonce";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY NONCE=");
    const nonce1 = nonceFrom(c1.outputFor(taskId));

    expect(manager.reportEvent(taskId, "wrong-nonce", "working")).toBe(false);
    expect(manager.list().find((s) => s.taskId === taskId)?.activity).toBeUndefined();

    expect(manager.reportEvent(taskId, nonce1, "permission", "req-stale")).toBe(true);
    await c1.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.activity === "permission",
    );

    manager.kill(taskId);
    expect(manager.reportEvent(taskId, nonce1, "finished")).toBe(false);
    expect(manager.list().find((s) => s.taskId === taskId)?.state).toBe("exited");

    const c2 = new MessageCollector();
    await manager.attach(c2.sink, { taskId, cols: 80, rows: 24 });
    await c2.waitForOutput(taskId, "READY NONCE=");
    const nonce2 = nonceFrom(c2.outputFor(taskId));
    expect(nonce2).not.toBe(nonce1);
    expect(manager.reportEvent(taskId, nonce1, "finished")).toBe(false);
    expect(manager.reportEvent(taskId, nonce2, "working")).toBe(true);
    await c2.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "running" &&
        m.activity === "working",
    );
  });

  test("output and the idle timer do not override waiting or recorded activity", async () => {
    const stateDir = makeTempDir("clip-pty-wait-");
    writeLifecycleHarness(stateDir);
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 120,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
    const taskId = "task-lifecycle-wait";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY NONCE=");
    const nonce = nonceFrom(c1.outputFor(taskId));

    expect(manager.reportEvent(taskId, nonce, "permission", "req-1")).toBe(true);
    await c1.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.activity === "permission",
    );
    const permissionIndex = c1.messages.findIndex(
      (m) => m.type === "pty_status" && m.activity === "permission",
    );

    manager.input(taskId, "during-waiting\n");
    await c1.waitForOutput(taskId, "ECHO:during-waiting");
    // Real PTY integration test: wait past the configured idle timeout to prove it does not fire.
    await Bun.sleep(220);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "permission",
    });
    const afterPermission = c1.messages
      .slice(permissionIndex + 1)
      .filter(
        (m): m is Extract<ServerMessage, { type: "pty_status" }> =>
          m.type === "pty_status" && m.taskId === taskId,
      );
    expect(afterPermission.every((m) => m.activity === "permission" && m.state === "idle")).toBe(true);

    expect(manager.reportEvent(taskId, nonce, "resolved", "req-1")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "running" &&
        m.activity === "working",
    );

    manager.input(taskId, "after-resolve\n");
    await c1.waitForOutput(taskId, "ECHO:after-resolve");
    // Real PTY integration test: wait past the configured idle timeout to prove it does not fire.
    await Bun.sleep(180);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "running",
      activity: "working",
    });

    expect(manager.reportEvent(taskId, nonce, "finished")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "idle" &&
        m.activity === "finished",
    );
    manager.input(taskId, "after-finished\n");
    await c1.waitForOutput(taskId, "ECHO:after-finished");
    // Real PTY integration test: wait past the configured idle timeout to prove it does not fire.
    await Bun.sleep(180);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "finished",
    });
  });

  test("keeps waiting until every pending request id is resolved", async () => {
    const stateDir = makeTempDir("clip-pty-pending-");
    writeLifecycleHarness(stateDir);
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 5000,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
    const taskId = "task-lifecycle-pending";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY NONCE=");
    const nonce = nonceFrom(c1.outputFor(taskId));

    expect(manager.reportEvent(taskId, nonce, "working")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "permission", "req-perm")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "question", "req-question")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "permission",
    });

    expect(manager.reportEvent(taskId, nonce, "resolved", "req-perm")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "idle" &&
        m.activity === "question",
    );
    expect(manager.reportEvent(taskId, nonce, "resolved", "unknown-id")).toBe(false);
    expect(manager.list().find((s) => s.taskId === taskId)?.activity).toBe("question");

    expect(manager.reportEvent(taskId, nonce, "resolved", "req-question")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "running" &&
        m.activity === "working",
    );

    expect(manager.reportEvent(taskId, nonce, "question", "req-terminal")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "finished")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "question",
    });
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-terminal")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "idle" &&
        m.activity === "finished",
    );
  });

  test("root interrupted and failed clear pending prompts", async () => {
    const stateDir = makeTempDir("clip-pty-clear-pending-");
    writeLifecycleHarness(stateDir);
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 5000,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
    const taskId = "task-lifecycle-clear-pending";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY NONCE=");
    const nonce = nonceFrom(c1.outputFor(taskId));

    expect(manager.reportEvent(taskId, nonce, "permission", "req-interrupt")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "interrupted")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "idle" &&
        m.activity === "interrupted",
    );
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-interrupt")).toBe(false);
    expect(manager.list().find((s) => s.taskId === taskId)?.activity).toBe("interrupted");

    expect(manager.reportEvent(taskId, nonce, "question", "req-failed")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)?.activity).toBe("question");
    expect(manager.reportEvent(taskId, nonce, "failed")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "idle" &&
        m.activity === "failed",
    );
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-failed")).toBe(false);
    expect(manager.list().find((s) => s.taskId === taskId)?.activity).toBe("failed");
  });

  test("child prompt stays waiting while root finishes, then resolves to finished", async () => {
    const stateDir = makeTempDir("clip-pty-children-");
    writeLifecycleHarness(stateDir);
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 5000,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
    const taskId = "task-lifecycle-children";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY NONCE=");
    const nonce = nonceFrom(c1.outputFor(taskId));

    expect(manager.reportEvent(taskId, nonce, "session_created", undefined, "ses_root")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "working", undefined, "ses_root")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "running" &&
        m.activity === "working",
    );

    expect(
      manager.reportEvent(taskId, nonce, "session_created", undefined, "ses_child", "ses_root"),
    ).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "finished", undefined, "ses_child")).toBe(false);
    expect(manager.reportEvent(taskId, nonce, "failed", undefined, "ses_child")).toBe(false);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "running",
      activity: "working",
    });

    expect(manager.reportEvent(taskId, nonce, "permission", "req-child", "ses_child")).toBe(true);
    await c1.waitFor(
      (m) => m.type === "pty_status" && m.taskId === taskId && m.activity === "permission",
    );
    expect(manager.reportEvent(taskId, nonce, "finished", undefined, "ses_root")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "permission",
    });
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-child", "ses_child")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "idle" &&
        m.activity === "finished",
    );
    expect(manager.reportEvent(taskId, nonce, "failed", undefined, "ses_child")).toBe(false);
    expect(manager.list().find((s) => s.taskId === taskId)?.activity).toBe("finished");

    expect(manager.reportEvent(taskId, nonce, "session_created", undefined, "ses_new")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "working", undefined, "ses_new")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "running" &&
        m.activity === "working",
    );
    expect(manager.reportEvent(taskId, nonce, "finished", undefined, "ses_new")).toBe(true);
    await c1.waitFor(
      (m) =>
        m.type === "pty_status" &&
        m.taskId === taskId &&
        m.state === "idle" &&
        m.activity === "finished",
    );
  });

  test("prompts opened while idle restore settled activity and a working event wins", async () => {
    const stateDir = makeTempDir("clip-pty-idle-prompt-");
    writeLifecycleHarness(stateDir);
    const manager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      idleTimeoutMs: 5000,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
    const taskId = "task-lifecycle-idle-prompt";
    const c1 = new MessageCollector();
    await manager.attach(c1.sink, { taskId, cols: 80, rows: 24 });
    await c1.waitForOutput(taskId, "READY NONCE=");
    const nonce = nonceFrom(c1.outputFor(taskId));

    expect(manager.reportEvent(taskId, nonce, "working")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "finished")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "question", "req-idle")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "question",
    });
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-idle")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "finished",
    });

    expect(manager.reportEvent(taskId, nonce, "working")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "permission", "req-first")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "finished")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "question", "req-second")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-first")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "question",
    });
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-second")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "idle",
      activity: "finished",
    });

    expect(manager.reportEvent(taskId, nonce, "working")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "permission", "req-mid-turn")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-mid-turn")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "running",
      activity: "working",
    });

    expect(manager.reportEvent(taskId, nonce, "finished")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "question", "req-real-working")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "working")).toBe(true);
    expect(manager.reportEvent(taskId, nonce, "resolved", "req-real-working")).toBe(true);
    expect(manager.list().find((s) => s.taskId === taskId)).toMatchObject({
      state: "running",
      activity: "working",
    });
  });

  test("Mac PTY rotation keeps a separate persisted session across background runs", async () => {
    const stateDir = makeTempDir("clip-pty-rotation-state-");
    const emptyRoots = makeTempDir("clip-pty-rotation-roots-");
    const scriptPath = path.join(stateDir, "session-harness.sh");
    fs.writeFileSync(
      scriptPath,
      ["#!/bin/sh", 'echo "SESSION_ID=$1"', "sleep 5"].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    writeUserConfig(stateDir, {
      harness: "pi",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath, "{sessionId}"],
      repoRoots: [emptyRoots],
    });

    const piLog = path.join(stateDir, "pi.log");
    const piEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) piEnv[key] = value;
    }
    piEnv.FAKE_PI_LOG = piLog;
    const runtime = new TaskRuntime({
      stateDir,
      harnessAdapters: new Map([
        [
          "pi",
          new PiRpcAdapter({
            command: [process.execPath, FAKE_PI],
            env: piEnv,
            killGraceMs: 500,
            modelLaunch: { testOnlyUnrestricted: true },
          }),
        ],
      ]),
    });
    runtimes.push(runtime);
    const ptyManager = new PtyManager({
      modelLaunch: { testOnlyUnrestricted: true },
      stateDir,
      runtime,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(ptyManager);
    const waitForRun = (runId: string) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const check = () => {
        const run = runtime.store.getRun(runId);
        if (!run || run.settledAt === undefined) return;
        unsubscribe();
        clearTimeout(timer);
        resolve();
      };
      const unsubscribe = runtime.subscribe(check);
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`Run stuck: ${JSON.stringify(runtime.store.getRun(runId))}`));
      }, 5000);
      check();
      return promise;
    };

    const url = `https://www.notion.so/acme/Session-Rotation-${"b".repeat(32)}`;
    const { task } = await runtime.invoke("inv-rotation", { url, title: "Session Rotation | Notion" });
    const sibling = (
      await runtime.invoke("inv-rotation-sibling", {
        url: "https://acme.atlassian.net/browse/ENG-42",
        title: "ENG-42: Linked source - Jira",
      })
    ).task;
    linkArtifactToWorkstream(
      stateDir,
      { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
      "Rotation Launch",
    );
    linkArtifactToWorkstream(
      stateDir,
      {
        key: sibling.scopedKey,
        sessionId: sibling.memoryId!,
        label: sibling.label,
        kind: sibling.kind,
        url: sibling.returnUrl,
      },
      "Rotation Launch",
    );

    const initialRun = await runtime.submitPrompt({
      submissionId: "rotation-bg-initial",
      taskId: task.taskId,
      prompt: "Hello",
    });
    await waitForRun(initialRun.runId);
    const backgroundSession = runtime.store.getTask(task.taskId)!.harnessSessionId!;
    expect(backgroundSession).toBeTruthy();
    expect(backgroundSession).not.toBe(keyToSessionId(task.taskId));

    const sessionPattern = /SESSION_ID=([A-Za-z0-9._-]+)/;
    const first = new MessageCollector();
    await ptyManager.attach(first.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await first.waitForOutput(task.taskId, "SESSION_ID=", 8000);
    const originalSession = first.outputFor(task.taskId).match(sessionPattern)?.[1];
    expect(originalSession).toBe(keyToSessionId(task.taskId));
    expect(originalSession).not.toBe(backgroundSession);

    runtime.revokeSource(sibling.scopedKey);
    expect(runtime.store.getTask(task.taskId)!.sessionTainted).toBe(true);
    ptyManager.closeRevoked(sibling.scopedKey);

    const second = new MessageCollector();
    await ptyManager.attach(second.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await second.waitForOutput(task.taskId, "SESSION_ID=", 8000);
    const rotatedSession = second.outputFor(task.taskId).match(sessionPattern)?.[1];
    expect(rotatedSession).toBeTruthy();
    expect(rotatedSession).not.toBe(originalSession);
    const afterRotate = runtime.store.getTask(task.taskId)!;
    expect(afterRotate.ptySessionKey).toBe(rotatedSession);
    expect(afterRotate.sessionTainted).toBe(true);
    expect(afterRotate.harnessSessionId).toBe(backgroundSession);
    expect(afterRotate.exposedSources ?? []).toContain(sibling.scopedKey);

    ptyManager.kill(task.taskId);
    const third = new MessageCollector();
    await ptyManager.attach(third.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await third.waitForOutput(task.taskId, "SESSION_ID=", 8000);
    expect(third.outputFor(task.taskId).match(sessionPattern)?.[1]).toBe(rotatedSession);
    ptyManager.kill(task.taskId);

    const cleanRun = await runtime.submitPrompt({
      submissionId: "rotation-bg-after-revoke",
      taskId: task.taskId,
      prompt: "Hello again",
    });
    await waitForRun(cleanRun.runId);
    const afterClean = runtime.store.getTask(task.taskId)!;
    expect(afterClean.sessionTainted).toBe(false);
    expect(afterClean.harnessSessionId).not.toBe(backgroundSession);
    expect(afterClean.ptySessionKey).toBe(rotatedSession);
    const launches = fs
      .readFileSync(piLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; session: string })
      .filter((entry) => entry.type === "launch");
    expect(launches.at(-1)?.session).toBe(afterClean.harnessSessionId);

    const fourth = new MessageCollector();
    await ptyManager.attach(fourth.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await fourth.waitForOutput(task.taskId, "SESSION_ID=", 8000);
    expect(fourth.outputFor(task.taskId).match(sessionPattern)?.[1]).toBe(rotatedSession);
  }, 20_000);

  test("Mac CLI memory writes through the daemon keep sources so revocation hides them", async () => {
    const stateDir = makeTempDir("clip-pty-memory-daemon-state-");
    const emptyRoots = makeTempDir("clip-pty-memory-daemon-roots-");
    const scriptPath = path.join(stateDir, "daemon-memory-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        'clip memory add notes "Mac session note"',
        'echo "NOTE_EXIT=$?"',
        'clip memory dismiss "Mac dismissed finding" --reason "checked"',
        'echo "DISMISS_EXIT=$?"',
        'clip memory add decisions "Mac session decision" --rationale "from linked ticket"',
        'echo "DECISION_EXIT=$?"',
        'echo "MAC_MEMORY_DONE"',
        "sleep 5",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    writeUserConfig(stateDir, {
      harness: "memory-sh",
      harnessCommand: "/bin/sh",
      harnessArgs: [scriptPath],
      repoRoots: [emptyRoots],
    });
    ensureCliLauncher(stateDir);

    const daemon = await startDaemon({ stateDir, modelLaunch: { testOnlyUnrestricted: true } });
    if (daemon.alreadyRunning) throw new Error("unexpected running daemon");
    daemonStops.push(daemon.stop);
    const { runtime, ptyManager } = daemon;
    const url = `https://www.notion.so/acme/Mac-Memory-${"c".repeat(32)}`;
    const { task } = await runtime.invoke("inv-mac-memory", {
      url,
      title: "Mac Memory | Notion",
    });
    const sibling = (
      await runtime.invoke("inv-mac-memory-sibling", {
        url: "https://acme.atlassian.net/browse/ENG-43",
        title: "ENG-43: Source ticket - Jira",
      })
    ).task;
    linkArtifactToWorkstream(
      stateDir,
      { key: task.scopedKey, sessionId: task.memoryId!, label: task.label, kind: task.kind, url: task.returnUrl },
      "Memory Launch",
    );
    linkArtifactToWorkstream(
      stateDir,
      {
        key: sibling.scopedKey,
        sessionId: sibling.memoryId!,
        label: sibling.label,
        kind: sibling.kind,
        url: sibling.returnUrl,
      },
      "Memory Launch",
    );

    const client = new MessageCollector();
    await ptyManager.attach(client.sink, { taskId: task.taskId, cols: 80, rows: 24 });
    await client.waitForOutput(task.taskId, "MAC_MEMORY_DONE", 10_000);
    const output = client.outputFor(task.taskId);
    expect(output).toContain("NOTE_EXIT=0");
    expect(output).toContain("DISMISS_EXIT=0");
    expect(output).toContain("DECISION_EXIT=0");

    const stored = runtime.store.getTask(task.taskId)!;
    expect(stored.exposedSources).toContain(sibling.scopedKey);
    const proposal = stored.decisions.find((d) => d.text === "Mac session decision");
    expect(proposal?.rationale).toBe("from linked ticket");
    expect(proposal?.sources).toContain(sibling.scopedKey);
    runtime.decideDecision(task.taskId, proposal!.id, "accept");
    const memoryFile = memoryMarkdownPath(task.memoryId!, stateDir);
    const contents = fs.readFileSync(memoryFile, "utf8");
    expect(contents).toContain("Mac session note");
    expect(contents).toContain("Mac dismissed finding");
    expect(contents).toContain("Mac session decision");
    const ids = memoryEntryIds(contents);
    expect(ids.length).toBe(3);
    for (const id of ids) {
      expect(runtime.store.memoryEntrySources(id)).toContain(sibling.scopedKey);
    }

    const viewPath = memoryViewPath(task.memoryId!, stateDir);
    expect(fs.readFileSync(viewPath, "utf8")).toContain("Mac session note");
    expect(fs.readFileSync(viewPath, "utf8")).toContain("Mac dismissed finding");
    expect(fs.readFileSync(viewPath, "utf8")).toContain("Mac session decision");

    runtime.revokeSource(sibling.scopedKey);
    ptyManager.closeRevoked(sibling.scopedKey);
    const hiddenView = fs.readFileSync(viewPath, "utf8");
    expect(hiddenView).not.toContain("Mac session note");
    expect(hiddenView).not.toContain("Mac dismissed finding");
    expect(hiddenView).not.toContain("Mac session decision");

    runtime.restoreSource(sibling.scopedKey);
    const restoredView = fs.readFileSync(viewPath, "utf8");
    expect(restoredView).toContain("Mac session note");
    expect(restoredView).toContain("Mac dismissed finding");
    expect(restoredView).toContain("Mac session decision");
  }, 15_000);
});
