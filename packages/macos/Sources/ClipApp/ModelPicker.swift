import AppKit

/// Shared model list rules for the picker, the compact chip and Settings.
enum ModelSelection {
    struct Row: Equatable {
        let selector: String
        let model: String
        let providerId: String
        let providerName: String
    }

    static func providerName(_ id: String) -> String {
        if id == "github-copilot" { return "Copilot" }
        if id == "oceans" { return "Oceans" }
        if id.hasPrefix("oceans-llm-") {
            let suffix = String(id.dropFirst("oceans-llm-".count))
            return suffix.isEmpty ? "Oceans" : "Oceans (\(suffix))"
        }
        return id
    }

    static func providerModels(state: ModelStateInfo, harness: String) -> [ProviderModelsInfo] {
        if let models = state.modelsByHarness?[harness] { return models }
        if state.effective?.harness == harness { return state.models }
        return []
    }

    static func rows(state: ModelStateInfo, harness: String) -> [Row] {
        let models = providerModels(state: state, harness: harness)
        var result: [Row] = []
        for provider in state.approvedProviders {
            guard let entry = models.first(where: { $0.provider == provider.id }) else { continue }
            let name = providerName(provider.id)
            for model in entry.models {
                result.append(
                    Row(
                        selector: "\(provider.id)/\(model)", model: model,
                        providerId: provider.id, providerName: name))
            }
        }
        return result
    }

    /// Case-insensitive, space-separated terms all match over model and provider id/display name.
    static func filter(_ rows: [Row], query: String) -> [Row] {
        let terms = query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !terms.isEmpty else { return rows }
        return rows.filter { row in
            let haystack = [row.model, row.providerId, row.providerName].joined(separator: " ").lowercased()
            return terms.allSatisfy { haystack.contains($0) }
        }
    }

    static func initialHarness(state: ModelStateInfo) -> String {
        state.effective?.harness ?? state.saved.harness ?? state.harnesses.first?.id ?? ""
    }

    static func currentSelector(state: ModelStateInfo) -> String? {
        state.effective?.selector ?? state.saved.model
    }

    static func harnessLabel(_ id: String, state: ModelStateInfo?) -> String {
        state?.harnesses.first(where: { $0.id == id })?.label ?? id
    }

    static func splitSelector(_ selector: String) -> (provider: String, model: String)? {
        guard let slash = selector.firstIndex(of: "/") else { return nil }
        let provider = String(selector[..<slash])
        let model = String(selector[selector.index(after: slash)...])
        guard !provider.isEmpty, !model.isEmpty else { return nil }
        return (provider, model)
    }

    static func choiceText(harnessId: String, selector: String, state: ModelStateInfo?) -> String {
        let harness = harnessLabel(harnessId, state: state)
        if let parts = splitSelector(selector) {
            let pieces = [harness, parts.model, providerName(parts.provider)].filter { !$0.isEmpty }
            return pieces.joined(separator: " · ")
        }
        return harness
    }
}

private final class PickerTableView: NSTableView {
    var onClickRow: ((Int) -> Void)?

    override var acceptsFirstResponder: Bool { false }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let clicked = row(at: point)
        guard clicked >= 0 else { return }
        onClickRow?(clicked)
    }
}

private final class PickerRowView: NSTableRowView {
    override func drawSelection(in dirtyRect: NSRect) {
        guard isSelected else { return }
        let rect = bounds.insetBy(dx: 6, dy: 2)
        NSColor.labelColor.withAlphaComponent(0.10).setFill()
        NSBezierPath(roundedRect: rect, xRadius: 4, yRadius: 4).fill()
    }
}

