<table>
  <tr>
    <td valign="middle" align="center" width="96">
      <img src="docs/assets/logo.svg" alt="Clip logo" width="76" height="76" />
    </td>
    <td valign="middle">
<pre>  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⢠⣼⣿⡟⠛⢻⣧⡄⠀⢸⣿⡇⠀⠀⠀⠀⢠⣤⡄⠀⠀⢸⣿⡟⠛⠛⢻⣧⡄⠀      Your coding agent, on the page you're looking at.
  ⠀⣾⣿⠁⠀⠀⠀⠀⠀⠀⠀⣾⣿⠁⠀⠀⠀⠀⣾⣿⠁⠀⠀⣾⣿⠁⠀⠀⠀⣾⣿⠁
  ⢠⣿⡟⠀⠀⠀⠀⠀⠀⠀⢠⣿⡟⠀⠀⠀⠀⢠⣿⡟⠀⠀⢠⣿⣿⣤⣤⣤⡟⠛⠀⠀      omp (default) · pi · opencode
  ⠀⠘⣻⣿⣧⣤⣼⠟⠃⠀⠘⣻⣧⣤⠄⠀⠀⣸⣿⠇⠀⠀⣸⣿⠇⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀      Bound to your active PR, ticket, or doc. Runs locally.</pre>
    </td>
  </tr>
</table>

# clip

Stop copying PR diffs, review comments, Jira tickets, and Notion specs back and forth between Chrome and your terminal. **clip** connects a coding agent on your Mac to the page in front of you, backed by your local git checkouts.

Use it two ways, with shared memory and workstreams:

- **Mac app:** press **⌥Space** on any page and ask. One window opens, runs **`omp`**, and shows its replies, diffs and commands. Commands run without asking; risky ones ask first. Hide it anytime: the work goes on, and macOS notifies you when it finishes or needs an answer.
- **Chrome side panel:** a full terminal running **`omp`**, **`pi`** or **`opencode`**, attached to the active tab.

**Install the Mac app** (Apple Silicon, macOS 14 or later):

```sh
curl -fsSL https://useclip.straystream.com/install.sh | bash
```

