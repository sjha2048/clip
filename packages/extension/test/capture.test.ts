import { describe, expect, test } from "bun:test";
import { collectPage, parsePage, type RawPage, type Site } from "../lib/extract";
import { FOCUS_GRACE_MS, WindowFocus } from "../lib/focus";
import { bindArtifact, samePage, toPageContext } from "../lib/identity";

/** What the DOM layer hands over for a fully loaded page. */
function page(site: Site, url: string, data: Partial<RawPage> = {}): RawPage {
  return { site, url, title: "Tab title", ready: true, ...data };
}

describe("generic page", () => {
  test("keeps selection and text, and links only to other work items", () => {
    const capture = parsePage(
      page("page", "https://example.com/notes", {
        selection: "picked",
        text: "Body   \n\n\n\nmore",
        links: [
          ["/about", "About"],
          ["https://github.com/acme/web", "Repo"],
          ["https://github.com/acme/web/pull/7", "PR 7"],
          ["https://github.com/acme/web/pull/7/files", "Files"],
          ["https://acme.atlassian.net/browse/OPS-2", ""],
          ["mailto:a@example.com", "Mail"],
        ],
      }),
    );
    expect(capture).toMatchObject({ selection: "picked", text: "Body\n\nmore", coverage: "partial" });
    expect(capture.sourceLinks?.map((l) => [l.key, l.label])).toEqual([
      ["gh:acme/web#7", "PR 7"],
      ["jira:OPS-2", "OPS-2"],
    ]);
    expect(capture.structured).toBeUndefined();
  });

  test("reports what was actually read when there is no text", () => {
    const url = "https://example.com/app";
    expect(parsePage(page("page", url, { selection: "x" })).coverage).toBe("selection-only");
    expect(parsePage(page("page", url)).coverage).toBe("url-only");
  });
});

describe("notion", () => {
  const url = "https://www.notion.so/acme/Plan-0123456789abcdef0123456789abcdef";
  const outline = [
    { text: "Preamble" },
    { id: "11111111-2222-3333-4444-555555555555", text: "Goals", heading: true },
    { id: "aaaaaaaa-2222-3333-4444-555555555555", text: "Ship it", selected: true },
    { id: "bbbbbbbb-2222-3333-4444-555555555555", text: "Risks", heading: true },
  ];

  test("groups blocks under headings and focuses the selected block", () => {
    const capture = parsePage(page("notion", url, { selection: "Ship", text: "Goals\nShip it", outline }));
    expect(capture.structured?.sections).toEqual([
      { id: "11111111222233334444555555555555", heading: "Goals", text: "Ship it" },
      { id: "bbbbbbbb222233334444555555555555", heading: "Risks", text: "" },
    ]);
    expect(capture.focus).toEqual({ kind: "block", id: "aaaaaaaa222233334444555555555555" });
    expect(capture.coverage).toBe("partial");
  });
});

describe("jira", () => {
  const issue = {
    key: "OPS-12",
    href: "/browse/OPS-12",
    summary: "Fix login",
    status: "In Progress",
    description: "Users cannot log in.",
  };

  test("reads the issue page, with criteria from the list under their heading", () => {
    const capture = parsePage(
      page("jira", "https://acme.atlassian.net/browse/OPS-12", {
        text: "Fix login",
        issue,
        comments: [{ id: "issue-comment-base.ak-comment.10000/10100", author: "Ana", text: "On it" }],
        outline: [
          { text: "Acceptance Criteria:" },
          { text: "Acceptance Criteria:" },
          { text: "", items: ["SSO works", "Errors are shown"] },
        ],
      }),
    );
    expect(capture.url).toBe("https://acme.atlassian.net/browse/OPS-12");
    expect(capture.structured).toEqual({
      status: "In Progress",
      description: "Users cannot log in.",
      acceptanceCriteria: ["SSO works", "Errors are shown"],
      comments: [{ id: "10100", author: "Ana", text: "On it" }],
    });
    expect(capture.coverage).toBe("partial");
  });

  test("does not take a list from a later section as criteria", () => {
    const capture = parsePage(
      page("jira", "https://acme.atlassian.net/browse/OPS-12", {
        issue,
        outline: [
          { text: "Acceptance Criteria", heading: true },
          { text: "TBD" },
          { text: "Subtasks", heading: true },
          { text: "", items: ["unrelated"] },
        ],
      }),
    );
    expect(capture.structured).not.toHaveProperty("acceptanceCriteria");
    expect(capture.structured).not.toHaveProperty("comments");
  });

  test("points a board modal at the open issue, not the board", () => {
    const capture = parsePage(
      page("jira", "https://acme.atlassian.net/jira/software/projects/OPS/boards/1", {
        text: "Fix login",
        issue,
      }),
    );
    expect(capture.url).toBe("https://acme.atlassian.net/browse/OPS-12");
    expect(capture.title).toBe("[OPS-12] Fix login");
  });

  test("keeps the tab URL when it already names the open issue", () => {
    const url = "https://acme.atlassian.net/jira/software/projects/OPS/boards/1?selectedIssue=OPS-12";
    expect(parsePage(page("jira", url, { text: "Fix login", issue })).url).toBe(url);
  });

  test("never attributes board text to an issue that has not loaded", () => {
    const capture = parsePage(
      page("jira", "https://acme.atlassian.net/jira/software/projects/OPS/boards/1?selectedIssue=OPS-12", {
        ready: false,
        text: "To do OPS-99 Unrelated card",
        links: [["/browse/OPS-99", "OPS-99"]],
      }),
    );
    expect(capture.text).toBeUndefined();
    expect(capture.sourceLinks).toBeUndefined();
    expect(capture.coverage).toBe("url-only");
  });
});