private final class PickerCellView: NSTableCellView {
    private let tick = NSImageView()
    private let nameLabel = NSTextField(labelWithString: "")
    private let providerLabel = NSTextField(labelWithString: "")

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        tick.translatesAutoresizingMaskIntoConstraints = false
        tick.imageScaling = .scaleProportionallyDown
        tick.contentTintColor = .controlAccentColor
        nameLabel.translatesAutoresizingMaskIntoConstraints = false
        nameLabel.font = .systemFont(ofSize: 12.5, weight: .medium)
        nameLabel.textColor = .labelColor
        nameLabel.lineBreakMode = .byTruncatingTail
        nameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        nameLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        providerLabel.translatesAutoresizingMaskIntoConstraints = false
        providerLabel.font = .systemFont(ofSize: 11.5, weight: .regular)
        providerLabel.textColor = .secondaryLabelColor
        providerLabel.alignment = .right
        providerLabel.lineBreakMode = .byTruncatingTail
        providerLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        providerLabel.setContentHuggingPriority(.required, for: .horizontal)
        addSubview(tick)
        addSubview(nameLabel)
        addSubview(providerLabel)
        NSLayoutConstraint.activate([
            tick.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            tick.centerYAnchor.constraint(equalTo: centerYAnchor),
            tick.widthAnchor.constraint(equalToConstant: 14),
            tick.heightAnchor.constraint(equalToConstant: 14),
            nameLabel.leadingAnchor.constraint(equalTo: tick.trailingAnchor, constant: 4),
            nameLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            nameLabel.trailingAnchor.constraint(lessThanOrEqualTo: providerLabel.leadingAnchor, constant: -8),
            providerLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            providerLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            providerLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 48),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(model: String, provider: String, checked: Bool) {
        nameLabel.stringValue = model
        providerLabel.stringValue = provider
        tick.image = checked
            ? NSImage(systemSymbolName: "checkmark", accessibilityDescription: "Selected")?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold))
            : nil
        tick.isHidden = !checked
        toolTip = "\(provider) · \(model)"
    }
}

/// Searchable harness and model picker content. Used in the compact panel popover and in Settings.
@MainActor
final class ModelPickerView: NSView, NSSearchFieldDelegate {
    static let preferredWidth: CGFloat = 420
    private static let listHeight: CGFloat = 280
    private static let verticalPadding: CGFloat = 12
    private static let horizontalPadding: CGFloat = 14

    var onHarnessChange: ((String) -> Void)?
    var onPick: ((String, String) -> Void)?
    var onCancel: (() -> Void)?

    private let column = NSStackView()
    private let searchField = NSSearchField()
    private let harnessRow = NSStackView()
    private let harnessLabel = NSTextField(labelWithString: "Harness")
    private let harnessControl = NSSegmentedControl()
    private let listContainer = NSView()
    private let scrollView = NSScrollView()
    private let tableView = PickerTableView()
    private let emptyLabel = NSTextField(wrappingLabelWithString: "")
    private let footerLabel = NSTextField(wrappingLabelWithString: "")
    private let reasonLabel = NSTextField(wrappingLabelWithString: "")

    private var state: ModelStateInfo?
    private var harnesses: [HarnessOption] = []
    private(set) var selectedHarness: String = ""
    private var selectedSelector: String?
    private var lastSelectedSelector: String?
    private var footerLines: [String] = []
    private var reason: String?

