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

export interface IdentityScope {
  /** Browser profile name or ID (e.g. "Default", "Profile 1"). */
  profile?: string;
  /** Tenant / workspace / host identifier (e.g. "acme.atlassian.net", "T0123"). */
  tenant?: string;
  /** Account identifier (email or user handle) when known. */
  account?: string;
}

export interface ArtifactFocus {
  kind: "block" | "heading" | "node" | "thread" | "lines" | "selection" | "modal";
  id?: string;
  label?: string;
  excerpt?: string;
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
  /** External ID (Jira issue key, Notion 32-hex page ID, Confluence content ID, etc.). */
  externalId?: string;
  /** Account, tenant, and browser profile scoping for isolation. */
  scope?: IdentityScope;
  /** Stable tenant/profile-scoped key when disambiguation is required. */
  scopedKey?: string;
  /** Focus sub-location within the artifact (Notion block, Figma node, Confluence heading, etc.). */
  focus?: ArtifactFocus;
  /** Known aliases (e.g. Jira issue key aliases or legacy unscoped key). */
  aliases?: string[];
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

function normalizeSlackTs(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^p/i, "").replace(/\./g, "");
  return /^\d{10,20}$/.test(cleaned) ? cleaned : undefined;
}

function extractSlackArtifact(url: URL): { workspace?: string; channel: string; ts?: string; replyTs?: string } | null {
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(".slack.com") && host !== "app.slack.com") return null;

  const threadParam = normalizeSlackTs(url.searchParams.get("thread_ts"));

  // https://<ws>.slack.com/archives/<CH>/p<TS>?thread_ts=<ROOT_TS>
  const archive = url.pathname.match(/^\/archives\/([A-Z0-9]+)(?:\/p(\d+))?/i);
  if (archive) {
    const workspace = host !== "app.slack.com" ? host.replace(/\.slack\.com$/, "") : undefined;
    const msgTs = normalizeSlackTs(archive[2]);
    // Reply permalinks carry ?thread_ts=<root>; always resolve to the root thread ID.
    const rootTs = threadParam ?? msgTs;
    return {
      workspace,
      channel: archive[1]!,
      ts: rootTs,
      replyTs: threadParam && msgTs && threadParam !== msgTs ? msgTs : undefined,
    };
  }

  // https://app.slack.com/client/<TEAM>/<CH>/thread/<CH>-<TS>
  const client = url.pathname.match(/^\/client\/([A-Z0-9]+)\/([A-Z0-9]+)(?:\/thread\/[^/]+-([0-9.]+))?/i);
  if (client) {
    const rootTs = threadParam ?? normalizeSlackTs(client[3]);
    return {
      workspace: client[1]!,
      channel: client[2]!,
      ts: rootTs,
    };
  }

  return null;
}

const TRACKING_PARAM_PREFIXES = ["utm_", "mc_", "hsa_", "oly_", "_hs", "ga_", "pk_", "mtm_"];
const TRACKING_PARAM_EXACT = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "twclid",
  "igshid",
  "ref",
  "ref_src",
  "ref_url",
  "source",
  "si",
  "s",
  "spm",
  "yclid",
  "vero_id",
  "_ga",
  "_gl",
]);
const SECRET_PARAM_EXACT = new Set([
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "api_key",
  "apikey",
  "key",
  "sig",
  "signature",
  "code",
  "auth",
  "authorization",
  "password",
  "passwd",
  "secret",
  "session",
  "session_id",
  "jwt",
  "x-amz-signature",
  "x-amz-security-token",
  "x-amz-credential",
]);

