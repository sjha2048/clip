import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Suggestion } from "@clip/shared";
import { TaskRuntime } from "../src/runtime.ts";
import { resolveSourceInvocation, type SourceCaptureInput } from "../src/sources/index.ts";
import { suggest, type SuggestionInput } from "../src/suggestions.ts";

const offered = (capture: SourceCaptureInput, extra: Partial<SuggestionInput> = {}): Suggestion[] =>
  suggest({
    snapshot: resolveSourceInvocation(capture).snapshot,
    changes: [],
    now: Date.now(),
    dismissed: () => [],
    ...extra,
  });
const texts = (capture: SourceCaptureInput): string[] => offered(capture).map((s) => s.text);

const PR = "https://github.com/acme/web/pull/7";
const RUN = "https://github.com/acme/web/actions/runs/99";
const ISSUE = "https://github.com/acme/web/issues/3";
const JIRA = "https://acme.atlassian.net/browse/APP-7";
const NOTION = "https://www.notion.so/acme/Spec-0123456789abcdef0123456789abcdef";
const CONFLUENCE = "https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Design";
const SLACK = "https://acme.slack.com/archives/C0AAAA111/p1700000000123456";
const FIGMA = "https://www.figma.com/design/AbCdEf123/App?node-id=1-2";
const PAGE = "https://docs.example.com/guide";

const SHA = "a".repeat(40);
const WHY = "Why was this changed, and what else uses it?";
const CRITERIA = "Check the code against the acceptance criteria";

describe("a page without a signal gets nothing", () => {
  const quiet: Array<[string, SourceCaptureInput]> = [
    ["a web page with only text", { url: PAGE, text: "A guide.\nWhat is this?" }],
    ["a pull request with only its address", { url: PR }],
    ["a pull request whose commits were not read", { url: PR, text: "Conversation" }],
    ["passing checks", { url: RUN, structured: { checks: [{ name: "test", status: "success" }, { name: "lint", status: "pending" }] } }],
    ["a ticket without criteria", { url: JIRA, text: "Fix the login", structured: { status: "To Do" } }],
    ["a document with nothing selected", { url: NOTION, structured: { sections: [{ heading: "Goals", text: "Ship?" }] } }],
    ["an empty criteria section", { url: NOTION, structured: { sections: [{ heading: "Acceptance criteria", text: "" }] } }],
    ["a Slack channel", { url: "https://acme.slack.com/archives/C0AAAA111", text: "Who has the keys?" }],
    ["a Figma layer with no values read", { url: FIGMA, structured: { node: { id: "1-2", name: "Button" } } }],
    ["no page at all", {}],
  ];
  test.each(quiet)("%s", (_, capture) => {
    expect(offered(capture)).toEqual([]);
  });

  test.each(["denied", "revoked"] as const)("a %s page, whatever it held", (accessState) => {
    const capture = { url: PR, selection: "x", structured: { commits: [{ sha: SHA }] }, accessState };
    expect(offered(capture)).toEqual([]);
  });
});

describe("pull requests and runs", () => {
  test("asks why before anything about findings", () => {
    expect(texts({ url: PR, structured: { commits: [{ sha: SHA, message: "Retry" }] } })).toEqual([WHY]);
  });

  test("names the failed check, and the job on a run", () => {
    const checks = [
      { name: "test", status: "failure" },
      { name: "build", status: "success" },
      { name: "e2e", status: "timed_out" },
    ];
    expect(texts({ url: PR, structured: { checks } })).toEqual(["Find why test and 1 other check failed"]);
    expect(texts({ url: RUN, structured: { checks: checks.slice(0, 2) } })).toEqual(["Find why test failed"]);
    expect(texts({ url: RUN, structured: { checks: [...checks, { name: "docs", status: "failed" }] } })).toEqual([
      "Find why test and 2 other jobs failed",
    ]);
  });

  test("counts open threads, and nothing the page does not mark as open", () => {
    const comment = (id: string, extra: object) => ({ id, text: `Comment ${id}`, ...extra });
    const reviewComments = [
      comment("1", { resolved: false, thread: "a" }),
      comment("2", { resolved: false, thread: "a" }),
      comment("3", { resolved: false, thread: "b" }),
      comment("4", { resolved: true, thread: "c" }),
      comment("5", {}),
    ];
    expect(texts({ url: PR, structured: { reviewComments } })).toEqual(["Address 2 unresolved comments"]);
    expect(texts({ url: PR, structured: { reviewComments: reviewComments.slice(3) } })).toEqual([]);
    expect(texts({ url: PR, structured: { reviewComments: reviewComments.slice(0, 1) } })).toEqual([
      "Address 1 unresolved comment",
    ]);
  });

  test("offers three at most, the most specific first", () => {
    const capture: SourceCaptureInput = {
      url: PR,
      selection: "return null",
      structured: {
        commits: [{ sha: SHA }],
        checks: [{ name: "lint", status: "failure" }],
        reviewComments: [{ id: "1", text: "Why?", resolved: false }],
      },
    };
    expect(offered(capture).map((s) => s.id)).toEqual(["selection", "why", "checks"]);
  });
});