    private var allRows: [ModelSelection.Row] = []
    private(set) var rows: [ModelSelection.Row] = []
    private(set) var highlightedIndex: Int = -1
    private var pendingScroll = false

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        build()
        update(state: nil, selectedHarness: nil, selectedSelector: nil, footerLines: [], reason: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    var query: String {
        get { searchField.stringValue }
        set {
            searchField.stringValue = newValue
            lastSelectedSelector = selectedSelector
            reloadRows(mode: .preserve)
        }
    }

    var selectedRow: ModelSelection.Row? {
        guard highlightedIndex >= 0, highlightedIndex < rows.count else { return nil }
        return rows[highlightedIndex]
    }

    private func build() {
        translatesAutoresizingMaskIntoConstraints = true

        column.orientation = .vertical
        column.alignment = .leading
        column.spacing = 10
        column.translatesAutoresizingMaskIntoConstraints = false
        addSubview(column)
        NSLayoutConstraint.activate([
            column.topAnchor.constraint(equalTo: topAnchor, constant: Self.verticalPadding),
            column.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.horizontalPadding),
            column.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.horizontalPadding),
            column.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -Self.verticalPadding),
        ])

        searchField.placeholderString = "Search models and providers"
        searchField.font = .systemFont(ofSize: 13)
        searchField.sendsSearchStringImmediately = true
        searchField.sendsWholeSearchString = false
        searchField.delegate = self
        searchField.setAccessibilityLabel("Search models and providers")
        searchField.translatesAutoresizingMaskIntoConstraints = false
        column.addArrangedSubview(searchField)
        searchField.widthAnchor.constraint(equalTo: column.widthAnchor).isActive = true
        searchField.heightAnchor.constraint(equalToConstant: 28).isActive = true

        harnessLabel.font = .systemFont(ofSize: 11.5, weight: .medium)
        harnessLabel.textColor = .secondaryLabelColor
        harnessLabel.setContentHuggingPriority(.required, for: .horizontal)
        harnessLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        harnessControl.trackingMode = .selectOne
        harnessControl.segmentDistribution = .fillEqually
        harnessControl.target = self
        harnessControl.action = #selector(harnessSegmentChanged)
        harnessControl.refusesFirstResponder = true
        harnessControl.setContentHuggingPriority(.defaultLow, for: .horizontal)
        harnessControl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        harnessControl.setAccessibilityLabel("Harness")
        harnessRow.orientation = .horizontal
        harnessRow.alignment = .centerY
        harnessRow.spacing = 8
        harnessRow.distribution = .fill
        harnessRow.translatesAutoresizingMaskIntoConstraints = false
        harnessRow.addArrangedSubview(harnessLabel)
        harnessRow.addArrangedSubview(harnessControl)
        column.addArrangedSubview(harnessRow)
        harnessRow.widthAnchor.constraint(equalTo: column.widthAnchor).isActive = true

        listContainer.translatesAutoresizingMaskIntoConstraints = false
        listContainer.addSubview(scrollView)
        listContainer.addSubview(emptyLabel)

        tableView.headerView = nil
        tableView.backgroundColor = .clear
        tableView.gridStyleMask = []
        tableView.intercellSpacing = NSSize(width: 0, height: 0)
        tableView.rowHeight = 30
        tableView.selectionHighlightStyle = .regular
        tableView.allowsMultipleSelection = false
        tableView.allowsEmptySelection = true
        tableView.focusRingType = .none
        tableView.dataSource = self
        tableView.delegate = self
        tableView.onClickRow = { [weak self] row in self?.clickRow(row) }
        let tableColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("model"))
        tableColumn.resizingMask = .autoresizingMask
        tableView.addTableColumn(tableColumn)
        tableView.columnAutoresizingStyle = .uniformColumnAutoresizingStyle

        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.documentView = tableView
        scrollView.setAccessibilityLabel("Models")

        emptyLabel.translatesAutoresizingMaskIntoConstraints = false
        emptyLabel.font = .systemFont(ofSize: 12)
        emptyLabel.textColor = .secondaryLabelColor
        emptyLabel.alignment = .center
        emptyLabel.maximumNumberOfLines = 4
        emptyLabel.cell?.truncatesLastVisibleLine = true
        emptyLabel.isHidden = true

        column.addArrangedSubview(listContainer)
        NSLayoutConstraint.activate([
            listContainer.widthAnchor.constraint(equalTo: column.widthAnchor),
            listContainer.heightAnchor.constraint(equalToConstant: Self.listHeight),
            scrollView.topAnchor.constraint(equalTo: listContainer.topAnchor),
            scrollView.bottomAnchor.constraint(equalTo: listContainer.bottomAnchor),
            scrollView.leadingAnchor.constraint(equalTo: listContainer.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: listContainer.trailingAnchor),
            emptyLabel.centerYAnchor.constraint(equalTo: listContainer.centerYAnchor),
            emptyLabel.leadingAnchor.constraint(equalTo: listContainer.leadingAnchor, constant: 18),
            emptyLabel.trailingAnchor.constraint(equalTo: listContainer.trailingAnchor, constant: -18),
        ])

        footerLabel.font = .systemFont(ofSize: 11.5, weight: .regular)
        footerLabel.textColor = .secondaryLabelColor
        footerLabel.maximumNumberOfLines = 3
        footerLabel.cell?.truncatesLastVisibleLine = true
        footerLabel.translatesAutoresizingMaskIntoConstraints = false
        column.addArrangedSubview(footerLabel)
        footerLabel.widthAnchor.constraint(equalTo: column.widthAnchor).isActive = true

        reasonLabel.font = .systemFont(ofSize: 11, weight: .regular)
        reasonLabel.textColor = .secondaryLabelColor
        reasonLabel.maximumNumberOfLines = 2
        reasonLabel.cell?.truncatesLastVisibleLine = true
        reasonLabel.translatesAutoresizingMaskIntoConstraints = false
        column.addArrangedSubview(reasonLabel)
        reasonLabel.widthAnchor.constraint(equalTo: column.widthAnchor).isActive = true
    }

    func contentHeight(forWidth width: CGFloat) -> CGFloat {
        setFrameSize(NSSize(width: width, height: max(bounds.height, 200)))
        layoutSubtreeIfNeeded()
        let fitted = column.fittingSize
        return ceil(max(fitted.height + Self.verticalPadding * 2, 120))
    }

    func update(
        state: ModelStateInfo?, selectedHarness harness: String?, selectedSelector selector: String?,
        footerLines lines: [String], reason text: String?
    ) {
        self.state = state
        harnesses = state?.harnesses ?? []

        let wantedHarness: String
        if let harness, harnesses.contains(where: { $0.id == harness }) {
            wantedHarness = harness
        } else if harnesses.contains(where: { $0.id == selectedHarness }) {
            wantedHarness = selectedHarness
        } else {
            wantedHarness = harnesses.first?.id ?? harness ?? ""
        }
        let harnessChanged = wantedHarness != selectedHarness
        selectedHarness = wantedHarness
        updateHarnessControl()

        let selectorChanged = selector != lastSelectedSelector
        selectedSelector = selector
        lastSelectedSelector = selector

        footerLines = lines
        reason = text
        footerLabel.stringValue = lines.joined(separator: "\n")
        footerLabel.isHidden = lines.isEmpty
        let trimmedReason = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        reasonLabel.stringValue = trimmedReason
        reasonLabel.isHidden = trimmedReason.isEmpty

        reloadRows(mode: selectorChanged || harnessChanged ? .current : .preserve)
    }

    private func updateHarnessControl() {
        harnessRow.isHidden = harnesses.isEmpty
        let labels = harnesses.map(\.label)
        if harnessControl.segmentCount != labels.count {
            harnessControl.segmentCount = labels.count
        }
        for (index, label) in labels.enumerated() {
            harnessControl.setLabel(label, forSegment: index)
        }
        if let index = harnesses.firstIndex(where: { $0.id == selectedHarness }) {
            harnessControl.selectedSegment = index
        } else {
            harnessControl.selectedSegment = -1
        }
        harnessControl.isEnabled = !harnesses.isEmpty
    }

    /// Reopening starts fresh: clear the search and highlight the current choice.
    func prepareForOpen() {
        if !searchField.stringValue.isEmpty {
            searchField.stringValue = ""
        }
        reloadRows(mode: .current)
    }

    private enum HighlightMode {
        case preserve
        case current
    }

    private func reloadRows(mode: HighlightMode) {
        let oldHighlight = selectedRow?.selector
        if let state {
            allRows = ModelSelection.rows(state: state, harness: selectedHarness)
        } else {
            allRows = []
        }
        rows = ModelSelection.filter(allRows, query: query)
        tableView.reloadData()
        updateEmptyState()

        let target: Int
        switch mode {
        case .preserve:
            if let oldHighlight, let index = rows.firstIndex(where: { $0.selector == oldHighlight }) {
                target = index
            } else if let selectedSelector, let index = rows.firstIndex(where: { $0.selector == selectedSelector }) {
                target = index
            } else {
                target = rows.isEmpty ? -1 : 0
            }
        case .current:
            if let selectedSelector, let index = rows.firstIndex(where: { $0.selector == selectedSelector }) {
                target = index
            } else {
                target = rows.isEmpty ? -1 : 0
            }
        }
        setHighlight(target, scroll: true)
    }

    private func updateEmptyState() {
        guard rows.isEmpty else {
            emptyLabel.isHidden = true
            return
        }
        emptyLabel.isHidden = false
        if !allRows.isEmpty {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            emptyLabel.stringValue = trimmed.isEmpty ? "No approved models" : "No models match \"\(trimmed)\"."
            return
        }
        let reasonText = (reason ?? state?.reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !reasonText.isEmpty {
            emptyLabel.stringValue = reasonText
        } else if state == nil {
            emptyLabel.stringValue = "Model list unavailable"
        } else {
            emptyLabel.stringValue = "No approved models"
        }
    }

    private func setHighlight(_ index: Int, scroll: Bool) {
        highlightedIndex = index
        if index >= 0, index < tableView.numberOfRows {
            tableView.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
            if scroll {
                pendingScroll = true
                scrollHighlightToVisible()
            }
        } else {
            tableView.deselectAll(nil)
        }
    }

    private func scrollHighlightToVisible() {
        guard highlightedIndex >= 0, highlightedIndex < tableView.numberOfRows else { return }
        tableView.layoutSubtreeIfNeeded()
        tableView.scrollToVisible(tableView.rect(ofRow: highlightedIndex))
    }

    override func layout() {
        super.layout()
        if pendingScroll {
            pendingScroll = false
            scrollHighlightToVisible()
        }
    }

    func moveHighlight(_ delta: Int) {
        guard !rows.isEmpty else { return }
        let current = highlightedIndex < 0 ? nil : highlightedIndex
        let next: Int
        if let current {
            next = max(0, min(rows.count - 1, current + delta))
        } else {
            next = delta >= 0 ? 0 : rows.count - 1
        }
        setHighlight(next, scroll: true)
    }

    func pickHighlighted() {
        guard let row = selectedRow else { return }
        onPick?(selectedHarness, row.selector)
    }

    func cancel() {
        onCancel?()
    }

    func cycleHarness(_ delta: Int) {
        guard harnesses.count > 1 else { return }
        let current = harnesses.firstIndex(where: { $0.id == selectedHarness }) ?? 0
        let count = harnesses.count
        let next = ((current + delta) % count + count) % count
        chooseHarness(harnesses[next].id)
    }

    private func chooseHarness(_ id: String) {
        guard id != selectedHarness, harnesses.contains(where: { $0.id == id }) else { return }
        selectedHarness = id
        updateHarnessControl()
        reloadRows(mode: .current)
        onHarnessChange?(id)
    }

    @objc private func harnessSegmentChanged() {
        let index = harnessControl.selectedSegment
        guard index >= 0, index < harnesses.count else { return }
        let id = harnesses[index].id
        if id == selectedHarness {
            return
        }
        chooseHarness(id)
        window?.makeFirstResponder(searchField)
    }

    private func clickRow(_ index: Int) {
        guard index >= 0, index < rows.count else { return }
        setHighlight(index, scroll: false)
        window?.makeFirstResponder(searchField)
        onPick?(selectedHarness, rows[index].selector)
    }

    func focusSearchField() {
        guard let window else { return }
        window.makeFirstResponder(searchField)
    }

    func controlTextDidChange(_ notification: Notification) {
        guard (notification.object as? NSSearchField) === searchField else { return }
        lastSelectedSelector = selectedSelector
        reloadRows(mode: .preserve)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        switch commandSelector {
        case #selector(NSResponder.moveUp(_:)):
            moveHighlight(-1)
            return true
        case #selector(NSResponder.moveDown(_:)):
            moveHighlight(1)
            return true
        case #selector(NSResponder.insertNewline(_:)):
            pickHighlighted()
            return true
        case #selector(NSResponder.cancelOperation(_:)):
            cancel()
            return true
        case #selector(NSResponder.insertTab(_:)):
            cycleHarness(1)
            return true
        case #selector(NSResponder.insertBacktab(_:)):
            cycleHarness(-1)
            return true
        default:
            return false
        }
    }
}

