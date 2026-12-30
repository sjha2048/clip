// The coordinator against a fake window, a fake engine and a clock the test moves.
import AppKit

@MainActor
private final class FakeHost: VoiceHost {
    var isWindowVisible = true
    var dictationTarget = "page one"
    var promptText = ""
    var promptSelection = NSRange(location: 0, length: 0)
    var refusal: String?
    /// What opening and hiding do besides: the real window cancels voice in both.
    var onPresent: () -> Void = {}
    var onHide: () -> Void = {}
    private(set) var presents = 0
    private(set) var hides = 0
    private(set) var replacements = 0
    private(set) var announcements: [String] = []

    func present() {
        presents += 1
        isWindowVisible = true
        onPresent()
    }

    func hide(restoreFocus: Bool) {
        hides += 1
        isWindowVisible = false
        onHide()
    }

    func prepareForDictation() -> String? { refusal }

    func replaceInPrompt(_ range: NSRange, with text: String) {
        replacements += 1
        promptText = (promptText as NSString).replacingCharacters(in: range, with: text)
        promptSelection = NSRange(location: range.location + text.utf16.count, length: 0)
    }

    func voiceChanged() {}
    func announce(voice text: String) { announcements.append(text) }

    /// A draft with the caret at its end.
    func draft(_ text: String, caret: Int? = nil, selected: Int = 0) {
        promptText = text
        promptSelection = NSRange(location: caret ?? text.utf16.count, length: selected)
    }
}

@MainActor
private final class Rig {
    let speech = FakeSpeech()
    let clock = ManualClock()
    let host = FakeHost()
    /// What the keyboard reads.
    var keysDown = false
    var voice: VoiceCoordinator!

    init() {
        voice = VoiceCoordinator(provider: speech, clock: clock, isShortcutHeld: { [unowned self] in keysDown })
        voice.host = host
        host.onPresent = { [unowned self] in voice.cancel() }
        host.onHide = { [unowned self] in voice.cancel() }
    }

    func press() {
        keysDown = true
        voice.pressed()
    }

    func release() async {
        keysDown = false
        voice.released()
        await settle()
    }

    /// Press and keep holding past the threshold.
    func hold() async {
        press()
        await clock.advance(by: .milliseconds(250))
    }

    func say(_ text: String) async {
        speech.session?.send(text)
        await settle()
    }

    func open(_ gate: Gate?) async {
        gate?.open()
        await settle()
    }

    var isListening: Bool {
        if case .listening = voice.phase { return true }
        return false
    }

    /// Phase idle, nothing added, no microphone left open.
    func expectNothingAdded(_ draft: String, _ context: String = "") {
        check(voice.phase == .idle, "\(context) phase is \(voice.phase)")
        check(host.promptText == draft && host.replacements == 0, "\(context) draft became \(host.promptText)")
        check(!speech.isMicrophoneOpen, "\(context) microphone is still open")
    }

    func expectMessage(_ text: String?, error: Bool = false, link: String? = nil, _ context: String = "") {
        check(
            voice.message == text.map { VoiceMessage(text: $0, isError: error, link: link.flatMap(URL.init)) },
            "\(context) message is \(String(describing: voice.message))")
    }
}

