// The sessions of a page: under the prompt, and in the ⌘K menu of a conversation.
import AppKit

struct SessionRow {
    let id: String
    let title: String
    /// The passage a session is about, or the page it belongs to.
    let chip: String?
    let status: String
    /// The state the dot's color shows, spoken too because color alone says nothing to VoiceOver.
    let state: String
    let statusColor: NSColor
    let dot: NSColor

    var accessibilityLabel: String {
        [title, chip, status, status.contains(state) ? nil : state]
            .compactMap { $0 }.joined(separator: ", ")
    }
}

struct SessionSection {
    let heading: String
    let rows: [SessionRow]
    /// How many further sessions "Show all" stands for.
    var hidden = 0
}

extension ConversationSummary {
    /// Waiting for an answer comes first, then running, then the most recently active.
    static func listOrder(_ left: ConversationSummary, _ right: ConversationSummary) -> Bool {
        func rank(_ summary: ConversationSummary) -> Int {
            summary.status == .waiting ? 0 : (summary.status.isRunning ? 1 : 2)
        }
        return rank(left) != rank(right) ? rank(left) < rank(right) : left.lastActiveAt > right.lastActiveAt
    }
}

/// The words and colors of one row.
@MainActor
enum SessionRowText {
    private static func formatter(_ format: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = format
        return formatter
    }

    private static let weekday = formatter("EEE")
    private static let day = formatter("MMM d")
    private static let dayOfYear = formatter("MMM d, yyyy")

    /// "20m ago", "2h ago", "yesterday", "Mon", "Dec 19".
    static func age(_ date: Date, now: Date) -> String {
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "just now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m ago" }
        let calendar = Calendar.current
        let days = calendar.dateComponents(
            [.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        if days <= 0 { return "\(Int(seconds / 3600))h ago" }
        if days == 1 { return "yesterday" }
        if days < 7 { return weekday.string(from: date) }
        return (calendar.isDate(date, equalTo: now, toGranularity: .year) ? day : dayOfYear).string(from: date)
    }

    private static func running(since start: Double?, now: Date) -> String {
        let minutes = start.map { Int(now.timeIntervalSince1970 - $0 / 1000) / 60 } ?? 0
        if minutes < 1 { return "running" }
        return minutes < 60 ? "running · \(minutes)m" : "running · \(minutes / 60)h"
    }

    /// `turns` adds "· 4 turns" to a finished session.
    static func row(
        _ summary: ConversationSummary, chip: String?, turns: Bool, isOpen: Bool, now: Date
    ) -> SessionRow {
        let age = age(Date(timeIntervalSince1970: summary.lastActiveAt / 1000), now: now)
        let status: String
        let state: String
        var color = Theme.dim
        let dot: NSColor
        switch summary.status {
        case .waiting:
            (status, state, color, dot) = ("needs your answer", "needs your answer", Theme.yellow, Theme.amber)
        case .starting, .working:
            (status, state, dot) = (running(since: summary.startedAt, now: now), "running", Theme.purple)
        case .stopped:
            (status, state, dot) = ("\(age) · stopped", "stopped", Theme.dim)
        case .failed:
            (status, state, dot) = ("\(age) · failed", "failed", Theme.red)
        case .idle:
            state = "finished"
            dot = Theme.green
            if turns, let count = summary.turns {
                status = "\(age) · \(count) \(count == 1 ? "turn" : "turns")"
            } else {
                status = age
            }
        }
        return SessionRow(
            id: summary.conversationId, title: summary.title, chip: chip,
            status: isOpen ? "open now" : status, state: state,
            statusColor: isOpen ? Theme.dim : color, dot: dot)
    }
}

/// One clickable session, drawn as in docs/adr/0005/3-sessions-pull-request.svg.
private final class SessionRowView: NSView {
    var onClick: () -> Void = {}
    private var row: SessionRow?
    /// The text of "Show all".
    private var link: String?
    private var isSelected = false
    private var isHovered = false

    override var isFlipped: Bool { true }

