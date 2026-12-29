import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { configPath } from "../src/paths.ts";
import { checkSetup } from "../src/setup-check.ts";

/** Answers `initialize` as an ACP agent does, and `models --json` with what FAKE_MODELS holds. */
const AGENT = `#!${process.execPath}
if (process.argv.includes("models")) {
  process.stdout.write(process.env.FAKE_MODELS ?? "");
  process.exit(0);
}
for await (const line of console) {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } }));
}
`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A state dir whose window runs `command args…`, and a `bin` holding the fake agent as `fake-omp`. */
function setup(command = "fake-omp", args = ["acp"]) {
  const stateDir = fs.realpathSync(fs.mkdtempSync("/tmp/clip-setup-"));
  cleanups.push(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const bin = path.join(stateDir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "fake-omp"), AGENT, { mode: 0o755 });
  fs.writeFileSync(configPath(stateDir), JSON.stringify({ agents: { omp: { command, args } } }));
  const env: Record<string, string> = { PATH: bin };
  return { stateDir, bin, env };
}

const models = (...providers: string[]) =>
  JSON.stringify({ models: providers.map((provider) => ({ provider, id: "m" })) });

describe("setup check", () => {
  test("a command that is not on the daemon's PATH is missing", async () => {
    const { stateDir } = setup();
    expect(await checkSetup({ stateDir, env: { PATH: "" }, companion: false })).toEqual({
      command: "fake-omp",
      status: "missing",
      companion: false,
    });
  });

  test("an agent installed since the daemon started is found by reading the PATH again", async () => {
    const { stateDir, bin, env } = setup();
    env.PATH = "";
    const check = await checkSetup({ stateDir, env, relook: () => (env.PATH = bin), companion: true });
    expect(check).toMatchObject({ status: "ready", companion: true });
  });

  test("an agent that ends instead of answering did not start, and says what it printed", async () => {
    const { stateDir, env } = setup("/bin/sh", ["-c", "echo 'libfoo is missing' >&2; exit 3"]);
    expect(await checkSetup({ stateDir, env, companion: false })).toMatchObject({
      status: "broken",
      error: "libfoo is missing",
    });
  });

  test("names each provider with credentials once, without the built-in on-device model", async () => {
    const { stateDir, env } = setup();
    env.FAKE_MODELS = models("openai", "apple", "anthropic", "openai");
    expect((await checkSetup({ stateDir, env, companion: false })).providers).toEqual(["anthropic", "openai"]);
  });

  test("only the on-device model means no provider is set up", async () => {
    const { stateDir, env } = setup();
    env.FAKE_MODELS = models("apple");
    expect((await checkSetup({ stateDir, env, companion: false })).providers).toEqual([]);
  });

  test("says nothing about logins when the models cannot be read", async () => {
    const { stateDir, env } = setup();
    env.FAKE_MODELS = "error: unknown command";
    const check = await checkSetup({ stateDir, env, companion: false });
    expect(check.status).toBe("ready");
    expect(check.providers).toBeUndefined();
  });
});
