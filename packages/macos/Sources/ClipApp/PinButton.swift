// The title bar's pin: pinned, the window stays while the user works elsewhere.
import AppKit

/// Unpinned it is a quiet outline; pinned it is filled and says so.
final class PinButton: NSButton {
    private var handler: () -> Void = {}

    var isPinned = false {
        didSet {
            describe()
            needsDisplay = true
        }
    }

    var width: CGFloat { isPinned ? ceil(word.size().width) + Theme.scaled(30) : Theme.scaled(22) }

    private var word: NSAttributedString {
        NSAttributedString(
            string: "Pinned",
            attributes: [.font: Theme.font(11, .semibold), .foregroundColor: Theme.background])
    }

    convenience init(handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.handler = handler
        title = ""
        isBordered = false
        refusesFirstResponder = true
        target = self
        action = #selector(fire)
        describe()
    }

    @objc private func fire() { handler() }

    private func describe() {
        toolTip = isPinned ? "Unpin (⌘P)" : "Pin (⌘P): stay open when you click elsewhere"
        // VoiceOver reads the cell, not the control.
        cell?.setAccessibilityLabel(isPinned ? "Unpin" : "Pin")
    }

    override func draw(_ dirtyRect: NSRect) {
        if isPinned {
            Theme.amber.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
        }
        let style = NSImage.SymbolConfiguration(pointSize: Theme.scaled(11), weight: .semibold)
            .applying(.init(paletteColors: [isPinned ? Theme.background : Theme.dim]))
        if let symbol = NSImage(systemSymbolName: isPinned ? "pin.fill" : "pin", accessibilityDescription: nil)?
            .withSymbolConfiguration(style) {
            let size = symbol.size
            symbol.draw(
                in: NSRect(
                    x: isPinned ? Theme.scaled(8) : (bounds.width - size.width) / 2,
                    y: (bounds.height - size.height) / 2,
                    width: size.width, height: size.height),
                from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        }
        if isPinned { word.draw(at: NSPoint(x: Theme.scaled(22), y: (bounds.height - word.size().height) / 2)) }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}
