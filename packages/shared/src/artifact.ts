export type ArtifactKind =
  | "github-pr"
  | "github-issue"
  | "github-run"
  | "github-repo"
  | "jira"
  | "confluence"
  | "notion"
  | "slack"
  | "figma"
  | "page"
  | "scratch";

export interface RepoRef {
  host: string;
  owner: string;
  repo: string;
}

export interface Artifact {
  /** Canonical stable artifact key (e.g. "gh:acme/web-app#42"). */
  key: string;
  kind: ArtifactKind;
  /** Short, human-readable label for the top bar (e.g. "web-app#42"). */
  label: string;
  /** Current page URL when web-backed. */
  url?: string;
  /** Git repo reference for repo-backed artifacts (GitHub PR/issue/run/repo). */
  repo?: RepoRef;
  /** PR or issue number when applicable. */
  number?: number;
  /** CI run ID when applicable. */
  runId?: string;
  /** External ID (Jira issue key or Notion 32-hex page ID). */
  externalId?: string;
}

export interface PageContext {
  url: string;
  title: string;
  /** Currently highlighted text on the page, if any. */
  selection?: string;
  /** Cleaned visible text / diff content of the active page (bounded). */
  text?: string;
  /** Unix ms timestamp when captured. */
  capturedAt: number;
}

const GITHUB_RESERVED_OWNERS: Record<string, true> = {
  about: true,
  account: true,
  apps: true,
  collections: true,
  codespaces: true,
  copilot: true,
  "customer-stories": true,
  dashboard: true,
  enterprise: true,
  events: true,
  explore: true,
  features: true,
  gist: true,
  issues: true,
  join: true,
  login: true,
  logout: true,
  marketplace: true,
  new: true,
  notifications: true,
  orgs: true,
  organizations: true,
  pricing: true,
  pulls: true,
  search: true,
  security: true,
  sessions: true,
  settings: true,
  signup: true,
  site: true,
  sponsors: true,
  stars: true,
  team: true,
  topics: true,
  trending: true,
  users: true,
};

function shortHash(input: string): string {
  // Deterministic 32-bit FNV-1a hex hash for long URL keys.
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function truncateLabel(text: string, max = 36): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cleanNotionTitle(title?: string): string | null {
  if (!title) return null;
  const trimmed = title.replace(/\s*(?:\||-)\s*Notion\s*$/i, "").trim();
  if (!trimmed) return null;
  return truncateLabel(trimmed);
}

function cleanConfluenceTitle(title?: string): string | null {
  if (!title) return null;
  const trimmed = title
    .replace(/\s*-\s*Confluence\s*$/i, "")
    .replace(/\s*-\s*[^-]+-\s*Confluence\s*$/i, "")
    .trim();
  if (!trimmed) return null;
  return truncateLabel(trimmed);
}

function cleanSlackTitle(title?: string): string | null {
  if (!title) return null;
  const trimmed = title
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s*\|\s*[^|]+\|\s*Slack\s*$/i, "")
    .replace(/\s*-\s*Slack\s*$/i, "")
    .trim();
  if (!trimmed) return null;
  return truncateLabel(trimmed);
}

function cleanFigmaTitle(title?: string): string | null {
  if (!title) return null;
  const trimmed = title.replace(/\s*(?:–|-|\|)\s*Figma\s*$/i, "").trim();
  if (!trimmed) return null;
  return truncateLabel(trimmed);
}

function isNotionHost(host: string): boolean {
  return (
    host === "notion.so" ||
    host === "www.notion.so" ||
    host === "app.notion.com" ||
    host === "notion.com" ||
    host === "www.notion.com" ||
    host.endsWith(".notion.site")
  );
}

function extractConfluencePageId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(".atlassian.net") && !url.pathname.startsWith("/wiki/")) {
    return null;
  }
  const match = url.pathname.match(/\/wiki\/(?:spaces\/[^/]+\/)?pages\/(\d+)(?:\/|$)/);
  return match ? match[1]! : null;
}