Run it again to update. See [Mac app](#mac-app) for what it does, the `.dmg` download and first steps.

<p align="center">
  <a href="https://useclip.straystream.com"><img src="docs/assets/clip-review.webp" alt="The Clip window over a pull request: a one-line review request, then omp’s findings with file and line" width="712" /></a>
  <br />
  <sub>Press <code>⌥Space</code> on a pull request, type a prompt, and <code>omp</code> works in a worktree of that branch.</sub>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/window-sessions.webp" alt="The Clip window listing the earlier sessions of a pull request and three new commits" width="420" />
      <br />
      <sub><b>Come back later:</b> see what changed and continue any session on the page.</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/window-menu.webp" alt="The sessions menu in the Clip window, with sessions on this page and on other pages" width="420" />
      <br />
      <sub><b>Keep sessions running:</b> work on another page, then switch back with <code>⌘K</code>.</sub>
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

- **Zero session management.** Sessions belong to the PR, ticket, or doc, not to a terminal tab. Hide Clip, restart your Mac, or come back to a PR three days later and pick up right where you left off.
- **Opens in the right repo.** Visit a GitHub PR, issue, or CI run and **clip** matches it to your local git checkout automatically. Working on a Notion TDD or Jira ticket? Pin a repo in one click.
- **Live page context, no copy-paste.** Highlight lines in a diff or switch tabs and the agent immediately sees the active URL, visible page content, and your selection.
- **Remembers across visits.** Every page keeps a plain, editable `memory.md` (decisions, dismissed review findings, open questions) and a summary of what changed on the page since you last opened it. Mac sessions get the same saved memory, workstream siblings, and confirmed decisions, and can save new ones with `clip memory add`; a new decision is saved once you confirm it in the window.
- **Workstreams across tabs.** Link a Notion design doc, a Jira ticket, and multiple PRs across repos into one workstream so every tab knows about its siblings.
- **PR author loop with approval gates.** Open **Threads** on any GitHub PR to see unresolved review comments, click **Address** to spin up a throwaway `git worktree` (leaving your primary checkout untouched), and approve drafted pushes and thread replies in the side panel before anything hits GitHub. Mac sessions on a PR run in a worktree of it too, and you approve their drafts in the window.
- **Uses your own agent.** Clip runs the agent installed on your Mac, with the logins you already have. It has no account, API key, or model of its own.
- **No hidden model calls.** Opening Clip, switching tabs, detecting changes and search all run on local rules.

## Supported surfaces

Built-in artifact binding for:
- **GitHub** (pull requests, issues, Actions runs, repositories, including GitHub Enterprise)
- **Notion** (`notion.so`, `app.notion.com`, `*.notion.site`)
- **Jira & Confluence** (`*.atlassian.net`)
- **Slack** channels and threads
- **Figma** files and selected nodes
- **Any web page** (falls back to clean URL-scoped sessions)

## Mac app

Requires an Apple Silicon Mac with macOS 14 or later, and `omp`, installed and logged in. Bun is not needed. `pi` and `opencode` work in the [Chrome side panel](#chrome-side-panel) only.

```sh
curl -fsSL https://useclip.straystream.com/install.sh | bash
```

This downloads the latest release, checks it against the published checksum, puts **Clip** in Applications and opens it. Run it again to update; if Clip is running, it asks before quitting it, because that ends open agent sessions. It never uses `sudo`. [Read the script](docs/install.sh).

You can also download `Clip-<version>-arm64.dmg` from [GitHub Releases](https://github.com/sjha2048/clip/releases) and drag **Clip** into Applications. macOS blocks that copy the first time because Clip is not notarized; allow it under System Settings → Privacy & Security.

1. Clip lives in the menu bar. On any page, press **⌥Space** (configurable in Settings). macOS asks once per browser for permission to read the active tab's address and title.
   - **New page:** type a prompt and press Return. The window grows into the conversation.
   - **Page with earlier sessions:** they are listed under the prompt, with what changed on the page since your last visit. Type to continue the selected one, or press **⌘N** for a new one.
   - **Hide it anytime:** press **⌥Space** or **Esc**, or click outside. The work goes on, and a notification brings you back when a session finishes or needs an answer.
2. Optional: to include selections and page content, install the Chrome extension, set up Chrome in Clip's Settings, turn on **Share pages with the Clip app** in the extension's side panel, and click **Allow on this site** for each site you want.

| Key / Control | Action |
|---|---|
| `⌥Space` | Show or hide Clip from anywhere (configurable in Settings) |
| `Return` / `Shift+Return` | Send, or open the selected session / new line |
| `↑` / `↓` | Choose a session in the list |
| `⌘1` / `⌘2` | Allow once or reject a risky command |
| `⌘.` | Stop the current turn |
| `⌘N` | New session on this page |
| `⌘K` | Sessions on this page, and running ones on other pages |
| `⌘T` | Open the session in your terminal app |
| `Esc` / `⌘W` / click outside | Hide; the work goes on |

A message you send while the agent is working is held until its turn ends.

A pull request opens in its own worktree, and an issue, Actions run or repository in the matching checkout under `repoRoots`. Every other page (Jira, Docs, Slack, web) gets a folder of its own in `~/.clip/workspaces/`.

### Where page content goes

The window runs `omp` with your own settings and login, so **page content goes to whichever model provider you set up in `omp`**. Clip's list of approved providers applies only to the Chrome side panel.

### What Clip can read

| Setup | What reaches a task |
|---|---|
| Mac app only | Page address and title |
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

Clip tells the agent when a capture is partial, and does not treat unseen content as deleted.

`clip revoke <page-url>` stops Clip from using a page. Its saved text is deleted, and decisions based on it are left out of every later task and search in all Chrome profiles. Sessions that had seen it close and leave the list, and so does its side panel terminal. `clip restore <page-url>` allows the page and those decisions again. Your `memory.md` files are never changed by this, and content already sent to your model provider cannot be recalled.

### Approvals

In the Mac window, commands run without asking. Before a risky one, a card shows the command and why, with **Allow once** and **Reject**:

- a push that a draft cannot send: by force, deleting a branch, tags or to another remote
- posting or changing something on GitHub: `gh pr create`, `merge`, `close` or `review`, releases, deleting a repository, a comment elsewhere, or a write with `gh api`
- publishing a package with `npm`, `pnpm`, `yarn`, `bun` or `cargo`
- `sudo`
- discarding work with `git reset --hard` or `git clean -f`
- deleting folders outside the session's folder with `rm -r`
- what `omp` marks as dangerous, such as `rm -rf /`, a download piped to a shell or a shutdown

Two things are refused, so that the agent drafts them instead: a plain `git push`, and a comment or reply on the session's own pull request.

Pushes, GitHub replies and comments that the agent drafted with `clip draft` are sent only when you approve them, in the window or side panel of the page they were drafted on. The Mac window shows them one at a time, as a card with the full text. A push sends the commit that was drafted, not later ones. Clip cannot post to Slack, Jira, Notion or Confluence, so those stay text for you to copy.

Your `omp` settings matter here:

- If you allow commands yourself (`tools.approvalMode: yolo`, or an `allow` rule for `bash`), `omp` does not ask Clip, and nothing above is checked.
- Clip cannot see that your settings want you asked about a shell command (a `prompt` rule, a restricted folder or a stricter `tools.approvalMode`). Such a command runs unless it is listed above.
- What your settings ask about other tools still reaches you, as a card or a question.

This guards against accidents. It is not a sandbox: Clip reads the text of a command, so a script, code run by another of `omp`'s tools, or an agent with its own credentials can do the same things unseen. Do not rely on it for work you do not trust.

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
clip draft push                                # queue a git push for your approval
clip draft reply --comment-id 123 --resolve --body "Fixed in abc1234."
```

## Configuration

Set the side panel's harness and the repo roots in **Clip Settings** (menu bar -> Settings…) or directly in `~/.clip/config.json`:

```json
{
  "harness": "omp",
  "harnessArgs": [],
  "repoRoots": ["~/Desktop", "~/code", "~/work"],
  "repoOverrides": {
    "acme/web-app": "~/work/web-app"
  }
}
```

- `harness`: what the Chrome side panel runs: `"omp"` (default), `"pi"`, or `"opencode"`.
- `harnessArgs`: optional extra arguments for that harness. It must be on your `PATH`; a custom command is refused.
- `agents`: only if the Mac window cannot find `omp`: `{ "omp": { "command": "/path/to/omp", "args": ["acp"], "resume": ["--resume", "{sessionId}"] } }`.
- `repoRoots`: local directories scanned (via git origin remote) when binding GitHub PR/Issue URLs to a checkout.
- `allowedExtensions`: names or paths of global harness extensions the side panel may load. Empty by default, so no global extensions load until listed.

## Data and troubleshooting

Clip's data is in `~/.clip`: `clip.db` holds tasks, the search index and which sessions belong to which page, and `artifacts/*/memory.md` holds decisions you can edit. Delete `~/.clip` to remove it all. The conversations themselves are kept by the agent (`omp`, `pi`, `opencode`) in its own session files.

- **The shortcut does nothing:** another app may own it. Clip's Settings shows conflicts and lets you change it.
- **"Allow Clip to control Chrome":** enable it under Privacy & Security → Automation.
- **"Agent command not found: omp":** install it, or set its path under `agents` in `~/.clip/config.json`. The side panel needs its harness on your `PATH`.
- **Address and title only:** check that page sharing is on and the site is allowed.
- **"Clip restarted while this was running":** check what the agent finished before asking again; nothing is repeated automatically.
- **An old session cannot be opened:** `omp` cannot load a session whose folder or worktree is gone. Start a new one with **⌘N**.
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

`bun run dev` builds the dev app and watches the checkout. It looks and behaves like Clip, keeps its own state in `~/.clip-dev`, and runs the daemon from this checkout without installing anything to Applications. If the release Clip is running, it quits only the app process so ⌥Space is free, and reopens it when you exit. Edits to the Swift app, `Info.plist` or `build.sh` rebuild and relaunch on success; daemon and shared-source changes restart the dev daemon when no session is running, or stay pending until you press `r`. Press `q` or Ctrl-C to stop. Only one `bun run dev` can run at a time.

`package:mac` signs ad hoc unless `CODESIGN_IDENTITY` (and `NOTARY_PROFILE`, for notarization) is set. It publishes nothing.

Releases are cut from an Apple Silicon Mac with `gh` logged in. `release` builds the disk image on your machine before pushing the version tag, then uploads it to the GitHub release; GitHub Actions adds the extension zips. `release:mac` rebuilds the disk image and uploads it again for the current version's tag, for example after a failed upload.

`release` also deploys the site at the end, which needs a Cloudflare login (`bunx wrangler login`). Pushing does not deploy it, so run `deploy:site` after changing `docs/` between releases.

### Source verification

Fixture tests cover identity, change detection and restart. Reading the live sites depends on their page structure and has not been verified yet.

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
