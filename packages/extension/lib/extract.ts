/**
 * Page extraction in two halves: {@link collectPage} is a thin DOM layer injected
 * into the tab that only gathers plain data, and {@link parsePage} is the pure
 * logic that turns that data into a capture.
 */
import { parseArtifact, type ArtifactFocus, type PageCapture, type SourceLink } from "@clip/shared";

export type Site = "page" | "notion" | "jira" | "slack" | "confluence" | "github" | "figma";

export interface RawBlock {
  text: string;
  heading?: boolean;
  id?: string;
  /** Item texts when the block is a list. */
  items?: string[];
  /** The selection starts inside this block. */
  selected?: boolean;
}

export interface RawMessage {
  id?: string;
  author?: string;
  text: string;
  /** Set where the page says whether the comment's thread is resolved. */
  resolved?: boolean;
  thread?: string;
}

export type RawSlackRow =
  | { separator: string }
  | { separator?: undefined; ts?: string; href?: string; author?: string; text: string };

export interface RawPage {
  url: string;
  title: string;
  /** `document.readyState` was "complete". */
  ready: boolean;
  site: Site;
  selection?: string;
  diffLines?: { filePath?: string; startLine?: number; endLine?: number };
  /** Readable text of the content root. */
  text?: string;
  /** `[href attribute, label]` of visible links inside the content. */
  links?: Array<[string, string]>;
  /** Notion blocks, or headings and body blocks of Confluence and Jira content. */
  outline?: RawBlock[];
  /** Jira or Confluence comments, or GitHub review comments. */
  comments?: RawMessage[];
  /** The Jira issue view that is open. */
  issue?: { key: string; href?: string; summary?: string; status?: string; description?: string };
  /** The open Slack thread pane. */
  thread?: { rows: RawSlackRow[]; incomplete: boolean };
  revision?: string;
  /** `[href attribute, label]` of links found in commit rows. */
  commitLinks?: Array<[string, string]>;
  checks?: Array<{ name: string; icon: string }>;
  /** Attribute values that may carry the pull request head SHA. */
  headShas?: string[];
  /** Selected Figma node, as shown in the panels. */
  node?: { name?: string; type?: string; inputs: Array<[string, string]> };
}

/**
 * Serialized into the tab via `chrome.scripting.executeScript`, so it must stay
 * self-contained. Never reads password or hidden inputs.
 */
