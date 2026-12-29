/**
 * The next steps offered on the start screen: plain rules over what was captured from the page,
 * with no model and no network. A page without a signal gets none, so there is nothing generic here.
 * A capture is often partial, so no wording claims to have seen all of anything.
 */

import type { ChangeEntry, SourceSnapshot, Suggestion } from "@clip/shared";
import { hashText } from "./sources/capture.ts";
import type { StructuredFields } from "./sources/types.ts";

const MAX_SUGGESTIONS = 3;
const QUOTE_CHARS = 32;
/** Short enough that "… and 4 other checks failed" still shows in one row. */
const NAME_CHARS = 36;
const FAILED: Record<string, true> = { failure: true, failed: true, timed_out: true, error: true };
const CRITERIA_HEADING = /^[ \t#*]*acceptance criteria[ \t*:]*$/i;
/** GitHub issue page chrome that can follow the issue body. */
const ISSUE_CHROME =
  /^(?:Assignees|No one assigned|Labels|None yet|Projects|None|Milestone|No milestone|Development|No branches or pull requests|Linked pull requests|Notifications|Subscribe|Participants|Lock conversation|Add a comment|Write|Preview)$/;
/** A line that ends in a question mark, whatever emoji or mentions trail it. */
const ASKS = /\?["'”’)\]]*(?:\s*(?::[a-z0-9_+-]+:|@\S+|\(edited\)|\p{Extended_Pictographic}))*$/u;

export interface SuggestionInput {
  snapshot: SourceSnapshot;
  /** What differs from the last review. */
  changes: ChangeEntry[];
  /** When the page was last reviewed. */
  reviewedAt?: number;
  now: number;
  /** The signals the user has dismissed for a rule on this page. */
  dismissed(id: string): readonly string[];
}

function cut(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : value;
}

function make(id: string, text: string, items: string[]): Suggestion {
  return { id, text, signals: [...new Set(items.map(hashText))] };
}

/** "earlier today", "yesterday", "Tuesday", "December 3". */
function since(then: number, now: number): string {
  const calendarDay = (time: number) => {
    const date = new Date(time);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
  };
  const days = calendarDay(now) - calendarDay(then);
  if (days <= 0) return "earlier today";
  if (days === 1) return "yesterday";
  const date = new Date(then);
  if (days < 7) return date.toLocaleDateString("en-US", { weekday: "long" });
  const year = date.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric";
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", year });
}

function selection({ snapshot }: SuggestionInput): Suggestion | undefined {
  const selected = snapshot.selection?.trim();
  if (!selected) return undefined;
  const { focus } = snapshot;
  const quote = cut(selected.split("\n", 1)[0]!.replace(/\s+/g, " "), QUOTE_CHARS);
  const lines = focus?.kind === "lines" ? /^(?:.*\/)?([^/]+):(\d+)-(\d+)$/.exec(focus.label ?? "") : null;
  const passage = snapshot.artifact.kind === "notion" || snapshot.artifact.kind === "confluence";
  let text: string;
  if (lines) {
    const [, file, from, to] = lines;
    text = from === to ? `Explain line ${from} of ${file} and what uses it` : `Explain lines ${from}–${to} of ${file} and what uses them`;
  } else if (passage) {
    text = focus?.label
      ? `Work on the selected part of “${cut(focus.label, NAME_CHARS)}”`
      : `Work on the selected section “${quote}”`;
  } else {
    text = `Explain the selected text “${quote}”`;
  }
  return make("selection", text, [selected]);
}

/** Understanding first: findings shown up front narrow what a reviewer looks at. */
function why({ snapshot }: SuggestionInput): Suggestion | undefined {
  if (snapshot.artifact.kind !== "github-pr") return undefined;
  if (snapshot.coverage !== "full" && snapshot.coverage !== "partial") return undefined;
  const { commits = [] } = (snapshot.structured ?? {}) as StructuredFields;
  const heads = [snapshot.revision, ...commits.map((c) => c.sha)].flatMap((sha) => (sha ? [sha.slice(0, 7)] : []));
  return heads.length > 0 ? make("why", "Why was this changed, and what else uses it?", heads) : undefined;
}

function failedChecks({ snapshot }: SuggestionInput): Suggestion | undefined {
  const { checks = [] } = (snapshot.structured ?? {}) as StructuredFields;
  const names = [...new Set(checks.filter((c) => FAILED[c.status]).map((c) => c.name))];
  if (names.length === 0) return undefined;
  const more = names.length - 1;
  const kind = snapshot.artifact.kind === "github-run" ? "job" : "check";
  const others = more === 0 ? "" : ` and ${more} other ${kind}${more === 1 ? "" : "s"}`;
  return make("checks", `Find why ${cut(names[0]!, NAME_CHARS)}${others} failed`, names);
}

/** Only comments the page marks as open: where it says nothing, they may be resolved. */
function unresolved({ snapshot }: SuggestionInput): Suggestion | undefined {
  const { reviewComments = [] } = (snapshot.structured ?? {}) as StructuredFields;
  const threads = [
    ...new Set(reviewComments.filter((c) => c.resolved === false).map((c) => c.thread ?? c.id ?? c.text)),
  ];
  if (threads.length === 0) return undefined;
  const noun = threads.length === 1 ? "comment" : "comments";
  return make("unresolved", `Address ${threads.length} unresolved ${noun}`, threads);
}

/** A thread whose last message asks something has not been answered. */
function question({ snapshot }: SuggestionInput): Suggestion | undefined {
  if (snapshot.artifact.kind !== "slack") return undefined;
  const { root, replies = [] } = (snapshot.structured ?? {}) as StructuredFields;
  const last = replies.at(-1) ?? root;
  const asks = last?.text.split("\n").some((line) => !line.startsWith(">") && ASKS.test(line.trim()));
  if (!last || !asks) return undefined;
  const text =
    snapshot.coverage === "full"
      ? "Answer the open question in this thread"
      : "Answer the last question shown in this thread";
  return make("question", text, [last.id ?? last.text]);
}

function changed({ changes, reviewedAt, now }: SuggestionInput): Suggestion | undefined {
  if (reviewedAt === undefined) return undefined;
  // A retitled page is not worth asking about, and part of a page's text differs without any edit.
  const real = changes.filter(
    (c) =>
      c.kind !== "title-changed" &&
      c.kind !== "url-changed" &&
      (c.kind !== "content-changed" || c.confidence === "verified" || c.section === "status"),
  );
  if (real.length === 0) return undefined;
  return make("changes", `What changed since ${since(reviewedAt, now)}?`, real.map((c) => c.id));
}

/** The criteria themselves, from the ticket's field, a section or a heading in the text. */
function criteriaOf(snapshot: SourceSnapshot): string[] {
  const fields = (snapshot.structured ?? {}) as StructuredFields;
  const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
  switch (snapshot.artifact.kind) {
    case "jira":
      return fields.acceptanceCriteria ?? [];
    case "notion":
    case "confluence":
      return lines(fields.sections?.find((s) => CRITERIA_HEADING.test(s.heading))?.text ?? "");
    case "github-issue": {
      const all = (snapshot.text ?? "").split("\n").map((line) => line.trim());
      const at = all.findIndex((line) => CRITERIA_HEADING.test(line));
      if (at < 0) return [];
      const items: string[] = [];
      for (let i = at + 1; i < all.length; i++) {
        const line = all[i]!;
        if (!line) {
          if (items.length > 0) break;
          continue;
        }
        // Another heading, or GitHub's page chrome after the body, ends the section.
        if (/^#{1,6}\s/.test(line) || CRITERIA_HEADING.test(line) || ISSUE_CHROME.test(line)) break;
        const bullet = /^(?:[-*•]|\d+[.)]|\[[ xX]\])\s+(.+)$/.exec(line);
        if (bullet) {
          items.push(bullet[1]!.trim());
          continue;
        }
        // A line that stands above a blank line is a heading, not a criteria item.
        if (all[i + 1] === "") break;
        items.push(line);
      }
      return items;
    }
    default:
      return [];
  }
}

function criteria({ snapshot }: SuggestionInput): Suggestion | undefined {
  const found = criteriaOf(snapshot);
  return found.length > 0 ? make("criteria", "Check the code against the acceptance criteria", found) : undefined;
}

function design({ snapshot }: SuggestionInput): Suggestion | undefined {
  if (snapshot.artifact.kind !== "figma") return undefined;
  const { node } = (snapshot.structured ?? {}) as StructuredFields;
  if (!node?.name || !node.properties) return undefined;
  const values = Object.entries(node.properties).map(([name, value]) => `${name}=${value}`);
  return make("design", `Check the code against the “${cut(node.name, NAME_CHARS)}” design`, [
    node.id ?? node.name,
    ...values,
  ]);
}

/** Most specific first. */
const RULES = [selection, why, failedChecks, unresolved, question, changed, criteria, design];

export function suggest(input: SuggestionInput): Suggestion[] {
  // Nothing is offered about a page that could not be read or may no longer be.
  if (input.snapshot.coverage === "unavailable") return [];
  const offered: Suggestion[] = [];
  for (const rule of RULES) {
    const suggestion = rule(input);
    if (!suggestion) continue;
    // A dismissed one stays away until there is something in it that was not there then.
    const gone = new Set(input.dismissed(suggestion.id));
    if (suggestion.signals.every((signal) => gone.has(signal))) continue;
    offered.push(suggestion);
    if (offered.length === MAX_SUGGESTIONS) break;
  }
  return offered;
}