function extractSlackArtifact(url: URL): { channel: string; ts?: string } | null {
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(".slack.com") && host !== "app.slack.com") return null;

  // https://<ws>.slack.com/archives/<CH>/p<TS> or /archives/<CH>
  const archive = url.pathname.match(/^\/archives\/([A-Z0-9]+)(?:\/p(\d+))?/i);
  if (archive) {
    return { channel: archive[1]!, ts: archive[2] };
  }

  // https://app.slack.com/client/<TEAM>/<CH>/thread/<CH>-<TS>
  const client = url.pathname.match(/^\/client\/[A-Z0-9]+\/([A-Z0-9]+)(?:\/thread\/[^/]+-([0-9.]+))?/i);
  if (client) {
    return { channel: client[1]!, ts: client[2]?.replace(/\./g, "") };
  }

  return null;
}

function extractFigmaArtifact(url: URL): { fileKey: string; nodeId?: string } | null {
  const host = url.hostname.toLowerCase();
  if (host !== "figma.com" && host !== "www.figma.com") return null;

  const match = url.pathname.match(/^\/(?:design|file|board|slides|make|proto)\/([A-Za-z0-9]+)/);
  if (!match) return null;
  const rawNode = url.searchParams.get("node-id")?.trim();
  const nodeId = rawNode ? rawNode.replace(/:/g, "-") : undefined;
  return { fileKey: match[1]!, nodeId };
}

function extractNotionId(url: URL): string | null {
  const p = url.searchParams.get("p");
  if (p) {
    const cleanP = p.replace(/-/g, "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(cleanP)) return cleanP;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const match = seg.match(/([0-9a-fA-F]{32})$/);
    if (match) return match[1]!.toLowerCase();
    const uuidMatch = seg.match(
      /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
    );
    if (uuidMatch) return uuidMatch[1]!.replace(/-/g, "").toLowerCase();
  }
  return null;
}

function extractJiraIssue(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  const isJiraHost = host.endsWith(".atlassian.net") || host.includes("jira");
  const selected = url.searchParams.get("selectedIssue");
  if (selected && /^[A-Z][A-Z0-9_]+-\d+$/.test(selected)) {
    return selected;
  }
  const browseMatch = url.pathname.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)(?:\/|$)/);
  if (browseMatch && (isJiraHost || !host.includes("github"))) {
    return browseMatch[1]!;
  }
  if (isJiraHost) {
    const issueMatch = url.pathname.match(/\/issues\/([A-Z][A-Z0-9_]+-\d+)(?:\/|$)/);
    if (issueMatch) return issueMatch[1]!;
  }
  return null;
}

