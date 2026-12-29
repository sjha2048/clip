// The cards that decide what runs and what leaves the Mac: a command waiting to be allowed, and
// something drafted to be posted or pushed. Nothing on them is accepted by a key.
import AppKit

/// "Run this command?", with a field to say what to do instead. Return in it rejects and sends.
final class ApprovalCard: OptionsCard, NSTextFieldDelegate {
    private let field = inputField()
    private var send: OptionButton!
    private var box = NSRect.zero
    private let onType: (String) -> Void
    private let onInstead: (String) -> Void

    init(
        _ request: ConversationRequest, numbered: Bool, typed: String, onPick: @escaping (Int) -> Void,
        onType: @escaping (String) -> Void, onInstead: @escaping (String) -> Void
    ) {
        self.onType = onType
        self.onInstead = onInstead
        let command = request.command.flatMap { $0.isEmpty ? nil : $0 }
        super.init(
            heading: command == nil ? "Allow this?" : "Run this command?", detail: command ?? request.title,
            note: request.reason, options: (request.options ?? []).map(\.name), numbered: numbered, stacked: false,
            onPick: onPick)
        styleField()
        field.cell?.setAccessibilityLabel("Say what to do instead")
        field.delegate = self
        send = OptionButton(key: "⏎", title: "Reject and send") { [weak self] in self?.submit() }
        addSubview(field)
        addSubview(send)
        self.typed = typed
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// Goes on typing where the text ends.
    func focusField() {
        window?.makeFirstResponder(field)
        // Focusing a field selects its text, and the next key would replace it.
        (window?.firstResponder as? NSTextView)?.setSelectedRange(
            NSRange(location: (field.stringValue as NSString).length, length: 0))
    }

    private func styleField() {
        field.font = Theme.code
        field.textColor = Theme.text
        field.placeholderAttributedString = NSAttributedString(
            string: "Or say what to do instead…", attributes: [.font: Theme.code, .foregroundColor: Theme.dim])
    }

    override func restyle() {
        super.restyle()
        styleField()
        send.restyle()
    }

    var typed: String {
        get { field.stringValue }
        set {
            field.stringValue = newValue
            send.isHidden = newValue.isBlank
        }
    }

    override var isAnswered: Bool {
        didSet { field.isEditable = !isAnswered }
    }

    override func arrange(width: CGFloat) -> CGFloat {
        let y = super.arrange(width: width)
        let space = send.isHidden ? 0 : send.frame.width + Theme.scaled(8)
        box = NSRect(
            x: Self.padding + 0.5, y: y + 0.5, width: width - Self.padding * 2 - space - 1, height: Theme.scaled(28) - 1)
        field.frame = NSRect(
            x: Self.padding + Theme.scaled(8), y: y + Theme.scaled(5), width: box.width - Theme.scaled(15),
            height: Theme.scaled(18))
        send.frame.origin = NSPoint(
            x: width - Self.padding - send.frame.width + Theme.scaled(4), y: y + Theme.scaled(2))
        needsDisplay = true
        return y + Theme.scaled(38)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        drawInputBox(box)
    }

    func controlTextDidChange(_ notification: Notification) {
        onType(field.stringValue)
        if send.isHidden != field.stringValue.isBlank {
            send.isHidden.toggle()
            _ = arrange(width: bounds.width)
        }
    }

    /// Return is always taken here: it must not reach anything that could allow the command.
    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
        submit()
        return true
    }

    private func submit() {
        let text = field.stringValue.trimmed
        if !isAnswered, !text.isEmpty { onInstead(text) }
    }
}

/// A reply or comment to post, whose text the user may change, or a commit to push with what git says
/// it sends. Sent only by a click.
final class DraftCard: CardView, NSTextViewDelegate {
    private let heading = label(Theme.small, Theme.dim, lines: 0)
    private let detail = label(Theme.body, Theme.text, lines: 0)
    private let stats = label(Theme.small, Theme.dim)
    private let scroll = NSScrollView()
    private let textView = NSTextView(frame: NSRect(x: 0, y: 0, width: 600, height: 18))
    private let state = label(Theme.small, Theme.dim, lines: 0)
    private let note = label(Theme.small, Theme.dim, lines: 0)
    private var accept: OptionButton!
    private var discard: OptionButton!
    private var showDiff: OptionButton!
    private var hideDiff: OptionButton!
    private let undo = UndoManager()
    private var box = NSRect.zero
    private let isPush: Bool
    let isEditable: Bool
    private var push: PushPreview?
    private var diffShown = false

    /// The most the text may take before it scrolls on its own.
    var textLimit: CGFloat = 240
    /// What the text takes now, as `textLimit` counts it.
    var boxHeight: CGFloat { box == .zero ? 0 : box.height + 1 }
    /// The card's height changed.
    var onResize: () -> Void = {}
    var onEdit: (String) -> Void = { _ in }
    var onEndEditing: () -> Void = {}

    var text: String { textView.string }

