// A double tap of Shift as a way to open the window. Only modifier changes are watched: watching
// keys would need the Input Monitoring permission.
import AppKit
import Carbon

/// Finds two short, clean taps of one Shift key in the changes of the modifier keys. A letter or a
/// click between them is invisible here: `isClean` rules that out afterwards.
struct DoubleShiftDetector {
    enum Side { case left, right }

    static let longestTap: TimeInterval = 0.25
    static let longestGap: TimeInterval = 0.3
    /// Without a permission, macOS tells when a key was last pressed only to the half second, rounded
    /// down, and up to that much later.
    static let inputLag: TimeInterval = 0.5

    private enum State {
        case idle
        case down(Side, since: TimeInterval)
        case between(Side, first: TimeInterval, released: TimeInterval)
        case again(Side, first: TimeInterval, since: TimeInterval)
    }

    private var state = State.idle

    /// One change of the modifiers. `side` is the Shift key that changed, nil for any other key.
    /// `otherDown`: another modifier or a mouse button is held. Returns, on the release of a second
    /// tap, when the first one began.
    mutating func change(side: Side?, shiftDown: Bool, otherDown: Bool, at time: TimeInterval) -> TimeInterval? {
        guard let side, !otherDown else {
            state = .idle
            return nil
        }
        if shiftDown {
            switch state {
            case .idle:
                state = .down(side, since: time)
            case let .between(tapped, first, released):
                state = tapped == side && time - released <= Self.longestGap
                    ? .again(side, first: first, since: time)
                    : .down(side, since: time)
            case .down, .again:
                // The other Shift joined.
                state = .idle
            }
            return nil
        }
        switch state {
        case let .down(tapped, since) where tapped == side && time - since <= Self.longestTap:
            state = .between(side, first: since, released: time)
        case let .again(tapped, first, since) where tapped == side && time - since <= Self.longestTap:
            state = .idle
            return first
        default:
            state = .idle
        }
        return nil
    }

    /// Whether nothing was typed or clicked since the double tap began. `lastInput` must be
    /// read at least `inputLag` after its end, when macOS has caught up with what happened during it.
    static func isClean(since start: TimeInterval, lastInput: TimeInterval) -> Bool {
        lastInput <= start - inputLag
    }

    /// JetBrains IDEs, and Android Studio which is built on one, use a double Shift themselves.
    static func yields(to bundleId: String?) -> Bool {
        guard let bundleId else { return false }
        return bundleId.hasPrefix("com.jetbrains.") || bundleId.hasPrefix("com.google.android.studio")
    }
}

/// Feeds the detector from the modifier keys of every app, Clip included.
@MainActor
final class DoubleShiftMonitor {
    private var monitors: [Any] = []
    private var detector = DoubleShiftDetector()
    /// A double tap is waiting to hear whether anything was typed during it.
    private var pending: Task<Void, Never>?
    private let onDoubleTap: () -> Void

    init(onDoubleTap: @escaping () -> Void) {
        self.onDoubleTap = onDoubleTap
    }

    func start() {
        guard monitors.isEmpty else { return }
        // Events arrive on the main thread.
        let global = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            let (keyCode, flags, time) = (event.keyCode, event.modifierFlags, event.timestamp)
            MainActor.assumeIsolated { self?.changed(keyCode: keyCode, flags: flags, at: time) }
        }
        let local = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            let (keyCode, flags, time) = (event.keyCode, event.modifierFlags, event.timestamp)
            MainActor.assumeIsolated { self?.changed(keyCode: keyCode, flags: flags, at: time) }
            return event
        }
        monitors = [global, local].compactMap { $0 }
    }

    func stop() {
        monitors.forEach(NSEvent.removeMonitor)
        monitors = []
        pending?.cancel()
        pending = nil
        detector = DoubleShiftDetector()
    }

    private func changed(keyCode: UInt16, flags: NSEvent.ModifierFlags, at time: TimeInterval) {
        let side: DoubleShiftDetector.Side? = switch Int(keyCode) {
        case kVK_Shift: .left
        case kVK_RightShift: .right
        default: nil
        }
        // Caps Lock is a state, not a held key.
        let otherDown = !flags.isDisjoint(with: [.command, .option, .control, .function])
            || NSEvent.pressedMouseButtons != 0
        guard let start = detector.change(
            side: side, shiftDown: flags.contains(.shift), otherDown: otherDown, at: time), pending == nil
        else { return }
        // A password field hides its keys, so typed capitals could pass for taps there.
        guard !IsSecureEventInputEnabled(),
              !DoubleShiftDetector.yields(to: NSWorkspace.shared.frontmostApplication?.bundleIdentifier)
        else { return }
        pending = Task { [weak self] in
            // A little over the lag.
            try? await Task.sleep(for: .seconds(DoubleShiftDetector.inputLag + 0.05))
            guard let self, !Task.isCancelled else { return }
            self.pending = nil
            if DoubleShiftDetector.isClean(since: start, lastInput: Self.lastInput()) { self.onDoubleTap() }
        }
    }

    /// When a key or click last happened, on the clock of event timestamps. Scrolling is left out:
    /// a trackpad keeps scrolling after the fingers are gone.
    private static func lastInput() -> TimeInterval {
        let types: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
        let idle = types
            .map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }
            .min() ?? 0
        return ProcessInfo.processInfo.systemUptime - idle
    }
}
