// The line under the title: what the agent gets from the page, and the folder it runs in. It opens
// in place to the details, and the folder of a new session is picked in the same window.
import AppKit

/// What is known about the page in front, and the folder picker. A new page starts it over.
@MainActor
final class PageModel {
    private let daemon: DaemonSending
    private(set) var taskId: String?
    var read: PageRead?
    private(set) var folders: FolderReply?
    var expanded = false
    /// The picker is open.
    private(set) var isPicking = false
    private(set) var selection: String?
    /// The arrows chose the row, so lists that arrive leave the selection.
    private var moved = false
    /// The system's folder panel, while it is open.
    private var panel: NSOpenPanel?
    var isBrowsing: Bool { panel != nil }
    var onChange: () -> Void = {}
    /// The folder panel closed, so the window takes the keyboard back.
    var onBrowsed: () -> Void = {}

    init(daemon: DaemonSending) {
        self.daemon = daemon
    }

    var folder: TaskFolder? { folders?.folder }

    var sections: [FolderChoices.Section] {
        FolderChoices.sections(folders, home: FileManager.default.homeDirectoryForCurrentUser.path)
    }

    func reset() {
        closePicker()
        taskId = nil
        read = nil
        folders = nil
        expanded = false
    }

    func bound(taskId: String, read: PageRead?) {
        self.taskId = taskId
        self.read = read
        requestFolder()
    }

    func requestFolder(list: Bool = false, choose: FolderChange = .keep) {
        guard let taskId else { return }
        daemon.send(.taskFolder(taskId: taskId, change: choose, list: list))
    }

    /// A reply for another page than the one in front changes nothing here.
    func received(_ reply: FolderReply) {
        guard reply.taskId == taskId else { return }
        // A reply without the lists keeps the ones the picker has.
        folders = FolderReply(
            taskId: reply.taskId, folder: reply.folder,
            checkouts: reply.checkouts ?? folders?.checkouts, recent: reply.recent ?? folders?.recent)
        if reply.folder == nil { isPicking = false }
        if isPicking { keepSelection() }
        onChange()
    }

    func openPicker() {
        guard folder != nil, !isPicking else { return }
        isPicking = true
        selection = nil
        moved = false
        keepSelection()
        requestFolder(list: true)
        onChange()
    }

    func closePicker() {
        isPicking = false
        // Cleared first: cancelling calls back, and nothing may be chosen for the page left behind.
        let open = panel
        panel = nil
        open?.cancel(nil)
    }

    private func keepSelection() {
        let rows = sections.flatMap(\.rows)
        guard !moved || !rows.contains(where: { $0.id == selection }) else { return }
        selection = (rows.first(where: \.isCurrent) ?? rows.first)?.id
    }

    func move(_ delta: Int) {
        let rows = sections.flatMap(\.rows)
        guard !rows.isEmpty else { return }
        let index = rows.firstIndex { $0.id == selection }.map { min(max($0 + delta, 0), rows.count - 1) } ?? 0
        selection = rows[index].id
        moved = true
        onChange()
    }

    /// A row of the picker was clicked, or Return pressed on it.
    func use(_ id: String) {
        guard isPicking else { return }
        if id == FolderChoices.browse {
            browse()
            return
        }
        // The old folder's "gone" no longer applies; the daemon checks the new one when a session starts.
        if let reply = folders, var folder = reply.folder, folder.gone == true {
            folder.gone = nil
            folders = FolderReply(
                taskId: reply.taskId, folder: folder, checkouts: reply.checkouts, recent: reply.recent)
        }
        requestFolder(choose: id == FolderChoices.clear ? .clear : .set(id))
        closePicker()
        onChange()
    }

    private func browse() {
        guard panel == nil, let asked = taskId else { return }
        let open = NSOpenPanel()
        open.canChooseFiles = false
        open.canChooseDirectories = true
        open.message = "Choose the folder new sessions on this page use."
        open.prompt = "Use Folder"
        // Above Clip's own floating window.
        open.level = .modalPanel
        panel = open
        NSApp.activate()
        open.begin { [weak self] response in
            guard let self, self.panel === open else { return }
            self.panel = nil
            if response == .OK, let url = open.url, self.taskId == asked {
                self.requestFolder(choose: .set(url.path))
                self.isPicking = false
            }
            self.onBrowsed()
        }
    }
}

/// Text that acts as a button.
private final class TextButton: NSButton {
    private var handler: () -> Void = {}

    convenience init(handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.handler = handler
        title = ""
        isBordered = false
        refusesFirstResponder = true
        target = self
        action = #selector(fire)
    }

    @objc private func fire() { handler() }

    /// `spoken` is the text without its triangle.
    func show(_ text: String, spoken: String?, color: NSColor, mode: NSLineBreakMode = .byWordWrapping) {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = mode
        attributedTitle = NSAttributedString(
            string: text, attributes: [.font: Theme.small, .foregroundColor: color, .paragraphStyle: style])
        // VoiceOver reads the cell, not the control.
        cell?.setAccessibilityLabel(spoken)
        cell?.setAccessibilityTitle("")
        needsDisplay = true
    }

