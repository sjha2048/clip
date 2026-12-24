import AppKit

/// State for one opening of the panel. Replies are only applied to the invocation that asked.
@MainActor
final class Invocation {
    let id = UUID().uuidString.lowercased()
    let appName: String
    let bundleId: String?
    /// Set when opened for one specific task (menu bar / notification): nothing is captured.
    let requestedTaskId: String?
    var returnUrl: String?
    var capture: Capture?
    var result: InvocationResult?
    var task: DurableTask?
    /// A compact action ran before binding finished.
    var queued = false
    /// Prompt submitted with a queued Return; nil for a queued Terminal open.
    var queuedPrompt: String?
    var queuedSubmits = false
    var bindingError: String?
    var bindingAttempt = 0

    init(app: NSRunningApplication?, requestedTaskId: String? = nil) {
        appName = app?.localizedName ?? "Scratch"
        bundleId = app?.bundleIdentifier
        self.requestedTaskId = requestedTaskId
    }

    init(appName: String) {
        self.appName = appName
        bundleId = nil
        requestedTaskId = nil
    }

    var boundTaskId: String? { task?.taskId ?? requestedTaskId ?? result?.task.taskId }

    func clearQueued() {
        queued = false
        queuedPrompt = nil
        queuedSubmits = false
    }

    var captureURL: String? {
        if case .tab(let url, _) = capture { return url }
        return returnUrl ?? task?.returnUrl
    }

    var captureTitle: String? {
        if case .tab(_, let title) = capture, !title.isEmpty { return title }
        return task?.label
    }
}

@MainActor
final class PanelController: NSObject, NSTextViewDelegate, NSWindowDelegate {
    private static let compactWidth: CGFloat = 640
    private static let adeWidth: CGFloat = 960
    private static let adeHeight: CGFloat = 640
    private static let dockWidth: CGFloat = 560
    private static let railWidth: CGFloat = 210
    private static let padding: CGFloat = 14
    private static let inputInset: CGFloat = 4

    let panel = ClipPanel(width: PanelController.compactWidth)
    /// Nil in benchmark mode: no capture and no daemon traffic.
    private let daemon: DaemonSending?
    /// Set by `--render-states`: the views are filled but no window is ever shown.
    var offscreen = false
    var fixtureSource: (appName: String, capture: Capture?)?
    var onBackgroundFailure: (_ message: String, _ taskId: String) -> Void = { _, _ in }

    private var current = Invocation(app: nil)
    private var previousApp: NSRunningApplication?
    var frontmostApplication: () -> NSRunningApplication? = { NSWorkspace.shared.frontmostApplication }
    var clipboardText: () -> String? = { NSPasteboard.general.string(forType: .string) }

    private var expanded = false {
        didSet {
            panel.passEscapeToContent = expanded
            if expanded, modelPicker.isOpen {
                modelPicker.dismiss(restoreFocus: false)
            }
        }
    }
    private var isDocked = false
    private var isHidingPanel = false
    private var showRail = true
    private var savedAdeFrame: NSRect?
    private var notice: String?

    private var ptySessions: [PtySessionInfo] = []
    private var activePtyTaskId: String?
    private var activeTitle: String = ""
    private var activeUrl: String?
    private var activeRepoRoot: String?
    private var activeCwd: String?
    private var activeHarness: String?
    private var modelState: ModelStateInfo?
    private var pickerHarness: String?
    private var pickerHarnessTouched = false
    private lazy var modelPicker: ModelPickerController = {
        let picker = ModelPickerController()
        picker.setAppearance(NSAppearance(named: .darkAqua))
        picker.onPick = { [weak self] harness, selector in
            self?.pickModel(harness: harness, selector: selector)
        }
        picker.onHarnessChange = { [weak self] harness in
            self?.pickHarness(harness)
        }
        picker.onClose = { [weak self] restoreFocus in
            self?.modelPickerDidClose(restoreFocus: restoreFocus)
        }
        return picker
    }()
    private var clipboardResetTask: Task<Void, Never>?
    /// Unsent compact prompts kept per task while the terminal is showing.
    private var keptDrafts: [String: String] = [:]
    /// Task whose draft is awaiting the terminal page's paste decision.
    private var draftInsertInFlight: String?

    // Views, built once so that opening is warm.
    private let sessionRail = SessionRailView()
    private var railWidthConstraint: NSLayoutConstraint!
    private let mainArea = NSView()

    // Compact mode views
    private let compactContainer = NSView()
    private let compactHeaderRow = NSStackView()
    private let compactSourceLabel = Views.label(13, weight: .semibold)
    private let compactTitleLabel = Views.label(12.5, weight: .regular, color: Palette.secondary)
    private let compactCoverageLabel = Views.label(12, weight: .regular, color: Palette.secondary)
    private var compactOpenAdeButton: ActionButton!
    private let compactColumn = Views.column(spacing: 10)
    private var compactModelRow: NSStackView!
    private var compactModelChip: ActionButton!
    private var compactSessionRow: NSView!
    private var compactSessionLabel: NSTextField!
    let textView = PromptTextView(frame: NSRect(x: 0, y: 0, width: PanelController.compactWidth - 28, height: 33))
    private let inputScroll = NSScrollView()
    private var inputHeight: NSLayoutConstraint!
    private let statusLabel = Views.wrapping(11.5, color: Palette.secondary, lines: 3, weight: .regular)
    private let statusIcon = NSImageView()
    private var retryButton: ActionButton!
    private var statusRow: NSStackView!

    // ADE Overlay mode views (32px top bar + TerminalWebView)
    private let adeContainer = NSView()
    private let adeTopBar = NSView()
    private var railButton: ActionButton!
    private let badgeLabel = Views.label(12, weight: .medium, color: Palette.primary)
    private var clipboardButton: ActionButton!
    private var insertDraftButton: ActionButton!
    private var compactButton: ActionButton!
    private var dockButton: ActionButton!
    private var closeButton: ActionButton!
    private let terminalView = TerminalWebView()

