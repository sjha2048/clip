import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigFileError, loadAcpAgent } from "../src/config.ts";
import { isOpenInTerminal, openInTerminal, type TerminalSession } from "../src/open-terminal.ts";

interface StandInOutput {
  cwd: string;
  argv: string[];
  env: Record<string, string | undefined>;
}

const roots: string[] = [];
const procs: Bun.Subprocess<"ignore", "pipe", "inherit">[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    await proc.exited;
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clip-terminal-")));
  roots.push(dir);
  return dir;
}

const STAND_IN_SOURCE = `
import fs from "node:fs";
const out = process.env.STANDIN_OUT;
fs.writeFileSync(
  out,
  JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), env: process.env }),
);
console.log("READY");
const hold = process.env.STANDIN_HOLD;
if (hold) {
  const fd = fs.openSync(hold, "r");
  fs.readSync(fd, new Uint8Array(1), 0, 1, null);
  fs.closeSync(fd);
}
`;

function writeStandIn(dir: string, name = "stand-in.mjs"): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${STAND_IN_SOURCE}`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function waitForLine(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("agent exited before it was ready");
      buffered += decoder.decode(value, { stream: true });
      if (buffered.includes("READY\n")) return;
    }
  })();
}

function shellOpen(cwd: string, shell = "/bin/sh") {
  const files: string[] = [];
  const started: Array<{ proc: Bun.Subprocess<"ignore", "pipe", "inherit">; ready: Promise<void> }> = [];
  const open = async (file: string): Promise<void> => {
    files.push(file);
    const proc = Bun.spawn([shell, file], { cwd, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    procs.push(proc);
    started.push({ proc, ready: waitForLine(proc.stdout) });
  };
  return { open, files, started };
}

function baseSession(root: string, agent: TerminalSession["agent"], overrides: Partial<TerminalSession> = {}): TerminalSession {
  const cwd = overrides.cwd ?? path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  return {
    id: "11111111-1111-4111-8111-111111111111",
    agent,
    sessionId: "22222222-2222-4222-8222-222222222222",
    cwd,
    env: {},
    ...overrides,
  };
}

function outputFrom(file: string): StandInOutput {
  return JSON.parse(fs.readFileSync(file, "utf8")) as StandInOutput;
}

function makeFifo(file: string): void {
  const res = Bun.spawnSync(["mkfifo", file], { stdout: "ignore", stderr: "inherit" });
  if (res.exitCode !== 0) throw new Error(`mkfifo failed for ${file}`);
}

const HOSTILE = `h 'sq' "dq" $HOME \`id\` $(id) ; | & \nend`;

