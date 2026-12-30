import AppKit
import Carbon

struct Shortcut: Codable, Equatable {
    let keyCode: UInt32
    /// Carbon modifier mask (`cmdKey`, `shiftKey`, `optionKey`, `controlKey`).
    let modifiers: UInt32
    let keyLabel: String

    static let standard = Shortcut(keyCode: UInt32(kVK_Space), modifiers: UInt32(optionKey), keyLabel: "Space")
    private static let defaultsKey = "shortcut"

    var display: String {
        var text = ""
        if modifiers & UInt32(controlKey) != 0 { text += "⌃" }
        if modifiers & UInt32(optionKey) != 0 { text += "⌥" }
        if modifiers & UInt32(shiftKey) != 0 { text += "⇧" }
        if modifiers & UInt32(cmdKey) != 0 { text += "⌘" }
        return text + keyLabel
    }

    static func load() -> Shortcut {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey),
              let shortcut = try? JSONDecoder().decode(Shortcut.self, from: data)
        else { return .standard }
        return shortcut
    }

    func save() {
        UserDefaults.standard.set(try? JSONEncoder().encode(self), forKey: Self.defaultsKey)
    }

    /// Nil without ⌘, ⌥ or ⌃ (a bare or shift-only global key would swallow typing).
    init?(keyCode: UInt16, flags: NSEvent.ModifierFlags, characters: String?) {
        var mask = 0
        if flags.contains(.command) { mask |= cmdKey }
        if flags.contains(.option) { mask |= optionKey }
        if flags.contains(.control) { mask |= controlKey }
        guard mask != 0 else { return nil }
        if flags.contains(.shift) { mask |= shiftKey }
        let label: String
        switch Int(keyCode) {
        case kVK_Space: label = "Space"
        case kVK_Return: label = "Return"
        case kVK_Tab: label = "Tab"
        default:
            guard let characters, !characters.isEmpty else { return nil }
            label = characters.uppercased()
        }
        self.init(keyCode: UInt32(keyCode), modifiers: UInt32(mask), keyLabel: label)
    }

    init(keyCode: UInt32, modifiers: UInt32, keyLabel: String) {
        self.keyCode = keyCode
        self.modifiers = modifiers
        self.keyLabel = keyLabel
    }
}

/// The way the window was asked for.
enum Summon {
    case shortcut, doubleShift
}

/// One press of the shortcut from key down to key up. Carbon reports "released" only when the letter
/// goes up, and sometimes not at all, so what the keyboard reads counts too.
struct ShortcutPress {
    struct Keyboard {
        /// All of the shortcut's modifiers.
        var modifiersDown: Bool
        var keyDown: Bool
    }

    private(set) var isDown = false
    private var isUsedUp = false
    /// The letter has read as down at least once. Until then "up" may only mean that macOS won't say.
    private var keyWasRead = false

    /// Key down. False for a repeat of a press that is still down.
    mutating func press() -> Bool {
        guard !isDown else { return false }
        isDown = true
        isUsedUp = false
        keyWasRead = false
        return true
    }

    /// The press answered something else: its release is not reported.
    mutating func useUp() {
        isUsedUp = true
    }

    /// Key up, however that was learned. True when it is to be reported, which happens once a press.
    mutating func release() -> Bool {
        guard isDown else { return false }
        isDown = false
        return !isUsedUp
    }

    mutating func isHeld(_ keyboard: Keyboard) -> Bool {
        guard isDown else { return false }
        if keyboard.keyDown { keyWasRead = true }
        return keyboard.modifiersDown && (keyboard.keyDown || !keyWasRead)
    }
}

/// The ways to open the window: the shortcut, and a double Shift if the user turned that on.
@MainActor
final class HotKeyController {
    enum Status: Equatable {
        /// Says nothing about other apps: macOS accepts keys that one of them already takes.
        case registered
        case failed(String)
    }

    private static let doubleShiftKey = "doubleShift"