describe("mismatched views", () => {
  test.each([
    ["jira", "https://acme.atlassian.net/jira/software/projects/OPS/boards/1?selectedIssue=OPS-12"],
    ["slack", "https://app.slack.com/client/T01/C02ABC?thread_ts=1712000000.000100"],
  ] as const)("keeps nothing from a %s view that is not the named item", (site, url) => {
    const capture = parsePage(
      page(site, url, {
        selection: "another card",
        text: "Other content",
        links: [["https://github.com/acme/web/pull/7", "PR 7"]],
        diffLines: { filePath: "a", startLine: 1, endLine: 1 },
      }),
    );
    expect(JSON.parse(JSON.stringify(capture))).toEqual({ url, coverage: "url-only", accessState: "authorized" });
  });
});

describe("side panel binding", () => {
  const board = "https://acme.atlassian.net/jira/software/projects/OPS/boards/1";
  const context = toPageContext(
    parsePage(page("jira", board, { text: "Fix", issue: { key: "OPS-12", summary: "Fix" } })),
    0,
  );

  test("binds a board modal to the open issue rather than the board", () => {
    expect(context.url).toBe("https://acme.atlassian.net/browse/OPS-12");
    expect(context.title).toBe("[OPS-12] Fix");
    expect(bindArtifact(context.url, context.title, undefined).key).toBe("t=acme.atlassian.net|jira:OPS-12");
  });

  test("separates Jira sites and browser profiles", () => {
    const key = (host: string, profile?: string) =>
      bindArtifact(`https://${host}.atlassian.net/browse/OPS-12`, "", profile).key;
    expect(new Set([key("acme"), key("other"), key("acme", "p1"), key("acme", "p2")]).size).toBe(4);
  });
});

describe("requested page comparison", () => {
  test("ignores only one trailing slash of the path", () => {
    expect(samePage("https://a.test/x/?q=1#h", "https://a.test/x?q=1#h")).toBe(true);
    expect(samePage("https://a.test/?item=one", "https://a.test/?item=one/")).toBe(false);
    expect(samePage("https://a.test/x#one", "https://a.test/x#one/")).toBe(false);
    expect(samePage("https://a.test/x", "https://a.test/x//")).toBe(false);
    expect(samePage("https://a.test/x", "http://a.test/x")).toBe(false);
  });
});

describe("window focus", () => {
  test("counts the focused window, and a left one only within the grace period", () => {
    const focus = new WindowFocus();
    focus.change(1, 0);
    expect(focus.candidates(60_000)).toEqual([1]);
    focus.change(-1, 60_000);
    expect(focus.candidates(60_000 + FOCUS_GRACE_MS)).toEqual([1]);
    expect(focus.candidates(60_001 + FOCUS_GRACE_MS)).toEqual([]);
  });

  test("prefers the focused window and keeps the one left before a popup", () => {
    const focus = new WindowFocus();
    focus.seed(1);
    focus.change(2, 100);
    focus.change(-1, 200);
    expect(focus.candidates(300)).toEqual([2, 1]);
    focus.change(1, 400);
    expect(focus.candidates(500)).toEqual([1, 2]);
  });

  test("has no window until one is known to have had focus", () => {
    const focus = new WindowFocus();
    focus.change(-1, 0);
    focus.seed(1);
    expect(focus.candidates(0)).toEqual([]);
  });
});