    init(daemon: DaemonSending?) {
        self.daemon = daemon
        super.init()
        buildViews()

        panel.delegate = self
        panel.onEscape = { [weak self] in
            guard let self else { return }
            if self.modelPicker.isOpen {
                self.modelPicker.dismiss(restoreFocus: true)
            } else {
                self.hide(restoreFocus: true)
            }
        }
        panel.onClose = { [weak self] in self?.hide(restoreFocus: true) }
        panel.onToggleDetails = { [weak self] in self?.toggleDetails() }
        panel.onToggleRail = { [weak self] in self?.toggleRail() }
        panel.onToggleWorkspace = { [weak self] in self?.toggleDetails() }
        panel.onCopy = { [weak self] in
            guard let self, self.expanded else { return false }
            self.terminalView.copySelection()
            return true
        }
        panel.onPaste = { [weak self] in
            guard let self, self.expanded else { return false }
            return self.pasteClipboardToActivePty()
        }

        sessionRail.onSelect = { [weak self] session in
            self?.switchToSession(session)
        }
        sessionRail.onNewSession = { [weak self] in
            self?.createScratchSession()
        }
        sessionRail.onKill = { [weak self] taskId in
            self?.killSession(taskId)
        }

        terminalView.onReady = { [weak self] cols, rows in
            guard let self, let taskId = self.activePtyTaskId else { return }
            self.daemon?.send(.ptyResize(taskId: taskId, cols: cols, rows: rows))
        }
        terminalView.onInput = { [weak self] data in
            guard let self, let taskId = self.activePtyTaskId else { return }
            self.daemon?.send(.ptyInput(taskId: taskId, data: data, encoding: "utf8"))
        }
        terminalView.onBinaryInput = { [weak self] b64 in
            guard let self, let taskId = self.activePtyTaskId else { return }
            self.daemon?.send(.ptyInput(taskId: taskId, data: b64, encoding: "base64"))
        }
        terminalView.onResize = { [weak self] cols, rows in
            guard let self, let taskId = self.activePtyTaskId else { return }
            self.daemon?.send(.ptyResize(taskId: taskId, cols: cols, rows: rows))
        }

        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.processIdentifier != getpid()
            else { return }
            MainActor.assumeIsolated { self?.previousApp = app }
        }

