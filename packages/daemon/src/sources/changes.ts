import { parseArtifact, type ChangeEntry, type ObservedSourceState } from "@clip/shared";
import { hashText, sectionKey } from "./capture.ts";
import type { MessageField, StructuredFields } from "./types.ts";

const EXCERPT_CHARS = 280;

function excerpt(text: string): string {
  return text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS - 1)}…` : text;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function messageKey(m: MessageField): string {
  return m.id ?? `${m.author ?? ""}\u0000${m.text}`;
}

/** Lines of `from` that do not occur anywhere in `other`. */
function linesMissing(from: string, other: string): string[] {
  const seen = new Set(other.split("\n").map((l) => l.trim()));
  return from
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !seen.has(l));
}

/**
 * The page that shows a change: for a pull request, the comparison of the commit last seen with the
 * current one when both are known, else the pull request. Other sources have no such place.
 */
function whereToLook(url: string, seen: string | undefined, current: string | undefined): string | undefined {
  const { kind, repo, number } = parseArtifact(url);
  if (kind !== "github-pr" || !repo) return undefined;
  const base = `https://${repo.host}/${repo.owner}/${repo.repo}`;
  const commit = /^[0-9a-f]{7,40}$/i;
  return seen && current && seen !== current && commit.test(seen) && commit.test(current)
    ? `${base}/compare/${seen}...${current}`
    : `${base}/pull/${number}`;
}

/**
 * Compare two observations. Absence is only reported as removal when the new
 * observation has full coverage.
 */
