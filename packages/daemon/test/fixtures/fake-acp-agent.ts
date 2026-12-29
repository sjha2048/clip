/**
 * Stand-in for an ACP agent. Keeps each session's history in $FAKE_ACP_DIR so that another process
 * can load it, appends what happens to log.jsonl there, and behaves according to the first word of
 * a prompt. It asks as omp does, about `sudo <id>` unless said otherwise: APPROVE, RUN <commands,
 * one a line> (each shown as a tool call, asked about and ended like omp's bash), SETTINGS (asked as
 * omp's approval settings ask), LATE (asks once the turn is cancelled), TWO (two requests at once),
 * WITHDRAW, CARRYON (works on after being rejected, until cancelled), STREAM (until cancelled), DIE (exits
 * when cancelled), STUBBORN (ignores cancel and SIGTERM), TARDY (answers only once told to exit,
 * then takes a while to), STAY (asks, and stays even without a client), CRASH, HUGE (a message
 * past the client's limit), FAIL, ASKFAIL (asks, then fails), LINGER (answers, then takes a while
 * to exit), ASK (a form), DECLINED (requests no window can draw), COMPACT, or MODEL <id> (changes
 * the model). Anything else is answered. A second word "question" makes CRASH and WITHDRAW ask a
 * form.
 * $FAKE_ACP_MODE is "hang" (never creates a session), "hang-load" (never loads one), either with
 * "-once" (only the first time), "no-load", "no-context" (no embedded resources), "models" (offers
 * a model setting, kept in the file `model`) or "future" (a later protocol).
 */
import fs from "node:fs";
import path from "node:path";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ElicitationSchema,
  type PermissionOption,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

const dir = process.env.FAKE_ACP_DIR!;
const mode = process.env.FAKE_ACP_MODE;

/** Whether to hang now: every time in mode `name`, the first time in "name-once". */
function hangs(name: string): boolean {
  if (mode === name) return true;
  if (mode !== `${name}-once` || fs.existsSync(path.join(dir, "hung"))) return false;
  fs.writeFileSync(path.join(dir, "hung"), "");
  return true;
}

const log = (record: object) =>
  fs.appendFileSync(path.join(dir, "log.jsonl"), `${JSON.stringify({ pid: process.pid, ...record })}\n`);
const historyFile = (sessionId: string) => path.join(dir, `${sessionId}.json`);
const history = (sessionId: string): SessionUpdate[] => JSON.parse(fs.readFileSync(historyFile(sessionId), "utf8"));
const remember = (sessionId: string, update: SessionUpdate) =>
  fs.writeFileSync(historyFile(sessionId), JSON.stringify([...history(sessionId), update]));
const chunk = (sessionUpdate: "user_message_chunk" | "agent_message_chunk", text: string): SessionUpdate => ({
  sessionUpdate,
  content: { type: "text", text },
});

const OPTIONS: PermissionOption[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  { optionId: "reject_always", name: "Always reject", kind: "reject_always" },
];

const FORM: ElicitationSchema = {
  type: "object",
  required: ["pick", "count"],
  properties: {
    name: { type: "string", title: "Name", description: "Who you are", default: "Ann" },
    pick: { type: "string", title: "Which?", oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] },
    plain: { type: "string", enum: ["x", "y"] },
    many: { type: "array", title: "Many", items: { anyOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] } },
    tags: { type: "array", items: { type: "string", enum: ["x", "y"] } },
    count: { type: "integer", title: "Count", default: 2 },
    ratio: { type: "number" },
    sure: { type: "boolean", default: false },
    odd: { type: "date-range", title: "Odd", default: 7 },
  },
};

const MODELS = [
  { value: "small", name: "Small" },
  { value: "large", name: "Large" },
];
const modelFile = path.join(dir, "model");

/** The settings of an agent that has a model, after one the client should not take for it. */
function configOptions(grouped: boolean): SessionConfigOption[] {
  const currentValue = fs.existsSync(modelFile) ? fs.readFileSync(modelFile, "utf8") : "small";
  return [
    { type: "select", id: "mode", name: "Mode", category: "mode", currentValue: "a", options: [{ value: "a", name: "A" }] },
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue,
      options: grouped ? [{ group: "all", name: "All", options: MODELS }] : MODELS,
    },
  ];
}

