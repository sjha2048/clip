import type { PrThread, RepoRef } from "@clip/shared";

interface PrMetadata {
  title: string;
  state: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
}

interface PrThreadsResponse {
  pr: PrMetadata;
  threads: PrThread[];
}

const PR_THREADS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      title
      state
      headRefName
      headRefOid
      baseRefName
      reviewThreads(first: 50) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 20) {
            nodes {
              databaseId
              author { login }
              body
              createdAt
              url
            }
          }
        }
      }
    }
  }
}
`;

const RESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`;

function runGh(
  args: string[],
  env: Record<string, string>,
): { ok: boolean; stdout: string; stderr: string } {
  const res = Bun.spawnSync(["gh", ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: res.exitCode === 0,
    stdout: new TextDecoder().decode(res.stdout).trim(),
    stderr: new TextDecoder().decode(res.stderr).trim(),
  };
}

function hostArgs(host?: string): string[] {
  if (!host || host === "github.com") return [];
  return ["--hostname", host];
}

export function fetchPrThreads(
  repo: RepoRef,
  prNumber: number,
  env: Record<string, string> = process.env as Record<string, string>,
): PrThreadsResponse {
  const res = runGh(
    [
      "api",
      "graphql",
      ...hostArgs(repo.host),
      "-f",
      `query=${PR_THREADS_QUERY}`,
      "-f",
      `owner=${repo.owner}`,
      "-f",
      `repo=${repo.repo}`,
      "-F",
      `number=${prNumber}`,
    ],
    env,
  );

  if (!res.ok) {
    throw new Error(`gh api graphql failed: ${res.stderr || res.stdout}`);
  }

  const parsed = JSON.parse(res.stdout) as {
    data?: {
      repository?: {
        pullRequest?: {
          title: string;
          state: string;
          headRefName: string;
          headRefOid: string;
          baseRefName: string;
          reviewThreads?: {
            nodes?: Array<{
              id: string;
              isResolved: boolean;
              isOutdated: boolean;
              path: string;
              line: number | null;
              comments?: {
                nodes?: Array<{
                  databaseId: number;
                  author?: { login?: string } | null;
                  body: string;
                  createdAt: string;
                  url?: string;
                }>;
              };
            }>;
          };
        };
      };
    };
  };

  const pr = parsed.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`Pull request ${repo.owner}/${repo.repo}#${prNumber} not found`);
  }

  const threads: PrThread[] = [];
  for (const node of pr.reviewThreads?.nodes ?? []) {
    const comments = (node.comments?.nodes ?? []).map((c) => ({
      id: c.databaseId,
      author: c.author?.login ?? "ghost",
      body: c.body,
      createdAt: c.createdAt,
      url: c.url,
    }));
    if (comments.length === 0) continue;
    threads.push({
      id: node.id,
      commentId: comments[0]!.id,
      path: node.path,
      line: node.line,
      isResolved: node.isResolved,
      isOutdated: node.isOutdated,
      comments,
    });
  }

  return {
    pr: {
      title: pr.title,
      state: pr.state,
      headRefName: pr.headRefName,
      headRefOid: pr.headRefOid,
      baseRefName: pr.baseRefName,
    },
    threads,
  };
}

export function fetchPrHeadSha(
  repo: RepoRef,
  prNumber: number,
  env: Record<string, string> = process.env as Record<string, string>,
): string {
  const res = runGh(
    [
      "api",
      ...hostArgs(repo.host),
      `repos/${repo.owner}/${repo.repo}/pulls/${prNumber}`,
      "--jq",
      ".head.sha",
    ],
    env,
  );
  if (!res.ok || !res.stdout) {
    const reason = res.stderr || res.stdout || "gh returned no commit";
    throw new Error(
      `Could not resolve the head commit of ${repo.owner}/${repo.repo}#${prNumber}: ${reason}`,
    );
  }
  return res.stdout;
}

export function postPrThreadReply(
  repo: RepoRef,
  prNumber: number,
  commentId: number,
  body: string,
  env: Record<string, string> = process.env as Record<string, string>,
): string {
  const res = runGh(
    [
      "api",
      ...hostArgs(repo.host),
      "-X",
      "POST",
      `repos/${repo.owner}/${repo.repo}/pulls/${prNumber}/comments/${commentId}/replies`,
      "-f",
      `body=${body}`,
    ],
    env,
  );
  if (!res.ok) {
    throw new Error(`Failed to post PR reply: ${res.stderr || res.stdout}`);
  }
  try {
    const data = JSON.parse(res.stdout) as { html_url?: string };
    return data.html_url ? `Posted reply: ${data.html_url}` : "Posted PR reply";
  } catch {
    return "Posted PR reply";
  }
}

export function resolvePrThread(
  host: string | undefined,
  threadId: string,
  env: Record<string, string> = process.env as Record<string, string>,
): string {
  const res = runGh(
    [
      "api",
      "graphql",
      ...hostArgs(host),
      "-f",
      `query=${RESOLVE_THREAD_MUTATION}`,
      "-f",
      `threadId=${threadId}`,
    ],
    env,
  );
  if (!res.ok) {
    throw new Error(`Failed to resolve thread: ${res.stderr || res.stdout}`);
  }
  return "Resolved thread";
}

export function postPrComment(
  repo: RepoRef,
  prNumber: number,
  body: string,
  opts: {
    path?: string;
    line?: number;
    commitSha?: string;
    env?: Record<string, string>;
  } = {},
): string {
  const env = opts.env ?? (process.env as Record<string, string>);
  if (opts.path || opts.line !== undefined) {
    // A comment aimed at a line is never posted as a general one.
    if (!opts.path || !opts.line || !opts.commitSha) {
      throw new Error(
        "Nothing was sent: this inline comment draft lacks a file, line or commit. Draft it again with `clip draft comment`.",
      );
    }
    const res = runGh(
      [
        "api",
        ...hostArgs(repo.host),
        "-X",
        "POST",
        `repos/${repo.owner}/${repo.repo}/pulls/${prNumber}/comments`,
        "-f",
        `body=${body}`,
        "-f",
        `commit_id=${opts.commitSha}`,
        "-f",
        `path=${opts.path}`,
        "-F",
        `line=${opts.line}`,
        "-f",
        "side=RIGHT",
      ],
      env,
    );
    if (!res.ok) {
      throw new Error(`Failed to post inline comment: ${res.stderr || res.stdout}`);
    }
    return `Posted inline comment on ${opts.path}:${opts.line}`;
  }

  const res = runGh(
    [
      "api",
      ...hostArgs(repo.host),
      "-X",
      "POST",
      `repos/${repo.owner}/${repo.repo}/issues/${prNumber}/comments`,
      "-f",
      `body=${body}`,
    ],
    env,
  );
  if (!res.ok) {
    throw new Error(`Failed to post PR comment: ${res.stderr || res.stdout}`);
  }
  return "Posted PR comment";
}
