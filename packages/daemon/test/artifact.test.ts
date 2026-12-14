import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { parseArtifact } from "@clip/shared";
import { matchLocalRepo, parseGitRemoteUrl, parseSshAliases } from "../src/repo-match.ts";

describe("parseArtifact", () => {
  test("parses GitHub PR URLs across tabs (/changes, /files, /commits, /checks)", () => {
    for (const suffix of ["", "/changes", "/files", "/commits", "/checks"]) {
      const a = parseArtifact(
        `https://github.com/acme/web-app/pull/42${suffix}`,
        "fix(auth): validate session token · Pull Request #42",
      );
      expect(a.kind).toBe("github-pr");
      expect(a.key).toBe("gh:acme/web-app#42");
      expect(a.label).toBe("web-app#42");
      expect(a.number).toBe(42);
      expect(a.repo).toEqual({
        host: "github.com",
        owner: "acme",
        repo: "web-app",
      });
    }
  });

  test("parses GHE PR, GitHub issue, Actions run, and repo URLs", () => {
    const ghe = parseArtifact("https://github.corp.example/team/svc/pull/9/files");
    expect(ghe.kind).toBe("github-pr");
    expect(ghe.key).toBe("gh:github.corp.example/team/svc#9");
    expect(ghe.repo?.host).toBe("github.corp.example");

    const issue = parseArtifact("https://github.com/org/repo/issues/88");
    expect(issue.kind).toBe("github-issue");
    expect(issue.key).toBe("gh:org/repo!issue-88");

    const run = parseArtifact("https://github.com/org/repo/actions/runs/123456789/job/999");
    expect(run.kind).toBe("github-run");
    expect(run.key).toBe("gh:org/repo@run-123456789");
    expect(run.runId).toBe("123456789");

    const repo = parseArtifact("https://github.com/org/repo/blob/main/src/index.ts");
    expect(repo.kind).toBe("github-repo");
    expect(repo.key).toBe("gh:org/repo");
    expect(repo.label).toBe("org/repo");
  });

  test("parses Jira, Confluence, Notion, Slack, and Figma artifacts", () => {
    const j1 = parseArtifact("https://acme.atlassian.net/browse/PROJ-123");
    expect(j1.kind).toBe("jira");
    expect(j1.key).toBe("jira:PROJ-123");
    expect(j1.label).toBe("PROJ-123");

    const j2 = parseArtifact(
      "https://acme.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-42",
    );
    expect(j2.kind).toBe("jira");
    expect(j2.key).toBe("jira:PROJ-42");

    const notion = parseArtifact(
      "https://www.notion.so/myteam/Auth-TDD-0123456789abcdef0123456789abcdef",
      "Auth TDD | Notion",
    );
    expect(notion.kind).toBe("notion");
    expect(notion.key).toBe("notion:0123456789abcdef0123456789abcdef");
    expect(notion.label).toBe("Auth TDD");

    const appNotion = parseArtifact(
      "https://app.notion.com/p/acme/Platform-Architecture-fedcba9876543210fedcba9876543210",
      "Platform Architecture",
    );
    expect(appNotion.kind).toBe("notion");
    expect(appNotion.key).toBe("notion:fedcba9876543210fedcba9876543210");
    expect(appNotion.label).toBe("Platform Architecture");

    const confluence = parseArtifact(
      "https://acme.atlassian.net/wiki/spaces/ENG/pages/1020304050/Create+and+Update+Package+Repositories",
      "Create and Update Package Repositories - ENG - Confluence",
    );
    expect(confluence.kind).toBe("confluence");
    expect(confluence.key).toBe("confluence:1020304050");
    expect(confluence.label).toBe("Create and Update Package Repositories".slice(0, 35) + "…");

    const slack = parseArtifact(
      "https://acme.slack.com/archives/C01234ABCD/p1700000000123456",
      "(2) #eng-platform | Acme | Slack",
    );
    expect(slack.kind).toBe("slack");
    expect(slack.key).toBe("slack:C01234ABCD:1700000000123456");
    expect(slack.label).toBe("#eng-platform");

    const figma = parseArtifact(
      "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Design-System?node-id=101-202",
      "Design System – Figma",
    );
    expect(figma.kind).toBe("figma");
    expect(figma.key).toBe("figma:AbCdEfGhIjKlMnOpQrStUv:101-202");
    expect(figma.label).toBe("Design System");
  });

  test("falls back to generic page or scratch for internal URLs", () => {
    const page = parseArtifact("https://docs.example.com/guide/intro/");
    expect(page.kind).toBe("page");
    expect(page.key).toBe("page:docs.example.com/guide/intro");
    expect(page.label).toBe("docs.example.com");

    expect(parseArtifact("chrome://extensions").kind).toBe("scratch");
    expect(parseArtifact("").key).toBe("scratch");
  });
});

describe("repo matching", () => {
  test("parses HTTPS, SSH, and ~/.ssh/config aliased git remote URLs", () => {
    const aliases = parseSshAliases(`
      Host github-work
        HostName github.com
        User git
    `);

    expect(parseGitRemoteUrl("https://github.com/acme/web-app.git")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "web-app",
    });
    expect(parseGitRemoteUrl("git@github.com:acme/web-app.git")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "web-app",
    });
    expect(parseGitRemoteUrl("ssh://git@github.com/acme/web-app")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "web-app",
    });
    expect(parseGitRemoteUrl("git@github-work:acme/web-app.git", aliases)).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "web-app",
    });
  });

  test("matches local primary checkout, worktree pointer, and overrides", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-repo-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });

    try {
      const primary = path.join(root, "web-app");
      fs.mkdirSync(path.join(primary, ".git", "worktrees", "pr-42"), { recursive: true });
      fs.writeFileSync(
        path.join(primary, ".git", "config"),
        `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:acme/web-app.git\n`,
        "utf8",
      );

      // Worktree pointing at primary's .git/worktrees/pr-42
      const wt = path.join(root, "wt-42");
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(
        path.join(primary, ".git", "worktrees", "pr-42", "commondir"),
        "../..\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(wt, ".git"),
        `gitdir: ${path.join(primary, ".git", "worktrees", "pr-42")}\n`,
        "utf8",
      );

      const ref = { host: "github.com", owner: "acme", repo: "web-app" };

      // Primary checkout preferred over worktree.
      expect(matchLocalRepo(ref, stateDir, { roots: [root], noCache: true })).toBe(primary);

      // Worktree alone matches when primary is not in roots.
      expect(matchLocalRepo(ref, stateDir, { roots: [wt], noCache: true })).toBe(wt);

      // Explicit override wins.
      expect(
        matchLocalRepo(ref, stateDir, {
          roots: [root],
          overrides: { "acme/web-app": wt },
          noCache: true,
        }),
      ).toBe(wt);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
