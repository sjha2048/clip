// Views of the conversation window: title bar, transcript, open requests, prompt and status line.
// Everything is laid out by hand, so the window's height can be asked for before it is shown.
import AppKit

@MainActor
func label(_ font: NSFont, _ color: NSColor, lines: Int = 1) -> NSTextField {
    let label = lines == 1 ? NSTextField(labelWithString: "") : NSTextField(wrappingLabelWithString: "")
    label.font = font
    label.textColor = color
    label.maximumNumberOfLines = lines
    label.lineBreakMode = lines == 1 ? .byTruncatingTail : .byWordWrapping
    label.cell?.truncatesLastVisibleLine = true
    return label
}

@MainActor
extension NSView {
    /// Exposed accessibility children in the order they appear: top to bottom, left to right on one line.
    func visualAccessibilityOrder(_ children: [Any]) -> [Any] {
        let items = children.enumerated().map { index, child -> (index: Int, child: Any, frame: NSRect) in
            let view: NSView? = if let view = child as? NSView {
                view
            } else if let cell = child as? NSCell {
                cell.controlView
            } else {
                nil
            }
            let frame = view?.frame
                ?? NSRect(x: CGFloat.greatestFiniteMagnitude, y: CGFloat.greatestFiniteMagnitude, width: 0, height: 0)
            return (index, child, frame)
        }
        return items.sorted { left, right in
            let a = left.frame
            let b = right.frame
            if abs(a.midY - b.midY) > 1 {
                return isFlipped ? a.midY < b.midY : a.midY > b.midY
            }
            if abs(a.minX - b.minX) > 1 { return a.minX < b.minX }
            return left.index < right.index
        }.map { $0.child }
    }
}

@MainActor
func height(of field: NSTextField, width: CGFloat) -> CGFloat {
    ceil(field.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: .greatestFiniteMagnitude)).height ?? 0)
}

/// A one-line field of a card, drawn on the box `drawInputBox` draws.
@MainActor
func inputField() -> NSTextField {
    let input = NSTextField()
    input.font = Theme.code
    input.textColor = Theme.text
    input.isBordered = false
    input.drawsBackground = false
    input.focusRingType = .none
    input.usesSingleLineMode = true
    input.cell?.isScrollable = true
    return input
}

