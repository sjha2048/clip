/**
 * Stand-in for an ACP agent. Keeps each session's history in $FAKE_ACP_DIR so that another process
 * can load it, appends what happens to log.jsonl there, and behaves according to the first word of
 * a prompt: APPROVE, TWO (two requests at once), WITHDRAW, STREAM (until cancelled), DIE (exits
 * when cancelled), STUBBORN (ignores cancel and SIGTERM), TARDY (answers only once told to exit,
 * then takes a while to), STAY (asks, and stays even without a client), CRASH, HUGE (a message
 * past the client's limit), FAIL, or LINGER (answers, then takes a while to exit). Anything else
 * is answered.
 * $FAKE_ACP_MODE is "hang" (never creates a session), "hang-load" (never loads one), "no-load" or
 * "future" (a later protocol).
 */
import fs from "node:fs";
import path from "node:path";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type PermissionOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

const dir = process.env.FAKE_ACP_DIR!;
const mode = process.env.FAKE_ACP_MODE;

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
];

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
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: mode === "future" ? PROTOCOL_VERSION + 1 : PROTOCOL_VERSION,
    agentCapabilities: { loadSession: mode !== "no-load", promptCapabilities: { embeddedContext: true } },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    log({ type: "new", cwd: params.cwd, taskId: process.env.CLIP_TASK_ID });
    if (mode === "hang") return forever();
    const sessionId = crypto.randomUUID();
    fs.writeFileSync(historyFile(sessionId), "[]");
    return { sessionId };
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    const { sessionId } = params;
    log({ type: "load", cwd: params.cwd, taskId: process.env.CLIP_TASK_ID });
    if (!fs.existsSync(historyFile(sessionId))) {
      // The shape omp uses: the reason is only in `data`.
      throw RequestError.internalError({ details: `ACP session not found: ${sessionId}` });
    }
    if (mode === "hang-load") return forever();
    for (const update of history(sessionId)) {
      await client.notify(methods.client.session.update, { sessionId, update });
    }
    return {};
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
    const ask = async (toolCallId: string, cancellationSignal?: AbortSignal) => {
      const { outcome } = await client.request(
        methods.client.session.requestPermission,
        { sessionId, toolCall: { toolCallId, title: `Run ${toolCallId}` }, options: OPTIONS },
        { cancellationSignal },
      );
      log({ type: "outcome", toolCallId, outcome });
      return outcome.outcome === "selected" ? outcome.optionId : "cancelled";
    };
    remember(sessionId, chunk("user_message_chunk", text));

    switch (text.split(" ")[0]) {
      case "APPROVE": {
        const choice = await ask("rm");
        if (choice === "cancelled") return { stopReason: "cancelled" };
        await say(`Chose ${choice}`);
        break;
      }
      case "TWO": {
        const [one, two] = await Promise.all([ask("one"), ask("two")]);
        await say(`Chose ${one} and ${two}`);
        break;
      }
      case "WITHDRAW": {
        const withdraw = new AbortController();
        const answer = ask("rm", withdraw.signal).catch(() => {});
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
        void ask("rm").catch(() => {});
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
