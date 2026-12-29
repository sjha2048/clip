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
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀      For Jira, Notion, Slack, pull requests, any page. Runs locally.</pre>
    </td>
  </tr>
</table>

# clip

**clip** runs your coding agent on the page in front of you: a Jira ticket, a Notion doc, a Slack thread, a pull request, or any page. Press **⌥Space**, ask, hide the window, and come back later. Sessions are small and disposable, and Clip keeps each one with its page, so there is nothing to manage.

Use it two ways, with the same saved page memory:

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
  <sub>Press <code>⌥Space</code> on any page and type a prompt. Here, on a pull request, <code>omp</code> works in a worktree of that branch.</sub>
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

## Why clip

- **Press, ask, hide, come back.** Press **⌥Space** on any page and ask. Hide the window while the agent works; macOS notifies you when it finishes or needs an answer. Come back later and the session is still on that page.
- **Nothing to manage.** Sessions belong to the page, not to a terminal tab. Start a new one when you need it, or pick up an earlier one days later. There is no project to open first.
- **Opens where the work is.** Pages open in a folder of their own, or in the right checkout: a GitHub pull request gets its own worktree, and issues, Actions runs and repositories use the matching checkout under `repoRoots`. For a Jira ticket, a Notion doc or any other page, choose the repository in the window (**⌘O**), or pin one in the Chrome side panel.
- **Uses the page you are on.** Clip reads the active tab's address and title. With the Chrome extension set up and the site allowed, it also takes your selection and visible page text, so you do not copy them by hand.
- **Remembers across visits.** Every page keeps a plain, editable `memory.md` (decisions, dismissed review findings, open questions), and when Clip can read the page, what changed since your last visit. Mac sessions get the same saved memory and confirmed decisions; a new decision is saved once you confirm it in the window.
- **Uses your own agent.** Clip runs the agent installed on your Mac, with the logins you already have. It has no account, API key, or model of its own.
- **No hidden model calls.** Opening Clip, switching tabs, detecting changes and search all run on local rules.

## Supported surfaces

Built-in artifact binding for:
- **Notion** (`notion.so`, `app.notion.com`, `*.notion.site`)
- **Jira & Confluence** (`*.atlassian.net`)
- **Slack** channels and threads
- **Figma** files and selected nodes
- **GitHub** (pull requests, issues, Actions runs, repositories, including GitHub Enterprise)
- **Any other web page** (falls back to clean URL-scoped sessions)

Page text and your selection need the Chrome extension and permission for the site. Outside GitHub, Clip does less: it cannot post to Slack, Jira, Notion or Confluence, so those replies and comments stay text for you to copy. On GitHub, Clip can open a PR worktree and send pushes, comments and replies after you approve them.

## Mac app