export function collectPage(selectionOnly = false): RawPage {
  const page = new URL(window.location.href);
  const host = page.hostname.toLowerCase();
  const path = page.pathname;

  const elementOf = (node: Node | undefined): Element | undefined =>
    (node?.nodeType === 1 ? (node as Element) : node?.parentElement) ?? undefined;
  const all = (root: ParentNode, selector: string, limit = 201) =>
    Array.from(root.querySelectorAll(selector)).slice(0, limit);
  const read = (el: Element | null | undefined, max = 9_000) =>
    el ? ((el as HTMLElement).innerText ?? el.textContent ?? "").slice(0, max) : "";
  const pick = (root: ParentNode, selector: string) => {
    for (const el of all(root, selector, 50)) {
      if (el.closest("[hidden], [aria-hidden='true']")) continue;
      const value = read(el).trim();
      if (value) return value;
    }
    return undefined;
  };
  const pickAny = (root: ParentNode, selectors: string[]) => {
    for (const selector of selectors) {
      const value = pick(root, selector);
      if (value) return value;
    }
    return undefined;
  };
  /** Reads rendered text, falling back to hidden DOM text such as collapsed check rows. */
  const content = (el: Element | null | undefined, max = 9_000) => {
    if (!el) return "";
    const shown = (el as HTMLElement).innerText;
    return ((shown && shown.trim() ? shown : el.textContent) ?? "").slice(0, max);
  };
  const has = (selector: string) => document.querySelector(selector) !== null;
  const selection = window.getSelection();
  const secretFocused = document.activeElement?.matches("input[type='password'], input[type='hidden']");
  const selected = secretFocused ? "" : (selection?.toString() ?? "").trim().slice(0, 9_000);
  const range = selected && selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : undefined;
  const startEl = elementOf(range?.startContainer);
  const endEl = elementOf(range?.endContainer);

  const filePathOf = (el: Element | undefined): string | undefined => {
    const holder = el?.closest(
      "[data-path], [data-tagsearch-path], .file[data-file-type], [data-details-container-group='file'], table[aria-label^='Diff for: ']",
    );
    if (!holder) return undefined;
    return (
      holder.getAttribute("data-path") ||
      holder.getAttribute("data-tagsearch-path") ||
      holder.querySelector("[data-path]")?.getAttribute("data-path") ||
      holder.getAttribute("aria-label")?.replace(/^Diff for: /, "") ||
      holder.querySelector(".file-info a[title], a.Link--primary[title]")?.getAttribute("title") ||
      undefined
    );
  };
  const lineOf = (el: Element | undefined): number | undefined => {
    let raw = el?.closest("[data-line-number]")?.getAttribute("data-line-number");
    if (!raw || !/^\d+$/.test(raw)) {
      const row = el?.closest("tr");
      raw = row
        ? all(row, "[data-line-number]")
            .map((n) => n.getAttribute("data-line-number") ?? "")
            .filter((v) => /^\d+$/.test(v))
            .pop()
        : undefined;
    }
    return raw ? Number(raw) : undefined;
  };
  const from = lineOf(startEl) ?? lineOf(endEl);
  const to = lineOf(endEl) ?? from;
  const filePath = filePathOf(startEl) ?? filePathOf(endEl);

  const site: Site = /(^|\.)notion\.(so|com|site)$/.test(host)
    ? "notion"
    : host === "slack.com" || host.endsWith(".slack.com")
      ? "slack"
      : host === "figma.com" || host === "www.figma.com"
        ? "figma"
        : (host.endsWith(".atlassian.net") && path.startsWith("/wiki/")) ||
            has("meta[name='confluence-request-time'], body#com-atlassian-confluence")
          ? "confluence"
          : host.endsWith(".atlassian.net") || host.startsWith("jira.") || has("body#jira")
            ? "jira"
            : host === "github.com" ||
                host.startsWith("github.") ||
                has("meta[name^='octolytics'], meta[name='github-keyboard-shortcuts']")
              ? "github"
              : "page";

  const raw: RawPage = {
    url: page.href,
    title: document.title,
    ready: document.readyState === "complete",
    site,
    selection: selected || undefined,
    diffLines:
      filePath || from !== undefined
        ? {
            filePath,
            startLine: from === undefined ? undefined : Math.min(from, to!),
            endLine: from === undefined ? undefined : Math.max(from, to!),
          }
        : undefined,
  };
  if (selectionOnly) return raw;

  const main = () =>
    document.querySelector("main, [role='main'], article, #files, #discussion_bucket") ?? document.body;
  const comments = (
    root: ParentNode,
    selector: string,
    author: string | string[],
    body: string,
  ): RawMessage[] =>
    all(root, selector).map((el) => {
      const thread = el.closest("[data-resolved]");
      return {
        id: el.getAttribute("data-comment-id") || el.getAttribute("data-testid")?.match(/\d.*/)?.[0] || el.id ||
          el.closest("[id^='discussion_r']")?.id || el.querySelector("[id^='discussion_r']")?.id ||
          el.querySelector("[data-comment-id]")?.getAttribute("data-comment-id") || undefined,
        author: pickAny(el, typeof author === "string" ? [author] : author),
        text: read(el.querySelector(body)),
        resolved: thread ? thread.getAttribute("data-resolved") === "true" : undefined,
        thread:
          thread?.id ||
          thread?.closest("turbo-frame[id^='review-thread']")?.id ||
          thread?.querySelector("[id^='discussion_r']")?.id ||
          undefined,
      };
    });
  const outline = (root: ParentNode, selector: string, skip?: string): RawBlock[] =>
    all(root, selector, 1_000)
      .filter((el) => {
        // A nested match (a paragraph in a list item) is already part of its container's text.
        const above = el.parentElement?.closest(selector);
        return !(skip && el.closest(skip)) && !(above && root.contains(above));
      })
      .map((el) => {
        const list = el.tagName === "UL" || el.tagName === "OL";
        return {
          text: list ? "" : read(el),
          heading: /^H[1-6]$/.test(el.tagName) || undefined,
          id: el.id || undefined,
          items: list ? Array.from(el.children, (li) => read(li)) : undefined,
          selected: (startEl && el.contains(startEl)) || undefined,
        };
      });

  let root: Element | null = null;
  /** Content outside the root whose links still belong to the item. */
  let extraLinkRoots: Element[] = [];

  if (site === "notion") {
    const peek = document.querySelector(".notion-peek-renderer");
    const peekRoot = peek?.querySelector(".notion-page-content") ?? peek;
    root =
      (peekRoot?.querySelector("[data-block-id], [data-content-editable-leaf]") ? peekRoot : null) ??
      document.querySelector(".notion-page-content") ??
      peek ??
      main();
    const selectedBlock = startEl?.closest("[data-block-id]");
    raw.outline = all(root, "[data-block-id]", 1_000).map((block) => {
      const leaves = all(block, "[data-content-editable-leaf]").filter(
        (leaf) => leaf.closest("[data-block-id]") === block,
      );
      return {
        id: block.getAttribute("data-block-id") ?? undefined,
        heading:
          block.matches(
            ".notion-header-block, .notion-sub_header-block, .notion-sub_sub_header-block, .notion-header_4-block",
          ) || undefined,
        text: leaves.length
          ? leaves.map((leaf) => read(leaf)).join("\n")
          : block.querySelector("[data-block-id]")
            ? ""
            : read(block),
        selected: block === selectedBlock || undefined,
      };
    });
  } else if (site === "jira") {
    const dialog = "[role='dialog'], [data-testid*='issue-modal']";
    const crumbs = all(document, "[data-testid*='breadcrumbs.current-issue'], #key-val").filter(
      (el) => !el.closest("[hidden], [aria-hidden='true']"),
    );
    const crumb = crumbs.find((el) => el.closest(dialog)) ?? crumbs[0];
    if (crumb) {
      let view = crumb.closest(dialog);
      if (!view) {
        const board =
          "[data-testid^='software-board'], [data-testid^='platform-board-kit'], [data-testid^='software-backlog'], [data-testid^='business-board'], [data-testid*='native-issue-table'], #ghx-work, #ghx-backlog, .list-content";
        view = crumb;
        while (
          !view.matches("main, [role='main'], #issue-content") &&
          view.parentElement &&
          view.parentElement !== document.body &&
          !view.parentElement.querySelector(board)
        ) {
          view = view.parentElement;
        }
      }
      root = view;
      const description = view.querySelector(
        "[data-testid='issue.views.field.rich-text.description'], #description-val",
      );
      raw.issue = {
        key: crumb.getAttribute("data-issue-key") || read(crumb),
        href:
          crumb.getAttribute("href") ?? crumb.querySelector("a[href]")?.getAttribute("href") ?? undefined,
        summary: pick(
          view,
          "[data-testid='issue.views.issue-base.foundation.summary.heading'], [data-testid='work.item.summary.heading'], #summary-val",
        ),
        status: pickAny(view, [
          "[data-testid*='status.status-field-wrapper'] button",
          "[data-testid*='status-button']",
          "[data-testid*='status-lozenge']",
          "#status-val",
          "#opsbar-transitions_more",
        ]),
        description: read(description?.querySelector(".ak-renderer-document") ?? description) || undefined,
      };
      const comment =
        "[data-testid^='issue-comment-base.ak-comment'], [data-testid^='comment-base-item-'], .activity-comment";
      // The test IDs nest, so only the outermost match is a comment.
      raw.comments = all(view, comment)
        .filter((el) => !el.parentElement?.closest(comment))
        .map((el) => ({
          id: el.getAttribute("data-testid")?.match(/\d.*/)?.[0] || el.id,
          author: pickAny(el, [
            "[data-testid$='--author']",
            "[data-testid*='profile-name']",
            ".action-details .user-hover",
            "[data-testid$='-header'] h3",
          ]),
          text: read(el.querySelector(".ak-renderer-document, .action-body")),
        }));
      raw.outline = outline(view, "h1, h2, h3, h4, h5, h6, p, strong, label, ul, ol", comment);
    } else {
      root = main();
    }
  } else if (site === "slack") {
    const pane = document.querySelector("[data-qa='threads_flexpane'], .p-threads_flexpane");
    if (pane) {
      root = pane;
      const message = "[data-qa='message_container']";
      const separator = "[data-qa='thread_separator_count'], .p-thread_view__separator_count";
      raw.thread = {
        rows: all(pane, `${message}, ${separator}`).map((el): RawSlackRow => {
          if (!el.matches(message)) return { separator: read(el) };
          const link = el.querySelector("a[data-ts], a.c-timestamp");
          return {
            ts: link?.getAttribute("data-ts") ?? el.getAttribute("data-msg-ts") ?? undefined,
            href: link?.getAttribute("href") ?? undefined,
            author: pick(el, "[data-qa='message_sender_name'], [data-qa='message_sender']"),
            text: read(el.querySelector("[data-qa='message-text'], .c-message_kit__blocks")),
          };
        }),
        incomplete:
          pane.querySelector(
            "[data-qa='see_more_link'], .c-message__see_more, [aria-busy='true'], [data-qa*='spinner']",
          ) !== null,
      };
    } else {
      root = document.querySelector(".p-message_pane, [data-qa='message_pane']") ?? main();
    }
  } else if (site === "confluence") {
    root =
      document.querySelector("#main-content.wiki-content") ??
      document.querySelector("[data-testid='renderer-container']") ??
      document.querySelector("#main-content, .wiki-content") ??
      main();
    const comment =
      "[data-testid='footer-comment'], [data-testid='inline-comment'], #comments-section .comment, [data-comment-id][role='article']";
    extraLinkRoots = all(document, comment);
    raw.outline = outline(root, "h1, h2, h3, h4, h5, h6, p, li, pre, blockquote, td, th", comment).filter(
      (block) => block.text,
    );
    raw.comments = comments(
      document,
      comment,
      [
        "[data-testid='comment-author'] a",
        ".author",
        ".comment-header h4 a",
        "[data-testid*='author']",
        "[data-testid*='profile-name']",
      ],
      ".comment-content, .ak-renderer-document",
    );
    let version =
      document.querySelector("meta[name='ajs-page-version'], meta[name='page-version']")?.getAttribute("content") ??
      undefined;
    const pageId = path.match(/\/pages\/(\d+)(?:\/|$)/)?.[1];
    if (!version && pageId) {
      const versionPattern = new RegExp(
        `\\\\?"id\\\\?"\\s*:\\s*\\\\?"${pageId}\\\\?"[^{}]*?\\\\?"version\\\\?"\\s*:\\s*\\{\\s*\\\\?"number\\\\?"\\s*:\\s*(\\d+)`,
      );
      for (const script of all(document, "script", 1_000)) {
        const text = script.textContent ?? "";
        if (!text.includes(pageId)) continue;
        const match = text.match(versionPattern);
        if (match) {
          version = match[1];
          break;
        }
      }
    }
    raw.revision = version;
  } else if (site === "github") {
    root = main();
    raw.comments = comments(
      root,
      ".review-comment, [data-testid='review-comment'], div[id^='discussion_r']",
      [".author", "[data-testid='author-link']", "[data-testid='avatar-name']"],
      ".comment-body, [data-testid='markdown-body'], .markdown-body",
    );
    raw.commitLinks = all(root, "a[href*='/commit']", 500)
      .filter((a) => {
        if (a.closest(".comment-body, .markdown-body")) return false;
        if (a.closest(".js-commit, [data-testid='commit-row-item'], .TimelineItem--condensed")) return true;
        return !!a.closest(".TimelineItem") && /\/commits\/[0-9a-f]{7,40}(?:[?#]|$)/.test(a.getAttribute("href") ?? "");
      })
      .map((a) => [a.getAttribute("href")!, read(a, 300)]);
    const check = (el: Element, name: string) => ({
      // Closed groups hide their rows, so the text is read as written, not as shown.
      name: content(el.querySelector(name), 300).trim(),
      icon:
        el
          .querySelector(
            "svg.octicon-check, svg.octicon-check-circle-fill, svg.octicon-x, svg.octicon-x-circle-fill, svg.octicon-dot-fill, svg.octicon-skip",
          )
          ?.getAttribute("class") ?? "",
    });
    raw.checks = all(root, ".merge-status-item, .checks-list-item, [data-testid='check-run-row']", 500)
      .filter((el) => !el.querySelector(".checks-list-item"))
      .map((el) => check(el, "[data-testid='check-run-name'], .checks-list-item-name, strong"));
    if (/\/actions\/runs\/\d+/.test(path)) {
      // A run draws its jobs in a graph, and names failed ones in annotations when a matrix hides them.
      const jobs = all(root, "streaming-graph-job").map((el) => check(el, "[data-target='streaming-graph-job.name']"));
      const named = new Set(jobs.map((job) => job.name));
      for (const el of all(root, "annotation-message")) {
        if (!el.querySelector("svg.octicon-x-circle-fill")) continue;
        const failed = check(el, "strong");
        if (named.has(failed.name)) continue;
        named.add(failed.name);
        jobs.push(failed);
      }
      raw.checks.push(...jobs);
    }
    const headShas = all(
      document,
      "[data-head-sha], [src*='head_sha='], [data-url*='head_sha='], [data-url*='end_commit_oid='], [src*='sha2=']",
      20,
    ).map(
      (el) =>
        el.getAttribute("data-head-sha") ?? el.getAttribute("src") ?? el.getAttribute("data-url") ?? "",
    );
    for (const script of all(document, "script[type='application/json']", 50)) {
      const sha = (script.textContent ?? "").match(/"headSha"\s*:\s*"([0-9a-f]{40})"/)?.[1];
      if (sha) headShas.push(sha);
    }
    if (path.includes("/actions/runs/")) {
      for (const a of all(root, "a[href*='/commit/']", 20)) {
        const sha = a.getAttribute("href")?.match(/\/commit\/([0-9a-f]{40})(?![0-9a-f])/)?.[1];
        if (sha) {
          headShas.push(sha);
          break;
        }
      }
    }
    raw.headShas = headShas;
  } else if (site === "figma") {
    // Only the panels are readable; the canvas is not.
    root = document.querySelector(
      "[data-testid='inspect-panel'], [data-testid='properties-panel'], [data-testid='design-panel']",
    );
    if (root) {
      raw.node = {
        name:
          pick(root, "[data-testid='node-name']") ??
          pick(document, "[data-testid='layers-panel'] [aria-selected='true']"),
        type: pick(root, "[data-testid='node-type']"),
        inputs: all(root, "input[aria-label]:not([type='password']):not([type='hidden'])").map((input) => [
          input.getAttribute("aria-label")!,
          ((input as HTMLInputElement).value ?? "").slice(0, 300),
        ]),
      };
    }
  } else {
    root = main();
  }

  raw.text = read(root, 100_000) || undefined;
  raw.links = [];
  for (const container of root ? [root, ...extraLinkRoots] : []) {
    for (const a of all(container, "a[href]", 500)) {
      if (raw.links.length >= 500) break;
      if (a.closest("[hidden], [aria-hidden='true']") || a.checkVisibility?.() === false) continue;
      raw.links.push([a.getAttribute("href")!, (a.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 200)]);
    }
  }
  return raw;
}

const MAX_SELECTION = 8_000;
const MAX_TEXT = 36_000;
const MAX_FIELD = 8_000;
const MAX_ITEMS = 200;
const MAX_LINKS = 50;
/** Length at which {@link collectPage} cuts the root text. */
const RAW_TEXT_LIMIT = 100_000;

const CHECK_ICONS: Array<[RegExp, string]> = [
  [/octicon-check/, "success"],
  [/octicon-x/, "failure"],
  [/octicon-dot-fill/, "pending"],
  [/octicon-skip/, "skipped"],
];

export function parsePage(raw: RawPage): PageCapture {
  const page = new URL(raw.url);
  let truncated = (raw.text?.length ?? 0) >= RAW_TEXT_LIMIT;

  const clean = (value: string | undefined, max = MAX_FIELD): string => {
    const out = (value ?? "")
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (out.length <= max) return out;
    truncated = true;
    return cut(out, max);
  };
  const line = (value: string | undefined) => clean(value).replace(/\s+/g, " ");
  const capped = <T>(items: T[]): T[] => {
    if (items.length <= MAX_ITEMS) return items;
    truncated = true;
    return items.slice(0, MAX_ITEMS);
  };
  const messages = (list: RawMessage[] | undefined) => {
    const seen = new Map<string, { resolved?: boolean; thread?: string }>();
    return capped(
      (list ?? []).flatMap((m) => {
        const text = clean(m.text);
        if (!text) return [];
        const id = m.id?.match(/(\d+)(?!.*\d)/)?.[1];
        const state = m.resolved === undefined ? undefined : { resolved: m.resolved, thread: m.thread };
        const known = id === undefined ? undefined : seen.get(id);
        if (known) {
          // A wrapper seen first may not say whether its thread is resolved.
          if (known.resolved === undefined) Object.assign(known, state);
          return [];
        }
        const message = { id, author: line(m.author) || undefined, text, ...state };
        if (id) seen.set(id, message);
        return [message];
      }),
    );
  };
  /** Groups blocks under their headings and finds the one holding the selection. */
  const sections = (outline: RawBlock[], idOf: (id: string | undefined) => string | undefined) => {
    const out: Array<{ id?: string; heading: string; body: string[] }> = [];
    let selectedSection: (typeof out)[number] | undefined;
    for (const block of outline) {
      const text = clean(block.text);
      if (block.heading && text) out.push({ id: idOf(block.id), heading: line(text), body: [] });
      else if (text) out.at(-1)?.body.push(text);
      if (block.selected) selectedSection = out.at(-1);
    }
    return {
      list: capped(out).map(({ id, heading, body }) => ({ id, heading, text: clean(body.join("\n")) })),
      selectedSection,
    };
  };

  let selection: string | undefined =
    cut((raw.selection ?? "").replace(/\r\n/g, "\n").trim(), MAX_SELECTION) || undefined;
  let url = raw.url;
  let title: string | undefined = raw.title;
  let content = raw.text;
  let links = raw.links ?? [];
  let focus: ArtifactFocus | undefined;
  let revision: string | undefined;
  const fields: Record<string, unknown> = {};
  /** Set only when the whole item is provably present. */
  let complete = false;
  /** The view on screen is not the item the URL names, so nothing read from it may be attributed to it. */
  const discard = () => {
    content = undefined;
    links = [];
    selection = undefined;
    title = undefined;
  };

  switch (raw.site) {
    case "notion": {
      const blockId = (id: string | undefined) => {
        const hex = id?.replace(/-/g, "").toLowerCase();
        return hex && /^[0-9a-f]{32}$/.test(hex) ? hex : undefined;
      };
      fields.sections = sections(raw.outline ?? [], blockId).list;
      const id = blockId(raw.outline?.find((b) => b.selected)?.id);
      if (id && selection) focus = { kind: "block", id };
      break;
    }
    case "jira": {
      const key = raw.issue?.key.match(/\b[A-Z][A-Z0-9_]+-\d+\b/)?.[0];
      if (!raw.issue || !key) {
        if (page.searchParams.has("selectedIssue")) discard();
        break;
      }
      fields.status = line(raw.issue.status);
      fields.description = clean(raw.issue.description);
      fields.comments = messages(raw.comments);
      const outline = raw.outline ?? [];
      const at = outline.findIndex((b) => /^acceptance criteria\s*:?$/i.test(b.text.trim()));
      if (at >= 0) {
        for (const block of outline.slice(at + 1, at + 6)) {
          if (block.heading) break;
          if (!block.items) continue;
          fields.acceptanceCriteria = capped(block.items.map((item) => clean(item)).filter(Boolean));
          break;
        }
      }
      const named =
        page.searchParams.get("selectedIssue") ??
        page.pathname.match(/\/(?:browse|issues)\/([A-Z][A-Z0-9_]+-\d+)(?:\/|$)/)?.[1];
      if (key !== named) {
        const href = raw.issue.href ? new URL(raw.issue.href, raw.url) : undefined;
        url =
          href?.origin === page.origin && href.pathname.endsWith(`/browse/${key}`)
            ? href.origin + href.pathname
            : `${page.origin}/browse/${key}`;
        const summary = line(raw.issue.summary);
        title = summary ? `[${key}] ${summary}` : key;
      }
      break;
    }
    case "slack": {
      const named = (
        page.pathname.match(/\/thread\/[A-Z0-9]+-(\d+\.\d+)/i)?.[1] ?? page.searchParams.get("thread_ts")
      )?.match(/^\d+\.?\d+$/)?.[0];
      if (!raw.thread) {
        if (named) discard();
        break;
      }
      const dotted = (ts: string) => (ts.includes(".") ? ts : `${ts.slice(0, -6)}.${ts.slice(-6)}`);
      let author: string | undefined;
      const rows = raw.thread.rows.map((row) => {
        if (row.separator !== undefined) return undefined;
        const href = row.href ? new URL(row.href, raw.url) : undefined;
        const ts = row.ts ?? href?.pathname.match(/\/p(\d{10}\d{6})/)?.[1];
        // Slack omits the sender on consecutive messages from one person.
        author = line(row.author) || author;
        return ts ? { ts: dotted(ts), href, author, text: clean(row.text) } : undefined;
      });
      const posted = rows.filter((row) => row !== undefined);
      const separator = raw.thread.rows.find((row) => row.separator !== undefined)?.separator;
      const linked = posted.map((m) => m.href?.searchParams.get("thread_ts")).find(Boolean);
      // The reply-count separator directly follows the root message.
      const first = raw.thread.rows[1]?.separator !== undefined ? rows[0]?.ts : undefined;
      const rootTs = linked ?? first ?? (named ? dotted(named) : undefined);
      if (!rootTs) break;
      const replies = posted.filter((m) => m.ts !== rootTs);
      const opening = posted.find((m) => m.ts === rootTs);
      if (opening?.text) fields.root = { id: opening.ts, author: opening.author, text: opening.text };
      fields.replies = capped(
        replies.filter((m) => m.text).map((m) => ({ id: m.ts, author: m.author, text: m.text })),
      );
      const archived = posted.find((m) => m.href?.pathname.startsWith("/archives/"))?.href;
      const channel =
        archived?.pathname.split("/")[2] ??
        page.pathname.match(/^\/(?:client\/[A-Z0-9]+|archives)\/([A-Z0-9]+)/i)?.[1];
      if (!channel) break;
      const team = page.pathname.match(/^\/client\/([A-Z0-9]+)/i)?.[1];
      url =
        !archived && team
          ? `${page.origin}/client/${team}/${channel}/thread/${channel}-${rootTs}?thread_ts=${rootTs}`
          : `${archived?.origin ?? page.origin}/archives/${channel}/p${rootTs.replace(".", "")}?thread_ts=${rootTs}&cid=${channel}`;
      complete =
        !raw.thread.incomplete &&
        posted.some((m) => m.ts === rootTs) &&
        posted.every((m) => m.text) &&
        replies.length === Number(separator?.match(/(\d+)\s+repl/i)?.[1]);
      break;
    }
    case "confluence": {
      const grouped = sections(raw.outline ?? [], (id) => id);
      fields.sections = grouped.list;
      fields.comments = messages(raw.comments);
      revision = raw.revision || undefined;
      const heading = grouped.selectedSection;
      if (heading?.id && selection) focus = { kind: "heading", id: heading.id, label: heading.heading };
      break;
    }
    case "github": {
      fields.reviewComments = messages(raw.comments);
      const commits = new Map<string, { sha: string; message?: string }>();
      for (const [href, label] of raw.commitLinks ?? []) {
        const sha = href.match(/\/commits?\/([0-9a-f]{7,40})(?:[?#]|$)/)?.[1];
        if (!sha) continue;
        const text = line(label);
        const message = text && !/^[0-9a-f]{7,40}$/.test(text) ? text : undefined;
        commits.set(sha, { sha, message: commits.get(sha)?.message ?? message });
      }
      fields.commits = capped([...commits.values()]);
      fields.checks = capped(
        (raw.checks ?? []).flatMap((check) => {
          const name = line(check.name);
          const status = CHECK_ICONS.find(([icon]) => icon.test(check.icon))?.[1];
          return name && status ? [{ name, status }] : [];
        }),
      );
      if (/\/pull\/\d+/.test(page.pathname) || /\/actions\/runs\/\d+/.test(page.pathname)) {
        revision = raw.headShas
          ?.map((value) => value.match(/(?:^|head_sha=|end_commit_oid=|sha2=)([0-9a-f]{40})(?![0-9a-f])/)?.[1])
          .find(Boolean);
      }
      const lines = raw.diffLines;
      if (selection && lines?.filePath && lines.startLine !== undefined) {
        const id = `${lines.filePath}:${lines.startLine}-${lines.endLine ?? lines.startLine}`;
        focus = { kind: "lines", id, label: id, excerpt: selection.slice(0, 200) };
      }
      break;
    }
    case "figma": {
      const id = page.searchParams.get("node-id")?.trim().replace(/:/g, "-");
      if (!id || !raw.node) {
        content = undefined;
        links = [];
        break;
      }
      const name = line(raw.node.name) || undefined;
      const type = line(raw.node.type) || undefined;
      const properties = Object.fromEntries(
        raw.node.inputs.flatMap(([label, value]) => (value.trim() ? [[label, value.trim()]] : [])),
      );
      const hasProperties = Object.keys(properties).length > 0;
      if (name || type || hasProperties) {
        fields.node = { id, name, type, properties: hasProperties ? properties : undefined };
      }
      break;
    }
  }

  // A field that matched nothing is omitted: an empty array would claim "there were none".
  const captured = Object.entries(fields).filter(([, value]) =>
    Array.isArray(value) ? value.length > 0 : Boolean(value),
  );
  const structured = captured.length > 0 ? Object.fromEntries(captured) : undefined;
  const text = clean(content, MAX_TEXT) || undefined;

  const seen = new Set([parseArtifact(url).key]);
  const sourceLinks: SourceLink[] = [];
  for (const [href, label] of links) {
    if (sourceLinks.length >= MAX_LINKS) break;
    let target: string;
    try {
      target = new URL(href, raw.url).href;
    } catch {
      continue;
    }
    const { key, kind, label: fallback } = parseArtifact(target);
    if (kind === "scratch" || kind === "page" || kind === "github-repo" || seen.has(key)) continue;
    seen.add(key);
    sourceLinks.push({ key, kind, url: target, label: label || fallback });
  }

  return fitCapture({
    url,
    title,
    selection,
    text,
    focus,
    structured,
    revision,
    sourceLinks: sourceLinks.length > 0 ? sourceLinks : undefined,
    coverage:
      text || structured
        ? complete && raw.ready && !truncated
          ? "full"
          : "partial"
        : selection
          ? "selection-only"
          : "url-only",
    accessState: "authorized",
  });
}

/** Cuts without leaving half of a surrogate pair. */
function cut(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** Leaves room for the message envelope under 1 MB; an oversized frame kills the native host. */
const MAX_CAPTURE_BYTES = 999_000;
const MAX_LINK_URL = 2_000;
/** `[text characters, characters per field, items per list]`, each tighter than the last. */
const TRIM_STEPS = [
  [MAX_TEXT, 4_000, 100],
  [MAX_TEXT, 2_000, 50],
  [16_000, 1_000, 20],
  [4_000, 200, 10],
] as const;

function shrink(value: unknown, chars: number, items: number): unknown {
  if (typeof value === "string") return cut(value, chars);
  if (Array.isArray(value)) return value.slice(0, items).map((item) => shrink(item, chars, items));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shrink(item, chars, items)]));
}

function fitCapture(capture: PageCapture): PageCapture {
  const encoder = new TextEncoder();
  const fits = (candidate: PageCapture) => encoder.encode(JSON.stringify(candidate)).length <= MAX_CAPTURE_BYTES;
  if (fits(capture)) return capture;
  const coverage = capture.coverage === "full" ? "partial" : capture.coverage;
  for (const [textChars, chars, items] of TRIM_STEPS) {
    const trimmed: PageCapture = {
      ...capture,
      coverage,
      title: capture.title && cut(capture.title, chars),
      selection: capture.selection && cut(capture.selection, textChars),
      text: capture.text && cut(capture.text, textChars),
      focus: shrink(capture.focus, chars, items) as PageCapture["focus"],
      structured: shrink(capture.structured, chars, items) as PageCapture["structured"],
      // A cut URL would point elsewhere, so long ones are dropped whole.
      sourceLinks: capture.sourceLinks?.filter((link) => link.url.length <= MAX_LINK_URL).slice(0, items),
    };
    if (fits(trimmed)) return trimmed;
  }
  return { url: capture.url, coverage: "url-only", accessState: capture.accessState };
}
