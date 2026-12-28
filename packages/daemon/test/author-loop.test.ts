import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { keyToSessionId } from "@clip/shared";
import { decideApproval, enqueueApproval, loadApprovals } from "../src/approvals.ts";
import { artifactDirId } from "../src/identity.ts";
import { ensureCliLauncher } from "../src/install-host.ts";
import { prWorktreePath } from "../src/paths.ts";
import {
  ensurePrWorktree,
  getWorktreeStatus,
  pushWorktreeBranch,
  removePrWorktree,
} from "../src/worktrees.ts";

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
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(res.stderr)}`,
    );
  }
  return new TextDecoder().decode(res.stdout).trim();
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

interface PrFixture {
  bareRemote: string;
  primaryRepo: string;
  authorRepo: string;
  fork: boolean;
  prSha: string;
}

function setupPrFixture(root: string, opts: { fork?: boolean } = {}): PrFixture {
  const bareRemote = path.join(root, "remote.git");
  const primaryRepo = path.join(root, "web-app");
  const authorRepo = path.join(root, "author");
  fs.mkdirSync(bareRemote, { recursive: true });
  git(bareRemote, ["init", "--bare"]);
  fs.mkdirSync(primaryRepo, { recursive: true });
  git(primaryRepo, ["init", "-b", "main"]);
  git(primaryRepo, ["remote", "add", "origin", bareRemote]);
  fs.writeFileSync(path.join(primaryRepo, "app.ts"), "export const v = 1;\n");
  fs.writeFileSync(path.join(primaryRepo, ".gitignore"), ".env\n");
  git(primaryRepo, ["add", "app.ts", ".gitignore"]);
  git(primaryRepo, ["commit", "-m", "initial"]);
  git(primaryRepo, ["push", "-u", "origin", "main"]);
  git(bareRemote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["clone", "-b", "main", bareRemote, authorRepo]);
  git(authorRepo, ["checkout", "-b", "feature", "origin/main"]);
  fs.writeFileSync(path.join(authorRepo, "app.ts"), "export const v = 2;\n");
  git(authorRepo, ["add", "app.ts"]);
  git(authorRepo, ["commit", "-m", "pr commit"]);
  if (!opts.fork) git(authorRepo, ["push", "-u", "origin", "feature"]);
  git(authorRepo, ["push", "origin", "HEAD:refs/pull/42/head"]);
  return {
    bareRemote,
    primaryRepo,
    authorRepo,
    fork: opts.fork === true,
    prSha: git(authorRepo, ["rev-parse", "HEAD"]),
  };
}

function advancePr(fixture: PrFixture, content: string): string {
  fs.writeFileSync(path.join(fixture.authorRepo, "app.ts"), content);
  git(fixture.authorRepo, ["add", "app.ts"]);
  git(fixture.authorRepo, ["commit", "-m", `pr commit ${content.trim()}`]);
  const sha = git(fixture.authorRepo, ["rev-parse", "HEAD"]);
  if (!fixture.fork) git(fixture.authorRepo, ["push", "origin", "HEAD:refs/heads/feature"]);
  git(fixture.authorRepo, ["push", "origin", "HEAD:refs/pull/42/head"]);
  return sha;
}

describe("author loop: plain git worktrees and approval gates", () => {
  test("creates throwaway PR worktree without disturbing primary checkout, pushes only on approval, and removes cleanly", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-"));
    const stateDir = path.join(root, "state");
    const bareRemote = path.join(root, "remote.git");
    const primaryRepo = path.join(root, "web-app");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(bareRemote, { recursive: true });

    try {
      git(bareRemote, ["init", "--bare"]);
      fs.mkdirSync(primaryRepo, { recursive: true });
      git(primaryRepo, ["init", "-b", "main"]);
      git(primaryRepo, ["remote", "add", "origin", bareRemote]);
      fs.writeFileSync(path.join(primaryRepo, "app.ts"), "export const v = 1;\n");
      git(primaryRepo, ["add", "app.ts"]);
      git(primaryRepo, ["commit", "-m", "initial"]);
      git(primaryRepo, ["push", "-u", "origin", "main"]);

      // Create PR branch on remote and leave primary checkout on that same branch with a dirty file!
      git(primaryRepo, ["checkout", "-b", "fix/auth"]);
      fs.writeFileSync(path.join(primaryRepo, "app.ts"), "export const v = 2;\n");
      git(primaryRepo, ["add", "app.ts"]);
      git(primaryRepo, ["commit", "-m", "pr commit"]);
      git(primaryRepo, ["push", "-u", "origin", "fix/auth"]);
      git(primaryRepo, ["push", "origin", "fix/auth:refs/pull/42/head"]);
      fs.writeFileSync(path.join(primaryRepo, "WIP.txt"), "uncommitted primary work\n");

      const sessionId = keyToSessionId("gh:acme/web-app#42");
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: primaryRepo,
        prNumber: 42,
        headRef: "fix/auth",
      });

      // Primary branch was already checked out, so the worktree uses its numbered fallback branch without colliding.
      expect(wt.branch).toBe(`clip/pr-42-${sessionId}`);
      expect(wt.dirty).toBe(false);
      expect(fs.existsSync(path.join(wt.path, "WIP.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(primaryRepo, "WIP.txt"), "utf8")).toContain("uncommitted");

      // Make a review fix commit inside the throwaway worktree.
      fs.writeFileSync(path.join(wt.path, "app.ts"), "export const v = 3;\n");
      git(wt.path, ["add", "app.ts"]);
      git(wt.path, ["commit", "-m", "address review comment"]);
      const newSha = git(wt.path, ["rev-parse", "HEAD"]);

      // Queue push via clip CLI (must NOT push yet!).
      const cliBin = ensureCliLauncher(stateDir);
      const draftRes = Bun.spawnSync([cliBin, "draft", "push", "--branch", "fix/auth"], {
        cwd: wt.path,
        env: {
          ...process.env,
          CLIP_STATE_DIR: stateDir,
          CLIP_ARTIFACT_KEY: "gh:acme/web-app#42",
          CLIP_WORKTREE_PATH: wt.path,
          CLIP_PR_BRANCH: "fix/auth",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(draftRes.exitCode).toBe(0);

      // Remote still has old commit before approval!
      const remoteBefore = git(bareRemote, ["rev-parse", "refs/heads/fix/auth"]);
      expect(remoteBefore).not.toBe(newSha);

      const pending = loadApprovals(stateDir, "gh:acme/web-app#42");
      expect(pending.length).toBe(1);
      expect(pending[0]!.status).toBe("pending");

      // Committed after the draft, so the user has not approved it.
      git(wt.path, ["commit", "--allow-empty", "-m", "later work"]);

      // Approve -> executes real git push to bare remote!
      const afterApprove = await decideApproval(
        stateDir,
        "gh:acme/web-app#42",
        pending[0]!.id,
        "approve",
      );
      expect(afterApprove[0]!.status).toBe("approved");
      const remoteAfter = git(bareRemote, ["rev-parse", "refs/heads/fix/auth"]);
      expect(remoteAfter).toBe(newSha);

      // Neither may reach git: one deletes the branch, the other forces the push.
      for (const commitSha of ["", `+${newSha}`]) {
        await expect(pushWorktreeBranch(wt.path, "fix/auth", { commitSha })).rejects.toThrow("Not a commit");
      }
      expect(git(bareRemote, ["rev-parse", "refs/heads/fix/auth"])).toBe(newSha);

      // Cleanly remove worktree.
      await removePrWorktree(primaryRepo, wt.path);
      expect(await getWorktreeStatus(wt.path)).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("reopen fast-forwards a clean worktree, leaves dirty and ahead worktrees untouched", async () => {
    const scenarios = [
      "clean-ff",
      "dirty",
      "ahead",
    ] as const;
    for (const scenario of scenarios) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `clip-wt-${scenario}-`));
      const stateDir = path.join(root, "state");
      fs.mkdirSync(stateDir, { recursive: true });
      try {
        const repo = setupPrFixture(root);
        const sessionId = keyToSessionId(`gh:acme/web-app#42-${scenario}`);
        const opts = {
          stateDir,
          sessionId,
          repoRoot: repo.primaryRepo,
          prNumber: 42,
        };
        const first = await ensurePrWorktree(opts);
        expect(first.branch).toBe("feature");
        expect(first.headRef).toBe("feature");
        expect(git(first.path, ["rev-parse", "HEAD"])).toBe(repo.prSha);

        if (scenario === "clean-ff") {
          const next = advancePr(repo, "export const v = 3;\n");
          const second = await ensurePrWorktree(opts);
          expect(git(second.path, ["rev-parse", "HEAD"])).toBe(next);
          expect(second.note).toContain('using "feature"');
          expect(second.dirty).toBe(false);
        } else if (scenario === "dirty") {
          fs.writeFileSync(path.join(first.path, "app.ts"), "dirty local edit\n");
          advancePr(repo, "export const v = 3;\n");
          const second = await ensurePrWorktree(opts);
          expect(git(second.path, ["rev-parse", "HEAD"])).toBe(repo.prSha);
          expect(fs.readFileSync(path.join(second.path, "app.ts"), "utf8")).toBe(
            "dirty local edit\n",
          );
          expect(second.note).toMatch(/not at the PR head/);
        } else {
          fs.writeFileSync(path.join(first.path, "app.ts"), "ahead local commit\n");
          git(first.path, ["add", "app.ts"]);
          git(first.path, ["commit", "-m", "local work"]);
          const localSha = git(first.path, ["rev-parse", "HEAD"]);
          const second = await ensurePrWorktree(opts);
          expect(git(second.path, ["rev-parse", "HEAD"])).toBe(localSha);
          expect(second.note).toMatch(/not at the PR head/);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }, 15_000);

  test("attaches an existing local branch without resetting unpushed commits", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-local-branch-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      git(repo.primaryRepo, ["fetch", "origin", "feature"]);
      git(repo.primaryRepo, ["branch", "feature", "FETCH_HEAD"]);
      git(repo.primaryRepo, ["checkout", "feature"]);
      fs.writeFileSync(path.join(repo.primaryRepo, "app.ts"), "unpushed local work\n");
      git(repo.primaryRepo, ["add", "app.ts"]);
      git(repo.primaryRepo, ["commit", "-m", "unpushed"]);
      const localSha = git(repo.primaryRepo, ["rev-parse", "HEAD"]);
      git(repo.primaryRepo, ["checkout", "main"]);

      const sessionId = keyToSessionId("gh:acme/web-app#42");
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      expect(wt.branch).toBe("feature");
      expect(git(wt.path, ["rev-parse", "HEAD"])).toBe(localSha);
      expect(git(repo.primaryRepo, ["rev-parse", "refs/heads/feature"])).toBe(localSha);
      expect(wt.note).toMatch(/not at the PR head/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("fork PR uses local clip/pr-N and refuses to push it as a new remote branch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-fork-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root, { fork: true });
      const sessionId = keyToSessionId("gh:acme/web-app#42");
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      expect(wt.branch).toBe(`clip/pr-42-${sessionId}`);
      expect(wt.headRef).toBeUndefined();

      const cliBin = ensureCliLauncher(stateDir);
      const draftRes = Bun.spawnSync([cliBin, "draft", "push"], {
        cwd: wt.path,
        env: {
          ...process.env,
          CLIP_STATE_DIR: stateDir,
          CLIP_ARTIFACT_KEY: "gh:acme/web-app#42",
          CLIP_WORKTREE_PATH: wt.path,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(draftRes.exitCode).not.toBe(0);
      expect(new TextDecoder().decode(draftRes.stderr)).toContain(wt.branch);
      expect(loadApprovals(stateDir, "gh:acme/web-app#42")).toEqual([]);
      const remoteHeads = git(repo.bareRemote, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
      expect(remoteHeads).not.toContain(wt.branch);
      expect(remoteHeads).not.toContain("clip/pr-42");
      await expect(pushWorktreeBranch(wt.path, "clip/pr-42")).rejects.toThrow(/Refusing to push/);
      await expect(pushWorktreeBranch(wt.path, wt.branch)).rejects.toThrow(/Refusing to push/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("never selects the remote default branch as the PR head branch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-default-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const mainSha = git(repo.primaryRepo, ["rev-parse", "main"]);
      git(repo.bareRemote, ["update-ref", "refs/pull/42/head", mainSha]);
      const sessionId = keyToSessionId("gh:acme/web-app#42");
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      expect(wt.headRef).toBeUndefined();
      expect(wt.branch).toBe(`clip/pr-42-${sessionId}`);
      expect(git(wt.path, ["rev-parse", "HEAD"])).toBe(mainSha);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("prefers the matching branch and rejects ambiguous non-default matches", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-ambiguous-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      git(repo.authorRepo, ["push", "origin", "HEAD:refs/heads/other"]);
      const sharedOpts = {
        stateDir,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      };

      const ambiguousId = keyToSessionId("gh:acme/web-app#42-ambiguous");
      const ambiguous = await ensurePrWorktree({
        ...sharedOpts,
        sessionId: ambiguousId,
      });
      expect(ambiguous.headRef).toBeUndefined();
      expect(ambiguous.branch).toBe(`clip/pr-42-${ambiguousId}`);

      const preferred = await ensurePrWorktree({
        ...sharedOpts,
        sessionId: keyToSessionId("gh:acme/web-app#42-preferred"),
        headRef: "feature",
      });
      expect(preferred.headRef).toBe("feature");
      expect(preferred.branch).toBe("feature");

      const reopened = await ensurePrWorktree({
        ...sharedOpts,
        sessionId: keyToSessionId("gh:acme/web-app#42-preferred"),
      });
      expect(reopened.headRef).toBe("feature");
      expect(reopened.branch).toBe("feature");

      const reopenedWithHint = await ensurePrWorktree({
        ...sharedOpts,
        sessionId: ambiguousId,
        headRef: "other",
      });
      expect(reopenedWithHint.headRef).toBe("other");
      expect(reopenedWithHint.branch).toBe(`clip/pr-42-${ambiguousId}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("refresh leaves worktrees on other branches or detached HEAD untouched with a note", async () => {
    for (const scenario of ["other-branch", "detached"] as const) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `clip-wt-${scenario}-`));
      const stateDir = path.join(root, "state");
      fs.mkdirSync(stateDir, { recursive: true });
      try {
        const repo = setupPrFixture(root);
        const opts = {
          stateDir,
          sessionId: keyToSessionId(`gh:acme/web-app#42-${scenario}`),
          repoRoot: repo.primaryRepo,
          prNumber: 42,
        };
        const first = await ensurePrWorktree(opts);
        expect(first.branch).toBe("feature");
        if (scenario === "other-branch") {
          git(first.path, ["checkout", "-b", "side"]);
        } else {
          git(first.path, ["checkout", "--detach", "HEAD"]);
        }
        advancePr(repo, "export const v = 3;\n");

        const second = await ensurePrWorktree(opts);
        expect(git(second.path, ["rev-parse", "HEAD"])).toBe(repo.prSha);
        expect(second.branch).toBe(scenario === "other-branch" ? "side" : "HEAD");
        expect(second.note).toMatch(/not at the PR head/);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("clip pr worktree commands prefer CLIP_WORKTREE_ID over CLIP_ARTIFACT_ID", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-env-id-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const worktreeId = keyToSessionId("gh:acme/web-app#42");
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId: worktreeId,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      const cliBin = ensureCliLauncher(stateDir);
      const baseEnv = {
        ...process.env,
        CLIP_STATE_DIR: stateDir,
        CLIP_ARTIFACT_KEY: "gh:acme/web-app#42",
        CLIP_ARTIFACT_ID: "clip-other-memory-dir",
        CLIP_WORKTREE_ID: worktreeId,
        CLIP_PR_HOST: "github.com",
        CLIP_PR_OWNER: "acme",
        CLIP_PR_REPO: "web-app",
        CLIP_PR_NUMBER: "42",
      };
      const statusRes = Bun.spawnSync([cliBin, "pr", "worktree", "status"], {
        cwd: wt.path,
        env: baseEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(statusRes.exitCode).toBe(0);
      const out = new TextDecoder().decode(statusRes.stdout);
      expect(out).toContain(`path:   ${wt.path}`);
      expect(out).toContain("branch: feature");

      const { CLIP_WORKTREE_ID: _omit, ...withoutWorktreeId } = baseEnv;
      const fallbackRes = Bun.spawnSync([cliBin, "pr", "worktree", "status"], {
        cwd: wt.path,
        env: withoutWorktreeId,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(fallbackRes.exitCode).toBe(0);
      expect(new TextDecoder().decode(fallbackRes.stdout)).toContain(
        "No throwaway worktree active",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("fork checkout uses the remote matching the PR repo for fetch, ls-remote, and push", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-upstream-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const upstreamBare = path.join(root, "upstream.git");
      const forkBare = path.join(root, "fork.git");
      for (const bare of [upstreamBare, forkBare]) {
        fs.mkdirSync(bare, { recursive: true });
        git(bare, ["init", "--bare"]);
        git(bare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
      }
      const primaryRepo = path.join(root, "web-app");
      fs.mkdirSync(primaryRepo, { recursive: true });
      git(primaryRepo, ["init", "-b", "main"]);
      const forkUrl = "https://github.com/forkuser/web-app.git";
      const upstreamUrl = "https://github.com/acme/web-app.git";
      git(primaryRepo, ["remote", "add", "origin", forkUrl]);
      git(primaryRepo, ["config", `url.${forkBare}.insteadOf`, forkUrl]);
      git(primaryRepo, ["remote", "add", "upstream", upstreamUrl]);
      git(primaryRepo, ["config", `url.${upstreamBare}.insteadOf`, upstreamUrl]);
      fs.writeFileSync(path.join(primaryRepo, "app.ts"), "export const v = 1;\n");
      git(primaryRepo, ["add", "app.ts"]);
      git(primaryRepo, ["commit", "-m", "initial"]);
      git(primaryRepo, ["push", "-u", "upstream", "main"]);
      git(primaryRepo, ["push", "origin", "main"]);
      git(primaryRepo, ["push", "origin", "main:refs/pull/42/head"]);
      git(primaryRepo, ["checkout", "-b", "feature"]);
      fs.writeFileSync(path.join(primaryRepo, "app.ts"), "export const v = 2;\n");
      git(primaryRepo, ["add", "app.ts"]);
      git(primaryRepo, ["commit", "-m", "pr commit"]);
      const prSha = git(primaryRepo, ["rev-parse", "HEAD"]);
      git(primaryRepo, ["push", "upstream", "feature"]);
      git(primaryRepo, ["push", "upstream", "HEAD:refs/pull/42/head"]);
      git(primaryRepo, ["checkout", "main"]);

      const repoRef = { host: "github.com", owner: "acme", repo: "web-app" };
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: primaryRepo,
        prNumber: 42,
        repo: repoRef,
      });
      expect(wt.branch).toBe("feature");
      expect(wt.headRef).toBe("feature");
      expect(git(wt.path, ["rev-parse", "HEAD"])).toBe(prSha);

      fs.writeFileSync(path.join(wt.path, "app.ts"), "export const v = 3;\n");
      git(wt.path, ["add", "app.ts"]);
      git(wt.path, ["commit", "-m", "review fix"]);
      const fixSha = git(wt.path, ["rev-parse", "HEAD"]);
      await pushWorktreeBranch(wt.path, "feature", { repo: repoRef });
      expect(git(upstreamBare, ["rev-parse", "refs/heads/feature"])).toBe(fixSha);
      expect(git(forkBare, ["for-each-ref", "--format=%(refname)", "refs/heads"])).not.toContain(
        "refs/heads/feature",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("approved git push does not apply the short network timeout", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-push-timeout-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      fs.writeFileSync(path.join(wt.path, "app.ts"), "export const v = 3;\n");
      git(wt.path, ["add", "app.ts"]);
      git(wt.path, ["commit", "-m", "review fix"]);
      const originalSpawn = Bun.spawn;
      let pushTimeout: unknown = "unset";
      const wrappedSpawn = ((cmd: string[], opts?: Record<string, unknown>) => {
        if (cmd[0] === "git" && cmd.includes("push")) pushTimeout = opts?.timeout;
        return originalSpawn(cmd as never, opts as never);
      }) as typeof Bun.spawn;
      Object.assign(Bun, { spawn: wrappedSpawn });
      try {
        await pushWorktreeBranch(wt.path, "feature");
      } finally {
        Object.assign(Bun, { spawn: originalSpawn });
      }
      expect(pushTimeout).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("concurrent preparations for one worktree share a single fetch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-coalesce-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const realGit = Bun.which("git");
      if (!realGit) throw new Error("git not found in PATH");
      const wrapperDir = path.join(root, "git-wrapper");
      fs.mkdirSync(wrapperDir, { recursive: true });
      const fetchLog = path.join(root, "fetch.log");
      fs.writeFileSync(
        path.join(wrapperDir, "git"),
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" fetch "*)',
          `    printf '%s\\n' "$*" >> ${JSON.stringify(fetchLog)}`,
          "    ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: `${wrapperDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };
      const opts = {
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
        env,
      };
      const [first, second] = await Promise.all([ensurePrWorktree(opts), ensurePrWorktree(opts)]);
      expect(first.path).toBe(second.path);
      expect(fs.readFileSync(fetchLog, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("removing a worktree during preparation cancels the preparation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-remove-prepare-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const wrapperDir = path.join(root, "git-wrapper");
    const startedFile = path.join(root, "fetch.started");
    const releaseFile = path.join(root, "fetch.release");
    try {
      const repo = setupPrFixture(root);
      const realGit = Bun.which("git");
      if (!realGit) throw new Error("git not found in PATH");
      fs.mkdirSync(wrapperDir, { recursive: true });
      fs.writeFileSync(
        path.join(wrapperDir, "git"),
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" fetch "*)',
          `    : > ${JSON.stringify(startedFile)}`,
          `    while [ ! -f ${JSON.stringify(releaseFile)} ]; do sleep 0.02; done`,
          "    ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: `${wrapperDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };
      const sessionId = keyToSessionId("gh:acme/web-app#42");
      const wtPath = prWorktreePath(sessionId, stateDir);
      const preparation = ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
        env,
      }).then(
        () => undefined,
        (err) => err,
      );
      await waitForFile(startedFile);
      const removal = removePrWorktree(repo.primaryRepo, wtPath, { env });
      const err = await preparation;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe("AbortError");
      await removal;
      expect(await getWorktreeStatus(wtPath, env)).toBeUndefined();
    } finally {
      fs.writeFileSync(releaseFile, "go");
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("push is asynchronous and serializes concurrent pushes per worktree", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-push-async-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const wrapperDir = path.join(root, "git-wrapper");
    const startedFile = path.join(root, "push.started");
    const releaseFile = path.join(root, "push.release");
    const startLog = path.join(root, "push-starts.log");
    let firstPush: Promise<string> | undefined;
    let secondPush: Promise<string> | undefined;
    try {
      const repo = setupPrFixture(root);
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      fs.writeFileSync(path.join(wt.path, "app.ts"), "export const v = 3;\n");
      git(wt.path, ["add", "app.ts"]);
      git(wt.path, ["commit", "-m", "review fix"]);
      const realGit = Bun.which("git");
      if (!realGit) throw new Error("git not found in PATH");
      fs.mkdirSync(wrapperDir, { recursive: true });
      fs.writeFileSync(
        path.join(wrapperDir, "git"),
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" push "*)',
          `    printf '%s\\n' "$$" >> ${JSON.stringify(startLog)}`,
          `    : > ${JSON.stringify(startedFile)}`,
          `    while [ ! -f ${JSON.stringify(releaseFile)} ]; do sleep 0.02; done`,
          "    ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: `${wrapperDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };
      let firstSettled = false;
      let secondSettled = false;
      firstPush = pushWorktreeBranch(wt.path, "feature", { env }).then((result) => {
        firstSettled = true;
        return result;
      });
      await waitForFile(startedFile);
      expect(firstSettled).toBe(false);
      secondPush = pushWorktreeBranch(wt.path, "feature", { env }).then((result) => {
        secondSettled = true;
        return result;
      });

      // A real timer tick is the assertion that the hung git child does not block the event loop
      // and gives an unlocked second push time to reach the external wrapper.
      const tick = Promise.withResolvers<void>();
      setTimeout(tick.resolve, 50);
      await tick.promise;
      expect(firstSettled).toBe(false);
      expect(secondSettled).toBe(false);
      expect(fs.readFileSync(startLog, "utf8").trim().split("\n")).toHaveLength(1);

      fs.writeFileSync(releaseFile, "go");
      const [firstResult, secondResult] = await Promise.all([firstPush, secondPush]);
      expect(firstResult.length).toBeGreaterThan(0);
      expect(secondResult.length).toBeGreaterThan(0);
      expect(fs.readFileSync(startLog, "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      fs.writeFileSync(releaseFile, "go");
      if (firstPush || secondPush) {
        await Promise.allSettled([firstPush, secondPush].filter((p): p is Promise<string> => !!p));
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls back to the primary checkout with a warning when the PR head cannot be fetched", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-fetch-fallback-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      git(repo.bareRemote, ["update-ref", "-d", "refs/pull/42/head"]);
      const sessionId = keyToSessionId("gh:acme/web-app#42");
      const wt = await ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      expect(wt.path).toBe(repo.primaryRepo);
      expect(wt.fallback).toBe(true);
      expect(wt.note).toMatch(/Could not fetch PR #42 head/);
      expect(wt.note).toMatch(/primary checkout/);
      expect(fs.existsSync(prWorktreePath(sessionId, stateDir))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("prunes stale worktree registrations when the worktree folder was deleted by hand", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-prune-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const opts = {
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      };
      const first = await ensurePrWorktree(opts);
      fs.rmSync(first.path, { recursive: true, force: true });
      const second = await ensurePrWorktree(opts);
      expect(second.path).toBe(first.path);
      expect(fs.existsSync(second.path)).toBe(true);
      expect(git(second.path, ["rev-parse", "HEAD"])).toBe(repo.prSha);
      expect(second.note).toContain('using "feature"');
      expect(second.fallback).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("two worktrees for the same fork PR use distinct fallback branches", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-two-fallback-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root, { fork: true });
      const idA = artifactDirId("gh:acme/web-app#42");
      const idB = artifactDirId("p=Work|gh:acme/web-app#42");
      expect(idA).not.toBe(idB);
      const opts = { stateDir, repoRoot: repo.primaryRepo, prNumber: 42 };
      const first = await ensurePrWorktree({ ...opts, sessionId: idA });
      const second = await ensurePrWorktree({ ...opts, sessionId: idB });
      expect(first.fallback).toBeUndefined();
      expect(second.fallback).toBeUndefined();
      expect(first.branch).toBe(`clip/pr-42-${idA}`);
      expect(second.branch).toBe(`clip/pr-42-${idB}`);
      expect(second.branch).not.toBe(first.branch);
      expect(git(second.path, ["rev-parse", "HEAD"])).toBe(repo.prSha);
      await expect(pushWorktreeBranch(first.path, first.branch)).rejects.toThrow(/Refusing to push/);
      await expect(pushWorktreeBranch(second.path, second.branch)).rejects.toThrow(/Refusing to push/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("slug-colliding unscoped keys get separate worktrees and keep existing ones", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-slug-collision-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repoA = setupPrFixture(path.join(root, "a"));
      const repoB = setupPrFixture(path.join(root, "b"));
      const keyA = "gh:acme/web-app#42";
      const keyB = "gh:acme-web/app#42";
      const idA = artifactDirId(keyA);
      const idB = artifactDirId(keyB);
      expect(idA).toBe(idB);
      const commonOf = (dir: string): string => {
        const raw = git(dir, ["rev-parse", "--git-common-dir"]);
        return fs.realpathSync(path.isAbsolute(raw) ? raw : path.resolve(dir, raw));
      };
      const first = await ensurePrWorktree({
        stateDir,
        sessionId: idA,
        repoRoot: repoA.primaryRepo,
        prNumber: 42,
      });
      const second = await ensurePrWorktree({
        stateDir,
        sessionId: idB,
        repoRoot: repoB.primaryRepo,
        prNumber: 42,
      });
      expect(second.path).not.toBe(first.path);
      expect(commonOf(first.path)).toBe(commonOf(repoA.primaryRepo));
      expect(commonOf(second.path)).toBe(commonOf(repoB.primaryRepo));
      expect(commonOf(second.path)).not.toBe(commonOf(first.path));

      const reopenedB = await ensurePrWorktree({
        stateDir,
        sessionId: idB,
        repoRoot: repoB.primaryRepo,
        prNumber: 42,
      });
      expect(reopenedB.path).toBe(second.path);

      await removePrWorktree(repoA.primaryRepo, first.path);
      const recreatedA = await ensurePrWorktree({
        stateDir,
        sessionId: idA,
        repoRoot: repoA.primaryRepo,
        prNumber: 42,
      });
      expect(recreatedA.path).toBe(first.path);
      const reopenedAfterFree = await ensurePrWorktree({
        stateDir,
        sessionId: idB,
        repoRoot: repoB.primaryRepo,
        prNumber: 42,
      });
      expect(reopenedAfterFree.path).toBe(second.path);
      expect(commonOf(reopenedAfterFree.path)).toBe(commonOf(repoB.primaryRepo));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("fork PR head matching another branch does not target it when gh answers cross-repository", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-gh-head-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root, { fork: true });
      git(repo.authorRepo, ["push", "origin", "HEAD:refs/heads/other"]);
      const repoRef = { host: "github.com", owner: "acme", repo: "web-app" };
      const makeGh = (name: string, body: string): Record<string, string> => {
        const binDir = path.join(root, `gh-${name}`);
        fs.mkdirSync(binDir, { recursive: true });
        fs.writeFileSync(path.join(binDir, "gh"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        return {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        };
      };
      const crossEnv = makeGh(
        "cross",
        `printf '%s\\n' '{"headRefName":"feature","isCrossRepository":true}'`,
      );
      const cross = await ensurePrWorktree({
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
        repo: repoRef,
        env: crossEnv,
      });
      expect(cross.headRef).toBeUndefined();
      expect(cross.branch).toBe(`clip/pr-42-${keyToSessionId("gh:acme/web-app#42")}`);
      expect(cross.note).toBeUndefined();

      const sameEnv = makeGh(
        "same",
        `printf '%s\\n' '{"headRefName":"feature","isCrossRepository":false}'`,
      );
      const mismatched = await ensurePrWorktree({
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42-hint"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
        repo: repoRef,
        headRef: "feature",
        env: sameEnv,
      });
      expect(mismatched.headRef).toBeUndefined();
      expect(mismatched.branch).toBe(
        `clip/pr-42-${keyToSessionId("gh:acme/web-app#42-hint")}`,
      );

      const failEnv = makeGh("fail", "exit 1");
      const fallback = await ensurePrWorktree({
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42-fallback"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
        repo: repoRef,
        env: failEnv,
      });
      expect(fallback.headRef).toBe("other");
      expect(fallback.branch).toBe("other");
      expect(fallback.note).toContain('using "other"');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("reopen moves a clean worktree after a force-push but keeps local commits", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-force-push-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root, { fork: true });
      const parentOpts = {
        stateDir,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      };
      const cleanSession = keyToSessionId("gh:acme/web-app#42-clean");
      const localSession = keyToSessionId("gh:acme/web-app#42-local");
      const clean = await ensurePrWorktree({ ...parentOpts, sessionId: cleanSession });
      const local = await ensurePrWorktree({ ...parentOpts, sessionId: localSession });
      fs.writeFileSync(path.join(local.path, "app.ts"), "export const local = 1;\n");
      git(local.path, ["add", "app.ts"]);
      git(local.path, ["commit", "-m", "local work"]);
      const localSha = git(local.path, ["rev-parse", "HEAD"]);

      git(repo.authorRepo, ["checkout", "-B", "rewritten", "origin/main"]);
      fs.writeFileSync(path.join(repo.authorRepo, "app.ts"), "export const rewritten = 1;\n");
      git(repo.authorRepo, ["add", "app.ts"]);
      git(repo.authorRepo, ["commit", "-m", "rewritten pr commit"]);
      const rewrittenSha = git(repo.authorRepo, ["rev-parse", "HEAD"]);
      git(repo.authorRepo, ["push", "--force", "origin", "HEAD:refs/pull/42/head"]);

      const moved = await ensurePrWorktree({ ...parentOpts, sessionId: cleanSession });
      expect(git(moved.path, ["rev-parse", "HEAD"])).toBe(rewrittenSha);
      expect(moved.note).toBeUndefined();

      const stayed = await ensurePrWorktree({ ...parentOpts, sessionId: localSession });
      expect(git(stayed.path, ["rev-parse", "HEAD"])).toBe(localSha);
      expect(stayed.note).toMatch(/local commits were left untouched/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("fast-forward refuses to overwrite ignored files such as .env", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-ignore-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const opts = {
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      };
      const first = await ensurePrWorktree(opts);
      fs.writeFileSync(path.join(first.path, ".env"), "LOCAL=1\n");
      fs.writeFileSync(path.join(repo.authorRepo, ".env"), "TRACKED=1\n");
      git(repo.authorRepo, ["add", "-f", ".env"]);
      git(repo.authorRepo, ["commit", "-m", "track env"]);
      git(repo.authorRepo, ["push", "origin", "HEAD:refs/heads/feature"]);
      git(repo.authorRepo, ["push", "origin", "HEAD:refs/pull/42/head"]);
      const second = await ensurePrWorktree(opts);
      expect(fs.readFileSync(path.join(second.path, ".env"), "utf8")).toBe("LOCAL=1\n");
      expect(second.headSha).toBe(first.headSha);
      expect(second.note).toMatch(/fast-forward failed/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("what is drafted while another draft is being sent is kept", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-appr-race-"));
    const input = { key: "gh:acme/web-app#42", kind: "pr-comment", summary: "Comment", payload: { body: "Hi" } } as const;
    try {
      const item = enqueueApproval(stateDir, input);
      const list = await decideApproval(stateDir, input.key, item.id, "approve", {
        executor() {
          expect(loadApprovals(stateDir, input.key).map((a) => a.status)).toEqual(["sending"]);
          enqueueApproval(stateDir, input);
          return "sent";
        },
      });
      expect(list.map((a) => a.status)).toEqual(["approved", "pending"]);
      expect(loadApprovals(stateDir, input.key)).toEqual(list);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("a posted reply whose thread cannot be resolved counts as posted", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-appr-resolve-"));
    const key = "gh:acme/web-app#42";
    try {
      fs.writeFileSync(
        path.join(root, "gh"),
        "#!/bin/sh\ncase \"$*\" in *graphql*) echo 'HTTP 502' >&2; exit 1 ;; *) echo '{}' ;; esac\n",
        { mode: 0o755 },
      );
      const item = enqueueApproval(root, {
        key,
        kind: "pr-reply",
        summary: "Reply",
        payload: { owner: "acme", repo: "web-app", prNumber: 42, commentId: 9, threadId: "T", resolveThread: true, body: "Done" },
      });
      const env = { ...(process.env as Record<string, string>), PATH: `${root}:${process.env.PATH}` };
      const [decided] = await decideApproval(root, key, item.id, "approve", { env });
      expect(decided!.status).toBe("approved");
      expect(decided!.result).toContain("thread not resolved");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejecting a drafted PR reply marks it rejected without calling executor", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-appr-"));
    try {
      const item = enqueueApproval(stateDir, {
        key: "gh:acme/web-app#42",
        kind: "pr-reply",
        summary: "Reply on web-app#42 (comment 99) + resolve",
        payload: {
          owner: "acme",
          repo: "web-app",
          prNumber: 42,
          commentId: 99,
          threadId: "PRRT_abc",
          resolveThread: true,
          body: "Fixed in commit abc1234.",
        },
      });

      let executed = false;
      const list = await decideApproval(stateDir, "gh:acme/web-app#42", item.id, "reject", {
        executor() {
          executed = true;
          return "should not run";
        },
      });
      expect(executed).toBe(false);
      expect(list[0]!.status).toBe("rejected");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("author loop: PR comment drafts", () => {
  const key = "gh:acme/web-app#42";
  const headSha = "0123456789abcdef0123456789abcdef01234567";

  /** A state dir, a `gh` that logs its calls, and the CLI bound to PR 42. */
  function setupComments(opts: { lookupFails?: boolean } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-comment-"));
    const stateDir = path.join(root, "state");
    const binDir = path.join(root, "bin");
    const ghLog = path.join(root, "gh.log");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const lookup = opts.lookupFails
      ? "echo 'HTTP 404: Not Found' >&2; exit 1"
      : `echo ${headSha}`;
    fs.writeFileSync(
      path.join(binDir, "gh"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${JSON.stringify(ghLog)}`,
        'case "$*" in',
        "  *'-X POST'*) echo '{}' ;;",
        `  *) ${lookup} ;;`,
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      CLIP_STATE_DIR: stateDir,
      CLIP_ARTIFACT_KEY: key,
      CLIP_TASK_ID: "",
      CLIP_PR_HOST: "github.com",
      CLIP_PR_OWNER: "acme",
      CLIP_PR_REPO: "web-app",
      CLIP_PR_NUMBER: "42",
    };
    const cliBin = ensureCliLauncher(stateDir);
    return {
      root,
      stateDir,
      env,
      draft(args: string[]) {
        const res = Bun.spawnSync([cliBin, "draft", "comment", ...args], {
          cwd: root,
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        return { exitCode: res.exitCode, stderr: new TextDecoder().decode(res.stderr) };
      },
      async approveOnly() {
        const [item] = loadApprovals(stateDir, key);
        const [decided] = await decideApproval(stateDir, key, item!.id, "approve", { env });
        return decided!;
      },
      ghCalls(): string[] {
        return fs.existsSync(ghLog) ? fs.readFileSync(ghLog, "utf8").trim().split("\n") : [];
      },
    };
  }

  test("pins an inline comment to the PR head at drafting and posts it there", async () => {
    const t = setupComments();
    try {
      const res = t.draft(["--path", "app.ts", "--line", "7", "--body", "Off by one"]);
      expect(res.exitCode).toBe(0);
      expect(t.ghCalls()).toEqual(["api repos/acme/web-app/pulls/42 --jq .head.sha"]);
      expect(loadApprovals(t.stateDir, key)[0]!.payload.commitSha).toBe(headSha);

      expect((await t.approveOnly()).status).toBe("approved");
      const post = t.ghCalls()[1]!;
      expect(post).toContain("repos/acme/web-app/pulls/42/comments");
      expect(post).toContain(`commit_id=${headSha}`);
      expect(post).toContain("path=app.ts");
      expect(post).toContain("line=7");
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  });

  test("uses an explicit --commit without looking up the head", async () => {
    const t = setupComments();
    try {
      const res = t.draft(["--path", "app.ts", "--line", "7", "--commit", "abc1234", "--body", "x"]);
      expect(res.exitCode).toBe(0);
      expect(t.ghCalls()).toEqual([]);

      expect((await t.approveOnly()).status).toBe("approved");
      expect(t.ghCalls()).toHaveLength(1);
      expect(t.ghCalls()[0]).toContain("commit_id=abc1234");
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  });

  test("queues nothing when the PR head cannot be resolved", () => {
    const t = setupComments({ lookupFails: true });
    try {
      const res = t.draft(["--path", "app.ts", "--line", "7", "--body", "x"]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("HTTP 404: Not Found");
      expect(loadApprovals(t.stateDir, key)).toEqual([]);
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  });

  test("refuses an incomplete or malformed location", () => {
    const t = setupComments();
    try {
      for (const location of [
        ["--path", "app.ts"],
        ["--line", "7"],
        ["--path", "app.ts", "--line", "12abc"],
        ["--path", "app.ts", "--line", "0"],
        ["--path", "app.ts", "--line", "-3"],
        ["--commit", "abc1234"],
      ]) {
        const res = t.draft([...location, "--body", "x"]);
        expect({ location, exitCode: res.exitCode }).toEqual({ location, exitCode: 2 });
        expect(res.stderr).toContain("Usage: clip draft comment");
      }
      expect(loadApprovals(t.stateDir, key)).toEqual([]);
      expect(t.ghCalls()).toEqual([]);
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  }, 15_000);

  test("fails a stored inline draft without a commit instead of posting it", async () => {
    const t = setupComments();
    try {
      enqueueApproval(t.stateDir, {
        key,
        kind: "pr-comment",
        summary: "Comment on app.ts:7",
        payload: { owner: "acme", repo: "web-app", prNumber: 42, path: "app.ts", line: 7, body: "x" },
      });
      const decided = await t.approveOnly();
      expect(decided.status).toBe("failed");
      expect(decided.error).toContain("Draft it again");
      expect(t.ghCalls()).toEqual([]);
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  });

  test("posts a comment with no location on the PR itself", async () => {
    const t = setupComments();
    try {
      expect(t.draft(["--body", "Looks good"]).exitCode).toBe(0);
      expect(t.ghCalls()).toEqual([]);

      expect((await t.approveOnly()).status).toBe("approved");
      expect(t.ghCalls()).toHaveLength(1);
      expect(t.ghCalls()[0]).toContain("repos/acme/web-app/issues/42/comments");
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  });
});