        render()
    }

    // MARK: - Window Delegate

    /// Clicking anywhere outside Clip dismisses the overlay without killing background PTY sessions.
    func windowDidResignKey(_ notification: Notification) {
        guard !offscreen, panel.isVisible else { return }
        // The picker popover is its own key window. Losing key to it must never hide Clip.
        // When focus goes to another app instead, the picker close handler hides Clip.
        if modelPicker.isOpen { return }
        hide(restoreFocus: false)
    }

    /// True when the overlay is currently open and displaying this PTY session.
    func isViewing(taskId: String) -> Bool {
        panel.isVisible && expanded && activePtyTaskId == taskId
    }

    func windowDidResize(_ notification: Notification) {
        if expanded, !isDocked, panel.isVisible {
            savedAdeFrame = panel.frame
        }
    }

    // MARK: - Summon / Dismiss

    /// Global hotkey entry point: always toggles open or closed even when xterm.js has focus.
    func toggle() {
        if panel.isVisible {
            hide(restoreFocus: true)
        } else {
            present()
        }
    }

    var isInputReady: Bool {
        panel.isKeyWindow && panel.firstResponder === textView && textView.isEditable
    }

    /// Hotkey / menu entry point.
    func present() {
        if modelPicker.isOpen {
            modelPicker.dismiss(restoreFocus: true)
        }
        if panel.isVisible {
            if panel.isKeyWindow {
                if expanded { terminalView.focusTerminal() } else { panel.makeFirstResponder(textView) }
                return
            }
        }
        rememberPreviousApp()
        let invocation = fixtureSource.map { Invocation(appName: $0.appName) } ?? Invocation(app: previousApp)
        current = invocation
        startCapture(invocation)
        notice = nil
        expanded = false
        setText("")
        render()
        showPanel()
        daemon?.send(.ptyList)
        if invocation.capture != nil { captureResolved(invocation) }
    }

    /// Opens a specific task directly in ADE Overlay mode (from menu bar / notification).
    func open(taskId: String, runId: String?, returnUrl: String?) {
        rememberPreviousApp()
        let invocation = Invocation(app: previousApp, requestedTaskId: taskId)
        invocation.returnUrl = returnUrl
        current = invocation
        notice = nil
        expanded = true
        setText("")
        showPanel()
        daemon?.send(.ptyList)
        sendInvoke(invocation)
        let existing = ptySessions.first(where: { $0.taskId == taskId })
        attachPty(
            taskId: taskId,
            prompt: nil,
            url: existing?.url ?? returnUrl,
            title: existing?.title ?? taskId,
            cwd: existing?.cwd,
            harness: existing?.harness
        )
        render()
    }

    /// Hides the overlay without killing the background PTY session.
    func hide(restoreFocus: Bool) {
        guard panel.isVisible, !isHidingPanel else { return }
        isHidingPanel = true
        defer { isHidingPanel = false }
        if modelPicker.isOpen {
            modelPicker.dismiss(restoreFocus: false)
        }
        current.clearQueued()
        if let taskId = activePtyTaskId {
            daemon?.send(.ptyDetach(taskId: taskId))
            activePtyTaskId = nil
        }
        panel.orderOut(nil)
        if restoreFocus { restorePreviousApp() }
    }

    func toggleDetails() {
        if expanded {
            let compactTaskId = current.boundTaskId
                ?? (activePtyTaskId?.hasPrefix("scratch-") == true ? activePtyTaskId : nil)
            if !isDocked, panel.isVisible { savedAdeFrame = panel.frame }
            if let taskId = activePtyTaskId {
                daemon?.send(.ptyDetach(taskId: taskId))
                activePtyTaskId = nil
            }
            expanded = false
            if let compactTaskId { restoreDraft(for: compactTaskId) }
            if !offscreen { positionPanel(forExpanded: false) }
            render()
            panel.makeFirstResponder(textView)
        } else {
            stashDraft(for: current.boundTaskId)
            expanded = true
            if !offscreen { positionPanel(forExpanded: true) }
            if let taskId = current.boundTaskId {
                attachPty(
                    taskId: taskId,
                    prompt: nil,
                    url: current.captureURL,
                    title: current.captureTitle ?? taskId
                )
            }
            render()
            if !offscreen {
                terminalView.focusTerminal()
                terminalView.fit()
            }
        }
    }

    private func toggleRail() {
        guard expanded else { return }
        showRail.toggle()
        if isDocked, !offscreen { positionPanel(forExpanded: true) }
        render()
        terminalView.fit()
    }

    private func toggleDock() {
        if !expanded {
            stashDraft(for: current.boundTaskId)
            expanded = true
        }
        isDocked.toggle()
        if !offscreen { positionPanel(forExpanded: true) }
        render()
        terminalView.fit()
    }

    private var isShown: Bool { offscreen || panel.isVisible }

    private func showPanel() {
        if offscreen { return }
        positionPanel(forExpanded: expanded)
        panel.animationBehavior = .none
        panel.makeKeyAndOrderFront(nil)
        if expanded {
            terminalView.focusTerminal()
            terminalView.fit()
        } else {
            panel.makeFirstResponder(textView)
        }
    }

    private func positionPanel(forExpanded: Bool) {
        guard let screen = NSScreen.main ?? NSScreen.screens.first else { return }
        let visible = screen.visibleFrame
        if forExpanded {
            if isDocked {
                let desiredWidth = showRail ? Self.dockWidth + Self.railWidth : Self.dockWidth
                let w = min(desiredWidth, visible.width - 24)
                let h = visible.height - 24
                let frame = NSRect(x: visible.maxX - w - 12, y: visible.minY + 12, width: w, height: h)
                panel.setFrame(frame, display: panel.isVisible)
            } else if let saved = savedAdeFrame {
                panel.setFrame(saved, display: panel.isVisible)
            } else {
                let w = min(Self.adeWidth, visible.width - 48)
                let h = min(Self.adeHeight, visible.height - 80)
                let x = visible.midX - w / 2
                let y = visible.midY - h / 2
                panel.setFrame(NSRect(x: x, y: y, width: w, height: h), display: panel.isVisible)
            }
        } else {
            panel.contentView?.layoutSubtreeIfNeeded()
            let h = max(110, compactColumn.fittingSize.height + compactHeaderRow.fittingSize.height + Self.padding * 2 + 12)
            let top = visible.maxY - visible.height * 0.18
            panel.setFrame(
                NSRect(x: visible.midX - Self.compactWidth / 2, y: top - h, width: Self.compactWidth, height: h),
                display: panel.isVisible
            )
        }
    }

    private func rememberPreviousApp() {
        if let front = frontmostApplication(), front.processIdentifier != getpid() {
            previousApp = front
        }
    }

    private func restorePreviousApp() {
        guard let previousApp, !previousApp.isTerminated else { return }
        previousApp.activate()
    }

    // MARK: - Capture & Binding

    private func startCapture(_ invocation: Invocation) {
        guard daemon != nil else { return }
        if let fixtureSource {
            invocation.capture = fixtureSource.capture
            return
        }
        guard let bundleId = invocation.bundleId, BrowserCapture.isBrowser(bundleId) else {
            invocation.capture = .notBrowser
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let capture = BrowserCapture.capture(bundleId: bundleId)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    invocation.capture = capture
                    self?.captureResolved(invocation)
                }
            }
        }
    }

    private func captureResolved(_ invocation: Invocation) {
        guard invocation === current, isShown else { return }
        sendInvoke(invocation)
        render()
    }

    private func sendInvoke(_ invocation: Invocation) {
        guard let daemon else { return }
        invocation.bindingError = nil
        invocation.bindingAttempt += 1
        let attempt = invocation.bindingAttempt
        var url: String?
        var title: String?
        if case .tab(let tabURL, let tabTitle) = invocation.capture {
            url = tabURL
            title = tabTitle
        }
        daemon.send(.invoke(invocationId: invocation.id, url: url, title: title, taskId: invocation.requestedTaskId)) {
            [weak self] ok in
            if !ok { self?.bindingFailed(invocation, Helpers.unreachableMessage) }
        }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            if invocation.bindingAttempt == attempt, invocation.bindingError == nil, invocation.result == nil {
                self?.bindingFailed(invocation, "Clip took too long to read the page. Try again.")
            }
        }
    }

    private func bindingFailed(_ invocation: Invocation, _ message: String) {
        guard invocation === current, invocation.result == nil, invocation.task == nil else { return }
        invocation.bindingError = message
        render()
    }

    private func invoked(_ result: InvocationResult) {
        let invocation = current
        guard result.invocationId == invocation.id else { return }
        if let requested = invocation.requestedTaskId, result.task.taskId != requested { return }

        invocation.result = result
        invocation.bindingError = nil

        if result.bindingStatus == "ambiguous" {
            invocation.clearQueued()
            notice = "Multiple browser profiles match this page — pick a session from Agents or open the target profile."
            if isShown { render() }
            return
        }

        invocation.task = result.task

        guard isShown else {
            invocation.clearQueued()
            return
        }

        if invocation.queued {
            let submits = invocation.queuedSubmits
            let prompt = submits ? invocation.queuedPrompt : nil
            invocation.clearQueued()
            if submits {
                dropDraft(for: result.task.taskId)
            } else {
                stashDraft(for: result.task.taskId)
            }
            launchOverlay(
                taskId: result.task.taskId,
                prompt: prompt?.isBlank == false ? prompt : nil,
                url: invocation.captureURL ?? result.task.returnUrl,
                title: invocation.captureTitle ?? result.task.label
            )
            return
        }

        if expanded {
            stashDraft(for: result.task.taskId)
        } else {
            restoreDraft(for: result.task.taskId)
        }

        let hasExistingSession =
            ptySessions.contains(where: { $0.taskId == result.task.taskId })
            || result.task.harnessSessionId != nil
            || !(result.task.runIds ?? []).isEmpty
            || result.activeRun != nil

        if !offscreen, !expanded, hasExistingSession,
           textView.string.isBlank, keptDrafts[result.task.taskId] == nil {
            launchOverlay(
                taskId: result.task.taskId,
                prompt: nil,
                url: invocation.captureURL ?? result.task.returnUrl,
                title: invocation.captureTitle ?? result.task.label
            )
            return
        }

        if expanded, activePtyTaskId == result.task.taskId {
            activeTitle = result.task.label
            activeUrl = invocation.captureURL ?? result.task.returnUrl
        }
        render()
    }

    // MARK: - PTY Session Lifecycle

    /// Return submits the compact prompt to the task's harness.
    private func launchFromCompact() {
        guard daemon != nil else { return }
        let rawPrompt = textView.string.trimmed
        let prompt: String? = rawPrompt.isEmpty ? nil : rawPrompt

        if let task = current.task {
            dropDraft(for: task.taskId)
            launchOverlay(
                taskId: task.taskId,
                prompt: prompt,
                url: current.captureURL ?? task.returnUrl,
                title: current.captureTitle ?? task.label
            )
            return
        }

        if current.bindingError != nil {
            let scratchId = "scratch-\(UUID().uuidString.lowercased().prefix(8))"
            current.clearQueued()
            dropDraft(for: scratchId)
            launchOverlay(
                taskId: scratchId,
                prompt: prompt,
                url: current.captureURL,
                title: current.captureTitle ?? "Scratch"
            )
            return
        }

        current.queued = true
        current.queuedPrompt = prompt
        current.queuedSubmits = true
        render()
    }

    /// The Terminal button opens the terminal without submitting; typed text becomes a kept draft.
    private func openTerminalFromCompact() {
        guard daemon != nil else { return }

        if let task = current.task {
            stashDraft(for: task.taskId)
            launchOverlay(
                taskId: task.taskId,
                prompt: nil,
                url: current.captureURL ?? task.returnUrl,
                title: current.captureTitle ?? task.label
            )
            return
        }

        if current.bindingError != nil {
            let scratchId = "scratch-\(UUID().uuidString.lowercased().prefix(8))"
            current.clearQueued()
            stashDraft(for: scratchId)
            launchOverlay(
                taskId: scratchId,
                prompt: nil,
                url: current.captureURL,
                title: current.captureTitle ?? "Scratch"
            )
            return
        }

        current.queued = true
        current.queuedPrompt = nil
        current.queuedSubmits = false
        render()
    }

    /// Keeps a non-blank compact prompt for the task and clears the field.
    private func stashDraft(for taskId: String?) {
        guard let taskId, !textView.string.isBlank else { return }
        keptDrafts[taskId] = textView.string
        setText("")
        updateDraftButton()
    }

    /// Restores a kept draft into an empty compact field.
    private func restoreDraft(for taskId: String) {
        guard textView.string.isEmpty, let draft = keptDrafts[taskId] else { return }
        setText(draft)
    }

    private func dropDraft(for taskId: String) {
        keptDrafts.removeValue(forKey: taskId)
        updateDraftButton()
    }

    private func launchOverlay(taskId: String, prompt: String?, url: String?, title: String?) {
        expanded = true
        setText("")
        if !offscreen { positionPanel(forExpanded: true) }
        attachPty(taskId: taskId, prompt: prompt, url: url, title: title)
        render()
        if !offscreen {
            terminalView.focusTerminal()
            terminalView.fit()
        }
    }

    private func attachPty(
        taskId: String,
        prompt: String?,
        url: String?,
        title: String?,
        cwd: String? = nil,
        harness: String? = nil
    ) {
        if let prev = activePtyTaskId, prev != taskId {
            daemon?.send(.ptyDetach(taskId: prev))
        }
        terminalView.reset()
        activePtyTaskId = taskId
        activeTitle = title ?? taskId
        activeUrl = url
        if let existing = ptySessions.first(where: { $0.taskId == taskId }) {
            activeRepoRoot = existing.repoRoot
            activeCwd = existing.cwd
            activeHarness = existing.harness
        } else {
            activeRepoRoot = nil
            activeCwd = cwd
            activeHarness = harness
        }

        daemon?.send(.ptyAttach(
            taskId: taskId,
            cols: terminalView.currentCols,
            rows: terminalView.currentRows,
            prompt: prompt,
            harness: harness,
            cwd: cwd,
            url: url,
            title: title,
            clipboardText: nil
        ))
        daemon?.send(.ptyList)
        updateBadge()
        updateDraftButton()
        sessionRail.update(sessions: ptySessions, activeTaskId: activePtyTaskId)
    }

    private func switchToSession(_ session: PtySessionInfo) {
        guard session.taskId != activePtyTaskId else {
            terminalView.focusTerminal()
            return
        }
        attachPty(
            taskId: session.taskId,
            prompt: nil,
            url: session.url,
            title: session.title,
            cwd: session.cwd,
            harness: session.harness
        )
        render()
        terminalView.focusTerminal()
        terminalView.fit()
    }

    private func createScratchSession() {
        let taskId = "scratch-\(UUID().uuidString.lowercased().prefix(8))"
        attachPty(taskId: taskId, prompt: nil, url: nil, title: "Scratch")
        render()
        terminalView.focusTerminal()
        terminalView.fit()
    }

    private func killSession(_ taskId: String) {
        daemon?.send(.ptyKill(taskId: taskId))
        daemon?.send(.ptyList)
    }

    @discardableResult
    private func pasteClipboardToActivePty() -> Bool {
        guard activePtyTaskId != nil, let text = clipboardText(), !text.isEmpty else { return false }
        terminalView.paste(text)
        return true
    }

    private func insertDraftButtonTapped() {
        guard let taskId = activePtyTaskId,
              draftInsertInFlight == nil,
              let draft = keptDrafts[taskId],
              let session = ptySessions.first(where: { $0.taskId == taskId }),
              session.state != .exited
        else { return }
        draftInsertInFlight = taskId
        terminalView.pasteBracketed(draft) { [weak self] accepted in
            guard let self else { return }
            if self.draftInsertInFlight == taskId { self.draftInsertInFlight = nil }
            guard accepted else { return }
            self.dropDraft(for: taskId)
            if self.activePtyTaskId == taskId { self.terminalView.focusTerminal() }
        }
    }

    private func updateDraftButton() {
        guard let taskId = activePtyTaskId else {
            insertDraftButton?.isHidden = true
            return
        }
        insertDraftButton?.isHidden = keptDrafts[taskId] == nil
    }

    private func injectClipboardButtonTapped() {
        guard activePtyTaskId != nil else { return }
        guard let text = clipboardText(), !text.isEmpty else {
            flashClipboardButton("Empty")
            return
        }
        terminalView.paste(text)
        flashClipboardButton("Sent ✓")
        terminalView.focusTerminal()
    }

    private func flashClipboardButton(_ label: String) {
        clipboardResetTask?.cancel()
        clipboardButton.title = label
        clipboardResetTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(1400))
            guard !Task.isCancelled else { return }
            self?.clipboardButton.title = "+ Clipboard"
        }
    }

    private func retry() {
        if current.bindingError != nil {
            sendInvoke(current)
            render()
        }
    }

    // MARK: - Daemon Events

    func handle(_ message: ServerMessage) {
        switch message {
        case .invoked(let result):
            invoked(result)

        case let .ptyOutput(taskId, data, _):
            if taskId == activePtyTaskId {
                terminalView.write(data)
            }

        case let .ptyStatus(taskId, state, activity, exitCode, harness, provider, model, modelSelector, cwd, repoRoot, title, url, lastActivityAt):
            let now = lastActivityAt ?? (Date().timeIntervalSince1970 * 1000)
            if let idx = ptySessions.firstIndex(where: { $0.taskId == taskId }) {
                let prev = ptySessions[idx]
                ptySessions[idx] = PtySessionInfo(
                    taskId: taskId,
                    title: title ?? prev.title,
                    url: url ?? prev.url,
                    harness: harness ?? prev.harness,
                    provider: provider ?? prev.provider,
                    model: model ?? prev.model,
                    modelSelector: modelSelector ?? prev.modelSelector,
                    cwd: cwd ?? prev.cwd,
                    repoRoot: repoRoot ?? prev.repoRoot,
                    state: state,
                    activity: activity,
                    exitCode: exitCode,
                    createdAt: prev.createdAt,
                    lastActivityAt: now
                )
            } else {
                ptySessions.insert(PtySessionInfo(
                    taskId: taskId,
                    title: title ?? taskId,
                    url: url,
                    harness: harness ?? "omp",
                    provider: provider,
                    model: model,
                    modelSelector: modelSelector,
                    cwd: cwd ?? "",
                    repoRoot: repoRoot,
                    state: state,
                    activity: activity,
                    exitCode: exitCode,
                    createdAt: now,
                    lastActivityAt: now
                ), at: 0)
            }
            if taskId == activePtyTaskId {
                if let repoRoot { activeRepoRoot = repoRoot }
                if let cwd { activeCwd = cwd }
                if let harness { activeHarness = harness }
                if let title, !title.isEmpty { activeTitle = title }
                if let url { activeUrl = url }
                updateBadge()
            }
            sessionRail.update(sessions: ptySessions, activeTaskId: activePtyTaskId)
            if taskId == (activePtyTaskId ?? current.boundTaskId) {
                refreshCompactModelRow()
            }

        case .ptySessions(let sessions):
            ptySessions = sessions
            if let activeId = activePtyTaskId, let info = sessions.first(where: { $0.taskId == activeId }) {
                activeRepoRoot = info.repoRoot
                activeCwd = info.cwd
                activeHarness = info.harness
                if !info.title.isEmpty { activeTitle = info.title }
                if let url = info.url { activeUrl = url }
                updateBadge()
            }
            sessionRail.update(sessions: ptySessions, activeTaskId: activePtyTaskId)
            refreshCompactModelRow()

        case .error(let error):
            failed(error)

        case .modelState(let state):
            updateModelState(state)

        case .runAccepted, .runUpdated, .menuStatus, .taskDetail, .notification, .approvals, .briefPreview, .other:
            break
        }
    }

    private func failed(_ error: ServerError) {
        if let invocationId = error.invocationId, invocationId == current.id {
            bindingFailed(current, error.message)
            return
        }
        if expanded, error.taskId == nil || error.taskId == activePtyTaskId {
            terminalView.write("\r\n\u{1B}[31m[clip] \(error.message)\u{1B}[0m\r\n")
        }
        notice = error.message
        if isShown { render() }
    }

    func connectionChanged(_ connected: Bool) {
        if connected {
            if panel.isVisible, expanded, let taskId = activePtyTaskId {
                terminalView.reset()
                daemon?.send(.ptyAttach(
                    taskId: taskId,
                    cols: terminalView.currentCols,
                    rows: terminalView.currentRows,
                    prompt: nil,
                    harness: activeHarness,
                    cwd: activeCwd,
                    url: activeUrl,
                    title: activeTitle.isEmpty ? nil : activeTitle,
                    clipboardText: nil
                ))
                daemon?.send(.ptyList)
            }
            return
        }
        if current.result == nil, current.task == nil, isShown {
            bindingFailed(current, "Clip stopped responding. Try again.")
        }
    }

    // MARK: - Compact Prompt Input

    private func setText(_ text: String) {
        textView.string = text
        textView.undoManager?.removeAllActions()
        textView.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
        textView.needsDisplay = true
        updateInputHeight()
    }

    private var lineHeight: CGFloat {
        textView.layoutManager!.defaultLineHeight(for: textView.font!)
    }

    private var usedTextHeight: CGFloat {
        let manager = textView.layoutManager!
        let container = textView.textContainer!
        manager.ensureLayout(for: container)
        return max(manager.usedRect(for: container).height, lineHeight)
    }

    private func updateInputHeight() {
        inputHeight.constant = ceil(min(usedTextHeight, lineHeight * 6)) + Self.inputInset * 2
    }

    func textView(_ textView: NSTextView, shouldChangeTextIn range: NSRange, replacementString: String?) -> Bool {
        !current.queued && !modelPicker.isOpen
    }

    func textDidChange(_ notification: Notification) {
        notice = nil
        if let taskId = current.boundTaskId, keptDrafts[taskId] != nil {
            if textView.string.isBlank {
                dropDraft(for: taskId)
            } else {
                keptDrafts[taskId] = textView.string
                updateDraftButton()
            }
        }
        updateInputHeight()
        renderCompactFooter()
        resizeCompactPanel()
    }

    func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if modelPicker.isOpen {
            // Keys belong to the picker while it is open. Return must never launch a session.
            if selector == #selector(NSResponder.cancelOperation(_:)) {
                modelPicker.dismiss(restoreFocus: true)
            }
            return true
        }
        switch selector {
        case #selector(NSResponder.insertNewline(_:)):
            if NSApp.currentEvent?.modifierFlags.contains(.shift) == true {
                textView.insertNewlineIgnoringFieldEditor(nil)
            } else {
                launchFromCompact()
            }
            return true
        case #selector(NSResponder.cancelOperation(_:)):
            hide(restoreFocus: true)
            return true
        default:
            return false
        }
    }

    // MARK: - Rendering

    private func render() {
        updateDraftButton()
        let railActive = expanded && showRail
        sessionRail.isHidden = !railActive
        railWidthConstraint.constant = railActive ? Self.railWidth : 0
        compactContainer.isHidden = expanded
        adeContainer.isHidden = !expanded

        if expanded {
            railButton.isToggled = showRail
            dockButton.isToggled = isDocked
            updateBadge()
            sessionRail.update(sessions: ptySessions, activeTaskId: activePtyTaskId)
            if offscreen {
                var frame = panel.frame
                frame.size = NSSize(width: Self.adeWidth, height: Self.adeHeight)
                panel.setFrame(frame, display: false)
            }
        } else {
            renderCompactHeader()
            renderCompactFooter()
            textView.textColor = current.queued ? Palette.secondary : Palette.primary
            resizeCompactPanel()
        }
    }

    private func updateBadge() {
        var parts: [String] = []
        if let root = activeRepoRoot, !root.isEmpty {
            parts.append(URL(fileURLWithPath: root).lastPathComponent)
        } else if let rawUrl = activeUrl, let host = URL(string: rawUrl)?.host(), !host.isEmpty {
            parts.append(host)
        } else if let cwd = activeCwd, !cwd.isEmpty {
            parts.append(URL(fileURLWithPath: cwd).lastPathComponent)
        }
        let title = activeTitle.isEmpty ? (current.captureTitle ?? "Clip") : activeTitle
        if !title.isEmpty, parts.first != title {
            parts.append(title)
        }
        let text = parts.isEmpty ? "Clip" : parts.joined(separator: " · ")
        badgeLabel.stringValue = text
        badgeLabel.toolTip = [activeCwd, activeUrl].compactMap { $0 }.joined(separator: "\n")
    }

    private func renderCompactHeader() {
        let invocation = current
        var source = invocation.requestedTaskId == nil ? invocation.appName : "Task"
        var title = ""
        var coverage: String?

        if let task = invocation.task ?? invocation.result?.task {
            source = DisplayName.kind(task.kind)
            if task.label != source { title = task.label }
            if task.kind != "scratch", let result = invocation.result {
                coverage = DisplayName.coverage(result.coverage)
            }
        } else if case .tab(let url, let tabTitle) = invocation.capture {
            title = tabTitle.isEmpty ? (URL(string: url)?.host() ?? url) : tabTitle
        }

        compactSourceLabel.stringValue = source
        compactTitleLabel.stringValue = title
        compactTitleLabel.toolTip = title
        compactCoverageLabel.stringValue = coverage ?? ""
        compactCoverageLabel.isHidden = coverage == nil

        if case .tab = invocation.capture {
            textView.placeholder = "Ask about this page… (or ↩ to open terminal)"
        } else {
            textView.placeholder = "Ask anything… (or ↩ to open terminal)"
        }
    }

    private func renderCompactChoice() {
        guard let chip = compactModelChip else { return }
        let choice = newSessionChoice()
        chip.title = choice.title
        chip.toolTip = choice.tooltip
        chip.isEnabled = daemon != nil || modelState != nil
        let sessionText = attachedSessionLabel()
        compactSessionLabel?.stringValue = sessionText ?? ""
        compactSessionRow?.isHidden = sessionText == nil
        compactSessionLabel?.toolTip = sessionText
    }

    /// The compact chip always describes the effective choice for new sessions, never the
    /// model an already running session happens to use.
    private func newSessionChoice() -> (title: String, tooltip: String) {
        if let effective = modelState?.effective {
            let text = ModelSelection.choiceText(
                harnessId: effective.harness, selector: effective.selector, state: modelState)
            return ("New: \(text)", modelState?.reason?.nonEmptyTrimmed ?? "Model used for new sessions")
        }
        if let reason = modelState?.reason?.nonEmptyTrimmed {
            return ("New: No approved model", reason)
        }
        if modelState == nil {
            return ("New: Choose model", "Waiting for the daemon's model policy")
        }
        return ("New: Choose model", "Model used for new sessions")
    }

    private func attachedSessionForCompact() -> PtySessionInfo? {
        guard let taskId = activePtyTaskId ?? current.boundTaskId else { return nil }
        return ptySessions.first(where: { $0.taskId == taskId })
    }

    private func harnessLabel(_ id: String) -> String {
        modelState?.harnesses.first(where: { $0.id == id })?.label ?? id
    }

    /// Describes only the existing session's own harness/provider/model. Never falls back to
    /// the saved choice when the session has no model information.
    private func attachedSessionLabel() -> String? {
        guard let session = attachedSessionForCompact(), !session.harness.isEmpty else { return nil }
        let harness = harnessLabel(session.harness)
        if let provider = session.provider, !provider.isEmpty,
           let model = session.model, !model.isEmpty {
            return "This session: \(harness) · \(model) · \(ModelSelection.providerName(provider))"
        }
        return "This session: \(harness)"
    }

    private func compactPickerFooterLines() -> [String] {
        var lines = ["Applies to new sessions."]
        if let session = attachedSessionForCompact(), !session.harness.isEmpty {
            let harness = harnessLabel(session.harness)
            if let model = session.model, !model.isEmpty {
                lines.append("This session keeps \(harness) · \(model).")
            } else {
                lines.append("This session keeps \(harness).")
            }
        }
        return lines
    }

    private func initialPickerHarness(_ state: ModelStateInfo) -> String {
        if let effective = state.effective?.harness,
           state.harnesses.contains(where: { $0.id == effective }) {
            return effective
        }
        if let saved = state.saved.harness,
           state.harnesses.contains(where: { $0.id == saved }) {
            return saved
        }
        return state.harnesses.first?.id ?? ""
    }

    private func pickerSelector(_ state: ModelStateInfo, harness: String) -> String? {
        if let effective = state.effective, effective.harness == harness {
            return effective.selector
        }
        if state.saved.harness == harness {
            return state.saved.model
        }
        return nil
    }

    private func pushPickerState(_ state: ModelStateInfo) {
        let harness = pickerHarness ?? initialPickerHarness(state)
        let selector = pickerSelector(state, harness: harness)
        modelPicker.update(
            state: state,
            selectedHarness: harness,
            selectedSelector: selector,
            footerLines: compactPickerFooterLines(),
            reason: state.reason?.nonEmptyTrimmed
        )
    }

    private func syncModelPickerIfOpen() {
        guard modelPicker.isOpen, let state = modelState else { return }
        if !pickerHarnessTouched || pickerHarness == nil
            || !state.harnesses.contains(where: { $0.id == pickerHarness }) {
            pickerHarness = initialPickerHarness(state)
            pickerHarnessTouched = false
        }
        pushPickerState(state)
    }

    private func refreshCompactModelRow() {
        guard !expanded, compactModelChip != nil, panel.isVisible || offscreen else { return }
        renderCompactChoice()
        resizeCompactPanel()
        syncModelPickerIfOpen()
    }

    private func openModelPicker() {
        if modelPicker.isOpen {
            modelPicker.dismiss(restoreFocus: true)
            return
        }
        let state = modelState
        if state == nil {
            daemon?.send(.modelState(refresh: true))
        }
        let harness = state.map(initialPickerHarness) ?? ""
        pickerHarness = harness
        pickerHarnessTouched = false
        let selector = state.flatMap { pickerSelector($0, harness: harness) }
        // Keep the prompt from receiving keys while the popover becomes key.
        panel.makeFirstResponder(nil)
        modelPicker.update(
            state: state,
            selectedHarness: harness,
            selectedSelector: selector,
            footerLines: compactPickerFooterLines(),
            reason: state?.reason?.nonEmptyTrimmed
        )
        modelPicker.show(relativeTo: compactModelChip)
    }

    private func pickHarness(_ id: String) {
        pickerHarness = id
        pickerHarnessTouched = true
        daemon?.send(.setModelChoice(harness: id, model: nil))
        if let state = modelState {
            pushPickerState(state)
        }
    }

    private func pickModel(harness: String, selector: String) {
        daemon?.send(.setModelChoice(harness: harness, model: selector))
    }

    private func modelPickerDidClose(restoreFocus: Bool) {
        pickerHarness = nil
        pickerHarnessTouched = false
        guard panel.isVisible, !expanded else { return }
        if restoreFocus {
            panel.makeKey()
            panel.makeFirstResponder(textView)
            return
        }
        panel.makeFirstResponder(textView)
        // A popover can resign because another Clip surface became key or because focus left Clip.
        // Wait one run loop turn so an in-panel click has made the panel key before hiding it.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.panel.isVisible, !self.expanded, !self.modelPicker.isOpen else { return }
            guard !self.panel.isKeyWindow else { return }
            self.hide(restoreFocus: false)
        }
    }

    func updateModelState(_ state: ModelStateInfo) {
        modelState = state
        renderCompactChoice()
        if !expanded { resizeCompactPanel() }
        syncModelPickerIfOpen()
    }

    private func renderCompactFooter() {
        renderCompactChoice()
        let invocation = current
        var status: String?
        var warning = false
        var canRetry = false

        if let error = invocation.bindingError {
            (status, warning, canRetry) = (error, true, true)
        } else if invocation.queued {
            status = "Starting harness…"
        } else if let notice {
            status = notice
        } else if case .failed(let denied) = invocation.capture {
            status = denied
                ? "Allow Clip to control \(invocation.appName) in System Settings → Privacy & Security → Automation."
                : "Couldn't read the tab in \(invocation.appName)."
            warning = true
        } else if case .privateWindow = invocation.capture {
            status = "Private window. Clip didn't read the page."
        } else if !textView.string.isBlank {
            status = "↩ Launch harness   ⇧↩ New line   Esc Dismiss"
        } else {
            status = "↩ Open harness   Esc Dismiss"
        }

        statusLabel.stringValue = status ?? ""
        statusLabel.textColor = warning ? Palette.primary : Palette.secondary
        statusLabel.toolTip = status
        statusIcon.isHidden = !warning
        retryButton.isHidden = !canRetry
        statusRow.isHidden = status == nil
        statusRow.alignment = canRetry ? .centerY : .firstBaseline
    }

    private func resizeCompactPanel() {
        guard !expanded else { return }
        panel.contentView?.layoutSubtreeIfNeeded()
        let height = max(110, compactColumn.fittingSize.height + compactHeaderRow.fittingSize.height + Self.padding * 2 + 12)
        var frame = panel.frame
        guard abs(frame.height - height) > 0.5 || abs(frame.width - Self.compactWidth) > 0.5 else { return }
        frame.origin.y = frame.maxY - height
        frame.size.height = height
        frame.size.width = Self.compactWidth
        panel.setFrame(frame, display: panel.isVisible)
    }

    // MARK: - View Construction

    private func buildViews() {
        let container = FrostedPanelView()
        panel.contentView = container
        let content = container.body

        sessionRail.translatesAutoresizingMaskIntoConstraints = false
        mainArea.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(sessionRail)
        content.addSubview(mainArea)
        railWidthConstraint = sessionRail.widthAnchor.constraint(equalToConstant: 0)

        NSLayoutConstraint.activate([
            sessionRail.topAnchor.constraint(equalTo: content.topAnchor),
            sessionRail.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            sessionRail.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            railWidthConstraint,

            mainArea.topAnchor.constraint(equalTo: content.topAnchor),
            mainArea.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            mainArea.leadingAnchor.constraint(equalTo: sessionRail.trailingAnchor),
            mainArea.trailingAnchor.constraint(equalTo: content.trailingAnchor),
        ])

        buildCompactViews()
        buildAdeViews()
    }

    private func buildCompactViews() {
        compactContainer.translatesAutoresizingMaskIntoConstraints = false
        mainArea.addSubview(compactContainer)
        NSLayoutConstraint.activate([
            compactContainer.topAnchor.constraint(equalTo: mainArea.topAnchor),
            compactContainer.bottomAnchor.constraint(equalTo: mainArea.bottomAnchor),
            compactContainer.leadingAnchor.constraint(equalTo: mainArea.leadingAnchor),
            compactContainer.trailingAnchor.constraint(equalTo: mainArea.trailingAnchor),
        ])

        compactSourceLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        compactCoverageLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        compactOpenAdeButton = ActionButton("Terminal") { [weak self] in self?.openTerminalFromCompact() }
        compactOpenAdeButton.makeQuiet(Palette.secondary)
        compactOpenAdeButton.toolTip = "Open embedded harness terminal"

        compactHeaderRow.orientation = .horizontal
        compactHeaderRow.spacing = 6
        compactHeaderRow.alignment = .centerY
        compactHeaderRow.edgeInsets = NSEdgeInsets(top: 10, left: Self.padding, bottom: 8, right: Self.padding)
        compactHeaderRow.translatesAutoresizingMaskIntoConstraints = false
        for v: NSView in [compactSourceLabel, compactTitleLabel, compactCoverageLabel, Views.spacer(), compactOpenAdeButton] {
            compactHeaderRow.addArrangedSubview(v)
        }
        compactContainer.addSubview(compactHeaderRow)

        let divider = NSView()
        divider.wantsLayer = true
        divider.layer?.backgroundColor = Palette.divider.cgColor
        divider.translatesAutoresizingMaskIntoConstraints = false
        compactContainer.addSubview(divider)

        compactColumn.translatesAutoresizingMaskIntoConstraints = false
        compactContainer.addSubview(compactColumn)

        NSLayoutConstraint.activate([
            compactHeaderRow.topAnchor.constraint(equalTo: compactContainer.topAnchor),
            compactHeaderRow.leadingAnchor.constraint(equalTo: compactContainer.leadingAnchor),
            compactHeaderRow.trailingAnchor.constraint(equalTo: compactContainer.trailingAnchor),

            divider.topAnchor.constraint(equalTo: compactHeaderRow.bottomAnchor),
            divider.leadingAnchor.constraint(equalTo: compactContainer.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: compactContainer.trailingAnchor),
            divider.heightAnchor.constraint(equalToConstant: 1),

            compactColumn.topAnchor.constraint(equalTo: divider.bottomAnchor, constant: 10),
            compactColumn.leadingAnchor.constraint(equalTo: compactContainer.leadingAnchor, constant: Self.padding),
            compactColumn.trailingAnchor.constraint(equalTo: compactContainer.trailingAnchor, constant: -Self.padding),
        ])

        textView.font = .systemFont(ofSize: 20, weight: .medium)
        textView.textColor = Palette.primary
        textView.insertionPointColor = Palette.primary
        textView.drawsBackground = false
        textView.isRichText = false
        textView.allowsUndo = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.textContainerInset = NSSize(width: Views.gutter, height: Self.inputInset)
        textView.textContainer?.lineFragmentPadding = 0
        textView.isVerticallyResizable = true
        textView.autoresizingMask = .width
        textView.textContainer?.widthTracksTextView = true
        textView.delegate = self
        textView.setAccessibilityLabel("Prompt")

        inputScroll.documentView = textView
        inputScroll.drawsBackground = false
        inputScroll.hasVerticalScroller = true
        inputScroll.autohidesScrollers = true
        inputHeight = inputScroll.heightAnchor.constraint(equalToConstant: 32)
        inputHeight.isActive = true
        compactColumn.addArrangedSubview(inputScroll)
        inputScroll.widthAnchor.constraint(equalTo: compactColumn.widthAnchor).isActive = true

        compactModelChip = ActionButton("New: Choose model") { [weak self] in self?.openModelPicker() }
        compactModelChip.makeQuiet(Palette.secondary)
        compactModelChip.font = .systemFont(ofSize: 11.5, weight: .medium)
        compactModelChip.toolTip = "Choose harness, provider and model for new sessions"
        compactModelChip.setAccessibilityLabel("Model choice for new sessions")
        compactModelChip.lineBreakMode = .byTruncatingTail
        if let chevron = NSImage(systemSymbolName: "chevron.up.chevron.down", accessibilityDescription: nil) {
            let config = NSImage.SymbolConfiguration(pointSize: 9, weight: .semibold)
            compactModelChip.image = chevron.withSymbolConfiguration(config)
            compactModelChip.imagePosition = .imageTrailing
            compactModelChip.imageHugsTitle = true
            compactModelChip.contentTintColor = Palette.secondary
        }
        compactModelChip.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        compactSessionLabel = Views.wrapping(11, color: Palette.secondary, lines: 2, weight: .regular)
        compactSessionLabel.lineBreakMode = .byTruncatingTail
        compactSessionLabel.translatesAutoresizingMaskIntoConstraints = false
        compactSessionRow = NSView()
        compactSessionRow.translatesAutoresizingMaskIntoConstraints = false
        compactSessionRow.addSubview(compactSessionLabel)
        NSLayoutConstraint.activate([
            compactSessionLabel.leadingAnchor.constraint(
                equalTo: compactSessionRow.leadingAnchor, constant: ActionButton.quietPadding),
            compactSessionLabel.trailingAnchor.constraint(equalTo: compactSessionRow.trailingAnchor),
            compactSessionLabel.topAnchor.constraint(equalTo: compactSessionRow.topAnchor),
            compactSessionLabel.bottomAnchor.constraint(equalTo: compactSessionRow.bottomAnchor),
        ])
        compactSessionRow.isHidden = true
        compactModelRow = Views.column(spacing: 3)
        compactModelRow.alignment = .leading
        compactModelRow.detachesHiddenViews = true
        let rowInset = Views.gutter - ActionButton.quietPadding
        compactModelRow.edgeInsets = NSEdgeInsets(top: 0, left: rowInset, bottom: 0, right: rowInset)
        compactModelRow.addArrangedSubview(compactModelChip)
        compactModelRow.addArrangedSubview(compactSessionRow)
        compactColumn.addArrangedSubview(compactModelRow)
        compactModelRow.widthAnchor.constraint(equalTo: compactColumn.widthAnchor).isActive = true
        compactModelChip.widthAnchor.constraint(
            lessThanOrEqualTo: compactModelRow.widthAnchor, constant: -rowInset * 2).isActive = true
        compactSessionRow.widthAnchor.constraint(
            equalTo: compactModelRow.widthAnchor, constant: -(Views.gutter + rowInset)).isActive = true

        retryButton = ActionButton("Retry") { [weak self] in self?.retry() }
        retryButton.isPrimary = true
        statusIcon.image = NSImage(systemSymbolName: "exclamationmark.triangle", accessibilityDescription: "Warning")
        statusIcon.contentTintColor = .systemOrange
        statusIcon.setContentCompressionResistancePriority(.required, for: .horizontal)
        statusRow = Views.row([statusIcon, statusLabel, Views.spacer(), retryButton])
        statusRow.edgeInsets = NSEdgeInsets(top: 0, left: Views.gutter, bottom: 0, right: Views.gutter)
        compactColumn.addArrangedSubview(statusRow)
        statusRow.widthAnchor.constraint(equalTo: compactColumn.widthAnchor).isActive = true
    }

    private func buildAdeViews() {
        adeContainer.translatesAutoresizingMaskIntoConstraints = false
        mainArea.addSubview(adeContainer)
        NSLayoutConstraint.activate([
            adeContainer.topAnchor.constraint(equalTo: mainArea.topAnchor),
            adeContainer.bottomAnchor.constraint(equalTo: mainArea.bottomAnchor),
            adeContainer.leadingAnchor.constraint(equalTo: mainArea.leadingAnchor),
            adeContainer.trailingAnchor.constraint(equalTo: mainArea.trailingAnchor),
        ])

        // Minimal 32px top bar
        adeTopBar.translatesAutoresizingMaskIntoConstraints = false
        adeContainer.addSubview(adeTopBar)

        railButton = ActionButton("Agents") { [weak self] in self?.toggleRail() }
        railButton.makeQuiet(Palette.secondary)
        railButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        railButton.toolTip = "Toggle sessions rail (⌘\\)"

        insertDraftButton = ActionButton("Insert draft") { [weak self] in self?.insertDraftButtonTapped() }
        insertDraftButton.makeQuiet(Palette.secondary)
        insertDraftButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        insertDraftButton.toolTip = "Insert kept draft into active terminal"
        insertDraftButton.isHidden = true

        clipboardButton = ActionButton("+ Clipboard") { [weak self] in self?.injectClipboardButtonTapped() }
        clipboardButton.makeQuiet(Palette.secondary)
        clipboardButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        clipboardButton.toolTip = "Send clipboard text to active terminal"

        compactButton = ActionButton("Compact ⌘D") { [weak self] in self?.toggleDetails() }
        compactButton.makeQuiet(Palette.secondary)
        compactButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        compactButton.toolTip = "Return to compact prompt"

        dockButton = ActionButton("Dock") { [weak self] in self?.toggleDock() }
        dockButton.makeQuiet(Palette.secondary)
        dockButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        dockButton.toolTip = "Dock to right side of screen"

        closeButton = ActionButton("×") { [weak self] in self?.hide(restoreFocus: true) }
        closeButton.makeQuiet(Palette.secondary)
        closeButton.font = .systemFont(ofSize: 14, weight: .medium)
        closeButton.toolTip = "Hide overlay without killing session (⌘W)"

        badgeLabel.lineBreakMode = .byTruncatingTail

        let topRow = Views.row(
            [railButton, badgeLabel, Views.spacer(), insertDraftButton, clipboardButton, compactButton, dockButton, closeButton],
            spacing: 6)
        topRow.edgeInsets = NSEdgeInsets(top: 0, left: 8, bottom: 0, right: 6)
        topRow.translatesAutoresizingMaskIntoConstraints = false
        adeTopBar.addSubview(topRow)

        let topDivider = NSView()
        topDivider.wantsLayer = true
        topDivider.layer?.backgroundColor = Palette.divider.cgColor
        topDivider.translatesAutoresizingMaskIntoConstraints = false
        adeContainer.addSubview(topDivider)

        terminalView.translatesAutoresizingMaskIntoConstraints = false
        adeContainer.addSubview(terminalView)

        NSLayoutConstraint.activate([
            adeTopBar.topAnchor.constraint(equalTo: adeContainer.topAnchor),
            adeTopBar.leadingAnchor.constraint(equalTo: adeContainer.leadingAnchor),
            adeTopBar.trailingAnchor.constraint(equalTo: adeContainer.trailingAnchor),
            adeTopBar.heightAnchor.constraint(equalToConstant: 32),

            topRow.topAnchor.constraint(equalTo: adeTopBar.topAnchor),
            topRow.bottomAnchor.constraint(equalTo: adeTopBar.bottomAnchor),
            topRow.leadingAnchor.constraint(equalTo: adeTopBar.leadingAnchor),
            topRow.trailingAnchor.constraint(equalTo: adeTopBar.trailingAnchor),

            topDivider.topAnchor.constraint(equalTo: adeTopBar.bottomAnchor),
            topDivider.leadingAnchor.constraint(equalTo: adeContainer.leadingAnchor),
            topDivider.trailingAnchor.constraint(equalTo: adeContainer.trailingAnchor),
            topDivider.heightAnchor.constraint(equalToConstant: 1),

            terminalView.topAnchor.constraint(equalTo: topDivider.bottomAnchor),
            terminalView.bottomAnchor.constraint(equalTo: adeContainer.bottomAnchor),
            terminalView.leadingAnchor.constraint(equalTo: adeContainer.leadingAnchor),
            terminalView.trailingAnchor.constraint(equalTo: adeContainer.trailingAnchor),
        ])
    }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var isBlank: Bool { allSatisfy(\.isWhitespace) }
    var nonEmptyTrimmed: String? {
        let value = trimmed
        return value.isEmpty ? nil : value
    }
}

/// Only web pages and the supported apps' deep links may be opened from daemon data.
enum ReturnLink {
    static func url(_ string: String?) -> URL? {
        guard let string, let url = URL(string: string),
              ["http", "https", "slack", "notion", "figma"].contains(url.scheme?.lowercased() ?? "")
        else { return nil }
        return url
    }
}
