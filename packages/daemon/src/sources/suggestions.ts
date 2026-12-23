import type { ActionSuggestion, ArtifactKind, ChangeEntry, DurableTask } from "@clip/shared";
import { hashText } from "./capture.ts";
import type { StructuredFields, SuggestionContext } from "./types.ts";

export const MAX_SUGGESTIONS = 3;

const FAILING = /^(?:fail|failed|failure|error|timed_out|cancelled|action_required|startup_failure)$/;

const NOUNS: Record<ArtifactKind, string> = {
  "github-pr": "pull request",
  "github-issue": "issue",
  "github-run": "workflow run",
  "github-repo": "repository",
  jira: "ticket",
  confluence: "document",
  notion: "document",
  slack: "thread",
  figma: "design",
  page: "page",
  scratch: "notes",
};

/** Primary action offered when content was captured. */
const DEFAULT_ACTIONS: Partial<Record<ArtifactKind, [ActionSuggestion["kind"], string, string]>> = {
  "github-pr": ["check", "Review this PR", "Review this pull request for bugs and risks."],
  "github-issue": ["investigate", "Investigate this issue", "Investigate this issue against the local code."],
  "github-run": ["summarize", "Summarize this run", "Summarize the outcome of this workflow run."],
  "github-repo": ["summarize", "Summarize this repo", "Summarize what this repository does."],
  jira: ["draft", "Plan this ticket", "Draft an implementation plan for this ticket."],
  confluence: ["summarize", "Summarize document", "Summarize the key points and open items of this document."],
  notion: ["summarize", "Summarize document", "Summarize the key points and open items of this document."],
  slack: ["summarize", "Summarize thread", "Summarize this thread, its decisions and open questions."],
  figma: ["draft", "Draft implementation notes", "Draft implementation notes for the selected design."],
  page: ["summarize", "Summarize page", "Summarize this page."],
};

function short(text: string, max = 32): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function suggestActions(ctx: SuggestionContext): ActionSuggestion[] {
  const { artifact, snapshot, task } = ctx;
  const { coverage } = snapshot;
  const partial = coverage !== "full";
  const hasContent = !!(snapshot.text || snapshot.structured);
  const structured = (snapshot.structured ?? {}) as StructuredFields;
  const noun = NOUNS[artifact.kind];
  const scopeNote = partial && hasContent
    ? " Only part of the source was captured; do not infer anything about content that is not shown."
    : "";

  const out: ActionSuggestion[] = [];
  const add = (
    kind: ActionSuggestion["kind"],
    label: string,
    prompt: string,
    groundedIn: string[],
    extra?: Pick<ActionSuggestion, "targetTaskId">,
  ) => {
    out.push({
      id: `sug-${hashText(`${artifact.key}\u0000${kind}\u0000${label}\u0000${prompt}`)}`,
      kind,
      label,
      promptTemplate: `${prompt}${scopeNote}`,
      groundedIn,
      partial: partial || undefined,
      ...extra,
    });
  };

  const question = task?.pendingQuestions.find((q) => q.status === "open");
  if (question) {
    add("check", `Resolve: ${short(question.question)}`, `Resolve this open question: ${question.question}`, [
      `question:${question.id}`,
    ]);
  }

  const discrepancy = ctx.discrepancies?.[0];
  const stale = task?.decisions.filter((d) => d.status === "needs-recheck") ?? [];
  if (discrepancy) {
    add(
      "recheck",
      "Recheck scope",
      `Recheck the decision "${discrepancy.decisionText}": ${discrepancy.summary}`,
      [`discrepancy:${discrepancy.id}`, `source:${discrepancy.linkedSourceKey}`],
    );
  } else if (stale.length > 0) {
    add(
      "recheck",
      "Recheck scope",
      `Recheck these decisions against the current ${noun}:\n${stale.map((d) => `- ${d.text}`).join("\n")}`,
      stale.map((d) => `decision:${d.id}`),
    );
  }

  const failing = structured.checks?.filter((c) => FAILING.test(c.status)) ?? [];
  if (failing.length > 0) {
    add(
      "investigate",
      failing.length === 1 ? "Investigate the failing check" : `Investigate ${failing.length} failing checks`,
      `Investigate why these checks are failing: ${failing.map((c) => c.name).join(", ")}.`,
      failing.map((c) => `check:${c.name}`),
    );
  } else if (artifact.kind === "github-run" && structured.status && FAILING.test(structured.status.toLowerCase())) {
    add("investigate", "Investigate the failed run", "Investigate why this workflow run failed.", ["status"]);
  }

  addChangeSuggestions(ctx.changes ?? task?.pendingChanges ?? [], artifact.kind, partial, add);

  if (snapshot.selection) {
    add("check", "Check the selection", `Check this selection from the ${noun}:\n${snapshot.selection}`, [
      "selection",
    ]);
  }

  const confirmed = task?.decisions.filter((d) => d.status === "confirmed") ?? [];
  if (hasContent && confirmed.length > 0) {
    add(
      "check",
      `Check against ${confirmed.length} saved decision${confirmed.length === 1 ? "" : "s"}`,
      `Check the ${partial ? "visible " : ""}${noun} against these decisions:\n${confirmed.map((d) => `- ${d.text}`).join("\n")}`,
      confirmed.map((d) => `decision:${d.id}`),
    );
  }

  const link = snapshot.sourceLinks?.find((l) => l.kind && l.kind !== "page");
  if (hasContent && link) {
    add(
      "compare",
      `Compare with ${short(link.label ?? link.url, 24)}`,
      `Compare this ${noun} with the linked source ${link.url} and list mismatches.`,
      [`source:${link.key ?? link.url}`],
    );
  }

  const fallback = DEFAULT_ACTIONS[artifact.kind];
  if (hasContent && fallback) {
    const [kind, label, prompt] = fallback;
    add(kind, partial ? `${label} (visible part)` : label, prompt, ["content"]);
  }

  // Reserved slots: these stay visible even when stronger suggestions exist.
  const reserved: ActionSuggestion[] = [];
  const main = out.splice(0);

  const sibling = runningSibling(ctx);
  if (sibling) {
    add(
      "continue",
      `Continue: ${short(sibling.objective ?? sibling.focus?.label ?? sibling.label)}`,
      "Continue the earlier run.",
      [`task:${sibling.taskId}`],
      { targetTaskId: sibling.taskId },
    );
    reserved.push(out.pop()!);
  }

  if (artifact.kind !== "scratch" && !snapshot.selection && partial) {
    const blind = !hasContent;
    add(
      "attach-context",
      blind ? "Attach context" : "Capture selection",
      `Use the context I attach from this ${noun}.`,
      [`coverage:${coverage}`],
    );
    const attach = out.pop()!;
    if (blind) reserved.push(attach);
    else main.push(attach);
  }

  return [...main.slice(0, MAX_SUGGESTIONS - reserved.length), ...reserved];
}

