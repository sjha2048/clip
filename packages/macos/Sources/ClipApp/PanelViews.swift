// AppKit view building blocks for the floating panel.
import AppKit

/// Borderless non-activating panel: takes keyboard focus without activating Clip,
/// so the originating app stays frontmost.
final class ClipPanel: NSPanel {
    var passEscapeToContent: Bool = false
    var onEscape: () -> Void = {}
    var onClose: (() -> Void)?
    var onToggleDetails: () -> Void = {}
    var onToggleRail: () -> Void = {}
    var onToggleWorkspace: () -> Void = {}
    var onCopy: (() -> Bool)?
    var onPaste: (() -> Bool)?
    /// Sees key equivalents first; true means handled.
    var onCommand: ((NSEvent) -> Bool)?

    init(width: CGFloat) {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: width, height: 120),
            styleMask: [.borderless, .resizable, .nonactivatingPanel], backing: .buffered, defer: false)
        minSize = NSSize(width: 520, height: 110)
        isFloatingPanel = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        isMovableByWindowBackground = true
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        appearance = NSAppearance(named: .darkAqua)
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        guard !passEscapeToContent else { return }
        onEscape()
    }

    /// Escape closes the panel in Compact mode; in ADE Overlay mode it passes straight through to xterm.js.
    override func sendEvent(_ event: NSEvent) {
        if !passEscapeToContent,
           event.type == .keyDown,
           event.keyCode == 53,
           (firstResponder as? NSTextView)?.hasMarkedText() != true {
            onEscape()
            return
        }
        super.sendEvent(event)
    }

    /// An accessory app has no Edit menu, so route overlay and editing keys here.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if onCommand?(event) == true { return true }
        let flags = event.modifierFlags.intersection([.command, .shift, .option, .control])
        if flags == .command, let key = event.charactersIgnoringModifiers?.lowercased() {
            switch key {
            case "w":
                onClose?()
                return true
            case "\\":
                onToggleRail()
                return true
            case "d":
                onToggleDetails()
                return true
            case "e":
                onToggleWorkspace()
                return true
            case "c" where passEscapeToContent:
                if onCopy?() == true { return true }
            case "v" where passEscapeToContent:
                if onPaste?() == true { return true }
            default:
                break
            }
        }
        if super.performKeyEquivalent(with: event) { return true }
        guard let key = event.charactersIgnoringModifiers?.lowercased(), let responder = firstResponder else {
            return false
        }
        if flags == .command {
            switch key {
            case "x": return responder.tryToPerform(#selector(NSText.cut(_:)), with: nil)
            case "c": return responder.tryToPerform(#selector(NSText.copy(_:)), with: nil)
            case "v": return responder.tryToPerform(#selector(NSText.paste(_:)), with: nil)
            case "a": return responder.tryToPerform(#selector(NSText.selectAll(_:)), with: nil)
            case "z":
                responder.undoManager?.undo()
                return true
            default: return false
            }
        }
        if flags == [.command, .shift], key == "z" {
            responder.undoManager?.redo()
            return true
        }
        return false
    }
}

final class PromptTextView: NSTextView {
    var placeholder = "Ask anything…" {
        didSet { needsDisplay = true }
    }
    var placeholderColor = Palette.placeholder

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty else { return }
        let origin = NSPoint(
            x: textContainerInset.width + (textContainer?.lineFragmentPadding ?? 0), y: textContainerInset.height)
        placeholder.draw(
            at: origin,
            withAttributes: [
                .font: font ?? .systemFont(ofSize: 20),
                .foregroundColor: placeholderColor,
            ])
    }

    override func didChangeText() {
        super.didChangeText()
        needsDisplay = true
    }
}

/// Explicit high-contrast colors for the black frosted glass surface.
enum Palette {
    static let primary = NSColor(white: 0.96, alpha: 1)
    static let secondary = NSColor.white.withAlphaComponent(0.62)
    static let placeholder = NSColor.white.withAlphaComponent(0.42)
    static let divider = NSColor.white.withAlphaComponent(0.12)
    static let buttonText = NSColor.black
}

/// Sharp-cornered black frosted glass panel backed by NSVisualEffectView + smoked dark scrim.
final class FrostedPanelView: NSView {
    let body = NSView()

    init() {
        super.init(frame: .zero)
        appearance = NSAppearance(named: .darkAqua)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        layer?.cornerRadius = 0
        layer?.masksToBounds = true

        let effect = NSVisualEffectView()
        effect.appearance = NSAppearance(named: .darkAqua)
        effect.material = .fullScreenUI
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 0
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 1
        effect.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        effect.translatesAutoresizingMaskIntoConstraints = false
        addSubview(effect)

        let scrim = NSView()
        scrim.wantsLayer = true
        scrim.layer?.backgroundColor = NSColor(white: 0.02, alpha: 0.34).cgColor
        scrim.translatesAutoresizingMaskIntoConstraints = false
        effect.addSubview(scrim)

        body.translatesAutoresizingMaskIntoConstraints = false
        effect.addSubview(body)

        NSLayoutConstraint.activate([
            effect.topAnchor.constraint(equalTo: topAnchor),
            effect.bottomAnchor.constraint(equalTo: bottomAnchor),
            effect.leadingAnchor.constraint(equalTo: leadingAnchor),
            effect.trailingAnchor.constraint(equalTo: trailingAnchor),
            scrim.topAnchor.constraint(equalTo: effect.topAnchor),
            scrim.bottomAnchor.constraint(equalTo: effect.bottomAnchor),
            scrim.leadingAnchor.constraint(equalTo: effect.leadingAnchor),
            scrim.trailingAnchor.constraint(equalTo: effect.trailingAnchor),
            body.topAnchor.constraint(equalTo: effect.topAnchor),
            body.bottomAnchor.constraint(equalTo: effect.bottomAnchor),
            body.leadingAnchor.constraint(equalTo: effect.leadingAnchor),
            body.trailingAnchor.constraint(equalTo: effect.trailingAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

/// Button that runs a closure; keeps the values it was built with (e.g. a request's ids).
final class ActionButton: NSButton {
    private var handler: () -> Void = {}
    private var isQuiet = false
    private var quietColor: NSColor?
    private var isHovered = false
    private let surfaceGradient = CAGradientLayer()
    private let bottomEdge = CALayer()

    convenience init(_ title: String, handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.title = title
        self.handler = handler
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 0
        layer?.masksToBounds = false
        surfaceGradient.cornerRadius = 0
        surfaceGradient.startPoint = CGPoint(x: 0.5, y: 0.0)
        surfaceGradient.endPoint = CGPoint(x: 0.5, y: 1.0)
        surfaceGradient.locations = [0.0, 0.55, 1.0]
        layer?.insertSublayer(surfaceGradient, at: 0)
        layer?.insertSublayer(bottomEdge, at: 1)
        font = .systemFont(ofSize: 12.5, weight: .semibold)
        target = self
        action = #selector(fire)
        updateStyle()
    }

    @objc private func fire() { handler() }

    /// The one action a state is asking for.
    var isPrimary = false {
        didSet { updateStyle() }
    }

    /// Highlighted toggle state for quiet header controls (Pin, Dock, Agents).
    var isToggled = false {
        didSet { updateStyle() }
    }

    /// A quieter control for secondary actions (Details, Hide details, What will be shared).
    func makeQuiet(_ color: NSColor) {
        isQuiet = true
        quietColor = color
        isBordered = false
        font = .systemFont(ofSize: 12.5, weight: .medium)
        updateStyle()
    }

    override var title: String {
        didSet { updateStyle() }
    }

    override var isHighlighted: Bool {
        didSet { updateStyle() }
    }

    override var isEnabled: Bool {
        didSet { updateStyle() }
    }

    override var intrinsicContentSize: NSSize {
        let base = super.intrinsicContentSize
        if isQuiet { return NSSize(width: base.width + 12, height: 26) }
        return NSSize(width: max(base.width + 24, 64), height: 28)
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        surfaceGradient.frame = bounds
        bottomEdge.frame = CGRect(x: 0, y: bounds.height - 2, width: bounds.width, height: 2)
        CATransaction.commit()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(
            rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateStyle()
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        updateStyle()
    }

    private func updateStyle() {
        alphaValue = isEnabled ? 1.0 : 0.45
        if isQuiet {
            surfaceGradient.isHidden = true
            bottomEdge.isHidden = true
            layer?.shadowOpacity = 0
            let fillAlpha: CGFloat = isHighlighted ? 0.18 : (isToggled ? 0.15 : (isHovered ? 0.08 : 0))
            layer?.backgroundColor = fillAlpha > 0
                ? NSColor.white.withAlphaComponent(fillAlpha).cgColor
                : NSColor.clear.cgColor
            layer?.borderWidth = isToggled ? 1 : 0
            layer?.borderColor = NSColor.white.withAlphaComponent(0.28).cgColor
            let color = (isHovered || isToggled) ? Palette.primary : (quietColor ?? Palette.secondary)
            let style = NSMutableParagraphStyle()
            style.alignment = .center
            attributedTitle = NSAttributedString(
                string: title,
                attributes: [
                    .font: font ?? .systemFont(ofSize: 12.5, weight: .medium),
                    .foregroundColor: color,
                    .paragraphStyle: style,
                ])
            return
        }

        surfaceGradient.isHidden = false
        bottomEdge.isHidden = isHighlighted
        layer?.backgroundColor = NSColor.clear.cgColor
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if isHighlighted {
            surfaceGradient.colors = [
                NSColor(white: 0.84, alpha: 1).cgColor,
                NSColor(white: 0.87, alpha: 1).cgColor,
                NSColor(white: 0.89, alpha: 1).cgColor,
            ]
        } else if isHovered {
            surfaceGradient.colors = [
                NSColor(white: 1.00, alpha: 1).cgColor,
                NSColor(white: 0.99, alpha: 1).cgColor,
                NSColor(white: 0.94, alpha: 1).cgColor,
            ]
            bottomEdge.backgroundColor = NSColor(white: 0.78, alpha: 1).cgColor
        } else if isPrimary {
            surfaceGradient.colors = [
                NSColor(white: 1.00, alpha: 1).cgColor,
                NSColor(white: 0.97, alpha: 1).cgColor,
                NSColor(white: 0.91, alpha: 1).cgColor,
            ]
            bottomEdge.backgroundColor = NSColor(white: 0.72, alpha: 1).cgColor
        } else {
            surfaceGradient.colors = [
                NSColor(white: 0.96, alpha: 1).cgColor,
                NSColor(white: 0.93, alpha: 1).cgColor,
                NSColor(white: 0.87, alpha: 1).cgColor,
            ]
            bottomEdge.backgroundColor = NSColor(white: 0.68, alpha: 1).cgColor
        }
        CATransaction.commit()

        layer?.borderWidth = 1
        layer?.borderColor = NSColor.white.withAlphaComponent(isHighlighted ? 0.5 : 0.95).cgColor
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = isHighlighted ? 0.15 : 0.50
        layer?.shadowRadius = isHighlighted ? 1.0 : 3.0
        layer?.shadowOffset = CGSize(width: 0, height: isHighlighted ? 0 : -1.5)

        let style = NSMutableParagraphStyle()
        style.alignment = .center
        attributedTitle = NSAttributedString(
            string: title,
            attributes: [
                .font: font ?? .systemFont(ofSize: 12.5, weight: .semibold),
                .foregroundColor: Palette.buttonText,
                .paragraphStyle: style,
            ])
    }
}

private final class FlippedClipView: NSClipView {
    override var isFlipped: Bool { true }
}

/// Shows a stack at its natural height up to `maxHeight`, then scrolls, so nothing is left out.
final class FittedScrollView: NSScrollView {
    private var height: NSLayoutConstraint!
    private let maxHeight: CGFloat

    init(_ content: NSStackView, maxHeight: CGFloat) {
        self.maxHeight = maxHeight
        super.init(frame: .zero)
        let clip = FlippedClipView()
        clip.drawsBackground = false
        contentView = clip
        content.translatesAutoresizingMaskIntoConstraints = false
        documentView = content
        drawsBackground = false
        hasVerticalScroller = true
        autohidesScrollers = true
        height = heightAnchor.constraint(equalToConstant: 0)
        NSLayoutConstraint.activate([
            height,
            content.topAnchor.constraint(equalTo: clip.topAnchor),
            content.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// Call after the content changes.
    func fit() {
        guard let documentView else { return }
        documentView.layoutSubtreeIfNeeded()
        height.constant = min(documentView.fittingSize.height, maxHeight)
    }
}

/// Read-only scrolling text, sized to its content up to `maxHeight`.
final class TextBlock: NSScrollView {
    private let view = NSTextView(frame: NSRect(x: 0, y: 0, width: 600, height: 100))
    private var height: NSLayoutConstraint!

    init(width: CGFloat, maxHeight: CGFloat) {
        self.width = width
        self.maxHeight = maxHeight
        super.init(frame: .zero)
        view.isEditable = false
        view.drawsBackground = false
        view.textContainer?.lineFragmentPadding = 0
        view.textContainerInset = NSSize(width: 0, height: 2)
        view.isVerticallyResizable = true
        view.autoresizingMask = .width
        view.frame = NSRect(x: 0, y: 0, width: width, height: maxHeight)
        documentView = view
        drawsBackground = false
        hasVerticalScroller = true
        autohidesScrollers = true
        height = heightAnchor.constraint(equalToConstant: maxHeight)
        height.isActive = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private let width: CGFloat
    private let maxHeight: CGFloat

    var text: String {
        get { view.string }
        set {
            attributed = NSAttributedString(
                string: newValue,
                attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .regular), .foregroundColor: Palette.primary])
        }
    }

    var attributed: NSAttributedString {
        get { view.attributedString() }
        set {
            view.textStorage?.setAttributedString(newValue)
            let bounds = newValue.boundingRect(
                with: NSSize(width: width, height: .greatestFiniteMagnitude), options: .usesLineFragmentOrigin)
            height.constant = min(ceil(bounds.height) + 6, maxHeight)
        }
    }

    func scrollToEnd() { view.scrollToEndOfDocument(nil) }
}

/// A text field that runs a closure on Return.
final class ActionField: NSTextField {
    var onReturn: () -> Void = {}

    convenience init(placeholder: String) {
        self.init(frame: .zero)
        placeholderString = placeholder
        target = self
        action = #selector(fire)
        cell?.sendsActionOnEndEditing = false
    }

    @objc private func fire() { onReturn() }
}

/// A selectable suggestion / clarification row.
final class OptionRow: NSBox {
    private let label = NSTextField(labelWithString: "")
    var onClick: () -> Void = {}

    var text: String {
        get { label.stringValue }
        set {
            label.stringValue = newValue
            setAccessibilityLabel(newValue)
        }
    }

    private var isHovered = false

    var isSelected = false {
        didSet {
            setAccessibilitySelected(isSelected)
            updateFill()
        }
    }

    init() {
        super.init(frame: .zero)
        boxType = .custom
        borderWidth = 1
        cornerRadius = 0
        fillColor = NSColor.white.withAlphaComponent(0.05)
        borderColor = NSColor.white.withAlphaComponent(0.10)
        contentViewMargins = .zero
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        contentView?.addSubview(label)
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 32),
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func updateFill() {
        fillColor = isSelected ? NSColor.white.withAlphaComponent(0.14)
            : (isHovered ? NSColor.white.withAlphaComponent(0.09) : NSColor.white.withAlphaComponent(0.05))
        borderColor = isSelected ? NSColor.white.withAlphaComponent(0.28)
            : (isHovered ? NSColor.white.withAlphaComponent(0.18) : NSColor.white.withAlphaComponent(0.10))
        label.textColor = Palette.primary
    }

    /// The pointer highlights a row so it reads as something to click.
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(
            rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateFill()
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        updateFill()
    }

    override func mouseDown(with event: NSEvent) { onClick() }
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override func accessibilityPerformPress() -> Bool {
        onClick()
        return true
    }
}

@MainActor
enum Views {
    static func label(_ size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor = Palette.primary) -> NSTextField {
        let label = NSTextField(labelWithString: "")
        label.font = .systemFont(ofSize: size, weight: weight)
        label.textColor = color
        label.lineBreakMode = .byTruncatingTail
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return label
    }

    static func wrapping(_ size: CGFloat, color: NSColor, lines: Int, weight: NSFont.Weight = .regular) -> NSTextField {
        let label = NSTextField(wrappingLabelWithString: "")
        label.font = .systemFont(ofSize: size, weight: weight)
        label.textColor = color
        label.maximumNumberOfLines = lines
        label.cell?.truncatesLastVisibleLine = true
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return label
    }

    static func row(_ views: [NSView], spacing: CGFloat = 8) -> NSStackView {
        let stack = NSStackView(views: views)
        stack.orientation = .horizontal
        stack.spacing = spacing
        stack.alignment = .centerY
        return stack
    }

    static func column(spacing: CGFloat) -> NSStackView {
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = spacing
        return stack
    }

    /// Horizontal inset shared by every section, matching the text inside option rows and the prompt.
    static let gutter: CGFloat = 8

    /// A column aligned on the shared text edge.
    static func section(spacing: CGFloat = 8) -> NSStackView {
        let stack = column(spacing: spacing)
        stack.edgeInsets = NSEdgeInsets(top: 0, left: gutter, bottom: 0, right: gutter)
        return stack
    }

    static func hairline(to column: NSStackView, width: CGFloat) {
        let line = NSBox()
        line.boxType = .custom
        line.borderWidth = 0
        line.fillColor = Palette.divider
        line.heightAnchor.constraint(equalToConstant: 1).isActive = true
        add(line, to: column, width: width)
    }

    static func spacer() -> NSView {
        let view = NSView()
        view.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        view.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        return view
    }

    static func add(_ view: NSView, to column: NSStackView, width: CGFloat) {
        column.addArrangedSubview(view)
        view.widthAnchor.constraint(equalToConstant: width).isActive = true
    }
}
