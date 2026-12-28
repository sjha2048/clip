import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STATE_DIR_ENV, STATE_DIR_NAME } from "@clip/shared";

/** Running from a `bun build --compile` binary, where source files and `bun` are unavailable. */
export const IS_COMPILED = import.meta.dir.startsWith("/$bunfs");

/** The home directory a harness sees: `HOME` from its environment, else the user's. */
export function envHome(env?: Record<string, string>): string {
  return env?.HOME && env.HOME.length > 0 ? env.HOME : os.homedir();
}

export function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Path, size and mtime of a file, for cache keys that must change when it does. */
export function statSignature(file: string | undefined): string {
  if (!file) return "";
  try {
    const st = fs.statSync(file);
    return `${file}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${file}:missing`;
  }
}

export function getStateDir(override?: string): string {
  const fromEnv = process.env[STATE_DIR_ENV];
  if (override && override.length > 0) return path.resolve(override);
  if (fromEnv && fromEnv.length > 0) return path.resolve(fromEnv);
  return path.join(os.homedir(), STATE_DIR_NAME);
}

export function socketPath(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "daemon.sock");
}

export function pidPath(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "daemon.pid");
}

export function logPath(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "daemon.log");
}

export function configPath(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "config.json");
}

export function pinsPath(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "pins.json");
}

export function binDir(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "bin");
}

export function hostLauncherPath(stateDir: string = getStateDir()): string {
  return path.join(binDir(stateDir), "clip-host");
}

export function cliLauncherPath(stateDir: string = getStateDir()): string {
  return path.join(binDir(stateDir), "clip");
}

export function workspaceDir(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(stateDir, "workspaces", sessionId);
}

export function artifactDir(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(stateDir, "artifacts", sessionId);
}

export function contextMarkdownPath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "context.md");
}

export function contextJsonPath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "context.json");
}

export function promptFilePath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "prompt.txt");
}

export function memoryMarkdownPath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "memory.md");
}

/** What agents read: memory.md without entries whose sources the user removed access to. */
export function memoryViewPath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "memory.view.md");
}

export function artifactStatePath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "state.json");
}

export function deltaMarkdownPath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "delta.md");
}

export function prevContextSnapshotPath(
  sessionId: string,
  stateDir: string = getStateDir(),
): string {
  return path.join(artifactDir(sessionId, stateDir), "prev-context.txt");
}

export function workstreamsDir(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "workstreams");
}

export function worktreesDir(stateDir: string = getStateDir()): string {
  return path.join(stateDir, "worktrees");
}

export function prWorktreePath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(worktreesDir(stateDir), sessionId);
}

export function approvalsPath(sessionId: string, stateDir: string = getStateDir()): string {
  return path.join(artifactDir(sessionId, stateDir), "approvals.json");
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Replace a file's content so that readers never see a partial write. */
export function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}
