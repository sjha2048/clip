import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { keyToSessionId, parseArtifact } from "@clip/shared";
import { ensureCliLauncher } from "../src/install-host.ts";
import {
  appendMemoryEntry,
  ensureArtifactMemory,
  recallAcrossState,
  recordVisitAndComputeDelta,
} from "../src/memory.ts";
import { workstreamsDir } from "../src/paths.ts";
import {
  getWorkstreamForArtifact,
  linkArtifactToWorkstream,
  listWorkstreams,
} from "../src/workstreams.ts";
import { writeArtifactContext } from "../src/context.ts";

describe("artifact memory and deterministic lastSeen delta", () => {
  test("creates memory.md once and appends entries under the matching sections", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-mem-"));
    try {
      const memFile = ensureArtifactMemory(
        stateDir,
        "clip-gh-org-repo-42",
        "gh:org/repo#42",
        "repo#42",
      );
      appendMemoryEntry(memFile, "decisions", "Keep v1 endpoint backward compatible");
      appendMemoryEntry(memFile, "dismissed", "False positive null check (reason: guaranteed by schema)");
      appendMemoryEntry(memFile, "questions", "Confirm rollout window before deploy");

      // Calling ensureArtifactMemory again must never overwrite existing content.
      ensureArtifactMemory(stateDir, "clip-gh-org-repo-42", "gh:org/repo#42", "repo#42");

      const content = fs.readFileSync(memFile, "utf8");
      expect(content).toContain("Keep v1 endpoint backward compatible");
      expect(content).toContain("False positive null check (reason: guaranteed by schema)");
      expect(content).toContain("Confirm rollout window before deploy");
      expect(content.indexOf("## Decisions")).toBeLessThan(
        content.indexOf("Keep v1 endpoint backward compatible"),
      );
      expect(content.indexOf("Keep v1 endpoint backward compatible")).toBeLessThan(
        content.indexOf("## Dismissed Findings"),
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("appending to an unreadable memory.md fails without writing anything", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-mem-unreadable-"));
    try {
      const memFile = path.join(stateDir, "memory.md");
      fs.mkdirSync(memFile);

      expect(() => appendMemoryEntry(memFile, "notes", "Keep me")).toThrow("EISDIR");
      expect(fs.readdirSync(stateDir)).toEqual(["memory.md"]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("computes deterministic delta.md on revisit when content or URL changes", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-delta-"));
    try {
      const artifact = parseArtifact(
        "https://github.com/acme/web-app/pull/42",
        "fix(auth): validate scopes",
      );
      const sessionId = keyToSessionId(artifact.key);

      // First visit: no delta yet.
      const v1 = recordVisitAndComputeDelta(stateDir, sessionId, {
        key: artifact.key,
        artifact,
        context: {
          url: "https://github.com/acme/web-app/pull/42",
          title: "fix(auth): validate scopes",
          text: "line A\nline B\nold comment",
          capturedAt: Date.now() - 60_000,
        },
      });
      expect(v1.deltaFile).toBeUndefined();
      expect(v1.state.visitCount).toBe(1);

      // Second visit: URL moved to /changes and new reviewer comment appeared.
      const v2 = recordVisitAndComputeDelta(stateDir, sessionId, {
        key: artifact.key,
        artifact,
        context: {
          url: "https://github.com/acme/web-app/pull/42/changes",
          title: "fix(auth): validate scopes",
          text: "line A\nline B\nreviewer: please rename scope",
          capturedAt: Date.now(),
        },
      });
      expect(v2.deltaFile).toBeDefined();
      expect(v2.state.visitCount).toBe(2);

      const delta = fs.readFileSync(v2.deltaFile!, "utf8");
      expect(delta).toContain("URL changed");
      expect(delta).toContain("+ reviewer: please rename scope");
      expect(delta).toContain("- old comment");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("workstreams and clip CLI", () => {
  test("links Notion TDD and GitHub PR into one workstream and injects siblings into prompt.txt", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-ws-"));
    try {
      const notion = parseArtifact(
        "https://app.notion.com/p/acme/Auth-Redesign-0123456789abcdef0123456789abcdef",
        "Auth Redesign",
      );
      const pr = parseArtifact(
        "https://github.com/acme/web-app/pull/42/changes",
        "fix(auth)",
      );

      linkArtifactToWorkstream(
        stateDir,
        {
          key: notion.key,
          sessionId: keyToSessionId(notion.key),
          label: notion.label,
          kind: notion.kind,
          url: notion.url,
        },
        "Auth Redesign",
      );
      const { workstream } = linkArtifactToWorkstream(
        stateDir,
        {
          key: pr.key,
          sessionId: keyToSessionId(pr.key),
          label: pr.label,
          kind: pr.kind,
          url: pr.url,
          repoRoot: "/tmp/web-app",
        },
        "Auth Redesign",
      );

      expect(workstream?.id).toBe("auth-redesign");
      expect(workstream?.artifacts.length).toBe(2);
      expect(listWorkstreams(stateDir).length).toBe(1);
      expect(getWorkstreamForArtifact(stateDir, notion.key)?.id).toBe("auth-redesign");

      const { promptFile } = writeArtifactContext(stateDir, keyToSessionId(notion.key), {
        key: notion.key,
        artifact: notion,
        workstream,
      });
      const prompt = fs.readFileSync(promptFile, "utf8");
      expect(prompt).toContain('Linked workstream: "Auth Redesign"');
      expect(prompt).toContain("gh:acme/web-app#42");
      expect(prompt).toContain("repo=/tmp/web-app");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("linking into an unreadable workstream fails and changes nothing", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-ws-corrupt-"));
    try {
      const entry = {
        key: "jira:PROJ-1",
        sessionId: keyToSessionId("jira:PROJ-1"),
        label: "PROJ-1",
        kind: "jira" as const,
      };
      linkArtifactToWorkstream(stateDir, entry, "Old");
      const oldFile = path.join(workstreamsDir(stateDir), "old.json");
      const oldBytes = fs.readFileSync(oldFile, "utf8");
      const newFile = path.join(workstreamsDir(stateDir), "new.json");

      for (const corrupt of ['{"id":"new","artifacts":[', '{"id":"new"}']) {
        fs.writeFileSync(newFile, corrupt);

        expect(() => linkArtifactToWorkstream(stateDir, entry, "New")).toThrow(newFile);
        expect(fs.readFileSync(newFile, "utf8")).toBe(corrupt);
        expect(fs.readFileSync(oldFile, "utf8")).toBe(oldBytes);
        expect(fs.existsSync(path.join(workstreamsDir(stateDir), "new.md"))).toBe(false);
      }

      fs.rmSync(newFile);
      linkArtifactToWorkstream(stateDir, entry, "New");
      expect(getWorkstreamForArtifact(stateDir, entry.key)?.id).toBe("new");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("clip CLI manages memory, workstreams, and recall across artifacts", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-cli-"));
    try {
      const cliBin = ensureCliLauncher(stateDir);
      const env = {
        ...process.env,
        CLIP_STATE_DIR: stateDir,
        CLIP_ARTIFACT_KEY: "jira:PROJ-123",
        CLIP_ARTIFACT_KIND: "jira",
        CLIP_PAGE_URL: "https://acme.atlassian.net/browse/PROJ-123",
        CLIP_PAGE_TITLE: "PROJ-123 Auth scope validation",
      };

      const run = (args: string[]) => {
        const res = Bun.spawnSync([cliBin, ...args], { env, stdout: "pipe", stderr: "pipe" });
        if (res.exitCode !== 0) {
          throw new Error(
            `clip ${args.join(" ")} failed (${res.exitCode}): ${new TextDecoder().decode(res.stderr)}`,
          );
        }
        return new TextDecoder().decode(res.stdout);
      };

      run(["memory", "add", "decisions", "Use batch-tagger backfill script for migration"]);
      run(["memory", "dismiss", "Unused export warning", "--reason", "invoked dynamically by worker"]);
      run(["link", "Auth Redesign"]);

      const memOut = run(["memory", "show"]);
      expect(memOut).toContain("batch-tagger backfill script");
      expect(memOut).toContain("invoked dynamically by worker");

      const wsOut = run(["workstream"]);
      expect(wsOut).toContain("Auth Redesign");
      expect(wsOut).toContain("jira:PROJ-123");

      const recallOut = run(["recall", "batch-tagger", "script"]);
      expect(recallOut).toContain("batch-tagger backfill script");

      const directHits = recallAcrossState(stateDir, "dynamically by worker");
      expect(directHits.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
