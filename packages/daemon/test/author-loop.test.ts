import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { keyToSessionId } from "@clip/shared";
import { decideApproval, enqueueApproval, loadApprovals } from "../src/approvals.ts";
import { ensureCliLauncher } from "../src/install-host.ts";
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
  git(primaryRepo, ["add", "app.ts"]);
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
  test("creates throwaway PR worktree without disturbing primary checkout, pushes only on approval, and removes cleanly", () => {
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
      const wt = ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: primaryRepo,
        prNumber: 42,
        headRef: "fix/auth",
      });

      // Primary branch was already checked out, so worktree uses clip/pr-42 cleanly without colliding.
      expect(wt.branch).toBe("clip/pr-42");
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

      // Approve -> executes real git push to bare remote!
      const afterApprove = decideApproval(
        stateDir,
        "gh:acme/web-app#42",
        pending[0]!.id,
        "approve",
      );
      expect(afterApprove[0]!.status).toBe("approved");
      const remoteAfter = git(bareRemote, ["rev-parse", "refs/heads/fix/auth"]);
      expect(remoteAfter).toBe(newSha);

      // Cleanly remove worktree.
      removePrWorktree(primaryRepo, wt.path);
      expect(getWorktreeStatus(wt.path)).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("reopen fast-forwards a clean worktree, leaves dirty and ahead worktrees untouched", () => {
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
        const first = ensurePrWorktree(opts);
        expect(first.branch).toBe("feature");
        expect(first.headRef).toBe("feature");
        expect(git(first.path, ["rev-parse", "HEAD"])).toBe(repo.prSha);

        if (scenario === "clean-ff") {
          const next = advancePr(repo, "export const v = 3;\n");
          const second = ensurePrWorktree(opts);
          expect(git(second.path, ["rev-parse", "HEAD"])).toBe(next);
          expect(second.note).toBeUndefined();
          expect(second.dirty).toBe(false);
        } else if (scenario === "dirty") {
          fs.writeFileSync(path.join(first.path, "app.ts"), "dirty local edit\n");
          advancePr(repo, "export const v = 3;\n");
          const second = ensurePrWorktree(opts);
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
          const second = ensurePrWorktree(opts);
          expect(git(second.path, ["rev-parse", "HEAD"])).toBe(localSha);
          expect(second.note).toMatch(/not at the PR head/);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("attaches an existing local branch without resetting unpushed commits", () => {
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
      const wt = ensurePrWorktree({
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

  test("fork PR uses local clip/pr-N and refuses to push it as a new remote branch", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-fork-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root, { fork: true });
      const sessionId = keyToSessionId("gh:acme/web-app#42");
      const wt = ensurePrWorktree({
        stateDir,
        sessionId,
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      expect(wt.branch).toBe("clip/pr-42");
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
      expect(new TextDecoder().decode(draftRes.stderr)).toContain("clip/pr-42");
      expect(loadApprovals(stateDir, "gh:acme/web-app#42")).toEqual([]);
      const remoteHeads = git(repo.bareRemote, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
      expect(remoteHeads).not.toContain("clip/pr-42");
      expect(() => pushWorktreeBranch(wt.path, "clip/pr-42")).toThrow(/Refusing to push/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("never selects the remote default branch as the PR head branch", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-default-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const mainSha = git(repo.primaryRepo, ["rev-parse", "main"]);
      git(repo.bareRemote, ["update-ref", "refs/pull/42/head", mainSha]);
      const wt = ensurePrWorktree({
        stateDir,
        sessionId: keyToSessionId("gh:acme/web-app#42"),
        repoRoot: repo.primaryRepo,
        prNumber: 42,
      });
      expect(wt.headRef).toBeUndefined();
      expect(wt.branch).toBe("clip/pr-42");
      expect(git(wt.path, ["rev-parse", "HEAD"])).toBe(mainSha);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("prefers the matching branch and rejects ambiguous non-default matches", () => {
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

      const ambiguous = ensurePrWorktree({
        ...sharedOpts,
        sessionId: keyToSessionId("gh:acme/web-app#42-ambiguous"),
      });
      expect(ambiguous.headRef).toBeUndefined();
      expect(ambiguous.branch).toBe("clip/pr-42");

      const preferred = ensurePrWorktree({
        ...sharedOpts,
        sessionId: keyToSessionId("gh:acme/web-app#42-preferred"),
        headRef: "feature",
      });
      expect(preferred.headRef).toBe("feature");
      expect(preferred.branch).toBe("feature");

      const reopened = ensurePrWorktree({
        ...sharedOpts,
        sessionId: keyToSessionId("gh:acme/web-app#42-preferred"),
      });
      expect(reopened.headRef).toBe("feature");
      expect(reopened.branch).toBe("feature");

      const reopenedWithHint = ensurePrWorktree({
        ...sharedOpts,
        sessionId: keyToSessionId("gh:acme/web-app#42-ambiguous"),
        headRef: "other",
      });
      expect(reopenedWithHint.headRef).toBe("other");
      expect(reopenedWithHint.branch).toBe("clip/pr-42");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("refresh leaves worktrees on other branches or detached HEAD untouched with a note", () => {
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
        const first = ensurePrWorktree(opts);
        expect(first.branch).toBe("feature");
        if (scenario === "other-branch") {
          git(first.path, ["checkout", "-b", "side"]);
        } else {
          git(first.path, ["checkout", "--detach", "HEAD"]);
        }
        advancePr(repo, "export const v = 3;\n");

        const second = ensurePrWorktree(opts);
        expect(git(second.path, ["rev-parse", "HEAD"])).toBe(repo.prSha);
        expect(second.branch).toBe(scenario === "other-branch" ? "side" : "HEAD");
        expect(second.note).toMatch(/not at the PR head/);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("clip pr worktree commands prefer CLIP_WORKTREE_ID over CLIP_ARTIFACT_ID", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-wt-env-id-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      const repo = setupPrFixture(root);
      const worktreeId = keyToSessionId("gh:acme/web-app#42");
      const wt = ensurePrWorktree({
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

  test("rejecting a drafted PR reply marks it rejected without calling executor", () => {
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
      const list = decideApproval(stateDir, "gh:acme/web-app#42", item.id, "reject", {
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
