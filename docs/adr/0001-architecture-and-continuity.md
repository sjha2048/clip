# ADR 0001: Architecture and Artifact-Bound Continuity

## Status

Accepted

## Requirement R1: Artifact-Bound Continuity

Context belongs to the web artifact (a PR, Jira ticket, Notion doc, or CI run), not to a chat thread or terminal tab. Returning to an artifact on any tab, after closing the side panel, restarting Chrome, or days later, restores both the live harness session (if running) and the artifact's distilled state (`memory.md` plus what changed since the last visit) with zero manual session picking, resuming, or re-explaining.

Two durability layers satisfy R1:

1. **Short-term durability (live PTY):** the local daemon owns every PTY session, so closing the side panel or restarting Chrome detaches the UI without stopping the harness. Reopening replays serialized terminal state (`@xterm/headless` + `@xterm/addon-serialize`) and reattaches live I/O.
2. **Long-term continuity (disk state):** the default harness (`pi --session-id clip-<key>`) persists session transcripts across daemon/machine restarts, while `~/.clip/artifacts/<sessionId>/` stores plain, editable `memory.md`, `state.json`, and a deterministic `delta.md` computed on revisit without a model call.

## System Architecture

```
Chrome Side Panel (WXT MV3 + xterm.js)
  <-- Chrome Native Messaging (4-byte LE framed JSON) -->
Native Host Shim (packages/daemon/src/host.ts)
  <-- Unix Domain Socket NDJSON (~/.clip/daemon.sock) -->
Local Daemon (packages/daemon/src/daemon.ts)
  --> Bun PTY + @xterm/headless screen serializer
  --> Harness CLI (pi / fx / omp / claude / codex / shell)
  --> Local checkout matcher (.git/config + ~/.ssh/config aliases)
  --> Artifact context/memory/workstream files (~/.clip/)
```

## Key Decisions

- **Chrome Native Messaging over localhost HTTP/WS:** avoids opening a local TCP port and authenticates the extension by fixed ID (`manifest.json` public `key`).
- **Real PTY instead of per-harness API adapters:** any interactive CLI harness works with full fidelity out of the box.
- **CLI (`clip`) + context files instead of MCP tools:** zero idle context-window bloat; harnesses read `$CLIP_CONTEXT_FILE`, `$CLIP_MEMORY_FILE`, and `$CLIP_DELTA_FILE` on demand (with `--append-system-prompt {promptFile}` wired for `pi` and `omp`).
- **Plain markdown memory + deterministic delta:** editable, greppable files under `~/.clip/artifacts/` and `~/.clip/workstreams/`, avoiding opaque memory stores.

## Development Checks

```sh
bun run typecheck
bun test
bun run build:ext
```
