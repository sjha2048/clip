# ADR 0003: Durable Tasks and Background Runs

## Status

Accepted. Extends ADR 0001, which still describes the Chrome side panel. [ADR 0005](0005-one-window-over-acp.md) replaced background runs, so the decisions about runs no longer apply.

## Context

ADR 0001 keeps a live terminal per page. The Mac app also needs tasks that outlive any process, run without a visible terminal and return to the right page days later.

## Decision

- **A task is the durable session; a run is disposable.** A task belongs to one work item (or one passage of a document) and stores decisions, evidence, the last observed state, the last reviewed state and its runs. `TaskRuntime` in `packages/daemon/src/runtime.ts` owns this.
- **SQLite holds task state.** `~/.clip/clip.db` gives crash-safe writes, one dispatch per submission and full-text search through Bun's built-in driver. `memory.md` remains the editable copy of confirmed decisions.
- **Background runs use `pi --mode rpc`** instead of a terminal, so Clip can route questions, follow-ups and outcomes to the right task. `runMode: "terminal"` keeps a terminal for extensions that need one.
- **Only `submitPrompt` can start or prompt a harness.** Everything else works from stored state and local rules.
- **Nothing uncertain is replayed.** A run interrupted by a restart, or a prompt `pi` never confirmed, becomes `unknown` and waits for the user. Only a prompt `pi` refused, or returned unread, may be sent again.
- **Scoped keys isolate accounts.** Jira and Confluence keys include the site, because their IDs repeat between sites. Notion page IDs and Slack channel IDs are unique, and their URLs name the workspace inconsistently, so theirs do not. The companion adds a random ID per Chrome profile. `packages/daemon/src/identity.ts` holds these rules for every store: memory, pins, workstreams and approvals.
- **Data from earlier versions has no scope.** An item copies it once if the stored URL is the same item, and the original stays in place. Only the existing terminal conversation is handed to a single owner.
- **Runs record what they could have seen.** Decisions, notes, results and sessions carry the sources behind them, so revoking a source also withholds what was derived from it.
- **Agents read a filtered view of memory.** `memory.md` belongs to the user and is only ever appended to or marked superseded. Agents get `memory.view.md`, rebuilt from it whenever access changes.
- **One daemon per state directory,** held by an OS file lock until its agents have exited.

## Consequences

- Without the companion Clip cannot tell Chrome profiles apart. It asks when a page has history under one.
- A change in a cited source is detected only if Clip saw that source when the decision was recorded and again after the change. Apart from Jira acceptance criteria, it also needs both captures to be complete.
- Revoking a source starts a clean harness session, because the old transcript may contain its content. Provenance is deliberately broad, so some unrelated conclusions are withheld until access is restored.
- Clip does not sandbox the harness. Draft-only behavior outside `clip draft` is an instruction, not an enforced boundary.
