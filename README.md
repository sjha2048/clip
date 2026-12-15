```text
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⢠⣼⣿⡟⠛⢻⣧⡄⠀⢸⣿⡇⠀⠀⠀⠀⢠⣤⡄⠀⠀⢸⣿⡟⠛⠛⢻⣧⡄⠀      Local coding agent in Chrome's side panel.
  ⠀⣾⣿⠁⠀⠀⠀⠀⠀⠀⠀⣾⣿⠁⠀⠀⠀⠀⣾⣿⠁⠀⠀⣾⣿⠁⠀⠀⠀⣾⣿⠁
  ⢠⣿⡟⠀⠀⠀⠀⠀⠀⠀⢠⣿⡟⠀⠀⠀⠀⢠⣿⡟⠀⠀⢠⣿⣿⣤⣤⣤⡟⠛⠀⠀      bun add -g @sjha2048/clip-daemon && clip install-host
  ⠀⠘⣻⣿⣧⣤⣼⠟⠃⠀⠘⣻⣧⣤⠄⠀⠀⣸⣿⠇⠀⠀⣸⣿⠇⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀      Bound to your active PR, ticket, or doc. Runs locally with pi.
```

# clip

Stop copying PR diffs, review comments, Jira tickets, and Notion specs back and forth between Chrome and your terminal. **clip** puts your local `pi` harness in Chrome's side panel, attached directly to the page in front of you and backed by your local checkouts.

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
- **Runs locally with `pi`.** Everything runs on your machine with your existing logins, keys, and skills. No hosted proxy, no third-party account.

## Supported surfaces

Built-in artifact binding for:
- **GitHub** (pull requests, issues, Actions runs, repositories, including GitHub Enterprise)
- **Notion** (`notion.so`, `app.notion.com`, `*.notion.site`)
- **Jira & Confluence** (`*.atlassian.net`)
- **Slack** channels and threads
- **Figma** files and selected nodes
- **Any web page** (falls back to clean URL-scoped sessions)

## Quick start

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

Pin **clip** in your toolbar and click it on any GitHub PR, Notion doc, or Jira ticket.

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

Optional `~/.clip/config.json` lets you set your default harness, add custom commands, or point **clip** at your repo directories:

```json
{
  "defaultHarness": "pi",
  "repoRoots": ["~/workspace", "~/Desktop"],
  "repoOverrides": {
    "acme/web-app": "~/workspace/web-app"
  }
}
```

## Roadmap

- **Notion author loop:** draft and approve Notion suggested edits and comment replies directly from the approval bar.
- **CI failure loop:** jump straight from a failing GitHub Actions check into a local fix.
- **Attention badge:** see which open PR or ticket has an agent waiting on you.

Design decisions and architecture notes live in [docs/adr/](docs/adr/).
