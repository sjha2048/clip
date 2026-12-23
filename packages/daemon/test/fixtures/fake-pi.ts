/**
 * Stand-in for `pi --mode rpc`. Appends every launch, prompt and answer to $FAKE_PI_LOG and
 * behaves according to a keyword in the user's request: ASK, EARLY (asks before starting), HOLD,
 * CRASH, VANISH (exits before confirming the prompt) or REJECT. A message sent during a run that
 * contains LATE is confirmed only after the run has settled, and stays unread if it says UNREAD.
 */
import fs from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.0-fake");
  process.exit(0);
}

const session = args[args.indexOf("--session-id") + 1]!;
const log = (record: object) => fs.appendFileSync(process.env.FAKE_PI_LOG!, `${JSON.stringify({ session, ...record })}\n`);
const out = (record: object) => process.stdout.write(`${JSON.stringify(record)}\n`);

function answer(text: string): void {
  out({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
  out({ type: "agent_end", messages: [], willRetry: false });
  out({ type: "agent_settled" });
}

let queued: string[] = [];
log({ type: "launch", cwd: process.cwd(), taskId: process.env.CLIP_TASK_ID, pr: process.env.CLIP_PR_NUMBER });

// Terminal mode: the prompt arrives as a file and the session lasts until "quit" is typed.
const promptFile = args.find((arg) => arg.startsWith("@"));
if (promptFile) {
  log({ type: "prompt", message: fs.readFileSync(promptFile.slice(1), "utf8") });
  console.log("fake pi is ready");
  for await (const line of console) {
    if (line.includes("quit")) process.exit(0);
    log({ type: "steer", message: line });
    console.log(`heard: ${line}`);
  }
}

for await (const line of console) {
  const command = JSON.parse(line);
  const ok = (data?: object) => out({ type: "response", id: command.id, command: command.type, success: true, data });
  switch (command.type) {
    case "get_state":
      ok({ sessionId: session, isStreaming: false });
      break;
    case "prompt": {
      log({ type: "prompt", message: command.message });
      const request: string = command.message.split("The user's request:\n").at(-1);
      if (request.includes("REJECT")) {
        out({ type: "response", id: command.id, command: "prompt", success: false, error: "No model configured" });
        break;
      }
      if (request.includes("VANISH")) process.exit(4);
      ok({ disposition: "started" });
      const question = { type: "extension_ui_request", id: "req-1", method: "confirm", title: "Allow?", message: "Run the tests?" };
      if (request.includes("EARLY")) out(question);
      out({ type: "agent_start" });
      if (request.includes("CRASH")) process.exit(3);
      if (request.includes("ASK")) {
        out(question);
      } else if (!request.includes("HOLD") && !request.includes("EARLY")) {
        answer(`Answer to: ${request}`);
      }
      break;
    }
    case "steer":
      log({ type: "steer", message: command.message });
      if (command.message.includes("LATE")) {
        answer("Settled first");
        if (command.message.includes("UNREAD")) queued.push(command.message);
        ok({ disposition: "queued" });
        break;
      }
      ok();
      answer(`Steered: ${command.message}`);
      break;
    case "clear_queue":
      ok({ steering: queued, followUp: [] });
      queued = [];
      break;
    case "extension_ui_response":
      log({ type: "answer", id: command.id, confirmed: command.confirmed });
      answer("Approved work is done");
      break;
    case "abort":
      ok();
      out({ type: "agent_settled", aborted: true });
      break;
    default:
      ok();
  }
}
