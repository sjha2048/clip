#!/usr/bin/env bun
/**
 * Build the Mac disk image for the current version's tag and upload it to that GitHub release. This
 * finishes a release whose upload failed, or adds the disk image to a release that lacks one.
 *
 *   bun run release:mac [--dry-run]
 *
 * scripts/release.ts uses the same checks and upload.
 */
import { $ } from "bun";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");

function macAssets(version: string): string[] {
  return [`Clip-${version}-arm64.dmg`, "clip-extension.zip", "checksums.txt"].map((name) => `release-assets/${name}`);
}

export async function checkCanPublish(): Promise<void> {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Publishing the disk image needs an Apple Silicon Mac.");
  }
  if (!Bun.which("gh")) throw new Error("Publishing needs the GitHub CLI (gh), which is not installed.");
  const auth = await $`gh auth status`.cwd(root).nothrow().quiet();
  if (auth.exitCode !== 0) throw new Error("gh is not logged in. Run `gh auth login`.");
}

export async function uploadMacAssets(version: string): Promise<void> {
  const tag = `v${version}`;
  const view = () => $`gh release view ${tag}`.cwd(root).nothrow().quiet();
  if ((await view()).exitCode !== 0) {
    const create = await $`gh release create ${tag} --verify-tag --title ${`clip ${tag}`} --generate-notes`
      .cwd(root)
      .nothrow()
      .quiet();
    // release.yml creates the same release when the tag is pushed, so losing that race is fine.
    if (create.exitCode !== 0 && (await view()).exitCode !== 0) {
      throw new Error(`Could not create release ${tag}: ${create.stderr.toString().trim()}`);
    }
  }
  const upload = await $`gh release upload ${tag} ${macAssets(version)} --clobber`.cwd(root).nothrow();
  if (upload.exitCode !== 0) throw new Error(`Could not upload to release ${tag}.`);
}

async function publish(dryRun: boolean): Promise<void> {
  const { version } = await Bun.file(path.join(root, "packages/daemon/package.json")).json();
  const tag = `v${version}`;

  const tagged = await $`git rev-parse --verify --quiet refs/tags/${tag}`.cwd(root).nothrow().quiet();
  if (tagged.exitCode !== 0) throw new Error(`Tag ${tag} does not exist.`);

  // Only what goes into the binary: later script and docs commits must not block publishing.
  const diff = await $`git diff --quiet ${tag} -- packages bun.lock`.cwd(root).nothrow().quiet();
  const status = await $`git status --porcelain --untracked-files=all -- packages bun.lock`.cwd(root).text();
  if (diff.exitCode !== 0 || status.trim()) {
    throw new Error(`packages or bun.lock differ from ${tag}. Check out ${tag} or cut a new release.`);
  }

  if (!dryRun) await checkCanPublish();

  const build = await $`bun run package:mac`.cwd(root).nothrow();
  if (build.exitCode !== 0) throw new Error("bun run package:mac failed.");

  if (dryRun) {
    console.log(`[dry-run] Would upload ${macAssets(version).join(", ")} to GitHub release ${tag}`);
    return;
  }
  await uploadMacAssets(version);
  console.log((await $`gh release view ${tag} --json url --jq .url`.cwd(root).text()).trim());
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--dry-run")) {
    console.error("Usage: bun run release:mac [--dry-run]");
    process.exit(2);
  }
  try {
    await publish(args.includes("--dry-run"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
