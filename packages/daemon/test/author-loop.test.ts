import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { keyToSessionId } from "@clip/shared";
import { decideApproval, enqueueApproval, loadApprovals } from "../src/approvals.ts";
import { ensureCliLauncher } from "../src/install-host.ts";
import { ensurePrWorktree, getWorktreeStatus, removePrWorktree } from "../src/worktrees.ts";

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
