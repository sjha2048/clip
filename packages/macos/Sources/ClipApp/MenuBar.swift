import AppKit

/// Where a menu item or a notification leads: a task, or one of its conversations.
struct TaskReference {
    let taskId: String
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
    var onDiagnostics: () -> Void = {}
    var onSetup: () -> Void = {}
    var onWillOpen: () -> Void = {}
    var hotKeyDescription: () -> (shortcut: String, problem: String?) = { ("", nil) }

    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var status: MenuStatus?
    /// Waiting first, then running, then the latest.
    private var conversations: [ConversationSummary] = []
    private var finishedUnseen = 0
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

    /// Running and waiting conversations, for the diagnostics report.
    var sessionCounts: (open: Int, waiting: Int) {
        (conversations.count { $0.status.isRunning }, conversations.count { $0.status == .waiting })
    }
    /// Finished conversations that were not opened yet: one dot regardless of count.
    func setFinishedUnseen(_ count: Int) {
        guard finishedUnseen != count else { return }
        finishedUnseen = count
        updateBadge()
    }

    /// Re-renders the badge after a hotkey or status change.
    func updateBadge() {
        let waiting = (status?.needsInput.count ?? 0) + conversations.count { $0.status == .waiting }
        let badge = MenuBarBadge(
            waiting: waiting,
            finishedUnseen: finishedUnseen,
            shortcutUnavailable: hotKeyDescription().problem != nil)
        let image = Self.statusImage(for: badge)
        image?.isTemplate = true
        item.button?.image = image
        item.button?.title = badge.title(isDev: ClipVariant.isDev)
        item.button?.setAccessibilityLabel(badge.accessibilityLabel)
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        rebuild()
    }

    func menuWillOpen(_ menu: NSMenu) {
        onWillOpen()
    }

    private func rebuild() {
        menu.removeAllItems()
        addSection("Needs input", conversations.filter { $0.status == .waiting }, drafts: status?.needsInput ?? [])
        addSection("Running", conversations.filter { $0.status.isRunning && $0.status != .waiting })
        addSection("Recently finished", conversations.filter { !$0.status.isRunning })

        if menu.items.isEmpty { menu.addItem(disabled("No tasks yet")) }

        menu.addItem(.separator())
        let hotKey = hotKeyDescription()
        menu.addItem(ClosureMenuItem("Open Panel (\(hotKey.shortcut))") { [weak self] in self?.onOpenPanel() })
        if let problem = hotKey.problem {
            let warning = disabled(problem)
            warning.image = NSImage(systemSymbolName: "exclamationmark.triangle", accessibilityDescription: "Warning")
            menu.addItem(warning)
        }
        menu.addItem(ClosureMenuItem("Set Up Clip…") { [weak self] in self?.onSetup() })
        menu.addItem(ClosureMenuItem("Settings…") { [weak self] in self?.onSettings() })
        menu.addItem(ClosureMenuItem("Copy Diagnostics…") { [weak self] in self?.onDiagnostics() })
        if !connected {
            menu.addItem(disabled(Helpers.missingDaemonMessage ?? "Clip isn't responding"))
        }
        menu.addItem(.separator())
        menu.addItem(ClosureMenuItem("Quit Clip") { NSApp.terminate(nil) })
    }

    private func addSection(_ title: String, _ conversations: [ConversationSummary], drafts: [MenuStatus.Entry] = []) {
        if drafts.isEmpty, conversations.isEmpty { return }
        menu.addItem(.sectionHeader(title: title))
        for conversation in conversations.prefix(8) {
            var text = "\(conversation.pageLabel): \(conversation.title)"
            if conversation.status == .failed { text = "Failed: \(text)" }
            if conversation.status == .stopped { text = "Stopped: \(text)" }
            let reference = TaskReference(taskId: conversation.taskId, conversationId: conversation.conversationId)
            menu.addItem(entry(text, opening: reference))
        }
        for draft in drafts.prefix(8) {
            let line = draft.approvals.first?.summary.split(whereSeparator: \.isNewline).first
            let text = line.map { "\(draft.task.label): \($0)" } ?? draft.task.label
            let reference = TaskReference(taskId: draft.task.taskId, conversationId: draft.conversationId)
            menu.addItem(entry(text, opening: reference))
        }
    }

    private func entry(_ text: String, opening reference: TaskReference) -> NSMenuItem {
        ClosureMenuItem(text.count > 64 ? "\(text.prefix(63))…" : text) { [weak self] in
            self?.onOpenTask(reference)
        }
    }

    /// The status item's icon, with a small top-right dot while a finished session was not opened.
    static func statusImage(for badge: MenuBarBadge) -> NSImage? {
        let label = badge.accessibilityLabel
        if badge.shortcutUnavailable {
            guard let symbol = NSImage(
                systemSymbolName: "exclamationmark.triangle", accessibilityDescription: label)
            else { return nil }
            guard badge.showsFinishedDot else { return symbol }
            let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
                symbol.draw(in: NSRect(x: 1, y: 1, width: 16, height: 16))
                Self.drawFinishedDot()
                return true
            }
            image.isTemplate = true
            image.accessibilityDescription = label
            return image
        }
        return makeMonogramTemplateIcon(
            accessibilityDescription: label, finishedUnseen: badge.showsFinishedDot)
    }

    /// Crisp 18x18pt template icon of the M4 Docked C| monogram for macOS light/dark menu bars.
    private static func makeMonogramTemplateIcon(
        accessibilityDescription: String, finishedUnseen: Bool = false
    ) -> NSImage {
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
            if finishedUnseen { Self.drawFinishedDot() }
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = accessibilityDescription
        return image
    }

    /// A small dot at the top-right corner, with a clear gap so it reads separately from the glyph.
    private static func drawFinishedDot() {
        let dot = NSRect(x: 15.0, y: 15.0, width: 3.0, height: 3.0)
        if let context = NSGraphicsContext.current?.cgContext {
            context.saveGState()
            context.setBlendMode(.clear)
            context.fillEllipse(in: dot.insetBy(dx: -0.75, dy: -0.75))
            context.restoreGState()
        }
        NSColor.black.setFill()
        NSBezierPath(ovalIn: dot).fill()
    }

    private func disabled(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }
}