describe("openInTerminal", () => {
  test("quotes hostile paths, arguments and environment values literally", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, `state ${HOSTILE}`);
    const cwd = path.join(root, `folder ${HOSTILE}`);
    fs.mkdirSync(cwd, { recursive: true });
    const standIn = writeStandIn(path.join(root, `bin ${HOSTILE}`), `agent ${HOSTILE}.mjs`);
    const outFile = path.join(root, "out.json");
    const sessionId = `session ${HOSTILE}`;
    const session = baseSession(
      root,
      {
        id: "fake",
        command: standIn,
        args: ["acp"],
        resume: ["--resume", "{sessionId}", "--id={sessionId}", `arg ${HOSTILE}`],
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        sessionId,
        cwd,
        env: {
          STANDIN_OUT: outFile,
          CLIP_STATE_DIR: stateDir,
          CLIP_VALUE: `value ${HOSTILE}`,
          EMPTY_VALUE: "",
        },
      },
    );
    const { open, files, started } = shellOpen(root);

    await openInTerminal(stateDir, session, {
      shellEnv: { PATH: process.env.PATH!, SHELL_ENV_SECRET: "secret-from-shell-env" },
      open,
    });

    const scriptPath = path.join(stateDir, "terminal", `${session.id}.command`);
    expect(files).toEqual([scriptPath]);
    expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o700);
    const script = fs.readFileSync(scriptPath, "utf8");
    expect(script).not.toContain("secret-from-shell-env");
    expect(script).not.toContain("SHELL_ENV_SECRET");

    await started[0]!.ready;
    const output = outputFrom(outFile);
    expect(output.cwd).toBe(cwd);
    expect(output.argv).toEqual(["--resume", sessionId, `--id=${sessionId}`, `arg ${HOSTILE}`]);
    expect(output.env.CLIP_STATE_DIR).toBe(stateDir);
    expect(output.env.CLIP_VALUE).toBe(`value ${HOSTILE}`);
    expect(output.env.EMPTY_VALUE).toBe("");
    expect(output.env.SHELL_ENV_SECRET).toBeUndefined();
    expect(output.env.STANDIN_OUT).toBe(outFile);
  });

  test("uses the agent's resume arguments, not its ACP args", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const standIn = writeStandIn(path.join(root, "bin"));
    const outFile = path.join(root, "out.json");
    const session = baseSession(
      root,
      { id: "fake", command: standIn, args: ["acp"], resume: ["--resume", "{sessionId}"] },
      { sessionId: "44444444-4444-4444-8444-444444444444", env: { STANDIN_OUT: outFile } },
    );
    // The default shell on a Mac; Linux CI does not have it.
    const { open, started } = shellOpen(root, fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh");

    await openInTerminal(stateDir, session, { shellEnv: { PATH: process.env.PATH! }, open });

    await started[0]!.ready;
    const output = outputFrom(outFile);
    expect(output.argv).toEqual(["--resume", session.sessionId]);
    expect(output.argv).not.toContain("acp");
  });

  test("reports running while the process lives, then cleans up when it ends", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const standIn = writeStandIn(path.join(root, "bin"));
    const outFile = path.join(root, "out.json");
    const holdFile = path.join(root, "hold");
    makeFifo(holdFile);
    const session = baseSession(
      root,
      { id: "fake", command: standIn, args: ["acp"], resume: ["--resume", "{sessionId}"] },
      { env: { STANDIN_OUT: outFile, STANDIN_HOLD: holdFile } },
    );
    const { open, started } = shellOpen(root);

    await openInTerminal(stateDir, session, { shellEnv: { PATH: process.env.PATH! }, open });
    await started[0]!.ready;

    expect(await isOpenInTerminal(stateDir, session.id)).toBe(true);

    fs.writeFileSync(holdFile, "x");
    await started[0]!.proc.exited;

    expect(await isOpenInTerminal(stateDir, session.id)).toBe(false);
    // The script names the page, so it goes with the record.
    expect(fs.readdirSync(path.join(stateDir, "terminal"))).toEqual([]);
  });

  test("counts as open while the terminal starts, but not for ever if it never does", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const session = baseSession(root, { id: "fake", command: process.execPath, args: [], resume: ["{sessionId}"] });

    await openInTerminal(stateDir, session, { shellEnv: { PATH: process.env.PATH! }, open: async () => {} });
    expect(await isOpenInTerminal(stateDir, session.id)).toBe(true);

    // As the record would be had the terminal been asked long ago.
    fs.writeFileSync(path.join(stateDir, "terminal", `${session.id}.pid`), `opening\n${Date.now() - 60_000}`);
    expect(await isOpenInTerminal(stateDir, session.id)).toBe(false);
  });

  test("refuses anything but a UUID as the name of its files", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const session = baseSession(
      root,
      { id: "fake", command: process.execPath, args: [], resume: ["{sessionId}"] },
      { id: "../../escape" },
    );

    await expect(
      openInTerminal(stateDir, session, { shellEnv: { PATH: process.env.PATH! }, open: async () => {} }),
    ).rejects.toThrow("not a session ID");
    await expect(isOpenInTerminal(stateDir, session.id)).rejects.toThrow("not a session ID");
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  test("keeps a record written while the old one was being checked", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const session = baseSession(root, { id: "fake", command: process.execPath, args: [], resume: ["{sessionId}"] });
    const record = path.join(stateDir, "terminal", `${session.id}.pid`);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    // Names a process that never started then, so the check finds it stale.
    fs.writeFileSync(record, `${process.pid}\nThu Jan 1 00:00:00 1970\n`);

    const checked = isOpenInTerminal(stateDir, session.id);
    const newer = `opening\n${Date.now()}`;
    fs.writeFileSync(record, newer);

    expect(await checked).toBe(false);
    expect(fs.readFileSync(record, "utf8")).toBe(newer);
  });

  test("treats a reused pid with a different start time as stale", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const standIn = writeStandIn(path.join(root, "bin"));
    const outFile = path.join(root, "out.json");
    const holdFile = path.join(root, "hold");
    makeFifo(holdFile);
    const session = baseSession(
      root,
      { id: "fake", command: standIn, args: ["acp"], resume: ["--resume", "{sessionId}"] },
      { env: { STANDIN_OUT: outFile, STANDIN_HOLD: holdFile } },
    );
    const { open, started } = shellOpen(root);

    await openInTerminal(stateDir, session, { shellEnv: { PATH: process.env.PATH! }, open });
    await started[0]!.ready;
    expect(await isOpenInTerminal(stateDir, session.id)).toBe(true);

    const recordPath = path.join(stateDir, "terminal", `${session.id}.pid`);
    const pid = Number(fs.readFileSync(recordPath, "utf8").split("\n")[0]!.trim());
    fs.writeFileSync(recordPath, `${pid}\nThu Jan  1 00:00:00 1970\n`);

    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(await isOpenInTerminal(stateDir, session.id)).toBe(false);
    expect(fs.existsSync(recordPath)).toBe(false);

    fs.writeFileSync(holdFile, "x");
    await started[0]!.proc.exited;
  });

  test("rejects when the folder is gone", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const standIn = writeStandIn(path.join(root, "bin"));
    const missingCwd = path.join(root, "missing");
    const session = baseSession(
      root,
      { id: "fake", command: standIn, args: [], resume: ["--resume", "{sessionId}"] },
      { cwd: missingCwd },
    );
    fs.rmSync(session.cwd, { recursive: true, force: true });
    const { open, files } = shellOpen(root);

    await expect(openInTerminal(stateDir, session, { shellEnv: { PATH: process.env.PATH! }, open })).rejects.toThrow(
      /folder .* does not exist/i,
    );
    expect(files).toEqual([]);
    expect(fs.existsSync(path.join(stateDir, "terminal", `${session.id}.command`))).toBe(false);
  });

  test("rejects when the agent command is missing", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const session = baseSession(root, {
      id: "fake",
      command: "clip-agent-that-does-not-exist",
      args: [],
      resume: ["--resume", "{sessionId}"],
    });
    const { open, files } = shellOpen(root);

    await expect(openInTerminal(stateDir, session, { shellEnv: { PATH: process.env.PATH! }, open })).rejects.toThrow(
      /command .*not found/i,
    );
    expect(files).toEqual([]);
  });

  test("rejects when the agent has no resume arguments", async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "state");
    const standIn = writeStandIn(path.join(root, "bin"));
    const { open, files } = shellOpen(root);

    const withoutResume = baseSession(root, { id: "fake", command: standIn, args: ["acp"] });
    await expect(
      openInTerminal(stateDir, withoutResume, { shellEnv: { PATH: process.env.PATH! }, open }),
    ).rejects.toThrow(/resume/i);

    const emptyResume = baseSession(root, { id: "fake", command: standIn, args: ["acp"], resume: [] });
    await expect(
      openInTerminal(stateDir, emptyResume, { shellEnv: { PATH: process.env.PATH! }, open }),
    ).rejects.toThrow(/resume/i);
    expect(files).toEqual([]);
  });
});

describe("loadAcpAgent resume config", () => {
  function stateWith(config: unknown): string {
    const stateDir = makeTempDir();
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify(config));
    return stateDir;
  }

  test("defaults omp resume arguments and reads configured ones", () => {
    expect(loadAcpAgent(makeTempDir(), "omp")).toEqual({
      id: "omp",
      command: "omp",
      args: ["acp"],
      resume: ["--resume", "{sessionId}"],
    });
    const stateDir = stateWith({
      agents: { other: { command: "other", args: ["acp"], resume: ["resume", "{sessionId}"] } },
    });
    expect(loadAcpAgent(stateDir, "other")).toEqual({
      id: "other",
      command: "other",
      args: ["acp"],
      resume: ["resume", "{sessionId}"],
    });
  });

  test("rejects malformed resume arguments", () => {
    for (const entry of [
      { command: "omp", resume: "--resume" },
      { command: "omp", resume: [1] },
      { command: "omp", resume: null },
    ]) {
      expect(() => loadAcpAgent(stateWith({ agents: { omp: entry } }), "omp")).toThrow(ConfigFileError);
    }
  });
});