@MainActor
func drawInputBox(_ box: NSRect) {
    let path = NSBezierPath(roundedRect: box, xRadius: Theme.scaled(5), yRadius: Theme.scaled(5))
    Theme.codeFill.setFill()
    path.fill()
    Theme.divider.setStroke()
    path.stroke()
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
        cell?.setAccessibilityLabel(label)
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
    private var keyText: String?
    private var labelText = ""

    convenience init(key: String?, title: String, handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.handler = handler
        isBordered = false
        // Space or Return must never press an answer that merely has the keyboard.
        refusesFirstResponder = true
        target = self
        action = #selector(fire)
        keyText = key
        labelText = title
        restyle()
    }

    func restyle() {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let text = NSMutableAttributedString()
        if let keyText {
            text.append(NSAttributedString(
                string: keyText + "  ",
                attributes: [.font: Theme.small, .foregroundColor: Theme.yellow, .paragraphStyle: style]))
        }
        text.append(NSAttributedString(
            string: labelText, attributes: [.font: Theme.code, .foregroundColor: Theme.text, .paragraphStyle: style]))
        attributedTitle = text
        cell?.setAccessibilityLabel(keyText.map { "\(labelText), \(Self.spokenKey($0))" } ?? labelText)
        cell?.setAccessibilityTitle("")
        let size = text.size()
        setFrameSize(NSSize(width: ceil(size.width) + Theme.scaled(12), height: Theme.scaled(24)))
    }

    private static func spokenKey(_ key: String) -> String {
        key.replacingOccurrences(of: "⌘", with: "Command ").replacingOccurrences(of: "⏎", with: "Return")
    }

    @objc private func fire() { handler() }

    override func draw(_ dirtyRect: NSRect) {
        if isHovered, isEnabled {
            let fill = Theme.isLight
                ? NSColor.black.withAlphaComponent(isHighlighted ? 0.12 : 0.06)
                : NSColor.white.withAlphaComponent(isHighlighted ? 0.16 : 0.08)
            fill.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: Theme.scaled(5), yRadius: Theme.scaled(5)).fill()
        }
        let textSize = attributedTitle.size()
        let inset = Theme.scaled(4)
        let height = ceil(textSize.height)
        attributedTitle.draw(
            with: NSRect(
                x: inset, y: max(0, floor((bounds.height - height) / 2)),
                width: bounds.width - inset * 2, height: height + 1),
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
    static var padding: CGFloat { Theme.scaled(14) }

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        Theme.amber.setStroke()
        NSBezierPath(
            roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: Theme.scaled(8), yRadius: Theme.scaled(8)
        ).stroke()
    }

    /// Updates the cached fonts and colors after a text size or appearance change.
    func restyle() {}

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
class OptionsCard: CardView {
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

    override func restyle() {
        heading.font = Theme.small
        heading.textColor = Theme.dim
        detail.font = Theme.body
        detail.textColor = Theme.text
        note.font = Theme.small
        note.textColor = Theme.dim
        buttons.forEach { $0.restyle() }
        needsDisplay = true
    }

    override func arrange(width: CGFloat) -> CGFloat {
        let inner = width - Self.padding * 2
        var y: CGFloat = Theme.scaled(13)
        let edge = Theme.scaled(2)
        let slack = Theme.scaled(4)
        let headingWidth = ceil(heading.attributedStringValue.size().width) + slack
        let detailSize = detail.attributedStringValue.size()
        let inline = detail.superview != nil && !detail.stringValue.contains("\n")
            && headingWidth + Theme.scaled(10) + ceil(detailSize.width) + slack <= inner
        if inline {
            heading.frame = NSRect(x: Self.padding - edge, y: y + edge, width: headingWidth, height: Theme.scaled(16))
            detail.frame = NSRect(
                x: Self.padding + headingWidth + Theme.scaled(8), y: y,
                width: inner - headingWidth - Theme.scaled(8), height: Theme.scaled(18))
            y += Theme.scaled(18)
        } else {
            let headingHeight = height(of: heading, width: inner + slack)
            heading.frame = NSRect(x: Self.padding - edge, y: y, width: inner + slack, height: headingHeight)
            y += headingHeight
            if detail.superview != nil {
                let detailHeight = height(of: detail, width: inner + slack)
                detail.frame = NSRect(
                    x: Self.padding - edge, y: y + Theme.scaled(6), width: inner + slack, height: detailHeight)
                y += detailHeight + Theme.scaled(6)
            }
        }
        if note.superview != nil {
            let noteHeight = height(of: note, width: inner + slack)
            note.frame = NSRect(
                x: Self.padding - edge, y: y + Theme.scaled(4), width: inner + slack, height: noteHeight)
            y += noteHeight + Theme.scaled(4)
        }
        y += Theme.scaled(9)
        let buttonHeight = buttons.first?.frame.height ?? Theme.scaled(24)
        var x = Self.padding - slack
        for button in buttons {
            let buttonWidth = min(button.frame.width, inner + Theme.scaled(8))
            if x > Self.padding - slack, stacked || x + buttonWidth > width - Self.padding + slack {
                x = Self.padding - slack
                y += buttonHeight + Theme.scaled(2)
            }
            button.frame = NSRect(x: x, y: y, width: buttonWidth, height: buttonHeight)
            x += buttonWidth + Theme.scaled(20)
        }
        return y + buttonHeight + Theme.scaled(8)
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
    private var failedRow: Row?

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
        if field.required { title.cell?.setAccessibilityValue("\(field.label), required") }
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
            row.choices = [choice(
                NSButton(checkboxWithTitle: "Yes", target: nil, action: nil), on: on,
                label: field.required ? "\(field.label), required" : field.label, help: field.hint)]
        case "choice", "choices":
            var chosen: Set<String> = []
            switch field.initial {
            case .string(let value): chosen = [value]
            case .array(let values): chosen = Set(values.compactMap { if case .string(let value) = $0 { value } else { nil } })
            default: break
            }
            // Radio buttons exclude their siblings with the same action, so each field has its own box.
            let box = FlippedView()
            box.setAccessibilityElement(true)
            box.setAccessibilityRole(field.type == "choice" ? .radioGroup : .group)
            box.setAccessibilityLabel(field.required ? "\(field.label), required" : field.label)
            if let hint = field.hint, !hint.isEmpty { box.setAccessibilityHelp(hint) }
            row.choices = (field.options ?? []).map { option in
                let button = field.type == "choice"
                    ? NSButton(radioButtonWithTitle: option.label, target: self, action: #selector(picked))
                    : NSButton(checkboxWithTitle: option.label, target: nil, action: nil)
                return choice(button, on: chosen.contains(option.value), in: box)
            }
            addSubview(box)
        default:
            let input = inputField()
            input.delegate = self
            switch field.initial {
            case .string(let value): input.stringValue = value
            case .number(let value):
                input.stringValue = value == value.rounded() && abs(value) < 1e15 ? String(Int(value)) : String(value)
            default: break
            }
            input.cell?.setAccessibilityLabel(field.required ? "\(field.label), required" : field.label)
            if let hint = field.hint, !hint.isEmpty { input.setAccessibilityHelp(hint) }
            row.input = input
            addSubview(input)
        }
        return row
    }

    private func choice(
        _ button: NSButton, on: Bool, in box: NSView? = nil, label: String? = nil, help: String? = nil
    ) -> NSButton {
        button.cell?.setAccessibilityLabel(label ?? button.title)
        button.cell?.setAccessibilityTitle("")
        if let help, !help.isEmpty { button.cell?.setAccessibilityHelp(help) }
        button.attributedTitle = NSAttributedString(
            string: button.title, attributes: [.font: Theme.code, .foregroundColor: Theme.text])
        button.state = on ? .on : .off
        button.sizeToFit()
        (box ?? self).addSubview(button)
        return button
    }

    private func style(_ button: NSButton) {
        let title = button.attributedTitle.string.isEmpty ? button.title : button.attributedTitle.string
        button.attributedTitle = NSAttributedString(
            string: title, attributes: [.font: Theme.code, .foregroundColor: Theme.text])
        button.sizeToFit()
    }

    override func restyle() {
        message.font = Theme.body
        message.textColor = Theme.text
        problem.font = Theme.small
        problem.textColor = Theme.red
        for row in rows {
            row.title.font = Theme.small
            row.title.textColor = row === failedRow ? Theme.red : Theme.dim
            row.hint?.font = Theme.font(11)
            row.hint?.textColor = Theme.dim
            row.input?.font = Theme.code
            row.input?.textColor = Theme.text
            row.choices.forEach(style)
        }
        send.restyle()
        decline.restyle()
        needsDisplay = true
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
        boxes.forEach(drawInputBox)
    }

    override func arrange(width: CGFloat) -> CGFloat {
        let inner = width - Self.padding * 2
        let x = Self.padding - Theme.scaled(2)
        let slack = Theme.scaled(4)
        var y: CGFloat = Theme.scaled(13)
        boxes = []
        let messageHeight = height(of: message, width: inner + slack)
        message.frame = NSRect(x: x, y: y, width: inner + slack, height: messageHeight)
        y += messageHeight
        for row in rows {
            y += Theme.scaled(12)
            let titleHeight = height(of: row.title, width: inner + slack)
            row.title.frame = NSRect(x: x, y: y, width: inner + slack, height: titleHeight)
            y += titleHeight
            if let hint = row.hint {
                let hintHeight = height(of: hint, width: inner + slack)
                hint.frame = NSRect(x: x, y: y + Theme.scaled(1), width: inner + slack, height: hintHeight)
                y += hintHeight + Theme.scaled(1)
            }
            y += Theme.scaled(6)
            if let input = row.input {
                boxes.append(NSRect(
                    x: Self.padding + 0.5, y: y + 0.5, width: inner - 1, height: Theme.scaled(27)))
                input.frame = NSRect(
                    x: Self.padding + Theme.scaled(8), y: y + Theme.scaled(5),
                    width: inner - Theme.scaled(16), height: Theme.scaled(18))
                y += Theme.scaled(28)
            } else {
                // Choices sit side by side and wrap; a checkbox alone is one line.
                let box = row.choices.first?.superview.flatMap { $0 === self ? nil : $0 }
                let lineHeight = max(row.choices.map { ceil($0.frame.height) }.max() ?? 0, Theme.scaled(20))
                var left: CGFloat = 0
                var top: CGFloat = 0
                for button in row.choices {
                    let size = button.frame.size
                    if left > 0, left + size.width > inner {
                        left = 0
                        top += lineHeight + Theme.scaled(4)
                    }
                    button.frame.origin = box == nil
                        ? NSPoint(x: Self.padding + left, y: y + top) : NSPoint(x: left, y: top)
                    left += size.width + Theme.scaled(20)
                }
                let used = top + lineHeight
                box?.frame = NSRect(x: Self.padding, y: y, width: inner, height: used)
                y += used
            }
        }
        y += Theme.scaled(12)
        send.frame.origin = NSPoint(x: Self.padding - Theme.scaled(4), y: y)
        decline.frame.origin = NSPoint(x: send.frame.maxX + Theme.scaled(20), y: y)
        problem.frame = NSRect(
            x: decline.frame.maxX + Theme.scaled(20), y: y + Theme.scaled(4),
            width: max(0, width - decline.frame.maxX - Theme.scaled(34)), height: Theme.scaled(16))
        needsDisplay = true
        return y + send.frame.height + Theme.scaled(8)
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
            failedRow = row
            row.title.textColor = Theme.red
            problem.stringValue = error
            return
        }
        failedRow = nil
        problem.stringValue = ""
        onAnswer(.values(values))
    }
}

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// A line that is a link when there is somewhere to go, else plain text. As it is, the line about what
/// changed on the page.
class LinkLine: NSTextField {
    private var url: URL?

