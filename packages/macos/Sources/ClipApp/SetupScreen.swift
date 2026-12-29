// The one screen of first launch, also reached from the menu and from Settings: whether omp is there,
// whether the shortcut arrives, and whether Clip can read a page's text. Nothing on it is required.
import AppKit

@MainActor
final class SetupController: NSObject, NSWindowDelegate {
    enum Agent {
        case checking
        case unreachable(String)
        case checked(SetupCheck)
    }

    private static let width: CGFloat = 400
    private static let installAgent = "https://omp.sh/docs/install"
    private static let installExtension = "https://github.com/sjha2048/clip#2-install-the-chrome-extension"
    /// Starting the daemon and the agent can each take a while; past this, no answer is coming.
    private static let patience: Duration = .seconds(60)

    var daemon: DaemonSending?
    var onSettings: () -> Void = {}

    private let hotKey: HotKeyController
    private let settings: SettingsController
    private let shortcut: ShortcutCheck

    private var window: NSWindow?
    private var agent = Agent.checking
    /// A check was sent and nothing has come back.
    private var asking = false
    private var attempt = 0
    /// Why setting up the Chrome connection did not work.
    private var companionFailure: String?

    private let agentLine = Views.wrapping(12, color: .labelColor, lines: 2)
    private let agentNext = Views.wrapping(12, color: .secondaryLabelColor, lines: 3)
    private let agentDetail = Views.wrapping(11, color: .secondaryLabelColor, lines: 3)
    private let textLine = Views.wrapping(12, color: .labelColor, lines: 6)
    private var installButton: ActionButton!
    private var againButton: ActionButton!
    private var connectButton: ActionButton!
    private var extensionButton: ActionButton!

    init(hotKey: HotKeyController, settings: SettingsController) {
        self.hotKey = hotKey
        self.settings = settings
        shortcut = ShortcutCheck(hotKey: hotKey, width: Self.width)
        super.init()
        shortcut.onResize = { [weak self] in self?.fit() }
    }

    func show() {
        let window = window ?? makeWindow()
        self.window = window
        let opening = !window.isVisible
        if opening {
            agent = .checking
            companionFailure = nil
            shortcut.reset()
        }
        check()
        render()
        if opening { window.center() }
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    func update(_ check: SetupCheck) {
        asking = false
        agent = .checked(check)
        render()
    }

    /// A check that was under way got lost with the connection; a new one is made once it is back.
    func connectionChanged(_ connected: Bool) {
        guard connected else { return failed(attempt) }
        if case .unreachable = agent, window?.isVisible == true {
            agent = .checking
            check()
            render()
        }
    }

    // MARK: - Window

    /// Also after a change made in Settings or in Terminal: look again at what was not yet right.
    func windowDidBecomeKey(_ notification: Notification) {
        shortcut.arm()
        if case .checked(let result) = agent, result.status == "ready", result.providers != [], result.companion == true {
            return
        }
        check()
        render()
    }

    func windowDidResignKey(_ notification: Notification) {
        shortcut.disarm()
    }

    func windowWillClose(_ notification: Notification) {
        shortcut.disarm()
    }

    private func check() {
        guard let daemon, !asking else { return }
        asking = true
        attempt += 1
        let attempt = attempt
        daemon.send(.setupCheck) { [weak self] ok in
            if !ok { self?.failed(attempt) }
        }
        Task { [weak self] in
            try? await Task.sleep(for: Self.patience)
            self?.failed(attempt)
        }
    }

    private func failed(_ number: Int) {
        guard asking, number == attempt else { return }
        asking = false
        agent = .unreachable(Helpers.unreachableMessage)
        render()
    }

    private func makeWindow() -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: Self.width + 40, height: 400),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Set Up Clip"
        window.isReleasedWhenClosed = false
        window.delegate = self

        installButton = ActionButton("How to Install") { Self.open(Self.installAgent) }
        installButton.setAccessibilityLabel("How to install omp")
        againButton = ActionButton("Check Again") { [weak self] in
            self?.agent = .checking
            self?.check()
            self?.render()
        }
        connectButton = ActionButton("Set Up") { [weak self] in self?.connectExtension() }
        connectButton.setAccessibilityLabel("Set up the Chrome connection")
        extensionButton = ActionButton("Get the Extension") { Self.open(Self.installExtension) }
        let change = ActionButton("Change Shortcut…") { [weak self] in self?.onSettings() }
        let done = ActionButton("Done") { [weak window] in window?.close() }
        done.keyEquivalent = "\r"