extension ModelPickerView: NSTableViewDataSource, NSTableViewDelegate {
    func numberOfRows(in tableView: NSTableView) -> Int {
        rows.count
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard row >= 0, row < rows.count else { return nil }
        let identifier = NSUserInterfaceItemIdentifier("ModelPickerCell")
        let cell = (tableView.makeView(withIdentifier: identifier, owner: self) as? PickerCellView)
            ?? PickerCellView(frame: .zero)
        cell.identifier = identifier
        let item = rows[row]
        cell.configure(
            model: item.model, provider: item.providerName,
            checked: item.selector == selectedSelector)
        return cell
    }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        PickerRowView()
    }
}

private enum PickerMonitorAction {
    case pass
    case consume
}

/// Owns the NSPopover and keeps keys in the search field while the picker is open.
@MainActor
final class ModelPickerController: NSObject, NSPopoverDelegate {
    let view = ModelPickerView(frame: NSRect(x: 0, y: 0, width: ModelPickerView.preferredWidth, height: 400))
    private let popover = NSPopover()
    private let contentController = NSViewController()

    var onHarnessChange: ((String) -> Void)?
    var onPick: ((String, String) -> Void)?
    var onClose: ((Bool) -> Void)?

    private var isOpenFlag = false
    private var pendingRestoreFocus: Bool?
    private var isClosing = false
    private var keyMonitor: Any?
    private var mouseMonitor: Any?
    private var resignObserver: NSObjectProtocol?
    private var anchorView: NSView?