describe("capture size", () => {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

  test("trims an oversized capture below 1 MB and reports it as partial", () => {
    const outline = Array.from({ length: 200 }, (_, i) => [
      { text: `H${i}`, heading: true },
      { text: "漢".repeat(8_000) },
    ]).flat();
    const capture = parsePage(page("notion", "https://www.notion.so/x", { text: "body", outline }));
    expect(bytes(capture)).toBeLessThan(1_000_000);
    expect(capture.coverage).toBe("partial");
    expect(capture.text).toBe("body");
  });

  test("downgrades a full thread once it has to be trimmed", () => {
    const rows = [
      { ts: "1712000000.000100", text: "Root" },
      { separator: "150 replies" },
      ...Array.from({ length: 150 }, (_, i) => ({ ts: `1712000${100 + i}.000200`, text: "漢".repeat(8_000) })),
    ];
    const capture = parsePage(
      page("slack", "https://app.slack.com/client/T01/C02ABC", { text: "Root", thread: { rows, incomplete: false } }),
    );
    expect(bytes(capture)).toBeLessThan(1_000_000);
    expect(capture.coverage).toBe("partial");
  });
});

describe("slack", () => {
  const tab = "https://app.slack.com/client/T01/C02ABC";
  const permalink = (ts: string, root = "1712000000.000100") =>
    `https://acme.slack.com/archives/C02ABC/p${ts.replace(".", "")}?thread_ts=${root}&cid=C02ABC`;
  const thread = (count: number) => ({
    incomplete: false,
    rows: [
      { ts: "1712000000.000100", href: permalink("1712000000.000100"), author: "Ana", text: "Deploy?" },
      { separator: `${count} replies` },
      { ts: "1712000001.000200", href: permalink("1712000001.000200"), author: "Bo", text: "Yes" },
      { href: permalink("1712000002.000300"), text: "Now" },
    ],
  });

  test("captures the open thread as full when every reply is loaded", () => {
    const capture = parsePage(page("slack", tab, { text: "Deploy?\nYes\nNow", thread: thread(2) }));
    expect(capture.url).toBe(permalink("1712000000.000100"));
    expect(capture.structured?.replies).toEqual([
      { id: "1712000001.000200", author: "Bo", text: "Yes" },
      { id: "1712000002.000300", author: "Bo", text: "Now" },
    ]);
    expect(capture.structured?.root).toEqual({ id: "1712000000.000100", author: "Ana", text: "Deploy?" });
    expect(capture.coverage).toBe("full");
  });

  test("does not claim full coverage for a partially loaded thread or page", () => {
    const coverage = (data: Partial<RawPage>) =>
      parsePage(page("slack", tab, { text: "Deploy?", thread: thread(2), ...data })).coverage;
    expect(coverage({ thread: thread(5) })).toBe("partial");
    expect(coverage({ ready: false })).toBe("partial");
    expect(coverage({ thread: { ...thread(2), incomplete: true } })).toBe("partial");
    expect(coverage({ text: "x".repeat(36_001) })).toBe("partial");
    expect(coverage({ thread: { incomplete: false, rows: thread(2).rows.slice(2) } })).toBe("partial");
  });

  test("builds a permalink from the client URL when messages carry no links", () => {
    const capture = parsePage(
      page("slack", tab, {
        text: "Deploy?",
        thread: {
          incomplete: false,
          rows: [{ ts: "1712000000.000100", text: "Deploy?" }, { separator: "1 reply" }],
        },
      }),
    );
    expect(capture.url).toBe(
      `${tab}/thread/C02ABC-1712000000.000100?thread_ts=1712000000.000100`,
    );
  });
});

