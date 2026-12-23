#!/usr/bin/env bun
/**
 * Build release-assets/{Clip-<version>-arm64.dmg, clip-extension.zip, checksums.txt} and check the
 * result from a copy outside the source checkout. Publishes nothing.
 *
 * Optional environment:
 *   CODESIGN_IDENTITY  Developer ID Application identity. Without it the build is ad-hoc signed.
 *   NOTARY_PROFILE     `notarytool` keychain profile. Requires CODESIGN_IDENTITY.
 */
import { $ } from "bun";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXTENSION_ID, isServerMessage, NATIVE_HOST_NAME } from "../packages/shared/src/index.ts";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  console.error("Packaging needs an Apple Silicon Mac.");
  process.exit(1);
}

const root = path.resolve(import.meta.dir, "..");
const assets = path.join(root, "release-assets");
const app = path.join(root, "packages/macos/.build/Clip.app");
const resources = path.join(root, "packages/macos/Resources");
const identity = process.env.CODESIGN_IDENTITY;
const notaryProfile = process.env.NOTARY_PROFILE;
const { version } = await Bun.file(path.join(root, "packages/daemon/package.json")).json();
const dmg = path.join(assets, `Clip-${version}-arm64.dmg`);
const extensionZip = path.join(assets, "clip-extension.zip");
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clip-package-")));

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Package check failed: ${message}`);
  console.log(`  ok: ${message}`);
}

async function sign(target: string, entitlements: string): Promise<void> {
  if (identity) {
    await $`codesign --force --timestamp --options runtime --entitlements ${path.join(resources, entitlements)} --sign ${identity} ${target}`;
  } else {
    await $`codesign --force --sign - ${target}`.quiet();
  }
}

async function buildApp(): Promise<void> {
  await $`bash packages/macos/build.sh`.cwd(root);
  const plist = path.join(app, "Contents/Info.plist");
  await $`plutil -replace CFBundleShortVersionString -string ${version} ${plist}`;
  const helpers = path.join(app, "Contents/Helpers");
  fs.mkdirSync(helpers);
  const daemon = path.join(helpers, "clip-daemon");
  await $`bun build --compile --minify --target=bun-darwin-arm64 packages/daemon/src/app.ts --outfile ${daemon}`.cwd(root);
  // Nested code first: the app's signature covers the helper's.
  await sign(daemon, "clip-daemon.entitlements");
  await sign(app, "Clip.entitlements");
}

async function buildDiskImage(): Promise<void> {
  const staging = path.join(temp, "dmg");
  fs.mkdirSync(staging);
  await $`ditto ${app} ${path.join(staging, "Clip.app")}`;
  fs.symlinkSync("/Applications", path.join(staging, "Applications"));
  await $`hdiutil create -quiet -volname Clip -srcfolder ${staging} -format UDZO -ov ${dmg}`;
  if (identity) await $`codesign --force --timestamp --sign ${identity} ${dmg}`;
  if (identity && notaryProfile) {
    await $`xcrun notarytool submit ${dmg} --keychain-profile ${notaryProfile} --wait`;
    await $`xcrun stapler staple ${dmg}`;
  }
}

async function buildExtension(): Promise<void> {
  const output = path.join(root, "packages/extension/.output");
  for (const name of fs.existsSync(output) ? fs.readdirSync(output) : []) {
    if (name.endsWith(".zip")) fs.rmSync(path.join(output, name));
  }
  await $`bun run zip:ext`.cwd(root).quiet();
  const zip = fs.readdirSync(output).find((name) => name.endsWith("-chrome.zip"));
  if (!zip) throw new Error("The extension build produced no zip");
  fs.copyFileSync(path.join(output, zip), extensionZip);
}

/** One native messaging round trip through the installed launcher, as Chrome would do it. */
async function nativePing(launcher: string, env: Record<string, string>): Promise<unknown> {
  const host = Bun.spawn([launcher], { env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const body = Buffer.from(JSON.stringify({ type: "ping" }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  host.stdin.write(Buffer.concat([header, body]));
  host.stdin.flush();
  const reader = host.stdout.getReader();
  let received = Buffer.alloc(0);
  while (received.length < 4 || received.length < 4 + received.readUInt32LE(0)) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The native host closed before replying");
    received = Buffer.concat([received, value]);
  }
  host.stdin.end();
  await host.exited;
  return JSON.parse(received.subarray(4).toString());
}

async function verify(): Promise<void> {
  console.log("Checking the disk image");
  const mount = path.join(temp, "mount");
  // A space in the path catches quoting mistakes in the launchers.
  const installed = path.join(temp, "My Applications", "Clip.app");
  fs.mkdirSync(path.dirname(installed));
  await $`hdiutil attach ${dmg} -mountpoint ${mount} -nobrowse -readonly -quiet`;
  try {
    check(fs.readlinkSync(path.join(mount, "Applications")) === "/Applications", "contains the Applications shortcut");
    await $`ditto ${path.join(mount, "Clip.app")} ${installed}`;
  } finally {
    await $`hdiutil detach ${mount} -quiet`;
  }

  await $`codesign --verify --deep --strict ${installed}`;
  check(true, "signature is intact after copying");
  const archs = (await $`lipo -archs ${path.join(installed, "Contents/MacOS/Clip")}`.text()).trim();
  check(archs === "arm64", "app is arm64");
  const daemon = path.join(installed, "Contents/Helpers/clip-daemon");
  const binary = fs.readFileSync(daemon);
  check(!binary.includes(os.homedir()) && !binary.includes(root), "daemon embeds no path from this machine");
  const files = (await $`find ${installed} -type f`.text()).split("\n").map((f) => path.basename(f)).sort();
  const expectedFiles = [
    "AppIcon.icns",
    "CodeResources",
    "Clip",
    "Info.plist",
    "clip-daemon",
    "addon-fit.js",
    "addon-web-links.js",
    "terminal.html",
    "xterm.css",
    "xterm.js",
  ].sort();
  check(
    files.filter(Boolean).join() === expectedFiles.join(),
    "bundle holds only the app, the daemon, xterm assets and their metadata",
  );

  const home = path.join(temp, "home");
  const browser = path.join(home, "Browser");
  fs.mkdirSync(browser, { recursive: true });
  const env = { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/bin/sh" };
  await $`${daemon} install-host --dir ${browser}`.env(env).quiet();
  const manifest = await Bun.file(path.join(browser, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`)).json();
  check(manifest.allowed_origins.includes(`chrome-extension://${EXTENSION_ID}/`), "companion registration names the extension");
  try {
    const reply = await nativePing(manifest.path, env);
    check(isServerMessage(reply) && reply.type === "pong", "browser bridge starts the daemon without Bun on PATH");
    const help = await $`${path.join(home, ".clip/bin/clip")} help`.env(env).text();
    check(help.includes("clip memory"), "bundled clip command runs");
  } finally {
    const pidFile = path.join(home, ".clip/daemon.pid");
    if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM");
  }
  await $`${daemon} uninstall-host --dir ${browser}`.env(env).quiet();
  check(!fs.existsSync(path.join(browser, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`)), "companion can be removed");
  await $`unzip -tq ${extensionZip}`.quiet();
  check(true, "extension archive is readable");
}

try {
  fs.rmSync(assets, { recursive: true, force: true });
  fs.mkdirSync(assets);
  await buildApp();
  await Promise.all([buildDiskImage(), buildExtension()]);
  await verify();

  const checksums = [dmg, extensionZip].map((file) => {
    const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    return `${digest}  ${path.basename(file)}\n`;
  });
  fs.writeFileSync(path.join(assets, "checksums.txt"), checksums.join(""));
  await $`shasum -a 256 -c checksums.txt`.cwd(assets);

  const signing = !identity
    ? "ad-hoc signed development build: other Macs will block it until the user allows it"
    : notaryProfile
      ? "Developer ID signed and notarized"
      : "Developer ID signed, NOT notarized";
  console.log(`\n${assets}\nSigning: ${signing}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
