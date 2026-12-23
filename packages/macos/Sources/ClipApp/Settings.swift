import AppKit

/// Settings window: shortcut recorder, Chrome companion opt-in/removal, and permission help.
@MainActor
final class SettingsController: NSObject, NSWindowDelegate {
    private static let companionKey = "companionDaemonPath"

    private let hotKey: HotKeyController
    var onShortcutChanged: () -> Void = {}

    private var window: NSWindow?
    private var recorder: Any?
    private let shortcutLabel = Views.label(13, weight: .semibold)
    private let shortcutStatus = Views.wrapping(12, color: .labelColor, lines: 3)
    private let companionStatus = Views.wrapping(12, color: .secondaryLabelColor, lines: 4)
    private var recordButton: ActionButton!
    private var resetButton: ActionButton!
    private var installButton: ActionButton!
    private var removeButton: ActionButton!
    private let harnessPopup = NSPopUpButton()
    private let harnessCommandField = NSTextField()
    private let harnessArgsField = NSTextField()
    private let repoRootsField = NSTextField()
    private var saveHarnessButton: ActionButton!
    private let harnessSavedLabel = Views.label(12, weight: .medium, color: .secondaryLabelColor)

    private static let defaultHarness = "omp"
    private static let builtInHarnesses = ["omp", "pi", "opencode"]
    private static let defaultRepoRoots = ["~/Desktop", "~/code", "~/work"]

    private var initialHarness = SettingsController.defaultHarness
    private var initialArgsString = ""
    private var initialRepoRootsString = ""
    private var hadRepoRootsKey = false

    init(hotKey: HotKeyController) {
        self.hotKey = hotKey
        super.init()
    }

    func show() {
        let window = window ?? makeWindow()
        self.window = window
        refresh()
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    /// The registration stores absolute paths: refresh it after the app is moved or updated.
    func repairCompanionIfMoved() {
        guard !ClipVariant.isDev else { return }
        guard let registered = UserDefaults.standard.string(forKey: Self.companionKey),
              let bundled = Helpers.bundledDaemonPath, registered != bundled
        else { return }
        installCompanion()
    }

    func windowWillClose(_ notification: Notification) {
        stopRecording()
    }

    private func makeWindow() -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 460, height: 360),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Clip Settings"
        window.isReleasedWhenClosed = false
        window.delegate = self

