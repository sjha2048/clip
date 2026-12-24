import AppKit

/// `--render-states <dir>`: fills the real views with fixture data and writes each state as a PNG
/// in light and dark. Nothing is shown, focused, or sent.
@MainActor
struct RenderStates {
    /// Swallows requests, remembering the invocation id so fixture replies can be addressed to it.
    private final class Recorder: DaemonSending {
        var invocationId = ""
        func send(_ message: ClientMessage, completion: (@MainActor @Sendable (Bool) -> Void)?) {
            if case .invoke(let id, _, _, _) = message { invocationId = id }
        }
    }

    @MainActor
    private struct Scene {
        let panel: PanelController
        let daemon: Recorder

        func deliver(_ message: [String: Any]) {
            do {
                let data = try JSONSerialization.data(withJSONObject: message)
                panel.handle(try JSONDecoder().decode(ServerMessage.self, from: data))
            } catch {
                fatalError("bad fixture: \(error)")
            }
        }

        func invoked(_ extra: [String: Any] = [:], task: [String: Any] = RenderStates.task()) {
            var result: [String: Any] = [
                "invocationId": daemon.invocationId, "bindingStatus": "bound", "task": task,
                "siblingTasks": [Any](), "pendingChanges": [Any](), "discrepancies": [Any](),
                "suggestions": [Any](), "harnessReady": true, "coverage": "full",
                "coverageLabel": "",
            ]
            result.merge(extra) { $1 }
            deliver(["type": "invoked", "result": result])
        }

        func type(_ text: String) {
            panel.textView.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
        }

        func pressReturn() {
            _ = panel.textView(panel.textView, doCommandBy: #selector(NSResponder.insertNewline(_:)))
        }
    }

    let directory: URL

    private static let pageTitle = "PAY-214 Retry failed card payments"

    private static let providerModelNames: [String: [String]] = [
        "github-copilot": [
            "gpt-6.1-sol", "gpt-6.1", "gpt-5.4-mini", "claude-fable-5.1",
            "claude-opus-4.9", "claude-sonnet-5.5", "gemini-3.5-pro",
        ],
        "oceans-llm-claude": [
            "claude-fable-5.1", "claude-opus-4.9", "claude-sonnet-5.5",
            "claude-haiku-4.5", "claude-opus-4.5",
        ],
        "oceans-llm-grok": ["grok-5", "grok-5-mini", "grok-4.2", "grok-4.2-fast"],
        "oceans": ["sonar-pro", "sonar-reasoning", "sonar"],
    ]

    private static func providerModels(_ ids: [String]) -> [ProviderModelsInfo] {
        ids.map { ProviderModelsInfo(provider: $0, models: providerModelNames[$0] ?? [], error: nil) }
    }

    private static func modelStateFixture() -> ModelStateInfo {
        let opencode = providerModels(["github-copilot", "oceans-llm-claude", "oceans-llm-grok", "oceans"])
        let omp = providerModels(["github-copilot", "oceans-llm-claude"])
        let pi = providerModels(["github-copilot", "oceans"])
        return ModelStateInfo(
            approvedProviders: [
                ApprovedProviderInfo(id: "github-copilot", hosts: ["api.githubcopilot.com"], defaultModel: "claude-sonnet-5.5"),
                ApprovedProviderInfo(id: "oceans-llm-claude", hosts: ["api.oceans.example.test"], defaultModel: "claude-opus-4.9"),
                ApprovedProviderInfo(id: "oceans-llm-grok", hosts: ["api.oceans.example.test"], defaultModel: "grok-5"),
                ApprovedProviderInfo(id: "oceans", hosts: ["api.oceans.example.test"], defaultModel: "sonar-pro"),
            ],
            harnesses: [HarnessOption(id: "opencode", label: "OpenCode"), HarnessOption(id: "omp", label: "OMP"), HarnessOption(id: "pi", label: "Pi")],
            models: omp,
            modelsByHarness: ["opencode": opencode, "omp": omp, "pi": pi],
            saved: SavedChoiceInfo(harness: "omp", model: "github-copilot/claude-sonnet-5.5"),
            effective: EffectiveChoiceInfo(
                harness: "omp", provider: "github-copilot", model: "claude-sonnet-5.5",
                selector: "github-copilot/claude-sonnet-5.5"),
            reason: nil,
            loading: false,
            droppedExtensions: nil,
            loadedExtensions: nil,
            updatedAt: 1
        )
    }

    private static func task(_ extra: [String: Any] = [:]) -> [String: Any] {
        var task: [String: Any] = [
            "taskId": "t", "artifactKey": "jira:PAY-214", "scopedKey": "jira:PAY-214", "kind": "jira",
            "label": pageTitle, "decisions": [Any](), "pendingChanges": [Any](), "runIds": [Any](),
            "returnUrl": "https://example.atlassian.net/browse/PAY-214",
        ]
        task.merge(extra) { $1 }
        return task
    }

