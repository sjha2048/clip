/**
 * Which stored item a key refers to. A scoped key is `[p=<profile>;][a=<account>;][t=<site>]|<base>`,
 * or just `<base>` when nothing needs scoping. Data from earlier versions uses the base alone.
 */

import crypto from "node:crypto";
import {
  keyToSessionId,
  legacyPageKey,
  parseScopedArtifact,
  type IdentityScope,
  type WorkstreamArtifactEntry,
  type WorkstreamInfo,
} from "@clip/shared";

function splitKey(key: string): { profile?: string; site?: string; base: string } {
  const bar = key.indexOf("|");
  if (bar === -1 || !/^[pat]=/.test(key)) return { base: key };
  const parts = key.slice(0, bar).split(";");
  return {
    profile: parts.find((part) => part.startsWith("p=")),
    site: parts.find((part) => part.startsWith("t=")),
    base: key.slice(bar + 1),
  };
}

/** The browser profile prefix of a scoped key (`p=<id>`), if any. */
export function keyProfile(key: string): string | undefined {
  return splitKey(key).profile;
}

/** A scoped key without its profile and account, keeping the site. */
export function withoutProfile(key: string): string {
  const { site, base } = splitKey(key);
  return site ? `${site}|${base}` : base;
}

/** A scoped key's base. */
export function bareKey(key: string): string {
  return splitKey(key).base;
}

/** The key a URL has for the given browser profile and account. */
export function linkedKey(url: string, scope?: IdentityScope): string {
  const artifact = parseScopedArtifact(url, undefined, {
    scope: { profile: scope?.profile, account: scope?.account },
  });
  return artifact.scopedKey ?? artifact.key;
}

/** Whether data stored under `storedKey` is about the item `key`. */
export function sameItem(key: string, storedKey: string, storedUrl?: string): boolean {
  if (splitKey(storedKey).profile) return storedKey === key;
  // Older clients send unscoped keys for both. Only a page's can stand for more than one item.
  if (storedKey === key && !key.startsWith("page:")) return true;
  // Unscoped keys can stand for several items, so the URL decides whenever there is one.
  const stored = storedUrl ? withoutProfile(linkedKey(storedUrl)) : storedKey;
  return stored === withoutProfile(key);
}

/** The other items in a workstream that this item's browser profile may see. */
export function workstreamSiblings(workstream: WorkstreamInfo | undefined, key: string): WorkstreamArtifactEntry[] {
  const { profile } = splitKey(key);
  return (workstream?.artifacts ?? []).filter((entry) => {
    const other = splitKey(entry.key).profile;
    return (!other || other === profile) && !sameItem(key, entry.key, entry.url);
  });
}

/** The key a workstream entry has for the given browser profile. */
export function siblingKey(entry: WorkstreamArtifactEntry, scope?: IdentityScope): string {
  return entry.url && !splitKey(entry.key).profile ? linkedKey(entry.url, scope) : entry.key;
}

/** A directory ID no other item can have. Sanitized keys can collide, so a hash identifies it. */
export function privateDirId(key: string): string {
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);
  return keyToSessionId(`${hash}-${bareKey(key)}`);
}

/** Directory ID under artifacts/ for a side panel key. Unscoped keys keep their original names. */
export function artifactDirId(key: string): string {
  return key === bareKey(key) ? keyToSessionId(key) : privateDirId(key);
}

/** Unscoped keys under which an earlier version may have stored this item. */
export function legacyKeys(key: string, url?: string): string[] {
  const base = bareKey(key);
  return url && base.startsWith("page:") ? [...new Set([base, legacyPageKey(url)])] : [base];
}

/**
 * Derive a deterministic lowercase UUIDv4-shaped identifier (`xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx`)
 * from a Clip taskId via SHA-256 of `clip:${taskId}`.
 */
export function taskIdToUuid(taskId: string): string {
  const digest = crypto.createHash("sha256").update(`clip:${taskId}`).digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x0f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derive a deterministic OpenCode session ID (`ses_<24 hex chars>`)
 * from a Clip taskId via SHA-256 of `clip:${taskId}`.
 */
export function taskIdToOpenCodeSessionId(taskId: string): string {
  const hex = crypto.createHash("sha256").update(`clip:${taskId}`).digest("hex");
  return `ses_${hex.slice(0, 24)}`;
}