    /// At most two lines.
    func height(width: CGFloat) -> CGFloat {
        let used = attributedTitle.boundingRect(
            with: NSSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin])
        return min(ceil(used.height), Theme.scaled(32))
    }

    var textWidth: CGFloat { ceil(attributedTitle.size().width) + 2 }

    override func draw(_ dirtyRect: NSRect) {
        attributedTitle.draw(with: bounds, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
    }

    override func resetCursorRects() {
        if isEnabled { addCursorRect(bounds, cursor: .pointingHand) }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

struct PageBarContent {
    /// Nil hides the line.
    var line: String?
    /// The line shows as an ⓘ button until it is opened.
    var isCollapsed = false
    /// Shown under the line when it is open.
    var details: [String] = []
    var expanded = false
    var folder: String?
    var folderTip: String?
    /// The folder is a button that opens the picker: only for a new session.
    var picksFolder = false
    var folderGone = false
    /// Offers a folder with one click.
    var suggestion: String?
    var suggestionTip: String?
}

final class PageBarView: NSView {
    private static var margin: CGFloat { Theme.scaled(20) }
    private static var gap: CGFloat { Theme.scaled(14) }
    private static var lineHeight: CGFloat { Theme.scaled(16) }

    var onToggle: () -> Void = {}
    var onPickFolder: () -> Void = {}
    var onSuggestion: () -> Void = {}
    private lazy var line = TextButton { [weak self] in self?.onToggle() }
    private lazy var folder = TextButton { [weak self] in self?.onPickFolder() }
    private lazy var suggestion = TextButton { [weak self] in self?.onSuggestion() }
    private let details = NSTextField(wrappingLabelWithString: "")
    private var content = PageBarContent()

    override init(frame: NSRect) {
        super.init(frame: frame)
        details.isSelectable = false
        details.maximumNumberOfLines = 14
        details.cell?.truncatesLastVisibleLine = true
        [line, folder, suggestion, details].forEach(addSubview)
        show(content)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { true }

    func show(_ content: PageBarContent) {
        self.content = content
        details.font = Theme.small
        details.textColor = Theme.dim
        line.isHidden = content.line == nil
        let chevron = content.details.isEmpty ? "" : content.expanded ? "▾ " : "▸ "
        let collapsed = content.isCollapsed && !content.expanded
        line.show(
            collapsed ? "ⓘ" : chevron + (content.line ?? ""), spoken: content.line, color: Theme.dim)
        line.isEnabled = !content.details.isEmpty
        line.toolTip = content.details.isEmpty ? nil
            : collapsed ? "\(content.line ?? "") (⌘I)" : "What Clip read (⌘I)"
        folder.isHidden = content.folder == nil
        folder.show(
            (content.folder ?? "") + (content.picksFolder ? " ▾" : ""), spoken: content.folder,
            color: content.folderGone ? Theme.red : content.picksFolder ? Theme.link : Theme.dim,
            mode: .byTruncatingMiddle)
        folder.isEnabled = content.picksFolder
        folder.toolTip = content.folderTip
        suggestion.isHidden = content.suggestion == nil
        suggestion.show(
            content.suggestion ?? "", spoken: content.suggestion, color: Theme.yellow, mode: .byTruncatingTail)
        suggestion.toolTip = content.suggestionTip
        details.stringValue = content.details.joined(separator: "\n")
        details.isHidden = !content.expanded || content.details.isEmpty
        needsLayout = true
    }

    func restyle() { show(content) }

    private func widths(_ width: CGFloat) -> (line: CGFloat, folder: CGFloat, suggestion: CGFloat) {
        let inner = width - Self.margin * 2
        let suggestionWidth = suggestion.isHidden ? 0 : min(suggestion.textWidth, inner * 0.3)
        let folderWidth = folder.isHidden ? 0 : min(folder.textWidth, inner * 0.45)
        let right = [suggestionWidth, folderWidth].filter { $0 > 0 }.reduce(0) { $0 + $1 + Self.gap }
        return (max(0, inner - right), folderWidth, suggestionWidth)
    }

    private func rowHeight(_ lineWidth: CGFloat) -> CGFloat {
        line.isHidden ? Self.lineHeight : max(Self.lineHeight, line.height(width: lineWidth))
    }

    private func detailsHeight(_ width: CGFloat) -> CGFloat {
        guard !details.isHidden else { return 0 }
        let bounds = NSRect(x: 0, y: 0, width: width - Self.margin * 2, height: .greatestFiniteMagnitude)
        return ceil(details.cell?.cellSize(forBounds: bounds).height ?? 0)
    }

    /// 0 when there is nothing to say.
    func height(width: CGFloat) -> CGFloat {
        guard content.line != nil || content.folder != nil else { return 0 }
        let below = detailsHeight(width)
        return rowHeight(widths(width).line) + (below > 0 ? below + Theme.scaled(8) : 0) + Theme.scaled(4)
    }

    override func layout() {
        super.layout()
        let width = bounds.width
        let sizes = widths(width)
        let row = rowHeight(sizes.line)
        // The ⓘ alone would be too narrow to click.
        line.frame = NSRect(
            x: Self.margin, y: 0, width: min(sizes.line, max(line.textWidth, Theme.scaled(20))), height: row)
        var right = width - Self.margin
        folder.frame = NSRect(x: right - sizes.folder, y: 0, width: sizes.folder, height: Self.lineHeight)
        if !folder.isHidden { right -= sizes.folder + Self.gap }
        suggestion.frame = NSRect(
            x: right - sizes.suggestion, y: 0, width: sizes.suggestion, height: Self.lineHeight)
        details.frame = NSRect(
            x: Self.margin - 2, y: row + Theme.scaled(8), width: width - Self.margin * 2 + 4,
            height: detailsHeight(width))
        window?.invalidateCursorRects(for: self)
    }
}