    func show(_ line: String?, url: URL?) {
        self.url = line == nil ? nil : url
        stringValue = line.map { self.url == nil ? $0 : "\($0)  ↗" } ?? ""
        toolTip = line
        // A link is the line itself, not its cell, so that VoiceOver can press it.
        cell?.setAccessibilityElement(self.url == nil)
        setAccessibilityElement(self.url != nil)
        setAccessibilityRole(self.url == nil ? .staticText : .link)
        setAccessibilityLabel(line)
        restyle()
        window?.invalidateCursorRects(for: self)
    }

    var color: NSColor { url == nil ? Theme.dim : Theme.link }
    var lineFont: NSFont { Theme.code }

    func restyle() {
        font = lineFont
        textColor = color
    }

    override func mouseDown(with event: NSEvent) {
        if let url { NSWorkspace.shared.open(url) } else { super.mouseDown(with: event) }
    }

    override func accessibilityPerformPress() -> Bool {
        guard let url else { return false }
        return NSWorkspace.shared.open(url)
    }

    override func resetCursorRects() {
        if url != nil { addCursorRect(bounds, cursor: .pointingHand) } else { super.resetCursorRects() }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        url != nil || super.acceptsFirstMouse(for: event)
    }

    override var mouseDownCanMoveWindow: Bool { url == nil && super.mouseDownCanMoveWindow }
}

