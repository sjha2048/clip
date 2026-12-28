# ADR 0004: Page-Aware Embedded Harness PTY Overlay (v0)

## Status

Superseded by [ADR 0005](0005-one-window-over-acp.md). The overlay described here stays in use until ADR 0005 is built.

## Context

Clip's daemon (`packages/daemon`) already binds browser pages (GitHub PRs, Jira tickets, Slack, Docs) to durable per-work-item tasks. However, rendering a custom chat/ADE UI inside `packages/macos` (`ClipApp`) creates two structural problems:

1. **Disappearing launcher vs deep session mismatch**: A small Raycast-style popover works well for starting a quick task on a new page, but fails for multi-turn agent work, GitHub PR diff review, and watching multiple running agents.
2. **Reinventing the harness UI**: Prebuilt coding harnesses (`omp`, `pi`, `opencode`) already provide mature diff rendering, syntax highlighting, collapsible tool output, slash commands, subagents, steering, `Esc`/`Ctrl+C` interrupts, model switching, and permission prompts. Maintaining a parallel custom HTML/AppKit transcript UI in Clip will always lag behind the real harness.

Clip's core value is being the **page-aware OS context and session router**, not a custom chat UI.

## Decision

Keep the native sharp-cornered black frosted glass macOS shell (`packages/macos`), and replace the custom ADE transcript UI with a **daemon-managed PTY hosting a real prebuilt harness (`omp` default, configurable for `pi` and `opencode`)** embedded inside a transparent local `xterm.js` `WKWebView`.

### Progressive Two-Mode UX

1. **New page (no active/prior session)** -> **Compact Mode (Raycast-like quick-ask bar)**
   - 640px sharp black frosted glass bar (`NSVisualEffectView` `.fullScreenUI` + dark smoked scrim, `cornerRadius = 0`, raised white buttons with deep black text).
   - Auto-bound to the current browser tab/app.
   - Type an initial prompt and press Return (or press Return on empty input) to launch a session for that page.
   - `Esc` and click-outside dismiss Compact mode.

2. **Existing session on current page, or after submitting a prompt** -> **Summonable ADE Overlay**
   - Sharp black frosted glass overlay (resizable, centered default ~`960x640`, plus `Dock` snap-to-right-edge beside Chrome).
   - Hosts the live `omp` / `pi` / `opencode` TUI directly in a transparent local `xterm.js` terminal.
   - **Bulletproof dismiss & summon**:
     - Global hotkey always toggles show/hide, even when the embedded terminal has keyboard focus.
     - Explicit `×` button in the top bar and `⌘W` hide the overlay without killing the background PTY.
     - `Esc` passes through to the harness TUI (so `Esc` interrupts `omp`/`pi` as expected).
     - Click-outside does not dismiss when pinned/docked.

### v0 Scope

1. **Configurable Harness Adapters (`packages/daemon`)**
   - Config in `~/.clip/config.json` + macOS Settings UI: `harness: "omp" | "pi" | "opencode"` (default `"omp"`), plus optional custom binary path/args and local `repoRoots` array (default e.g. `["~/Desktop", "~/code", "~/work"]`).
   - Adapter layer defines spawn command, session resume/ID wiring, and initial prompt/context handoff for `omp`, `pi`, and `opencode`.

2. **Daemon-Owned PTY Lifecycle & Protocol (`packages/daemon`, `packages/shared`)**
   - Daemon owns every PTY process (building on/replacing `packages/daemon/src/harness/pi-terminal.ts`), keeping ring-buffered scrollback so hiding the overlay, switching sessions, or relaunching `Clip.app` reattaches with full buffer replay.
   - Extend NDJSON protocol (`packages/shared/src/protocol.ts` and `packages/macos/Sources/ClipApp/Protocol.swift`) with PTY messages:
     - `pty_attach(taskId, cols, rows)` / `pty_detach(taskId)`
     - `pty_input(taskId, data)` (base64 or UTF-8)
     - `pty_resize(taskId, cols, rows)`
     - `pty_output(taskId, data)` (streaming chunks + initial scrollback replay)
     - `pty_status(taskId, state: "running" | "idle" | "exited", exitCode?)`
     - `pty_kill(taskId)`
   - Track recent output activity to drive live `RUNNING` / `IDLE` / `RECENT` status in the left rail.

3. **Smart Repo & Context Binding (`packages/daemon`)**
   - On GitHub URLs (`github.com/<org>/<repo>/pull/N` or `/issues/N`), match `<repo>` against local git repos under configured `repoRoots` (via `git remote get-url origin`) and start the harness PTY in that repo's `cwd`.
   - On non-repo pages (Jira, Docs, Slack, web), start the harness in `~/.clip/workspaces/<taskId>/` with a `context.md` containing URL, title, and any attached clipboard/page text so the initial prompt stays clean.

4. **Minimal macOS Overlay Shell + Embedded `xterm.js` (`packages/macos`)**
   - Bundle `xterm.js` + fit addon locally inside `Clip.app/Contents/Resources/` (zero network dependency, transparent background over the frosted glass, truecolor, crisp monospace font, mouse scroll, selection copy, clickable URLs opening in browser).
   - Minimal 32px top bar: `Agents` rail toggle (`⌘\`), page + repo badge, `+ Clipboard` (injects clipboard text into context/PTY), `Dock`, `×` hide.
   - Collapsible left session rail (`SessionRailView.swift`): lists live/recent PTY sessions across all pages (`RUNNING`, `IDLE`, `RECENT`), 1-click switch, `+ New`, and kill (`×`).
   - Delete dead custom ADE UI (`TranscriptView.swift` custom markdown renderer, `ReviewSection.swift` brief/approval clutter that the harness now handles natively).

## Verification Criteria for v0

- Opening Clip on a brand-new tab shows the 640px Compact quick-ask bar; `Esc` and click-outside dismiss it cleanly.
- Submitting a prompt (or opening Clip on a tab that already has a session) opens the sharp black frosted ADE overlay running live `omp` inside `xterm.js` with working colors, resize, scroll, copy/paste, and `Esc` passing to `omp`.
- Global hotkey, `⌘W`, and `×` always hide/summon the overlay cleanly even while `xterm.js` has focus, and the `omp` session continues running in the daemon and replays scrollback on re-summon.
- Switching between two running sessions in the left rail attaches cleanly to each live PTY.
- On a GitHub PR URL whose repo exists locally under `repoRoots`, `omp` launches in that repo directory.
- Switching `harness` in config/settings to `pi` or `opencode` launches that harness in the same overlay.