    init(_ request: ConversationRequest, text: String, onAccept: @escaping () -> Void, onDiscard: @escaping () -> Void) {
        isPush = request.action == "Push"
        isEditable = !isPush && request.editable == true
        super.init(frame: .zero)
        accept = OptionButton(key: nil, title: request.action ?? "Send", handler: onAccept)
        discard = OptionButton(key: nil, title: "Discard", handler: onDiscard)
        showDiff = OptionButton(key: nil, title: "Show diff") { [weak self] in self?.toggleDiff() }
        hideDiff = OptionButton(key: nil, title: "Hide diff") { [weak self] in self?.toggleDiff() }

        textView.drawsBackground = false
        textView.isRichText = false
        textView.isEditable = isEditable
        textView.isSelectable = true
        textView.allowsUndo = true
        // What is posted is what was typed.
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.isAutomaticSpellingCorrectionEnabled = false
        styleText()
        textView.textContainerInset = .zero
        textView.textContainer?.lineFragmentPadding = 0
        textView.textContainer?.widthTracksTextView = true
        textView.isVerticallyResizable = true
        textView.delegate = self
        textView.setAccessibilityLabel(isPush ? "What the push sends" : "Text to post")
        scroll.documentView = textView
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true

        detail.isSelectable = true
        for view: NSView in [heading, detail, stats, showDiff, hideDiff, scroll, state, note, accept, discard] {
            addSubview(view)
        }
        if !isPush { textView.string = text }
        show(request, text: text)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func styleText() {
        textView.font = Theme.body
        textView.textColor = Theme.text
        textView.insertionPointColor = Theme.text
    }

    override func restyle() {
        for field in [heading, stats, state, note] {
            field.font = Theme.small
            field.textColor = Theme.dim
        }
        detail.font = Theme.body
        detail.textColor = Theme.text
        for button: OptionButton in [accept, discard, showDiff, hideDiff] { button.restyle() }
        if isPush { renderPush() } else { styleText() }
        update()
        needsDisplay = true
    }

    /// What the daemon says now. `text` is what the field should hold, which may be the user's.
    func show(_ request: ConversationRequest, text: String) {
        heading.stringValue = request.title ?? "Send this?"
        note.stringValue = request.note ?? ""
        if isPush {
            detail.stringValue = request.text ?? ""
            if request.push != push {
                push = request.push
                renderPush()
            }
        } else if textView.string != text {
            textView.string = text
        }
        update()
    }

    func toggleDiff() {
        diffShown.toggle()
        renderPush()
        update()
        textView.scroll(.zero)
        onResize()
    }

    override var isAnswered: Bool {
        didSet {
            textView.isEditable = isEditable && !isAnswered
            update()
        }
    }

    /// Which parts show, and whether the answer that sends can be clicked.
    private func update() {
        let changes = push?.changes
        detail.isHidden = !isPush
        stats.isHidden = changes == nil
        let hasDiff = changes?.diff.isEmpty == false
        showDiff.isHidden = !hasDiff || diffShown
        hideDiff.isHidden = !hasDiff || !diffShown
        scroll.isHidden = isPush && textView.string.isEmpty
        if let changes {
            let text = NSMutableAttributedString()
            func add(_ string: String, _ color: NSColor) {
                text.append(NSAttributedString(string: string, attributes: [.font: Theme.small, .foregroundColor: color]))
            }
            add("\(changes.files) \(changes.files == 1 ? "file" : "files") changed  ", Theme.dim)
            add("+\(changes.added) ", Theme.green)
            add("−\(changes.removed)", Theme.red)
            stats.attributedStringValue = text
        }

        let blank = isEditable && textView.string.isBlank
        state.textColor = Theme.dim
        if blank {
            state.stringValue = "An empty text can't be posted."
        } else if !isPush {
            state.stringValue = ""
        } else if let push {
            state.stringValue = push.blocked ?? push.problem ?? ""
            if push.blocked != nil { state.textColor = Theme.red }
        } else {
            state.stringValue = "Reading the commits…"
        }
        accept.isHidden = push?.blocked != nil
        accept.isEnabled = !isAnswered && !blank && !(isPush && push == nil)
        accept.alphaValue = accept.isEnabled ? 1 : 0.4
    }

    /// The commits the push sends, or its diff.
    private func renderPush() {
        let out = NSMutableAttributedString()
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = diffShown ? .byCharWrapping : .byTruncatingTail
        func add(_ line: String, _ color: NSColor, _ fill: NSColor? = nil) {
            var attributes: [NSAttributedString.Key: Any] = [
                .font: Theme.small, .foregroundColor: color, .paragraphStyle: style,
            ]
            attributes[.backgroundColor] = fill
            // A line's break is drawn as that line, so that its fill reaches the edge.
            if out.length > 0 {
                out.append(NSAttributedString(
                    string: "\n", attributes: out.attributes(at: out.length - 1, effectiveRange: nil)))
            }
            out.append(NSAttributedString(string: line, attributes: attributes))
        }
        if let changes = push?.changes {
            if diffShown {
                var inHunk = false
                for line in changes.diff.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) {
                    if line.hasPrefix("diff --git ") {
                        inHunk = false
                        add(line, Theme.text)
                    } else if line.hasPrefix("@@") {
                        inHunk = true
                        add(line, Theme.link)
                    } else if inHunk, line.hasPrefix("+") {
                        add(line, Theme.addText, Theme.addFill)
                    } else if inHunk, line.hasPrefix("-") {
                        add(line, Theme.removeText, Theme.removeFill)
                    } else {
                        add(line, Theme.dim)
                    }
                }
                if changes.diffCut == true { add("The rest of the diff is not shown.", Theme.yellow) }
            } else {
                for subject in changes.commits { add("• \(subject)", Theme.text) }
                let more = changes.commitCount - changes.commits.count
                if more > 0 { add("and \(more) more", Theme.dim) }
                if changes.commitCount == 0 { add("No new commits.", Theme.dim) }
            }
        }
        textView.textStorage?.setAttributedString(out)
    }

