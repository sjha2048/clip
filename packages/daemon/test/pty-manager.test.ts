import { afterEach, describe, expect, test } from "bun:test";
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
import {
  resolvePtyHarnessCommand,
  taskIdToOpenCodeSessionId,
  taskIdToUuid,
} from "../src/harness/pty-adapters.ts";
import { artifactDirId } from "../src/identity.ts";
import { ensureCliLauncher } from "../src/install-host.ts";
import { appendMemoryEntry, ensureArtifactMemory } from "../src/memory.ts";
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
import { linkArtifactToWorkstream } from "../src/workstreams.ts";

const tempDirs: string[] = [];
const managers: PtyManager[] = [];
const runtimes: TaskRuntime[] = [];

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
    stateDir,
    runtime,
    idleTimeoutMs: 200,
    shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  managers.push(manager);
  return manager;
}

afterEach(async () => {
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
    expect(omp.harnessId).toBe("omp");
    expect(omp.command).toEqual([
      "omp",
      "--session-id",
      taskIdToUuid(taskId),
      "--append-system-prompt",
      promptFile,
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
    const manager = makePrManager(stateDir);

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

    // Break the remote: reattaching to the live session must not run git.
    git(repo.repoDir, ["remote", "set-url", "origin", path.join(root, "missing-remote.git")]);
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

  test("PR attach fails clearly when the PR head cannot be fetched and no worktree exists", async () => {
    const stateDir = makeTempDir("clip-pty-pr-fetch-fail-");
    const root = makeTempDir("clip-pty-pr-fetch-fail-root-");
    const repo = setupPrRepo(root);
    writePrConfig(stateDir, repo, "pwd; sleep 10");
    git(repo.bareRemote, ["update-ref", "-d", "refs/pull/42/head"]);
    const manager = makePrManager(stateDir);
    const taskId = "task-pr-fetch-fail";
    const client = new MessageCollector();

    await expect(
      manager.attach(client.sink, {
        taskId,
        cols: 80,
        rows: 24,
        url: "https://github.com/acme/demo-repo/pull/42",
        title: "Fix race condition",
        cwd: repo.repoDir,
      }),
    ).rejects.toThrow(/Could not fetch PR #42 head/);
    expect(manager.hasSession(taskId)).toBe(false);
    expect(client.messages.some((m) => m.type === "pty_status")).toBe(false);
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

  test("closeRevoked kills matching overlay PTY session and deletes workspace context.md", async () => {
    const stateDir = makeTempDir("clip-pty-revoke-");
    writeUserConfig(stateDir, {
      harness: "test-sh",
      harnessCommand: "/bin/sh",
      harnessArgs: ["-c", "echo RUNNING; sleep 10"],
      repoRoots: [makeTempDir("clip-empty-roots-")],
    });

    const manager = new PtyManager({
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

    const runtime = new TaskRuntime({ stateDir });
    runtimes.push(runtime);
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

    const manager = new PtyManager({
      stateDir,
      runtime,
      idleTimeoutMs: 500,
      shellEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    managers.push(manager);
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

    const sharedMemory = fs.readFileSync(memoryMarkdownPath(task.memoryId!, stateDir), "utf8");
    expect(sharedMemory).toContain("Added from the PTY session");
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
});