/// What went wrong, or could not be done. It wraps, and keeps its own colour when it is a link.
private final class NoticeLine: LinkLine {
    var isError = false
    override var color: NSColor { isError ? Theme.red : Theme.dim }
    override var lineFont: NSFont { Theme.small }

    override func show(_ line: String?, url: URL?) {
        // A wrapping label can be selected, which would take the click from a link.
        isSelectable = url == nil
        super.show(line, url: url)
    }
}

/// The prompt with the live words in it. Only looked at: clicks, the keyboard and VoiceOver go to the prompt.
private final class PreviewScrollView: NSScrollView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func accessibilityChildren() -> [Any]? { [] }
}

/// The window's content.
final class ConversationContentView: NSView {
    static var titleHeight: CGFloat { Theme.scaled(48) }
    private static var footerHeight: CGFloat { Theme.scaled(44) }
    private static var margin: CGFloat { Theme.scaled(20) }
    private static let maxPromptLines: CGFloat = 8

    private static var changeHeight: CGFloat { Theme.scaled(36) }
    /// Of the conversation, left in view above a draft that is taller than the window.
    private static var keptTranscript: CGFloat { Theme.scaled(72) }
    /// Of the window, the most a draft's text takes.
    static let draftShare: CGFloat = 0.4

    let transcript = TranscriptView()
    let pageBar = PageBarView()
    let sessions = SessionListView()
    let suggestions = SuggestionsView()
    let promptView = PromptTextView(frame: NSRect(x: 0, y: 0, width: 620, height: 18))
    private let change = LinkLine(labelWithString: "")
    private let reason = label(Theme.small, Theme.dim, lines: 3)
    private var newSessionButton: OptionButton!
    private var sessionsButton: NSButton!
    private var pinButton: PinButton!
    private let waiting = label(Theme.code, Theme.yellow)
    private let promptScroll = NSScrollView()
    /// The draft with the words still being heard, drawn over the prompt, which keeps only what was typed.
    private let previewScroll = PreviewScrollView()
    private let previewView = NSTextView(frame: NSRect(x: 0, y: 0, width: 620, height: 18))
    private var preview: (text: String, words: NSRange)?
    /// Where the preview was scrolled to, until the prompt takes it over.
    private var previewOrigin: NSPoint?
    private let chevron = label(Theme.body, Theme.dim)
    /// Takes the chevron's place while voice is active.
    private let microphone = NSImageView()
    private var microphoneSymbol: String?
    /// The footer's hints, and one that goes before them when there is room.
    private var hintText = ""
    private var hintLead = ""
    private let titleLabel = label(Theme.font(13, .semibold), Theme.text)
    private let held = label(Theme.small, Theme.dim, lines: 3)
    private let notice = NoticeLine(wrappingLabelWithString: "")
    private let status = label(Theme.small, Theme.dim)
    private let hints = label(Theme.small, Theme.dim)
    private let cardScroll = NSScrollView()
    private let cardList = FlippedView()
    private var lights: [TrafficLight] = []
    private(set) var cards: [CardView] = []
    private var dividers: [CGFloat] = []
    /// `draftShare` of the height the window has, or will grow to at most.
    var draftLimit: CGFloat = 240

    var onHide: () -> Void = {}
    var onShrink: () -> Void = {}
    var onZoom: () -> Void = {}
    var onPin: () -> Void = {}
    var onSessions: () -> Void = {}
    var onNewSession: () -> Void = {}
    var onAppearanceChange: () -> Void = {}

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

    /// Next steps under the prompt and the sessions, in whatever room those leave.
    var showsSuggestions = false {
        didSet { needsLayout = true }
    }

    /// The ⌘K menu takes the whole window below the title.
    var showsMenu = false {
        didSet { needsLayout = true }
    }

    /// What changed on the page since the last visit.
    private(set) var changeLine: String?

