#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";

const PACKAGE_JSON_PATHS = [
  "packages/extension/package.json",
  "packages/daemon/package.json",
  "packages/shared/package.json",
] as const;

function parseSemver(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) {
    throw new Error(`Invalid semver version: "${version}"`);
  }
  return [
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10),
    Number.parseInt(match[3]!, 10),
  ];
}

function resolveNextVersion(current: string, bump: string): string {
  if (/^\d+\.\d+\.\d+$/.test(bump)) {
    return bump;
  }
  const [major, minor, patch] = parseSemver(current);
  switch (bump) {
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "major":
      return `${major + 1}.0.0`;
    default:
      throw new Error(`Expected patch, minor, major, or X.Y.Z; got "${bump}"`);
  }
}

function run(cmd: string[], opts: { capture?: boolean } = {}): string {
  const proc = Bun.spawnSync(cmd, {
    stdout: opts.capture ? "pipe" : "inherit",
    stderr: opts.capture ? "pipe" : "inherit",
  });
  if (proc.exitCode !== 0) {
    const stderr = opts.capture ? new TextDecoder().decode(proc.stderr).trim() : "";
    throw new Error(`Command failed (${cmd.join(" ")})${stderr ? `: ${stderr}` : ""}`);
  }
  return opts.capture ? new TextDecoder().decode(proc.stdout).trim() : "";
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const bump = args.find((a) => !a.startsWith("-"));

if (!bump) {
  console.error("Usage: bun run release <patch|minor|major|X.Y.Z> [--dry-run]");
  process.exit(2);
}

const root = path.resolve(import.meta.dir, "..");
const extPkg = JSON.parse(fs.readFileSync(path.join(root, PACKAGE_JSON_PATHS[0]), "utf8")) as {
  version: string;
};
const nextVersion = resolveNextVersion(extPkg.version, bump);
const tag = `v${nextVersion}`;

const existingTag = run(["git", "tag", "-l", tag], { capture: true });
if (existingTag === tag) {
  console.error(`Tag ${tag} already exists.`);
  process.exit(1);
}

if (dryRun) {
  console.log(`[dry-run] ${extPkg.version} -> ${nextVersion} (tag ${tag})`);
  console.log(`[dry-run] Would update: ${PACKAGE_JSON_PATHS.join(", ")}`);
  console.log(`[dry-run] Would run: bun run typecheck && bun run test`);
  console.log(`[dry-run] Would commit "release: ${tag}", tag ${tag}, and push origin main ${tag}`);
  process.exit(0);
}

const dirty = run(["git", "status", "--porcelain"], { capture: true });
if (dirty.length > 0) {
  console.error("Working tree is not clean. Commit or stash changes before releasing.");
  process.exit(1);
}

for (const relPath of PACKAGE_JSON_PATHS) {
  const fullPath = path.join(root, relPath);
  const raw = fs.readFileSync(fullPath, "utf8");
  const updated = raw.replace(/"version":\s*"[^"]+"/, `"version": "${nextVersion}"`);
  if (updated === raw) {
    throw new Error(`Could not update version in ${relPath}`);
  }
  fs.writeFileSync(fullPath, updated, "utf8");
}

run(["bun", "run", "typecheck"]);
run(["bun", "run", "test"]);
run(["git", "add", ...PACKAGE_JSON_PATHS]);
run(["git", "commit", "-m", `release: ${tag}`]);
run(["git", "tag", "-a", tag, "-m", `clip ${tag}`]);
run(["git", "push", "origin", "main", tag]);

console.log(`Released ${tag}`);