function addChangeSuggestions(
  changes: ChangeEntry[],
  kind: ArtifactKind,
  partial: boolean,
  add: (kind: ActionSuggestion["kind"], label: string, prompt: string, groundedIn: string[]) => void,
): void {
  if (changes.length === 0) return;
  const visible = partial || changes.some((c) => c.confidence === "partial");
  const detail = (list: ChangeEntry[]) =>
    list.map((c) => `- ${c.summary}${c.after ? `: ${c.after}` : ""}`).join("\n");
  const ids = (list: ChangeEntry[]) => list.map((c) => `change:${c.id}`);

  const criteria = changes.filter((c) => c.kind === "criteria-changed");
  if (criteria.length > 0) {
    const added = criteria.find((c) => c.after)?.summary.match(/^\d+/)?.[0];
    add(
      "check",
      added ? `Check the ${added} new acceptance criteria` : "Check the changed acceptance criteria",
      `Check the work against these acceptance criteria changes:\n${detail(criteria)}`,
      ids(criteria),
    );
  }

  const sections = changes.filter((c) => c.kind === "section-edited");
  if (sections.length > 0) {
    const source = kind === "notion" ? "Notion " : kind === "confluence" ? "Confluence " : "";
    add(
      "compare",
      sections.length === 1
        ? `Compare the edited ${source}section`
        : `Compare ${sections.length} edited ${source}sections`,
      `Compare these edits with what was previously reviewed:\n${detail(sections)}`,
      ids(sections),
    );
  }

  const replies = changes.filter((c) => c.kind === "replies-added");
  if (replies.length > 0) {
    const label = replies.length === 1 ? replies[0]!.summary : "new replies and comments";
    add("summarize", `Summarize ${label}`, `Summarize these additions:\n${detail(replies)}`, ids(replies));
  }

  const commits = changes.filter((c) => c.kind === "commits-added");
  if (commits.length > 0) {
    add("check", `Review ${commits[0]!.summary}`, `Review these new commits:\n${detail(commits)}`, ids(commits));
  }

  const nodes = changes.filter((c) => c.kind === "node-changed");
  if (nodes.length > 0) {
    add("compare", "Compare the design changes", `Compare these node changes:\n${detail(nodes)}`, ids(nodes));
  }

  const other = changes.filter(
    (c) => c.kind === "content-changed" || c.kind === "revision-updated" || c.kind === "linked-source-changed",
  );
  if (other.length > 0 && criteria.length + sections.length + replies.length + commits.length + nodes.length === 0) {
    add(
      "compare",
      visible ? "Compare visible changes" : "Compare what changed",
      `Compare these changes with what was previously reviewed:\n${detail(other)}`,
      ids(other),
    );
  }
}

/** A running task on the same page but a different focus. */
function runningSibling(ctx: SuggestionContext): DurableTask | undefined {
  const { artifact, task } = ctx;
  return ctx.siblingTasks?.find(
    (s) =>
      !!s.activeRunId &&
      s.taskId !== task?.taskId &&
      (s.focus?.id !== artifact.focus?.id || s.artifactKey !== artifact.key),
  );
}
