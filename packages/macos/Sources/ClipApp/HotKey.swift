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
    private lazy var doubleTap = DoubleShiftMonitor { [weak self] in self?.summoned(.doubleShift) }
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private let onPress: () -> Void

    init(onPress: @escaping () -> Void) {
        self.onPress = onPress
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, userData in
                guard let userData else { return OSStatus(eventNotHandledErr) }
                let controller = Unmanaged<HotKeyController>.fromOpaque(userData).takeUnretainedValue()
                // Carbon delivers application-target events on the main thread.
                MainActor.assumeIsolated { controller.summoned(.shortcut) }
                return noErr
            },
            1, &spec, Unmanaged.passUnretained(self).toOpaque(), &handler)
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

    private func summoned(_ way: Summon) {
        if intercept?(way) != true { onPress() }
    }

    func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
    }
}