export function canonicalizeGenericUrl(url: URL): { canonicalUrl: string; keyPart: string } {
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const kept: Array<[string, string]> = [];
  for (const [rawKey, val] of url.searchParams.entries()) {
    const lower = rawKey.toLowerCase();
    if (SECRET_PARAM_EXACT.has(lower)) continue;
    if (TRACKING_PARAM_EXACT.has(lower)) continue;
    if (TRACKING_PARAM_PREFIXES.some((p) => lower.startsWith(p))) continue;
    if (val.length > 128) continue;
    kept.push([rawKey, val]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const qs = kept.length > 0 ? `?${new URLSearchParams(kept).toString()}` : "";
  // `url.host` keeps a non-default port, which is a different origin.
  const canonicalUrl = `${url.protocol}//${url.host}${cleanPath || "/"}${qs}`;
  const keyPart = `${url.host}${cleanPath}${qs}`;
  return { canonicalUrl, keyPart };
}

/** The key earlier versions gave a generic page: no query and no port. */
export function legacyPageKey(rawUrl: string): string {
  const url = new URL(rawUrl);
  const raw = `${url.hostname.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
  return raw.length <= 64 ? `page:${raw}` : `page:${raw.slice(0, 52)}-${shortHash(raw)}`;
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

  // 7. Generic web page (preserve meaningful route params, strip tracking & secrets)
  const { canonicalUrl, keyPart } = canonicalizeGenericUrl(url);
  const key =
    keyPart.length <= 64
      ? `page:${keyPart}`
      : `page:${keyPart.slice(0, 52)}-${shortHash(keyPart)}`;
  const cleanLabel = host.replace(/^www\./, "");

  return {
    key,
    kind: "page",
    label: cleanLabel,
    url: canonicalUrl,
  };
}

export interface ScopedArtifactOptions {
  scope?: IdentityScope;
  focus?: ArtifactFocus;
  /** Optional stable ID from an authorized integration (e.g. Jira numeric issue ID). */
  stableId?: string;
}

function extractDefaultTenant(artifact: Artifact, url?: URL): string | undefined {
  if (!url) return undefined;
  const host = url.hostname.toLowerCase();
  switch (artifact.kind) {
    case "jira":
    case "confluence":
      return host;
    case "slack": {
      const s = extractSlackArtifact(url);
      return s?.workspace ?? host;
    }
    case "notion": {
      const segs = url.pathname.split("/").filter(Boolean);
      if (host.endsWith(".notion.site")) return host;
      if (segs.length >= 2 && segs[0] !== "p") return segs[0]!.toLowerCase();
      if (segs[0] === "p" && segs[1]) return segs[1]!.toLowerCase();
      return host;
    }
    case "github-pr":
    case "github-issue":
    case "github-run":
    case "github-repo":
      return artifact.repo?.host ?? host;
    case "figma":
      return "figma.com";
    case "page":
      return host;
    default:
      return undefined;
  }
}

function extractDefaultFocus(artifact: Artifact, url?: URL): ArtifactFocus | undefined {
  if (!url) return undefined;
  if (artifact.kind === "notion" && url.hash.length > 1) {
    const blockId = url.hash.slice(1).replace(/-/g, "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(blockId)) {
      return { kind: "block", id: blockId };
    }
  }
  if (artifact.kind === "confluence" && url.hash.length > 1) {
    return { kind: "heading", id: decodeURIComponent(url.hash.slice(1)) };
  }
  if (artifact.kind === "figma") {
    const rawNode = url.searchParams.get("node-id")?.trim();
    if (rawNode) return { kind: "node", id: rawNode.replace(/:/g, "-") };
  }
  if (artifact.kind === "jira" && url.searchParams.get("selectedIssue")) {
    return { kind: "modal", id: url.searchParams.get("selectedIssue")! };
  }
  if (artifact.kind === "github-pr" && /^#(?:discussion_r|diff-|issuecomment-)/.test(url.hash)) {
    return { kind: "lines", id: url.hash.slice(1) };
  }
  return undefined;
}

/**
 * Parse an artifact with full account, tenant, browser profile, and focus scoping.
 * Keeps `artifact.key` compatible with legacy keys while computing a globally
 * isolated `scopedKey` so identical Jira keys on different tenants or profiles
 * never collide.
 */
export function parseScopedArtifact(
  rawUrl?: string | null,
  title?: string,
  opts: ScopedArtifactOptions = {},
): Artifact {
  const base = parseArtifact(rawUrl, title);
  let url: URL | undefined;
  if (rawUrl) {
    try {
      url = new URL(rawUrl);
    } catch {
      url = undefined;
    }
  }

  const tenant = opts.scope?.tenant ?? extractDefaultTenant(base, url);
  const profile = opts.scope?.profile?.trim() || undefined;
  const account = opts.scope?.account?.trim().toLowerCase() || undefined;
  const scope: IdentityScope | undefined =
    tenant || profile || account ? { tenant, profile, account } : undefined;
  const focus = opts.focus ?? extractDefaultFocus(base, url);

  const scopePrefixParts: string[] = [];
  if (profile && profile !== "Default") scopePrefixParts.push(`p=${profile}`);
  if (account) scopePrefixParts.push(`a=${account}`);
  // Jira keys and Confluence IDs repeat across sites. Notion page IDs and Slack channel IDs do
  // not, and their URLs name the workspace inconsistently, so a tenant there would split one item.
  if (url && (base.kind === "jira" || base.kind === "confluence")) {
    scopePrefixParts.push(`t=${url.hostname.toLowerCase()}`);
  }

  const baseId = opts.stableId ? `${base.kind}:${opts.stableId}` : base.key;
  const scopedKey =
    scopePrefixParts.length > 0 ? `${scopePrefixParts.join(";")}|${baseId}` : baseId;

  const aliases = new Set<string>([base.key]);
  if (base.externalId) aliases.add(base.externalId);
  if (opts.stableId) aliases.add(opts.stableId);

  return {
    ...base,
    scope,
    scopedKey,
    focus,
    aliases: Array.from(aliases),
  };
}