    private func scenes() -> [(String, (Scene) -> Void)] {
        [
            ("01-compact-empty", { _ in }),
            ("02-compact-bound", { $0.invoked() }),
            ("03-compact-prompt", { scene in
                scene.invoked()
                scene.type("Does the retry plan cover declined cards?")
            }),
            ("04-ade-overlay", { scene in
                scene.deliver(["type": "pty_sessions", "sessions": [[
                    "taskId": "t",
                    "title": Self.pageTitle,
                    "url": "https://example.atlassian.net/browse/PAY-214",
                    "harness": "omp",
                    "cwd": "/Users/dev/code/billing",
                    "repoRoot": "/Users/dev/code/billing",
                    "state": "running",
                    "exitCode": NSNull(),
                    "createdAt": 1,
                    "lastActivityAt": 2,
                ]]])
                scene.invoked(task: Self.task(["harnessSessionId": "sess-1"]))
                scene.panel.toggleDetails()
            }),
            ("06-compact-existing-model", { scene in
                scene.deliver(["type": "pty_sessions", "sessions": [[
                    "taskId": "t",
                    "title": Self.pageTitle,
                    "url": "https://example.atlassian.net/browse/PAY-214",
                    "harness": "pi",
                    "provider": "approved-gateway",
                    "model": "gateway-model",
                    "modelSelector": "approved-gateway/gateway-model",
                    "cwd": "/Users/dev/code/billing",
                    "repoRoot": "/Users/dev/code/billing",
                    "state": "running",
                    "exitCode": NSNull(),
                    "createdAt": 1,
                    "lastActivityAt": 2,
                ]]])
                scene.invoked(task: Self.task(["harnessSessionId": "sess-1"]))
            }),
        ]
    }

    /// AppKit draws accent-colored buttons gray in a window without the keyboard, and these windows
    /// never get it. Make them draw as the open panel does. Affects this render process only.
    private static func drawPanelsAsActive() {
        let answer: @convention(block) (AnyObject) -> Bool = { _ in true }
        for name in ["hasKeyAppearance", "_hasKeyAppearance", "_hasActiveAppearance"] {
            class_replaceMethod(ClipPanel.self, NSSelectorFromString(name), imp_implementationWithBlock(answer), "B@:")
        }
    }

    func run() {
        Self.drawPanelsAsActive()
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            FileHandle.standardError.write(Data("clip: \(error)\n".utf8))
            exit(1)
        }
        for appearance in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance.1)
            for (name, fill) in scenes() {
                let daemon = Recorder()
                let panel = PanelController(daemon: daemon)
                panel.offscreen = true
                panel.fixtureSource = ("Google Chrome", .tab(url: "https://example.atlassian.net/browse/PAY-214", title: Self.pageTitle))
                panel.present()
                panel.updateModelState(Self.modelStateFixture())
                fill(Scene(panel: panel, daemon: daemon))
                write(panel.panel.contentView!, background: .underPageBackgroundColor, margin: 16, "\(name)-\(appearance.0)")
            }
            let hotKey = HotKeyController { _ in }
            let settings = SettingsController(hotKey: hotKey)
            settings.updateModelState(Self.modelStateFixture())
            write(settings.snapshotView(), background: .windowBackgroundColor, margin: 0, "05-settings-\(appearance.0)")
            renderPickerScenes(appearance: appearance.0)
        }
    }

    private func renderPickerScenes(appearance: String) {
        let state = Self.modelStateFixture()
        let width = ModelPickerView.preferredWidth
        let configs: [(name: String, query: String, footer: [String], reason: String?)] = [
            (
                "07-model-picker", "",
                ["Applies to new sessions.", "This session keeps Pi · gateway-model."],
                "Saved model \"github-copilot/claude-sonnet-5.5\" is not available; using an approved backup."
            ),
            ("08-model-picker-filtered", "OCEANS claude", ["Applies to new sessions."], nil),
        ]
        for config in configs {
            let picker = ModelPickerView(frame: NSRect(x: 0, y: 0, width: width, height: 400))
            picker.update(
                state: state, selectedHarness: "opencode",
                selectedSelector: "oceans-llm-claude/claude-opus-4.9",
                footerLines: config.footer, reason: config.reason)
            picker.query = config.query
            let height = picker.contentHeight(forWidth: width)
            picker.frame = NSRect(x: 0, y: 0, width: width, height: height)
            picker.layoutSubtreeIfNeeded()
            picker.moveHighlight(0)
            picker.layoutSubtreeIfNeeded()
            write(picker, background: .windowBackgroundColor, margin: 16, "\(config.name)-\(appearance)")
        }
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