export function parseArtifact(rawUrl?: string | null, title?: string): Artifact {
  if (!rawUrl) {
    return { key: "scratch", kind: "scratch", label: "scratch" };
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { key: "scratch", kind: "scratch", label: "scratch" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { key: "scratch", kind: "scratch", label: "scratch" };
  }

  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);

  // 1. GitHub (github.com, github.*, or GHE PR/issue/actions URL shape)
  const isGitHubHost = host === "github.com" || host.startsWith("github.") || host.endsWith(".github.com");
  const owner = segments[0];
  const repo = segments[1];
  const validOwnerRepo =
    owner &&
    repo &&
    /^[A-Za-z0-9._-]+$/.test(owner) &&
    /^[A-Za-z0-9._-]+$/.test(repo);

  if (validOwnerRepo) {
    const repoRef: RepoRef = { host, owner, repo };
    const hostPrefix = host === "github.com" ? "" : `${host}/`;

    // PR: /<owner>/<repo>/pull/<num>(/files|/changes|/commits|/checks|...)
    if (segments[2] === "pull" && segments[3] && /^\d+$/.test(segments[3])) {
      const num = Number.parseInt(segments[3], 10);
      return {
        key: `gh:${hostPrefix}${owner}/${repo}#${num}`,
        kind: "github-pr",
        label: `${repo}#${num}`,
        url: url.href,
        repo: repoRef,
        number: num,
      };
    }

    // Issue: /<owner>/<repo>/issues/<num>
    if (segments[2] === "issues" && segments[3] && /^\d+$/.test(segments[3])) {
      const num = Number.parseInt(segments[3], 10);
      return {
        key: `gh:${hostPrefix}${owner}/${repo}!issue-${num}`,
        kind: "github-issue",
        label: `${repo}#${num}`,
        url: url.href,
        repo: repoRef,
        number: num,
      };
    }

    // Actions Run: /<owner>/<repo>/actions/runs/<id>
    if (
      segments[2] === "actions" &&
      segments[3] === "runs" &&
      segments[4] &&
      /^\d+$/.test(segments[4])
    ) {
      const runId = segments[4];
      return {
        key: `gh:${hostPrefix}${owner}/${repo}@run-${runId}`,
        kind: "github-run",
        label: `${repo} run ${runId}`,
        url: url.href,
        repo: repoRef,
        runId,
      };
    }

    if (isGitHubHost && !GITHUB_RESERVED_OWNERS[owner.toLowerCase()]) {
      return {
        key: `gh:${hostPrefix}${owner}/${repo}`,
        kind: "github-repo",
        label: `${owner}/${repo}`,
        url: url.href,
        repo: repoRef,
      };
    }
  }

  // 2. Jira
  const jiraKey = extractJiraIssue(url);
  if (jiraKey) {
    return {
      key: `jira:${jiraKey}`,
      kind: "jira",
      label: jiraKey,
      url: url.href,
      externalId: jiraKey,
    };
  }

  // 3. Confluence
  const confluenceId = extractConfluencePageId(url);
  if (confluenceId) {
    return {
      key: `confluence:${confluenceId}`,
      kind: "confluence",
      label: cleanConfluenceTitle(title) ?? `wiki-${confluenceId}`,
      url: url.href,
      externalId: confluenceId,
    };
  }

  // 4. Notion (notion.so, *.notion.site, app.notion.com, notion.com)
  if (isNotionHost(host)) {
    const notionId = extractNotionId(url);
    if (notionId) {
      return {
        key: `notion:${notionId}`,
        kind: "notion",
        label: cleanNotionTitle(title) ?? `notion-${notionId.slice(0, 8)}`,
        url: url.href,
        externalId: notionId,
      };
    }
  }

  // 5. Slack channel / thread
  const slack = extractSlackArtifact(url);
  if (slack) {
    const key = slack.ts ? `slack:${slack.channel}:${slack.ts}` : `slack:${slack.channel}`;
    return {
      key,
      kind: "slack",
      label: cleanSlackTitle(title) ?? slack.channel,
      url: url.href,
      externalId: slack.ts ? `${slack.channel}/${slack.ts}` : slack.channel,
    };
  }

  // 6. Figma file / node
  const figma = extractFigmaArtifact(url);
  if (figma) {
    const key = figma.nodeId
      ? `figma:${figma.fileKey}:${figma.nodeId}`
      : `figma:${figma.fileKey}`;
    return {
      key,
      kind: "figma",
      label: cleanFigmaTitle(title) ?? `figma-${figma.fileKey.slice(0, 8)}`,
      url: url.href,
      externalId: figma.nodeId ? `${figma.fileKey}:${figma.nodeId}` : figma.fileKey,
    };
  }

  // 4. Generic web page
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const rawKey = `${host}${cleanPath}`;
  const key =
    rawKey.length <= 64
      ? `page:${rawKey}`
      : `page:${rawKey.slice(0, 52)}-${shortHash(rawKey)}`;
  const cleanLabel = host.replace(/^www\./, "");

  return {
    key,
    kind: "page",
    label: cleanLabel,
    url: url.href,
  };
}