    private func textHeight(width: CGFloat) -> CGFloat {
        textView.setFrameSize(NSSize(width: width, height: textView.frame.height))
        let manager = textView.layoutManager!
        manager.ensureLayout(for: textView.textContainer!)
        return ceil(manager.usedRect(for: textView.textContainer!).height)
    }

    override func arrange(width: CGFloat) -> CGFloat {
        let inner = width - Self.padding * 2
        let x = Self.padding - 2
        var y = Theme.scaled(13)
        func place(_ field: NSTextField, gap: CGFloat) {
            let gap = Theme.scaled(gap)
            let fieldHeight = height(of: field, width: inner + 4)
            field.frame = NSRect(x: x, y: y + gap, width: inner + 4, height: fieldHeight)
            y += fieldHeight + gap
        }
        place(heading, gap: 0)
        if isPush { place(detail, gap: 6) }
        if !stats.isHidden {
            let statsWidth = ceil(stats.attributedStringValue.size().width) + 4
            stats.frame = NSRect(x: x, y: y + Theme.scaled(8), width: statsWidth, height: Theme.scaled(16))
            showDiff.frame.origin = NSPoint(x: x + statsWidth + Theme.scaled(8), y: y + Theme.scaled(4))
            hideDiff.frame.origin = showDiff.frame.origin
            y += Theme.scaled(28)
        }
        box = .zero
        if !scroll.isHidden {
            y += Theme.scaled(8)
            let side = Theme.scaled(8)
            let edge = Theme.scaled(6)
            let limit = max(textLimit - edge * 2, Theme.scaled(36))
            // Measuring at another width moves text that is scrolled to its end.
            let scrolled = scroll.contentView.bounds.origin.y
            let cut = textHeight(width: inner - side * 2) > limit
            // Text that does not fit must not look complete: its scroller stays visible.
            scroll.scrollerStyle = cut ? .legacy : .overlay
            scroll.autohidesScrollers = !cut
            let frameWidth = inner - side - (cut ? 2 : side)
            let textWidth = NSScrollView.contentSize(
                forFrameSize: NSSize(width: frameWidth, height: limit), horizontalScrollerClass: nil,
                verticalScrollerClass: cut ? NSScroller.self : nil, borderType: .noBorder, controlSize: .regular,
                scrollerStyle: scroll.scrollerStyle).width
            let full = textHeight(width: textWidth)
            let visible = min(full, limit)
            scroll.frame = NSRect(x: Self.padding + side, y: y + edge, width: frameWidth, height: visible)
            textView.setFrameSize(NSSize(width: textWidth, height: max(full, visible)))
            scroll.tile()
            scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, min(scrolled, full - visible))))
            scroll.reflectScrolledClipView(scroll.contentView)
            box = NSRect(x: Self.padding + 0.5, y: y + 0.5, width: inner - 1, height: visible + edge * 2 - 1)
            y += visible + edge * 2
        }
        if !state.stringValue.isEmpty { place(state, gap: 6) }
        state.isHidden = state.stringValue.isEmpty
        note.isHidden = note.stringValue.isEmpty
        if !note.isHidden { place(note, gap: 4) }
        y += Theme.scaled(9)
        var left = Self.padding - Theme.scaled(4)
        for button: OptionButton in [accept, discard] where !button.isHidden {
            button.frame.origin = NSPoint(x: left, y: y)
            left += button.frame.width + Theme.scaled(20)
        }
        needsDisplay = true
        return y + Theme.scaled(32)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if box != .zero { drawInputBox(box) }
    }

    func textDidChange(_ notification: Notification) {
        onEdit(textView.string)
        update()
        onResize()
    }

    func textDidEndEditing(_ notification: Notification) { onEndEditing() }

    func undoManager(for view: NSTextView) -> UndoManager? { undo }
}