    /// `url` is where the change can be seen, if anywhere.
    func setChange(_ line: String?, url: URL?) {
        changeLine = line
        change.show(line, url: url)
        needsLayout = true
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
            TrafficLight(Theme.color(0xED6A5E), label: "Hide") { [weak self] in self?.onHide() },
            TrafficLight(Theme.color(0xF4BF4F), label: "Shrink to the prompt") { [weak self] in self?.onShrink() },
            TrafficLight(Theme.color(0x61C554), label: "Full height") { [weak self] in self?.onZoom() },
        ]
        change.lineBreakMode = .byTruncatingTail
        titleLabel.alignment = .center
        titleLabel.lineBreakMode = .byTruncatingTail
        hints.alignment = .right
        chevron.stringValue = "❯"
        chevron.cell?.setAccessibilityElement(false)
        newSessionButton = OptionButton(key: "⌘N", title: "New session") { [weak self] in self?.onNewSession() }
        sessionsButton = NSButton(title: "", target: self, action: #selector(sessionsPressed))
        sessionsButton.isBordered = false
        sessionsButton.refusesFirstResponder = true
        sessionsButton.isHidden = true
        sessionsButton.cell?.setAccessibilityLabel("Sessions")
        sessionsButton.cell?.setAccessibilityTitle("")
        pinButton = PinButton { [weak self] in self?.onPin() }

        promptView.font = Theme.body
        promptView.textColor = Theme.text
        promptView.insertionPointColor = Theme.text
        promptView.drawsBackground = false
        promptView.isRichText = false
        promptView.allowsUndo = true
        promptView.isAutomaticQuoteSubstitutionEnabled = false
        promptView.isAutomaticDashSubstitutionEnabled = false
        promptView.setAccessibilityLabel("Prompt")
        promptView.setAccessibilityPlaceholderValue(promptView.placeholder)
        previewView.isEditable = false
        previewView.isSelectable = false
        // The prompt is measured with TextKit 1, so the preview is laid out by it too.
        _ = previewView.layoutManager
        previewView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        previewScroll.isHidden = true
        previewScroll.setAccessibilityHidden(true)
        microphone.isHidden = true
        // Both lay text out alike, so that words do not move when they land.
        for (scroll, text) in [(promptScroll, promptView), (previewScroll, previewView)] {
            text.drawsBackground = false
            text.textContainerInset = .zero
            text.textContainer?.lineFragmentPadding = 0
            text.isVerticallyResizable = true
            text.autoresizingMask = .width
            text.textContainer?.widthTracksTextView = true
            scroll.documentView = text
            scroll.drawsBackground = false
            scroll.hasVerticalScroller = true
            scroll.autohidesScrollers = true
            scroll.scrollerStyle = .overlay
        }

        cardScroll.documentView = cardList
        cardScroll.drawsBackground = false
        cardScroll.hasVerticalScroller = true
        cardScroll.autohidesScrollers = true
        cardScroll.scrollerStyle = .overlay

        transcript.isHidden = true
        transcript.onScroll = { [weak self] in self?.needsDisplay = true }
        let views: [NSView] = [
            transcript, pageBar, cardScroll, waiting, change, held, notice, chevron, microphone, promptScroll,
            previewScroll, reason, newSessionButton, sessions, suggestions, status, hints, titleLabel,
            sessionsButton, pinButton,
        ]
        (views + lights).forEach(addSubview)
    }

    @objc private func sessionsPressed() { onSessions() }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { true }

    override func accessibilityChildren() -> [Any]? {
        super.accessibilityChildren().map(visualAccessibilityOrder)
    }

