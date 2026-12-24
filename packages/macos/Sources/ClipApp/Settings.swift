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
    var daemon: DaemonSending?
    private var modelPickerButton: ActionButton!
    private var modelPicker: ModelPickerController?
    private let modelReasonLabel = Views.wrapping(11.5, color: .secondaryLabelColor, lines: 4)
    private let repoRootsField = NSTextField()
    private var saveHarnessButton: ActionButton!
    private let harnessSavedLabel = Views.label(12, weight: .medium, color: .secondaryLabelColor)

    private static let defaultRepoRoots = ["~/Desktop", "~/code", "~/work"]

    private var modelState: ModelStateInfo?
    private var harnessIds: [String] = []
    private var selectedHarnessId = ""
    private var selectedModelSelector = ""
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
        modelPicker?.dismiss(restoreFocus: false)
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
        heading("Harness and model")
        note("Harness and model for new sessions. Only installed harnesses and approved providers are offered.")

        modelPickerButton = ActionButton("Choose model…") { [weak self] in self?.openModelPicker() }
        modelPickerButton.setAccessibilityLabel("Choose harness and model")
        modelPickerButton.toolTip = "Choose harness and model for new sessions"
        modelPickerButton.lineBreakMode = .byTruncatingTail
        if let chevron = NSImage(systemSymbolName: "chevron.up.chevron.down", accessibilityDescription: nil) {
            let config = NSImage.SymbolConfiguration(pointSize: 9, weight: .semibold)
            modelPickerButton.image = chevron.withSymbolConfiguration(config)
            modelPickerButton.imagePosition = .imageTrailing
            modelPickerButton.imageHugsTitle = true
            modelPickerButton.contentTintColor = Palette.buttonText
        }

        repoRootsField.placeholderString = "~/Desktop, ~/code, ~/work"
        repoRootsField.font = .systemFont(ofSize: 12)
        repoRootsField.widthAnchor.constraint(equalToConstant: width).isActive = true

        saveHarnessButton = ActionButton("Save") { [weak self] in self?.saveHarnessConfig() }
        saveHarnessButton.isPrimary = true

        Views.add(modelPickerButton, to: section, width: width)

        Views.add(modelReasonLabel, to: section, width: width)
        modelReasonLabel.stringValue = ""
        modelReasonLabel.isHidden = true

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
        if let state = modelState {
            applyModelState(state)
        } else {
            daemon?.send(.modelState(refresh: true))
        }
        display(
            shortcut: hotKey.shortcut, status: hotKey.status,
            extensionSetUp: UserDefaults.standard.string(forKey: Self.companionKey) != nil)
    }

    func updateModelState(_ state: ModelStateInfo) {
        modelState = state
        applyModelState(state)
        if let window { fit(window) }
    }

    private func applyModelState(_ state: ModelStateInfo) {
        let installed = state.harnesses
        harnessIds = installed.map(\.id)
        let wantedHarness = state.saved.harness
            ?? state.effective?.harness
            ?? installed.first?.id
            ?? ""
        let harnessIndex = harnessIds.firstIndex(of: wantedHarness) ?? (installed.isEmpty ? -1 : 0)
        let pickerOpen = modelPicker?.isOpen == true
        if pickerOpen, harnessIds.contains(selectedHarnessId) {
            // Keep the local selection while the picker is open; only refresh its list.
            let preferred = selectedModelSelector.isEmpty ? nil : selectedModelSelector
            populateModelSelection(harness: selectedHarnessId, preferred: preferred)
        } else if harnessIndex >= 0 {
            selectedHarnessId = harnessIds[harnessIndex]
            populateModelSelection(
                harness: selectedHarnessId,
                preferred: state.saved.model
                    ?? (state.effective?.harness == selectedHarnessId ? state.effective?.selector : nil))
        } else {
            selectedHarnessId = wantedHarness
            populateModelSelection(
                harness: selectedHarnessId,
                preferred: state.saved.model
                    ?? (state.effective?.harness == selectedHarnessId ? state.effective?.selector : nil))
        }
        let reason = state.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        modelReasonLabel.stringValue = reason
        modelReasonLabel.isHidden = reason.isEmpty
        harnessSavedLabel.stringValue = ""
        pushPickerStateIfOpen()
    }

    private func populateModelSelection(harness: String, preferred: String?) {
        guard let state = modelState else {
            updateModelPickerButton()
            return
        }
        let rows = ModelSelection.rows(state: state, harness: harness)
        if rows.isEmpty {
            selectedModelSelector = ""
            updateModelPickerButton()
            return
        }
        let selectors = rows.map(\.selector)
        let target = preferred.flatMap { selectors.contains($0) ? $0 : nil }
            ?? state.effective.flatMap {
                $0.harness == harness && selectors.contains($0.selector) ? $0.selector : nil
            }
            ?? rows[0].selector
        selectedModelSelector = target
        updateModelPickerButton()
    }

    private func updateModelPickerButton() {
        guard let button = modelPickerButton else { return }
        let state = modelState
        guard !selectedHarnessId.isEmpty else {
            button.title = state == nil ? "Choose model…" : "No approved model"
            button.toolTip = state?.reason?.nonEmptyTrimmed ?? "Choose harness and model for new sessions"
            return
        }
        let harness = ModelSelection.harnessLabel(selectedHarnessId, state: state)
        if let state, ModelSelection.rows(state: state, harness: selectedHarnessId).isEmpty {
            button.title = "\(harness) · No approved model"
        } else if !selectedModelSelector.isEmpty {
            button.title = ModelSelection.choiceText(
                harnessId: selectedHarnessId, selector: selectedModelSelector, state: state)
        } else {
            button.title = harness
        }
        button.toolTip = state?.reason?.nonEmptyTrimmed ?? "Choose harness and model for new sessions"
    }

    private func openModelPicker() {
        if let picker = modelPicker, picker.isOpen {
            picker.dismiss(restoreFocus: false)
            return
        }
        let picker: ModelPickerController
        if let existing = modelPicker {
            picker = existing
        } else {
            let created = ModelPickerController()
            created.onHarnessChange = { [weak self] id in self?.pickerHarnessChanged(id) }
            created.onPick = { [weak self] harness, selector in
                self?.pickerPicked(harness: harness, selector: selector)
            }
            created.onClose = { [weak self] restoreFocus in
                guard let self else { return }
                self.updateModelPickerButton()
                if restoreFocus {
                    self.window?.makeKey()
                }
                if let button = self.modelPickerButton {
                    self.window?.makeFirstResponder(button)
                }
            }
            modelPicker = created
            picker = created
        }
        if modelState == nil {
            daemon?.send(.modelState(refresh: true))
        }
        let harness = harnessIds.contains(selectedHarnessId)
            ? selectedHarnessId
            : (harnessIds.first ?? selectedHarnessId)
        let selector = selectedModelSelector.isEmpty ? nil : selectedModelSelector
        picker.update(
            state: modelState, selectedHarness: harness, selectedSelector: selector,
            footerLines: [], reason: nil)
        picker.show(relativeTo: modelPickerButton)
    }

    private func pickerHarnessChanged(_ id: String) {
        guard harnessIds.contains(id) else { return }
        selectedHarnessId = id
        let preferred = modelState?.saved.harness == selectedHarnessId ? modelState?.saved.model : nil
        populateModelSelection(harness: selectedHarnessId, preferred: preferred)
        harnessSavedLabel.stringValue = ""
        pushPickerStateIfOpen()
    }

    private func pickerPicked(harness: String, selector: String) {
        selectedHarnessId = harness
        selectedModelSelector = selector
        harnessSavedLabel.stringValue = ""
        updateModelPickerButton()
    }

    private func pushPickerStateIfOpen() {
        guard let picker = modelPicker, picker.isOpen else { return }
        let harness = harnessIds.contains(selectedHarnessId)
            ? selectedHarnessId
            : (harnessIds.first ?? selectedHarnessId)
        let selector = selectedModelSelector.isEmpty ? nil : selectedModelSelector
        picker.update(
            state: modelState, selectedHarness: harness, selectedSelector: selector,
            footerLines: [], reason: nil)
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
        if let state = modelState { applyModelState(state) }
        repoRootsField.stringValue = Self.defaultRepoRoots.joined(separator: ", ")
        harnessSavedLabel.stringValue = ""
        display(shortcut: .standard, status: .registered, extensionSetUp: false)
        return window.contentView!
    }

    private var configFileURL: URL {
        ClipPaths.stateDir.appendingPathComponent("config.json")
    }

    private func loadHarnessConfig() {
        var roots = Self.defaultRepoRoots
        var hasRepoRootsKey = false

        if let data = try? Data(contentsOf: configFileURL),
           let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            if dict["repoRoots"] != nil {
                hasRepoRootsKey = true
                if let rootList = dict["repoRoots"] as? [String], !rootList.isEmpty {
                    roots = rootList
                }
            }
        }
        let rootsString = roots.joined(separator: ", ")
        repoRootsField.stringValue = rootsString
        initialRepoRootsString = rootsString
        hadRepoRootsKey = hasRepoRootsKey
    }

    private func saveHarnessConfig() {
        var dict: [String: Any] = [:]
        if let data = try? Data(contentsOf: configFileURL),
           let existing = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            dict = existing
        }

        let rootsString = repoRootsField.stringValue
        let roots = rootsString
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if roots.isEmpty {
            dict.removeValue(forKey: "repoRoots")
        } else {
            dict["repoRoots"] = roots
        }
        let selectedHarness = selectedHarnessId.isEmpty ? harnessIds.first ?? "" : selectedHarnessId
        let selectedModel = selectedModelSelector
        if daemon == nil {
            if !selectedHarness.isEmpty { dict["harness"] = selectedHarness }
            if !selectedModel.isEmpty { dict["model"] = selectedModel }
        }
        do {
            try FileManager.default.createDirectory(at: ClipPaths.stateDir, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: configFileURL, options: .atomic)
            initialRepoRootsString = rootsString
            hadRepoRootsKey = dict["repoRoots"] != nil
            harnessSavedLabel.stringValue = "Saving…"
        } catch {
            harnessSavedLabel.stringValue = "Save failed"
            return
        }
        if let daemon {
            daemon.send(.setModelChoice(harness: selectedHarness.isEmpty ? nil : selectedHarness,
                                        model: selectedModel.isEmpty ? nil : selectedModel)) { [weak self] ok in
                self?.harnessSavedLabel.stringValue = ok ? "Saved" : "Save failed"
            }
        } else {
            harnessSavedLabel.stringValue = "Saved"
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