Requires an Apple Silicon Mac with macOS 14 or later, and `omp`, installed and logged in. Bun is not needed. `pi` and `opencode` work in the [Chrome side panel](#chrome-side-panel) only.

```sh
curl -fsSL https://useclip.straystream.com/install.sh | bash
```

This downloads the latest release, checks it against the published checksum, puts **Clip** in Applications and opens it. Run it again to update; if Clip is running, it asks before quitting it, because that ends open agent sessions. It never uses `sudo`. [Read the script](docs/install.sh).

You can also download `Clip-<version>-arm64.dmg` from [GitHub Releases](https://github.com/sjha2048/clip/releases) and drag **Clip** into Applications. macOS blocks that copy the first time because Clip is not notarized; allow it under System Settings → Privacy & Security.

1. The first launch checks that `omp` works, that the shortcut reaches Clip, and whether Clip can read page text. **Set Up Clip…** in the menu bar shows it again.
2. Clip lives in the menu bar. On any page, press **⌥Space** (configurable in Settings). macOS asks once per browser for permission to read the active tab's address and title.
   - **New page:** type a prompt and press Return. The window grows into the conversation. A line at the top says what the agent gets of the page, and which folder it works in.
   - **Suggested first questions** appear only when the page gives a reason, such as failed checks, open review comments or acceptance criteria. Choosing one fills in the prompt; you still press Return.
   - **Page with earlier sessions:** they are listed under the prompt, with what changed on the page since your last visit. Type to continue the selected one, or press **⌘N** for a new one.
   - **Hide it anytime:** press **⌥Space** or **Esc**, or click outside. The work goes on, and a notification brings you back when a session finishes or needs an answer. Within half an hour, or while it is still running, Clip reopens on that session.
   - **Keep it in view:** pin the window with **⌘P**, and it stays open while you work in other apps.
3. Optional: to include selections and page content, install the Chrome extension, set up Chrome in Clip's Settings, turn on **Share pages with the Clip app** in the extension's side panel, and click **Allow on this site** for each site you want.

| Key / Control | Action |
|---|---|
| `⌥Space` | Show or hide Clip from anywhere (configurable in Settings) |
| `Return` / `Shift+Return` | Send, or open the selected session / new line |
| `↑` / `↓` | Choose a session in the list. In an empty prompt, `↑` takes back a message that waits for the turn to end |
| `⌘1` / `⌘2` | Allow once or reject a risky command |
| `⌘1`…`⌘3` | On the start screen, use a suggested question |
| `⌘.` | Stop the current turn |
| `⌘N` | New session on this page |
| `⌘K` | Sessions on this page, and running ones on other pages |
| `⌘P` | Pin the window, so that it stays open when you click elsewhere |
| `⌘I` | What Clip read from the page |
| `⌘O` | Choose the repository for a new session |
| `⌘+` / `⌘−` / `⌘0` | Larger, smaller or normal text |
| `⌘T` | Open the session in your terminal app |
| `Esc` / `⌘W` / click outside | Hide; the work goes on |

A message you send while the agent is working is held until its turn ends. Until then you can take it back. Unsent text stays, also after you quit Clip.

**When a command needs your answer,** you can allow it once, reject it, or type what to do instead. A reply or comment can be edited before it is posted. A push shows its commits and diff first, and is refused if the branch has moved since.

**In Settings** you can also turn on opening Clip with a double tap of Shift, off by default because it takes about half a second, a sound when a session finishes, and light, dark or system appearance. Clip works with VoiceOver.

A pull request opens in its own worktree, and an issue, Actions run or repository in the matching checkout under `repoRoots`. Every other page (Jira, Docs, Slack, web) gets a folder of its own in `~/.clip/workspaces/`.

### Where page content goes

The window runs `omp` with your own settings and login, so **page content goes to whichever model provider you set up in `omp`**. Clip's list of approved providers applies only to the Chrome side panel.

### What Clip can read

| Setup | What reaches a task |
|---|---|
| Mac app only | Page address and title |
| Page sharing on, site not allowed | Page address and title |
| Page sharing on, site allowed | Selection, visible text and the fields below, captured when you invoke Clip or open the side panel |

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

- a push that a draft cannot send: by force, deleting a branch, tags, another remote, repository or commit than the one checked out, or with changes still uncommitted
- anything on GitHub that is not clearly a read, such as `gh issue create`, `gh pr merge`, `gh workflow run`, `gh secret set`, a comment elsewhere or a write with `gh api`
- a change on Jira or Atlassian with `jira` or `acli`
- a `curl`, `wget` or `httpie` request that writes to a server other than this Mac
- a change outside this Mac with `kubectl`, `helm`, `terraform`, `tofu`, `pulumi`, `aws`, `gcloud`, `az`, `fly`, `vercel` or `wrangler`, or a `docker` or `podman` push; reads and dry runs do not ask
- a command run on another computer with `ssh`, or files sent to one with `scp` or `rsync`
- publishing a package with `npm`, `pnpm`, `yarn`, `bun` or `cargo`
- `sudo`
- discarding work: `git reset --hard`, `git clean -f`, `git checkout -- <file>`, `git restore`, `git stash drop`, `git branch -D` and the like
- deleting outside the session's folder with `rm -r`, `find -delete` or `rsync --delete`, and anything `omp`'s own delete, move and edit tools do out there
- what `omp` marks as dangerous, such as `rm -rf /`, a download piped to a shell or a shutdown

Two things are refused, so that the agent drafts them instead: a `git push` that `clip draft push` would send just as asked, and a comment or reply on the session's own pull request.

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

## PR author loop and workstreams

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

**PR author loop.** Open **Threads** on any GitHub PR to see unresolved review comments, click **Address** to spin up a throwaway `git worktree` (leaving your primary checkout untouched), and approve drafted pushes and thread replies in the side panel before anything hits GitHub. Mac sessions on a PR run in a worktree of it too, and you approve their drafts in the window.

**Workstreams.** Link a Notion design doc, a Jira ticket, and multiple PRs across repos into one workstream so every tab knows about its siblings. Mac sessions on a linked page know them too.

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

- **The shortcut does nothing:** another app may already use it, often ChatGPT or Raycast, and macOS does not tell Clip. Click the Clip menu bar icon, choose **Set Up Clip…** and press the shortcut to see if it arrives. If not, pick a different one.
- **"Allow Clip to control Chrome":** enable it under Privacy & Security → Automation.
- **"Clip can't find omp":** install it, or set its path under `agents` in `~/.clip/config.json`. Your message stays in the prompt. The side panel needs its harness on your `PATH`.
- **Address and title only:** set up Chrome in Clip's Settings, turn on **Share pages with the Clip app** in the extension's side panel, and click **Allow on this site** for the site.
- **"Clip restarted while this was running":** check what the agent finished before asking again; nothing is repeated automatically.
- **An old session cannot be opened:** `omp` cannot load a session whose folder or worktree is gone. Start a new one with **⌘N**.
- **Clip asks which work to continue:** the page has earlier tasks and Clip cannot tell which Chrome profile they belong to. It asks once, then remembers.
- **Reporting a problem:** choose **Copy Diagnostics…** in the menu bar. It shows what it copies: versions and settings, never page content, messages or log text.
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

Fixture tests cover identity, change detection and restart. Reading the live sites depends on their page structure; the live-site column records when each was last checked.

| Source | Fixture tests | Live site |
|---|---|---|
| Notion | Yes | Verified 2026-12-29 (public *.notion.site pages; off-screen blocks can be missing) |
| Jira | Yes | Verified 2026-12-29 (public *.atlassian.net issue; comment bodies hidden when signed out) |
| Slack | Yes | Not verified 2026-12-29 (needs an account) |
| Confluence | Yes | Verified 2026-12-29 (public *.atlassian.net pages; comments load in the sidebar) |
| GitHub | Yes | Verified 2026-12-29 (pull request, issue, Actions run, repository) |
| Figma | Yes | Not verified 2026-12-29 (needs an account) |
| Other pages | Yes | Verified 2026-12-29 (ordinary article) |

## Roadmap

- **Notion author loop:** draft and approve Notion suggested edits and comment replies directly from the approval bar.
- **CI failure loop:** jump straight from a failing GitHub Actions check into a local fix.

Design decisions and architecture notes live in [docs/adr/](docs/adr/).
