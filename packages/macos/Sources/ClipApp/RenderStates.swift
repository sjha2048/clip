import AppKit

/// `--render-states <dir>`: fills the real views with fixture data and writes each state as a PNG.
/// Nothing is shown, focused, or sent.
@MainActor
struct RenderStates {
    /// Swallows requests, remembering the invocation id so fixture replies can be addressed to it.
    private final class Recorder: DaemonSending {
        var invocationId = ""
        var conversationId = ""
        func send(_ message: ClientMessage, completion: (@MainActor @Sendable (Bool) -> Void)?) {
            if case .invoke(let id, _, _, _) = message { invocationId = id }
            if case .conversationStart(let id, _, _, _) = message { conversationId = id }
            if case .conversationOpen(let id) = message { conversationId = id }
        }
    }

    let directory: URL

    private static func modelStateFixture() -> ModelStateInfo {
        ModelStateInfo(
            approvedProviders: [
                ApprovedProviderInfo(id: "github-copilot"),
                ApprovedProviderInfo(id: "approved-gateway"),
            ],
            harnesses: [HarnessOption(id: "opencode", label: "OpenCode"), HarnessOption(id: "omp", label: "OMP"), HarnessOption(id: "pi", label: "Pi")],
            models: [
                ProviderModelsInfo(provider: "github-copilot", models: ["claude-sonnet-5.5", "claude-haiku-4.5"]),
                ProviderModelsInfo(provider: "approved-gateway", models: ["gateway-model"]),
            ],
            modelsByHarness: nil,
            saved: SavedChoiceInfo(harness: "omp", model: "github-copilot/claude-sonnet-5.5"),
            effective: EffectiveChoiceInfo(harness: "omp", selector: "github-copilot/claude-sonnet-5.5"),
            reason: nil
        )
    }

    private static func task(_ extra: [String: Any] = [:]) -> [String: Any] {
        var task: [String: Any] = ["taskId": "t", "kind": "github-pr", "label": "clip#11", "pendingChanges": [Any]()]
        task.merge(extra) { $1 }
        return task
    }

    /// AppKit draws accent-colored buttons gray in a window without the keyboard, and these windows
    /// never get it. Make them draw as the open panel does. Affects this render process only.
    private static func drawPanelsAsActive() {
        let answer: @convention(block) (AnyObject) -> Bool = { _ in true }
        for name in ["hasKeyAppearance", "_hasKeyAppearance", "_hasActiveAppearance"] {
            class_replaceMethod(ClipPanel.self, NSSelectorFromString(name), imp_implementationWithBlock(answer), "B@:")
        }
    }

    /// Scenes rendered at every text size and appearance to spot clipping and overlap.
    private static let mainScenes: Set<String> = [
        "01-new-page", "04-conversation", "05-long-reply", "07-diff-expanded", "08-command-output",
        "09-approval-long", "10-question", "15-list-pull-request", "18-menu", "20-show-all-open",
        "21-read-only", "26-decision", "29-draft-long", "31-pinned", "33-waiting-elsewhere-list",
        "33-read-partial-open", "35-folder-picker", "31-suggestions-new-page", "32-suggestions-under-sessions",
        "40-voice-hint", "41-voice-getting-ready", "42-voice-listening-empty", "43-voice-listening-mid-draft",
        "44-voice-listening-selection", "45-voice-finishing", "46-voice-download", "47-voice-denied",
    ]

    func run() {
        Self.drawPanelsAsActive()
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            FileHandle.standardError.write(Data("clip: \(error)\n".utf8))
            exit(1)
        }
        let scenes = Self.windowScenes() + Self.listScenes() + Self.returnScenes() + Self.pageScenes()
            + Self.suggestionScenes() + Self.voiceScenes()
        func render(_ selected: [(String, (WindowScene) -> Void)], suffix: String) {
            for (name, fill) in selected {
                let daemon = Recorder()
                let controller = ConversationController(daemon: daemon, draftStore: DraftStore(fileURL: nil))
                controller.offscreen = true
                controller.extensionSetUp = { false }
                controller.now = { Self.listNow }
                controller.fixtureSource = (
                    "Google Chrome", .tab(url: "https://github.com/example/clip/pull/11", title: "Model picker")
                )
                controller.present()
                fill(WindowScene(controller: controller, daemon: daemon))
                write(controller.view, background: .black, margin: 16, "window-\(name)\(suffix)")
            }
        }