    var isOpen: Bool { isOpenFlag }
    var window: NSWindow? { view.window }

    override init() {
        super.init()
        contentController.view = view
        popover.contentViewController = contentController
        popover.behavior = .transient
        popover.animates = false
        popover.delegate = self
        view.onHarnessChange = { [weak self] id in self?.onHarnessChange?(id) }
        view.onPick = { [weak self] harness, selector in
            guard let self else { return }
            self.onPick?(harness, selector)
            self.dismiss(restoreFocus: true)
        }
        view.onCancel = { [weak self] in self?.dismiss(restoreFocus: true) }
    }

    func setAppearance(_ appearance: NSAppearance?) {
        popover.appearance = appearance
        contentController.view.appearance = appearance
    }

    func update(
        state: ModelStateInfo?, selectedHarness: String, selectedSelector: String?,
        footerLines: [String], reason: String?
    ) {
        view.update(
            state: state, selectedHarness: selectedHarness, selectedSelector: selectedSelector,
            footerLines: footerLines, reason: reason)
        updateContentSize()
    }

    private func updateContentSize() {
        let width = ModelPickerView.preferredWidth
        let height = view.contentHeight(forWidth: width)
        let size = NSSize(width: width, height: height)
        contentController.preferredContentSize = size
        if popover.isShown {
            popover.contentSize = size
        } else {
            view.setFrameSize(size)
        }
    }

