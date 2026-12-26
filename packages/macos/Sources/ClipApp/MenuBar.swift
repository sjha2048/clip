import AppKit

/// Identifies one task (and optionally run) for menu items and notifications.
struct TaskReference {
    let taskId: String
    let runId: String?
    let returnUrl: String?
    /// Set for a conversation of the new window.
    var conversationId: String?
}

private final class ClosureMenuItem: NSMenuItem {
    private let handler: () -> Void

    init(_ title: String, handler: @escaping () -> Void) {
        self.handler = handler
        super.init(title: title, action: #selector(fire), keyEquivalent: "")
        target = self
    }

    required init(coder: NSCoder) { fatalError("not used") }

    @objc private func fire() { handler() }
}

@MainActor
final class MenuBarController: NSObject, NSMenuDelegate {
    var onOpenPanel: () -> Void = {}
    var onOpenTask: (TaskReference) -> Void = { _ in }
    var onSettings: () -> Void = {}
    var onWillOpen: () -> Void = {}
    var hotKeyDescription: () -> (shortcut: String, problem: String?) = { ("", nil) }

    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var status: MenuStatus?
    /// Waiting first, then running, then the latest; empty with the old window.
    private var conversations: [ConversationSummary] = []
    private var connected = false

    override init() {
        super.init()
        item.button?.imagePosition = .imageLeading
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        updateBadge()
    }

    func update(_ status: MenuStatus) {
        self.status = status
        updateBadge()
    }

    func update(_ conversations: [ConversationSummary]) {
        self.conversations = conversations
        updateBadge()
    }

    func setConnected(_ connected: Bool) {
        self.connected = connected
    }

    /// Re-renders the badge after a hotkey or status change.
    func updateBadge() {
        let waiting = (status?.needsInput.count ?? 0) + conversations.count { $0.status == .waiting }
        let conflicted = hotKeyDescription().problem != nil
        let label = waiting > 0 ? "Clip, \(waiting) waiting for you" : conflicted ? "Clip, shortcut unavailable" : "Clip"
        let image: NSImage? = conflicted
            ? NSImage(systemSymbolName: "exclamationmark.triangle", accessibilityDescription: label)
            : Self.makeMonogramTemplateIcon(accessibilityDescription: label)
        image?.isTemplate = true
        item.button?.image = image
        var title = ClipVariant.isDev ? " DEV" : ""
        if waiting > 0 { title += " \(waiting)" }
        item.button?.title = title
        item.button?.setAccessibilityLabel(label)
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        rebuild()
    }

    func menuWillOpen(_ menu: NSMenu) {
        onWillOpen()
    }

    private func rebuild() {
        menu.removeAllItems()
        addSection("Needs input", status?.needsInput ?? [], conversations.filter { $0.status == .waiting })
        addSection("Running", status?.running ?? [], conversations.filter { $0.status.isRunning && $0.status != .waiting })
        addSection("Recently finished", status?.recentlyFinished ?? [], conversations.filter { !$0.status.isRunning })

        if menu.items.isEmpty { menu.addItem(disabled("No tasks yet")) }

        menu.addItem(.separator())
        let hotKey = hotKeyDescription()
        menu.addItem(ClosureMenuItem("Open Panel (\(hotKey.shortcut))") { [weak self] in self?.onOpenPanel() })
        if let problem = hotKey.problem {
            let warning = disabled(problem)
            warning.image = NSImage(systemSymbolName: "exclamationmark.triangle", accessibilityDescription: "Warning")
            menu.addItem(warning)
        }
        menu.addItem(ClosureMenuItem("Settings…") { [weak self] in self?.onSettings() })
        if !connected {
            menu.addItem(disabled(Helpers.missingDaemonMessage ?? "Clip isn't responding"))
        }
        menu.addItem(.separator())
        menu.addItem(ClosureMenuItem("Quit Clip") { NSApp.terminate(nil) })
    }

    private func addSection(_ title: String, _ entries: [MenuStatus.Entry], _ conversations: [ConversationSummary]) {
        if entries.isEmpty, conversations.isEmpty { return }
        menu.addItem(.sectionHeader(title: title))
        for conversation in conversations.prefix(8) {
            var text = "\(conversation.pageLabel): \(conversation.title)"
            if conversation.status == .failed { text = "Failed: \(text)" }
            if conversation.status == .stopped { text = "Stopped: \(text)" }
            let reference = TaskReference(
                taskId: conversation.taskId, runId: nil, returnUrl: nil, conversationId: conversation.conversationId)
            menu.addItem(entry(text, opening: reference))
        }
        for entry in entries.prefix(8) {
            let detail = entry.pendingRequest?.title ?? entry.approvals?.first?.summary ?? entry.run?.prompt ?? ""
            let line = detail.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
            var text = line.isEmpty ? entry.task.label : "\(entry.task.label): \(line)"
            if entry.run?.status == "unknown" { text = "Outcome unknown: \(text)" }
            let reference = TaskReference(
                taskId: entry.task.taskId,
                runId: entry.pendingRequest?.runId ?? entry.approvals?.first?.runId ?? entry.run?.runId,
                returnUrl: entry.task.returnUrl)
            menu.addItem(self.entry(text, opening: reference))
        }
    }

    private func entry(_ text: String, opening reference: TaskReference) -> NSMenuItem {
        ClosureMenuItem(text.count > 64 ? "\(text.prefix(63))…" : text) { [weak self] in
            self?.onOpenTask(reference)
        }
    }

    /// Crisp 18x18pt template icon of the M4 Docked C| monogram for macOS light/dark menu bars.
    private static func makeMonogramTemplateIcon(accessibilityDescription: String) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            NSColor.black.setFill()
            // Geometric C: x in [2.5..10.5], y in [3..15], 2.5pt stroke
            let cPath = NSBezierPath()
            cPath.move(to: NSPoint(x: 10.5, y: 15.0))
            cPath.line(to: NSPoint(x: 2.5, y: 15.0))
            cPath.line(to: NSPoint(x: 2.5, y: 3.0))
            cPath.line(to: NSPoint(x: 10.5, y: 3.0))
            cPath.line(to: NSPoint(x: 10.5, y: 5.5))
            cPath.line(to: NSPoint(x: 5.0, y: 5.5))
            cPath.line(to: NSPoint(x: 5.0, y: 12.5))
            cPath.line(to: NSPoint(x: 10.5, y: 12.5))
            cPath.close()
            cPath.fill()

            // Docked right bar: x in [12.5..15.5], y in [3..15]
            NSBezierPath(rect: NSRect(x: 12.5, y: 3.0, width: 3.0, height: 12.0)).fill()
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = accessibilityDescription
        return image
    }

    private func disabled(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }
}
