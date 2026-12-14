import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalRepoDescriptor, RepoRef } from "@clip/shared";
import { loadRepoConfig } from "./config.ts";

const DEFAULT_ROOT_NAMES = [
  "workspace",
  "Workspace",
  "Desktop",
  "code",
  "Code",
  "dev",
  "Dev",
  "src",
  "projects",
  "Projects",
  "work",
  "Work",
  "repos",
  "github",
  "git",
  "conductor",
] as const;

const SKIP_DIRS: Record<string, true> = {
  node_modules: true,
  ".git": true,
  dist: true,
  build: true,
  ".output": true,
  ".wxt": true,
  Library: true,
  ".cache": true,
  vendor: true,
  target: true,
  ".venv": true,
  venv: true,
  __pycache__: true,
};

const MAX_SCAN_DEPTH = 3;
const CACHE_TTL_MS = 60_000;

interface DiscoveredRepo {
  dir: string;
  isPrimary: boolean;
  remotes: RepoRef[];
}

interface ScanCacheEntry {
  key: string;
  scannedAt: number;
  repos: DiscoveredRepo[];
}

let scanCache: ScanCacheEntry | null = null;

export function parseSshAliases(configText: string): Record<string, string> {
  const aliases: Record<string, string> = {};
  let currentHosts: string[] = [];

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const match = line.match(/^(\S+)\s+(.*)$/);
    if (!match) continue;
    const keyword = match[1]!.toLowerCase();
    const value = match[2]!.trim();

    if (keyword === "host") {
      currentHosts = value
        .split(/\s+/)
        .map((h) => h.toLowerCase())
        .filter((h) => h.length > 0 && !h.includes("*") && !h.includes("?"));
    } else if (keyword === "hostname" && currentHosts.length > 0) {
      const target = value.toLowerCase();
      for (const h of currentHosts) {
        aliases[h] = target;
      }
    }
  }

  return aliases;
}

function loadUserSshAliases(): Record<string, string> {
  try {
    const text = fs.readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf8");
    return parseSshAliases(text);
  } catch {
    return {};
  }
}

export function parseGitRemoteUrl(
  rawUrl: string,
  sshAliases: Record<string, string> = {},
): RepoRef | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let host: string | null = null;
  let repoPath: string | null = null;

  // 1. Standard URL: https://..., http://..., ssh://git@host/owner/repo
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname.toLowerCase();
      repoPath = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  } else {
    // 2. SCP-like SSH syntax: git@github.com:owner/repo.git
    const scp = trimmed.match(/^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/);
    if (!scp) return null;
    host = scp[1]!.toLowerCase();
    repoPath = scp[2]!.replace(/^\/+/, "");
  }

  if (!host || !repoPath) return null;
  const resolvedHost = sshAliases[host] ?? host;
  const cleanedPath = repoPath.replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = cleanedPath.split("/").filter(Boolean);
  if (parts.length < 2) return null;

  const owner = parts[0]!;
  const repo = parts[parts.length - 1]!;
  if (!owner || !repo) return null;

  return { host: resolvedHost, owner, repo };
}

function resolveGitConfigPath(dir: string): { configFile: string; isPrimary: boolean } | null {
  const dotGit = path.join(dir, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dotGit);
  } catch {
    return null;
  }

  if (stat.isDirectory()) {
    return { configFile: path.join(dotGit, "config"), isPrimary: true };
  }

  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(dotGit, "utf8");
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match) return null;
      const gitDir = path.resolve(dir, match[1]!.trim());

      const commonDirFile = path.join(gitDir, "commondir");
      if (fs.existsSync(commonDirFile)) {
        const rel = fs.readFileSync(commonDirFile, "utf8").trim();
        if (rel) {
          return { configFile: path.resolve(gitDir, rel, "config"), isPrimary: false };
        }
      }
      return { configFile: path.join(gitDir, "config"), isPrimary: false };
    } catch {
      return null;
    }
  }

  return null;
}

export function readRepoRemotes(
  dir: string,
  sshAliases: Record<string, string> = {},
): { remotes: RepoRef[]; isPrimary: boolean } | null {
  const resolved = resolveGitConfigPath(dir);
  if (!resolved) return null;

  let text: string;
  try {
    text = fs.readFileSync(resolved.configFile, "utf8");
  } catch {
    return null;
  }

  const remotes: RepoRef[] = [];
  let inRemoteSection = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    if (line.startsWith("[")) {
      inRemoteSection = /^\[remote\s+"[^"]+"\]/i.test(line);
      continue;
    }

    if (inRemoteSection) {
      const urlMatch = line.match(/^url\s*=\s*(.+)$/i);
      if (urlMatch) {
        const parsed = parseGitRemoteUrl(urlMatch[1]!, sshAliases);
        if (parsed) remotes.push(parsed);
      }
    }
  }

  return { remotes, isPrimary: resolved.isPrimary };
}