    func show(relativeTo anchor: NSView, preferredEdge: NSRectEdge = .minY) {
        guard !isOpenFlag else { return }
        anchorView = anchor
        pendingRestoreFocus = nil
        isClosing = false
        updateContentSize()
        view.prepareForOpen()
        anchor.window?.makeKey()
        isOpenFlag = true
        popover.show(relativeTo: anchor.bounds, of: anchor, preferredEdge: preferredEdge)
        installMonitors()
        makePopoverKeyAndFocus()
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isOpenFlag else { return }
            self.makePopoverKeyAndFocus()
        }
    }

    func dismiss(restoreFocus: Bool) {
        guard isOpenFlag else { return }
        pendingRestoreFocus = restoreFocus
        isClosing = true
        if popover.isShown {
            popover.close()
        }
        // popover.close() normally calls popoverDidClose synchronously; finish here if it does not.
        if isOpenFlag {
            let restore = pendingRestoreFocus ?? restoreFocus
            finishClose(restoreFocus: restore)
        }
    }

    private func finishClose(restoreFocus: Bool) {
        guard isOpenFlag else { return }
        isOpenFlag = false
        isClosing = false
        removeMonitors()
        anchorView = nil
        pendingRestoreFocus = nil
        onClose?(restoreFocus)
    }

    private func makePopoverKeyAndFocus() {
        guard isOpenFlag, let window = view.window else { return }
        if !NSApp.isActive, let panel = window as? NSPanel {
            panel.styleMask.insert(.nonactivatingPanel)
            panel.hidesOnDeactivate = false
            panel.becomesKeyOnlyIfNeeded = false
        }
        window.makeKey()
        view.focusSearchField()
    }

    private func installMonitors() {
        removeMonitors()
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            // NSEvent is not Sendable: hand over only the values needed.
            let (windowNumber, keyCode) = (event.windowNumber, event.keyCode)
            let flags = event.modifierFlags
            let handled = MainActor.assumeIsolated {
                guard let self, self.isOpenFlag, let popoverWindow = self.view.window,
                      windowNumber == popoverWindow.windowNumber
                else { return false }
                return self.handleKeyDown(keyCode: keyCode, flags: flags)
            }
            return handled ? nil : event
        }
        mouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            let (windowNumber, location) = (event.windowNumber, event.locationInWindow)
            let action = MainActor.assumeIsolated { [weak self] () -> PickerMonitorAction in
                guard let self, self.isOpenFlag, let popoverWindow = self.view.window else { return .pass }
                if windowNumber == popoverWindow.windowNumber { return .pass }
                let clickedAnchor: Bool
                if let anchor = self.anchorView, let anchorWindow = anchor.window,
                   windowNumber == anchorWindow.windowNumber {
                    let point = anchor.convert(location, from: nil)
                    clickedAnchor = anchor.bounds.contains(point)
                } else {
                    clickedAnchor = false
                }
                self.dismiss(restoreFocus: true)
                return clickedAnchor ? .consume : .pass
            }
            return action == .consume ? nil : event
        }
        if let window = view.window {
            resignObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didResignKeyNotification, object: window, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.isOpenFlag, !self.isClosing else { return }
                    let stillOwnKey = NSApp.keyWindow === self.view.window
                    if !stillOwnKey {
                        // Losing key to another app or to a panel click must not pull focus back.
                        self.dismiss(restoreFocus: false)
                    }
                }
            }
        }
    }

    private func removeMonitors() {
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor); self.keyMonitor = nil }
        if let mouseMonitor { NSEvent.removeMonitor(mouseMonitor); self.mouseMonitor = nil }
        if let resignObserver {
            NotificationCenter.default.removeObserver(resignObserver)
            self.resignObserver = nil
        }
    }

    private func handleKeyDown(keyCode: UInt16, flags: NSEvent.ModifierFlags) -> Bool {
        let blocked: NSEvent.ModifierFlags = [.command, .option, .control]
        if !flags.intersection(blocked).isEmpty { return false }
        switch keyCode {
        case 53:
            view.cancel()
            return true
        case 36, 76:
            view.pickHighlighted()
            return true
        case 125:
            view.moveHighlight(1)
            return true
        case 126:
            view.moveHighlight(-1)
            return true
        case 48:
            let backwards = flags.contains(.shift)
            view.cycleHarness(backwards ? -1 : 1)
            return true
        default:
            return false
        }
    }

    nonisolated func popoverDidClose(_ notification: Notification) {
        MainActor.assumeIsolated {
            let restore = pendingRestoreFocus ?? false
            pendingRestoreFocus = nil
            finishClose(restoreFocus: restore)
        }
    }
}
