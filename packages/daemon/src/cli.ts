#!/usr/bin/env bun
import fs from "node:fs";
import { keyToSessionId, type ArtifactKind } from "@clip/shared";
import { enqueueApproval, loadApprovals } from "./approvals.ts";
import { installHost, parseInstallHostArgs } from "./install-host.ts";
import { fetchPrThreads } from "./github.ts";
import {
  appendMemoryEntry,
  ensureArtifactMemory,
  recallAcrossState,
  type MemorySection,
} from "./memory.ts";
import {
  contextMarkdownPath,
  deltaMarkdownPath,
  getStateDir,
  memoryMarkdownPath,
  prWorktreePath,
  socketPath,
} from "./paths.ts";
import {
  getWorkstreamForArtifact,
  linkArtifactToWorkstream,
  listWorkstreams,
} from "./workstreams.ts";
import { ensurePrWorktree, getWorktreeStatus, removePrWorktree } from "./worktrees.ts";

const VALID_SECTIONS: Record<string, MemorySection> = {
  decisions: "decisions",
  decision: "decisions",
  dismissed: "dismissed",
  dismiss: "dismissed",
  questions: "questions",
  question: "questions",
  notes: "notes",
  note: "notes",
};

function printHelp(): void {
  console.log(`clip - artifact context, memory, and workstream CLI

Usage:
  clip install-host [--dir <path>] [--extension-id <id>]
                                                   Register Chrome native messaging host
  clip status                                      Show active artifact, paths, and workstream
  clip context                                     Print current page snapshot (context.md)
  clip memory [show]                               Print artifact memory (memory.md)
  clip memory add <decisions|dismissed|questions|notes> <text...>
                                                   Append an entry to artifact memory
  clip memory dismiss <finding> [--reason <why>]   Record a dismissed review finding
  clip delta                                       Print changes since last visit (delta.md)
  clip link <workstream-name>                      Link current artifact to a workstream
  clip unlink                                      Unlink current artifact from its workstream
  clip workstream [list]                           Show linked workstream siblings or list all
  clip recall <query...>                           Search all artifact memories and contexts
  clip pr threads [--json]                         List unresolved GitHub PR review threads
  clip pr worktree [status|create|remove]          Manage throwaway git worktree for this PR
  clip draft reply --comment-id <id> [--thread-id <gid>] [--resolve] --body <text>
                                                   Queue a PR thread reply for user approval
  clip draft comment [--path <f> --line <n>] --body <text>
                                                   Queue a PR comment for user approval
  clip draft push [--branch <name>]                Queue a git push from this worktree for approval
  clip approvals                                   List pending/decided outbound approvals`);
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function resolvePrEnv(): { host: string; owner: string; repo: string; number: number } {
  const owner = process.env.CLIP_PR_OWNER;
  const repo = process.env.CLIP_PR_REPO;
  const rawNum = process.env.CLIP_PR_NUMBER;
  const num = rawNum ? Number.parseInt(rawNum, 10) : Number.NaN;
  if (!owner || !repo || !Number.isInteger(num) || num <= 0) {
    throw new Error("Current session is not bound to a GitHub pull request");
  }
  return { host: process.env.CLIP_PR_HOST || "github.com", owner, repo, number: num };
}

async function notifyDaemonApprovals(stateDir: string, key: string): Promise<void> {
  const sock = socketPath(stateDir);
  if (!fs.existsSync(sock)) return;
  try {
    const done = Promise.withResolvers<void>();
    const timer = setTimeout(() => done.resolve(), 300);
    const socket = await Bun.connect({
      unix: sock,
      socket: {
        open(s) {
          s.write(`${JSON.stringify({ type: "notify_approvals", key })}\n`);
          s.end();
        },
        data() {},
        close() {
          clearTimeout(timer);
          done.resolve();
        },
        error() {
          clearTimeout(timer);
          done.resolve();
        },
      },
    });
    await done.promise;
    try {
      socket.end();
    } catch {
      // Ignore.
    }
  } catch {
    // Daemon may not be running in standalone CLI usage.
  }
}

function resolveCurrentArtifact(stateDir: string): {
  key: string;
  sessionId: string;
  kind: ArtifactKind;
  url?: string;
  title?: string;
  repoRoot?: string;
  contextFile: string;
  memoryFile: string;
  deltaFile: string;
} {
  const key = process.env.CLIP_ARTIFACT_KEY || "scratch";
  const sessionId = keyToSessionId(key);
  const kind = (process.env.CLIP_ARTIFACT_KIND as ArtifactKind) || "scratch";
  const contextFile = process.env.CLIP_CONTEXT_FILE || contextMarkdownPath(sessionId, stateDir);
  const memoryFile = process.env.CLIP_MEMORY_FILE || memoryMarkdownPath(sessionId, stateDir);
  const deltaFile = process.env.CLIP_DELTA_FILE || deltaMarkdownPath(sessionId, stateDir);

  return {
    key,
    sessionId,
    kind,
    url: process.env.CLIP_PAGE_URL || undefined,
    title: process.env.CLIP_PAGE_TITLE || undefined,
    repoRoot: process.env.CLIP_REPO_ROOT || undefined,
    contextFile,
    memoryFile,
    deltaFile,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const stateDir = getStateDir();

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "install-host") {
    const { dirs, extensionIds } = parseInstallHostArgs(args.slice(1));
    const result = installHost({ stateDir, dirs, extensionIds });
    console.log(`Installed launcher: ${result.launcherPath}`);
    console.log(`Installed CLI:      ${result.cliPath}`);
    if (result.manifestPaths.length === 0) {
      console.log("No browser data directories found. Pass --dir <path> to specify a target.");
    } else {
      for (const manifestPath of result.manifestPaths) {
        console.log(`Installed manifest: ${manifestPath}`);
      }
    }
    return;
  }

  const cur = resolveCurrentArtifact(stateDir);

  switch (cmd) {
    case "status": {
      const ws = getWorkstreamForArtifact(stateDir, cur.key);
      console.log(`artifact:   ${cur.key} (${cur.kind})`);
      if (cur.url) console.log(`url:        ${cur.url}`);
      if (cur.repoRoot) console.log(`repo:       ${cur.repoRoot}`);
      console.log(`context:    ${cur.contextFile}`);
      console.log(`memory:     ${cur.memoryFile}`);
      if (fs.existsSync(cur.deltaFile)) console.log(`delta:      ${cur.deltaFile}`);
      if (ws) {
        console.log(`workstream: ${ws.name} (${ws.id}, ${ws.artifacts.length} artifacts)`);
        console.log(`ws_memory:  ${ws.memoryFile}`);
      }
      return;
    }

    case "context": {
      if (!fs.existsSync(cur.contextFile)) {
        console.error(`No context file at ${cur.contextFile}`);
        process.exit(1);
      }
      process.stdout.write(fs.readFileSync(cur.contextFile, "utf8"));
      return;
    }

    case "delta": {
      if (!fs.existsSync(cur.deltaFile)) {
        console.log("No changes recorded since last visit.");
        return;
      }
      process.stdout.write(fs.readFileSync(cur.deltaFile, "utf8"));
      return;
    }

    case "memory": {
      const sub = args[1];
      const memFile = ensureArtifactMemory(stateDir, cur.sessionId, cur.key, cur.title || cur.key);

      if (!sub || sub === "show") {
        process.stdout.write(fs.readFileSync(memFile, "utf8"));
        return;
      }

      if (sub === "add") {
        const rawSec = (args[2] || "").toLowerCase();
        const section = VALID_SECTIONS[rawSec];
        if (!section) {
          console.error(`Invalid section "${args[2] ?? ""}". Use: decisions, dismissed, questions, notes`);
          process.exit(2);
        }
        const text = args.slice(3).join(" ").trim();
        if (!text) {
          console.error("Usage: clip memory add <section> <text>");
          process.exit(2);
        }
        appendMemoryEntry(memFile, section, text);
        console.log(`Added to ${section}: ${memFile}`);
        return;
      }

      if (sub === "dismiss") {
        const rest = args.slice(2);
        const reasonIdx = rest.indexOf("--reason");
        let finding: string;
        let reason = "";
        if (reasonIdx !== -1) {
          finding = rest.slice(0, reasonIdx).join(" ").trim();
          reason = rest.slice(reasonIdx + 1).join(" ").trim();
        } else {
          finding = rest.join(" ").trim();
        }
        if (!finding) {
          console.error("Usage: clip memory dismiss <finding> [--reason <why>]");
          process.exit(2);
        }
        const entry = reason ? `${finding} (reason: ${reason})` : finding;
        appendMemoryEntry(memFile, "dismissed", entry);
        console.log(`Dismissed finding recorded in ${memFile}`);
        return;
      }

      console.error(`Unknown memory subcommand: ${sub}`);
      process.exit(2);
    }

    case "link": {
      const wsName = args.slice(1).join(" ").trim();
      if (!wsName) {
        console.error("Usage: clip link <workstream-name>");
        process.exit(2);
      }
      const { workstream } = linkArtifactToWorkstream(
        stateDir,
        {
          key: cur.key,
          sessionId: cur.sessionId,
          label: cur.title || cur.key,
          kind: cur.kind,
          url: cur.url,
          repoRoot: cur.repoRoot,
        },
        wsName,
      );
      if (workstream) {
        console.log(`Linked ${cur.key} to workstream "${workstream.name}" (${workstream.id})`);
      }
      return;
    }

    case "unlink": {
      linkArtifactToWorkstream(
        stateDir,
        {
          key: cur.key,
          sessionId: cur.sessionId,
          label: cur.title || cur.key,
          kind: cur.kind,
          url: cur.url,
          repoRoot: cur.repoRoot,
        },
        null,
      );
      console.log(`Unlinked ${cur.key}`);
      return;
    }

    case "workstream": {
      if (args[1] === "list") {
        const all = listWorkstreams(stateDir);
        if (all.length === 0) {
          console.log("No workstreams.");
          return;
        }
        for (const ws of all) {
          console.log(`${ws.id} (${ws.name}): ${ws.artifacts.length} artifacts -> ${ws.memoryFile}`);
        }
        return;
      }
      const ws = getWorkstreamForArtifact(stateDir, cur.key);
      if (!ws) {
        console.log(`Artifact ${cur.key} is not linked to a workstream. Run: clip link <name>`);
        return;
      }
      console.log(`Workstream: ${ws.name} (${ws.id})`);
      console.log(`Shared notes: ${ws.memoryFile}`);
      console.log("Artifacts:");
      for (const a of ws.artifacts) {
        const mem = memoryMarkdownPath(a.sessionId, stateDir);
        const ctx = contextMarkdownPath(a.sessionId, stateDir);
        console.log(`  - ${a.key} (${a.kind}): ${a.label}`);
        if (a.url) console.log(`    url:     ${a.url}`);
        if (a.repoRoot) console.log(`    repo:    ${a.repoRoot}`);
        console.log(`    memory:  ${mem}`);
        console.log(`    context: ${ctx}`);
      }
      return;
    }

    case "recall": {
      const query = args.slice(1).join(" ").trim();
      if (!query) {
        console.error("Usage: clip recall <query>");
        process.exit(2);
      }
      const hits = recallAcrossState(stateDir, query, 25);
      if (hits.length === 0) {
        console.log(`No matches for "${query}".`);
        return;
      }
      for (const hit of hits) {
        console.log(`${hit.file}:${hit.line}: ${hit.text}`);
      }
      return;
    }

    case "pr": {
      const sub = args[1];
      const pr = resolvePrEnv();

      if (sub === "threads") {
        const res = fetchPrThreads({ host: pr.host, owner: pr.owner, repo: pr.repo }, pr.number);
        const unresolved = res.threads.filter((t) => !t.isResolved);
        if (args.includes("--json")) {
          console.log(JSON.stringify({ pr: res.pr, threads: unresolved }, null, 2));
          return;
        }
        if (unresolved.length === 0) {
          console.log(`No unresolved review threads on ${pr.owner}/${pr.repo}#${pr.number}.`);
          return;
        }
        for (const t of unresolved) {
          const loc = t.line ? `${t.path}:${t.line}` : t.path;
          console.log(`- ${loc} [commentId=${t.commentId} threadId=${t.id}]`);
          for (const c of t.comments) {
            console.log(`    @${c.author}: ${c.body.replace(/\s+/g, " ").trim().slice(0, 240)}`);
          }
        }
        return;
      }

      if (sub === "worktree") {
        const action = args[2] || "status";
        const wtPath = prWorktreePath(cur.sessionId, stateDir);

        if (action === "status") {
          const st = getWorktreeStatus(wtPath);
          if (!st) {
            console.log("No throwaway worktree active for this PR.");
            return;
          }
          console.log(`path:   ${st.path}`);
          console.log(`branch: ${st.branch}`);
          console.log(`head:   ${st.headSha}`);
          console.log(`dirty:  ${st.dirty}`);
          return;
        }

        if (action === "create") {
          if (!cur.repoRoot) {
            console.error("No local git checkout matched for this PR.");
            process.exit(1);
          }
          let headRef = process.env.CLIP_PR_BRANCH || getFlag(args, "--branch");
          if (!headRef) {
            try {
              const info = fetchPrThreads(
                { host: pr.host, owner: pr.owner, repo: pr.repo },
                pr.number,
              );
              headRef = info.pr.headRefName;
            } catch {
              // Fall back to pull/<num>/head fetch.
            }
          }
          const wt = ensurePrWorktree({
            stateDir,
            sessionId: cur.sessionId,
            repoRoot: cur.repoRoot,
            prNumber: pr.number,
            headRef,
          });
          console.log(`Worktree ready: ${wt.path} (${wt.branch} @ ${wt.headSha})`);
          return;
        }

        if (action === "remove") {
          if (!cur.repoRoot) {
            console.error("No local git checkout matched for this PR.");
            process.exit(1);
          }
          removePrWorktree(cur.repoRoot, wtPath, { force: args.includes("--force") });
          console.log(`Removed worktree: ${wtPath}`);
          return;
        }

        console.error(`Unknown pr worktree action: ${action}`);
        process.exit(2);
      }

      console.error(`Unknown pr subcommand: ${sub ?? ""}`);
      process.exit(2);
    }

    case "draft": {
      const sub = args[1];

      if (sub === "reply") {
        const pr = resolvePrEnv();
        const rawCid = getFlag(args, "--comment-id");
        const commentId = rawCid ? Number.parseInt(rawCid, 10) : Number.NaN;
        const threadId = getFlag(args, "--thread-id");
        const resolveThread = args.includes("--resolve");
        const body = getFlag(args, "--body")?.trim();
        if (!Number.isInteger(commentId) || !body) {
          console.error(
            "Usage: clip draft reply --comment-id <id> [--thread-id <gid>] [--resolve] --body <text>",
          );
          process.exit(2);
        }
        const suffix = resolveThread ? " + resolve" : "";
        const item = enqueueApproval(stateDir, {
          key: cur.key,
          kind: "pr-reply",
          summary: `Reply on ${pr.repo}#${pr.number} (comment ${commentId})${suffix}`,
          payload: {
            host: pr.host,
            owner: pr.owner,
            repo: pr.repo,
            prNumber: pr.number,
            commentId,
            threadId,
            resolveThread,
            body,
          },
        });
        await notifyDaemonApprovals(stateDir, cur.key);
        console.log(`Queued approval ${item.id}: ${item.summary}`);
        return;
      }

      if (sub === "comment") {
        const pr = resolvePrEnv();
        const body = getFlag(args, "--body")?.trim();
        const filePath = getFlag(args, "--path");
        const rawLine = getFlag(args, "--line");
        const line = rawLine ? Number.parseInt(rawLine, 10) : undefined;
        const commitSha = getFlag(args, "--commit");
        if (!body) {
          console.error(
            "Usage: clip draft comment [--path <file> --line <n> --commit <sha>] --body <text>",
          );
          process.exit(2);
        }
        const loc = filePath ? `${filePath}${line ? `:${line}` : ""}` : `${pr.repo}#${pr.number}`;
        const item = enqueueApproval(stateDir, {
          key: cur.key,
          kind: "pr-comment",
          summary: `Comment on ${loc}`,
          payload: {
            host: pr.host,
            owner: pr.owner,
            repo: pr.repo,
            prNumber: pr.number,
            path: filePath,
            line,
            commitSha,
            body,
          },
        });
        await notifyDaemonApprovals(stateDir, cur.key);
        console.log(`Queued approval ${item.id}: ${item.summary}`);
        return;
      }

      if (sub === "push") {
        const wtPath =
          getFlag(args, "--worktree") || process.env.CLIP_WORKTREE_PATH || process.cwd();
        const st = getWorktreeStatus(wtPath);
        if (!st) {
          console.error(`Not a valid git worktree: ${wtPath}`);
          process.exit(1);
        }
        if (st.dirty) {
          console.error("Worktree has uncommitted changes. Commit before drafting a push.");
          process.exit(1);
        }
        const targetBranch =
          getFlag(args, "--branch") || process.env.CLIP_PR_BRANCH || st.branch;
        if (!targetBranch || targetBranch === "HEAD") {
          console.error("Could not determine target branch. Pass --branch <name>.");
          process.exit(2);
        }
        const item = enqueueApproval(stateDir, {
          key: cur.key,
          kind: "git-push",
          summary: `Push ${st.headSha} to origin/${targetBranch}`,
          payload: {
            worktreePath: st.path,
            branch: targetBranch,
            commitSha: st.headSha,
          },
        });
        await notifyDaemonApprovals(stateDir, cur.key);
        console.log(`Queued approval ${item.id}: ${item.summary}`);
        return;
      }

      console.error(`Unknown draft subcommand: ${sub ?? ""}`);
      process.exit(2);
    }

    case "approvals": {
      const list = loadApprovals(stateDir, cur.key);
      if (list.length === 0) {
        console.log("No approvals recorded for this artifact.");
        return;
      }
      for (const a of list) {
        console.log(`[${a.status}] ${a.id} (${a.kind}): ${a.summary}`);
        if (a.result) console.log(`  result: ${a.result}`);
        if (a.error) console.log(`  error:  ${a.error}`);
      }
      return;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(2);
  }
}

if (import.meta.main) {
  await main();
}