export function detectChanges(
  reviewed: ObservedSourceState | undefined,
  observed: ObservedSourceState,
  previousText?: string,
  currentText?: string,
): ChangeEntry[] {
  if (!reviewed || observed.coverage === "unavailable") return [];

  const complete = observed.coverage === "full";
  const confidence: ChangeEntry["confidence"] =
    complete && reviewed.coverage === "full" ? "verified" : "partial";
  const openUrl = observed.url ? whereToLook(observed.url, reviewed.revision, observed.revision) : undefined;
  const changes: ChangeEntry[] = [];
  const add = (
    kind: ChangeEntry["kind"],
    summary: string,
    extra: Pick<ChangeEntry, "before" | "after" | "section"> = {},
  ) => {
    changes.push({
      id: `chg-${hashText([kind, extra.section, summary, extra.before, extra.after].join("\u0000"))}`,
      kind,
      summary,
      ...extra,
      revision: observed.revision,
      sourceUrl: observed.url,
      openUrl,
      confidence,
    });
  };

  const oldTitle = reviewed.title?.replace(/^\(\d+\)\s*/, "");
  const newTitle = observed.title?.replace(/^\(\d+\)\s*/, "");
  if (oldTitle && newTitle && oldTitle !== newTitle) {
    add("title-changed", "Title changed", { before: oldTitle, after: newTitle });
  }
  if (
    reviewed.url &&
    observed.url &&
    reviewed.url !== observed.url &&
    parseArtifact(reviewed.url).key !== parseArtifact(observed.url).key
  ) {
    add("url-changed", "Address changed", { before: reviewed.url, after: observed.url });
  }
  if (reviewed.revision && observed.revision && reviewed.revision !== observed.revision) {
    add("revision-updated", `Revision updated to ${observed.revision}`, {
      before: reviewed.revision,
      after: observed.revision,
    });
  }
  if (observed.coverage === "url-only" || observed.coverage === "selection-only") return changes;

  const before = (reviewed.structured ?? {}) as StructuredFields;
  const after = (observed.structured ?? {}) as StructuredFields;
  const contentStart = changes.length;

  const oldHashes = reviewed.sectionHashes;
  const newHashes = observed.sectionHashes;
  if (oldHashes && newHashes) {
    const oldSections = new Map(before.sections?.map((s) => [sectionKey(s), s]));
    const newSections = new Map(after.sections?.map((s) => [sectionKey(s), s]));
    for (const [key, hash] of Object.entries(newHashes)) {
      const prev = oldSections.get(key);
      const next = newSections.get(key);
      const name = next?.heading ?? key;
      if (!(key in oldHashes)) {
        add(
          "content-changed",
          reviewed.coverage === "full" ? `New section "${name}"` : `Newly visible section "${name}"`,
          { section: name, after: next && excerpt(next.text) },
        );
      } else if (oldHashes[key] !== hash) {
        // A truncated render of the reviewed section is not an edit.
        if (!complete && prev && next && prev.text.includes(next.text)) continue;
        add(
          "section-edited",
          complete ? `Section "${name}" edited` : `Visible text of section "${name}" differs`,
          { section: name, before: prev && excerpt(prev.text), after: next && excerpt(next.text) },
        );
      }
    }
    if (complete) {
      for (const key of Object.keys(oldHashes)) {
        if (key in newHashes) continue;
        const name = oldSections.get(key)?.heading ?? key;
        add("section-edited", `Section "${name}" removed`, { section: name });
      }
    }
  }

  if (before.status && after.status && before.status !== after.status) {
    add("content-changed", `Status changed from ${before.status} to ${after.status}`, {
      section: "status",
      before: before.status,
      after: after.status,
    });
  }

  if (before.acceptanceCriteria && after.acceptanceCriteria) {
    const old = new Set(before.acceptanceCriteria);
    const cur = new Set(after.acceptanceCriteria);
    const added = after.acceptanceCriteria.filter((c) => !old.has(c));
    const removed = complete ? before.acceptanceCriteria.filter((c) => !cur.has(c)) : [];
    if (added.length > 0) {
      add("criteria-changed", `${plural(added.length, "new acceptance criterion", "new acceptance criteria")}`, {
        section: "acceptanceCriteria",
        after: excerpt(added.join("\n")),
      });
    }
    if (removed.length > 0) {
      add("criteria-changed", `${plural(removed.length, "acceptance criterion", "acceptance criteria")} removed or reworded`, {
        section: "acceptanceCriteria",
        before: excerpt(removed.join("\n")),
      });
    }
  }

  const threads = [
    ["replies", "new reply", "new replies"],
    ["comments", "new comment", "new comments"],
    ["reviewComments", "new review comment", "new review comments"],
  ] as const;
  for (const [field, one, many] of threads) {
    const prev = before[field];
    const next = after[field];
    if (!prev || !next) continue;
    const old = new Set(prev.map(messageKey));
    const added = next.filter((m) => !old.has(messageKey(m)));
    if (added.length === 0) continue;
    add("replies-added", plural(added.length, one, many), {
      section: field,
      after: excerpt(added.map((m) => (m.author ? `${m.author}: ${m.text}` : m.text)).join("\n")),
    });
  }

  if (before.commits && after.commits) {
    const old = new Set(before.commits.map((c) => c.sha));
    const added = after.commits.filter((c) => !old.has(c.sha));
    if (added.length > 0) {
      add("commits-added", plural(added.length, "new commit"), {
        section: "commits",
        after: excerpt(added.map((c) => `${c.sha.slice(0, 7)} ${c.message ?? ""}`.trim()).join("\n")),
      });
    }
  }

  if (before.checks && after.checks) {
    const old = new Map(before.checks.map((c) => [c.name, c.status]));
    for (const check of after.checks) {
      const prev = old.get(check.name);
      if (prev === check.status) continue;
      add("checks-changed", `Check "${check.name}" is now ${check.status}`, {
        section: check.name,
        before: prev,
        after: check.status,
      });
    }
  }

  const oldNode = before.node;
  const newNode = after.node;
  if (oldNode && newNode && oldNode.id === newNode.id) {
    const name = newNode.name ?? newNode.id ?? "selected node";
    if (oldNode.name && newNode.name && oldNode.name !== newNode.name) {
      add("node-changed", "Node renamed", { section: name, before: oldNode.name, after: newNode.name });
    }
    const oldProps = oldNode.properties ?? {};
    const newProps = newNode.properties ?? {};
    for (const [prop, value] of Object.entries(newProps)) {
      if (prop in oldProps && oldProps[prop] !== value) {
        add("node-changed", `${name}: ${prop} changed`, { section: name, before: oldProps[prop], after: value });
      }
    }
    if (complete) {
      for (const prop of Object.keys(oldProps)) {
        if (!(prop in newProps)) {
          add("node-changed", `${name}: ${prop} removed`, { section: name, before: oldProps[prop] });
        }
      }
    }
  }

  const description =
    before.description && after.description && before.description !== after.description
      ? linesMissing(after.description, before.description)
      : undefined;
  if (description && (complete || description.length > 0)) {
    add("content-changed", complete ? "Description edited" : "Visible description differs", {
      section: "description",
      before: excerpt(before.description!),
      after: excerpt(after.description!),
    });
  }

  // Whole-text fallback, only when nothing more specific explains a difference.
  if (changes.length === contentStart) {
    const bothTexts = previousText !== undefined && currentText !== undefined && currentText !== "";
    const differs = bothTexts
      ? previousText !== currentText
      : !!reviewed.contentHash && !!observed.contentHash && reviewed.contentHash !== observed.contentHash;
    if (differs) {
      const added = bothTexts ? linesMissing(currentText, previousText) : [];
      const removed = bothTexts && complete ? linesMissing(previousText, currentText) : [];
      // Extra lines next to a partial baseline may simply not have been loaded before.
      const onlyUnseen =
        bothTexts && reviewed.coverage !== "full" && linesMissing(previousText, currentText).length === 0;
      const summary = onlyUnseen
        ? "Text not seen in the last review"
        : complete
          ? "Page text changed"
          : "Visible text differs from last review";
      if (!bothTexts || complete || added.length > 0) {
        add("content-changed", summary, {
          before: removed.length > 0 ? excerpt(removed.join("\n")) : undefined,
          after: added.length > 0 ? excerpt(added.join("\n")) : undefined,
        });
      }
    }
  }

  return changes;
}