        recordButton = ActionButton("Change…") { [weak self] in self?.startRecording() }
        resetButton = ActionButton("Reset to ⌥Space") { [weak self] in self?.apply(.standard) }
        installButton = ActionButton("Set Up") { [weak self] in self?.installCompanion() }
        installButton.setAccessibilityLabel("Set up the Chrome extension")
        removeButton = ActionButton("Remove") { [weak self] in self?.removeCompanion() }
        removeButton.setAccessibilityLabel("Remove the Chrome extension connection")
        let automation = ActionButton("Open Automation Settings") {
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation") {
                NSWorkspace.shared.open(url)
            }
        }

        // One stack per section, so a hidden status line never changes the gap between sections.
        let column = Views.column(spacing: 24)
        column.translatesAutoresizingMaskIntoConstraints = false
        let width: CGFloat = 420
        var section = column
        func heading(_ text: String) {
            section = Views.column(spacing: 8)
            column.addArrangedSubview(section)
            let label = Views.label(13, weight: .semibold)
            label.stringValue = text
            section.addArrangedSubview(label)
        }
        func note(_ text: String) {
            let label = Views.wrapping(12, color: .secondaryLabelColor, lines: 0)
            label.stringValue = text
            Views.add(label, to: section, width: width)
        }
        heading("Shortcut")
        section.addArrangedSubview(Views.row([shortcutLabel, recordButton, resetButton]))
        Views.add(shortcutStatus, to: section, width: width)
        heading("Chrome extension")
        if ClipVariant.isDev {
            note("The Chrome extension connects to the release Clip only. This build can't set it up or remove it.")
        } else {
            note("Lets Clip read selected text and page content in Chrome. Without it, Clip sees only the page's "
                + "title and address. Install the Clip extension in Chrome as well.")
            section.addArrangedSubview(Views.row([installButton, removeButton]))
        }
        Views.add(companionStatus, to: section, width: width)
        heading("Harness")
        note("CLI coding harness launched in the overlay terminal, and local directories searched for matching git repositories.")

        harnessPopup.removeAllItems()
        harnessPopup.addItems(withTitles: Self.builtInHarnesses)
        harnessPopup.widthAnchor.constraint(equalToConstant: 140).isActive = true

        harnessCommandField.placeholderString = "Optional custom binary path"
        harnessCommandField.font = .systemFont(ofSize: 12)
        harnessCommandField.widthAnchor.constraint(equalToConstant: width).isActive = true

        harnessArgsField.placeholderString = "Optional custom args"
        harnessArgsField.font = .systemFont(ofSize: 12)
        harnessArgsField.widthAnchor.constraint(equalToConstant: width).isActive = true

        repoRootsField.placeholderString = "~/Desktop, ~/code, ~/work"
        repoRootsField.font = .systemFont(ofSize: 12)
        repoRootsField.widthAnchor.constraint(equalToConstant: width).isActive = true

        saveHarnessButton = ActionButton("Save") { [weak self] in self?.saveHarnessConfig() }
        saveHarnessButton.isPrimary = true

        let harnessLabel = Views.label(12, weight: .medium, color: .labelColor)
        harnessLabel.stringValue = "Harness:"
        section.addArrangedSubview(Views.row([harnessLabel, harnessPopup]))

        let cmdLabel = Views.label(11.5, weight: .regular, color: .secondaryLabelColor)
        cmdLabel.stringValue = "Custom binary path"
        section.addArrangedSubview(cmdLabel)
        section.addArrangedSubview(harnessCommandField)

        let argsLabel = Views.label(11.5, weight: .regular, color: .secondaryLabelColor)
        argsLabel.stringValue = "Custom args"
        section.addArrangedSubview(argsLabel)
        section.addArrangedSubview(harnessArgsField)

        let rootsLabel = Views.label(11.5, weight: .regular, color: .secondaryLabelColor)
        rootsLabel.stringValue = "Local repo roots (comma-separated)"
        section.addArrangedSubview(rootsLabel)
        section.addArrangedSubview(repoRootsField)

        section.addArrangedSubview(Views.row([saveHarnessButton, harnessSavedLabel]))

        heading("Browser access")
        note("Clip reads your current tab only when you open it. macOS asks once for each browser.")
        section.addArrangedSubview(automation)

        let content = window.contentView!
        content.addSubview(column)
        NSLayoutConstraint.activate([
            column.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
            column.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
            column.widthAnchor.constraint(equalToConstant: width),
        ])
        return window
    }

    private func fit(_ window: NSWindow) {
        guard let column = window.contentView?.subviews.first else { return }
        window.contentView?.layoutSubtreeIfNeeded()
        window.setContentSize(NSSize(width: column.frame.width + 40, height: column.fittingSize.height + 40))
    }

    private func refresh() {
        loadHarnessConfig()
        display(
            shortcut: hotKey.shortcut, status: hotKey.status,
            extensionSetUp: UserDefaults.standard.string(forKey: Self.companionKey) != nil)
    }

    private func display(shortcut: Shortcut, status: HotKeyController.Status, extensionSetUp: Bool) {
        shortcutLabel.stringValue = shortcut.display
        resetButton.isHidden = shortcut == .standard
        if case .conflict(let reason) = status {
            shortcutStatus.stringValue = "\(reason) Choose another one."
        } else {
            shortcutStatus.stringValue = ""
        }
        shortcutStatus.isHidden = shortcutStatus.stringValue.isEmpty
        if ClipVariant.isDev {
            installButton.isHidden = true
            removeButton.isHidden = true
        } else {
            installButton.isHidden = extensionSetUp
            removeButton.isHidden = !extensionSetUp
        }
        if let missing = Helpers.missingDaemonMessage { companionStatus.stringValue = missing }
        companionStatus.isHidden = companionStatus.stringValue.isEmpty
        if let window { fit(window) }
    }

    /// The window's content with fixed values, for `--render-states`. Never shows the window.
    func snapshotView() -> NSView {
        let window = window ?? makeWindow()
        self.window = window
        harnessPopup.selectItem(withTitle: Self.defaultHarness)
        harnessCommandField.stringValue = ""
        harnessArgsField.stringValue = ""
        repoRootsField.stringValue = Self.defaultRepoRoots.joined(separator: ", ")
        harnessSavedLabel.stringValue = ""
        display(shortcut: .standard, status: .registered, extensionSetUp: false)
        return window.contentView!
    }

    private var configFileURL: URL {
        ClipPaths.stateDir.appendingPathComponent("config.json")
    }

    private func loadHarnessConfig() {
        var selectedHarness = Self.defaultHarness
        var command = ""
        var args = ""
        var roots = Self.defaultRepoRoots
        var hasRepoRootsKey = false

        if let data = try? Data(contentsOf: configFileURL),
           let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            if let harness = dict["harness"] as? String, !harness.isEmpty {
                selectedHarness = harness
            } else if let harnessObj = dict["harness"] as? [String: Any] {
                if let id = harnessObj["id"] as? String, !id.isEmpty {
                    selectedHarness = id
                } else if let name = harnessObj["name"] as? String, !name.isEmpty {
                    selectedHarness = name
                }
            } else if let def = dict["defaultHarness"] as? String, !def.isEmpty {
                selectedHarness = def
            }
            if let cmd = dict["harnessCommand"] as? String {
                command = cmd
            }
            if let argList = dict["harnessArgs"] as? [String] {
                args = Self.formatArgs(argList)
            }
            if dict["repoRoots"] != nil {
                hasRepoRootsKey = true
                if let rootList = dict["repoRoots"] as? [String], !rootList.isEmpty {
                    roots = rootList
                }
            }
        }

        if harnessPopup.indexOfItem(withTitle: selectedHarness) == -1 {
            harnessPopup.addItem(withTitle: selectedHarness)
        }
        harnessPopup.selectItem(withTitle: selectedHarness)
        harnessCommandField.stringValue = command
        harnessArgsField.stringValue = args
        let rootsString = roots.joined(separator: ", ")
        repoRootsField.stringValue = rootsString
        harnessSavedLabel.stringValue = ""

        initialHarness = selectedHarness
        initialArgsString = args
        initialRepoRootsString = rootsString
        hadRepoRootsKey = hasRepoRootsKey
    }

    private func saveHarnessConfig() {
        var dict: [String: Any] = [:]
        if let data = try? Data(contentsOf: configFileURL),
           let existing = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            dict = existing
        }

        let selectedHarness = harnessPopup.titleOfSelectedItem ?? Self.defaultHarness
        let hasLegacyObjectHarness = dict["harness"] is [String: Any]
        if selectedHarness != initialHarness || !hasLegacyObjectHarness {
            dict["harness"] = selectedHarness
        }

        let cmd = harnessCommandField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if cmd.isEmpty {
            dict.removeValue(forKey: "harnessCommand")
        } else {
            dict["harnessCommand"] = cmd
        }

        let argsString = harnessArgsField.stringValue
        if argsString != initialArgsString {
            let args = Self.splitArgs(argsString)
            if args.isEmpty {
                dict.removeValue(forKey: "harnessArgs")
            } else {
                dict["harnessArgs"] = args
            }
        }

        let rootsString = repoRootsField.stringValue
        if rootsString != initialRepoRootsString || hadRepoRootsKey {
            let roots = rootsString
                .split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            if roots.isEmpty {
                dict.removeValue(forKey: "repoRoots")
            } else {
                dict["repoRoots"] = roots
            }
        }

        do {
            try FileManager.default.createDirectory(at: ClipPaths.stateDir, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: configFileURL, options: .atomic)
            initialHarness = selectedHarness
            initialArgsString = argsString
            initialRepoRootsString = rootsString
            hadRepoRootsKey = dict["repoRoots"] != nil
            harnessSavedLabel.stringValue = "Saved"
        } catch {
            harnessSavedLabel.stringValue = "Save failed"
        }
    }

    private static func formatArgs(_ args: [String]) -> String {
        args.map { arg in
            if arg.isEmpty || arg.contains(where: { $0.isWhitespace || $0 == "\"" || $0 == "'" || $0 == "\\" }) {
                let escaped = arg
                    .replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: "\"", with: "\\\"")
                return "\"\(escaped)\""
            }
            return arg
        }.joined(separator: " ")
    }

    private static func splitArgs(_ input: String) -> [String] {
        var result: [String] = []
        var current = ""
        var inToken = false
        var quote: Character?
        var escaping = false

        for ch in input {
            if escaping {
                current.append(ch)
                inToken = true
                escaping = false
                continue
            }
            if let activeQuote = quote {
                if activeQuote == "\"" && ch == "\\" {
                    escaping = true
                } else if ch == activeQuote {
                    quote = nil
                } else {
                    current.append(ch)
                }
                inToken = true
            } else {
                if ch == "\\" {
                    escaping = true
                    inToken = true
                } else if ch == "\"" || ch == "'" {
                    quote = ch
                    inToken = true
                } else if ch.isWhitespace {
                    if inToken {
                        result.append(current)
                        current = ""
                        inToken = false
                    }
                } else {
                    current.append(ch)
                    inToken = true
                }
            }
        }
        if inToken {
            result.append(current)
        }
        return result
    }

    private func startRecording() {
        stopRecording()
        // Release the current combination so it can be recorded again.
        hotKey.unregister()
        recordButton.title = "Press the new keys (esc cancels)"
        recorder = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            // NSEvent is not Sendable: hand over only the values needed.
            let (window, keyCode) = (event.windowNumber, event.keyCode)
            let (flags, characters) = (event.modifierFlags, event.charactersIgnoringModifiers)
            let consumed = MainActor.assumeIsolated {
                self?.record(window: window, keyCode: keyCode, flags: flags, characters: characters) ?? false
            }
            return consumed ? nil : event
        }
    }

    private func record(window number: Int, keyCode: UInt16, flags: NSEvent.ModifierFlags, characters: String?) -> Bool {
        guard number == window?.windowNumber else { return false }
        if keyCode == 53 {
            apply(hotKey.shortcut)
        } else if let shortcut = Shortcut(keyCode: keyCode, flags: flags, characters: characters) {
            apply(shortcut)
        }
        return true
    }

    private func stopRecording() {
        guard let recorder else { return }
        NSEvent.removeMonitor(recorder)
        self.recorder = nil
        recordButton.title = "Change…"
        if hotKey.status == .registered { hotKey.register(hotKey.shortcut) }
    }

    private func apply(_ shortcut: Shortcut) {
        if let recorder { NSEvent.removeMonitor(recorder) }
        recorder = nil
        recordButton.title = "Change…"
        shortcut.save()
        hotKey.register(shortcut)
        refresh()
        onShortcutChanged()
    }

    private func installCompanion() {
        guard !ClipVariant.isDev else { return }
        let daemonPath = Helpers.bundledDaemonPath
        runCompanion(
            ["install-host"], progress: "Setting up…",
            done: "Set up. Reload the Clip extension in Chrome.", failed: "Couldn't set up. Try again."
        ) { ok in
            // Without a bundled daemon there is nothing to re-point after a move.
            if ok { UserDefaults.standard.set(daemonPath ?? "", forKey: Self.companionKey) }
        }
    }

    private func removeCompanion() {
        guard !ClipVariant.isDev else { return }
        runCompanion(
            ["uninstall-host"], progress: "Removing…", done: "Removed.", failed: "Couldn't remove it. Try again."
        ) { ok in
            if ok { UserDefaults.standard.removeObject(forKey: Self.companionKey) }
        }
    }

    private func runCompanion(
        _ arguments: [String], progress: String, done: String, failed: String,
        then finish: @escaping @MainActor @Sendable (Bool) -> Void
    ) {
        companionStatus.stringValue = progress
        companionStatus.isHidden = false
        installButton?.isEnabled = false
        removeButton?.isEnabled = false
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = Helpers.runCLI(arguments)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    finish(result.ok)
                    guard let self, self.window != nil else { return }
                    self.installButton.isEnabled = true
                    self.removeButton.isEnabled = true
                    self.companionStatus.stringValue = result.ok ? done : failed
                    // The program's own output is technical: keep it out of the way.
                    self.companionStatus.toolTip = result.ok ? nil : result.output
                    self.refresh()
                }
            }
        }
    }
}
