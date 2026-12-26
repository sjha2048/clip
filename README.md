<table>
  <tr>
    <td valign="middle" align="center" width="96">
      <img src="docs/assets/logo.svg" alt="Clip logo" width="76" height="76" />
    </td>
    <td valign="middle">
<pre>  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⢠⣼⣿⡟⠛⢻⣧⡄⠀⢸⣿⡇⠀⠀⠀⠀⢠⣤⡄⠀⠀⢸⣿⡟⠛⠛⢻⣧⡄⠀      Page-aware embedded coding harness overlay.
  ⠀⣾⣿⠁⠀⠀⠀⠀⠀⠀⠀⣾⣿⠁⠀⠀⠀⠀⣾⣿⠁⠀⠀⣾⣿⠁⠀⠀⠀⣾⣿⠁
  ⢠⣿⡟⠀⠀⠀⠀⠀⠀⠀⢠⣿⡟⠀⠀⠀⠀⢠⣿⡟⠀⠀⢠⣿⣿⣤⣤⣤⡟⠛⠀⠀      omp (default) · pi · opencode
  ⠀⠘⣻⣿⣧⣤⣼⠟⠃⠀⠘⣻⣧⣤⠄⠀⠀⣸⣿⠇⠀⠀⣸⣿⠇⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀      Bound to your active PR, ticket, or doc. Runs locally.</pre>
    </td>
  </tr>
</table>

# clip

Stop copying PR diffs, review comments, Jira tickets, and Notion specs back and forth between Chrome and your terminal. **clip** is a page-aware OS context and session router that binds a live local coding harness (**`omp`** by default, or **`pi`** / **`opencode`**) directly to the page in front of you, backed by your local git checkouts.

Use it two ways, with daemon-owned PTY sessions, shared memory, and workstreams:

- **Mac app (summonable PTY overlay):** press **⌥Space** on any page. Brand-new pages open a 640px sharp black frosted quick-ask bar; submitting a prompt (or pressing Return) opens a live embedded `omp` / `pi` / `opencode` TUI inside a transparent local `xterm.js` overlay. Dismiss anytime without killing the session and get a macOS notification when a background task finishes.
- **Chrome side panel:** a full harness terminal attached to the active tab.

**Install the Mac app** (Apple Silicon, macOS 14 or later):

```sh
curl -fsSL https://useclip.straystream.com/install.sh | bash
```