        let column = Views.column(spacing: 22)
        column.translatesAutoresizingMaskIntoConstraints = false
        func section(_ title: String, _ views: [NSView]) {
            let stack = Views.column(spacing: 6)
            let heading = Views.label(13, weight: .semibold)
            heading.stringValue = title
            stack.addArrangedSubview(heading)
            for view in views {
                if view is NSTextField {
                    Views.add(view, to: stack, width: Self.width)
                } else {
                    stack.addArrangedSubview(view)
                }
            }
            column.addArrangedSubview(stack)
        }
        section("omp, the agent", [agentLine, agentNext, agentDetail, Views.row([installButton, againButton])])
        section("Shortcut", [shortcut.view, change])
        section("Page text (optional)", [textLine, Views.row([connectButton, extensionButton])])
        let end = NSStackView()
        end.addView(done, in: .trailing)
        Views.add(end, to: column, width: Self.width)

        let content = window.contentView!
        content.addSubview(column)
        NSLayoutConstraint.activate([
            column.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
            column.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
            column.widthAnchor.constraint(equalToConstant: Self.width),
        ])
        return window
    }

    private func fit() {
        guard let window, let column = window.contentView?.subviews.first else { return }
        window.contentView?.layoutSubtreeIfNeeded()
        window.setContentSize(NSSize(width: Self.width + 40, height: column.fittingSize.height + 40))
    }

    private static func open(_ address: String) {
        if let url = URL(string: address) { NSWorkspace.shared.open(url) }
    }

    private func connectExtension() {
        companionFailure = nil
        connectButton.isEnabled = false
        settings.installCompanion { [weak self] ok in
            guard let self else { return }
            self.connectButton.isEnabled = true
            if !ok { self.companionFailure = "Couldn't set up the connection. Try again." }
            self.render()
        }
    }

    // MARK: - Rendering

    private func render() {
        renderAgent()
        renderPageText(extensionSetUp: SettingsController.extensionSetUp, isDev: ClipVariant.isDev)
        shortcut.refresh()
    }

    private func renderAgent() {
        var line = "Looking for omp…"
        var next: String?
        var detail: String?
        var offersInstall = false
        var offersAgain = false
        switch agent {
        case .checking:
            break
        case .unreachable(let message):
            line = "⚠︎ \(message)"
            offersAgain = true
        case .checked(let result):
            let name = result.command
            switch result.status {
            case "ready" where result.providers == []:
                line = "⚠︎ \(name) starts, but no model provider is signed in."
                next = "In Terminal, run \(name) and type /login. Then check again."
                offersAgain = true
            case "ready":
                line = "✓ \(name) is ready."
                next = result.providers.map { "Models from: \($0.joined(separator: ", "))." }
            case "missing" where name == "omp":
                line = "⚠︎ Clip can't find omp."
                next = "Install it, then check again."
                offersInstall = true
                offersAgain = true
            case "missing":
                line = "⚠︎ Clip can't find \(name)."
                next = "It is set in ~/.clip/config.json. Fix the path there, then check again."
                offersAgain = true
            default:
                line = "⚠︎ \(name) didn't start."
                next = "Run \(name) in Terminal to see why. Then check again."
                detail = result.error
                offersAgain = true
            }
        }
        agentLine.stringValue = line
        agentNext.stringValue = next ?? ""
        agentNext.isHidden = next == nil
        agentDetail.stringValue = detail ?? ""
        agentDetail.toolTip = detail
        agentDetail.isHidden = detail == nil
        installButton.isHidden = !offersInstall
        againButton.isHidden = !offersAgain
        againButton.superview?.isHidden = !offersInstall && !offersAgain
    }

    private func renderPageText(extensionSetUp: Bool, isDev: Bool) {
        var connected = false
        if case .checked(let result) = agent { connected = result.companion == true }
        let always = "Clip always sees a page's title and address. "
        if connected {
            textLine.stringValue = "✓ Clip can also read selected text and page content in Chrome."
        } else if isDev {
            textLine.stringValue = always + "The Chrome extension connects to the release Clip only."
        } else if extensionSetUp {
            textLine.stringValue = always + "To read its text, install the Clip extension in Chrome and turn on "
                + "“Share pages with the Clip app” in its side panel. If you had the extension already, reload it."
        } else {
            textLine.stringValue = always + "To read its text, click Set Up, install the Clip extension in Chrome, "
                + "and turn on “Share pages with the Clip app” in its side panel."
        }
        if let companionFailure { textLine.stringValue += " \(companionFailure)" }
        connectButton.isHidden = connected || extensionSetUp || isDev
        extensionButton.isHidden = connected || isDev
        connectButton.superview?.isHidden = connected || isDev
    }

    /// The window's content in one fixed state, for `--render-states`. Never shows the window.
    func snapshotView(
        agent: Agent, extensionSetUp: Bool, keysArrived: Bool = false, overdue: Bool = false,
        doubleShift: Bool = false, doubleArrived: Bool = false
    ) -> NSView {
        let window = window ?? makeWindow()
        self.window = window
        self.agent = agent
        renderAgent()
        renderPageText(extensionSetUp: extensionSetUp, isDev: false)
        shortcut.show(
            shortcut: .standard, status: .registered, keysArrived: keysArrived, overdue: overdue,
            doubleShift: doubleShift, doubleArrived: doubleArrived)
        fit()
        return window.contentView!
    }
}
