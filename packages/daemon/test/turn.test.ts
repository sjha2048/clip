import { describe, expect, test } from "bun:test";
import type { SessionUpdate, ToolKind } from "@agentclientprotocol/sdk";
import type { ConversationItem, ObservedSourceState } from "@clip/shared";
import { detectChanges } from "../src/sources/changes.ts";
import { Transcript } from "../src/transcript.ts";

const start = (toolCallId: string, kind: ToolKind, rawInput: object, title = toolCallId): SessionUpdate => ({
  sessionUpdate: "tool_call",
  toolCallId,
  title,
  kind,
  status: "pending",
  rawInput,
});

/** As omp ends a call: its result comes along, with an exit status only when it is not 0. */
const end = (toolCallId: string, status: "completed" | "failed", details: object = {}): SessionUpdate => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  status,
  rawOutput: { content: [{ type: "text", text: "output" }], details },
});

const edit = (toolCallId: string, path: string, oldText: string, newText: string): SessionUpdate => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  status: "completed",
  content: [{ type: "diff", path, oldText, newText }],
});

const say = (sessionUpdate: "user_message_chunk" | "agent_message_chunk", text: string): SessionUpdate => ({
  sessionUpdate,
  content: { type: "text", text },
});

function turn(...updates: SessionUpdate[]): Transcript {
  const transcript = new Transcript();
  for (const update of updates) transcript.apply(update);
  return transcript;
}

/** One line per item; "+" marks those folded into the row. */
const lines = (items: readonly ConversationItem[]): string[] =>
  items.map((item) => {
    if (item.kind === "tool") return `${item.fold ? "+ " : ""}${item.tool.title}`;
    if (item.kind === "summary") return `= ${item.parts.map((part) => part.text).join(" · ")}`;
    return item.text;
  });

const summary = (transcript: Transcript) => transcript.items.flatMap((item) => (item.kind === "summary" ? item.parts : []));

const run = (id: string, command: string, status: "completed" | "failed" = "completed", details: object = {}) => [
  start(id, "execute", { command }, `$ ${command}`),
  end(id, status, details),
];

