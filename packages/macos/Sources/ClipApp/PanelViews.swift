// The floating panel, its prompt field, and the controls Settings is built from.
import AppKit

/// Borderless non-activating panel: takes keyboard focus without activating Clip,
/// so the originating app stays frontmost.
final class ClipPanel: NSPanel {
    var onEscape: () -> Void = {}
    var onClose: () -> Void = {}
    /// Sees key equivalents first; true means handled.
    var onCommand: (NSEvent) -> Bool = { _ in false }

    init(width: CGFloat) {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: width, height: Theme.scaled(136)),
            styleMask: [.borderless, .resizable, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        isMovableByWindowBackground = true
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        applyStyle()
    }

    /// Applies the chosen appearance and the minimum height that fits the text size.
    func applyStyle() {
        appearance = Theme.appearance.nsAppearance
        minSize = NSSize(width: 520, height: Theme.scaled(136))
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) { onEscape() }

    /// Keys that went down while this window had the keyboard.
    private var keysDown: Set<UInt16> = []

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown {
            if !event.isARepeat {
                keysDown.insert(event.keyCode)
            } else if !keysDown.contains(event.keyCode) {
                // The shortcut's key, still held after ⌥ went up, repeats here without ever going down.
                return
            }
        } else if event.type == .keyUp {
            keysDown.remove(event.keyCode)
        }
        if event.type == .keyDown, event.keyCode == 53, (firstResponder as? NSTextView)?.hasMarkedText() != true {
            onEscape()
            return
        }
        super.sendEvent(event)
    }

    /// A key let go elsewhere is never reported here.
    override func resignKey() {
        keysDown = []
        super.resignKey()
    }

    /// An accessory app has no Edit menu, so route window and editing keys here.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if onCommand(event) { return true }
        let flags = event.modifierFlags.intersection([.command, .shift, .option, .control])
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
            onClose()
            return true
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
        didSet {
            needsDisplay = true
            setAccessibilityPlaceholderValue(placeholder)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty else { return }
        let origin = NSPoint(
            x: textContainerInset.width + (textContainer?.lineFragmentPadding ?? 0), y: textContainerInset.height)
        placeholder.draw(
            at: origin,
            withAttributes: [
                .font: font ?? .systemFont(ofSize: 20),
                .foregroundColor: Theme.dim,
            ])
    }

    override func didChangeText() {
        super.didChangeText()
        needsDisplay = true
    }
}

/// Button that runs a closure.
final class ActionButton: NSButton {
    private var handler: () -> Void = {}
    private var isHovered = false
    private let surfaceGradient = CAGradientLayer()
    private let bottomEdge = CALayer()

    convenience init(_ title: String, handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.title = title
        self.handler = handler
        isBordered = false
        wantsLayer = true
        surfaceGradient.locations = [0.0, 0.55, 1.0]
        layer?.insertSublayer(surfaceGradient, at: 0)
        layer?.insertSublayer(bottomEdge, at: 1)
        font = .systemFont(ofSize: 12.5, weight: .semibold)
        target = self
        action = #selector(fire)
        updateStyle()
    }

    @objc private func fire() { handler() }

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
                .foregroundColor: NSColor.black,
                .paragraphStyle: style,
            ])
    }
}

@MainActor
enum Views {
    static func label(_ size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor = .labelColor) -> NSTextField {
        let label = NSTextField(labelWithString: "")
        label.font = .systemFont(ofSize: size, weight: weight)
        label.textColor = color
        label.lineBreakMode = .byTruncatingTail
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return label
    }

    static func wrapping(_ size: CGFloat, color: NSColor, lines: Int) -> NSTextField {
        let label = NSTextField(wrappingLabelWithString: "")
        label.font = .systemFont(ofSize: size)
        label.textColor = color
        label.maximumNumberOfLines = lines
        label.cell?.truncatesLastVisibleLine = true
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return label
    }

    static func row(_ views: [NSView]) -> NSStackView {
        let stack = NSStackView(views: views)
        stack.orientation = .horizontal
        stack.spacing = 8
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

    static func add(_ view: NSView, to column: NSStackView, width: CGFloat) {
        column.addArrangedSubview(view)
        view.widthAnchor.constraint(equalToConstant: width).isActive = true
    }
}