function getDefaultRoots(): string[] {
  const home = os.homedir();
  const roots: string[] = [];
  for (const name of DEFAULT_ROOT_NAMES) {
    const candidate = path.join(home, name);
    try {
      if (fs.statSync(candidate).isDirectory()) {
        roots.push(candidate);
      }
    } catch {
      // Ignore missing dirs.
    }
  }
  return roots;
}

function walkForRepos(
  dir: string,
  depth: number,
  sshAliases: Record<string, string>,
  out: DiscoveredRepo[],
): void {
  const info = readRepoRemotes(dir, sshAliases);
  if (info) {
    if (info.remotes.length > 0) {
      out.push({ dir, isPrimary: info.isPrimary, remotes: info.remotes });
    }
    return;
  }

  if (depth >= MAX_SCAN_DEPTH) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || SKIP_DIRS[entry.name]) continue;
    walkForRepos(path.join(dir, entry.name), depth + 1, sshAliases, out);
  }
}

function scanRoots(roots: string[], noCache: boolean): DiscoveredRepo[] {
  const cacheKey = roots.join("\0");
  const now = Date.now();
  if (!noCache && scanCache && scanCache.key === cacheKey && now - scanCache.scannedAt < CACHE_TTL_MS) {
    return scanCache.repos;
  }

  const sshAliases = loadUserSshAliases();
  const repos: DiscoveredRepo[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const resolved = path.resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    walkForRepos(resolved, 0, sshAliases, repos);
  }

  if (!noCache) {
    scanCache = { key: cacheKey, scannedAt: now, repos };
  }
  return repos;
}

function repoMatches(a: RepoRef, b: RepoRef): boolean {
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

export interface MatchLocalRepoOptions {
  roots?: string[];
  overrides?: Record<string, string>;
  noCache?: boolean;
}

export function matchLocalRepo(
  repo: RepoRef,
  stateDir: string,
  opts: MatchLocalRepoOptions = {},
): string | undefined {
  const cfg = loadRepoConfig(stateDir);
  const overrides = opts.overrides ?? cfg.repoOverrides;

  if (overrides) {
    const fullKey = `${repo.host}/${repo.owner}/${repo.repo}`.toLowerCase();
    const shortKey = `${repo.owner}/${repo.repo}`.toLowerCase();
    const candidate = overrides[fullKey] ?? overrides[shortKey];
    if (candidate) {
      try {
        if (fs.statSync(candidate).isDirectory()) return candidate;
      } catch {
        // Fall through to scan if override path does not exist.
      }
    }
  }

  const roots = opts.roots ?? cfg.repoRoots ?? getDefaultRoots();
  if (roots.length === 0) return undefined;

  const discovered = scanRoots(roots, opts.noCache === true);
  const matches = discovered.filter((d) => d.remotes.some((r) => repoMatches(r, repo)));
  if (matches.length === 0) return undefined;

  matches.sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.dir.length - b.dir.length;
  });

  return matches[0]!.dir;
}

export function listLocalRepos(
  stateDir: string,
  opts: { roots?: string[]; noCache?: boolean } = {},
): LocalRepoDescriptor[] {
  const cfg = loadRepoConfig(stateDir);
  const roots = opts.roots ?? cfg.repoRoots ?? getDefaultRoots();
  if (roots.length === 0) return [];

  const discovered = scanRoots(roots, opts.noCache === true);
  const byPath = new Map<string, LocalRepoDescriptor>();

  for (const repo of discovered) {
    if (!repo.isPrimary) continue;
    const primaryRemote = repo.remotes[0];
    byPath.set(repo.dir, {
      path: repo.dir,
      name: path.basename(repo.dir),
      remote: primaryRemote ? `${primaryRemote.owner}/${primaryRemote.repo}` : undefined,
    });
  }

  if (cfg.repoOverrides) {
    for (const [remoteKey, dir] of Object.entries(cfg.repoOverrides)) {
      if (byPath.has(dir)) continue;
      try {
        if (fs.statSync(dir).isDirectory()) {
          byPath.set(dir, {
            path: dir,
            name: path.basename(dir),
            remote: remoteKey,
          });
        }
      } catch {
        // Ignore missing override dirs.
      }
    }
  }

  return Array.from(byPath.values()).sort((a, b) => a.name.localeCompare(b.name));
}
