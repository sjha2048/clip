// The shortcut's press and release, driven without Carbon: events are method calls and the keyboard
// is whatever the test says. Nothing registers a real hot key.
import Foundation

@MainActor
private final class Keys {
    var keyboard = ShortcutPress.Keyboard(modifiersDown: true, keyDown: true)
    private(set) var taps = 0
    private(set) var presses = 0
    private(set) var releases = 0
    private(set) var controller: HotKeyController!

    init() {
        controller = HotKeyController(
            onTap: { [unowned self] in taps += 1 }, onPress: { [unowned self] in presses += 1 },
            onRelease: { [unowned self] in releases += 1 })
        controller.keyboard = { [unowned self] in keyboard }
    }

    /// Long enough for several looks at the keyboard.
    func polled() async {
        try? await Task.sleep(for: .milliseconds(120))
    }
}

@MainActor
func runHotKeyTests() async {
    await test("hotkey: held needs the modifiers, and the letter once it has read as down") {
        var press = ShortcutPress()
        let both = ShortcutPress.Keyboard(modifiersDown: true, keyDown: true)
        let modifiersOnly = ShortcutPress.Keyboard(modifiersDown: true, keyDown: false)
        check(!press.isHeld(both), "held without a press")
        check(press.press(), "first press refused")
        check(press.isHeld(modifiersOnly), "a letter never read as down ended the hold")
        check(press.isHeld(both), "not held with both down")
        check(!press.isHeld(modifiersOnly), "letter up not noticed")
        check(!press.isHeld(.init(modifiersDown: false, keyDown: true)), "modifier up not noticed")
        _ = press.release()
        _ = press.press()
        check(press.isHeld(modifiersOnly), "what the last press read carried over")
    }

    await test("hotkey: a repeated press is ignored and letter first reports one release") {
        let keys = Keys()
        keys.controller.keyDown()
        keys.controller.keyDown()
        check(keys.presses == 1 && keys.controller.isHeld, "presses \(keys.presses)")
        keys.controller.keyUp()
        keys.keyboard = .init(modifiersDown: false, keyDown: false)
        await keys.polled()
        keys.controller.keyUp()
        check(keys.releases == 1 && !keys.controller.isHeld, "releases \(keys.releases)")
    }

    await test("hotkey: modifier first releases without an event, and the late event adds nothing") {
        let keys = Keys()
        keys.controller.keyDown()
        await keys.polled()
        check(keys.releases == 0, "released while held")
        keys.keyboard = .init(modifiersDown: false, keyDown: true)
        check(!keys.controller.isHeld, "still held")
        await keys.polled()
        check(keys.releases == 1, "releases \(keys.releases)")
        keys.controller.keyUp()
        check(keys.releases == 1, "the late release was reported too")
    }

    await test("hotkey: a release that never arrives is noticed") {
        let keys = Keys()
        keys.controller.keyDown()
        await keys.polled()
        keys.keyboard = .init(modifiersDown: true, keyDown: false)
        await keys.polled()
        check(keys.releases == 1, "releases \(keys.releases)")
        keys.keyboard = .init(modifiersDown: true, keyDown: true)
        keys.controller.keyDown()
        check(keys.presses == 2, "the next press was ignored")
        keys.controller.keyUp()
    }

    await test("hotkey: a letter macOS will not read keeps the hold while the modifiers are down") {
        let keys = Keys()
        keys.keyboard = .init(modifiersDown: true, keyDown: false)
        keys.controller.keyDown()
        await keys.polled()
        check(keys.releases == 0, "released while held")
        keys.controller.keyUp()
    }

    await test("hotkey: new keys or none while down report the release and forget the press") {
        let keys = Keys()
        keys.controller.keyDown()
        keys.controller.unregister()
        check(keys.releases == 1 && !keys.controller.isHeld, "releases \(keys.releases)")
        keys.controller.keyUp()
        await keys.polled()
        check(keys.releases == 1, "reported twice")
        keys.controller.keyDown()
        check(keys.presses == 2, "the next press was ignored")
        keys.controller.keyUp()
    }

    await test("hotkey: a press used up by the check swallows its release, however it comes") {
        let keys = Keys()
        keys.controller.intercept = { _ in true }
        keys.controller.keyDown()
        keys.controller.intercept = nil
        keys.controller.keyUp()
        keys.controller.intercept = { _ in true }
        keys.controller.keyDown()
        keys.keyboard = .init(modifiersDown: false, keyDown: false)
        await keys.polled()
        check(keys.presses == 0 && keys.releases == 0, "presses \(keys.presses), releases \(keys.releases)")
        keys.controller.intercept = nil
        keys.keyboard = .init(modifiersDown: true, keyDown: true)
        keys.controller.keyDown()
        keys.controller.keyUp()
        check(keys.presses == 1 && keys.releases == 1 && keys.taps == 0, "the next press was swallowed too")
    }
}
