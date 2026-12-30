import AppKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let benchmarkIterations: Int?
    private var window: ConversationController!
    /// Menu entries and notifications for conversations no window shows.
    private let monitor = ConversationMonitor()
    private var daemon: DaemonClient?
    private var menuBar: MenuBarController?
    private var notifier: Notifier?
    private var hotKey: HotKeyController?
    private var settings: SettingsController?
    private var diagnostics: DiagnosticsController?
    private var setup: SetupController?
    private var benchmark: WarmBenchmark?

    init(benchmarkIterations: Int?) {
        self.benchmarkIterations = benchmarkIterations
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let benchmarkIterations {
            // No daemon, hotkey, menu bar item or capture: only the input path is measured.
            benchmark = WarmBenchmark(iterations: benchmarkIterations)
            benchmark?.start()
            return
        }

        let daemon = DaemonClient(
            onMessage: { [weak self] message in self?.received(message) },
            onConnectionChange: { [weak self] connected in
                self?.menuBar?.setConnected(connected)
                self?.window.connectionChanged(connected)
                self?.monitor.connectionChanged(connected)
                self?.setup?.connectionChanged(connected)
                if connected {
                    self?.refreshMenu()
                    self?.daemon?.send(.modelState(refresh: true))
                }
            })
        self.daemon = daemon

        let voice = VoiceCoordinator(
            provider: AppleSpeechProvider(), isShortcutHeld: { [weak self] in self?.hotKey?.isHeld == true })
        let window = ConversationController(daemon: daemon, voice: voice)
        window.shortcutName = { [weak self] in
            guard let hotKey = self?.hotKey else { return "" }
            if case .failed = hotKey.status { return "" }
            return hotKey.shortcut.display
        }
        window.onStop = { [weak self] id in self?.monitor.userStopped(id) }
        window.onViewed = { [weak self] id in self?.monitor.viewed(id) }
        window.onBackgroundFailure = { [weak self] message, taskId in
            self?.notifier?.deliverFailure(message: message, taskId: taskId)
        }
        self.window = window

        monitor.daemon = daemon
        monitor.isViewing = { [weak window] id in window?.isViewing(conversationId: id) ?? false }
        monitor.onNotify = { [weak self] id, taskId, title, body, kind in
            self?.notifier?.deliverConversation(
                conversationId: id, taskId: taskId, title: title, body: body, kind: kind)
        }
        monitor.onWithdraw = { [weak self] ids in self?.notifier?.withdrawConversations(ids) }
        monitor.onChange = { [weak self] conversations in self?.menuBar?.update(conversations) }
        monitor.onFinishedChange = { [weak self] count in self?.menuBar?.setFinishedUnseen(count) }

        let hotKey = HotKeyController(
            onTap: { [weak self] in self?.window.toggle() },
            onPress: { [weak voice] in voice?.pressed() },
            onRelease: { [weak voice] in voice?.released() })
        hotKey.register(hotKey.shortcut)
        hotKey.setDoubleShift(hotKey.doubleShift)
        self.hotKey = hotKey

        let settings = SettingsController(hotKey: hotKey)
        settings.daemon = daemon
        settings.onStyleChanged = { [weak window] in window?.applyStyleChange() }
        window.onStyleChanged = { [weak settings] in settings?.styleChanged() }
        self.settings = settings

        let setup = SetupController(hotKey: hotKey, settings: settings)
        setup.daemon = daemon
        setup.onSettings = { [weak settings] in settings?.show() }
        settings.onSetup = { [weak setup] in setup?.show() }
        self.setup = setup

        let menuBar = MenuBarController()
        menuBar.onOpenPanel = { [weak self] in self?.window.present() }
        menuBar.onOpenTask = { [weak self] task in self?.open(task, notificationId: nil) }
        menuBar.onSettings = { [weak settings] in settings?.show() }
        let diagnostics = DiagnosticsController()
        self.diagnostics = diagnostics
        menuBar.onDiagnostics = { [weak self, weak diagnostics] in
            guard let self, let hotKey = self.hotKey else { return }
            diagnostics?.show(
                shortcut: hotKey.shortcut.display, shortcutStatus: hotKey.status,
                sessions: self.menuBar?.sessionCounts ?? (open: 0, waiting: 0))
        }
        menuBar.onSetup = { [weak setup] in setup?.show() }
        menuBar.onWillOpen = { [weak self] in self?.refreshMenu() }
        menuBar.hotKeyDescription = { [weak hotKey] in
            guard let hotKey else { return ("", nil) }
            if case .failed(let reason) = hotKey.status { return (hotKey.shortcut.display, reason) }
            return (hotKey.shortcut.display, nil)
        }
        menuBar.setFinishedUnseen(monitor.finishedUnseenCount)
        menuBar.updateBadge()
        settings.onShortcutChanged = { [weak menuBar] in menuBar?.updateBadge() }
        self.menuBar = menuBar

        let notifier = Notifier()
        notifier.onOpen = { [weak self] task, notificationId in self?.open(task, notificationId: notificationId) }
        self.notifier = notifier
        window.onHideWhileRunning = { [weak notifier] in notifier?.requestPermission() }

        settings.repairCompanionIfMoved()
        if !UserDefaults.standard.bool(forKey: "didShowSetup") {
            UserDefaults.standard.set(true, forKey: "didShowSetup")
            setup.show()
        }

        // Connects (starting the daemon) up front, then keeps the menu and notifications current.
        Task { [weak self] in
            while let self {
                refreshMenu()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    /// Re-opening the app from Finder shows the window.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if benchmarkIterations == nil { window.present() }
        return false
    }

    private func refreshMenu() {
        daemon?.send(.menuStatus)
    }

    private func open(_ task: TaskReference, notificationId: String?) {
        if let notificationId { daemon?.send(.notificationOpen(notificationId: notificationId)) }
        if let conversationId = task.conversationId {
            window.open(conversationId: conversationId, taskId: task.taskId)
        } else {
            window.open(taskId: task.taskId)
        }
        refreshMenu()
    }

    /// A draft to approve is not announced while the window shows its card. The next menu status
    /// delivers it if the user hides the window without deciding.
    private func deliver(_ notification: ClipNotification) {
        if notification.kind == "approval", let id = notification.conversationId,
           window.isViewing(conversationId: id) { return }
        notifier?.deliver(notification)
    }

    private func received(_ message: ServerMessage) {
        switch message {
        case .menuStatus(let status):
            menuBar?.update(status)
            status.notifications.forEach(deliver)
        case .notification(let item):
            deliver(item)
            refreshMenu()
        case .modelState(let state):
            settings?.updateModelState(state)
        case .setupCheck(let check):
            setup?.update(check)
        case let .error(error) where error.invocationId == nil && error.conversationId == nil && error.taskId == nil:
            settings?.choiceRejected(error.message)
        case let .error(error) where error.message == ConversationMessage.removed:
            if let id = error.conversationId { monitor.removed(id) }
        case .invoked, .error, .conversationOpened, .conversationItems, .conversationState, .conversationProgress,
             .conversationTakenBack, .conversationList, .taskFolder, .other:
            break
        }
        // A list without a task is the monitor's; one with a task is the window's.
        monitor.handle(message)
        window.handle(message)
    }
}
