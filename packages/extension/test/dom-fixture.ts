/**
 * Minimal DOM for exercising {@link collectPage} against trimmed HTML fixtures
 * without a browser or an extra DOM dependency.
 */
import { collectPage, type RawPage } from "../lib/extract";

const BLOCK_TAGS: Record<string, true> = {
  ARTICLE: true,
  ASIDE: true,
  BLOCKQUOTE: true,
  DETAILS: true,
  DIV: true,
  FOOTER: true,
  H1: true,
  H2: true,
  H3: true,
  H4: true,
  H5: true,
  H6: true,
  HEADER: true,
  LI: true,
  MAIN: true,
  NAV: true,
  OL: true,
  P: true,
  PRE: true,
  SECTION: true,
  SUMMARY: true,
  TABLE: true,
  TD: true,
  TH: true,
  TR: true,
  UL: true,
};

const VOID_TAGS: Record<string, true> = {
  AREA: true,
  BASE: true,
  BR: true,
  COL: true,
  EMBED: true,
  HR: true,
  IMG: true,
  INPUT: true,
  LINK: true,
  META: true,
  PARAM: true,
  PATH: true,
  SOURCE: true,
  TRACK: true,
  WBR: true,
};

class FixtureElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly childNodes: Array<FixtureElement | string> = [];
  parentElement: FixtureElement | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  get children(): FixtureElement[] {
    return this.childNodes.filter((node): node is FixtureElement => typeof node !== "string");
  }

  get textContent(): string {
    return this.childNodes.map((node) => (typeof node === "string" ? node : node.textContent)).join("");
  }

  get innerText(): string {
    if (this.hiddenByClosedDetails()) return "";
    return this.renderedText();
  }

  private hiddenByClosedDetails(): boolean {
    if (this.tagName === "DETAILS" || this.tagName === "SUMMARY") return false;
    let node = this.parentElement;
    let insideSummary = false;
    while (node) {
      if (node.tagName === "SUMMARY") insideSummary = true;
      if (node.tagName === "DETAILS" && !node.attributes.has("open") && !insideSummary) return true;
      node = node.parentElement;
    }
    return false;
  }

  private renderedText(): string {
    if (this.tagName === "SCRIPT" || this.tagName === "STYLE") return "";
    let out = "";
    for (const child of this.childNodes) {
      if (typeof child === "string") {
        out += child;
        continue;
      }
      if (child.tagName === "SCRIPT" || child.tagName === "STYLE") continue;
      const block = BLOCK_TAGS[child.tagName] === true;
      if (block && out && !out.endsWith("\n")) out += "\n";
      out += child.renderedText();
      if (block && !out.endsWith("\n")) out += "\n";
    }
    if (this.tagName === "DETAILS" && !this.attributes.has("open")) {
      const summary = this.children.find((child) => child.tagName === "SUMMARY");
      return summary ? summary.renderedText() : "";
    }
    return out;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }

  closest(selector: string): FixtureElement | null {
    let node: FixtureElement | null = this;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  contains(other: unknown): boolean {
    if (!(other instanceof FixtureElement)) return false;
    let node: FixtureElement | null = other;
    while (node) {
      if (node === this) return true;
      node = node.parentElement;
    }
    return false;
  }

  querySelector(selector: string): FixtureElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FixtureElement[] {
    const found: FixtureElement[] = [];
    const walk = (node: FixtureElement) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  checkVisibility(): boolean {
    return true;
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function splitSelector(selector: string, byWhitespace: boolean): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote = "";
  for (const ch of selector) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    const split = byWhitespace ? /\s/.test(ch) && depth === 0 : ch === "," && depth === 0;
    if (split) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const ATTRIBUTE = /^([^\s=~|^$*\]]+)\s*(?:(\^=|\$=|\*=|~=|\|=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?$/;

function matchesCompound(el: FixtureElement, compound: string): boolean {
  let rest = compound;
  const tag = rest.match(/^([A-Za-z][A-Za-z0-9-]*|\*)/);
  if (tag) {
    if (tag[1] !== "*" && el.tagName.toLowerCase() !== tag[1]!.toLowerCase()) return false;
    rest = rest.slice(tag[0].length);
  }
  for (const match of rest.matchAll(/\.([A-Za-z0-9_-]+)|#([A-Za-z0-9_-]+)|\[([^\]]+)\]/g)) {
    if (match[1]) {
      if (!el.className.split(/\s+/).includes(match[1])) return false;
      continue;
    }
    if (match[2]) {
      if (el.id !== match[2]) return false;
      continue;
    }
    const parsed = match[3]?.match(ATTRIBUTE);
    if (!parsed) return false;
    const name = parsed[1]!.toLowerCase();
    const value = el.getAttribute(name);
    const op = parsed[2];
    if (!op) {
      if (value === null) return false;
      continue;
    }
    if (value === null) return false;
    const expected = parsed[3] ?? parsed[4] ?? parsed[5] ?? "";
    if (op === "=" && value !== expected) return false;
    if (op === "^=" && !value.startsWith(expected)) return false;
    if (op === "$=" && !value.endsWith(expected)) return false;
    if (op === "*=" && !value.includes(expected)) return false;
    if (op === "~=" && !value.split(/\s+/).includes(expected)) return false;
    if (op === "|=" && value !== expected && !value.startsWith(`${expected}-`)) return false;
  }
  return true;
}

function matchesGroup(el: FixtureElement, group: string): boolean {
  const compounds = splitSelector(group, true);
  const matchAt = (node: FixtureElement | null, index: number): boolean => {
    if (!node || !matchesCompound(node, compounds[index]!)) return false;
    if (index === 0) return true;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (matchAt(parent, index - 1)) return true;
    }
    return false;
  };
  return matchAt(el, compounds.length - 1);
}

function matchesSelector(el: FixtureElement, selector: string): boolean {
  return splitSelector(selector, false).some((group) => matchesGroup(el, group));
}

function parseHtml(html: string): { documentElement: FixtureElement; body: FixtureElement; title: string } {
  const root = new FixtureElement("#document");
  const stack: FixtureElement[] = [root];
  const appendText = (text: string) => {
    if (!text) return;
    const parent = stack[stack.length - 1]!;
    const last = parent.childNodes[parent.childNodes.length - 1];
    if (typeof last === "string") parent.childNodes[parent.childNodes.length - 1] = last + text;
    else parent.childNodes.push(text);
  };
  let i = 0;
  while (i < html.length) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", i)) {
      const end = html.indexOf(">", i + 2);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html[i] === "<") {
      if (html[i + 1] === "/") {
        const end = html.indexOf(">", i + 2);
        const name = html.slice(i + 2, end < 0 ? html.length : end).trim().toUpperCase();
        i = end < 0 ? html.length : end + 1;
        for (let j = stack.length - 1; j > 0; j--) {
          if (stack[j]!.tagName === name) {
            stack.length = j;
            break;
          }
        }
        continue;
      }
      const end = html.indexOf(">", i + 1);
      if (end < 0) {
        appendText(decodeEntities(html.slice(i)));
        break;
      }
      const rawTag = html.slice(i + 1, end);
      i = end + 1;
      const selfClosing = rawTag.trimEnd().endsWith("/");
      const tagText = selfClosing ? rawTag.trimEnd().slice(0, -1) : rawTag;
      const nameMatch = tagText.match(/^([A-Za-z][A-Za-z0-9-]*)/);
      if (!nameMatch) continue;
      const tagName = nameMatch[1]!.toUpperCase();
      const el = new FixtureElement(tagName);
      for (const attr of tagText.slice(nameMatch[0].length).matchAll(
        /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
      )) {
        el.attributes.set(attr[1]!.toLowerCase(), decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? ""));
      }
      const parent = stack[stack.length - 1]!;
      el.parentElement = parent === root ? null : parent;
      parent.childNodes.push(el);
      if (tagName === "SCRIPT" || tagName === "STYLE") {
        const rest = html.slice(i);
        const close = new RegExp(`</${tagName}\\s*>`, "i").exec(rest);
        if (close) {
          const text = rest.slice(0, close.index);
          if (text) el.childNodes.push(text);
          i += close.index + close[0].length;
        } else {
          el.childNodes.push(rest);
          i = html.length;
        }
        continue;
      }
      if (!selfClosing && !VOID_TAGS[tagName]) stack.push(el);
      continue;
    }
    const next = html.indexOf("<", i);
    appendText(decodeEntities(html.slice(i, next < 0 ? html.length : next)));
    i = next < 0 ? html.length : next;
  }
  let htmlEl = root.children.find((child) => child.tagName === "HTML");
  if (!htmlEl) {
    htmlEl = new FixtureElement("HTML");
    htmlEl.parentElement = null;
    htmlEl.childNodes.push(...root.childNodes);
    for (const child of root.childNodes) {
      if (typeof child !== "string") child.parentElement = htmlEl;
    }
  }
  let body = htmlEl.children.find((child) => child.tagName === "BODY");
  if (!body) {
    body = new FixtureElement("BODY");
    body.parentElement = htmlEl;
    htmlEl.childNodes.push(body);
  }
  const title = htmlEl.querySelector("title")?.textContent.trim() ?? "";
  return { documentElement: htmlEl, body, title };
}

class FixtureDocument {
  readonly documentElement: FixtureElement;
  readonly body: FixtureElement;
  readonly title: string;
  readonly readyState = "complete";
  readonly activeElement = null;

  constructor(html: string) {
    const parsed = parseHtml(html);
    this.documentElement = parsed.documentElement;
    this.body = parsed.body;
    this.title = parsed.title;
  }

  querySelector(selector: string): FixtureElement | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): FixtureElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

export function collectFixture(html: string, url: string, selectionOnly = false): RawPage {
  const fixtureDocument = new FixtureDocument(html);
  const fixtureWindow = {
    location: { href: url },
    getSelection: () => ({ toString: () => "", rangeCount: 0 }),
  };
  const globals = globalThis as unknown as { window?: unknown; document?: unknown };
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  globals.window = fixtureWindow;
  globals.document = fixtureDocument;
  try {
    return collectPage(selectionOnly);
  } finally {
    globals.window = previousWindow;
    globals.document = previousDocument;
  }
}
