// Views of the conversation window: title bar, transcript, open requests, prompt and status line.
// Everything is laid out by hand, so the window's height can be asked for before it is shown.
import AppKit

@MainActor
private func label(_ font: NSFont, _ color: NSColor, lines: Int = 1) -> NSTextField {
    let label = lines == 1 ? NSTextField(labelWithString: "") : NSTextField(wrappingLabelWithString: "")
    label.font = font
    label.textColor = color
    label.maximumNumberOfLines = lines
    label.lineBreakMode = lines == 1 ? .byTruncatingTail : .byWordWrapping
    label.cell?.truncatesLastVisibleLine = true
    return label
}

@MainActor
private func height(of field: NSTextField, width: CGFloat) -> CGFloat {
    ceil(field.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: .greatestFiniteMagnitude)).height ?? 0)
}

/// Red hides, yellow shrinks to the prompt, green switches to full height.
final class TrafficLight: NSButton {
    private let color: NSColor
    private var handler: () -> Void = {}

    init(_ color: NSColor, label: String, handler: @escaping () -> Void) {
        self.color = color
        super.init(frame: NSRect(x: 0, y: 0, width: 12, height: 12))
        self.handler = handler
        title = ""
        isBordered = false
        refusesFirstResponder = true
        target = self
        action = #selector(fire)
        toolTip = label
        setAccessibilityLabel(label)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    @objc private func fire() { handler() }

    override func draw(_ dirtyRect: NSRect) {
        (isHighlighted ? color.blended(withFraction: 0.3, of: .black) ?? color : color).setFill()
        NSBezierPath(ovalIn: bounds).fill()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

/// A clickable answer such as "⌘1  Allow once".
final class OptionButton: NSButton {
    private var handler: () -> Void = {}
    private var isHovered = false

    convenience init(key: String?, title: String, handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.handler = handler
        isBordered = false
        // Space or Return must never press an answer that merely has the keyboard.
        refusesFirstResponder = true
        target = self
        action = #selector(fire)
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let text = NSMutableAttributedString()
        if let key {
            text.append(NSAttributedString(
                string: key + "  ",
                attributes: [.font: Theme.small, .foregroundColor: Theme.yellow, .paragraphStyle: style]))
        }
        text.append(NSAttributedString(
            string: title, attributes: [.font: Theme.code, .foregroundColor: Theme.text, .paragraphStyle: style]))
        attributedTitle = text
        setAccessibilityLabel(title)
        let size = text.size()
        setFrameSize(NSSize(width: ceil(size.width) + 12, height: 24))
    }

    @objc private func fire() { handler() }

    override func draw(_ dirtyRect: NSRect) {
        if isHovered, isEnabled {
            NSColor.white.withAlphaComponent(isHighlighted ? 0.16 : 0.08).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 5, yRadius: 5).fill()
        }
        attributedTitle.draw(
            with: NSRect(x: 4, y: 4, width: bounds.width - 8, height: bounds.height - 6),
            options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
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

    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

/// The yellow box around something that waits for the user.
class CardView: NSView {
    static let padding: CGFloat = 14

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        Theme.yellow.setStroke()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 8, yRadius: 8).stroke()
    }

    /// Lays the content out for this width and returns the height it needs.
    @discardableResult
    func arrange(width: CGFloat) -> CGFloat { 0 }

    /// Set once an answer was sent, until the daemon removes the request.
    var isAnswered = false {
        didSet {
            alphaValue = isAnswered ? 0.5 : 1
            for case let control as NSControl in subviews where !(control is NSTextField) { control.isEnabled = !isAnswered }
        }
    }
}

/// An approval ("Run this command?") or a choice between targets: a question and numbered answers.
final class OptionsCard: CardView {
    private let heading = label(Theme.small, Theme.dim, lines: 0)
    private let detail = label(Theme.body, Theme.text, lines: 0)
    private let note = label(Theme.small, Theme.dim, lines: 0)
    private var buttons: [OptionButton] = []
    private let stacked: Bool

    /// `numbered` shows ⌘1…⌘9; `stacked` puts one answer on each line. `prose` wraps the detail between
    /// words; a command wraps anywhere.
    init(
        heading: String, detail: String?, note: String?, options: [String], numbered: Bool, stacked: Bool,
        prose: Bool = false, onPick: @escaping (Int) -> Void
    ) {
        self.stacked = stacked
        super.init(frame: .zero)
        self.heading.stringValue = heading
        self.detail.stringValue = detail ?? ""
        self.detail.isSelectable = true
        self.detail.lineBreakMode = prose ? .byWordWrapping : .byCharWrapping
        self.note.stringValue = note ?? ""
        addSubview(self.heading)
        if detail != nil { addSubview(self.detail) }
        if note != nil { addSubview(self.note) }
        buttons = options.enumerated().map { index, name in
            OptionButton(key: numbered && index < 9 ? "⌘\(index + 1)" : nil, title: name) { onPick(index) }
        }
        buttons.forEach(addSubview)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func arrange(width: CGFloat) -> CGFloat {
        let inner = width - Self.padding * 2
        var y: CGFloat = 13
        let headingWidth = ceil(heading.attributedStringValue.size().width) + 4
        let detailSize = detail.attributedStringValue.size()
        let inline = detail.superview != nil && !detail.stringValue.contains("\n")
            && headingWidth + 10 + ceil(detailSize.width) + 4 <= inner
        if inline {
            heading.frame = NSRect(x: Self.padding - 2, y: y + 2, width: headingWidth, height: 16)
            detail.frame = NSRect(x: Self.padding + headingWidth + 8, y: y, width: inner - headingWidth - 8, height: 18)
            y += 18
        } else {
            let headingHeight = height(of: heading, width: inner + 4)
            heading.frame = NSRect(x: Self.padding - 2, y: y, width: inner + 4, height: headingHeight)
            y += headingHeight
            if detail.superview != nil {
                let detailHeight = height(of: detail, width: inner + 4)
                detail.frame = NSRect(x: Self.padding - 2, y: y + 6, width: inner + 4, height: detailHeight)
                y += detailHeight + 6
            }
        }
        if note.superview != nil {
            let noteHeight = height(of: note, width: inner + 4)
            note.frame = NSRect(x: Self.padding - 2, y: y + 4, width: inner + 4, height: noteHeight)
            y += noteHeight + 4
        }
        y += 9
        var x = Self.padding - 4
        for button in buttons {
            let buttonWidth = min(button.frame.width, inner + 8)
            if x > Self.padding - 4, stacked || x + buttonWidth > width - Self.padding + 4 {
                x = Self.padding - 4
                y += 26
            }
            button.frame = NSRect(x: x, y: y, width: buttonWidth, height: 24)
            x += buttonWidth + 20
        }
        return y + 24 + 8
    }
}

/// A form for the agent's question: one control for each field.
final class QuestionCard: CardView, NSTextFieldDelegate {
    private final class Row {
        let field: QuestionField
        let title: NSTextField
        var hint: NSTextField?
        var input: NSTextField?
        var choices: [NSButton] = []

        init(field: QuestionField, title: NSTextField) {
            self.field = field
            self.title = title
        }
    }

    private let message = label(Theme.body, Theme.text, lines: 0)
    private let problem = label(Theme.small, Theme.red)
    private var rows: [Row] = []
    private var send: OptionButton!
    private var decline: OptionButton!
    private let onAnswer: (ConversationAnswer) -> Void
    private var boxes: [NSRect] = []

    /// The field to type in at once: only when the form starts with one, not with choices.
    var firstInput: NSTextField? { rows.first?.input }

    init(_ request: ConversationRequest, onAnswer: @escaping (ConversationAnswer) -> Void) {
        self.onAnswer = onAnswer
        super.init(frame: .zero)
        message.stringValue = request.message ?? ""
        message.isSelectable = true
        addSubview(message)
        for field in request.fields ?? [] { rows.append(row(for: field)) }
        // Return sends only from a text field; without one it goes to the prompt.
        send = OptionButton(key: rows.contains { $0.input != nil } ? "⏎" : nil, title: "Send answer") { [weak self] in
            self?.submit()
        }
        decline = OptionButton(key: nil, title: "Decline") { [weak self] in self?.onAnswer(.decline) }
        addSubview(send)
        addSubview(decline)
        addSubview(problem)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func row(for field: QuestionField) -> Row {
        let title = label(Theme.small, Theme.dim, lines: 0)
        title.stringValue = field.required ? "\(field.label) *" : field.label
        let row = Row(field: field, title: title)
        addSubview(title)
        if let text = field.hint, !text.isEmpty {
            let hint = label(Theme.font(11), Theme.dim, lines: 0)
            hint.stringValue = text
            row.hint = hint
            addSubview(hint)
        }
        switch field.type {
        case "boolean":
            var on = false
            if case .bool(let value) = field.initial { on = value }
            row.choices = [choice(NSButton(checkboxWithTitle: "Yes", target: nil, action: nil), on: on)]
        case "choice", "choices":
            var chosen: Set<String> = []
            switch field.initial {
            case .string(let value): chosen = [value]
            case .array(let values): chosen = Set(values.compactMap { if case .string(let value) = $0 { value } else { nil } })
            default: break
            }
            // Radio buttons exclude their siblings with the same action, so each field has its own box.
            let box = FlippedView()
            row.choices = (field.options ?? []).map { option in
                let button = field.type == "choice"
                    ? NSButton(radioButtonWithTitle: option.label, target: self, action: #selector(picked))
                    : NSButton(checkboxWithTitle: option.label, target: nil, action: nil)
                return choice(button, on: chosen.contains(option.value), in: box)
            }
            addSubview(box)
        default:
            let input = NSTextField()
            input.font = Theme.code
            input.textColor = Theme.text
            input.isBordered = false
            input.drawsBackground = false
            input.focusRingType = .none
            input.usesSingleLineMode = true
            input.cell?.isScrollable = true
            input.delegate = self
            switch field.initial {
            case .string(let value): input.stringValue = value
            case .number(let value):
                input.stringValue = value == value.rounded() && abs(value) < 1e15 ? String(Int(value)) : String(value)
            default: break
            }
            input.setAccessibilityLabel(field.label)
            row.input = input
            addSubview(input)
        }
        return row
    }

    private func choice(_ button: NSButton, on: Bool, in box: NSView? = nil) -> NSButton {
        button.attributedTitle = NSAttributedString(
            string: button.title, attributes: [.font: Theme.code, .foregroundColor: Theme.text])
        button.state = on ? .on : .off
        button.sizeToFit()
        (box ?? self).addSubview(button)
        return button
    }

    @objc private func picked() {}

    override var isAnswered: Bool {
        didSet {
            for row in rows {
                row.choices.forEach { $0.isEnabled = !isAnswered }
                row.input?.isEditable = !isAnswered
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        for box in boxes {
            let path = NSBezierPath(roundedRect: box, xRadius: 5, yRadius: 5)
            Theme.codeFill.setFill()
            path.fill()
            Theme.divider.setStroke()
            path.stroke()
        }
    }

    override func arrange(width: CGFloat) -> CGFloat {
        let inner = width - Self.padding * 2
        let x = Self.padding - 2
        var y: CGFloat = 13
        boxes = []
        let messageHeight = height(of: message, width: inner + 4)
        message.frame = NSRect(x: x, y: y, width: inner + 4, height: messageHeight)
        y += messageHeight
        for row in rows {
            y += 12
            let titleHeight = height(of: row.title, width: inner + 4)
            row.title.frame = NSRect(x: x, y: y, width: inner + 4, height: titleHeight)
            y += titleHeight
            if let hint = row.hint {
                let hintHeight = height(of: hint, width: inner + 4)
                hint.frame = NSRect(x: x, y: y + 1, width: inner + 4, height: hintHeight)
                y += hintHeight + 1
            }
            y += 6
            if let input = row.input {
                boxes.append(NSRect(x: Self.padding + 0.5, y: y + 0.5, width: inner - 1, height: 27))
                input.frame = NSRect(x: Self.padding + 8, y: y + 5, width: inner - 16, height: 18)
                y += 28
            } else {
                // Choices sit side by side and wrap; a checkbox alone is one line.
                let box = row.choices.first?.superview.flatMap { $0 === self ? nil : $0 }
                var left: CGFloat = 0
                var top: CGFloat = 0
                for button in row.choices {
                    let size = button.frame.size
                    if left > 0, left + size.width > inner {
                        left = 0
                        top += 24
                    }
                    button.frame.origin = box == nil
                        ? NSPoint(x: Self.padding + left, y: y + top) : NSPoint(x: left, y: top)
                    left += size.width + 20
                }
                let used = top + 20
                box?.frame = NSRect(x: Self.padding, y: y, width: inner, height: used)
                y += used
            }
        }
        y += 12
        send.frame.origin = NSPoint(x: Self.padding - 4, y: y)
        decline.frame.origin = NSPoint(x: send.frame.maxX + 20, y: y)
        problem.frame = NSRect(
            x: decline.frame.maxX + 20, y: y + 4, width: max(0, width - decline.frame.maxX - 34), height: 16)
        needsDisplay = true
        return y + 24 + 8
    }

    /// Return moves to the next text field, and sends from the last one.
    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
        let inputs = rows.compactMap(\.input)
        if let index = inputs.firstIndex(where: { $0 === control }), index + 1 < inputs.count {
            window?.makeFirstResponder(inputs[index + 1])
        } else {
            submit()
        }
        return true
    }

    func submit() {
        guard !isAnswered else { return }
        var values: [String: JSONValue] = [:]
        var failure: (Row, String)?
        for row in rows {
            row.title.textColor = Theme.dim
            let field = row.field
            var value: JSONValue?
            var error: String?
            switch field.type {
            case "boolean":
                value = .bool(row.choices.first?.state == .on)
            case "choice", "choices":
                let picked = zip(field.options ?? [], row.choices).filter { $0.1.state == .on }.map(\.0.value)
                if field.type == "choices" {
                    if !picked.isEmpty { value = .array(picked.map(JSONValue.string)) }
                } else {
                    value = picked.first.map(JSONValue.string)
                }
            default:
                let text = row.input?.stringValue.trimmed ?? ""
                if field.type == "number", !text.isEmpty {
                    if let number = Double(text), number.isFinite {
                        value = .number(number)
                    } else {
                        error = "\(field.label) must be a number."
                    }
                } else if !text.isEmpty {
                    value = .string(text)
                }
            }
            if value == nil, error == nil, field.required { error = "\(field.label) is required." }
            if let error, failure == nil { failure = (row, error) }
            values[field.name] = value
        }
        if let (row, error) = failure {
            row.title.textColor = Theme.red
            problem.stringValue = error
            return
        }
        problem.stringValue = ""
        onAnswer(.values(values))
    }
}

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// The window's content.
final class ConversationContentView: NSView {
    static let titleHeight: CGFloat = 48
    private static let footerHeight: CGFloat = 44
    private static let margin: CGFloat = 20
    private static let maxPromptLines: CGFloat = 8

    private static let changeHeight: CGFloat = 36

    let transcript = TranscriptView()
    let sessions = SessionListView()
    let promptView = PromptTextView(frame: NSRect(x: 0, y: 0, width: 620, height: 18))
    private let change = label(Theme.code, Theme.link)
    private let reason = label(Theme.small, Theme.dim, lines: 3)
    private var newSessionButton: OptionButton!
    private var sessionsButton: NSButton!
    private var pinButton: PinButton!
    private let waiting = label(Theme.code, Theme.yellow)
    private let promptScroll = NSScrollView()
    private let chevron = label(Theme.body, Theme.dim)
    private let titleLabel = label(Theme.font(13, .semibold), Theme.text)
    private let held = label(Theme.small, Theme.dim, lines: 3)
    private let notice = label(Theme.small, Theme.dim, lines: 4)
    private let status = label(Theme.small, Theme.dim)
    private let hints = label(Theme.small, Theme.dim)
    private let cardScroll = NSScrollView()
    private let cardList = FlippedView()
    private var lights: [TrafficLight] = []
    private var cards: [CardView] = []
    private var dividers: [CGFloat] = []

    var onHide: () -> Void = {}
    var onShrink: () -> Void = {}
    var onZoom: () -> Void = {}
    var onPin: () -> Void = {}
    var onSessions: () -> Void = {}
    var onNewSession: () -> Void = {}

    /// False for a new page and while shrunk to the prompt.
    var showsTranscript = false {
        didSet {
            transcript.isHidden = !showsTranscript
            needsLayout = true
        }
    }

    /// The page's sessions under the prompt.
    var showsList = false {
        didSet { needsLayout = true }
    }

    /// The ⌘K menu takes the whole window below the title.
    var showsMenu = false {
        didSet { needsLayout = true }
    }

    /// What changed on the page since the last visit.
    var changeLine: String? {
        didSet {
            change.stringValue = changeLine ?? ""
            change.toolTip = changeLine
            needsLayout = true
        }
    }

    /// That a session on another page waits for an answer.
    var waitingLine: String? {
        didSet {
            waiting.stringValue = waitingLine ?? ""
            waiting.toolTip = waitingLine
            needsLayout = true
        }
    }

    var isPinned: Bool {
        get { pinButton.isPinned }
        set {
            pinButton.isPinned = newValue
            needsLayout = true
        }
    }

    /// Open requests, which the window makes room for.
    var hasCards: Bool { !cards.isEmpty }

    /// Why the conversation shown can't be continued; it takes the prompt's place.
    var readOnlyReason: String? {
        didSet {
            reason.stringValue = readOnlyReason ?? ""
            reason.toolTip = readOnlyReason
            needsLayout = true
        }
    }

    /// "Sessions ▾" in the title bar; nil hides it.
    var sessionsTitle: String? {
        didSet {
            sessionsButton.isHidden = sessionsTitle == nil
            sessionsButton.attributedTitle = NSAttributedString(
                string: sessionsTitle ?? "", attributes: [.font: Theme.small, .foregroundColor: Theme.link])
            needsLayout = true
        }
    }

    var title: String {
        get { titleLabel.stringValue }
        set {
            titleLabel.stringValue = newValue
            titleLabel.toolTip = newValue
        }
    }

    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: 680, height: 136))
        lights = [
            TrafficLight(Theme.red, label: "Hide") { [weak self] in self?.onHide() },
            TrafficLight(Theme.yellow, label: "Shrink to the prompt") { [weak self] in self?.onShrink() },
            TrafficLight(Theme.color(0x61C554), label: "Full height") { [weak self] in self?.onZoom() },
        ]
        titleLabel.alignment = .center
        titleLabel.lineBreakMode = .byTruncatingTail
        hints.alignment = .right
        chevron.stringValue = "❯"
        newSessionButton = OptionButton(key: "⌘N", title: "New session") { [weak self] in self?.onNewSession() }
        sessionsButton = NSButton(title: "", target: self, action: #selector(sessionsPressed))
        sessionsButton.isBordered = false
        sessionsButton.refusesFirstResponder = true
        sessionsButton.isHidden = true
        sessionsButton.setAccessibilityLabel("Sessions")
        pinButton = PinButton { [weak self] in self?.onPin() }

        promptView.font = Theme.body
        promptView.textColor = Theme.text
        promptView.insertionPointColor = Theme.text
        promptView.drawsBackground = false
        promptView.isRichText = false
        promptView.allowsUndo = true
        promptView.isAutomaticQuoteSubstitutionEnabled = false
        promptView.isAutomaticDashSubstitutionEnabled = false
        promptView.textContainerInset = .zero
        promptView.textContainer?.lineFragmentPadding = 0
        promptView.isVerticallyResizable = true
        promptView.autoresizingMask = .width
        promptView.textContainer?.widthTracksTextView = true
        promptView.setAccessibilityLabel("Prompt")
        promptScroll.documentView = promptView
        promptScroll.drawsBackground = false
        promptScroll.hasVerticalScroller = true
        promptScroll.autohidesScrollers = true
        promptScroll.scrollerStyle = .overlay

        cardScroll.documentView = cardList
        cardScroll.drawsBackground = false
        cardScroll.hasVerticalScroller = true
        cardScroll.autohidesScrollers = true
        cardScroll.scrollerStyle = .overlay

        transcript.isHidden = true
        transcript.onScroll = { [weak self] in self?.needsDisplay = true }
        let views: [NSView] = [
            transcript, cardScroll, waiting, change, held, notice, chevron, promptScroll, reason, newSessionButton,
            sessions, status, hints, titleLabel, sessionsButton, pinButton,
        ]
        (views + lights).forEach(addSubview)
    }

    @objc private func sessionsPressed() { onSessions() }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { true }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsLayout = true
    }

    func setStatus(_ left: String, hints right: String) {
        status.stringValue = left
        hints.stringValue = right
        needsLayout = true
    }

    /// The message waiting for the turn to end.
    func setHeld(_ text: String?) {
        held.stringValue = text.map { "Held until this turn ends (↑ to edit): \($0)" } ?? ""
        held.toolTip = text
        needsLayout = true
    }

    func setNotice(_ text: String?, isError: Bool) {
        notice.stringValue = text ?? ""
        notice.textColor = isError ? Theme.red : Theme.dim
        notice.toolTip = text
        needsLayout = true
    }

    func setCards(_ newCards: [CardView]) {
        guard !newCards.elementsEqual(cards, by: ===) else { return }
        for card in cards where !newCards.contains(where: { $0 === card }) { card.removeFromSuperview() }
        cards = newCards
        for card in cards where card.superview !== cardList { cardList.addSubview(card) }
        cardList.scroll(.zero)
        needsLayout = true
    }

    private var lineHeight: CGFloat {
        ceil(promptView.layoutManager!.defaultLineHeight(for: Theme.body))
    }

    private func textHeight(width: CGFloat) -> CGFloat {
        let textWidth = width - Self.margin * 3
        if promptView.frame.width != textWidth { promptView.setFrameSize(NSSize(width: textWidth, height: promptView.frame.height)) }
        let manager = promptView.layoutManager!
        let container = promptView.textContainer!
        manager.ensureLayout(for: container)
        return min(max(ceil(manager.usedRect(for: container).height), lineHeight), lineHeight * Self.maxPromptLines)
    }

    private func reasonWidth(_ width: CGFloat) -> CGFloat {
        width - Self.margin * 2 - newSessionButton.frame.width - 12
    }

    private func promptHeight(width: CGFloat) -> CGFloat {
        if readOnlyReason != nil { return max(44, height(of: reason, width: reasonWidth(width)) + 27) }
        return max(44, textHeight(width: width) + 27)
    }

    /// The text's height; 0 when there is none.
    private func wrappedHeight(_ field: NSTextField, width: CGFloat) -> CGFloat {
        field.stringValue.isEmpty ? 0 : height(of: field, width: width - Self.margin * 2 + 4)
    }

    /// The error and held lines with the space below each: the one next to the divider gets the screens' 16.
    private func lineHeights(width: CGFloat) -> [(field: NSTextField, text: CGFloat, block: CGFloat)] {
        var space: CGFloat = 16
        return [notice, held].map { field in
            let text = wrappedHeight(field, width: width)
            guard text > 0 else { return (field, 0, 0) }
            defer { space = 8 }
            return (field, text, text + space)
        }
    }

    /// Stacks the open requests and returns their height, including the space below them.
    private func arrangeCards(width: CGFloat) -> CGFloat {
        guard !cards.isEmpty else { return 0 }
        let inner = width - Self.margin * 2
        // The transcript already leaves its own space below its last line.
        var y: CGFloat = 0
        for (index, card) in cards.enumerated() {
            if index > 0 { y += 8 }
            let cardHeight = card.arrange(width: inner)
            card.frame = NSRect(x: Self.margin, y: y, width: inner, height: cardHeight)
            card.needsDisplay = true
            y += cardHeight
        }
        return y + 16
    }

    private var changeSpace: CGFloat { changeLine == nil ? 0 : Self.changeHeight }
    private var waitingSpace: CGFloat { waitingLine == nil ? 0 : Self.changeHeight }

    /// The height at which everything is visible without scrolling, not counting the transcript,
    /// which takes what is left and scrolls.
    func naturalHeight(width: CGFloat) -> CGFloat {
        if showsMenu {
            return Self.titleHeight + sessions.contentHeight + lineHeights(width: width)[0].block + 4 + Self.footerHeight
        }
        return Self.titleHeight
            + changeSpace + waitingSpace
            + arrangeCards(width: width)
            + lineHeights(width: width).reduce(0) { $0 + $1.block }
            + promptHeight(width: width) + (showsList ? sessions.contentHeight : 0) + Self.footerHeight
    }

    override func layout() {
        super.layout()
        let width = bounds.width
        let inner = width - Self.margin * 2
        for (index, light) in lights.enumerated() {
            light.frame = NSRect(x: 20 + CGFloat(index) * 20, y: 18, width: 12, height: 12)
        }
        let pinWidth = pinButton.width
        pinButton.frame = NSRect(x: width - Self.margin - pinWidth + 4, y: 14, width: pinWidth, height: 20)
        let buttonWidth = sessionsButton.isHidden ? 0 : ceil(sessionsButton.attributedTitle.size().width) + 8
        sessionsButton.frame = NSRect(x: pinButton.frame.minX - 8 - buttonWidth, y: 14, width: buttonWidth, height: 20)
        let titleInset = max(90, width - (sessionsButton.isHidden ? pinButton : sessionsButton).frame.minX + 8)
        titleLabel.frame = NSRect(x: titleInset, y: 15, width: max(0, width - titleInset * 2), height: 18)

        let footerY = bounds.height - Self.footerHeight
        let hintsWidth = min(ceil(hints.attributedStringValue.size().width) + 6, inner)
        hints.frame = NSRect(x: width - Self.margin - hintsWidth + 2, y: footerY + 14, width: hintsWidth, height: 16)
        status.frame = NSRect(x: Self.margin - 2, y: footerY + 14, width: max(0, inner - hintsWidth - 8), height: 16)

        sessions.isHidden = !(showsMenu || showsList)
        for view: NSView in [waiting, change, held, notice, chevron, promptScroll, reason, newSessionButton, cardScroll] {
            view.isHidden = showsMenu
        }
        if showsMenu {
            // A refusal is shown under the list, where it was asked for.
            let line = lineHeights(width: width)[0]
            notice.isHidden = line.block == 0
            notice.frame = NSRect(x: Self.margin - 2, y: footerY - line.block, width: inner + 4, height: line.text)
            sessions.frame = NSRect(
                x: 0, y: Self.titleHeight, width: width, height: max(0, footerY - 4 - line.block - Self.titleHeight))
            dividers = [footerY]
            needsDisplay = true
            return
        }

        let promptHeight = promptHeight(width: width)
        let linesSpace = changeSpace + waitingSpace
        let listHeight = showsList
            ? max(0, min(sessions.contentHeight, footerY - Self.titleHeight - linesSpace - promptHeight)) : 0
        let promptY = footerY - listHeight - promptHeight
        sessions.frame = NSRect(x: 0, y: promptY + promptHeight, width: width, height: listHeight)

        let readOnly = readOnlyReason != nil
        chevron.isHidden = readOnly
        promptScroll.isHidden = readOnly
        reason.isHidden = !readOnly
        newSessionButton.isHidden = !readOnly
        if readOnly {
            let reasonHeight = height(of: reason, width: reasonWidth(width))
            let y = promptY + floor((promptHeight - reasonHeight) / 2)
            reason.frame = NSRect(x: Self.margin - 2, y: y, width: reasonWidth(width), height: reasonHeight)
            newSessionButton.frame.origin = NSPoint(
                x: width - Self.margin - newSessionButton.frame.width + 4, y: promptY + floor((promptHeight - 24) / 2))
        } else {
            let textHeight = textHeight(width: width)
            let textY = promptY + floor((promptHeight - textHeight) / 2) + 1
            chevron.frame = NSRect(x: Self.margin - 2, y: textY - 1, width: 16, height: lineHeight + 2)
            promptScroll.frame = NSRect(x: 40, y: textY, width: width - 60, height: textHeight)
        }

        var bottom = promptY
        for line in lineHeights(width: width) {
            line.field.isHidden = line.block == 0
            bottom -= line.block
            line.field.frame = NSRect(x: Self.margin - 2, y: bottom, width: inner + 4, height: line.text)
        }

        let cardsNatural = arrangeCards(width: width)
        let cardsHeight = max(0, min(cardsNatural, bottom - Self.titleHeight - linesSpace))
        cardList.frame = NSRect(x: 0, y: 0, width: width, height: cardsNatural)
        cardScroll.frame = NSRect(x: 0, y: bottom - cardsHeight, width: width, height: cardsHeight)
        cardScroll.isHidden = cards.isEmpty
        // A form or command that does not fit must not look complete: its scroller stays visible.
        cardScroll.scrollerStyle = cardsNatural > cardsHeight + 1 ? .legacy : .overlay
        // A permanent scroller takes width; the list must not scroll sideways under it.
        cardList.setFrameSize(NSSize(width: cardScroll.contentSize.width, height: cardsNatural))
        bottom -= cardsHeight

        change.isHidden = changeLine == nil
        change.frame = NSRect(x: 38, y: bottom - 29, width: width - 58, height: 17)
        bottom -= changeSpace
        waiting.isHidden = waitingLine == nil
        waiting.frame = NSRect(x: 38, y: bottom - 29, width: width - 58, height: 17)
        bottom -= waitingSpace

        transcript.frame = NSRect(x: 0, y: Self.titleHeight, width: width, height: max(0, bottom - Self.titleHeight))
        // The list needs no line above the status line.
        dividers = showsList ? [promptY, promptY + promptHeight] : [promptY, footerY]
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 12, yRadius: 12)
        Theme.background.setFill()
        shape.fill()
        Theme.border.setStroke()
        shape.stroke()
        Theme.divider.setFill()
        for y in dividers {
            NSRect(x: Self.margin, y: y, width: bounds.width - Self.margin * 2, height: 1).fill()
        }
        if changeLine != nil, !showsMenu {
            Theme.link.setFill()
            NSBezierPath(ovalIn: NSRect(x: 22, y: change.frame.midY - 4, width: 8, height: 8)).fill()
        }
        if waitingLine != nil, !showsMenu {
            Theme.yellow.setFill()
            NSBezierPath(ovalIn: NSRect(x: 22, y: waiting.frame.midY - 4, width: 8, height: 8)).fill()
        }
        // A line under the title only while the transcript is scrolled beneath it.
        if showsTranscript, !transcript.isAtTop, transcript.frame.height > 0 {
            NSRect(x: Self.margin, y: Self.titleHeight - 1, width: bounds.width - Self.margin * 2, height: 1).fill()
        }
    }
}
