# ADR 0005: One Window, Drawn by Clip, over the Agent Client Protocol

## Status

Accepted. Steps 1–5 of the build order are built; a second agent is not. Supersedes ADR 0004. Replaces the `pi --mode rpc` decision in ADR 0003 for the Mac app; the rest of ADR 0003 stands. The Chrome side panel is out of scope and keeps its terminal.

## Context

ADR 0004 put a real harness terminal in a 960×640 overlay with a session rail, because a custom transcript would always lag behind the harness. Using it showed three problems:

- **Two windows for one job.** A small prompt bar turns into a large terminal with its own title bar, rail and buttons.
- **The terminal is the harness's UI, not Clip's.** Clip cannot place a page change, an approval or an earlier session inside it.
- **Every harness costs code.** Clip has about 5,000 lines specific to omp, pi or opencode. Roughly 3,200 of them restrict which model providers each one may use.

The [Agent Client Protocol](https://agentclientprotocol.com) (ACP) removes the reason ADR 0004 gave. An agent sends messages, tool calls, diffs, commands and permission requests as data over stdio, and Clip draws them. One client works for every agent that speaks it.

## Decision

1. **One window.** It opens as a prompt and grows with the conversation. No second window, no session rail.
2. **Clip draws the conversation** from ACP updates.
3. **One ACP client, no per-agent adapters.** An agent is a command in the config, not code.
4. **omp first, and done properly.** It is the only agent the first version supports.
5. **The agent keeps the history. Clip keeps which sessions belong to which page.**
6. **No provider lock.** The agent runs with the user's own configuration and login.

## The window

A page Clip has not worked on yet shows only the prompt:

![A prompt on a pull request](0005/1-new-page.svg)

After sending, the same window grows downwards. The prompt moves to the bottom:

![A conversation with a tool line, a diff and an approval](0005/2-conversation.svg)

- **Size:** 680 wide, times the text size. A short conversation takes about a third of the screen height; one that needs more takes about 60% and then scrolls, so the window does not move while a reply streams. Once the user resizes it, Clip keeps that size.
- **Look:** solid, light or dark, rounded corners, monospace text from 85% to 160%. This replaces the sharp frosted style of ADR 0004.
- **Buttons:** red hides, yellow shrinks to the prompt, green switches between normal and full height.
- **Hiding never stops work.** A notification brings the session back, as today. The shortcut goes back to the conversation that was open, while it runs and for 30 minutes after.
- **Pinning** (`⌘P`) keeps the window open when another app is in front.
- **Under the title,** one line says what the agent gets of the page (`⌘I` opens the details; when that is only the address and title, the line is an `ⓘ` until opened) and which folder the session works in. For a new session `⌘O` chooses it. Clip offers the folder last chosen for a page from the same place, and never applies it by itself.
- **While a turn runs,** the status line names the step and the time. When it ends, routine steps fold into "N steps" and one line says which files changed and which commands passed or failed. No time estimates: the agent does not know them.
- **Suggested first questions** come from local rules, only when the page has a reason for one, and only fill in the prompt.
- **Keys:** `⏎` send, `⇧⏎` new line, `Esc` hide, `⌘.` stop, `⌘N` new session, `⌘K` sessions, `⌘P` pin, `⌘I` what Clip read, `⌘O` folder, `⌘+` `⌘−` `⌘0` text size, `⌘1` and `⌘2` allow once or reject a risky command. Plain `⏎` never approves anything; in the field on a command's card it rejects the command and sends what to do instead.

Clip draws eight things: your message, the reply, a tool line, a diff, command output, an approval (of a risky command or a draft), a question and the status line. Anything it does not know becomes a plain tool line. Reads and searches are one line, diffs longer than about 20 lines start collapsed, and command output shows its last lines.

**Open in Terminal** is the way out for everything else, such as the agent's own settings screens. It opens the user's terminal app on the same session. Clip does not embed a terminal in this window.

## Sessions on a page

A page can have several sessions. Returning to it shows them under the prompt, latest first.

On a pull request, with what changed since the last visit:

![Earlier sessions on a pull request](0005/3-sessions-pull-request.svg)

On a Notion page, a session about one passage carries its heading. The list covers the whole page:

![Earlier sessions on a Notion page](0005/4-sessions-notion.svg)

On a Jira ticket, a session that waits for an answer comes first:

![Earlier sessions on a Jira ticket](0005/5-sessions-jira.svg)

Inside a conversation, `⌘K` shows the same list, plus sessions on other pages that are running or waiting:

![The sessions menu](0005/6-session-menu.svg)

### Rules

| Situation | What happens |
|---|---|
| New page | Only the prompt. Sending starts a session. |
| Page with sessions | The latest is selected. `⏎` with text continues it, `⏎` without text opens it. The prompt always names the session it will go to. |
| `⌘N` | The next message starts a new session. The others stay in the list. |
| A session is running or waiting for an answer | It comes first and is selected, so `⏎` opens it. A notification opens it directly. |
| Another session on this page is running | Reading older ones works. Sending to one is refused with "Another session on this page is still running", because they share one folder. |
| Sessions on different pages | Run at the same time. |
| The folder or worktree is gone | The session can be read if the agent still has it, but not continued. Clip offers a new one. |
| `clip revoke` on a page | Its sessions leave the list, and so does every session that saw that page. |

A session's title is the first line of its first message. More than five sessions on a page collapse behind "Show all".

### What is stored where

```mermaid
flowchart LR
    page[Page<br/>PR, ticket, doc] --> task[Task<br/>page or passage]
    task --> link[Session link<br/>in clip.db]
    link -->|session ID + folder| history[(Full history<br/>kept by the agent)]
    task --> memory[Decisions and memory]
```

Clip adds one table. Each row links a session to a task: session ID, agent, folder, title, status, first and last activity, turn count, and the sources the session has seen. It holds no messages.

Opening an old session calls `session/load`, and the agent replays the conversation. Turns made in the terminal are included, because both use the same history.

`session/list` cannot replace the table. It lists by folder, and two issues in one repository share a folder. Clip uses it only to check that a session still exists.

Tasks that already have an omp session from the current overlay show it as "Earlier session", without a turn count.

## The agent

```mermaid
flowchart LR
    window[Clip window] <-->|socket| daemon[Clip daemon]
    daemon <-->|ACP over stdio| omp[omp acp]
    daemon --- db[(clip.db)]
    omp --- files[(omp sessions)]
```

- **Library:** [`@agentclientprotocol/sdk`](https://www.npmjs.com/package/@agentclientprotocol/sdk) (Apache-2.0), used as a client in the daemon.
- **One process per open session.** The `clip` command inside a session reads its task from environment variables, so sessions cannot share a process. An idle process stops after two minutes and is loaded again when needed.
- **Page context:** sent as an embedded resource with the first message, and again only when the page has changed. Today every run repeats it.
- **Folder:** a PR session runs in the PR's worktree, prepared the same way as for the terminal. Other pages use the matched checkout or their workspace folder.
- **Approvals:** over ACP, omp asks before every shell command and before deleting or moving files, unless the user's own settings allow them (`tools.approvalMode: yolo`, or an `allow` rule). Ordinary edits do not ask. People approve almost every such prompt unread, so the daemon answers them and only the risky ones become a card:
  - **Allowed at once:** every ordinary command, always for this call only. After "always allow" omp would stop asking.
  - **Refused:** a push that `clip draft push` would send just as asked (the daemon looks at the work tree to tell), and a comment or reply on the session's pull request, so that the agent uses `clip draft`. The tool line says why.
  - **Asked:**
    - a push that `clip draft` cannot send
    - anything a `gh`, `jira` or `acli` command does that is not clearly a read, and a `curl`, `wget` or httpie request that writes to another host
    - the same for `kubectl`, `helm`, `terraform`, `tofu`, `pulumi`, `aws`, `gcloud`, `az`, `fly`, `vercel` and `wrangler`, and a `docker` or `podman` push
    - a command over `ssh`, and files sent with `scp` or `rsync`
    - publishing a package, `sudo`
    - discarding work with git
    - `rm`, `find -delete` and `rsync --delete` outside the session's folder, except single files in the temporary folder, and any path there that omp's delete, move and edit tools name, with links followed
    - what omp itself treats as critical, and whatever the user's approval settings make omp ask

  Each service tool has one table entry that names what only reads, so an action Clip does not know asks. These rules are Clip's, in `packages/daemon/src/permission.ts`. They read the command as text: a guard against accidents, not a sandbox. Passing `yolo` to omp was rejected, because it also switches off omp's own checks and would let a push through unseen. Pushes and GitHub replies still go through `clip draft`, and the window shows each draft as an approval card. The text of a reply can be edited there. A push shows its commits and diff, sends only the drafted commit, never by force, and is refused when the remote branch has moved.

### Other agents

| Agent | ACP support | Status in Clip |
|---|---|---|
| omp | Built in: `omp acp` | First version |
| Claude Code | [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) adapter | Later, untested |
| Codex | [codex-acp](https://github.com/agentclientprotocol/codex-acp) adapter | Later, untested |
| pi | [pi-acp](https://github.com/svkozak/pi-acp), a community adapter that calls itself MVP-style | Later, untested |
| opencode | Built in: `opencode acp` | Later, untested |

Adding one means a config entry and a pass through the checks below. If an agent needs its own code in Clip, that is a reason not to add it yet.

### No provider lock

`approvedProviders` was a default, not a requirement. The new window does not read it. Page content therefore goes to whichever provider the user has set up in omp, and the README and release notes must say so.

## What was checked

With omp 19.8.14, an isolated home folder and a fake local model:

- A new session was ready 0.4 s after starting the process.
- An edit arrived as a diff with the file path and the old and new text.
- A command with `rm` raised a permission request with "Allow once", "Always allow" and "Reject".
- With omp 19.8.16, a request before a shell command offers "allow once", "allow always", "reject once" and "reject always" whether the command is ordinary or critical, and whether or not the user's own rules would ask. A request for another tool that comes from the user's approval settings has no "reject always". So Clip treats a request without it as one the user wants to see, and finds critical commands itself.
- After that process was killed, a second one listed the session and replayed its message, edit, command and reply in 0.4 s from start.

Not checked yet:

- Loading long sessions, and a real model.
- Opening the same session in a terminal while Clip has it open.
- Sending a message while the agent works. ACP has no standard for it; omp advertises its own extension. Without it, Clip holds the message until the turn ends.
- Questions with several fields.
- Any agent other than omp.

## Build order

Each step ends with something to try. Stop after step 2 if the window does not feel right; the current overlay still works until step 5.

1. **ACP client in the daemon.** Start, prompt, stop, approve, load. *Done when* a test drives a scripted ACP agent through all five, and a real omp session survives a daemon restart.
2. **The window, for one new session,** behind a setting that is on in development builds. *Done when* a full PR review, with a long reply and a large diff, is comfortable to read and answer in it. This is the decision point.
3. **Sessions on a page:** the table, the list, `⌘N`, `⌘K` and the rules above. *Done when* a PR, a Notion page and a Jira ticket each show and continue the right sessions after a restart.
4. **Open in Terminal,** notifications for the new window, and revocation.
5. **Switch over.** The new window becomes the only one. Delete the overlay, the rail, the Mac terminal code and the pi RPC adapter. Delete the provider lock once the side panel no longer needs it.
6. **A second agent,** only when omp is solid.

Three existing problems to fix along the way, in `packages/daemon/src/runtime.ts`:

- A new run falls back to `pi` even when another harness was chosen.
- Runs outside the terminal use a PR worktree only if one already exists, and otherwise run in the user's own checkout.
- The page brief is sent again with every run of the same session.

## Consequences

- Clip owns a conversation UI again. The eight elements and Open in Terminal keep that small. New elements need a reason.
- The agent's themes, custom views and slash-command screens do not appear in the window.
- History is only as durable as the agent's own files. If omp deletes a session, Clip can show its title but not its messages.
- Clip depends on a protocol it does not control. Version 1 is the target, and the SDK is pinned.
- pi and opencode users lose the Mac window at step 5 until their agent passes the checks. The side panel still supports them.