@MainActor
func runVoiceCoordinatorTests() async {
    await test("coordinator: a tap at 249 ms hides a visible window and never touches the engine") {
        let rig = Rig()
        rig.press()
        await rig.clock.advance(by: .milliseconds(249))
        check(rig.voice.phase == .idle && rig.host.hides == 0, "something showed before the release")
        await rig.release()
        check(rig.host.hides == 1 && rig.host.presents == 0, "hides \(rig.host.hides)")
        await rig.clock.advance(by: .seconds(1))
        check(rig.speech.calls == 0, "engine was called \(rig.speech.calls) times")
    }

    await test("coordinator: a tap on a hidden window shows it at once and leaves it") {
        let rig = Rig()
        rig.host.isWindowVisible = false
        rig.press()
        check(rig.host.presents == 1, "not presented on key down")
        await rig.clock.advance(by: .milliseconds(249))
        await rig.release()
        await rig.clock.advance(by: .seconds(1))
        check(rig.host.hides == 0 && rig.host.isWindowVisible, "the tap hid the window it opened")
        check(rig.speech.calls == 0, "engine was called \(rig.speech.calls) times")
    }

    await test("coordinator: held 250 ms listens, visible or hidden, and release does not hide") {
        for visible in [true, false] {
            let rig = Rig()
            rig.host.isWindowVisible = visible
            await rig.hold()
            check(rig.voice.phase == .listening(""), "visible \(visible): \(rig.voice.phase)")
            check(rig.host.presents == (visible ? 0 : 1), "visible \(visible): presents \(rig.host.presents)")
            check(rig.host.announcements == ["Listening"], "announced \(rig.host.announcements)")
            await rig.release()
            check(rig.host.hides == 0, "visible \(visible): release hid")
        }
    }

    await test("coordinator: press repeats start one utterance and open the window once") {
        let rig = Rig()
        rig.host.isWindowVisible = false
        rig.press()
        rig.press()
        await rig.clock.advance(by: .milliseconds(200))
        rig.press()
        await rig.clock.advance(by: .milliseconds(50))
        rig.press()
        await settle()
        check(rig.isListening, "the repeat restarted the wait: \(rig.voice.phase)")
        check(rig.host.presents == 1 && rig.speech.startCalls == 1, "starts \(rig.speech.startCalls)")
    }

    await test("coordinator: threshold passing with the key already up is a tap") {
        for visible in [true, false] {
            let rig = Rig()
            rig.host.isWindowVisible = visible
            rig.press()
            rig.keysDown = false
            await rig.clock.advance(by: .milliseconds(250))
            check(rig.speech.calls == 0 && rig.voice.phase == .idle, "visible \(visible): it started")
            check(rig.host.hides == (visible ? 1 : 0), "visible \(visible): hides \(rig.host.hides)")
            await rig.release()
            check(rig.host.hides == (visible ? 1 : 0), "the late release hid again")
        }
    }

    await test("coordinator: release while the microphone opens records nothing and says to keep holding") {
        let rig = Rig()
        rig.host.draft("Draft")
        rig.speech.startGate = Gate()
        await rig.hold()
        check(rig.voice.phase == .preparing(nil) && rig.speech.isMicrophoneOpen, "\(rig.voice.phase)")
        await rig.release()
        rig.expectNothingAdded("Draft")
        rig.expectMessage("Keep holding until it says Listening.")
        check(rig.speech.sessions.isEmpty, "a session was made")
    }

    await test("coordinator: a microphone that opens after the release is closed again") {
        let rig = Rig()
        rig.speech.startGate = Gate()
        rig.speech.startHonorsCancel = false
        await rig.hold()
        await rig.release()
        await rig.open(rig.speech.startGate)
        check(rig.speech.session?.cancelCalls == 1, "session cancels \(rig.speech.session?.cancelCalls ?? -1)")
        rig.expectNothingAdded("")
    }

    await test("coordinator: release before readiness answers says to keep holding and starts nothing") {
        let rig = Rig()
        rig.speech.readinessGate = Gate()
        await rig.hold()
        await rig.release()
        await rig.open(rig.speech.readinessGate)
        rig.expectMessage("Keep holding until it says Listening.")
        check(rig.speech.startCalls == 0 && rig.speech.prepareCalls == 0, "it went on")
        rig.expectNothingAdded("")
    }

    await test("coordinator: release during permission and download ends in 'hold again' with no start") {
        let rig = Rig()
        rig.speech.readinessAnswer = .needsSetup
        rig.speech.prepareSteps = [.askingForMicrophone]
        rig.speech.prepareGate = Gate()
        await rig.hold()
        check(rig.voice.isAskingForAccess, "phase \(rig.voice.phase)")
        await rig.release()
        check(rig.voice.isActive, "release ended the wait, so Escape could not")
        rig.speech.step(.downloadingModel(0.4))
        await settle()
        check(rig.voice.phase == .preparing(.downloadingModel(0.4)), "phase \(rig.voice.phase)")
        check(!rig.voice.isAskingForAccess, "still says it is asking")
        check(
            VoiceWording.status(rig.voice.phase) == "Getting speech model… 40%",
            VoiceWording.status(rig.voice.phase))
        await rig.open(rig.speech.prepareGate)
        rig.expectMessage("Ready. Hold again to talk.")
        check(rig.speech.startCalls == 0, "started after the key was up")
        rig.expectNothingAdded("")
    }

    await test("coordinator: setup finished while still held goes on to listen") {
        let rig = Rig()
        rig.speech.readinessAnswer = .needsSetup
        rig.speech.prepareSteps = [.askingForMicrophone]
        rig.speech.prepareGate = Gate()
        await rig.hold()
        await rig.open(rig.speech.prepareGate)
        check(rig.isListening, "phase \(rig.voice.phase)")
        rig.speech.step(.downloadingModel(1))
        await settle()
        check(rig.isListening, "a late setup step replaced listening: \(rig.voice.phase)")
    }

    await test("coordinator: setup finished with the keys up but no release yet does not start") {
        let rig = Rig()
        rig.speech.readinessAnswer = .needsSetup
        rig.speech.prepareGate = Gate()
        await rig.hold()
        rig.keysDown = false
        await rig.open(rig.speech.prepareGate)
        check(rig.speech.startCalls == 0, "started")
        rig.expectMessage("Ready. Hold again to talk.")
    }

    await test("coordinator: holding again during a download replaces the earlier wait") {
        let rig = Rig()
        rig.speech.readinessAnswer = .needsSetup
        rig.speech.prepareSteps = [.downloadingModel(nil)]
        rig.speech.prepareGate = Gate()
        await rig.hold()
        await rig.release()
        await rig.hold()
        check(rig.speech.prepareCalls == 2, "prepare calls \(rig.speech.prepareCalls)")
        await rig.open(rig.speech.prepareGate)
        check(rig.isListening && rig.speech.startCalls == 1, "phase \(rig.voice.phase)")
        rig.expectMessage(nil)
    }

    await test("coordinator: permission granted after Escape or hide does nothing") {
        for hidden in [false, true] {
            let rig = Rig()
            rig.speech.readinessAnswer = .needsSetup
            rig.speech.prepareSteps = [.askingForMicrophone]
            rig.speech.prepareGate = Gate()
            await rig.hold()
            if hidden { rig.voice.cancel() } else { check(rig.voice.escape(), "Escape cancelled nothing") }
            await rig.open(rig.speech.prepareGate)
            await rig.release()
            check(rig.speech.startCalls == 0, "hidden \(hidden): it started")
            rig.expectMessage(nil, "hidden \(hidden)")
            check(rig.host.hides == 0, "hidden \(hidden): the release after cancel hid the window")
            rig.expectNothingAdded("", "hidden \(hidden)")
        }
    }

    await test("coordinator: denied microphone, unsupported language and device are errors") {
        let denied = Rig()
        denied.speech.readinessAnswer = .needsSetup
        denied.speech.prepareError = SpeechProblem.microphoneDenied
        await denied.hold()
        denied.expectMessage(
            "Clip isn't allowed to use the microphone. Open Microphone settings", error: true,
            link: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        check(denied.speech.startCalls == 0, "started without access")
        denied.expectNothingAdded("")

        let answers: [(SpeechProblem, String)] = [
            (.unsupportedLanguage, "Clip can't listen in your Mac's language yet. You can still type."),
            (
                .unsupportedDevice,
                "This Mac can't turn speech into text by itself, and Clip never sends sound elsewhere. "
                    + "You can still type."
            ),
        ]
        for (problem, text) in answers {
            let rig = Rig()
            rig.speech.readinessAnswer = .unavailable(problem)
            await rig.hold()
            rig.expectMessage(text, error: true)
            check(rig.speech.prepareCalls == 0 && rig.speech.startCalls == 0, "went on after \(problem)")
            check(rig.host.announcements == [text], "announced \(rig.host.announcements)")
            rig.expectNothingAdded("")
        }
    }

    await test("coordinator: a window that cannot take words says why and calls nothing") {
        let rig = Rig()
        rig.host.refusal = "A message is still waiting to be sent."
        await rig.hold()
        rig.expectMessage("A message is still waiting to be sent.")
        check(rig.speech.calls == 0 && rig.voice.phase == .idle, "engine was called")
    }

    await test("coordinator: revised partials replace each other and land once") {
        let rig = Rig()
        rig.host.draft("Note:")
        await rig.hold()
        await rig.say("recognise")
        await rig.say("recognize speech")
        await rig.say("Recognize speech. Then")
        await rig.say("Recognize speech. Then stop")
        check(rig.voice.phase == .listening("Recognize speech. Then stop"), "\(rig.voice.phase)")
        check(rig.voice.preview?.text == "Note: Recognize speech. Then stop", "\(String(describing: rig.voice.preview))")
        check(rig.host.promptText == "Note:" && rig.host.replacements == 0, "a partial reached the prompt")
        await rig.release()
        check(rig.host.promptText == "Note: Recognize speech. Then stop", rig.host.promptText)
        check(rig.host.replacements == 1, "replaced \(rig.host.replacements) times")
        check(rig.speech.session?.finishCalls == 1 && rig.speech.session?.cancelCalls == 0, "session calls")
        check(!rig.speech.isMicrophoneOpen, "microphone open")
        check(rig.host.announcements.last == "Added: Recognize speech. Then stop", "\(rig.host.announcements)")
        rig.expectMessage(nil)
    }

    await test("coordinator: silence adds nothing and leaves the draft") {
        let rig = Rig()
        rig.host.draft("Draft", caret: 0, selected: 5)
        await rig.hold()
        await rig.release()
        rig.expectNothingAdded("Draft")
        rig.expectMessage("Didn't hear anything.")
    }

    await test("coordinator: the preview is what lands, with the words marked") {
        let rig = Rig()
        rig.host.draft("Say to them", caret: 3)
        await rig.hold()
        await rig.say("  hello  ")
        let preview = rig.voice.preview
        check(preview?.text == "Say hello to them", "\(String(describing: preview))")
        check(preview?.words == NSRange(location: 4, length: 5), "\(String(describing: preview?.words))")
        rig.speech.session?.send("hello")
        await rig.release()
        check(rig.host.promptText == preview?.text, rig.host.promptText)
    }

    await test("coordinator: typing while finishing keeps what was typed, in preview and in result") {
        let rig = Rig()
        rig.host.draft("fix this")
        rig.speech.finishGate = Gate()
        await rig.hold()
        await rig.say("today")
        await rig.release()
        rig.host.draft("fix this bug")
        let preview = rig.voice.preview?.text
        check(preview == "fix this bug today", preview ?? "no preview")
        await rig.open(rig.speech.finishGate)
        check(rig.host.promptText == preview, rig.host.promptText)
    }

    await test("coordinator: a snapshot after cancel, after finish or during the next hold is ignored") {
        let rig = Rig()
        rig.speech.keepsStreamOpen = true
        await rig.hold()
        let cancelled = rig.speech.session
        // Already on its way when the hold is cancelled.
        cancelled?.send("too late")
        check(rig.voice.escape(), "Escape")
        await settle()
        cancelled?.send("later still")
        await settle()
        rig.expectNothingAdded("", "after cancel")
        check(rig.voice.preview == nil, "preview after cancel")
        await rig.release()

        await rig.hold()
        let finished = rig.speech.session
        await rig.say("kept")
        await rig.release()
        finished?.send("after finish")
        await settle()
        check(rig.voice.phase == .idle && rig.host.promptText == "kept", "after finish: \(rig.host.promptText)")

        await rig.hold()
        cancelled?.send("old one")
        finished?.send("old two")
        await settle()
        check(rig.voice.phase == .listening(""), "old words in the next hold: \(rig.voice.phase)")
    }

    await test("coordinator: a hung finish inserts the last snapshot at the timeout and ignores the rest") {
        let rig = Rig()
        rig.speech.finishGate = Gate()
        rig.speech.finishText = "far too late"
        await rig.hold()
        await rig.say("hello")
        await rig.release()
        check(rig.voice.phase == .finishing("hello"), "\(rig.voice.phase)")
        check(!rig.speech.isMicrophoneOpen, "microphone open while finishing")
        await rig.say("hello world")
        check(rig.voice.phase == .finishing("hello world"), "the drain was not shown: \(rig.voice.phase)")
        await rig.clock.advance(by: .milliseconds(2999))
        check(rig.voice.isActive && rig.host.replacements == 0, "gave up early")
        await rig.clock.advance(by: .milliseconds(1))
        check(rig.host.promptText == "hello world" && rig.voice.phase == .idle, rig.host.promptText)
        rig.expectMessage("The last words may be missing. Check the text.")
        check(rig.speech.session?.cancelCalls == 1, "session not cancelled")
        await rig.open(rig.speech.finishGate)
        check(rig.host.promptText == "hello world" && rig.host.replacements == 1, rig.host.promptText)
    }

    await test("coordinator: a failing finish inserts the last snapshot") {
        let rig = Rig()
        rig.speech.finishError = SpeechProblem.interrupted
        await rig.hold()
        await rig.say("half a sentence")
        await rig.release()
        check(rig.host.promptText == "half a sentence", rig.host.promptText)
        rig.expectMessage("The last words may be missing. Check the text.")
        check(!rig.speech.isMicrophoneOpen, "microphone open")
    }

    await test("coordinator: listening that stops by itself leaves the draft") {
        let rig = Rig()
        rig.host.draft("Draft")
        await rig.hold()
        await rig.say("some words")
        rig.speech.session?.fail(SpeechProblem.interrupted)
        await settle()
        rig.expectNothingAdded("Draft")
        rig.expectMessage("The microphone stopped. Nothing was added.", error: true)
        check(rig.speech.session?.cancelCalls == 1, "session not cancelled")
        await rig.release()
        check(rig.speech.session?.finishCalls == 0 && rig.host.hides == 0, "the release did something")
    }

    await test("coordinator: the capture limit finishes as if released and says so") {
        let rig = Rig()
        await rig.hold()
        await rig.say("a long story")
        await rig.clock.advance(by: .seconds(119))
        check(rig.isListening, "stopped early: \(rig.voice.phase)")
        await rig.clock.advance(by: .seconds(1))
        check(rig.host.promptText == "a long story", rig.host.promptText)
        rig.expectMessage("Stopped after two minutes.")
        check(rig.speech.session?.finishCalls == 1 && !rig.speech.isMicrophoneOpen, "not finished")
        await rig.release()
        check(rig.host.hides == 0 && rig.host.replacements == 1, "the release after the limit did something")
        check(VoiceWording.stopped(after: .seconds(90)) == "Stopped after ninety seconds.", "90 s wording")
    }

    await test("coordinator: a microphone that never opens times out") {
        let rig = Rig()
        rig.speech.startGate = Gate()
        rig.speech.startHonorsCancel = false
        await rig.hold()
        await rig.clock.advance(by: .seconds(5))
        rig.expectMessage("The microphone didn't start. Hold again.", error: true)
        check(rig.voice.phase == .idle, "\(rig.voice.phase)")
        await rig.open(rig.speech.startGate)
        check(rig.speech.session?.cancelCalls == 1, "the late session was not cancelled")
        rig.expectNothingAdded("")
    }

    await test("coordinator: Escape cancels in every phase, and a second Escape is not voice's") {
        for phase in ["looking", "setting up", "opening", "listening", "finishing"] {
            let rig = Rig()
            rig.host.draft("Draft")
            switch phase {
            case "looking": rig.speech.readinessGate = Gate()
            case "setting up":
                rig.speech.readinessAnswer = .needsSetup
                rig.speech.prepareGate = Gate()
            case "opening": rig.speech.startGate = Gate()
            case "finishing": rig.speech.finishGate = Gate()
            default: break
            }
            await rig.hold()
            await rig.say("words")
            if phase == "finishing" { await rig.release() }
            check(rig.voice.isActive, "\(phase): not active")
            check(rig.voice.escape(), "\(phase): Escape cancelled nothing")
            check(!rig.voice.escape(), "\(phase): second Escape was taken")
            rig.speech.readinessGate?.open()
            rig.speech.prepareGate?.open()
            rig.speech.startGate?.open()
            rig.speech.finishGate?.open()
            await settle()
            await rig.release()
            rig.expectNothingAdded("Draft", phase)
            rig.expectMessage(nil, phase)
            check(rig.host.hides == 0, "\(phase): hid")
        }
    }

    await test("coordinator: Escape with only a message shown is not voice's") {
        let rig = Rig()
        await rig.hold()
        await rig.release()
        check(rig.voice.message != nil && !rig.voice.escape(), "Escape was taken")
        rig.voice.dismissMessage()
        rig.expectMessage(nil)
    }

    await test("coordinator: two quick holds both land, in order") {
        let rig = Rig()
        rig.speech.finishGate = Gate()
        await rig.hold()
        await rig.say("first")
        await rig.release()
        let gate = rig.speech.finishGate
        rig.speech.finishGate = nil
        await rig.hold()
        check(rig.voice.phase == .finishing("first"), "the second hid the first: \(rig.voice.phase)")
        check(rig.speech.startCalls == 1, "second microphone opened early")
        await rig.open(gate)
        check(rig.host.promptText == "first", rig.host.promptText)
        check(rig.isListening && rig.speech.startCalls == 2, "second did not start: \(rig.voice.phase)")
        await rig.say("second")
        check(rig.voice.preview?.text == "first second", "\(String(describing: rig.voice.preview))")
        await rig.release()
        check(rig.host.promptText == "first second", rig.host.promptText)
    }

    await test("coordinator: a second hold let go before the first lands records nothing") {
        let rig = Rig()
        rig.speech.finishGate = Gate()
        await rig.hold()
        await rig.say("first")
        await rig.release()
        await rig.hold()
        await rig.release()
        await rig.open(rig.speech.finishGate)
        check(rig.host.promptText == "first" && rig.speech.startCalls == 1, rig.host.promptText)
        check(rig.voice.phase == .idle, "\(rig.voice.phase)")
        rig.expectMessage("Keep holding until it says Listening.")
    }

    await test("coordinator: cancel closes the microphone once, however often it is called") {
        let rig = Rig()
        await rig.hold()
        await rig.say("words")
        rig.voice.cancel(because: "Clip was put away.")
        rig.expectMessage("Clip was put away.")
        rig.voice.cancel()
        rig.voice.cancel()
        check(rig.speech.session?.cancelCalls == 1, "cancels \(rig.speech.session?.cancelCalls ?? -1)")
        check(rig.host.announcements == ["Listening", "Clip was put away."], "\(rig.host.announcements)")
        rig.expectNothingAdded("")
    }

    await test("coordinator: cancel forgets a press that is not yet a hold") {
        let rig = Rig()
        rig.press()
        rig.voice.cancel()
        await rig.clock.advance(by: .seconds(1))
        await rig.release()
        check(rig.speech.calls == 0 && rig.host.hides == 0, "the press lived on")
    }

    await test("coordinator: words for a page that changed are not added") {
        let rig = Rig()
        rig.host.draft("Draft")
        rig.speech.finishGate = Gate()
        await rig.hold()
        await rig.say("words")
        await rig.release()
        rig.host.dictationTarget = "page two"
        check(rig.voice.preview == nil, "previewed on the other page")
        await rig.open(rig.speech.finishGate)
        rig.expectNothingAdded("Draft")
        rig.expectMessage("The page changed, so nothing was added.")
    }

    await test("coordinator: letting go of the coordinator closes the microphone") {
        let rig = Rig()
        await rig.hold()
        rig.host.onPresent = {}
        rig.host.onHide = {}
        rig.voice = nil
        await settle()
        check(!rig.speech.isMicrophoneOpen, "microphone open")
    }
}