        // Settings follows the system; Clip's window follows Theme's chosen appearance.
        Theme.setScale(WindowStyle.defaultScale, persist: false)
        Theme.setAppearance(.system, persist: false)
        for appearance in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance.1)
            let hotKey = HotKeyController(onTap: {}, onPress: {}, onRelease: {})
            let settings = SettingsController(hotKey: hotKey)
            settings.updateModelState(Self.modelStateFixture())
            for (tab, name) in ["general", "browser", "side-panel"].enumerated() {
                write(
                    settings.snapshotView(tab: tab), background: .windowBackgroundColor, margin: 0,
                    "settings-\(name)-\(appearance.0)")
            }
            let diagnostics = DiagnosticsController()
            write(
                diagnostics.snapshotView(Self.diagnosticsFixture()),
                background: .windowBackgroundColor, margin: 0, "diagnostics-\(appearance.0)")
            write(
                settings.snapshotView(finishSound: true), background: .windowBackgroundColor, margin: 0,
                "settings-finish-sound-on-\(appearance.0)")
            let finished = MenuBarBadge(waiting: 0, finishedUnseen: 1, shortcutUnavailable: false)
            write(
                Self.menuBarPreview(finished), background: .windowBackgroundColor, margin: 8,
                "menubar-finished-\(appearance.0)")
            let waitingAndFinished = MenuBarBadge(waiting: 2, finishedUnseen: 1, shortcutUnavailable: false)
            write(
                Self.menuBarPreview(waitingAndFinished), background: .windowBackgroundColor, margin: 8,
                "menubar-finished-waiting-\(appearance.0)")
            for (name, render) in Self.setupScenes() {
                let view = render(SetupController(hotKey: hotKey, settings: settings))
                write(view, background: .windowBackgroundColor, margin: 0, "setup-\(name)-\(appearance.0)")
            }
        }
        NSApp.appearance = nil

        // Every scene at the default size and in dark, then the main scenes at each size and appearance.
        Theme.setScale(WindowStyle.defaultScale, persist: false)
        Theme.setAppearance(.dark, persist: false)
        render(scenes, suffix: "")
        for appearance in [Theme.Appearance.light, .dark] {
            for scale in [CGFloat(0.85), CGFloat(1.0), CGFloat(1.6)] {
                Theme.setScale(scale, persist: false)
                Theme.setAppearance(appearance, persist: false)
                let percent = Int((scale * 100).rounded())
                render(
                    scenes.filter { Self.mainScenes.contains($0.0) },
                    suffix: "-\(percent)-\(appearance.rawValue)")
            }
        }
    }

    // MARK: - Setup

    private static func setupScenes() -> [(String, (SetupController) -> NSView)] {
        func checked(
            _ status: String, providers: [String]? = nil, companion: Bool = false, error: String? = nil
        ) -> SetupController.Agent {
            .checked(SetupCheck(
                command: "omp", status: status, error: error, providers: providers, companion: companion))
        }
        return [
            ("01-checking", { $0.snapshotView(agent: .checking, extensionSetUp: false) }),
            ("02-all-good", {
                $0.snapshotView(
                    agent: checked("ready", providers: ["anthropic", "openai-codex"], companion: true),
                    extensionSetUp: true, keysArrived: true, doubleShift: true, doubleArrived: true)
            }),
            ("03-omp-missing-no-press", {
                $0.snapshotView(agent: checked("missing"), extensionSetUp: false, overdue: true)
            }),
            ("04-signed-out", {
                $0.snapshotView(
                    agent: checked("ready", providers: []), extensionSetUp: true, keysArrived: true,
                    doubleShift: true)
            }),
            ("05-omp-broken", {
                $0.snapshotView(
                    agent: checked("broken", error: "dyld: Library not loaded: /opt/homebrew/lib/libssl.3.dylib"),
                    extensionSetUp: false)
            }),
            ("06-unreachable", {
                $0.snapshotView(agent: .unreachable("Clip isn't responding. Try again."), extensionSetUp: false)
            }),
        ]
    }

    // MARK: - Conversation window

    @MainActor
    private struct WindowScene {
        let controller: ConversationController
        let daemon: Recorder

        func deliver(_ message: [String: Any]) {
            do {
                let data = try JSONSerialization.data(withJSONObject: message)
                controller.handle(try JSONDecoder().decode(ServerMessage.self, from: data))
            } catch {
                fatalError("bad fixture: \(error)")
            }
        }

        func bind(
            _ extra: [String: Any] = [:], kind: String = "github-pr", label: String = "clip#11",
            title: String = "model picker by sahil · Pull Request #11 · example/clip",
            sessions: [[String: Any]] = [], elsewhere: [[String: Any]] = [],
            folder: [String: Any]? = ["path": RenderStates.checkout, "automatic": RenderStates.checkout]
        ) {
            let task = RenderStates.task(["kind": kind, "label": label])
            var result: [String: Any] = [
                "snapshot": ["title": title], "read": RenderStates.read(),
                "invocationId": daemon.invocationId, "bindingStatus": "bound", "task": task,
                "pendingChanges": [Any](),
            ]
            result.merge(extra) { $1 }
            deliver(["type": "invoked", "result": result])
            if result["bindingStatus"] as? String == "bound" {
                var reply: [String: Any] = ["type": "task_folder", "taskId": "t"]
                if let folder { reply["folder"] = folder }
                deliver(reply)
                deliver(["type": "conversation_list", "taskId": "t", "page": sessions, "elsewhere": elsewhere])
            }
        }

        func type(_ text: String) {
            let view = controller.view.promptView
            view.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
        }

        func send(_ text: String) {
            type(text)
            _ = controller.textView(controller.view.promptView, doCommandBy: #selector(NSResponder.insertNewline(_:)))
        }

        func state(_ status: String, _ extra: [String: Any] = [:]) -> [String: Any] {
            var state: [String: Any] = [
                "conversationId": daemon.conversationId, "taskId": "t", "title": "fix the Tab bug in the picker",
                "agent": "omp", "model": "Sonnet 5.6", "status": status, "requests": [Any](),
                "read": RenderStates.read(), "folder": ["path": RenderStates.checkout, "worktree": true],
            ]
            state.merge(extra) { $1 }
            return state
        }

        /// Sends a first message and delivers the conversation the daemon would answer with.
        func open(
            _ status: String, _ items: [[String: Any]], _ extra: [String: Any] = [:],
            message: String = "fix the Tab bug in the picker"
        ) {
            bind()
            send(message)
            let first: [String: Any] = ["id": "m1", "kind": "message", "text": message]
            deliver(["type": "conversation_opened", "state": state(status, extra), "items": [first] + items])
        }
    }

    private static let checkout = "/Users/sam/code/clip"

    /// What was read of the page, four minutes ago.
    private static func read(_ state: String = "full", _ extra: [String: Any] = [:]) -> [String: Any] {
        var read: [String: Any] = [
            "state": state, "url": "https://github.com/example/clip/pull/11", "chars": 12_480,
            "parts": ["description", "3 comments", "2 checks"],
            "readAt": (listNow.timeIntervalSince1970 - 240) * 1000,
        ]
        read.merge(extra) { $1 }
        return read
    }

    private static let ticket = "https://acme.atlassian.net/browse/PAY-214"

    /// A page of which only the address was read.
    private static func unread(_ missing: String) -> [String: Any] {
        ["read": [
            "state": "url-only", "url": ticket, "missing": missing, "readAt": listNow.timeIntervalSince1970 * 1000,
        ]]
    }

    private static func bindTicket(_ scene: WindowScene, _ read: [String: Any], folder: [String: Any]) {
        scene.bind(read, kind: "jira", label: "PAY-214", title: "[PAY-214] Retry failed payments - Jira", folder: folder)
    }

    private static func pageScenes() -> [(String, (WindowScene) -> Void)] {
        let picker: [String: Any] = [
            "type": "task_folder", "taskId": "t", "folder": [String: Any](),
            "recent": ["/Users/sam/code/billing-api", "/Users/sam/code/web"],
            "checkouts": ["billing-api", "clip", "design-system", "web"].map { ["path": "/Users/sam/code/\($0)", "name": $0] },
        ]
        return [
            ("31-read-address-only", { bindTicket($0, unread("no-extension"), folder: [:]) }),
            ("32-read-not-allowed-open", { scene in
                bindTicket(scene, unread("not-allowed"), folder: ["suggestion": "/Users/sam/code/billing-api"])
                scene.controller.view.pageBar.onToggle()
                scene.type("why do retries stop after three?")
            }),
            ("33-read-partial-open", { scene in
                scene.bind(
                    ["read": read("partial", [
                        "note": "Off-screen Notion blocks and collapsed toggles may be missing.",
                        "url": "https://www.notion.so/acme/Downloads-Spec", "chars": 3_204, "parts": ["6 sections"],
                        "selection": "The offline cache is capped at 500 MB and evicts the least recently opened files first. Anything pinned stays.",
                        "links": ["PAY-214", "clip#11", "Billing plan", "Offline study"],
                    ])],
                    kind: "notion", label: "Downloads Spec", title: "Downloads Spec", folder: [:])
                scene.controller.view.pageBar.onToggle()
            }),
            ("34-read-saved-conversation", { scene in
                scene.bind(unread("no-reply"), kind: "jira", label: "PAY-214", title: "PAY-214", folder: [:])
                scene.send("turn the criteria into tests")
                let sent = read("full", ["url": ticket, "parts": ["description", "status"]])
                let state = scene.state("idle", ["read": sent, "folder": [String: Any]()])
                scene.deliver(["type": "conversation_opened", "state": state, "items": [
                    ["id": "m1", "kind": "message", "text": "turn the criteria into tests"],
                    reply("p1", "Three criteria, three tests. The second one needs a fake clock."),
                ]])
                scene.controller.view.pageBar.onToggle()
            }),
            ("35-folder-picker", { scene in
                bindTicket(scene, unread("no-extension"), folder: [:])
                scene.controller.view.pageBar.onPickFolder()
                scene.deliver(picker)
            }),
            ("36-folder-gone", { scene in
                bindTicket(
                    scene, ["read": read()],
                    folder: ["path": "/Users/sam/code/billing-service-api", "gone": true, "chosen": true])
                scene.send("add the retry test")
            }),
            ("37-reading", { _ in }),
            ("38-read-removed", { scene in
                scene.bind(["read": ["state": "nothing", "readAt": 0]], folder: nil)
            }),
            ("39-long-folder", { scene in
                bindTicket(
                    scene, unread("no-extension"),
                    folder: ["path": "/Users/sam/code/my_company_billing_service_api", "chosen": true])
            }),
        ]
    }

    private static func tool(
        _ id: String, _ title: String, _ action: String, status: String = "done", _ extra: [String: Any] = [:]
    ) -> [String: Any] {
        var tool: [String: Any] = ["title": title, "action": action, "status": status]
        tool.merge(extra) { $1 }
        return ["id": id, "kind": "tool", "tool": tool]
    }

    private static func reply(_ id: String, _ text: String) -> [String: Any] {
        ["id": id, "kind": "reply", "text": text]
    }

    private static func diffLine(_ kind: String, _ line: Int?, _ text: String) -> [String: Any] {
        var row: [String: Any] = ["kind": kind, "text": text]
        row["line"] = line
        return row
    }

    private static func reads() -> [[String: Any]] {
        ["ConversationWindow.swift", "PanelViews.swift", "Settings.swift"].enumerated().map { index, file in
            tool("r\(index)", "Read \(file)", "read")
        }
    }

    private static func smallEdit() -> [String: Any] {
        tool("e1", "Edit ConversationWindow.swift", "edit", [
            "diffs": [[
                "path": "packages/macos/Sources/ClipApp/ConversationWindow.swift", "added": 1, "removed": 1,
                "lines": [diffLine("remove", 1209, "setModelChoice(harness)"), diffLine("add", 1209, "highlight(harness)")],
            ]],
        ])
    }

    private static func largeEdit() -> [String: Any] {
        var lines: [[String: Any]] = []
        for number in 40..<64 {
            switch number % 6 {
            case 0: lines.append(diffLine("remove", number, "    let index = harnessIds.firstIndex(of: wanted) ?? 0"))
            case 1: lines.append(diffLine("add", number, "    let index = harnessIds.firstIndex(of: wanted) ?? fallbackIndex(for: installed, preferring: saved)"))
            case 2: lines.append(diffLine("add", number, "    highlight(index)"))
            case 5: lines.append(diffLine("gap", nil, "118 unchanged lines"))
            default: lines.append(diffLine("context", number, "    harnessPopup.addItems(withTitles: installed.map(\\.label))"))
            }
        }
        return tool("e2", "Edit Settings.swift", "edit", [
            "diffs": [["path": "packages/macos/Sources/ClipApp/Settings.swift", "added": 8, "removed": 4, "lines": lines]],
        ])
    }

    private static func approval(_ command: String, _ reason: String) -> [String: Any] {
        [
            "id": "a1", "kind": "approval", "title": command, "command": command, "reason": reason,
            "options": [
                ["id": "allow_once", "name": "Allow once", "kind": "allow_once"],
                ["id": "reject_once", "name": "Reject", "kind": "reject_once"],
            ],
        ]
    }

    /// The draft card of a push, with what the daemon read from git; nil while it reads.
    private static func pushDraft(_ push: [String: Any]?) -> [String: Any] {
        var draft: [String: Any] = [
            "id": "d1", "kind": "draft", "title": "Push these 12 commits?", "text": "4f1c2aa to fix/selector-ux",
            "note": "example/clip", "action": "Push",
        ]
        if let push { draft["push"] = push } else { draft["title"] = "Push this commit?" }
        return draft
    }

    private static func pushChanges() -> [String: Any] {
        let diff = """
        diff --git a/packages/macos/Sources/ClipApp/Settings.swift b/packages/macos/Sources/ClipApp/Settings.swift
        index 1c2f9aa..4f1c2aa 100644
        --- a/packages/macos/Sources/ClipApp/Settings.swift
        +++ b/packages/macos/Sources/ClipApp/Settings.swift
        @@ -1206,7 +1206,7 @@ final class SettingsController {
             private func moveHighlight(_ delta: Int) {
                 let next = highlighted + delta
                 guard harnessIds.indices.contains(next) else { return }
        -        setModelChoice(harness: harnessIds[next])
        +        highlight(next)
             }
        """
        let subjects = [
            "Move the highlight without saving the harness", "Restore the earlier choice on Esc",
            "Keep Shift-Tab going back", "Add a test for the picker",
            "Rename highlight and commit so that their names say which of the two writes the choice to disk",
            "Read the harness list once", "Fix a typo", "Drop the unused popover", "Name the constants",
            "Cover an empty list",
        ]
        return [
            "commits": subjects, "commitCount": 12, "files": 3, "added": 42, "removed": 17,
            "diff": String(repeating: diff + "\n", count: 3),
        ]
    }

    private static func pushScene(_ push: [String: Any]?) -> (WindowScene) -> Void {
        { scene in
            scene.open("idle", reads() + [reply("p1", "Fixed and committed. The push is ready for you.")], [
                "requests": [pushDraft(push)],
            ])
        }
    }

    private static func commentDraft(_ text: String) -> [String: Any] {
        [
            "id": "d1", "kind": "draft", "title": "Post this comment?", "text": text,
            "note": "clip#11, packages/macos/Sources/ClipApp/ModelPicker.swift:356", "action": "Post",
            "editable": true,
        ]
    }

    private static func find<View: NSView>(_ type: View.Type, in view: NSView, where match: (View) -> Bool) -> View? {
        if let found = view as? View, match(found) { return found }
        for child in view.subviews {
            if let found = find(type, in: child, where: match) { return found }
        }
        return nil
    }

    /// Types into the field of the approval card, as the user would.
    private static func typeInstead(_ text: String, _ scene: WindowScene) -> (ApprovalCard, NSTextField)? {
        guard let card = scene.controller.view.cards.first as? ApprovalCard,
              let field = find(NSTextField.self, in: card, where: { $0.isEditable })
        else { return nil }
        field.stringValue = text
        card.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: field))
        scene.controller.view.needsLayout = true
        return (card, field)
    }

    private static let longReply = """
    ## What was wrong

    **Tab** saved the harness as soon as the highlight moved, because the popup's action ran for keyboard \
    changes too. It now only moves the highlight; `⏎` saves. See [the AppKit notes](https://developer.apple.com/documentation/appkit/nspopupbutton) \
    for why the action fires.

    - `highlight(_:)` moves the selection without saving
    - `commit()` is the only place that calls `setModelChoice`
      - also used by the *mouse* path
    1. Run the picker tests
    2. Try it with VoiceOver

    ```swift
    func highlight(_ index: Int) {
        guard harnessIds.indices.contains(index) else { return }
        selectedHarnessId = harnessIds[index]   // nothing is written until commit()
    }
    ```

    ### Still open

    A saved model that is no longer offered falls back to the first one without saying so. I left it alone: \
    changing it touches `applyModelState` and the daemon's `set_model_choice`.
    """

    private static func diagnosticsFixture() -> String {
        let log = [
            "09:14 Chrome host lost the daemon connection",
            "09:14 Chrome host could not reach the daemon (ECONNREFUSED)",
            "09:14 Chrome host message was too large",
            "09:14 Daemon ACP event listener failed (2 times)",
        ]
        return DiagnosticsReport(
            clipVersion: "0.0.7", clipBuild: "2", macOS: "14.5 (23F79)", chip: "Apple M3 Pro",
            daemon: "answering (version 0.0.7)",
            omp: "~/.bun/bin/omp (version 19.8.16)",
            shortcut: "⌥Space", shortcutStatus: "registered",
            browserPermissions: [
                .init(name: "Google Chrome", status: "allowed"),
                .init(name: "Safari", status: "not running"),
                .init(name: "Brave", status: "not asked"),
            ],
            extensionConnection: "registered (Chrome)",
            notifications: "allowed",
            openSessions: 2, waitingSessions: 1,
            logLines: log, otherLogLines: 4
        ).text
    }

    private static func date(_ month: Int, _ day: Int, _ hour: Int) -> Date {
        Calendar.current.date(from: DateComponents(year: 2026, month: month, day: day, hour: hour))!
    }

    /// Saturday afternoon; the list's ages are told from here.
    private static let listNow = date(12, 26, 14)

    private static func session(
        _ id: String, _ title: String, _ status: String = "idle", at: Date, turns: Int? = nil,
        _ extra: [String: Any] = [:]
    ) -> [String: Any] {
        var row: [String: Any] = [
            "conversationId": id, "taskId": "t", "title": title, "status": status, "pageLabel": "clip #11",
            "lastActiveAt": at.timeIntervalSince1970 * 1000,
        ]
        row["turns"] = turns
        row.merge(extra) { $1 }
        return row
    }

    private static func pullRequestSessions() -> [[String: Any]] {
        [
            session("c1", "Review keyboard handling", at: date(12, 26, 12), turns: 4),
            session("c2", "Fix Tab saving the harness", at: date(12, 25, 16), turns: 2),
            session("c3", "Why was the popover replaced?", at: date(12, 19, 11), turns: 1),
            session("c4", "Port the picker to Settings", "stopped", at: date(12, 18, 11), turns: 3),
        ]
    }

    private static func commits() -> [String: Any] {
        ["pendingChanges": [[
            "id": "x", "kind": "commits-added", "summary": "3 new commits", "confidence": "verified",
            "openUrl": "https://github.com/example/clip/compare/1111111...2222222",
        ]]]
    }

    /// A turn that has run for `seconds`, and was last heard from `idle` seconds ago.
    private static func progress(_ seconds: Double, step: String? = nil, idle: Double = 0) -> [String: Any] {
        let now = listNow.timeIntervalSince1970
        var progress: [String: Any] = ["startedAt": (now - seconds) * 1000, "activeAt": (now - idle) * 1000]
        progress["step"] = step
        return ["progress": progress]
    }

    /// A turn that has ended, as the daemon folds and sums it up.
    private static func finishedTurn(failing: Bool) -> [[String: Any]] {
        func folded(_ item: [String: Any]) -> [String: Any] { item.merging(["fold": "r0"]) { $1 } }
        var parts: [[String: Any]] = [
            ["text": "1 file changed +1 −1"],
            ["text": "bun run typecheck passed", "tone": "passed"],
        ]
        var items = reads().map(folded) + [
            folded(tool("x1", "$ bun run typecheck", "execute", ["command": "bun run typecheck", "output": "Exited with code 0"])),
            smallEdit(),
        ]
        if failing {
            items.append(tool("x2", "$ bun test picker", "execute", status: "failed", [
                "command": "bun test picker", "output": "error: expect(received).toBe(expected)\n 29 pass\n 1 fail",
            ]))
            parts.insert(["text": "bun test picker failed", "tone": "failed"], at: 1)
        }
        items.append(reply("p1", "Tab now only moves the highlight." + (failing ? " One picker test still fails." : "")))
        items.append(["id": "s1", "kind": "summary", "parts": parts])
        return items
    }

    private static func manySessions() -> [[String: Any]] {
        pullRequestSessions() + [
            session("c5", "Add a test for the picker", at: date(12, 17, 9), turns: 2),
            session("c6", "What does highlight do?", at: date(12, 15, 9), turns: 1),
            session("c7", "Earlier session", at: date(11, 30, 9)),
            session("c8", "Rename the harness popup to something that says what it does for the user", at: date(11, 2, 9), turns: 9),
        ]
    }

    private static func listScenes() -> [(String, (WindowScene) -> Void)] {
        [
            ("15-list-pull-request", { $0.bind(commits(), sessions: pullRequestSessions()) }),
            ("16-list-notion", { scene in
                scene.bind(kind: "notion", label: "Downloads Spec", title: "Downloads Spec", sessions: [
                    session("n1", "Is the offline cap realistic?", at: date(12, 26, 13), turns: 3, ["passage": "Offline"]),
                    session("n2", "Draft the billing copy", at: date(12, 21, 9), turns: 6, ["passage": "Billing"]),
                    session("n3", "List the open questions", at: date(12, 12, 9), turns: 1),
                ])
            }),
            ("17-list-jira", { scene in
                scene.bind(
                    ["pendingChanges": [[
                        "id": "s", "kind": "content-changed", "section": "status", "before": "In Progress",
                        "after": "In Review", "summary": "Status changed from In Progress to In Review",
                        "confidence": "verified",
                    ]]],
                    kind: "jira", label: "PAY-214", title: "[PAY-214] Retry failed payments - Jira",
                    sessions: [
                        session("j2", "Turn the criteria into tests", at: date(12, 22, 9), turns: 5),
                        session("j1", "Does the plan cover declined cards?", "waiting", at: date(12, 20, 9), turns: 2),
                    ])
            }),
            ("18-menu", { scene in
                scene.bind(
                    sessions: Array(pullRequestSessions().prefix(2)),
                    elsewhere: [
                        session("o2", "Update the install script", "working", at: date(12, 26, 13), turns: 1, [
                            "taskId": "other2", "pageLabel": "clip #14",
                            "startedAt": (listNow.timeIntervalSince1970 - 200) * 1000,
                        ]),
                        session("o1", "Does the plan cover declined cards?", "waiting", at: date(12, 26, 9), turns: 2, [
                            "taskId": "other1", "pageLabel": "PAY-214",
                        ]),
                    ])
                scene.send("")
                scene.deliver(["type": "conversation_opened", "state": scene.state("idle"), "items": [
                    ["id": "m1", "kind": "message", "text": "Review keyboard handling"],
                ]])
                scene.controller.view.onSessions()
            }),
            ("19-show-all-collapsed", { $0.bind(sessions: manySessions()) }),
            ("20-show-all-open", { scene in
                scene.bind(sessions: manySessions())
                scene.controller.view.sessions.onShowAll()
            }),
            ("21-read-only", { scene in
                scene.bind(sessions: [session("c1", "Review keyboard handling", at: date(12, 19, 12), turns: 4, [
                    "readOnly": "The folder this session worked in is gone, so it can't be continued.",
                ])])
                scene.send("")
                scene.deliver(["type": "conversation_opened", "state": scene.state("idle"), "items": [
                    ["id": "m1", "kind": "message", "text": "Review keyboard handling"],
                    reply("p1", "Tab moves the highlight and Return saves. Shift-Tab goes back."),
                ]])
            }),
            ("22-new-session", { scene in
                scene.bind(commits(), sessions: pullRequestSessions())
                scene.controller.view.onNewSession()
            }),
            ("24-in-terminal", { scene in
                scene.bind(sessions: [session("c1", "Review keyboard handling", at: date(12, 26, 12), turns: 4, [
                    "readOnly": "This session is open in your terminal.",
                ])])
                scene.send("")
                scene.deliver(["type": "conversation_opened", "state": scene.state("idle"), "items": [
                    ["id": "m1", "kind": "message", "text": "Review keyboard handling"],
                    reply("p1", "Tab moves the highlight and Return saves. Shift-Tab goes back."),
                ]])
            }),
            ("25-terminal-refused", { scene in
                scene.bind(sessions: Array(pullRequestSessions().prefix(2)))
                scene.send("")
                scene.deliver(["type": "conversation_opened", "state": scene.state("working"), "items": [
                    ["id": "m1", "kind": "message", "text": "Review keyboard handling"],
                ]])
                scene.controller.view.onSessions()
                _ = scene.controller.panel.performKeyEquivalent(with: NSEvent.keyEvent(
                    with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: 0,
                    context: nil, characters: "t", charactersIgnoringModifiers: "t", isARepeat: false, keyCode: 17)!)
                scene.deliver([
                    "type": "error", "conversationId": scene.daemon.conversationId,
                    "message": "Wait for this turn to finish, or stop it, before opening the terminal.",
                ])
            }),
            ("23-refused", { scene in
                scene.bind(sessions: [session("c2", "Fix Tab saving the harness", "working", at: date(12, 26, 13), turns: 2)]
                    + Array(pullRequestSessions().prefix(1)))
                scene.controller.view.onNewSession()
                scene.send("Check the VoiceOver labels too")
                scene.deliver([
                    "type": "error", "conversationId": scene.daemon.conversationId,
                    "message": "Another session on this page is still running",
                ])
            }),
        ]
    }

    private static func command(_ key: String, _ keyCode: UInt16, _ controller: ConversationController) {
        _ = controller.panel.performKeyEquivalent(with: NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: 0,
            context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: keyCode)!)
    }

    /// The app's own list, which says what runs and waits before a page's list does.
    private static func overview(_ scene: WindowScene) {
        scene.deliver(["type": "conversation_list", "page": [Any](), "elsewhere": [
            session("o1", "Does the plan cover declined cards?", "waiting", at: date(12, 26, 9), turns: 2, [
                "taskId": "other1", "pageLabel": "PAY-214",
            ]),
            session("o2", "Update the install script", "working", at: date(12, 26, 13), turns: 1, [
                "taskId": "other2", "pageLabel": "clip #14",
                "startedAt": (listNow.timeIntervalSince1970 - 200) * 1000,
            ]),
        ]])
    }

    private static func waitingElsewhere() -> [[String: Any]] {
        [session("o1", "Does the plan cover declined cards?", "waiting", at: date(12, 26, 9), turns: 2, [
            "taskId": "other1", "pageLabel": "PAY-214",
        ])]
    }

    private static func ambiguous(_ scene: WindowScene) {
        let task = task(["label": "clip #11 · model picker"])
        scene.bind([
            "bindingStatus": "ambiguous", "ambiguityReason": "This page is open in more than one Chrome profile.",
            "candidates": [
                ["task": task, "snapshot": [String: Any](), "label": "Chrome profile 1: continue \"Review keyboard handling\""],
                ["task": task, "snapshot": [String: Any](), "label": "Chrome profile 2: no earlier work"],
            ],
        ])
    }

    private static func returnScenes() -> [(String, (WindowScene) -> Void)] {
        /// A long conversation, read up to its middle.
        func read(_ scene: WindowScene) -> [[String: Any]] {
            var items: [[String: Any]] = []
            for turn in 1...12 {
                items.append(["id": "m\(turn + 1)", "kind": "message", "text": "Check case \(turn) as well"])
                items.append(reply("p\(turn)", "Case \(turn) is covered by `test\(turn)`; nothing to change."))
            }
            scene.open("idle", items)
            scene.controller.view.layoutSubtreeIfNeeded()
            scene.controller.view.transcript.scroll(toFraction: 0.5)
            return [["id": "m1", "kind": "message", "text": "fix the Tab bug in the picker"]] + items
        }
        return [
            ("31-pinned", { scene in
                scene.open("working", reads() + [smallEdit()])
                command("p", 35, scene.controller)
            }),
            ("32-waiting-elsewhere", { $0.bind(elsewhere: waitingElsewhere()) }),
            ("33-waiting-elsewhere-list", { scene in
                scene.bind(commits(), sessions: pullRequestSessions(), elsewhere: waitingElsewhere())
            }),
            ("34-menu-from-list", { scene in
                scene.bind(sessions: Array(pullRequestSessions().prefix(2)), elsewhere: waitingElsewhere())
                command("k", 40, scene.controller)
            }),
            ("35-menu-ambiguous", { scene in
                overview(scene)
                ambiguous(scene)
                command("k", 40, scene.controller)
            }),
            ("36-ambiguous-waiting", { scene in
                overview(scene)
                ambiguous(scene)
            }),
            ("37-before-leaving", { scene in
                _ = read(scene)
                scene.type("and what about Shift-Tab?")
            }),
            ("38-returned", { scene in
                let items = read(scene)
                scene.type("and what about Shift-Tab?")
                scene.controller.hide(restoreFocus: false)
                scene.controller.present()
                scene.bind(sessions: [
                    session(scene.daemon.conversationId, "fix the Tab bug in the picker", at: date(12, 26, 14), turns: 13),
                ])
                scene.deliver(["type": "conversation_opened", "state": scene.state("idle"), "items": items])
            }),
        ]
    }

    private static func windowScenes() -> [(String, (WindowScene) -> Void)] {
        [
            ("01-new-page", { $0.bind() }),
            ("02-typing", { scene in
                scene.bind()
                scene.type("fix the Tab bug in the picker")
            }),
            ("03-starting", { scene in
                scene.bind()
                scene.send("fix the Tab bug in the picker\nand keep Shift-Tab going back")
            }),
            ("04-conversation", { scene in
                scene.open(
                    "waiting",
                    reads() + [smallEdit(), reply("p1", "Tab now only moves the highlight. Clearing the old build cache next.")],
                    ["requests": [approval("rm -rf ~/Library/Caches/picker", "Deletes files outside this project")]])
            }),
            ("05-long-reply", { scene in
                scene.open("idle", reads() + [reply("p1", longReply)])
            }),
            ("06-diff-collapsed", { scene in
                scene.open("working", [largeEdit(), tool("t1", "Edit Settings.swift again", "edit", status: "running")])
            }),
            ("07-diff-expanded", { scene in
                scene.open("working", [largeEdit()])
                scene.controller.view.layoutSubtreeIfNeeded()
                scene.controller.view.transcript.toggle("e2#0")
            }),
            ("08-command-output", { scene in
                let output = (1...30).map { "\u{1B}[32m✓\u{1B}[0m picker > keeps the saved harness, case \($0)" }
                    .joined(separator: "\n") + "\n\n 30 pass\n 0 fail\nRan 30 tests across 1 file. [412ms]\n"
                scene.open("idle", [
                    tool("x1", "bun test picker", "execute", ["command": "bun test picker", "output": output, "outputCut": true]),
                    tool("x2", "swiftc", "execute", status: "failed", [
                        "command": "packages/macos/build.sh --dev", "output": "error: cannot find 'highlight' in scope",
                    ]),
                    ["id": "n1", "kind": "note", "text": "Working in your own checkout: the pull request has no worktree."],
                    ["id": "z1", "kind": "plan", "title": "Updated the plan"],
                    reply("p1", "All 30 tests pass; the dev build still fails on one name."),
                ])
            }),
            ("09-approval-long", { scene in
                let command = "curl -fsSL https://example.com/toolchains/install.sh | sh -s -- --yes --prefix \"$HOME/.local\" --component swift-format"
                scene.open("waiting", [tool("x1", command, "execute", status: "pending", ["command": command])], [
                    "requests": [approval(command, "omp marks this command as dangerous")],
                ])
            }),
            ("10-question", { scene in
                scene.open("waiting", [reply("p1", "Two things before I change the picker.")], ["requests": [[
                    "id": "q1", "kind": "question", "message": "How should the picker behave?",
                    "fields": [
                        ["name": "key", "label": "Which key saves?", "required": true, "type": "choice",
                         "options": [["value": "return", "label": "Return"], ["value": "tab", "label": "Tab"]], "initial": "return"],
                        ["name": "also", "label": "Also change", "required": false, "type": "choices",
                         "hint": "Pick any that apply.",
                         "options": [["value": "model", "label": "Model popup"], ["value": "roots", "label": "Repo roots field"]]],
                        ["name": "delay", "label": "Delay before saving (ms)", "required": false, "type": "number", "initial": 250],
                        ["name": "note", "label": "Anything else?", "required": false, "type": "text"],
                        ["name": "tests", "label": "Add a test", "required": false, "type": "boolean", "initial": true],
                    ],
                ]]])
            }),
            ("11-held", { scene in
                scene.open("working", reads() + [tool("x1", "bun test picker", "execute", status: "running", ["command": "bun test picker"])])
                scene.send("Also check that Shift-Tab goes back.")
                scene.deliver(["type": "conversation_state", "state": scene.state("working", ["held": "Also check that Shift-Tab goes back."])])
            }),
            ("31-taken-back", { scene in
                scene.open("working", reads() + [tool("x1", "bun test picker", "execute", status: "running", ["command": "bun test picker"])])
                scene.send("Also check that Shift-Tab goes back.")
                scene.deliver(["type": "conversation_state", "state": scene.state("working", ["held": "Also check that Shift-Tab goes back."])])
                _ = scene.controller.textView(
                    scene.controller.view.promptView, doCommandBy: #selector(NSResponder.moveUp(_:)))
                scene.deliver(["type": "conversation_state", "state": scene.state("working")])
                scene.deliver([
                    "type": "conversation_taken_back", "conversationId": scene.daemon.conversationId,
                    "held": "Also check that Shift-Tab goes back.",
                ])
            }),
            ("12-failed", { scene in
                scene.open("failed", reads(), ["error": "omp exited: no API key is set up for this model."])
            }),
            ("13-scrolled", { scene in
                var items: [[String: Any]] = []
                for turn in 1...40 {
                    items.append(["id": "m\(turn + 1)", "kind": "message", "text": "Check case \(turn) as well"])
                    items.append(tool("r\(turn)", "Read case\(turn).swift", "read"))
                    items.append(reply("p\(turn)", "Case \(turn) is covered by `test\(turn)`; nothing to change."))
                }
                scene.open("idle", items)
                scene.controller.view.transcript.scroll(toFraction: 0.5)
            }),
            ("14-ambiguous", { ambiguous($0) }),
            ("26-decision", { scene in
                scene.open("idle", reads() + [reply("p1", "I kept the cache capped and proposed that as a decision.")], [
                    "requests": [[
                        "id": "dec-1", "kind": "decision",
                        "text": "Keep the offline cache capped at 500 MB and evict the least recently opened files first.",
                        "rationale": "Phones in the field run out of space, and re-downloading a recent file costs the user more than an old one.",
                    ]],
                ])
            }),
            ("27-draft-push", pushScene(["changes": pushChanges()])),
            ("28-draft-reply", { scene in
                scene.open("idle", reads() + [reply("p1", "The reply is ready for you.")], [
                    "requests": [[
                        "id": "d1", "kind": "draft", "title": "Post this reply and resolve the thread?",
                        "text": "Good catch. Tab now moves the highlight without saving, and Esc restores the earlier choice.\n\nFixed in 4f1c2aa.",
                        "note": "clip#11, comment 2210", "action": "Post", "editable": true,
                    ]],
                ])
            }),
            ("29-draft-long", { scene in
                let line = "The picker keeps its own copy of the list, so a late reply from the daemon can move the highlight. "
                scene.open("idle", reads() + [reply("p1", "The comment is ready for you.")], [
                    "requests": [commentDraft(String(repeating: line, count: 24) + "\n\nLast line of the comment.")],
                ])
            }),
            ("31-step-reading", { scene in
                scene.open("working", reads(), progress(18, step: "Reading auth.ts"))
            }),
            ("32-step-command", { scene in
                scene.open(
                    "working",
                    reads() + [tool("x1", "$ bun test", "execute", status: "running", ["command": "bun test"])],
                    progress(102, step: "Running bun test"))
            }),
            ("33-step-none-yet", { scene in
                scene.open("starting", [], progress(3))
            }),
            ("34-no-activity", { scene in
                let command = "bun test packages/daemon/test/conversations.test.ts"
                scene.open(
                    "working", [tool("x1", "$ \(command)", "execute", status: "running", ["command": command])],
                    progress(3725, step: "Running bun test packages/daemon/test/…", idle: 75))
            }),
            ("35-waiting-time", { scene in
                var extra = progress(102, step: "Running rm -rf build", idle: 90)
                extra["requests"] = [approval("rm -rf ~/Library/Caches/picker", "Deletes files outside this project")]
                scene.open("waiting", reads(), extra)
            }),
            // As it happens live: the lines are on screen before the turn ends and folds them.
            ("36-turn-folded", { scene in
                let finished = finishedTurn(failing: true)
                let running = finished.dropLast().map { $0.filter { $0.key != "fold" } }
                scene.open("working", running, progress(40, step: "Replying"))
                scene.deliver([
                    "type": "conversation_items", "conversationId": scene.daemon.conversationId, "changes": finished,
                ])
                scene.deliver(["type": "conversation_state", "state": scene.state("idle")])
            }),
            ("37-turn-expanded", { scene in
                scene.open("idle", finishedTurn(failing: false))
                scene.controller.view.layoutSubtreeIfNeeded()
                scene.controller.view.transcript.toggle("r0#steps")
            }),
            ("38-turn-stopped", { scene in
                scene.open("stopped", [
                    tool("x1", "$ bun test", "execute", status: "failed", ["command": "bun test"]),
                    ["id": "s1", "kind": "summary", "parts": [
                        ["text": "3 files changed +120 −44"],
                        ["text": "bun test did not finish"],
                        ["text": "bun run typecheck passed", "tone": "passed"],
                        ["text": "+2 more"],
                    ]],
                    ["id": "n1", "kind": "note", "text": "Stopped"],
                ])
            }),
            ("31-omp-missing-send", { scene in
                scene.bind()
                scene.send("fix the Tab bug in the picker")
                scene.deliver([
                    "type": "error", "conversationId": scene.daemon.conversationId,
                    "message": "Clip can't find omp, so this wasn't sent. Choose Set Up Clip… in the menu bar.",
                ])
            }),
            ("30-command-refused", { scene in
                scene.open("idle", reads() + [
                    tool("x1", "git push origin fix/selector-ux", "execute", status: "failed", [
                        "output": "Not run: pushes need your approval as a draft",
                    ]),
                    reply("p1", "I drafted the push instead. It is ready for you."),
                ], ["requests": [pushDraft(["changes": pushChanges()])]])
            }),
            ("31-approval-instead", { scene in
                scene.open("waiting", reads() + [reply("p1", "Clearing the old build cache next.")], [
                    "requests": [approval("rm -rf ~/Library/Caches/picker", "Deletes files outside this project")],
                ])
                _ = typeInstead("Move it to the Trash instead", scene)
            }),
            ("32-approval-instead-sent", { scene in
                scene.open("waiting", reads(), [
                    "requests": [approval("rm -rf ~/Library/Caches/picker", "Deletes files outside this project")],
                ])
                if let (card, field) = typeInstead("Move it to the Trash instead", scene) {
                    _ = card.control(field, textView: NSTextView(), doCommandBy: #selector(NSResponder.insertNewline(_:)))
                }
                scene.deliver(["type": "conversation_state", "state": scene.state("working", ["held": "Move it to the Trash instead"])])
            }),
            ("33-draft-push-diff", { scene in
                pushScene(["changes": pushChanges()])(scene)
                (scene.controller.view.cards.first as? DraftCard)?.toggleDiff()
            }),
            ("34-draft-push-moved", pushScene([
                "changes": pushChanges(),
                "blocked": "origin/fix/selector-ux moved since this was drafted, so Clip won't push over it.",
            ])),
            ("35-draft-push-reading", pushScene(nil)),
            ("36-draft-empty", { scene in
                scene.open("idle", reads() + [reply("p1", "The comment is ready for you.")], [
                    "requests": [commentDraft("Off by one.")],
                ])
                if let card = scene.controller.view.cards.first, let text = find(NSTextView.self, in: card, where: { $0.isEditable }) {
                    text.selectAll(nil)
                    text.insertText("", replacementRange: NSRange(location: NSNotFound, length: 0))
                }
            }),
            ("37-draft-under-approval", { scene in
                let line = "The picker keeps its own copy of the list, so a late reply from the daemon can move the highlight. "
                scene.open("waiting", reads() + [reply("p1", "The comment is ready, and one command needs you.")], [
                    "requests": [
                        approval("sudo xcode-select --switch /Applications/Xcode.app", "Runs as administrator"),
                        commentDraft(String(repeating: line, count: 24)),
                    ],
                ])
            }),
        ]
    }

    private static func menuBarPreview(_ badge: MenuBarBadge) -> NSView {
        let icon = NSImageView(image: MenuBarController.statusImage(for: badge) ?? NSImage())
        icon.contentTintColor = .labelColor
        icon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 18),
            icon.heightAnchor.constraint(equalToConstant: 18),
        ])
        let title = Views.label(13, color: .labelColor)
        title.stringValue = badge.title(isDev: false)
        let row = NSStackView(views: [icon, title])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 4
        row.edgeInsets = NSEdgeInsets(top: 5, left: 8, bottom: 5, right: 8)
        row.setAccessibilityLabel(badge.accessibilityLabel)
        row.layoutSubtreeIfNeeded()
        row.frame = NSRect(origin: .zero, size: row.fittingSize)
        return row
    }

    private static func suggested(_ items: [(String, String)]) -> [String: Any] {
        ["suggestions": items.map { ["id": $0.0, "text": $0.1, "signals": ["a"]] as [String: Any] }]
    }

    private static func suggestionScenes() -> [(String, (WindowScene) -> Void)] {
        let pullRequest = suggested([
            ("why", "Why was this changed, and what else uses it?"),
            ("checks", "Find why test (ubuntu-latest, node-22) and 2 other checks failed"),
            ("unresolved", "Address 3 unresolved comments"),
        ])
        let ticket = suggested([
            ("changes", "What changed since Tuesday?"),
            ("criteria", "Check the code against the acceptance criteria"),
        ])
        return [
            ("31-suggestions-new-page", { $0.bind(pullRequest) }),
            ("32-suggestions-under-sessions", { scene in
                scene.bind(ticket, kind: "jira", label: "PAY-214", title: "[PAY-214] Retry failed payments - Jira", sessions: [
                    session("j2", "Turn the criteria into tests", at: date(12, 22, 9), turns: 5),
                    session("j1", "Does the plan cover declined cards?", at: date(12, 20, 9), turns: 2),
                ])
            }),
            ("33-suggestion-used", { scene in
                scene.bind(pullRequest, sessions: Array(pullRequestSessions().prefix(2)))
                scene.controller.view.suggestions.onUse(1)
            }),
            ("34-suggestion-dismissed", { scene in
                scene.bind(pullRequest)
                scene.controller.view.suggestions.onDismiss("checks")
            }),
            ("35-suggestions-many-sessions", { $0.bind(pullRequest, sessions: manySessions()) }),
            ("36-suggestions-yield-to-sessions", { scene in
                scene.bind(pullRequest, sessions: manySessions() + [
                    session("c9", "Check the VoiceOver labels", at: date(11, 1, 9), turns: 2),
                    session("c10", "Where is the harness saved?", at: date(10, 30, 9), turns: 1),
                ])
                scene.controller.view.sessions.onShowAll()
            }),
            ("37-suggestion-long", { scene in
                scene.bind(
                    suggested([("selection", "Work on the selected section “Offline downloads resume after…”"),
                               ("checks", "Find why build and test the macOS applica… and 4 other checks failed")]),
                    kind: "notion", label: "Downloads Spec", title: "Downloads Spec")
            }),
            ("38-suggestions-no-room", { scene in
                scene.bind(pullRequest, sessions: manySessions() + (9...14).map {
                    session("c\($0)", "Session \($0)", at: date(10, $0, 9), turns: 1)
                })
                scene.controller.view.sessions.onShowAll()
            }),
        ]
    }

    /// The window as it looks at each step of a hold. `draft` is what was typed before and `marked` the part of
    /// it that is selected; the `heard` words replace that part, or with nothing selected go after `before`.
    private static func voiceScenes() -> [(String, (WindowScene) -> Void)] {
        func scene(
            _ phase: VoicePhase, draft: String = "", heard: String? = nil, after before: String? = nil,
            replacing marked: String? = nil, message: VoiceMessage? = nil
        ) -> (WindowScene) -> Void {
            { window in
                window.bind()
                var fixture = ConversationController.VoiceFixture(phase: phase, message: message)
                if !draft.isEmpty { window.type(draft) }
                let text = draft as NSString
                let range = marked.map { text.range(of: $0) } ?? NSRange(
                    location: before.map { NSMaxRange(text.range(of: $0)) } ?? text.length, length: 0)
                window.controller.view.promptView.setSelectedRange(range)
                if let heard {
                    let edit = DictationEdit.place(heard, anchor: range, in: draft, now: draft, selection: range)
                    let lead = edit.text.hasPrefix(" ") ? 1 : 0
                    fixture.preview = (
                        text.replacingCharacters(in: edit.range, with: edit.text),
                        NSRange(location: edit.range.location + lead, length: (heard as NSString).length))
                }
                window.controller.fixtureVoice = fixture
                window.controller.voiceChanged()
            }
        }
        let draft = "Fix the Tab bug in the picker and keep Shift-Tab going back."
        return [
            ("40-voice-hint", scene(.idle)),
            ("41-voice-getting-ready", scene(.preparing(nil))),
            ("42-voice-listening-empty", scene(.listening(""))),
            ("43-voice-listening-mid-draft", scene(
                .listening("without saving the harness"), draft: draft, heard: "without saving the harness",
                after: "in the picker")),
            ("44-voice-listening-selection", scene(
                .listening("leave Escape as it is"), draft: draft, heard: "leave Escape as it is",
                replacing: "keep Shift-Tab going back")),
            ("45-voice-finishing", scene(
                .finishing("Then run the picker tests and tell me what failed"),
                heard: "Then run the picker tests and tell me what failed")),
            ("46-voice-download", scene(.preparing(.downloadingModel(0.4)))),
            ("47-voice-denied", scene(
                .idle, message: VoiceMessage(
                    text: VoiceWording.problem(.microphoneDenied), isError: true,
                    link: VoiceWording.link(.microphoneDenied)))),
        ]
    }

    private func write(_ view: NSView, background: NSColor, margin: CGFloat, _ name: String) {
        view.layoutSubtreeIfNeeded()
        let size = NSSize(width: view.bounds.width + margin * 2, height: view.bounds.height + margin * 2)
        let scale: CGFloat = 2
        guard let content = view.bitmapImageRepForCachingDisplay(in: view.bounds),
              let image = NSBitmapImageRep(
                  bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
                  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                  colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
              let context = NSGraphicsContext(bitmapImageRep: image)
        else { return }
        view.effectiveAppearance.performAsCurrentDrawingAppearance {
            view.cacheDisplay(in: view.bounds, to: content)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = context
            context.cgContext.scaleBy(x: scale, y: scale)
            background.setFill()
            NSRect(origin: .zero, size: size).fill()
            _ = content.draw(
                in: NSRect(x: margin, y: margin, width: view.bounds.width, height: view.bounds.height),
                from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            NSGraphicsContext.restoreGraphicsState()
        }
        let url = directory.appendingPathComponent("\(name).png")
        do {
            try image.representation(using: .png, properties: [:])?.write(to: url)
        } catch {
            FileHandle.standardError.write(Data("clip: \(error)\n".utf8))
            exit(1)
        }
    }
}