describe("selections", () => {
  test("names the passage of a document", () => {
    expect(texts({ url: NOTION, selection: "Offline downloads resume after a restart\nand more" })).toEqual([
      "Work on the selected section “Offline downloads resume after…”",
    ]);
    expect(texts({ url: CONFLUENCE, selection: "cache", focus: { kind: "heading", id: "h", label: "Design" } })).toEqual([
      "Work on the selected part of “Design”",
    ]);
  });

  test("names the lines of a diff", () => {
    const focus = { kind: "lines" as const, id: "src/a.ts:3-5", label: "src/a.ts:3-5" };
    expect(texts({ url: PR, selection: "return", focus })).toEqual(["Explain lines 3–5 of a.ts and what uses them"]);
    expect(texts({ url: PR, selection: "return", focus: { ...focus, label: "src/a.ts:4-4" } })).toEqual([
      "Explain line 4 of a.ts and what uses it",
    ]);
  });

  test("quotes what is selected anywhere else", () => {
    expect(texts({ url: PAGE, selection: "  idempotency key  " })).toEqual(["Explain the selected text “idempotency key”"]);
  });
});

describe("tickets, threads and designs", () => {
  test("checks the code against criteria from a ticket, a document or an issue", () => {
    expect(texts({ url: JIRA, structured: { acceptanceCriteria: ["Resumes"] } })).toEqual([CRITERIA]);
    expect(texts({ url: JIRA, text: "Acceptance Criteria\n- Resumes" })).toEqual([CRITERIA]);
    expect(texts({ url: NOTION, structured: { sections: [{ heading: "Acceptance Criteria:", text: "Resumes" }] } })).toEqual([
      CRITERIA,
    ]);
    expect(texts({ url: ISSUE, text: "Downloads\nAcceptance criteria\nResumes" })).toEqual([CRITERIA]);
    expect(texts({ url: ISSUE, text: "We need acceptance criteria here." })).toEqual([]);
  });

  test("does not take an empty criteria heading, the next heading or page chrome for items", () => {
    expect(texts({ url: ISSUE, text: "## Acceptance criteria\n## Notes\nTBD" })).toEqual([]);
    expect(texts({ url: ISSUE, text: "Acceptance criteria\nNotes\n\nTBD" })).toEqual([]);
    expect(texts({ url: ISSUE, text: "Acceptance criteria\nAssignees\nNo one assigned" })).toEqual([]);
    expect(texts({ url: ISSUE, text: "Acceptance criteria\n\nAssignees\nNo one assigned" })).toEqual([]);
    expect(texts({ url: ISSUE, text: "Acceptance criteria\nResumes\nWorks offline\nNotes\n\nTBD" })).toEqual([CRITERIA]);
    expect(
      texts({ url: ISSUE, text: "Acceptance criteria\n- Resumes\n- Works offline\n\nAssignees\nNo one assigned" }),
    ).toEqual([CRITERIA]);
  });

  const reply = (text: string, id = "2") => ({ id, author: "bo", text });

  test("offers to answer a thread that ends on a question", () => {
    const structured = { root: reply("Deploy?", "1"), replies: [reply("Who signs off? @ana :eyes:")] };
    expect(texts({ url: SLACK, structured, coverage: "full" })).toEqual(["Answer the open question in this thread"]);
  });

  test("claims no more than was loaded of a partial thread", () => {
    const structured = { replies: [reply("Can we ship Friday?")] };
    expect(texts({ url: SLACK, structured, coverage: "partial" })).toEqual(["Answer the last question shown in this thread"]);
  });

  test("takes the question that started a thread with no replies", () => {
    expect(texts({ url: SLACK, structured: { root: reply("Where are the logs?") } })).toEqual([
      "Answer the last question shown in this thread",
    ]);
  });

  test("leaves a thread alone once something follows the question", () => {
    const structured = { root: reply("Deploy?", "1"), replies: [reply("Who signs off?"), reply("I did.", "3")] };
    expect(texts({ url: SLACK, structured })).toEqual([]);
    expect(texts({ url: SLACK, structured: { replies: [reply("> Who signs off?\nMe")] } })).toEqual([]);
  });

  test("names the selected design", () => {
    const node = { id: "1-2", name: "Primary button", properties: { fill: "#112233" } };
    expect(texts({ url: FIGMA, structured: { node } })).toEqual(["Check the code against the “Primary button” design"]);
  });
});

