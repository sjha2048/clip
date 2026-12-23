```text
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⢠⣼⣿⡟⠛⢻⣧⡄⠀⢸⣿⡇⠀⠀⠀⠀⢠⣤⡄⠀⠀⢸⣿⡟⠛⠛⢻⣧⡄⠀      Local coding agent in Chrome's side panel.
  ⠀⣾⣿⠁⠀⠀⠀⠀⠀⠀⠀⣾⣿⠁⠀⠀⠀⠀⣾⣿⠁⠀⠀⣾⣿⠁⠀⠀⠀⣾⣿⠁
  ⢠⣿⡟⠀⠀⠀⠀⠀⠀⠀⢠⣿⡟⠀⠀⠀⠀⢠⣿⡟⠀⠀⢠⣿⣿⣤⣤⣤⡟⠛⠀⠀      bun add -g @sjha2048/clip-daemon && clip install-host
  ⠀⠘⣻⣿⣧⣤⣼⠟⠃⠀⠘⣻⣧⣤⠄⠀⠀⣸⣿⠇⠀⠀⣸⣿⠇⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀      Bound to your active PR, ticket, or doc. Runs locally with pi.
```

# clip

Stop copying PR diffs, review comments, Jira tickets, and Notion specs back and forth between Chrome and your terminal. **clip** binds your local `pi` harness to the page in front of you, backed by your local checkouts.

Use it two ways, with shared memory and workstreams:

- **Mac app:** press **⌘⇧Space** on any page, type a prompt, press Return. The panel closes and the task runs in the background. Come back days later and the same page brings back its decisions, results and what changed.
- **Chrome side panel:** a full `pi` terminal attached to the active tab.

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
- **Remembers across visits.** Every page keeps a plain, editable `memory.md` (decisions, dismissed review findings, open questions) and a summary of what changed on the page since you last opened it.
- **Workstreams across tabs.** Link a Notion design doc, a Jira ticket, and multiple PRs across repos into one workstream so every tab knows about its siblings.
- **PR author loop with approval gates.** Open **Threads** on any GitHub PR to see unresolved review comments, click **Address** to spin up a throwaway `git worktree` (leaving your primary checkout untouched), and approve drafted pushes and thread replies in the side panel before anything hits GitHub.
- **Uses your own `pi`.** Clip runs on your machine with your existing logins, keys, and skills. It has no account, API key or model of its own. Prompts you submit, with their page context, go to whichever model provider your `pi` uses and count toward that quota.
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

Requires an Apple Silicon Mac with macOS 14 or later, and `pi`. Bun is not needed.

1. Open `Clip-<version>-arm64.dmg` and drag **Clip** into Applications.
2. Open Clip. It lives in the menu bar. Builds that are not notarized are blocked the first time; allow them under System Settings → Privacy & Security.
3. On a page, press **⌘⇧Space**. macOS asks once per browser for permission to read the active tab's address and title.
4. Optional: to include selections and page content, install the Chrome extension, then set up Chrome in Clip's Settings, turn on **Share pages with the Clip app** in the extension's side panel, and click **Allow on this site** for each site you want.

| Key | Action |
|---|---|
| ⌘⇧Space | Open the panel (change it in Settings) |
| Return / Shift+Return | Send / new line |
| ↑ ↓, then Tab or Return | Choose a suggestion, then edit or run it |
| ⌘D | Show changes, decisions, output and run controls |
| Esc | Close and return to the previous app |

The menu bar lists tasks that need input, are running, or finished recently. Closing the panel, the tab or Chrome does not stop a run.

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

Requires [Bun](https://bun.sh) 1.2+, Chrome (or Chromium/Brave/Arc/Edge), and `pi` on your `PATH`.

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

Optional `~/.clip/config.json` lets you set your default harness, add custom commands, or point **clip** at your repo directories. Restart the daemon after changing it.

```json
{
  "defaultHarness": "pi",
  "harnesses": [{ "id": "pi", "command": "/custom/path/to/pi" }],
  "runMode": "background",
  "repoRoots": ["~/workspace", "~/Desktop"],
  "repoOverrides": {
    "acme/web-app": "~/workspace/web-app"
  }
}
```

Set `runMode` to `"terminal"` if you rely on `pi` extensions that need a real terminal. Background tasks then run in one that **Open Terminal** or `clip attach <run-id>` can join. Clip cannot detect questions in this mode, and the task finishes when `pi` exits.

## Data and troubleshooting

Everything is stored in `~/.clip`: `clip.db` holds tasks, runs, captured page text and the search index, and `artifacts/*/memory.md` holds decisions you can edit. Delete the folder to remove it all. `pi` keeps its own session files.

- **The shortcut does nothing:** another app may own it. Clip's Settings shows conflicts and lets you change it.
- **"Allow Clip to control Chrome":** enable it under Privacy & Security → Automation.
- **`pi` was not found:** set its full path in `config.json` as shown above.
- **Address and title only:** check that page sharing is on and the site is allowed.
- **"Outcome unknown":** Clip restarted during a run, or `pi` stopped before confirming your prompt. Check what it finished before asking again; nothing is repeated automatically.
- **Clip asks which work to continue:** the page has earlier tasks and Clip cannot tell which Chrome profile they belong to. It asks once, then remembers.
- **Daemon log:** `~/.clip/daemon.log`

## Development

```sh
bun install
bun run typecheck
bun run test
bash packages/macos/build.sh   # development app in packages/macos/.build
bun run package:mac            # disk image, extension zip and checksums in release-assets/
```

`package:mac` signs ad hoc unless `CODESIGN_IDENTITY` (and `NOTARY_PROFILE`, for notarization) is set. It publishes nothing.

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
