// The "press it now" check and the double Shift switch, in Setup and in Settings. macOS accepts a
// shortcut another app already takes, so only a press that arrives says the keys work.
import AppKit

@MainActor
final class ShortcutCheck: NSObject {
    /// How long a press may take before other apps are suggested.
    private static let patience: Duration = .seconds(6)

    let view = Views.column(spacing: 6)
    /// Lines came or went: the window fits itself again.
    var onResize: () -> Void = {}

    private let hotKey: HotKeyController
    private let keysLine = Views.wrapping(12, color: .labelColor, lines: 2)
    private let holdNote = Views.wrapping(11.5, color: .secondaryLabelColor, lines: 2)
    private let hint = Views.wrapping(11.5, color: .secondaryLabelColor, lines: 4)
    private let doubleLine = Views.wrapping(12, color: .labelColor, lines: 2)
    private let doubleNote = Views.wrapping(11.5, color: .secondaryLabelColor, lines: 3)
    private var toggle: NSButton!

    /// The shortcut that arrived, so that a changed one is checked again.
    private var keysArrived: String?
    private var doubleArrived = false
    /// The shortcut the window has waited for longer than a press takes.
    private var overdue: String?
    private var waiting: Task<Void, Never>?

    init(hotKey: HotKeyController, width: CGFloat) {
        self.hotKey = hotKey
        super.init()
        toggle = NSButton(
            checkboxWithTitle: "Also open with a double tap of Shift", target: self, action: #selector(toggled))
        toggle.font = .systemFont(ofSize: 12)
        holdNote.stringValue = "Tap to show or hide Clip. Hold to talk."
        doubleNote.stringValue = "Use the same Shift both times. It does nothing right after typing or clicking, "
            + "or while a JetBrains IDE is in front."
        for line in [keysLine, holdNote, hint] { Views.add(line, to: view, width: width) }
        view.addArrangedSubview(toggle)
        for line in [doubleLine, doubleNote] { Views.add(line, to: view, width: width) }
        view.setCustomSpacing(10, after: hint)
    }

    /// Forgets what arrived, for a fresh look.
    func reset() {
        keysArrived = nil
        doubleArrived = false
        overdue = nil
        refresh()
    }

    /// Takes the next presses for the check. Only while its window has the keyboard.
    func arm() {
        hotKey.intercept = { [weak self] way in self?.arrived(way) ?? false }
        overdue = nil
        refresh()
        waiting?.cancel()
        let keys = hotKey.shortcut.display
        guard keysArrived != keys, hotKey.status == .registered else { return }
        waiting = Task { [weak self] in
            try? await Task.sleep(for: Self.patience)
            guard let self, !Task.isCancelled else { return }
            self.overdue = keys
            self.refresh()
        }
    }

    func disarm() {
        hotKey.intercept = nil
        waiting?.cancel()
    }

    /// While new keys are recorded nothing opens Clip, and nothing is said to be missing.
    func pause() {
        waiting?.cancel()
        hotKey.intercept = { _ in true }
    }

    func refresh() {
        show(
            shortcut: hotKey.shortcut, status: hotKey.status, keysArrived: keysArrived == hotKey.shortcut.display,
            overdue: overdue == hotKey.shortcut.display, doubleShift: hotKey.doubleShift, doubleArrived: doubleArrived)
    }

    /// Draws one state. `--render-states` calls it with fixed values.
    func show(
        shortcut: Shortcut, status: HotKeyController.Status, keysArrived: Bool, overdue: Bool, doubleShift: Bool,
        doubleArrived: Bool
    ) {
        let keys = shortcut.display
        var advice: String?
        if case .failed(let reason) = status {
            keysLine.stringValue = "\(reason) Choose another one."
        } else if keysArrived {
            keysLine.stringValue = "✓ \(keys) reached Clip."
        } else {
            keysLine.stringValue = "Press \(keys) now to check it."
            if overdue {
                advice = "Nothing arrived? Another app may have \(keys), often ChatGPT or Raycast. Change its "
                    + "shortcut, choose another one for Clip\(doubleShift ? "" : ", or use double Shift")."
            }
        }
        hint.stringValue = advice ?? ""
        hint.isHidden = advice == nil
        toggle.state = doubleShift ? .on : .off
        doubleLine.stringValue = doubleArrived ? "✓ Double Shift reached Clip." : "Tap Shift twice to check it."
        doubleLine.isHidden = !doubleShift
        doubleNote.isHidden = !doubleShift
        onResize()
    }

    /// The first press of each way answers the check; later ones open the window as usual.
    private func arrived(_ way: Summon) -> Bool {
        switch way {
        case .shortcut:
            guard keysArrived != hotKey.shortcut.display else { return false }
            keysArrived = hotKey.shortcut.display
            waiting?.cancel()
            overdue = nil
        case .doubleShift:
            guard !doubleArrived else { return false }
            doubleArrived = true
        }
        refresh()
        return true
    }

    @objc private func toggled() {
        hotKey.setDoubleShift(toggle.state == .on)
        doubleArrived = false
        refresh()
    }
}
