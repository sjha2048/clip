import fs from "node:fs";
import path from "node:path";
import { ensureDir, pinsPath } from "./paths.ts";

export function loadPins(stateDir: string): Record<string, string> {
  try {
    const raw = fs.readFileSync(pinsPath(stateDir), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function savePins(stateDir: string, pins: Record<string, string>): void {
  ensureDir(stateDir);
  const target = pinsPath(stateDir);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pins, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
}

/** Give an item the checkout pinned under the key an earlier version used for it. */
export function copyPin(stateDir: string, fromKey: string, toKey: string): void {
  const pins = loadPins(stateDir);
  if (pins[fromKey] && !pins[toKey]) savePins(stateDir, { ...pins, [toKey]: pins[fromKey] });
}

export function getPinnedRepo(stateDir: string, key: string): string | undefined {
  const pinned = loadPins(stateDir)[key];
  if (!pinned) return undefined;
  try {
    if (fs.statSync(pinned).isDirectory()) return pinned;
  } catch {
    // Directory no longer exists.
  }
  return undefined;
}

export function setPinnedRepo(
  stateDir: string,
  key: string,
  repoRoot: string | null,
): string | undefined {
  const pins = loadPins(stateDir);
  let resolved: string | undefined;

  if (repoRoot === null) {
    delete pins[key];
  } else {
    resolved = path.resolve(repoRoot);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Repository directory does not exist: ${resolved}`);
    }
    pins[key] = resolved;
  }

  savePins(stateDir, pins);
  return resolved;
}
