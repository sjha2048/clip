import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALLOWED_EXTENSION_IDS, NATIVE_HOST_NAME } from "@clip/shared";
import {
  binDir,
  cliLauncherPath,
  ensureDir,
  getStateDir,
  hostLauncherPath,
  IS_COMPILED,
} from "./paths.ts";

const MACOS_BROWSER_DIRS = [
  "Google/Chrome",
  "Google/Chrome for Testing",
  "Chromium",
  "BraveSoftware/Brave-Browser",
  "Arc/User Data",
  "Microsoft Edge",
] as const;

const LINUX_BROWSER_DIRS = ["google-chrome", "chromium"] as const;

function escapeDoubleQuoted(value: string): string {
  return value.replace(/["$`\\]/g, "\\$&");
}

function resolveSiblingEntry(name: string): string {
  const jsPath = path.resolve(import.meta.dir, `${name}.js`);
  if (fs.existsSync(jsPath)) return jsPath;
  return path.resolve(import.meta.dir, `${name}.ts`);
}

export function parseInstallHostArgs(argv: string[]): {
  dirs: string[];
  extensionIds: string[];
} {
  const dirs: string[] = [];
  const extensionIds: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --dir");
      dirs.push(path.resolve(next));
      i++;
    } else if (arg.startsWith("--dir=")) {
      const val = arg.slice("--dir=".length);
      if (!val) throw new Error("Missing value for --dir=");
      dirs.push(path.resolve(val));
    } else if (arg === "--extension-id") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --extension-id");
      extensionIds.push(next.trim());
      i++;
    } else if (arg.startsWith("--extension-id=")) {
      const val = arg.slice("--extension-id=".length).trim();
      if (!val) throw new Error("Missing value for --extension-id=");
      extensionIds.push(val);
    }
  }
  return { dirs, extensionIds };
}

function resolveDefaultBrowserDirs(): string[] {
  const home = os.homedir();
  const targets = new Set<string>();

  if (process.platform === "darwin") {
    const appSupport = path.join(home, "Library", "Application Support");
    for (const rel of MACOS_BROWSER_DIRS) {
      const full = path.join(appSupport, rel);
      if (fs.existsSync(full)) {
        targets.add(full);
      }
    }
    const chromeInstalled =
      fs.existsSync("/Applications/Google Chrome.app") ||
      fs.existsSync(path.join(home, "Applications", "Google Chrome.app"));
    if (chromeInstalled) {
      targets.add(path.join(appSupport, "Google/Chrome"));
    }
  } else if (process.platform === "linux") {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    for (const rel of LINUX_BROWSER_DIRS) {
      const full = path.join(configHome, rel);
      if (fs.existsSync(full)) {
        targets.add(full);
      }
    }
    if (targets.size === 0) {
      targets.add(path.join(configHome, "google-chrome"));
    }
  }

  return Array.from(targets);
}

export interface InstallHostOptions {
  stateDir?: string;
  dirs?: string[];
  extensionIds?: string[];
}

export interface InstallHostResult {
  launcherPath: string;
  cliPath: string;
  manifestPaths: string[];
}

export interface UninstallHostResult {
  removedManifestPaths: string[];
  removedLauncher: boolean;
}

export function ensureCliLauncher(stateDir: string = getStateDir()): string {
  ensureDir(stateDir);
  ensureDir(binDir(stateDir));
  const launcher = cliLauncherPath(stateDir);
  const absBun = path.resolve(process.execPath);
  const command = IS_COMPILED
    ? `"${escapeDoubleQuoted(absBun)}" cli`
    : `"${escapeDoubleQuoted(absBun)}" run "${escapeDoubleQuoted(resolveSiblingEntry("cli"))}"`;
  const script = `#!/bin/sh\nexec ${command} "$@"\n`;
  let existing = "";
  try {
    existing = fs.readFileSync(launcher, "utf8");
  } catch {
    // Missing.
  }
  if (existing !== script) {
    fs.writeFileSync(launcher, script, { mode: 0o755 });
    fs.chmodSync(launcher, 0o755);
  }
  return launcher;
}