    private(set) var shortcut = Shortcut.load()
    private(set) var status = Status.failed("No shortcut is set.")
    private(set) var doubleShift = UserDefaults.standard.bool(forKey: HotKeyController.doubleShiftKey)
    /// Offered every press first, for a "press it now" check: true uses it up.
    var intercept: ((Summon) -> Bool)?
    private lazy var doubleTap = DoubleShiftMonitor { [weak self] in self?.doubleShifted() }
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private var press = ShortcutPress()
    private var polling: Task<Void, Never>?
    private let onTap: () -> Void
    private let onPress: () -> Void
    private let onRelease: () -> Void
    /// What the keyboard reads now. Tests replace it.
    lazy var keyboard: () -> ShortcutPress.Keyboard = { [unowned self] in self.physicalKeyboard() }

    /// `onTap` is the double Shift; `onPress` and `onRelease` are the shortcut going down and up.
    init(onTap: @escaping () -> Void, onPress: @escaping () -> Void, onRelease: @escaping () -> Void) {
        self.onTap = onTap
        self.onPress = onPress
        self.onRelease = onRelease
        let specs = [kEventHotKeyPressed, kEventHotKeyReleased].map {
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32($0))
        }
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData in
                guard let event, let userData else { return OSStatus(eventNotHandledErr) }
                let controller = Unmanaged<HotKeyController>.fromOpaque(userData).takeUnretainedValue()
                let isDown = GetEventKind(event) == UInt32(kEventHotKeyPressed)
                // Carbon delivers application-target events on the main thread.
                MainActor.assumeIsolated { if isDown { controller.keyDown() } else { controller.keyUp() } }
                return noErr
            },
            specs.count, specs, Unmanaged.passUnretained(self).toOpaque(), &handler)
    }

    /// Whether the shortcut is physically held, whether or not its release has arrived.
    var isHeld: Bool { press.isHeld(keyboard()) }

    func keyDown() {
        guard press.press() else { return }
        if intercept?(.shortcut) == true { press.useUp() } else { onPress() }
        // A release that got lost, or a modifier let go first, sends no event.
        polling = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(30))
                guard let self, !Task.isCancelled else { return }
                if !self.isHeld { return self.keyUp() }
            }
        }
    }

    func keyUp() {
        polling?.cancel()
        if press.release() { onRelease() }
    }

    private func physicalKeyboard() -> ShortcutPress.Keyboard {
        var needed: CGEventFlags = []
        if shortcut.modifiers & UInt32(controlKey) != 0 { needed.insert(.maskControl) }
        if shortcut.modifiers & UInt32(optionKey) != 0 { needed.insert(.maskAlternate) }
        if shortcut.modifiers & UInt32(shiftKey) != 0 { needed.insert(.maskShift) }
        if shortcut.modifiers & UInt32(cmdKey) != 0 { needed.insert(.maskCommand) }
        return ShortcutPress.Keyboard(
            modifiersDown: CGEventSource.flagsState(.combinedSessionState).contains(needed),
            keyDown: CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(shortcut.keyCode)))
    }

    func register(_ newShortcut: Shortcut) {
        unregister()
        shortcut = newShortcut
        let id = EventHotKeyID(signature: OSType(0x434C_4950), id: 1) // "CLIP"
        let result = RegisterEventHotKey(
            newShortcut.keyCode, newShortcut.modifiers, id, GetApplicationEventTarget(),
            0, &hotKey)
        status = result == noErr ? .registered : .failed("\(newShortcut.display) can't be used as a shortcut.")
    }

    func setDoubleShift(_ on: Bool) {
        doubleShift = on
        UserDefaults.standard.set(on, forKey: Self.doubleShiftKey)
        if on { doubleTap.start() } else { doubleTap.stop() }
    }

    private func doubleShifted() {
        if intercept?(.doubleShift) != true { onTap() }
    }

    func unregister() {
        // The old keys' release would never arrive.
        keyUp()
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
    }
}