describe("changes since the last review", () => {
  const now = new Date(2026, 11, 29, 9).getTime();
  const change = (kind: "commits-added" | "content-changed" | "title-changed", confidence: "verified" | "partial") => ({
    id: `chg-${kind}`,
    kind,
    summary: kind,
    confidence,
  });
  const at = (reviewedAt: Date) =>
    offered({ url: PAGE }, { changes: [change("content-changed", "verified")], reviewedAt: reviewedAt.getTime(), now })[0]!.text;

  test("says when, as people do", () => {
    expect(at(new Date(2026, 11, 29, 1))).toBe("What changed since earlier today?");
    expect(at(new Date(2026, 11, 28, 23))).toBe("What changed since yesterday?");
    expect(at(new Date(2026, 11, 24, 12))).toBe("What changed since Thursday?");
    expect(at(new Date(2026, 11, 22, 12))).toBe("What changed since December 22?");
    expect(at(new Date(2025, 11, 3, 12))).toBe("What changed since December 3, 2025?");
  });

  test("does not take a partial text difference or a new title for a change", () => {
    const changes = [change("content-changed", "partial"), change("title-changed", "verified")];
    expect(offered({ url: PAGE }, { changes, reviewedAt: now, now })).toEqual([]);
    expect(offered({ url: PR }, { changes: [change("commits-added", "partial")], reviewedAt: now, now })).toHaveLength(1);
  });
});

describe("on a task", () => {
  let root: string;
  let runtime: TaskRuntime;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clip-sg-")));
    runtime = new TaskRuntime({ stateDir: root });
  });

  afterEach(() => {
    runtime.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const failing = (names: string[], url = PR): SourceCaptureInput => ({
    url,
    structured: { commits: [{ sha: SHA }], checks: names.map((name) => ({ name, status: "failure" })) },
  });
  const open = (capture: SourceCaptureInput) => runtime.invoke("inv", capture);
  const ids = async (capture: SourceCaptureInput) => (await open(capture)).suggestions.map((s) => s.id);

  test("a dismissed suggestion stays away until something new is in it", async () => {
    const first = await open(failing(["test", "lint"]));
    const checks = first.suggestions.find((s) => s.id === "checks")!;
    runtime.dismissSuggestion(first.task.taskId, checks.id, checks.signals);

    runtime.shutdown();
    runtime = new TaskRuntime({ stateDir: root });
    expect(await ids(failing(["test", "lint"]))).toEqual(["why"]);
    // Seeing less of the page is not news.
    expect(await ids(failing(["lint"]))).toEqual(["why"]);
    // Another page is not affected.
    expect(await ids(failing(["test"], "https://github.com/acme/web/pull/8"))).toEqual(["why", "checks"]);
    // A newly failing check also counts as a change since the last review.
    expect(await ids(failing(["test", "e2e"]))).toEqual(["why", "checks", "changes"]);
  });

  test("dismissing one makes room for the next", async () => {
    const capture = {
      ...failing(["test"]),
      selection: "return",
      structured: { ...failing(["test"]).structured, reviewComments: [{ id: "1", text: "Why?", resolved: false }] },
    };
    const first = await open(capture);
    runtime.dismissSuggestion(first.task.taskId, first.suggestions[0]!.id, first.suggestions[0]!.signals);
    expect(await ids(capture)).toEqual(["why", "checks", "unresolved"]);
  });

  test("revoking a bare key forgets dismissed suggestions on the scoped page", () => {
    const scoped = "t=acme.atlassian.net|jira:APP-7";
    runtime.store.addDismissedSignals(scoped, "criteria", ["deadbeef"]);
    runtime.store.addDismissedSignals("t=acme.atlassian.net|jira:APP-8", "criteria", ["cafe"]);
    runtime.revokeSource("jira:APP-7");
    expect(runtime.store.dismissedSignals(scoped, "criteria")).toEqual([]);
    expect(runtime.store.dismissedSignals("t=acme.atlassian.net|jira:APP-8", "criteria")).toEqual(["cafe"]);
  });

  test("asks what changed once the page differs from the last review", async () => {
    const yesterday = Date.now() - 86_400_000;
    const page = (criteria: string[], capturedAt?: number): SourceCaptureInput => ({
      url: JIRA,
      structured: { acceptanceCriteria: criteria },
      capturedAt,
    });
    expect(await ids(page(["Resumes"], yesterday))).toEqual(["criteria"]);
    const back = await open(page(["Resumes", "Works offline"]));
    expect(back.suggestions.map((s) => s.text)).toEqual(["What changed since yesterday?", CRITERIA]);

    // Nothing is read when a task is opened from the menu, and nothing when access is gone.
    expect((await runtime.invoke("menu", { taskId: back.task.taskId })).suggestions).toEqual([]);
    expect((await open({ url: JIRA, accessState: "denied" })).suggestions).toEqual([]);
    runtime.revokeSource(back.task.scopedKey);
    expect((await open(page(["Resumes"]))).suggestions).toEqual([]);
  });
});
