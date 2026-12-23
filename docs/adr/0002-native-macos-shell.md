# ADR 0002: Native macOS Shell in Swift and AppKit

## Status

Accepted

## Context

Clip needs a floating prompt panel that opens from a global shortcut, appears over fullscreen Chrome, takes keystrokes immediately and returns focus to the previous app. GPUI was the preferred framework, with alternatives allowed when a concrete constraint justifies them.

## Decision

The shell in `packages/macos` is Swift and AppKit, compiled with `swiftc` and no third-party packages.

- Most of the shell is macOS integration, not custom drawing: a non-activating `NSPanel`, a Carbon hotkey, `NSStatusItem`, `UNUserNotificationCenter` and AppleScript tab lookup. The system frameworks provide each of these directly.
- GPUI can draw the panel, but the hotkey, menu bar item and notifications would need further crates or Objective-C bindings.
- The build needs only Apple's command line tools.

GPUI was not prototyped or benchmarked, so this is a decision about dependencies and integration work, not a measured performance result.

## Consequences

- The shell is macOS only.
- The shell holds no task state. It speaks the NDJSON protocol in `packages/shared/src/protocol.ts` over the daemon's Unix socket, so replacing it with GPUI would not affect the daemon, the extension or stored data.
