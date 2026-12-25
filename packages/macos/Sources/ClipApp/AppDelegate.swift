import AppKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let benchmarkIterations: Int?
    private var panel: PanelController!
    private var daemon: DaemonClient?
    private var menuBar: MenuBarController?
    private var notifier: Notifier?
    private var hotKey: HotKeyController?
    private var settings: SettingsController?
    private var benchmark: WarmBenchmark?
    private var runStatuses: [String: String] = [:]
    private var ptyStates: [String: PtySessionState] = [:]
    private var ptyActivities: [String: PtyActivity] = [:]
    private var ptyMetadata: [String: (title: String?, url: String?)] = [:]
    private var modelState: ModelStateInfo?

    init(benchmarkIterations: Int?) {
        self.benchmarkIterations = benchmarkIterations
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let benchmarkIterations {
            // No daemon, hotkey, menu bar item or capture: only the input path is measured.
            panel = PanelController(daemon: nil)
            benchmark = WarmBenchmark(panel: panel, iterations: benchmarkIterations)
            benchmark?.start()
            return
        }

        let daemon = DaemonClient(
            onMessage: { [weak self] message in self?.received(message) },
            onConnectionChange: { [weak self] connected in
                self?.menuBar?.setConnected(connected)
                self?.panel.connectionChanged(connected)
                if connected {
                    self?.refreshMenu()
                    self?.daemon?.send(.ptyList)
                    self?.daemon?.send(.modelState(refresh: true))
                }
            })
        self.daemon = daemon
        panel = PanelController(daemon: daemon)

        let hotKey = HotKeyController { [weak self] _ in self?.panel.toggle() }
        hotKey.register(hotKey.shortcut)
        self.hotKey = hotKey

        let settings = SettingsController(hotKey: hotKey)
        settings.daemon = daemon
        self.settings = settings

        let menuBar = MenuBarController()
        menuBar.onOpenPanel = { [weak self] in self?.panel.present() }
        menuBar.onOpenTask = { [weak self] task in self?.open(task, notificationId: nil) }
        menuBar.onSettings = { [weak settings] in settings?.show() }
        menuBar.onWillOpen = { [weak self] in self?.refreshMenu() }
        menuBar.hotKeyDescription = { [weak hotKey] in
            guard let hotKey else { return ("", nil) }
            if case .conflict(let reason) = hotKey.status { return (hotKey.shortcut.display, reason) }
            return (hotKey.shortcut.display, nil)
        }
        menuBar.updateBadge()
        settings.onShortcutChanged = { [weak menuBar] in menuBar?.updateBadge() }
        self.menuBar = menuBar

        let notifier = Notifier()
        notifier.onOpen = { [weak self] task, notificationId in self?.open(task, notificationId: notificationId) }
        self.notifier = notifier
        panel.onBackgroundFailure = { [weak notifier] message, taskId in
            notifier?.deliverFailure(message: message, taskId: taskId)
        }

        settings.repairCompanionIfMoved()
        if !UserDefaults.standard.bool(forKey: "didShowSetup") {
            UserDefaults.standard.set(true, forKey: "didShowSetup")
            settings.show()
        }

        // Connects (starting the daemon) up front, then keeps the menu and notifications current.
        Task { [weak self] in
            while let self {
                refreshMenu()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    /// Re-opening the app from Finder shows the panel.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if benchmarkIterations == nil { panel.present() }
        return false
    }

    private func refreshMenu() {
        daemon?.send(.menuStatus)
    }

    private func open(_ task: TaskReference, notificationId: String?) {
        if let notificationId { daemon?.send(.notificationOpen(notificationId: notificationId)) }
        panel.open(taskId: task.taskId, runId: task.runId, returnUrl: task.returnUrl)
        refreshMenu()
    }

    private func received(_ message: ServerMessage) {
        switch message {
        case .menuStatus(let status):
            menuBar?.update(status)
            for item in status.notifications { notifier?.deliver(item) }
        case .notification(let item):
            notifier?.deliver(item)
            refreshMenu()
        case let .runUpdated(_, run):
            // Streaming output repeats the same status; only transitions change the menu.
            if runStatuses.updateValue(run.status, forKey: run.runId) != run.status { refreshMenu() }
        case .invoked, .approvals, .taskDetail, .runAccepted:
            refreshMenu()
        case let .modelState(state):
            modelState = state
            settings?.updateModelState(state)
        case let .error(error) where error.key == nil && error.taskId == nil && error.invocationId == nil && error.submissionId == nil:
            settings?.choiceRejected(error.message)
        case let .ptySessions(sessions):
            // Initial state lists only seed caches; never notify from a reconnect snapshot.
            for session in sessions {
                if ptyStates[session.taskId] == nil {
                    ptyStates[session.taskId] = session.state
                }
                if let activity = session.activity {
                    ptyActivities[session.taskId] = activity
                } else {
                    ptyActivities.removeValue(forKey: session.taskId)
                }
                ptyMetadata[session.taskId] = (title: session.title, url: session.url)
            }
        case let .ptyStatus(taskId, state, activity, exitCode, _, _, _, _, _, _, title, url, _):
            let previousState = ptyStates[taskId]
            let previousActivity = ptyActivities[taskId]
            ptyStates[taskId] = state
            if let activity {
                ptyActivities[taskId] = activity
            } else {
                ptyActivities.removeValue(forKey: taskId)
            }
            let mergedTitle = title ?? ptyMetadata[taskId]?.title
            let mergedUrl = url ?? ptyMetadata[taskId]?.url
            ptyMetadata[taskId] = (title: mergedTitle, url: mergedUrl)
            if let activity, activity != previousActivity, !panel.isViewing(taskId: taskId) {
                notifier?.deliverPtyActivity(
                    taskId: taskId,
                    title: mergedTitle,
                    url: mergedUrl,
                    activity: activity
                )
            }
            if state == .exited, previousState == .running || previousState == .idle,
               !panel.isViewing(taskId: taskId) {
                notifier?.deliverPtyExit(
                    taskId: taskId,
                    title: mergedTitle,
                    url: mergedUrl,
                    exitCode: exitCode
                )
            }
        case .ptyOutput, .briefPreview, .error, .other:
            break
        }
        panel.handle(message)
    }
}
