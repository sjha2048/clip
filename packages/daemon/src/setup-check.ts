/**
 * What the Mac app's setup screen asks: whether the window's agent is there, whether it starts and
 * whether it has credentials. Nothing here sends a model request or creates a session.
 */
import { client as acpApp, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { SetupCheck } from "@clip/shared";
import pkg from "../package.json" with { type: "json" };
import { loadAcpAgent } from "./config.ts";

const START_TIMEOUT_MS = 20_000;
const MODELS_TIMEOUT_MS = 15_000;
/** Apple's on-device model answers without any login, so it says nothing about one. */
const BUILT_IN_PROVIDER = "apple";

/** Where the daemon would run `command` from, the way it starts an agent. */
export function findCommand(command: string, env: Record<string, string>, relook?: () => void): string | null {
  const find = () => Bun.which(command, { PATH: env.PATH ?? "" });
  const found = find();
  if (found || !relook) return found;
  relook();
  return find();
}

/** Why the agent does not answer as an ACP agent, or nothing when it does. */
async function startError(argv: string[], cwd: string, env: Record<string, string>): Promise<string | undefined> {
  const child = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(child.stderr).text().catch(() => "");
  const input = new WritableStream<Uint8Array>({
    async write(chunk) {
      child.stdin.write(chunk);
      await child.stdin.flush();
    },
  });
  const connection = acpApp({ name: "clip" }).connect(ndJsonStream(input, child.stdout));
  const { promise: expired, resolve } = Promise.withResolvers<"expired">();
  const timer = setTimeout(resolve, START_TIMEOUT_MS, "expired");
  try {
    const reply = await Promise.race([
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "clip", version: pkg.version },
        clientCapabilities: {},
      }),
      expired,
    ]);
    if (reply === "expired") return `It did not answer within ${START_TIMEOUT_MS / 1000} s.`;
    if (reply.protocolVersion !== PROTOCOL_VERSION) return "This version does not work with Clip. Update it.";
    return undefined;
  } catch (error) {
    // It usually ended: what it printed says more than the lost connection.
    const printed = await Promise.race([stderr, Bun.sleep(1_000).then(() => "")]);
    return printed.trim().split("\n").at(-1) || (error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

/** The providers `omp models --json` lists, which are those it has credentials for. */
async function readProviders(argv: string[], cwd: string, env: Record<string, string>): Promise<string[] | undefined> {
  const child = Bun.spawn(argv, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: MODELS_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) return undefined;
  try {
    const { models } = JSON.parse(output) as { models?: unknown };
    if (!Array.isArray(models)) return undefined;
    const providers = models
      .map((model: { provider?: unknown } | null) => model?.provider)
      .filter((provider): provider is string => typeof provider === "string" && provider !== BUILT_IN_PROVIDER);
    return [...new Set(providers)].sort();
  } catch {
    return undefined;
  }
}

export async function checkSetup(opts: {
  stateDir: string;
  env: Record<string, string>;
  /** Reads the login shell's PATH again, for an agent installed since the daemon started. */
  relook?: () => void;
  companion: boolean;
}): Promise<SetupCheck> {
  const { stateDir, env, companion } = opts;
  let command = "omp";
  try {
    const agent = loadAcpAgent(stateDir, "omp");
    command = agent.command;
    const found = findCommand(command, env, opts.relook);
    if (!found) return { command, status: "missing", companion };
    const error = await startError([found, ...agent.args], stateDir, env);
    if (error) return { command, status: "broken", error, companion };
    // Only a plain `… acp` command can be asked for its models the same way.
    const providers =
      agent.args.at(-1) === "acp"
        ? await readProviders([found, ...agent.args.slice(0, -1), "models", "--json"], stateDir, env)
        : undefined;
    return { command, status: "ready", providers, companion };
  } catch (error) {
    return { command, status: "broken", error: error instanceof Error ? error.message : String(error), companion };
  }
}
