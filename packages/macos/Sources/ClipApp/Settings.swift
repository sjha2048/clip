import AppKit

/// Settings window: window text size and appearance, shortcut recorder, Chrome companion
/// opt-in/removal, and permission help.
@MainActor
final class SettingsController: NSObject, NSWindowDelegate {
    private static let companionKey = "companionDaemonPath"
    /// Whether this app connected the Chrome extension.
    static var extensionSetUp: Bool { UserDefaults.standard.string(forKey: companionKey) != nil }

    private let hotKey: HotKeyController
    var onShortcutChanged: () -> Void = {}
    var onStyleChanged: () -> Void = {}
    var onSetup: () -> Void = {}

    private var window: NSWindow?
    private var tabs: NSSegmentedControl!
    /// One column for each tab.
    private var pages: [NSStackView] = []
    private var recorder: Any?
    private let shortcutLabel = Views.label(13, weight: .semibold)
    private let shortcutCheck: ShortcutCheck
    private let companionStatus = Views.wrapping(12, color: .secondaryLabelColor, lines: 4)
    private var recordButton: ActionButton!
    private var resetButton: ActionButton!
    private var installButton: ActionButton!
    private var removeButton: ActionButton!
    var daemon: DaemonSending?
    private let harnessPopup = NSPopUpButton()
    private let modelPopup = NSPopUpButton()
    private let textSizePopup = NSPopUpButton()
    private let appearancePopup = NSPopUpButton()
    private let modelReasonLabel = Views.wrapping(11.5, color: .secondaryLabelColor, lines: 4)
    private var finishSoundCheckbox: NSButton?
    private let repoRootsField = NSTextField()
    private let rootsSavedLabel = Views.label(12, weight: .medium, color: .secondaryLabelColor)
    private let harnessSavedLabel = Views.label(12, weight: .medium, color: .secondaryLabelColor)

    private static let defaultRepoRoots = ["~/Desktop", "~/code", "~/work"]

    private var modelState: ModelStateInfo?
    private var harnessIds: [String] = []
    private var modelSelectors: [String] = []
    private var selectedHarnessId = ""
    private var selectedModelSelector = ""
    /// A model choice was sent and the daemon has not answered yet.
    private var awaitingChoice = false

    init(hotKey: HotKeyController) {
        self.hotKey = hotKey
        shortcutCheck = ShortcutCheck(hotKey: hotKey, width: 420)
        super.init()
        shortcutCheck.onResize = { [weak self] in
            if let self, let window = self.window { self.fit(window) }
        }
    }

