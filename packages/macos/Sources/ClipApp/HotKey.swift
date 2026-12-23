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

@MainActor
final class HotKeyController {
    enum Status: Equatable {
        case registered
        case conflict(String)
    }

    private(set) var shortcut = Shortcut.load()
    private(set) var status = Status.conflict("No shortcut is set.")
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private let onPress: (DispatchTime) -> Void

    init(onPress: @escaping (DispatchTime) -> Void) {
        self.onPress = onPress
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, userData in
                let received = DispatchTime.now()
                guard let userData else { return OSStatus(eventNotHandledErr) }
                let controller = Unmanaged<HotKeyController>.fromOpaque(userData).takeUnretainedValue()
                // Carbon delivers application-target events on the main thread.
                MainActor.assumeIsolated { controller.onPress(received) }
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
        if result == noErr {
            status = .registered
        } else if result == OSStatus(eventHotKeyExistsErr) {
            status = .conflict("\(newShortcut.display) is already registered by another app.")
        } else {
            status = .conflict("\(newShortcut.display) can't be used as a shortcut.")
        }
    }

    func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
    }
}