    @objc var accessibilityChildrenInNavigationOrder: [Any]? { accessibilityChildren() }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsLayout = true
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        onAppearanceChange()
    }

    /// `lead` goes before the hints only where the whole footer still fits.
    func setStatus(_ left: String, hints right: String, lead: String? = nil) {
        status.stringValue = left
        // Only the hints' width moves anything, unless a lead has to fit beside the status; the time
        // of a running turn changes every second.
        let lead = lead ?? ""
        guard hintText != right || hintLead != lead || !lead.isEmpty else { return }
        hintText = right
        hintLead = lead
        needsLayout = true
    }

    /// The microphone, and the draft with the words heard so far; `preview` nil shows the prompt itself.
    func showVoice(_ phase: VoicePhase, preview new: (text: String, words: NSRange)?) {
        let symbol: String? = switch phase {
        case .idle: nil
        case .preparing: "mic"
        case .listening: "mic.fill"
        case .finishing: "ellipsis"
        }
        if symbol != microphoneSymbol {
            microphoneSymbol = symbol
            if case .preparing = phase { previewOrigin = nil }
            styleMicrophone()
            // A download's percentage is at the end, and must survive a narrow window.
            status.lineBreakMode = symbol == nil ? .byTruncatingTail : .byTruncatingMiddle
            needsLayout = true
        }
        guard new?.text != preview?.text || new?.words != preview?.words else { return }
        preview = new
        stylePreview()
        // Not hidden, which would take the keyboard away from the prompt.
        promptScroll.alphaValue = new == nil ? 1 : 0
        needsLayout = true
    }

    /// Starts the prompt where the preview stood, so that the words do not jump as they land.
    func scrollPromptAsPreview() {
        guard let origin = previewOrigin else { return }
        previewOrigin = nil
        promptScroll.contentView.scroll(to: origin)
        promptScroll.reflectScrolledClipView(promptScroll.contentView)
    }

    private func styleMicrophone() {
        guard let microphoneSymbol else { return }
        let (description, color) = switch microphoneSymbol {
        case "mic.fill": ("Listening", Theme.green)
        case "ellipsis": ("Adding your words", Theme.dim)
        default: ("Getting ready to listen", Theme.dim)
        }
        microphone.image = NSImage(systemSymbolName: microphoneSymbol, accessibilityDescription: description)?
            .withSymbolConfiguration(.init(pointSize: Theme.body.pointSize, weight: .regular))
        microphone.contentTintColor = color
        microphone.setAccessibilityLabel(description)
    }

    private func stylePreview() {
        guard let preview, let storage = previewView.textStorage else { return }
        let text = NSMutableAttributedString(
            string: preview.text, attributes: [.font: Theme.body, .foregroundColor: Theme.text])
        // Underlined as well as dim, so that live words stand out without colour.
        text.addAttributes(
            [.foregroundColor: Theme.dim, .underlineStyle: NSUnderlineStyle.single.rawValue], range: preview.words)
        storage.setAttributedString(text)
    }

    /// The message waiting for the turn to end.
    func setHeld(_ text: String?) {
        held.stringValue = text.map { "Held until this turn ends (↑ to edit): \($0)" } ?? ""
        held.toolTip = text
        needsLayout = true
    }

    func setNotice(_ text: String?, isError: Bool, link: URL? = nil) {
        notice.isError = isError
        notice.show(text, url: link)
        needsLayout = true
    }

    /// Re-applies fonts and colors after a text size or appearance change.
    func restyle() {
        change.restyle()
        waiting.font = Theme.code
        waiting.textColor = Theme.yellow
        pinButton.needsDisplay = true
        reason.font = Theme.small
        reason.textColor = Theme.dim
        chevron.font = Theme.body
        chevron.textColor = Theme.dim
        titleLabel.font = Theme.font(13, .semibold)
        titleLabel.textColor = Theme.text
        held.font = Theme.small
        held.textColor = Theme.dim
        notice.restyle()
        status.font = Theme.small
        status.textColor = Theme.dim
        hints.font = Theme.small
        hints.textColor = Theme.dim
        if let sessionsTitle {
            sessionsButton.attributedTitle = NSAttributedString(
                string: sessionsTitle, attributes: [.font: Theme.small, .foregroundColor: Theme.link])
        }
        newSessionButton.restyle()
        promptView.font = Theme.body
        promptView.textColor = Theme.text
        promptView.insertionPointColor = Theme.text
        stylePreview()
        styleMicrophone()
        pageBar.restyle()
        sessions.restyle()
        suggestions.restyle()
        transcript.restyle()
        cards.forEach { $0.restyle() }
        needsLayout = true
        needsDisplay = true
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

    /// Of the preview while it covers the prompt, else of the prompt.
    private func textHeight(width: CGFloat) -> CGFloat {
        let textWidth = width - Self.margin * 3
        let shown: NSTextView = preview == nil ? promptView : previewView
        for text in [promptView, shown] where text.frame.width != textWidth {
            text.setFrameSize(NSSize(width: textWidth, height: text.frame.height))
        }
        let manager = shown.layoutManager!
        let container = shown.textContainer!
        manager.ensureLayout(for: container)
        return min(max(ceil(manager.usedRect(for: container).height), lineHeight), lineHeight * Self.maxPromptLines)
    }

    private func reasonWidth(_ width: CGFloat) -> CGFloat {
        width - Self.margin * 2 - newSessionButton.frame.width - Theme.scaled(12)
    }

    private func promptHeight(width: CGFloat) -> CGFloat {
        if readOnlyReason != nil {
            return max(Theme.scaled(44), height(of: reason, width: reasonWidth(width)) + Theme.scaled(27))
        }
        return max(Theme.scaled(44), textHeight(width: width) + Theme.scaled(27))
    }

    /// The text's height; 0 when there is none.
    private func wrappedHeight(_ field: NSTextField, width: CGFloat) -> CGFloat {
        field.stringValue.isEmpty ? 0 : height(of: field, width: width - Self.margin * 2 + Theme.scaled(4))
    }

    /// The error and held lines with the space below each: the one next to the divider gets the screens' 16.
    private func lineHeights(width: CGFloat) -> [(field: NSTextField, text: CGFloat, block: CGFloat)] {
        var space: CGFloat = Theme.scaled(16)
        return [notice, held].map { field in
            let text = wrappedHeight(field, width: width)
            guard text > 0 else { return (field, 0, 0) }
            defer { space = Theme.scaled(8) }
            return (field, text, text + space)
        }
    }

    /// Stacks the open requests and returns their height, including the space below them.
    private func arrangeCards(width: CGFloat, draftLimit: CGFloat) -> CGFloat {
        guard !cards.isEmpty else { return 0 }
        let inner = width - Self.margin * 2
        // The transcript already leaves its own space below its last line.
        var y: CGFloat = 0
        for (index, card) in cards.enumerated() {
            if index > 0 { y += Theme.scaled(8) }
            (card as? DraftCard)?.textLimit = draftLimit
            let cardHeight = card.arrange(width: inner)
            card.frame = NSRect(x: Self.margin, y: y, width: inner, height: cardHeight)
            card.needsDisplay = true
            y += cardHeight
        }
        return y + Theme.scaled(16)
    }

    private var changeSpace: CGFloat { changeLine == nil ? 0 : Self.changeHeight }
    private var waitingSpace: CGFloat { waitingLine == nil ? 0 : Self.changeHeight }

    /// The height at which everything is visible without scrolling, not counting the transcript,
    /// which takes what is left and scrolls.
    func naturalHeight(width: CGFloat, maxHeight: CGFloat) -> CGFloat {
        if showsMenu {
            return Self.titleHeight + sessions.contentHeight + lineHeights(width: width)[0].block
                + Theme.scaled(4) + Self.footerHeight
        }
        let base = Self.titleHeight + pageBar.height(width: width)
            + changeSpace + waitingSpace
            + arrangeCards(width: width, draftLimit: draftLimit)
            + lineHeights(width: width).reduce(0) { $0 + $1.block }
            + promptHeight(width: width) + (showsList ? sessions.contentHeight : 0)
            + Self.footerHeight
        // Suggestions show together or not at all, and only in room the sessions leave.
        guard showsSuggestions, suggestions.contentHeight > 0,
              ceil(base + suggestions.contentHeight) <= maxHeight else { return ceil(base) }
        return ceil(base + suggestions.contentHeight)
    }

    override func layout() {
        super.layout()
        let width = bounds.width
        let inner = width - Self.margin * 2
        let lightSize = Theme.scaled(12)
        for (index, light) in lights.enumerated() {
            light.frame = NSRect(
                x: Theme.scaled(20) + CGFloat(index) * Theme.scaled(20),
                y: floor((Self.titleHeight - lightSize) / 2), width: lightSize, height: lightSize)
        }
        let pinWidth = pinButton.width
        let buttonHeight = Theme.scaled(20)
        let buttonY = floor((Self.titleHeight - buttonHeight) / 2)
        pinButton.frame = NSRect(
            x: width - Self.margin - pinWidth + Theme.scaled(4), y: buttonY, width: pinWidth, height: buttonHeight)
        let buttonWidth = sessionsButton.isHidden
            ? 0 : ceil(sessionsButton.attributedTitle.size().width) + Theme.scaled(8)
        sessionsButton.frame = NSRect(
            x: pinButton.frame.minX - Theme.scaled(8) - buttonWidth, y: buttonY, width: buttonWidth,
            height: buttonHeight)
        let titleInset = max(
            Theme.scaled(90), width - (sessionsButton.isHidden ? pinButton : sessionsButton).frame.minX + Theme.scaled(8))
        let titleHeight = Theme.scaled(18)
        titleLabel.frame = NSRect(
            x: titleInset, y: floor((Self.titleHeight - titleHeight) / 2),
            width: max(0, width - titleInset * 2), height: titleHeight)

        let footerY = bounds.height - Self.footerHeight
        let footerLine = Theme.scaled(16)
        let footerTextY = footerY + Theme.scaled(14)
        var shownHints = hintText
        if !hintLead.isEmpty {
            let full = hintLead + hintText
            let needed = ceil((full as NSString).size(withAttributes: [.font: Theme.small]).width)
                + ceil(status.attributedStringValue.size().width) + Theme.scaled(6) + Theme.scaled(8) + 4
            if needed <= inner { shownHints = full }
        }
        if hints.stringValue != shownHints { hints.stringValue = shownHints }
        let hintsWidth = min(ceil(hints.attributedStringValue.size().width) + Theme.scaled(6), inner)
        hints.frame = NSRect(
            x: width - Self.margin - hintsWidth + Theme.scaled(2), y: footerTextY, width: hintsWidth,
            height: footerLine)
        status.frame = NSRect(
            x: Self.margin - Theme.scaled(2), y: footerTextY,
            width: max(0, inner - hintsWidth - Theme.scaled(8)), height: footerLine)

        sessions.isHidden = !(showsMenu || showsList)
        suggestions.isHidden = showsMenu || !showsSuggestions
        for view: NSView in [
            pageBar, waiting, change, held, notice, chevron, microphone, promptScroll, previewScroll, reason,
            newSessionButton, cardScroll,
        ] {
            view.isHidden = showsMenu
        }
        if showsMenu {
            // A refusal is shown under the list, where it was asked for.
            let line = lineHeights(width: width)[0]
            notice.isHidden = line.block == 0
            notice.frame = NSRect(
                x: Self.margin - Theme.scaled(2), y: footerY - line.block, width: inner + Theme.scaled(4),
                height: line.text)
            sessions.frame = NSRect(
                x: 0, y: Self.titleHeight, width: width,
                height: max(0, footerY - Theme.scaled(4) - line.block - Self.titleHeight))
            dividers = [footerY]
            needsDisplay = true
            return
        }

        let promptHeight = promptHeight(width: width)
        let linesSpace = changeSpace + waitingSpace
        // The page's line sits under the title; everything else starts below it.
        let barHeight = pageBar.height(width: width)
        pageBar.frame = NSRect(x: 0, y: Self.titleHeight - Theme.scaled(6), width: width, height: barHeight)
        let top = Self.titleHeight + barHeight
        let room = footerY - top - linesSpace - promptHeight
            - lineHeights(width: width).reduce(0) { $0 + $1.block }
        let listHeight = showsList ? max(0, min(sessions.contentHeight, room)) : 0
        // The sessions come first: suggestions get only the room left over.
        let suggestionsHeight = showsSuggestions ? suggestions.height(fitting: room - listHeight) : 0
        let promptY = footerY - suggestionsHeight - listHeight - promptHeight
        sessions.frame = NSRect(x: 0, y: promptY + promptHeight, width: width, height: listHeight)
        suggestions.frame = NSRect(x: 0, y: sessions.frame.maxY, width: width, height: suggestionsHeight)
        suggestions.isHidden = showsMenu || !showsSuggestions || suggestionsHeight == 0

        let readOnly = readOnlyReason != nil
        chevron.isHidden = readOnly || microphoneSymbol != nil
        microphone.isHidden = readOnly || microphoneSymbol == nil
        promptScroll.isHidden = readOnly
        previewScroll.isHidden = readOnly || preview == nil
        reason.isHidden = !readOnly
        newSessionButton.isHidden = !readOnly
        if readOnly {
            let reasonHeight = height(of: reason, width: reasonWidth(width))
            let y = promptY + floor((promptHeight - reasonHeight) / 2)
            reason.frame = NSRect(x: Self.margin - Theme.scaled(2), y: y, width: reasonWidth(width), height: reasonHeight)
            newSessionButton.frame.origin = NSPoint(
                x: width - Self.margin - newSessionButton.frame.width + Theme.scaled(4),
                y: promptY + floor((promptHeight - newSessionButton.frame.height) / 2))
        } else {
            let textHeight = textHeight(width: width)
            let textY = promptY + floor((promptHeight - textHeight) / 2) + 1
            chevron.frame = NSRect(
                x: Self.margin - Theme.scaled(2), y: textY - Theme.scaled(1), width: Theme.scaled(16),
                height: lineHeight + Theme.scaled(2))
            promptScroll.frame = NSRect(
                x: Theme.scaled(40), y: textY, width: width - Theme.scaled(60), height: textHeight)
            microphone.frame = chevron.frame
            previewScroll.frame = promptScroll.frame
            if let preview, preview.words.length > 0 {
                previewView.sizeToFit()
                previewView.scrollRangeToVisible(NSRange(location: NSMaxRange(preview.words) - 1, length: 1))
                previewOrigin = previewScroll.contentView.bounds.origin
            }
        }

        var bottom = promptY
        for line in lineHeights(width: width) {
            line.field.isHidden = line.block == 0
            bottom -= line.block
            line.field.frame = NSRect(
                x: Self.margin - Theme.scaled(2), y: bottom, width: inner + Theme.scaled(4), height: line.text)
        }

        var cardsNatural = arrangeCards(width: width, draftLimit: draftLimit)
        var cardRoom = bottom - top - linesSpace
        if let draft = cards.lazy.compactMap({ $0 as? DraftCard }).first {
            if showsTranscript { cardRoom -= min(Self.keptTranscript, transcript.fittingHeight(width: width)) }
            // The text gives up what the window lacks, so that the answers stay in view.
            if cardsNatural > cardRoom {
                cardsNatural = arrangeCards(
                    width: width, draftLimit: min(draftLimit, draft.boxHeight) - (cardsNatural - cardRoom))
            }
        }
        let cardsHeight = max(0, min(cardsNatural, cardRoom))
        cardList.frame = NSRect(x: 0, y: 0, width: width, height: cardsNatural)
        cardScroll.frame = NSRect(x: 0, y: bottom - cardsHeight, width: width, height: cardsHeight)
        cardScroll.isHidden = cards.isEmpty
        // A form or command that does not fit must not look complete: its scroller stays visible.
        cardScroll.scrollerStyle = cardsNatural > cardsHeight + 1 ? .legacy : .overlay
        // A permanent scroller takes width; the list must not scroll sideways under it.
        cardList.setFrameSize(NSSize(width: cardScroll.contentSize.width, height: cardsNatural))
        bottom -= cardsHeight

        change.isHidden = changeLine == nil
        // No wider than its text, so that only the text is clicked.
        let changeWidth = min(ceil(change.attributedStringValue.size().width) + 6, width - Theme.scaled(58))
        change.frame = NSRect(
            x: Theme.scaled(38), y: bottom - Theme.scaled(29), width: changeWidth, height: Theme.scaled(17))
        bottom -= changeSpace
        waiting.isHidden = waitingLine == nil
        waiting.frame = NSRect(
            x: Theme.scaled(38), y: bottom - Theme.scaled(29), width: width - Theme.scaled(58),
            height: Theme.scaled(17))
        bottom -= waitingSpace

        transcript.frame = NSRect(x: 0, y: top, width: width, height: max(0, bottom - top))
        // The list and the suggestions need no line above the status line.
        dividers = showsList || suggestionsHeight > 0 ? [promptY, promptY + promptHeight] : [promptY, footerY]
        if listHeight > 0, suggestionsHeight > 0 { dividers.append(sessions.frame.maxY + Theme.scaled(4)) }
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
            change.color.setFill()
            let dot = Theme.scaled(8)
            NSBezierPath(ovalIn: NSRect(x: Theme.scaled(22), y: change.frame.midY - dot / 2, width: dot, height: dot))
                .fill()
        }
        if waitingLine != nil, !showsMenu {
            Theme.amber.setFill()
            let dot = Theme.scaled(8)
            NSBezierPath(ovalIn: NSRect(x: Theme.scaled(22), y: waiting.frame.midY - dot / 2, width: dot, height: dot))
                .fill()
        }
        // A line under the title only while the transcript is scrolled beneath it.
        if showsTranscript, !transcript.isAtTop, transcript.frame.height > 0 {
            NSRect(x: Self.margin, y: transcript.frame.minY - 1, width: bounds.width - Self.margin * 2, height: 1).fill()
        }
    }
}
