// The next steps the daemon offers for a page: under the prompt, or under the page's sessions.
import AppKit

/// One clickable step with its key, and a button that dismisses it.
private final class SuggestionRowView: NSView {
    private final class DismissButton: NSButton {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override var mouseDownCanMoveWindow: Bool { false }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    }

    var onUse: () -> Void = {}
    var onDismiss: () -> Void = {}
    private var key = ""
    private var text = ""
    private var isHovered = false
    private let dismiss = DismissButton()

    override init(frame: NSRect) {
        super.init(frame: frame)
        dismiss.isBordered = false
        dismiss.refusesFirstResponder = true
        dismiss.toolTip = "Dismiss"
        dismiss.target = self
        dismiss.action = #selector(dismissPressed)
        addSubview(dismiss)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var isFlipped: Bool { true }

    func show(key: String, text: String) {
        self.key = key
        self.text = text
        isHovered = false
        toolTip = text
        dismiss.attributedTitle = NSAttributedString(
            string: "✕", attributes: [.font: Theme.small, .foregroundColor: Theme.dim])
        // VoiceOver reads the cell, not the control.
        dismiss.cell?.setAccessibilityLabel("Dismiss suggestion")
        dismiss.cell?.setAccessibilityTitle("")
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(text)
        needsDisplay = true
    }

    @objc private func dismissPressed() { onDismiss() }

    @objc private func dismissAction() -> Bool {
        onDismiss()
        return true
    }

    override func accessibilityCustomActions() -> [NSAccessibilityCustomAction]? {
        [NSAccessibilityCustomAction(name: "Dismiss", target: self, selector: #selector(dismissAction))]
    }

    override func resizeSubviews(withOldSize oldSize: NSSize) {
        dismiss.frame = NSRect(
            x: bounds.width - Theme.scaled(28), y: Theme.scaled(4), width: Theme.scaled(22), height: Theme.scaled(20))
    }

    override func draw(_ dirtyRect: NSRect) {
        if isHovered {
            Theme.hover.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
        }
        let truncating = NSMutableParagraphStyle()
        truncating.lineBreakMode = .byTruncatingTail
        func draw(_ string: String, _ font: NSFont, _ color: NSColor, x: CGFloat, y: CGFloat, width: CGFloat) {
            (string as NSString).draw(
                with: NSRect(x: x, y: y, width: width, height: Theme.scaled(18)),
                options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                attributes: [.font: font, .foregroundColor: color, .paragraphStyle: truncating])
        }
        draw(key, Theme.small, Theme.dim, x: Theme.scaled(8), y: Theme.scaled(6), width: Theme.scaled(22))
        draw(
            text, Theme.code, Theme.link, x: Theme.scaled(32), y: Theme.scaled(5),
            width: max(0, bounds.width - Theme.scaled(68)))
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
        if bounds.contains(convert(event.locationInWindow, from: nil)) { onUse() }
    }

    override func accessibilityPerformPress() -> Bool {
        onUse()
        return true
    }

    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

final class SuggestionsView: NSView {
    private static var headingHeight: CGFloat { Theme.scaled(34) }
    private static var pitch: CGFloat { Theme.scaled(30) }
    private static var bottom: CGFloat { Theme.scaled(4) }

    /// The index of the step chosen.
    var onUse: (Int) -> Void = { _ in }
    var onDismiss: (String) -> Void = { _ in }
    private let heading = NSTextField(labelWithString: "Suggested")
    private var rows: [SuggestionRowView] = []
    private var suggestions: [Suggestion] = []

    init() {
        super.init(frame: .zero)
        // With no room for a row the view has no height, and the heading must not draw outside it.
        clipsToBounds = true
        addSubview(heading)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var isFlipped: Bool { true }

    var contentHeight: CGFloat {
        rows.isEmpty ? 0 : ceil(Self.headingHeight + CGFloat(rows.count) * Self.pitch + Self.bottom)
    }

    /// How many suggestions are actually on screen: all of them or none.
    var visibleCount: Int {
        contentHeight > 0 && bounds.height >= contentHeight ? rows.count : 0
    }

    /// All rows when they fit in `available`, else none: a step is never cut in half.
    func height(fitting available: CGFloat) -> CGFloat {
        // Sums of scaled heights are off by a rounding error.
        available + 0.5 >= contentHeight ? contentHeight : 0
    }

    func restyle() { show(suggestions) }

    func show(_ suggestions: [Suggestion]) {
        self.suggestions = suggestions
        heading.font = Theme.small
        heading.textColor = Theme.dim
        while rows.count < suggestions.count {
            let row = SuggestionRowView(frame: .zero)
            rows.append(row)
            addSubview(row)
        }
        while rows.count > suggestions.count { rows.removeLast().removeFromSuperview() }
        for (index, (row, suggestion)) in zip(rows, suggestions).enumerated() {
            row.show(key: "⌘\(index + 1)", text: suggestion.text)
            row.onUse = { [weak self] in self?.onUse(index) }
            row.onDismiss = { [weak self] in self?.onDismiss(suggestion.id) }
        }
        arrange()
    }

    private func arrange() {
        let fits = contentHeight > 0 && bounds.height >= contentHeight
        heading.isHidden = !fits
        heading.frame = NSRect(
            x: Theme.scaled(20) - 2, y: Theme.scaled(11), width: max(0, bounds.width - Theme.scaled(36)),
            height: Theme.scaled(16))
        for (index, row) in rows.enumerated() {
            let y = Self.headingHeight + CGFloat(index) * Self.pitch
            row.frame = NSRect(
                x: Theme.scaled(12), y: y, width: max(0, bounds.width - Theme.scaled(24)), height: Theme.scaled(28))
            row.isHidden = !fits
        }
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        arrange()
    }
}