describe("a finished turn", () => {
  test("folds what went well and keeps edits, failures, refusals and replies", () => {
    const refusals = new Map([["push", "Not run: pushes need your approval as a draft"]]);
    const transcript = new Transcript(refusals);
    for (const update of [
      start("a", "read", { path: "auth.ts" }),
      end("a", "completed"),
      say("agent_message_chunk", "Found it."),
      start("e", "edit", { path: "auth.ts" }),
      edit("e", "auth.ts", "one\ntwo\n", "one\n2\nthree\n"),
      ...run("t", "bun test auth", "failed", { exitCode: 1 }),
      ...run("c", "bun run typecheck"),
      ...run("push", "git push", "failed"),
      start("s", "search", { pattern: "token" }),
      end("s", "completed"),
      say("agent_message_chunk", "Fixed."),
    ]) {
      transcript.apply(update);
    }
    const changes = transcript.endTurn();

    expect(lines(transcript.items)).toEqual([
      "+ a",
      "Found it.",
      "e",
      "$ bun test auth",
      "+ $ bun run typecheck",
      "git push",
      "+ s",
      "Fixed.",
      "= 1 file changed +2 −1 · bun test auth failed · bun run typecheck passed",
    ]);
    expect(new Set(transcript.items.flatMap((item) => (item.kind === "tool" && item.fold ? [item.fold] : []))).size).toBe(1);
    // A client that was watching gets the folded lines and the summary.
    expect(changes).toHaveLength(4);
  });

  test("leaves a single line as it is and says nothing when nothing changed or ran", () => {
    const transcript = turn(start("a", "read", { path: "a.ts" }), end("a", "completed"), say("agent_message_chunk", "ok"));
    transcript.endTurn();
    expect(lines(transcript.items)).toEqual(["a", "ok"]);
  });

  test("only commands that do more than look are summed up", () => {
    const transcript = turn(
      ...run("1", "git status && git diff HEAD~1 | head -50"),
      ...run("2", "gh pr view 11 --json title; gh api repos/o/r/pulls/11/comments"),
      ...run("3", "rg -n token src 2>/dev/null", "failed", { exitCode: 1 }),
      ...run("4", "cat notes.txt > copy.txt"),
      ...run("5", "git diff --check"),
    );
    transcript.endTurn();
    expect(summary(transcript).map((part) => part.text)).toEqual(["cat notes.txt > copy.txt passed", "git diff --check passed"]);
  });

  test("a command says how it last ended, what is wrong comes first, and long lists are cut", () => {
    const transcript = turn(
      ...run("1", "cd /work/repo && bun test", "failed", { exitCode: 1 }),
      ...run("2", "make a"),
      ...run("3", "make b"),
      ...run("4", "cd /work/repo && bun test"),
      ...run("5", "make c", "failed", { timedOut: true }),
      ...run("6", "bun run dev", "completed", { async: { state: "running" } }),
    );
    transcript.endTurn();
    expect(summary(transcript)).toEqual([
      { text: "make c failed", tone: "failed" },
      { text: "bun run dev went to background" },
      { text: "make a passed", tone: "passed" },
      { text: "+2 more" },
    ]);
  });

  test("names only as many commands as fit on the line", () => {
    const transcript = turn(
      ...run("1", `swiftc -O ${"Sources/".repeat(10)}`, "failed", { exitCode: 1 }),
      ...run("2", `bun test ${"packages/".repeat(10)}`, "failed", { exitCode: 1 }),
      ...run("3", "make"),
    );
    transcript.endTurn();
    const parts = summary(transcript);
    expect(parts.map((part) => part.text.split(" ")[0])).toEqual(["swiftc", "+2"]);
    expect(parts.at(-1)).toEqual({ text: "+2 more, 1 failed", tone: "failed" });
  });

  test("never says a command ran when there is no sign that it did", () => {
    const transcript = turn(
      // Turned down by the user or by the tool: a result without an exit status.
      ...run("no", "bun test", "failed"),
      // Code is not a shell command.
      start("eval", "execute", { code: "print(1)" }),
      end("eval", "completed"),
      // A failed edit changed nothing.
      start("e", "edit", { path: "a.ts" }),
      end("e", "failed"),
    );
    transcript.endTurn();
    expect(summary(transcript)).toEqual([]);
  });

  test("files without line counts are counted, and no total is given that leaves one out", () => {
    const transcript = turn(
      start("e", "edit", { path: "/repo/src/a.ts" }),
      edit("e", "/repo/src/a.ts", "x\n", "y\n"),
      start("w", "edit", { path: "src/a.ts" }),
      edit("w", "src/a.ts", "y\n", "z\n"),
      start("p", "edit", { path: "local://plan.md" }),
      end("p", "completed"),
    );
    transcript.endTurn();
    expect(summary(transcript)).toEqual([{ text: "1 file changed +2 −2" }]);

    transcript.apply(start("n", "edit", { path: "new.ts" }));
    transcript.apply(end("n", "completed"));
    transcript.apply(start("m", "edit", { path: "b.ts" }));
    transcript.apply(edit("m", "b.ts", "", "1\n"));
    transcript.endTurn();
    expect(summary(transcript).at(-1)).toEqual({ text: "2 files changed" });
  });

  test("a stopped command did not finish, and one the user never allowed is not mentioned", () => {
    const transcript = turn(
      start("a", "read", { path: "a.ts" }),
      end("a", "completed"),
      start("t", "execute", { command: "bun test" }, "$ bun test"),
      start("r", "execute", { command: "rm -rf build" }, "$ rm -rf build"),
      start("o", "execute", { command: "make ok" }, "$ make ok"),
    );
    transcript.asked("q1", "r");
    transcript.asked("q2", "o");
    transcript.allowed("q2");
    transcript.interrupt();
    // omp reports every open call as failed when it cancels.
    for (const toolCallId of ["t", "r", "o"]) transcript.apply({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    transcript.endTurn();

    expect(summary(transcript).map((part) => part.text)).toEqual(["bun test did not finish", "make ok did not finish"]);
    expect(lines(transcript.items).slice(0, 4)).toEqual(["a", "$ bun test", "$ rm -rf build", "$ make ok"]);
  });

  test("a turn that broke off leaves its open command unfinished and visible", () => {
    const transcript = turn(start("t", "execute", { command: "bun test" }, "$ bun test"));
    transcript.endTurn();
    expect(lines(transcript.items)).toEqual(["$ bun test", "= bun test did not finish"]);
  });

  test("replayed history folds and sums up turn by turn", () => {
    const transcript = turn(
      say("user_message_chunk", "first"),
      start("a", "read", { path: "a.ts" }),
      end("a", "completed"),
      ...run("t", "bun test"),
      say("agent_message_chunk", "done"),
      say("user_message_chunk", "second"),
      start("b", "read", { path: "b.ts" }),
      end("b", "completed"),
      say("agent_message_chunk", "read it"),
    );
    transcript.endTurn();
    expect(lines(transcript.items)).toEqual([
      "first",
      "+ a",
      "+ $ bun test",
      "done",
      "= bun test passed",
      "second",
      "b",
      "read it",
    ]);
  });
});

describe("the step under way", () => {
  test("names the latest open call, then what the agent writes", () => {
    const transcript = new Transcript();
    expect(transcript.step).toBeUndefined();
    transcript.apply(start("a", "read", { path: "src/auth.ts:50-80" }));
    expect(transcript.step).toBe("Reading auth.ts");
    transcript.apply(start("t", "execute", { command: "cd /work/repo && bun test" }));
    expect(transcript.step).toBe("Running bun test");
    transcript.apply(end("t", "completed"));
    expect(transcript.step).toBe("Reading auth.ts");
    transcript.apply(end("a", "completed"));
    expect(transcript.step).toBeUndefined();
    transcript.apply(say("agent_message_chunk", "So"));
    expect(transcript.step).toBe("Replying");
  });

  test("is not a call that Clip refused", () => {
    const refusals = new Map<string, string>();
    const transcript = new Transcript(refusals);
    transcript.apply(start("push", "execute", { command: "git push" }));
    expect(transcript.step).toBe("Running git push");
    refusals.set("push", "Not run: pushes need your approval as a draft");
    transcript.apply({ sessionUpdate: "tool_call_update", toolCallId: "push" });
    expect(transcript.step).toBeUndefined();
  });

  test("stays on one line whatever is searched for", () => {
    expect(turn(start("s", "search", { pattern: "foo\nbar" })).step).toBe("Searching for foo bar");
    expect(turn(start("s", "search", { pattern: " " }, "Search the code")).step).toBe("Search the code");
  });

  test("is cut to fit beside the time", () => {
    const transcript = turn(start("t", "execute", { command: `bun test ${"x".repeat(100)}` }));
    expect(transcript.step).toHaveLength(40);
    expect(transcript.step).toEndWith("…");
  });
});

describe("where a pull request's change is seen", () => {
  const seen = (url: string, revision?: string): ObservedSourceState => ({
    url,
    title: "t",
    revision,
    coverage: "full",
    structured: {},
    observedAt: 1,
  });
  const open = (before: ObservedSourceState, after: ObservedSourceState) =>
    detectChanges(before, { ...after, title: "renamed" })[0]!.openUrl;
  const pull = "https://github.com/o/r/pull/7/files";

  test("the comparison when both commits are known, else the pull request", () => {
    const [a, b] = ["1".repeat(40), "2".repeat(40)];
    expect(open(seen(pull, a), seen(pull, b))).toBe(`https://github.com/o/r/compare/${a}...${b}`);
    expect(open(seen(pull, a), seen(pull))).toBe("https://github.com/o/r/pull/7");
    expect(open(seen(pull, a), seen(pull, a))).toBe("https://github.com/o/r/pull/7");
  });

  test("other sources have no such place", () => {
    const page = "https://acme.atlassian.net/browse/PAY-214";
    expect(open(seen(page, "4"), seen(page, "5"))).toBeUndefined();
  });
});