describe("confluence", () => {
  test("captures sections, comments, revision and the selected heading", () => {
    const capture = parsePage(
      page("confluence", "https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Design", {
        selection: "cache",
        text: "Design\nUse a cache",
        outline: [
          { text: "Design", heading: true, id: "Design-Design" },
          { text: "Use a cache", selected: true },
        ],
        comments: [{ id: "comment-55", author: "Ana", text: "Why?" }],
        revision: "7",
      }),
    );
    expect(capture.structured).toEqual({
      sections: [{ id: "Design-Design", heading: "Design", text: "Use a cache" }],
      comments: [{ id: "55", author: "Ana", text: "Why?" }],
    });
    expect(capture.revision).toBe("7");
    expect(capture.focus).toEqual({ kind: "heading", id: "Design-Design", label: "Design" });
    expect(capture.coverage).toBe("partial");
  });
});

describe("github", () => {
  const sha = "a".repeat(40);

  test("captures review comments, commits, checks, head SHA and selected lines", () => {
    const capture = parsePage(
      page("github", "https://git.corp.example/acme/web/pull/7/files", {
        selection: "return null;",
        text: "diff",
        diffLines: { filePath: "src/a.ts", startLine: 3, endLine: 5 },
        comments: [{ id: "discussion_r99", author: "bo", text: "Handle this" }],
        commitLinks: [
          [`/acme/web/pull/7/commits/${sha}`, "Fix null"],
          [`/acme/web/pull/7/commits/${sha}`, "aaaaaaa"],
        ],
        checks: [
          { name: "build", icon: "octicon octicon-check color-fg-success" },
          { name: "lint", icon: "octicon octicon-x" },
          { name: "unknown", icon: "" },
        ],
        headShas: ["", `/acme/web/pull/7/partial?head_sha=${sha}`],
      }),
    );
    expect(capture.structured).toEqual({
      reviewComments: [{ id: "99", author: "bo", text: "Handle this" }],
      commits: [{ sha, message: "Fix null" }],
      checks: [
        { name: "build", status: "success" },
        { name: "lint", status: "failure" },
      ],
    });
    expect(capture.revision).toBe(sha);
    expect(capture.focus).toMatchObject({ kind: "lines", id: "src/a.ts:3-5" });
    expect(capture.coverage).toBe("partial");
  });

  test("a comment read twice keeps the thread state of either", () => {
    const comments = [
      { id: "discussion_r7", text: "Rename this" },
      { id: "discussion_r7", text: "Rename this", resolved: false, thread: "t7" },
    ];
    expect(parsePage(page("github", "https://github.com/acme/web/pull/7", { comments })).structured?.reviewComments).toEqual([
      { id: "7", author: undefined, text: "Rename this", resolved: false, thread: "t7" },
    ]);
  });

  test("keeps whether a comment's thread is resolved only where the page says", () => {
    const capture = parsePage(
      page("github", "https://github.com/acme/web/pull/7", {
        comments: [
          { id: "discussion_r1", text: "Open", resolved: false, thread: "review-thread-or-comment-id-1" },
          { id: "discussion_r2", text: "Unmarked" },
        ],
      }),
    );
    expect(capture.structured?.reviewComments).toStrictEqual([
      { id: "1", author: undefined, text: "Open", resolved: false, thread: "review-thread-or-comment-id-1" },
      { id: "2", author: undefined, text: "Unmarked" },
    ]);
  });

  test("keeps each review thread in a shared page frame apart", () => {
    class El {
      readonly tag: string;
      readonly attrs: Record<string, string>;
      readonly children: El[] = [];
      parent?: El;
      readonly text: string;
      constructor(tag: string, attrs: Record<string, string> = {}, text = "") {
        this.tag = tag;
        this.attrs = attrs;
        this.text = text;
      }
      add(...children: El[]): this {
        for (const child of children) {
          child.parent = this;
          this.children.push(child);
        }
        return this;
      }
      get id(): string {
        return this.attrs.id ?? "";
      }
      get innerText(): string {
        return this.text || this.children.map((child) => child.innerText).join("\n");
      }
      get textContent(): string {
        return this.text + this.children.map((child) => child.textContent).join("");
      }
      getAttribute(name: string): string | null {
        return this.attrs[name] ?? null;
      }
      matches(selector: string): boolean {
        return selector.split(",").some((part) => {
          let s = part.trim();
          const tag = /^[a-z][a-z0-9-]*/i.exec(s)?.[0];
          if (tag) {
            if (this.tag.toLowerCase() !== tag.toLowerCase()) return false;
            s = s.slice(tag.length);
          }
          for (const match of s.matchAll(/\.([-\w]+)/g)) {
            if (!(this.attrs.class ?? "").split(/\s+/).includes(match[1]!)) return false;
          }
          for (const match of s.matchAll(/\[([-\w]+)(?:([\^*]?=)'([^']*)')?\]/g)) {
            const actual = this.attrs[match[1]!];
            if (actual === undefined) return false;
            const [, , op, value] = match;
            if (op === "=" && actual !== value) return false;
            if (op === "^=" && !actual.startsWith(value!)) return false;
            if (op === "*=" && !actual.includes(value!)) return false;
          }
          return true;
        });
      }
      closest(selector: string): El | null {
        for (let current: El | undefined = this; current; current = current.parent) {
          if (current.matches(selector)) return current;
        }
        return null;
      }
      querySelectorAll(selector: string): El[] {
        const found: El[] = [];
        const walk = (el: El) => {
          for (const child of el.children) {
            if (child.matches(selector)) found.push(child);
            walk(child);
          }
        };
        walk(this);
        return found;
      }
      querySelector(selector: string): El | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }
    }

    const comment = (id: string, author: string, text: string) =>
      new El("div", { id, class: "review-comment" }).add(
        new El("span", { class: "author" }, author),
        new El("div", { class: "comment-body" }, text),
      );
    const root = new El("main").add(
      new El("turbo-frame", { id: "repo-content-turbo-frame" }).add(
        new El("div", { "data-resolved": "false" }).add(
          comment("discussion_r100", "Ana", "Open one"),
          comment("discussion_r101", "Bo", "Open one follow-up"),
        ),
        new El("turbo-frame", { id: "review-thread-or-comment-id-200" }).add(
          new El("div", { "data-resolved": "false" }).add(comment("discussion_r200", "Cy", "Open two")),
        ),
        new El("div", { id: "thread-c", "data-resolved": "false" }).add(
          comment("discussion_r300", "Dee", "Open three"),
        ),
        new El("div", { "data-resolved": "true" }).add(comment("discussion_r400", "Eve", "Resolved")),
      ),
      new El("div", {}, "Conversation"),
    );
    const globals = globalThis as unknown as { window?: unknown; document?: unknown };
    const saved = { window: globals.window, document: globals.document };
    globals.window = {
      location: { href: "https://github.com/acme/web/pull/7/files" },
      getSelection: () => null,
    };
    globals.document = {
      title: "Pull request",
      readyState: "complete",
      activeElement: null,
      body: root,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    try {
      const capture = parsePage(collectPage());
      expect(capture.structured?.reviewComments).toEqual([
        { id: "100", author: "Ana", text: "Open one", resolved: false, thread: "discussion_r100" },
        { id: "101", author: "Bo", text: "Open one follow-up", resolved: false, thread: "discussion_r100" },
        { id: "200", author: "Cy", text: "Open two", resolved: false, thread: "review-thread-or-comment-id-200" },
        { id: "300", author: "Dee", text: "Open three", resolved: false, thread: "thread-c" },
        { id: "400", author: "Eve", text: "Resolved", resolved: true, thread: "discussion_r400" },
      ]);
    } finally {
      if (saved.window === undefined) delete globals.window;
      else globals.window = saved.window;
      if (saved.document === undefined) delete globals.document;
      else globals.document = saved.document;
    }
  });
});

describe("figma", () => {
  const node = { name: "Button", type: "Frame", inputs: [["W", "120"], ["H", ""]] as Array<[string, string]> };

  test("reports only the selected node's panel details", () => {
    const capture = parsePage(
      page("figma", "https://www.figma.com/design/AbC123/File?node-id=4%3A8", { text: "Layout", node }),
    );
    expect(capture.structured?.node).toEqual({
      id: "4-8",
      name: "Button",
      type: "Frame",
      properties: { W: "120" },
    });
    expect(capture.coverage).toBe("partial");
  });

  test("invents nothing without a selected node or a readable panel", () => {
    const unselected = parsePage(
      page("figma", "https://www.figma.com/design/AbC123/File", { text: "Page settings", node }),
    );
    const hidden = parsePage(page("figma", "https://www.figma.com/design/AbC123/File?node-id=4-8"));
    for (const capture of [unselected, hidden]) {
      expect(capture).toMatchObject({ coverage: "url-only" });
      expect(capture.text).toBeUndefined();
      expect(capture.structured).toBeUndefined();
    }
  });
});