Run it again to update. See [Mac app](#mac-app) for what it does, the `.dmg` download and first steps.

<p align="center">
  <a href="https://useclip.straystream.com"><img src="docs/assets/clip-review.webp" alt="Clip opens on a GitHub pull request, takes a review prompt, and omp lists its findings in the overlay" width="840" /></a>
  <br />
  <sub>Press <code>⌥Space</code> on a pull request, type a prompt, and <code>omp</code> reviews it in a worktree of that branch. Waits shortened.</sub>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/media/fix.webp" alt="Clip overlay showing a fix in the PR worktree and a clean main checkout" width="420" />
      <br />
      <sub><b>Fix it in a worktree:</b> your main checkout stays as it is.</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/media/background.webp" alt="Clip overlay with two sessions in the Agents list" width="420" />
      <br />
      <sub><b>Keep sessions running:</b> hide Clip, open another PR, switch back.</sub>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/pr-author-loop.png" alt="PR review threads and push approval gate in Chrome side panel" width="360" />
      <br />
      <sub><b>PR author loop:</b> unresolved threads, isolated worktrees, and push/reply approval gates.</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/workstream-context.png" alt="Linked workstream, pinned repo, and page delta in Chrome side panel" width="360" />
      <br />
      <sub><b>Workstreams &amp; continuity:</b> pinned repo, cross-tab workstream, and live page delta.</sub>
    </td>
  </tr>
</table>

## Why clip

- **Zero session management.** Context belongs to the PR, ticket, or doc, not to a terminal tab. Close the side panel, restart Chrome, or come back to a PR three days later and pick up right where you left off.
- **Opens in the right repo.** Visit a GitHub PR, issue, or CI run and **clip** matches it to your local git checkout automatically. Working on a Notion TDD or Jira ticket? Pin a repo in one click.
- **Live page context, no copy-paste.** Highlight lines in a diff or switch tabs and the agent immediately sees the active URL, visible page content, and your selection.
- **Remembers across visits.** Every page keeps a plain, editable `memory.md` (decisions, dismissed review findings, open questions) and a summary of what changed on the page since you last opened it. Mac overlay sessions get the same saved memory, workstream siblings, and confirmed decisions, and can save new ones with `clip memory add`.
- **Workstreams across tabs.** Link a Notion design doc, a Jira ticket, and multiple PRs across repos into one workstream so every tab knows about its siblings.
- **PR author loop with approval gates.** Open **Threads** on any GitHub PR to see unresolved review comments, click **Address** to spin up a throwaway `git worktree` (leaving your primary checkout untouched), and approve drafted pushes and thread replies in the side panel before anything hits GitHub. Opening the Mac overlay terminal on a PR also runs in that worktree, refreshes it on reopen without discarding local changes, and refuses to push local fallback branches for fork PRs.
- **Uses your own harness (`omp`, `pi`, or `opencode`).** Clip runs your real prebuilt TUI harness on your machine with your existing logins, keys, skills, slash commands, diffs, subagents, and interrupts. It has no account, API key, or model of its own.
- **Daemon-owned PTYs with scrollback replay.** Dismissing the overlay, switching sessions in the `Agents` rail, or relaunching `Clip.app` reattaches to the running PTY with full scrollback replay.
- **No hidden model calls.** Opening the panel, switching tabs, detecting changes, suggestions and search all run on local rules.

## Supported surfaces

Built-in artifact binding for:
- **GitHub** (pull requests, issues, Actions runs, repositories, including GitHub Enterprise)
- **Notion** (`notion.so`, `app.notion.com`, `*.notion.site`)
- **Jira & Confluence** (`*.atlassian.net`)
- **Slack** channels and threads
- **Figma** files and selected nodes
- **Any web page** (falls back to clean URL-scoped sessions)

## Mac app

Requires an Apple Silicon Mac with macOS 14 or later, and at least one local harness (`omp`, `pi`, or `opencode`; defaults to `omp`). Bun is not needed.

```sh
curl -fsSL https://useclip.straystream.com/install.sh | bash
```

This downloads the latest release, checks it against the published checksum, puts **Clip** in Applications and opens it. Run it again to update; if Clip is running, it asks before quitting it, because that ends open agent sessions. It never uses `sudo`. [Read the script](docs/install.sh).

You can also download `Clip-<version>-arm64.dmg` from [GitHub Releases](https://github.com/sjha2048/clip/releases) and drag **Clip** into Applications. macOS blocks that copy the first time because Clip is not notarized; allow it under System Settings → Privacy & Security.

1. Clip lives in the menu bar. On any page, press **⌥Space** (configurable in Settings). macOS asks once per browser for permission to read the active tab's address and title.
   - **New page -> Compact Mode:** 640px frosted quick-ask bar. Type a prompt and press Return (or press Return on empty input) to launch the harness.
   - **Existing session or after submit -> ADE Overlay:** resizable 960x640 frosted overlay (with right-edge **Dock** and collapsible **Agents** session rail) running the live harness TUI in bundled local `xterm.js` (zero network dependency, truecolor, clickable URLs, bracketed paste).
   - **Background notifications:** clicking outside Clip, pressing **⌘W**, clicking **×**, or hitting **⌥Space** hides the overlay while the PTY keeps running in the daemon. When a hidden session finishes its task (or exits), Clip posts a macOS notification that jumps straight back into that session.
2. Optional: to include selections and page content, install the Chrome extension, set up Chrome in Clip's Settings, turn on **Share pages with the Clip app** in the extension's side panel, and click **Allow on this site** for each site you want.

| Key / Control | Action |
|---|---|
| `⌥Space` | Toggle Clip show/hide from anywhere (even when `xterm.js` has focus; configurable in Settings) |
| `Return` / `Shift+Return` | Launch session from Compact mode (works on empty input too) / newline |
| `Esc` | Dismiss Compact mode; passes straight through to `omp` / `pi` / `opencode` in ADE Overlay |
| `⌘W` / `×` / click outside | Hide overlay without killing the background PTY |
| `⌘\` / **Agents** | Toggle collapsible left session rail (`RUNNING`, `IDLE`, `RECENT`, `+ New`, per-session `×` kill) |
| **+ Clipboard** / `⌘V` | Paste clipboard into the active PTY using xterm bracketed paste |
| **Dock** | Snap overlay to the right edge of the screen (preserves open sidebar) |

GitHub PR/Issue URLs automatically start the harness in the matching local checkout under `repoRoots`. Non-repo pages (Jira, Docs, Slack, web) start in `~/.clip/workspaces/<taskId>/` with a `context.md` containing the page URL, title, and captured context.

### What Clip can read

| Setup | What reaches a task |
|---|---|
| Mac app only | Page address and title. Copy text and pick **Attach context** to add more. |
| Page sharing on, site not allowed | Page address and title |
| Page sharing on, site allowed | Selection, visible text and the fields below, only when you open the panel |

| Source | Captured fields | Limits |
|---|---|---|
| Notion | Sections, selected block | Off-screen blocks may be missing |
| Jira | Status, description, acceptance criteria, comments | Needs a visible acceptance criteria field or heading |
| Slack | Replies in the open thread | Only loaded replies |
| Confluence | Sections, comments, revision | Collapsed sections may be missing |
| GitHub | Review comments, commits, checks, head commit | Collapsed diffs may be missing |
| Figma | Details of the selected node | The canvas cannot be read |
| Other pages | Selection and readable text | |

The panel labels partial captures, and Clip does not treat unseen content as deleted.

`clip revoke <page-url>` stops Clip from using a page. Its saved text is deleted, and decisions based on it are left out of every later task and search in all Chrome profiles. Tasks that had seen it start a clean `pi` session, and its side panel terminal closes. `clip restore <page-url>` allows the page and those decisions again. Your `memory.md` files are never changed by this, and content already sent to your model provider cannot be recalled.

### Approvals

Clip gates `git push` and GitHub replies drafted with `clip draft`. It cannot post to Slack, Jira, Notion or Confluence, so those stay drafts for you to copy. Clip tells the agent not to publish anything itself, but it does not sandbox `pi`: an agent with its own credentials or tools can still act on its own. Use `pi`'s permission settings for work you do not trust.

## Chrome side panel

Requires [Bun](https://bun.sh) 1.2+, Chrome (or Chromium/Brave/Arc/Edge), and `omp` (or `pi` / `opencode`) on your `PATH`.

### 1. Install the local daemon

```sh
bun add -g @sjha2048/clip-daemon
clip install-host
```

### 2. Install the Chrome extension

- **From GitHub Releases:** download `clip-<version>-chrome-unpacked.zip` (or `.crx`), unzip, open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked**.
- **From source:**
  ```sh
  bun install
  bun run build:ext
  ```
  Then load `packages/extension/.output/chrome-mv3` via **Load unpacked** (in macOS Finder, press `Cmd + Shift + .` to show `.output`).

Pin **clip** in your toolbar and click it on any GitHub PR, Notion doc, or Jira ticket. The extension reads a site only after you click **Allow on this site** in its side panel; otherwise the session gets the page's address and title.

## Inside a session

Every session has the `clip` CLI on `PATH`:

```sh
clip status                                    # active artifact, repo, memory, and workstream
clip memory show                               # view this page's memory.md
clip memory add decisions "Keep v1 endpoint"   # save a durable decision
clip memory dismiss "Null check" --reason "Validated upstream"
clip delta                                     # see what changed since your last visit
clip link auth-redesign                        # link this page into a workstream
clip recall "backfill script"                  # search across all saved page memories
clip pr threads                                # list unresolved PR review threads
clip pr worktree status                        # inspect throwaway PR worktree
clip draft push                                # queue a git push for approval in the side panel
clip draft reply --comment-id 123 --resolve --body "Fixed in abc1234."
```

## Configuration

Configure your harness and repo roots either in **Clip Settings** (menu bar -> Settings…) or directly in `~/.clip/config.json`:

```json
{
  "harness": "omp",
  "harnessCommand": "/optional/custom/path/to/omp",
  "harnessArgs": [],
  "repoRoots": ["~/Desktop", "~/code", "~/work"],
  "repoOverrides": {
    "acme/web-app": "~/work/web-app"
  }
}
```

- `harness`: `"omp"` (default), `"pi"`, or `"opencode"`.
- `harnessCommand` / `harnessArgs`: optional binary path and argument overrides for the selected harness.
- `repoRoots`: local directories scanned (via git origin remote) when binding GitHub PR/Issue URLs to a checkout.
- `allowedExtensions`: names or paths of global harness extensions Clip may load. Empty by default, so no global extensions load until listed.

## Data and troubleshooting

Everything is stored in `~/.clip`: `clip.db` holds tasks and search index, `workspaces/<taskId>/context.md` holds non-repo page context, and `artifacts/*/memory.md` holds decisions you can edit. Delete `~/.clip` to remove it all. Each harness (`omp`, `pi`, `opencode`) keeps its own session files.

- **The shortcut does nothing:** another app may own it. Clip's Settings shows conflicts and lets you change it.
- **"Allow Clip to control Chrome":** enable it under Privacy & Security → Automation.
- **Harness binary not found:** switch `harness` or set `harnessCommand` in Clip Settings or `~/.clip/config.json`.
- **Address and title only:** check that page sharing is on and the site is allowed.
- **"Outcome unknown":** Clip restarted during a run, or `pi` stopped before confirming your prompt. Check what it finished before asking again; nothing is repeated automatically.
- **Clip asks which work to continue:** the page has earlier tasks and Clip cannot tell which Chrome profile they belong to. It asks once, then remembers.
- **Daemon log:** `~/.clip/daemon.log`

## Development

```sh
bun install
bun run typecheck
bun run test
bun run dev                    # dev app + dev daemon, watching for rebuilds/restarts
bash packages/macos/build.sh   # development app in packages/macos/.build/Clip.app
bash packages/macos/build.sh --dev  # dev app in packages/macos/.build/dev/Clip.app
bun run package:mac            # disk image, extension zip and checksums in release-assets/
bun run release <patch|minor|major>  # cut and publish a release
bun run release:mac            # rebuild and re-upload the disk image for the current version
bun run deploy:site            # publish docs/, including install.sh, to useclip.straystream.com
```

`bun run dev` builds the dev app and watches the checkout. It looks and behaves like Clip, keeps its own state in `~/.clip-dev`, and runs the daemon from this checkout without installing anything to Applications. If the release Clip is running, it quits only the app process so ⌥Space is free, and reopens it when you exit. Edits to the Swift app, `Info.plist` or `build.sh` rebuild and relaunch on success; `Resources/xterm` changes relaunch; daemon and shared-source changes restart the dev daemon when no terminal session or task is live, or stay pending until you press `r`. Press `q` or Ctrl-C to stop. Only one `bun run dev` can run at a time.

`package:mac` signs ad hoc unless `CODESIGN_IDENTITY` (and `NOTARY_PROFILE`, for notarization) is set. It publishes nothing.

Releases are cut from an Apple Silicon Mac with `gh` logged in. `release` builds the disk image on your machine before pushing the version tag, then uploads it to the GitHub release; GitHub Actions adds the extension zips. `release:mac` rebuilds the disk image and uploads it again for the current version's tag, for example after a failed upload.

`release` also deploys the site at the end, which needs a Cloudflare login (`bunx wrangler login`). Pushing does not deploy it, so run `deploy:site` after changing `docs/` between releases.

### Source verification

Fixture tests cover identity, change detection, suggestions, restart and follow-up. Reading the live sites depends on their page structure and has not been verified yet.

| Source | Fixture tests | Live site |
|---|---|---|
| Notion | Yes | Not verified |
| Jira | Yes | Not verified |
| Slack | Yes | Not verified |
| Confluence | Yes | Not verified |
| GitHub | Yes | Not verified |
| Figma | Yes | Not verified |
| Other pages | Yes | Not verified |

## Roadmap

- **Notion author loop:** draft and approve Notion suggested edits and comment replies directly from the approval bar.
- **CI failure loop:** jump straight from a failing GitHub Actions check into a local fix.

Design decisions and architecture notes live in [docs/adr/](docs/adr/).