function writeHostLauncher(stateDir: string): string {
  const launcher = hostLauncherPath(stateDir);
  const executable = `"${escapeDoubleQuoted(path.resolve(process.execPath))}"`;
  const command = IS_COMPILED
    ? `${executable} host`
    : `${executable} run "${escapeDoubleQuoted(resolveSiblingEntry("host"))}"`;
  fs.writeFileSync(launcher, `#!/bin/sh\nexec ${command}\n`, { mode: 0o755 });
  fs.chmodSync(launcher, 0o755);
  return launcher;
}

/** Point an existing companion registration at this copy of the app after it was moved or updated. */
export function refreshHostLauncher(stateDir: string): void {
  if (IS_COMPILED && fs.existsSync(hostLauncherPath(stateDir))) writeHostLauncher(stateDir);
}

export function installHost(opts: InstallHostOptions = {}): InstallHostResult {
  const stateDir = getStateDir(opts.stateDir);
  ensureDir(stateDir);
  ensureDir(binDir(stateDir));

  const cliPath = ensureCliLauncher(stateDir);
  const launcher = writeHostLauncher(stateDir);

  const allowedIds = Array.from(
    new Set([...ALLOWED_EXTENSION_IDS, ...(opts.extensionIds ?? [])].filter(Boolean)),
  );
  const manifest = {
    name: NATIVE_HOST_NAME,
    description: "clip local daemon bridge",
    path: launcher,
    type: "stdio",
    allowed_origins: allowedIds.map((id) => `chrome-extension://${id}/`),
  };
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  const browserDirs =
    opts.dirs && opts.dirs.length > 0 ? opts.dirs.map((d) => path.resolve(d)) : resolveDefaultBrowserDirs();

  const manifestPaths: string[] = [];
  for (const browserDir of browserDirs) {
    const hostsDir = path.join(browserDir, "NativeMessagingHosts");
    fs.mkdirSync(hostsDir, { recursive: true });
    const manifestPath = path.join(hostsDir, `${NATIVE_HOST_NAME}.json`);
    fs.writeFileSync(manifestPath, manifestJson, "utf8");
    manifestPaths.push(manifestPath);
  }

  return { launcherPath: launcher, cliPath, manifestPaths };
}

export function uninstallHost(opts: { stateDir?: string; dirs?: string[] } = {}): UninstallHostResult {
  const stateDir = getStateDir(opts.stateDir);
  const launcher = hostLauncherPath(stateDir);
  let removedLauncher = false;
  try {
    if (fs.existsSync(launcher)) {
      fs.unlinkSync(launcher);
      removedLauncher = true;
    }
  } catch {
    // Ignore launcher removal error.
  }

  const browserDirs =
    opts.dirs && opts.dirs.length > 0 ? opts.dirs.map((d) => path.resolve(d)) : resolveDefaultBrowserDirs();
  const removedManifestPaths: string[] = [];
  for (const browserDir of browserDirs) {
    const manifestPath = path.join(browserDir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`);
    try {
      if (fs.existsSync(manifestPath)) {
        fs.unlinkSync(manifestPath);
        removedManifestPaths.push(manifestPath);
      }
    } catch {
      // Ignore missing/unremovable manifest.
    }
  }
  return { removedManifestPaths, removedLauncher };
}

if (import.meta.main) {
  const { dirs, extensionIds } = parseInstallHostArgs(process.argv.slice(2));
  const result = installHost({ dirs, extensionIds });
  console.log(`Installed launcher: ${result.launcherPath}`);
  console.log(`Installed CLI:      ${result.cliPath}`);
  if (result.manifestPaths.length === 0) {
    console.log("No browser data directories found. Pass --dir <path> to specify a target.");
  } else {
    for (const manifestPath of result.manifestPaths) {
      console.log(`Installed manifest: ${manifestPath}`);
    }
  }
}