    func show(_ row: SessionRow?, link: String?, selected: Bool) {
        self.row = row
        self.link = link
        isSelected = selected
        toolTip = row?.title
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(row?.accessibilityLabel ?? link)
        setAccessibilitySelected(selected)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        if isSelected || isHovered {
            (isSelected ? Theme.selection : Theme.hover).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
        }
        let truncating = NSMutableParagraphStyle()
        truncating.lineBreakMode = .byTruncatingTail
        func draw(_ text: String, _ font: NSFont, _ color: NSColor, x: CGFloat, y: CGFloat, width: CGFloat) {
            (text as NSString).draw(
                with: NSRect(x: x, y: y, width: width, height: Theme.scaled(18)),
                options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                attributes: [.font: font, .foregroundColor: color, .paragraphStyle: truncating])
        }
        func width(_ text: String, _ font: NSFont) -> CGFloat {
            ceil((text as NSString).size(withAttributes: [.font: font]).width)
        }
        guard let row else {
            if let link {
                draw(
                    link, Theme.small, Theme.link, x: Theme.scaled(32), y: Theme.scaled(9),
                    width: bounds.width - Theme.scaled(40))
            }
            return
        }
        row.dot.setFill()
        let dot = Theme.scaled(8)
        NSBezierPath(
            ovalIn: NSRect(x: Theme.scaled(12), y: Theme.scaled(13), width: dot, height: dot)).fill()
        let statusWidth = width(row.status, Theme.small)
        let statusX = bounds.width - Theme.scaled(12) - statusWidth
        draw(row.status, Theme.small, row.statusColor, x: statusX, y: Theme.scaled(9), width: statusWidth + 1)
        let chipFont = Theme.font(11)
        let chipWidth = row.chip.map { min(width($0, chipFont) + Theme.scaled(14), Theme.scaled(180)) } ?? 0
        let room = statusX - Theme.scaled(12) - Theme.scaled(32)
            - (chipWidth > 0 ? chipWidth + Theme.scaled(13) : 0)
        let titleWidth = min(width(row.title, Theme.code) + 1, room)
        draw(row.title, Theme.code, Theme.text, x: Theme.scaled(32), y: Theme.scaled(8), width: titleWidth)
        if let chip = row.chip, chipWidth > 0 {
            let box = NSRect(
                x: Theme.scaled(32) + titleWidth + Theme.scaled(12), y: Theme.scaled(8),
                width: chipWidth, height: Theme.scaled(18))
            Theme.chipBorder.setStroke()
            NSBezierPath(
                roundedRect: box.insetBy(dx: 0.5, dy: 0.5), xRadius: Theme.scaled(5), yRadius: Theme.scaled(5)
            ).stroke()
            draw(
                chip, chipFont, Theme.dim, x: box.minX + Theme.scaled(7), y: box.minY + Theme.scaled(2),
                width: chipWidth - Theme.scaled(13))
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(
            rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        needsDisplay = true
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        if bounds.contains(convert(event.locationInWindow, from: nil)) { onClick() }
    }

    override func accessibilityPerformPress() -> Bool {
        onClick()
        return true
    }

    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

/// Takes the arrows and Return while the ⌘K menu has the keyboard.
final class SessionKeyView: NSView {
    var onMove: (Int) -> Void = { _ in }
    var onReturn: () -> Void = {}

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override func accessibilityChildren() -> [Any]? {
        super.accessibilityChildren().map(visualAccessibilityOrder)
    }

    @objc var accessibilityChildrenInNavigationOrder: [Any]? { accessibilityChildren() }

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 126: onMove(-1)
        case 125: onMove(1)
        case 36, 76: onReturn()
        default: break
        }
    }
}

@MainActor
final class SessionListView: NSScrollView {
    private static var headingHeight: CGFloat { Theme.scaled(34) }
    private static var pitch: CGFloat { Theme.scaled(36) }
    private static var rowHeight: CGFloat { Theme.scaled(34) }

    let keyView = SessionKeyView()
    var onPick: (String) -> Void = { _ in }
    var onShowAll: () -> Void = {}
    private var headings: [NSTextField] = []
    private var rows: [SessionRowView] = []
    private var sections: [SessionSection] = []
    private var selected: String?
    private(set) var contentHeight: CGFloat = 0

