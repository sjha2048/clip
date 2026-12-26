import fs from "node:fs";
import path from "node:path";
import { isUuid } from "@clip/shared";
import { startedAt } from "./acp.ts";
import type { ConfiguredAgent } from "./config.ts";
import { ensureDir } from "./paths.ts";

/** How long a terminal that was asked to open counts as open before its script has said it runs. */
const OPENING_MS = 15_000;
const OPENING = "opening";

export interface TerminalSession {
  id: string;
  agent: ConfiguredAgent;
  sessionId: string;
  cwd: string;
  env: Record<string, string>;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function terminalDir(stateDir: string): string {
  return path.join(stateDir, "terminal");
}

/** A session's script (`command`) or the record of its terminal (`pid`). */
function terminalFile(stateDir: string, id: string, kind: "command" | "pid" | "pid.tmp"): string {
  if (!isUuid(id)) throw new Error("Cannot open terminal: that is not a session ID.");
  return path.join(terminalDir(stateDir), `${id}.${kind}`);
}

/** Forget that a terminal has or had the session. The script names the page, so it goes too. */
export function removeTerminalRecord(stateDir: string, id: string): void {
  for (const kind of ["command", "pid", "pid.tmp"] as const) fs.rmSync(terminalFile(stateDir, id, kind), { force: true });
}

function isExecutable(file: string): boolean {
  try {
    return fs.statSync(file).isFile() && (fs.accessSync(file, fs.constants.X_OK), true);
  } catch {
    return false;
  }
}

function resolveCommand(command: string, cwd: string, shellEnv: Record<string, string>): string {
  if (command.includes("/")) {
    const resolved = path.isAbsolute(command) ? command : path.resolve(cwd, command);
    if (isExecutable(resolved)) return resolved;
  } else {
    const found = Bun.which(command, { PATH: shellEnv.PATH ?? process.env.PATH ?? "" });
    if (found && isExecutable(found)) return found;
  }
  throw new Error(`Cannot open terminal: agent command "${command}" was not found or is not executable.`);
}

function buildScript(recordPath: string, session: TerminalSession, command: string, args: string[]): string {
  const exports = Object.entries(session.env).map(([key, value]) => `export ${quote(`${key}=${value}`)}`);
  return [
    "#!/bin/sh",
    `cd -- ${quote(session.cwd)} || exit 1`,
    ...exports,
    // The same locale and zone as `startedAt` reads with. Renamed into place: a half-written
    // record would be taken for a stale one.
    `{`,
    `  printf '%s\\n' "$$"`,
    `  LC_ALL=C TZ=UTC /bin/ps -o lstart= -p "$$"`,
    `} > ${quote(`${recordPath}.tmp`)}`,
    `mv -f ${quote(`${recordPath}.tmp`)} ${quote(recordPath)}`,
    `exec ${[command, ...args].map(quote).join(" ")}`,
    "",
  ].join("\n");
}

async function defaultOpen(file: string): Promise<void> {
  const proc = Bun.spawn(["/usr/bin/open", file], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const code = await proc.exited;
  if (code !== 0) {
    const detail = (await new Response(proc.stderr).text()).trim();
    throw new Error(`Could not open terminal${detail ? `: ${detail}` : "."}`);
  }
}

/** Opens it in whatever app the user has set for .command files. Throws a clear error when the agent has no `resume`, the folder is gone or the command is missing. */
export async function openInTerminal(
  stateDir: string,
  session: TerminalSession,
  opts: { shellEnv: Record<string, string>; open?: (file: string) => Promise<void> },
): Promise<void> {
  const resume = session.agent.resume;
  if (!resume || resume.length === 0) {
    throw new Error(`Cannot open terminal: agent "${session.agent.id}" has no resume arguments for opening a session.`);
  }
  let folder = false;
  try {
    folder = fs.statSync(session.cwd).isDirectory();
  } catch {
    folder = false;
  }
  if (!folder) {
    throw new Error(`Cannot open terminal: folder "${session.cwd}" does not exist.`);
  }
  const command = resolveCommand(session.agent.command, session.cwd, opts.shellEnv);
  const args = resume.map((arg) => arg.replaceAll("{sessionId}", session.sessionId));

  const scriptPath = terminalFile(stateDir, session.id, "command");
  const recordPath = terminalFile(stateDir, session.id, "pid");
  ensureDir(terminalDir(stateDir));
  fs.writeFileSync(scriptPath, buildScript(recordPath, session, command, args), { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);

  fs.writeFileSync(recordPath, `${OPENING}\n${Date.now()}`, { mode: 0o600 });
  try {
    await (opts.open ?? defaultOpen)(scriptPath);
  } catch (error) {
    removeTerminalRecord(stateDir, session.id);
    throw error;
  }
}

/** Whether a terminal was asked to open it; `isOpenInTerminal` says whether it still has it. */
export function hasTerminalRecord(stateDir: string, id: string): boolean {
  return fs.existsSync(terminalFile(stateDir, id, "pid"));
}

/** IDs of the sessions that have a record, whether or not a terminal still has them. */
export function terminalRecords(stateDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(terminalDir(stateDir));
  } catch {
    return [];
  }
  return names.flatMap((name) => (name.endsWith(".pid") && isUuid(name.slice(0, -4)) ? [name.slice(0, -4)] : []));
}

/** True while the process started that way is still running, also after a daemon restart. */
export async function isOpenInTerminal(stateDir: string, id: string): Promise<boolean> {
  const recordPath = terminalFile(stateDir, id, "pid");
  const read = (): string | undefined => {
    try {
      return fs.readFileSync(recordPath, "utf8");
    } catch {
      return undefined;
    }
  };
  const raw = read();
  if (raw === undefined) return false;
  const [first = "", ...rest] = raw.trim().split(/\s+/);
  const pid = Number(first);
  const open =
    first === OPENING
      ? Date.now() - Number(rest[0]) < OPENING_MS
      : Number.isInteger(pid) && pid > 1 && rest.length > 0 && (await startedAt(pid)) === rest.join(" ");
  // The terminal may have been asked again while the process was looked up: that record stays.
  if (!open && read() === raw) removeTerminalRecord(stateDir, id);
  return open;
}