const cancels = new Map<string, () => void>();
const forever = () => new Promise<never>(() => {});
/** Like a real agent mid-turn, which carries on after its stdin closes. */
const stayAlive = () => setInterval(() => {}, 60_000);

const output = new WritableStream<Uint8Array>({
  write(bytes) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
    return promise;
  },
});

agent()
  .onRequest(methods.agent.initialize, ({ params }) => {
    log({ type: "initialize", capabilities: params.clientCapabilities });
    return {
      protocolVersion: mode === "future" ? PROTOCOL_VERSION + 1 : PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: mode !== "no-load",
        promptCapabilities: { embeddedContext: mode !== "no-context" },
      },
    };
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    log({ type: "new", cwd: params.cwd, taskId: process.env.CLIP_TASK_ID });
    if (hangs("hang")) return forever();
    const sessionId = crypto.randomUUID();
    fs.writeFileSync(historyFile(sessionId), "[]");
    return { sessionId, ...(mode === "models" ? { configOptions: configOptions(false) } : {}) };
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    const { sessionId } = params;
    log({ type: "load", cwd: params.cwd, taskId: process.env.CLIP_TASK_ID });
    if (!fs.existsSync(historyFile(sessionId))) {
      // The shape omp uses: the reason is only in `data`.
      throw RequestError.internalError({ details: `ACP session not found: ${sessionId}` });
    }
    if (hangs("hang-load")) return forever();
    for (const update of history(sessionId)) {
      await client.notify(methods.client.session.update, { sessionId, update });
    }
    return mode === "models" ? { configOptions: configOptions(true) } : {};
  })
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    log({ type: "cancel" });
    cancels.get(params.sessionId)?.();
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const block = params.prompt.find((b) => b.type === "text");
    const text = block?.type === "text" ? block.text : "";
    log({ type: "prompt", text });
    const cancelled = new Promise<void>((resolve) => cancels.set(sessionId, resolve));

    const send = (update: SessionUpdate) => client.notify(methods.client.session.update, { sessionId, update });
    const say = async (reply: string) => {
      remember(sessionId, chunk("agent_message_chunk", reply));
      await send(chunk("agent_message_chunk", reply));
    };
    const ask = async (
      toolCallId: string,
      {
        cancellationSignal,
        rawInput = { command: `sudo ${toolCallId}` },
        options = OPTIONS,
      }: { cancellationSignal?: AbortSignal; rawInput?: object; options?: PermissionOption[] } = {},
    ) => {
      const { outcome } = await client.request(
        methods.client.session.requestPermission,
        { sessionId, toolCall: { toolCallId, title: `Run ${toolCallId}`, rawInput }, options },
        { cancellationSignal },
      );
      log({ type: "outcome", toolCallId, outcome });
      return outcome.outcome === "selected" ? outcome.optionId : "cancelled";
    };
    const form = async (cancellationSignal?: AbortSignal) => {
      const response = await client.request(
        methods.client.elicitation.create,
        { sessionId, mode: "form", message: "Fill in the form", requestedSchema: FORM },
        { cancellationSignal },
      );
      log({ type: "response", response });
      return response;
    };
    // As omp replays it: the embedded page and the message come back as one chunk.
    const embedded = params.prompt.flatMap((b) => (b.type === "resource" && "text" in b.resource ? [b.resource.text] : []));
    remember(sessionId, chunk("user_message_chunk", [...embedded, text].join("\n\n")));

    const [keyword, detail] = text.split(" ");
    switch (keyword) {
      case "ASK": {
        const { action } = await form();
        if (action === "cancel") return { stopReason: "cancelled" };
        await say(action);
        break;
      }
      case "DECLINED": {
        const url = await client.request(methods.client.elicitation.create, {
          sessionId,
          mode: "url",
          message: "Sign in",
          elicitationId: "e1",
          url: "https://example.com",
        });
        const elsewhere = await client.request(methods.client.elicitation.create, {
          sessionId: "another",
          mode: "form",
          message: "Not yours",
          requestedSchema: FORM,
        });
        await say(`${url.action} ${elsewhere.action}`);
        break;
      }
      case "COMPACT":
        await send({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
        break;
      case "MODEL":
        fs.writeFileSync(modelFile, detail!);
        await send({ sessionUpdate: "config_option_update", configOptions: configOptions(true) });
        break;
      case "ASKFAIL":
        await ask("rm");
        throw RequestError.internalError({ details: "model unavailable" });
      case "CARRYON":
        if ((await ask("rm")) !== "allow_once") {
          await cancelled;
          return { stopReason: "cancelled" };
        }
        await say("ran");
        break;
      case "APPROVE": {
        const choice = await ask("rm");
        if (choice === "cancelled") return { stopReason: "cancelled" };
        await say(`Chose ${choice}`);
        break;
      }
      case "RUN": {
        const choices: string[] = [];
        for (const command of text.slice("RUN ".length).split("\n")) {
          const toolCallId = `run-${history(sessionId).length}`;
          const tool = async (update: SessionUpdate) => {
            remember(sessionId, update);
            await send(update);
          };
          await tool({
            sessionUpdate: "tool_call",
            toolCallId,
            title: `$ ${command}`,
            kind: "execute",
            status: "pending",
            rawInput: { command },
          });
          const choice = await ask(toolCallId, { rawInput: { command } });
          choices.push(choice);
          const ran = choice === "allow_once";
          await tool({
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: ran ? "completed" : "failed",
            content: [{ type: "content", content: { type: "text", text: ran ? "ran" : "Tool call rejected by user" } }],
          });
        }
        await say(`Chose ${choices.join(" ")}`);
        break;
      }
      case "SETTINGS":
        await say(`Chose ${await ask("eval", { rawInput: { code: "print(1)" }, options: OPTIONS.slice(0, 3) })}`);
        break;
      case "LATE":
        await say("working");
        await cancelled;
        await ask("late", { rawInput: { command: "ls" } });
        return { stopReason: "cancelled" };
      case "TWO": {
        const [one, two] = await Promise.all([ask("one"), ask("two")]);
        await say(`Chose ${one} and ${two}`);
        break;
      }
      case "WITHDRAW": {
        const withdraw = new AbortController();
        const pending =
          detail === "question" ? form(withdraw.signal) : ask("rm", { cancellationSignal: withdraw.signal });
        const answer = pending.catch(() => {});
        await say("asked");
        withdraw.abort();
        await answer;
        await say("withdrawn");
        break;
      }
      case "STREAM":
        await say("working");
        await cancelled;
        return { stopReason: "cancelled" };
      case "DIE":
        await say("working");
        await cancelled;
        process.exit(3);
      case "STUBBORN":
        process.on("SIGTERM", () => log({ type: "sigterm" }));
        stayAlive();
        await say("working");
        return forever();
      case "TARDY": {
        const told = Promise.withResolvers<void>();
        process.on("SIGTERM", () => {
          log({ type: "sigterm" });
          told.resolve();
          // Still running after its answer, so the client's next prompt finds it on the way out.
          setTimeout(() => {
            log({ type: "exit" });
            process.exit(143);
          }, 200);
        });
        await say("working");
        await told.promise;
        return { stopReason: "cancelled" };
      }
      case "STAY":
        stayAlive();
        await ask("rm");
        return forever();
      case "CRASH":
        void (detail === "question" ? form() : ask("rm")).catch(() => {});
        await say("working");
        fs.writeSync(2, "boom: the model exploded\n");
        process.exit(3);
      case "HUGE":
        await send(chunk("agent_message_chunk", "x".repeat(33 * 1024 * 1024)));
        return forever();
      case "FAIL":
        throw RequestError.internalError({ details: "model unavailable" });
      case "LINGER":
        process.on("SIGTERM", () => {
          log({ type: "sigterm" });
          // Long enough that a client that does not wait would start its successor first.
          setTimeout(() => {
            log({ type: "exit" });
            process.exit(0);
          }, 200);
        });
        await say("lingering");
        break;
      default: {
        const resource = params.prompt.find((b) => b.type === "resource");
        const context =
          resource?.type === "resource" && "text" in resource.resource
            ? ` [${resource.resource.uri}: ${resource.resource.text}]`
            : "";
        await say(`Answer to: ${text}${context}`);
      }
    }
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(output, Bun.stdin.stream()));
