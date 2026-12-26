/** A real omp that shares nothing with the user's, talking to a model served by the test. */
import fs from "node:fs";
import path from "node:path";

export const OMP_BIN = Bun.which("omp");

export interface ModelMessage {
  role: string;
}

export interface ModelRequest {
  messages: ModelMessage[];
  tools?: Array<{ function: { name: string; parameters?: unknown } }>;
}

export type ModelReply = { content: string } | { tool: string; args: object };

/** An OpenAI-style model. `answer` decides each reply; `promptTokens` is the context use it reports. */
export function serveModel(answer: (request: ModelRequest) => ModelReply, promptTokens?: () => number | undefined) {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return Response.json({ object: "list", data: [{ id: "probe", object: "model" }] });
      const reply = answer((await req.json()) as ModelRequest);
      const delta =
        "content" in reply
          ? { content: reply.content }
          : {
              tool_calls: [
                {
                  index: 0,
                  id: `call_${++calls}`,
                  type: "function",
                  function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
                },
              ],
            };
      const used = promptTokens?.();
      const chunk = (d: object, reason: string | null) =>
        `data: ${JSON.stringify({
          id: "c",
          object: "chat.completion.chunk",
          created: 0,
          model: "probe",
          choices: [{ index: 0, delta: d, finish_reason: reason }],
          ...(reason && used ? { usage: { prompt_tokens: used, completion_tokens: 10, total_tokens: used + 10 } } : {}),
        })}\n\n`;
      const finish = "content" in reply ? "stop" : "tool_calls";
      return new Response(`${chunk({ role: "assistant", ...delta }, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { stop: () => server.stop(true), baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

/** An environment in which omp only finds what is under `root`. */
export function ompEnv(root: string, baseUrl: string, contextWindow = 128_000): Record<string, string> {
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl,
          api: "openai-completions",
          apiKey: "sk-fake",
          models: [
            {
              id: "probe",
              name: "Probe",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow,
              maxTokens: 4096,
            },
          ],
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(agentDir, "config.yml"),
    "setupVersion: 1\nstartup:\n  setupWizard: false\n  quiet: true\n  checkUpdate: false\n",
  );
  const dir = (name: string) => {
    const full = path.join(root, name);
    fs.mkdirSync(full);
    return full;
  };
  return {
    HOME: dir("home"),
    PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: dir("config"),
    XDG_DATA_HOME: dir("data"),
    XDG_STATE_HOME: dir("xdg-state"),
    XDG_CACHE_HOME: dir("cache"),
    PATH: `${path.dirname(OMP_BIN!)}:/usr/bin:/bin`,
    PI_OFFLINE: "1",
    LANG: "en_US.UTF-8",
    USER: "tester",
  };
}