    init() {
        super.init(frame: .zero)
        keyView.setAccessibilityElement(true)
        keyView.setAccessibilityRole(.group)
        keyView.setAccessibilityLabel("Sessions")
        documentView = keyView
        drawsBackground = false
        hasVerticalScroller = true
        autohidesScrollers = true
        scrollerStyle = .overlay
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func show(_ sections: [SessionSection], selected: String?) {
        let moved = selected != self.selected
        self.sections = sections
        self.selected = selected
        let headingCount = sections.count
        let rowCount = sections.reduce(0) { $0 + $1.rows.count + ($1.hidden > 0 ? 1 : 0) }
        while headings.count < headingCount {
            let heading = NSTextField(labelWithString: "")
            heading.font = Theme.small
            heading.textColor = Theme.dim
            headings.append(heading)
            keyView.addSubview(heading)
        }
        while headings.count > headingCount { headings.removeLast().removeFromSuperview() }
        for heading in headings {
            heading.font = Theme.small
            heading.textColor = Theme.dim
        }
        while rows.count < rowCount {
            let row = SessionRowView()
            rows.append(row)
            keyView.addSubview(row)
        }
        while rows.count > rowCount { rows.removeLast().removeFromSuperview() }
        contentHeight = CGFloat(headingCount) * Self.headingHeight + CGFloat(rowCount) * Self.pitch
        arrange()
        if moved, let selected { reveal(selected) }
    }

    /// Re-applies fonts, colors, and row heights after a text size or appearance change.
    func restyle() {
        for heading in headings {
            heading.font = Theme.small
            heading.textColor = Theme.dim
        }
        rows.forEach { $0.needsDisplay = true }
        let headingCount = sections.count
        let rowCount = sections.reduce(0) { $0 + $1.rows.count + ($1.hidden > 0 ? 1 : 0) }
        contentHeight = CGFloat(headingCount) * Self.headingHeight + CGFloat(rowCount) * Self.pitch
        arrange()
    }

    private func arrange() {
        let width = frame.width
        var y: CGFloat = 0
        var index = 0
        for (number, section) in sections.enumerated() {
            headings[number].stringValue = section.heading
            headings[number].frame = NSRect(
                x: Theme.scaled(18), y: y + Theme.scaled(11), width: max(0, width - Theme.scaled(36)),
                height: Theme.scaled(16))
            y += Self.headingHeight
            for item in section.rows {
                let view = rows[index]
                view.frame = NSRect(x: Theme.scaled(12), y: y, width: max(0, width - Theme.scaled(24)), height: Self.rowHeight)
                view.show(item, link: nil, selected: item.id == selected)
                view.onClick = { [weak self] in self?.onPick(item.id) }
                y += Self.pitch
                index += 1
            }
            if section.hidden > 0 {
                let view = rows[index]
                view.frame = NSRect(x: Theme.scaled(12), y: y, width: max(0, width - Theme.scaled(24)), height: Self.rowHeight)
                view.show(nil, link: "Show all (\(section.hidden) more)", selected: false)
                view.onClick = { [weak self] in self?.onShowAll() }
                y += Self.pitch
                index += 1
            }
        }
        keyView.setFrameSize(NSSize(width: width, height: max(contentHeight, frame.height)))
    }

    private func reveal(_ id: String) {
        let ids = sections.flatMap { $0.rows.map(\.id) + ($0.hidden > 0 ? [""] : []) }
        guard let index = ids.firstIndex(of: id), index < rows.count else { return }
        // The first row brings its heading with it.
        keyView.scrollToVisible(index == 0
            ? NSRect(x: 0, y: 0, width: 1, height: rows[0].frame.maxY) : rows[index].frame)
    }

    override func setFrameSize(_ newSize: NSSize) {
        guard newSize != frame.size else { return }
        super.setFrameSize(newSize)
        tile()
        arrange()
        if let selected { reveal(selected) }
    }
}