    func show() {
        let window = window ?? makeWindow()
        self.window = window
        if !window.isVisible { shortcutCheck.reset() }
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

    func windowDidBecomeKey(_ notification: Notification) {
        armShortcutCheck()
    }

    /// The check takes the next press of the shortcut, so only while it is on screen.
    private func armShortcutCheck() {
        if tabs.selectedSegment == 0 { shortcutCheck.arm() } else { shortcutCheck.disarm() }
    }

    func windowDidResignKey(_ notification: Notification) {
        stopRecording()
        shortcutCheck.disarm()
    }

    func windowWillClose(_ notification: Notification) {
        stopRecording()
        shortcutCheck.disarm()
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

        let width: CGFloat = 420
        let content = Views.column(spacing: 20)
        content.translatesAutoresizingMaskIntoConstraints = false
        tabs = NSSegmentedControl(
            labels: ["General", "Browser", "Side Panel"], trackingMode: .selectOne, target: self,
            action: #selector(tabChanged))
        tabs.setAccessibilityLabel("Settings")
        Views.add(tabs, to: content, width: width)
        // One stack per section, so a hidden status line never changes the gap between sections.
        var section = content
        func page() {
            pages.append(Views.column(spacing: 24))
            content.addArrangedSubview(pages[pages.count - 1])
        }
        func heading(_ text: String) {
            section = Views.column(spacing: 8)
            pages[pages.count - 1].addArrangedSubview(section)
            let label = Views.label(13, weight: .semibold)
            label.stringValue = text
            section.addArrangedSubview(label)
        }
        func note(_ text: String) {
            let label = Views.wrapping(12, color: .secondaryLabelColor, lines: 0)
            label.stringValue = text
            Views.add(label, to: section, width: width)
        }
        page()
        heading("Shortcut")
        section.addArrangedSubview(Views.row([shortcutLabel, recordButton, resetButton]))
        section.addArrangedSubview(shortcutCheck.view)

        heading("Notifications")
        let finishSound = NSButton(
            checkboxWithTitle: NotificationRules.finishSoundTitle, target: self,
            action: #selector(finishSoundChanged(_:)))
        finishSound.state = UserDefaults.standard.bool(forKey: NotificationRules.finishSoundKey) ? .on : .off
        finishSoundCheckbox = finishSound
        section.addArrangedSubview(finishSound)

        heading("Window")
        let textSizeLabel = Views.label(12, weight: .medium, color: .labelColor)
        textSizeLabel.stringValue = "Text size:"
        textSizeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        textSizePopup.removeAllItems()
        textSizePopup.addItems(withTitles: Theme.scaleSteps.map { "\(Int(($0 * 100).rounded()))%" })
        textSizePopup.widthAnchor.constraint(equalToConstant: 96).isActive = true
        textSizePopup.target = self
        textSizePopup.action = #selector(textSizeChanged)
        textSizePopup.setAccessibilityLabel("Text size")
        section.addArrangedSubview(Views.row([textSizeLabel, textSizePopup]))

        let appearanceLabel = Views.label(12, weight: .medium, color: .labelColor)
        appearanceLabel.stringValue = "Appearance:"
        appearanceLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        appearancePopup.removeAllItems()
        appearancePopup.addItems(withTitles: Theme.Appearance.allCases.map(\.title))
        appearancePopup.widthAnchor.constraint(equalToConstant: 120).isActive = true
        appearancePopup.target = self
        appearancePopup.action = #selector(appearanceChanged)
        appearancePopup.setAccessibilityLabel("Appearance")
        section.addArrangedSubview(Views.row([appearanceLabel, appearancePopup]))
        updateStyleControls()

        heading("Local repositories")
        note("Folders that hold your checkouts, separated by commas. Both Clip's window and the Chrome side panel "
            + "look in them.")
        repoRootsField.placeholderString = "~/Desktop, ~/code, ~/work"
        repoRootsField.font = .systemFont(ofSize: 12)
        repoRootsField.setAccessibilityLabel("Local repo roots")
        Views.add(repoRootsField, to: section, width: width)
        let saveRootsButton = ActionButton("Save") { [weak self] in self?.saveRepoRoots() }
        saveRootsButton.setAccessibilityLabel("Save local repositories")
        section.addArrangedSubview(Views.row([saveRootsButton, rootsSavedLabel]))

        heading("Setup")
        note("Checks omp, the shortcut and the Chrome extension.")
        section.addArrangedSubview(ActionButton("Set Up Clip…") { [weak self] in self?.onSetup() })

        page()
        heading("Chrome extension")
        if ClipVariant.isDev {
            note("The Chrome extension connects to the release Clip only. This build can't set it up or remove it.")
        } else {
            note("Lets Clip read selected text and page content in Chrome. Without it, Clip sees only the page's "
                + "title and address. Install the Clip extension in Chrome as well.")
            section.addArrangedSubview(Views.row([installButton, removeButton]))
        }
        Views.add(companionStatus, to: section, width: width)

        heading("Browser access")
        note("Clip reads your current tab only when you open it. macOS asks once for each browser.")
        section.addArrangedSubview(automation)

        page()
        heading("Harness and model")
        note("For new sessions in the side panel only. Only installed harnesses and approved providers are offered.")
        note("Clip's window does not use these. It runs omp with your own omp settings and login, so page content "
            + "goes to the model provider set up there.")

        harnessPopup.removeAllItems()
        harnessPopup.widthAnchor.constraint(equalToConstant: 160).isActive = true
        harnessPopup.target = self
        harnessPopup.action = #selector(harnessChanged)

        modelPopup.removeAllItems()
        modelPopup.widthAnchor.constraint(equalToConstant: 330).isActive = true
        modelPopup.target = self
        modelPopup.action = #selector(modelChanged)

        let saveHarnessButton = ActionButton("Save") { [weak self] in self?.saveChoice() }
        saveHarnessButton.setAccessibilityLabel("Save harness and model")

        let harnessLabel = Views.label(12, weight: .medium, color: .labelColor)
        harnessLabel.stringValue = "Harness:"
        harnessLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        section.addArrangedSubview(Views.row([harnessLabel, harnessPopup]))

        let modelLabel = Views.label(12, weight: .medium, color: .labelColor)
        modelLabel.stringValue = "Model:"
        modelLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        section.addArrangedSubview(Views.row([modelLabel, modelPopup]))

        Views.add(modelReasonLabel, to: section, width: width)
        modelReasonLabel.stringValue = ""
        modelReasonLabel.isHidden = true

        section.addArrangedSubview(Views.row([saveHarnessButton, harnessSavedLabel]))

        let root = window.contentView!
        root.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: root.topAnchor, constant: 20),
            content.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20),
            content.widthAnchor.constraint(equalToConstant: width),
        ])
        select(tab: 0)
        return window
    }

    private func select(tab: Int) {
        tabs.selectedSegment = tab
        for (index, page) in pages.enumerated() { page.isHidden = index != tab }
    }

    @objc private func tabChanged() {
        stopRecording()
        select(tab: tabs.selectedSegment)
        armShortcutCheck()
        if let window { fit(window) }
    }

    /// Fits the height to the tab shown, with the title bar staying where it is.
    private func fit(_ window: NSWindow) {
        guard let content = window.contentView?.subviews.first else { return }
        window.contentView?.layoutSubtreeIfNeeded()
        let size = NSSize(width: content.frame.width + 40, height: content.fittingSize.height + 40)
        var frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: size))
        frame.origin = NSPoint(x: window.frame.minX, y: window.frame.maxY - frame.height)
        window.setFrame(frame, display: true)
    }

    private func refresh() {
        loadRepoRoots()
        finishSoundCheckbox?.state =
            UserDefaults.standard.bool(forKey: NotificationRules.finishSoundKey) ? .on : .off
        rootsSavedLabel.stringValue = ""
        updateStyleControls()
        if let state = modelState {
            applyModelState(state)
        } else {
            daemon?.send(.modelState(refresh: true))
        }
        display(shortcut: hotKey.shortcut, extensionSetUp: Self.extensionSetUp)
        shortcutCheck.refresh()
    }

    /// Keeps the settings controls in step with a text size changed by the window's shortcuts.
    func styleChanged() {
        updateStyleControls()
    }

    private func updateStyleControls() {
        if let index = Theme.scaleSteps.firstIndex(where: { abs($0 - Theme.scale) < 0.001 }),
           index < textSizePopup.numberOfItems {
            textSizePopup.selectItem(at: index)
        }
        if let index = Theme.Appearance.allCases.firstIndex(of: Theme.appearance),
           index < appearancePopup.numberOfItems {
            appearancePopup.selectItem(at: index)
        }
    }

    @objc private func textSizeChanged() {
        let index = textSizePopup.indexOfSelectedItem
        guard Theme.scaleSteps.indices.contains(index) else { return }
        if Theme.setScale(Theme.scaleSteps[index]) { onStyleChanged() }
    }

    @objc private func appearanceChanged() {
        let index = appearancePopup.indexOfSelectedItem
        let modes = Theme.Appearance.allCases
        guard modes.indices.contains(index) else { return }
        Theme.setAppearance(modes[index])
        onStyleChanged()
    }

    func updateModelState(_ state: ModelStateInfo) {
        modelState = state
        applyModelState(state)
        if awaitingChoice {
            awaitingChoice = false
            harnessSavedLabel.stringValue = "Saved"
        }
        if let window { fit(window) }
    }

    /// The daemon refused the choice that was just sent.
    func choiceRejected(_ message: String) {
        guard awaitingChoice else { return }
        awaitingChoice = false
        harnessSavedLabel.stringValue = message
    }

    private func applyModelState(_ state: ModelStateInfo) {
        let installed = state.harnesses
        harnessIds = installed.map(\.id)
        harnessPopup.removeAllItems()
        harnessPopup.addItems(withTitles: installed.map(\.label))
        let wantedHarness = state.saved.harness
            ?? state.effective?.harness
            ?? installed.first?.id
            ?? ""
        let harnessIndex = harnessIds.firstIndex(of: wantedHarness) ?? (installed.isEmpty ? -1 : 0)
        if harnessIndex >= 0 {
            harnessPopup.selectItem(at: harnessIndex)
            selectedHarnessId = harnessIds[harnessIndex]
        } else {
            selectedHarnessId = wantedHarness
        }
        populateModelPopup(
            harness: selectedHarnessId,
            preferred: state.saved.model
                ?? (state.effective?.harness == selectedHarnessId ? state.effective?.selector : nil))
        let reason = state.reason?.trimmed ?? ""
        modelReasonLabel.stringValue = reason
        modelReasonLabel.isHidden = reason.isEmpty
        harnessSavedLabel.stringValue = ""
    }

    private func populateModelPopup(harness: String, preferred: String?) {
        guard let state = modelState else { return }
        let models = state.modelsByHarness?[harness]
            ?? (state.effective?.harness == harness ? state.models : [])
        var rows: [String] = []
        for provider in state.approvedProviders {
            let entry = models.first(where: { $0.provider == provider.id })
            for model in entry?.models ?? [] {
                rows.append("\(provider.id)/\(model)")
            }
        }
        modelSelectors = rows
        modelPopup.removeAllItems()
        if rows.isEmpty {
            modelPopup.addItem(withTitle: state.reason ?? "No approved models")
            modelPopup.isEnabled = false
            // Nothing to choose from: saving leaves the stored model as it is.
            selectedModelSelector = ""
            return
        }
        modelPopup.isEnabled = true
        modelPopup.addItems(withTitles: rows)
        let target = preferred.flatMap { rows.contains($0) ? $0 : nil }
            ?? state.effective.flatMap { $0.harness == harness && rows.contains($0.selector) ? $0.selector : nil }
            ?? rows[0]
        if let idx = rows.firstIndex(of: target) {
            modelPopup.selectItem(at: idx)
        }
        selectedModelSelector = modelSelectors[max(0, modelPopup.indexOfSelectedItem)]
    }

    @objc private func harnessChanged() {
        let idx = harnessPopup.indexOfSelectedItem
        guard idx >= 0, idx < harnessIds.count else { return }
        selectedHarnessId = harnessIds[idx]
        let preferred = modelState?.saved.harness == selectedHarnessId ? modelState?.saved.model : nil
        populateModelPopup(harness: selectedHarnessId, preferred: preferred)
        harnessSavedLabel.stringValue = ""
    }

    @objc private func modelChanged() {
        let idx = modelPopup.indexOfSelectedItem
        guard idx >= 0, idx < modelSelectors.count else { return }
        selectedModelSelector = modelSelectors[idx]
        harnessSavedLabel.stringValue = ""
    }

    @objc private func finishSoundChanged(_ sender: NSButton) {
        UserDefaults.standard.set(sender.state == .on, forKey: NotificationRules.finishSoundKey)
    }

    private func display(shortcut: Shortcut, extensionSetUp: Bool) {
        shortcutLabel.stringValue = shortcut.display
        resetButton.isHidden = shortcut == .standard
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
    func snapshotView(tab: Int = 0, finishSound: Bool = false) -> NSView {
        let window = window ?? makeWindow()
        self.window = window
        select(tab: tab)
        if let state = modelState { applyModelState(state) }
        repoRootsField.stringValue = Self.defaultRepoRoots.joined(separator: ", ")
        finishSoundCheckbox?.state = finishSound ? .on : .off
        harnessSavedLabel.stringValue = ""
        updateStyleControls()
        display(shortcut: .standard, extensionSetUp: false)
        shortcutCheck.show(
            shortcut: .standard, status: .registered, keysArrived: false, overdue: false, doubleShift: false,
            doubleArrived: false)
        fit(window)
        return window.contentView!
    }

    private var configFileURL: URL {
        ClipPaths.stateDir.appendingPathComponent("config.json")
    }

    private func loadRepoRoots() {
        var roots = Self.defaultRepoRoots
        if let data = try? Data(contentsOf: configFileURL),
           let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let saved = dict["repoRoots"] as? [String], !saved.isEmpty {
            roots = saved
        }
        repoRootsField.stringValue = roots.joined(separator: ", ")
    }

    private func saveRepoRoots() {
        var dict: [String: Any] = [:]
        // Writing over a file we can't parse would drop approvedProviders and everything else in it.
        if FileManager.default.fileExists(atPath: configFileURL.path) {
            guard let data = try? Data(contentsOf: configFileURL),
                  let existing = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            else {
                rootsSavedLabel.stringValue = "Not saved: config.json is not valid JSON."
                return
            }
            dict = existing
        }

        let roots = repoRootsField.stringValue.split(separator: ",").map { String($0).trimmed }.filter { !$0.isEmpty }
        if roots.isEmpty {
            dict.removeValue(forKey: "repoRoots")
        } else {
            dict["repoRoots"] = roots
        }
        do {
            try FileManager.default.createDirectory(at: ClipPaths.stateDir, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: configFileURL, options: .atomic)
            rootsSavedLabel.stringValue = "Saved"
        } catch {
            rootsSavedLabel.stringValue = "Save failed"
        }
    }

    private func saveChoice() {
        guard let daemon else { return }
        let harness = selectedHarnessId.isEmpty ? harnessIds.first ?? "" : selectedHarnessId
        let model = selectedModelSelector
        harnessSavedLabel.stringValue = "Saving…"
        awaitingChoice = true
        daemon.send(.setModelChoice(harness: harness.isEmpty ? nil : harness, model: model.isEmpty ? nil : model)) {
            [weak self] ok in
            if !ok { self?.choiceRejected("Save failed") }
        }
    }

    private func startRecording() {
        stopRecording()
        // Release the current combination so it can be recorded again.
        hotKey.unregister()
        shortcutCheck.pause()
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
        if window?.isKeyWindow == true { shortcutCheck.arm() }
        onShortcutChanged()
    }

    /// Registers the Chrome native messaging host. `then` hears how it went.
    func installCompanion(then: @escaping @MainActor @Sendable (Bool) -> Void = { _ in }) {
        guard !ClipVariant.isDev else { return }
        let daemonPath = Helpers.bundledDaemonPath
        runCompanion(
            ["install-host"], progress: "Setting up…",
            done: "Set up. Reload the Clip extension in Chrome.", failed: "Couldn't set up. Try again."
        ) { ok in
            // Without a bundled daemon there is nothing to re-point after a move.
            if ok { UserDefaults.standard.set(daemonPath ?? "", forKey: Self.companionKey) }
            then(ok)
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
