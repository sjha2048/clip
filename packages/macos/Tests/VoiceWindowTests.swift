// Hold-to-talk in the real window, offscreen: the prompt, its drafts and what reaches the daemon, with the
// coordinator, a fake engine and a clock the test moves.
import AppKit

/// Keeps everything the window sends.
@MainActor
private final class VoiceRecorder: @MainActor DaemonSending {
    var invocationId = ""
    var conversationId = ""
    var messages: [ClientMessage] = []

    func send(_ message: ClientMessage, completion: (@MainActor @Sendable (Bool) -> Void)?) {
        messages.append(message)
        if case .invoke(let id, _, _, _) = message { invocationId = id }
        if case .conversationStart(let id, _, _, _) = message { conversationId = id }
    }

    /// The text of every message that would set an agent to work.
    var prompts: [String] {
        messages.compactMap {
            switch $0 {
            case .conversationStart(_, _, let prompt, _): prompt
            case .conversationPrompt(_, let prompt, _): prompt
            default: nil
            }
        }
    }

    var encoded: String {
        messages.map { String(decoding: (try? JSONEncoder().encode($0)) ?? Data(), as: UTF8.self) }.joined()
    }
}

/// A second engine that behaves unlike the first: it needs a model, rewrites words it already sent and
/// ends with other text than its last snapshot.
@MainActor
private final class RevisingSpeech: SpeechTranscriptionProvider {
    private var isReady = false

    func readiness(for locale: Locale) async -> SpeechReadiness { isReady ? .ready : .needsSetup }

    func prepare(for locale: Locale, onStep: @escaping @Sendable (SpeechSetupStep) -> Void) async throws {
        onStep(.downloadingModel(nil))
        isReady = true
    }

    func startSession(for locale: Locale) async throws -> any SpeechTranscriptionSession { Session() }

    private final class Session: SpeechTranscriptionSession {
        let updates: AsyncThrowingStream<String, any Error>
        private let stream: AsyncThrowingStream<String, any Error>.Continuation

        init() {
            (updates, stream) = AsyncThrowingStream.makeStream(of: String.self, throwing: (any Error).self)
            stream.yield("eye scream")
            stream.yield("ice cream")
        }

        func finish() async throws -> String {
            stream.finish()
            return "Ice cream."
        }

        func cancel() { stream.finish() }
    }
}

@MainActor
private final class WindowRig {
    let speech = FakeSpeech()
    let clock = ManualClock()
    let daemon = VoiceRecorder()
    let draftFile = FileManager.default.temporaryDirectory
        .appendingPathComponent("clip-voice-\(UUID().uuidString)/drafts.json")
    let store: DraftStore
    var keysDown = false
    var voice: VoiceCoordinator!
    var controller: ConversationController!

    init(provider: (any SpeechTranscriptionProvider)? = nil) {
        store = DraftStore(fileURL: draftFile)
        voice = VoiceCoordinator(
            provider: provider ?? speech, clock: clock, isShortcutHeld: { [unowned self] in keysDown })
        controller = ConversationController(daemon: daemon, draftStore: store, voice: voice)
        controller.offscreen = true
        controller.extensionSetUp = { false }
        controller.fixtureSource = ("Google Chrome", .tab(url: Self.url, title: "Model picker"))
        controller.present()
    }

    deinit { try? FileManager.default.removeItem(at: draftFile.deletingLastPathComponent()) }

    var prompt: NSTextView { controller.view.promptView }
    var text: String { prompt.string }

    /// The second text view over the prompt, which holds the live words.
    var preview: NSTextView? {
        controller.view.subviews.first { $0.className.hasSuffix("PreviewScrollView") }
            .flatMap { ($0 as? NSScrollView)?.documentView as? NSTextView }
    }

    var footer: [NSTextField] { controller.view.subviews.compactMap { $0 as? NSTextField } }
    var offersToTalk: Bool {
        controller.view.layoutSubtreeIfNeeded()
        return footer.contains { !$0.isHidden && $0.stringValue.hasPrefix("Hold ⌥Space Talk · ") }
    }

    /// What is on disk for the page.
    var draftOnDisk: String? {
        store.flush()
        return DraftStore(fileURL: draftFile).load()["t"]?.text
    }

    var fileContents: String {
        store.flush()
        return (try? String(contentsOf: draftFile, encoding: .utf8)) ?? ""
    }

    // MARK: - The daemon

    private static let url = "https://github.com/example/clip/pull/11"
    private static let read: [String: Any] = [
        "state": "full", "url": url, "chars": 100, "parts": [String](), "readAt": 0,
    ]

    func deliver(_ message: [String: Any]) {
        do {
            let data = try JSONSerialization.data(withJSONObject: message)
            controller.handle(try JSONDecoder().decode(ServerMessage.self, from: data))
        } catch {
            check(false, "bad fixture: \(error)")
        }
    }

    func bind(sessions: [[String: Any]] = []) {
        deliver(["type": "invoked", "result": [
            "snapshot": ["title": "Model picker"], "read": Self.read, "invocationId": daemon.invocationId,
            "bindingStatus": "bound", "pendingChanges": [Any](),
            "task": ["taskId": "t", "kind": "github-pr", "label": "clip#11", "pendingChanges": [Any]()],
        ] as [String: Any]])
        deliver(["type": "task_folder", "taskId": "t", "folder": ["path": "/tmp/clip", "automatic": "/tmp/clip"]])
        list(sessions)
    }

    func list(_ sessions: [[String: Any]]) {
        deliver(["type": "conversation_list", "taskId": "t", "page": sessions, "elsewhere": [Any]()])
    }

    func session(_ id: String, _ extra: [String: Any] = [:]) -> [String: Any] {
        var row: [String: Any] = [
            "conversationId": id, "taskId": "t", "title": "Review", "status": "idle", "pageLabel": "clip #11",
            "lastActiveAt": Date().timeIntervalSince1970 * 1000,
        ]
        row.merge(extra) { $1 }
        return row
    }

    /// A conversation on screen, with what it took to get there forgotten.
    func converse(_ status: String) {
        bind()
        type("first")
        pressReturn()
        deliver(["type": "conversation_opened", "state": [
            "conversationId": daemon.conversationId, "taskId": "t", "title": "first", "agent": "omp",
            "model": "Sonnet", "status": status, "requests": [Any](), "read": Self.read,
            "folder": ["path": "/tmp/clip", "worktree": true],
        ] as [String: Any], "items": [["id": "m1", "kind": "message", "text": "first"]]])
        daemon.messages = []
    }

    // MARK: - The person

    func type(_ text: String) {
        prompt.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
    }

    func pressReturn() {
        _ = controller.textView(prompt, doCommandBy: #selector(NSResponder.insertNewline(_:)))
    }

    func press() {
        keysDown = true
        voice.pressed()
    }

    func hold() async {
        press()
        await clock.advance(by: .milliseconds(250))
    }

    func say(_ words: String) async {
        speech.session?.send(words)
        await settle()
    }

    func release() async {
        keysDown = false
        voice.released()
        await settle()
    }

    func dictate(_ words: String) async {
        await hold()
        await say(words)
        await release()
    }

    func open(_ gate: Gate?) async {
        gate?.open()
        await settle()
    }

    /// Cancelled: no microphone left, nothing sent.
    func expectCancelled(_ context: String) {
        check(voice.phase == .idle, "\(context): phase is \(voice.phase)")
        check(!speech.isMicrophoneOpen, "\(context): the microphone is still open")
        check(daemon.prompts.isEmpty, "\(context): sent \(daemon.prompts)")
    }
}

/// Byte for byte: `==` calls two spellings of an accent equal.
private func same(_ a: String?, _ b: String) -> Bool { a.map { Array($0.utf8) == Array(b.utf8) } ?? false }

@MainActor
func runVoiceWindowTests() async {
    await test("window: live words stay out of the prompt, the drafts file and the daemon") {
        let rig = WindowRig()
        rig.bind()
        rig.type("Draft.")
        await rig.hold()
        await rig.say("zebra crossing")
        check(rig.text == "Draft.", "prompt is \(rig.text)")
        check(rig.preview?.string == "Draft. zebra crossing", "preview is \(rig.preview?.string ?? "nil")")
        check(rig.preview?.enclosingScrollView?.isHidden == false, "preview is hidden")
        check(rig.prompt.enclosingScrollView?.alphaValue == 0, "the prompt shows through")
        check(rig.prompt.enclosingScrollView?.isHidden == false, "a hidden prompt loses the keyboard")
        rig.controller.view.layoutSubtreeIfNeeded()
        check(
            rig.preview?.enclosingScrollView?.frame == rig.prompt.enclosingScrollView?.frame,
            "the preview is not where the prompt is")
        check(!rig.fileContents.contains("zebra"), "on disk: \(rig.fileContents)")
        check(!rig.daemon.encoded.contains("zebra"), "told the daemon")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")

        await rig.release()
        check(rig.text == "Draft. zebra crossing", "prompt is \(rig.text)")
        check(rig.preview?.enclosingScrollView?.isHidden == true, "preview stayed")
        check(rig.prompt.enclosingScrollView?.alphaValue == 1, "the prompt stayed invisible")
        check(rig.draftOnDisk == "Draft. zebra crossing", "on disk: \(rig.draftOnDisk ?? "nil")")
        check(!rig.daemon.encoded.contains("zebra"), "told the daemon")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: words go in at a caret in the middle of the draft") {
        let rig = WindowRig()
        rig.bind()
        rig.type("Fix the bug today")
        rig.prompt.setSelectedRange(NSRange(location: "Fix the bug".utf16.count, length: 0))
        await rig.dictate("in the picker")
        check(rig.text == "Fix the bug in the picker today", "prompt is \(rig.text)")
        check(
            rig.prompt.selectedRange() == NSRange(location: "Fix the bug in the picker".utf16.count, length: 0),
            "caret at \(rig.prompt.selectedRange())")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: words replace the selection, and one undo brings the draft back") {
        let rig = WindowRig()
        // The app gives typing and dictation a run loop turn each, and so an undo step each. A test
        // cannot turn the run loop, so it closes the steps itself.
        guard let undo = rig.prompt.undoManager else { return check(false, "no undo manager") }
        undo.groupsByEvent = false
        rig.bind()
        let draft = "Ship it 👩‍👩‍👧 today, café."
        undo.beginUndoGrouping()
        rig.type(draft)
        undo.endUndoGrouping()
        let selected = (draft as NSString).range(of: "today")
        rig.prompt.setSelectedRange(selected)
        undo.beginUndoGrouping()
        await rig.dictate("tomorrow")
        undo.endUndoGrouping()
        check(rig.text == "Ship it 👩‍👩‍👧 tomorrow, café.", "prompt is \(rig.text)")
        undo.undo()
        check(same(rig.text, draft), "after undo: \(rig.text)")
        check(rig.prompt.selectedRange() == selected, "selection is \(rig.prompt.selectedRange())")
        check(rig.draftOnDisk == draft, "on disk: \(rig.draftOnDisk ?? "nil")")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: what is typed during a hold is kept") {
        let rig = WindowRig()
        rig.bind()
        rig.type("Fix it")
        await rig.hold()
        await rig.say("now")
        rig.type(" please")
        check(rig.preview?.string == "Fix it please now", "preview is \(rig.preview?.string ?? "nil")")
        check(rig.voice.isActive, "typing ended the hold")
        await rig.release()
        check(rig.text == "Fix it please now", "prompt is \(rig.text)")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: Return sends and queues nothing while voice is active, then sends once") {
        let rig = WindowRig()
        rig.bind()
        rig.type("Do the thing")
        rig.speech.startGate = Gate()
        rig.speech.finishGate = Gate()
        await rig.hold()
        check(rig.voice.phase == .preparing(nil), "phase \(rig.voice.phase)")
        rig.pressReturn()
        await rig.open(rig.speech.startGate)
        await rig.say("now")
        check(rig.voice.phase == .listening("now"), "phase \(rig.voice.phase)")
        rig.pressReturn()
        await rig.release()
        check(rig.voice.phase == .finishing("now"), "phase \(rig.voice.phase)")
        rig.pressReturn()
        check(rig.daemon.prompts.isEmpty && rig.text == "Do the thing", "sent \(rig.daemon.prompts)")
        await rig.open(rig.speech.finishGate)
        check(rig.text == "Do the thing now", "prompt is \(rig.text)")
        check(rig.daemon.prompts.isEmpty, "sent by itself: \(rig.daemon.prompts)")
        rig.pressReturn()
        check(rig.daemon.prompts == ["Do the thing now"], "sent \(rig.daemon.prompts)")
    }

    await test("window: Return during a hold queues nothing for a page still being read") {
        let rig = WindowRig()
        rig.type("Explain this")
        await rig.hold()
        await rig.say("briefly")
        rig.pressReturn()
        await rig.release()
        rig.bind()
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
        check(rig.text == "Explain this briefly", "prompt is \(rig.text)")
        rig.pressReturn()
        check(rig.daemon.prompts == ["Explain this briefly"], "sent \(rig.daemon.prompts)")
    }

    await test("window: a page that binds mid-hold brings its draft and keeps listening") {
        let rig = WindowRig()
        rig.bind()
        rig.type("Keep this.")
        rig.controller.hide(restoreFocus: false)
        rig.controller.present()
        await rig.hold()
        await rig.say("And that.")
        rig.bind()
        check(rig.voice.phase == .listening("And that."), "phase \(rig.voice.phase)")
        check(rig.text == "Keep this.", "prompt is \(rig.text)")
        check(rig.preview?.string == "Keep this. And that.", "preview is \(rig.preview?.string ?? "nil")")
        await rig.release()
        check(rig.text == "Keep this. And that.", "prompt is \(rig.text)")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: a busy agent gets nothing until Return, which goes the held way") {
        let rig = WindowRig()
        rig.converse("working")
        await rig.dictate("then run the tests")
        check(rig.text == "then run the tests", "prompt is \(rig.text)")
        check(rig.daemon.messages.isEmpty, "sent \(rig.daemon.encoded)")
        rig.pressReturn()
        check(rig.daemon.prompts == ["then run the tests"], "sent \(rig.daemon.prompts)")
        check(rig.text.isEmpty, "prompt is \(rig.text)")
    }

    await test("window: Escape cancels the hold first and hides second") {
        let rig = WindowRig()
        rig.bind()
        rig.type("Half a thought")
        await rig.hold()
        await rig.say("zebra")
        rig.controller.panel.onEscape()
        rig.expectCancelled("first Escape")
        check(rig.text == "Half a thought", "prompt is \(rig.text)")
        rig.controller.panel.onEscape()
        check(rig.text.isEmpty, "the window did not hide: \(rig.text)")
        check(rig.draftOnDisk == "Half a thought", "on disk: \(rig.draftOnDisk ?? "nil")")
        await rig.release()
        rig.expectCancelled("release")
    }

    // Both spellings of an accent, and spaces nobody would keep by accident.
    let draft = "  Cafe\u{301} and café 👩‍👩‍👧\n\tstay  exactly "
    let departures: [(String, @MainActor (WindowRig) -> Void, @MainActor (WindowRig) -> String?)] = [
        ("hiding", { $0.controller.hide(restoreFocus: false) }, { rig in
            rig.controller.present()
            rig.bind(sessions: [rig.session("c1")])
            return rig.text
        }),
        ("picking a session", { $0.controller.view.sessions.onPick("c1") }, { $0.text }),
        ("⌘N", { $0.controller.view.onNewSession() }, { $0.text }),
        ("opening another task", { $0.controller.open(taskId: "other") }, { $0.draftOnDisk }),
        ("sleep", { _ in
            NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.willSleepNotification, object: nil)
        }, { $0.text }),
    ]
    for (name, leave, kept) in departures {
        await test("window: \(name) mid-hold cancels and keeps the draft byte for byte") {
            let rig = WindowRig()
            rig.bind(sessions: [rig.session("c1")])
            rig.type(draft)
            await rig.hold()
            await rig.say("zebra")
            leave(rig)
            rig.expectCancelled(name)
            await rig.release()
            rig.expectCancelled("\(name), release")
            let now = kept(rig)
            check(same(now, draft), "draft became \(now.map { $0.debugDescription } ?? "nil")")
            check(!rig.fileContents.contains("zebra"), "on disk: \(rig.fileContents)")
        }
    }

    await test("window: a session that turns read-only mid-hold still gets the words, then refuses") {
        let rig = WindowRig()
        rig.converse("idle")
        await rig.hold()
        await rig.say("keep these words")
        rig.list([rig.session(rig.daemon.conversationId, ["readOnly": "This session is open in your terminal."])])
        await rig.release()
        check(rig.text == "keep these words", "prompt is \(rig.text)")
        await rig.hold()
        check(
            rig.voice.message?.text == "This session is open in your terminal. ⌘N starts a new session.",
            "message is \(rig.voice.message?.text ?? "nil")")
        check(!rig.speech.isMicrophoneOpen && rig.text == "keep these words", "it listened")
        await rig.release()
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: a question that arrives while listening does not take the keyboard") {
        let rig = WindowRig()
        rig.converse("running")
        let panel = rig.controller.panel
        panel.makeFirstResponder(rig.prompt)
        await rig.hold()
        rig.deliver(["type": "conversation_state", "state": [
            "conversationId": rig.daemon.conversationId, "taskId": "t", "title": "first", "agent": "omp",
            "status": "waiting", "read": ["state": "full", "url": "u", "chars": 1, "parts": [String](), "readAt": 0],
            "folder": ["path": "/tmp/clip", "worktree": true],
            "requests": [[
                "id": "q1", "kind": "question", "message": "Which key?",
                "fields": [["name": "key", "label": "Key", "required": true, "type": "text"]],
            ] as [String: Any]],
        ] as [String: Any]])
        guard let card = rig.controller.view.cards.first as? QuestionCard else {
            check(false, "no question card")
            return
        }
        // What the window does for a new question, except offscreen.
        rig.controller.focusIfIdle(card)
        check(panel.firstResponder === rig.prompt, "the question took the keyboard")
        await rig.say("use tab")
        await rig.release()
        check(rig.text == "use tab", "prompt is \(rig.text.debugDescription)")
        // With nothing typed or said it does take it, so the check above can fail.
        rig.prompt.string = ""
        rig.controller.focusIfIdle(card)
        check(panel.firstResponder !== rig.prompt, "the question never takes the keyboard")
    }

    await test("window: only a refused microphone shows its message as a link") {
        for problem: SpeechProblem in [.microphoneDenied, .noMicrophone] {
            let rig = WindowRig()
            rig.bind()
            rig.speech.startError = problem
            await rig.hold()
            let denied = problem == .microphoneDenied
            let words = VoiceWording.problem(problem)
            guard let line = rig.footer.first(where: { $0.stringValue.hasPrefix(words) }) else {
                check(false, "\(problem): the message is not shown")
                continue
            }
            check(line.stringValue == (denied ? "\(words)  ↗" : words), "shows \(line.stringValue)")
            check(line.isAccessibilityElement() == denied, "\(problem): pressable is \(!denied)")
            check((line.accessibilityRole() == .link) == denied, "\(problem): link role is \(!denied)")
            check(!denied || !line.mouseDownCanMoveWindow, "a click on the link moves the window")
            await rig.release()
        }
    }

    await test("window: another engine needs no other change") {
        let rig = WindowRig(provider: RevisingSpeech())
        rig.bind()
        rig.type("Buy")
        await rig.hold()
        await settle()
        check(rig.preview?.string == "Buy ice cream", "preview is \(rig.preview?.string ?? "nil")")
        check(rig.text == "Buy", "prompt is \(rig.text)")
        await rig.release()
        check(rig.text == "Buy Ice cream.", "prompt is \(rig.text)")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: the hint to talk shows over an empty prompt and never crowds the footer") {
        let scale = Theme.scale
        Theme.setScale(1.6, persist: false)
        defer { Theme.setScale(scale, persist: false) }
        let rig = WindowRig()
        rig.bind()
        check(rig.offersToTalk, "no hint on the start screen")
        rig.type("a")
        check(!rig.offersToTalk, "the hint stayed over typed text")
        rig.prompt.setSelectedRange(NSRange(location: 0, length: 1))
        rig.type("")
        check(rig.offersToTalk, "the hint did not come back")

        rig.converse("idle")
        for width in [520.0, 900.0] {
            var frame = rig.controller.panel.frame
            frame.size.width = width
            rig.controller.panel.setFrame(frame, display: false)
            rig.controller.view.needsLayout = true
            rig.controller.view.layoutSubtreeIfNeeded()
            check(rig.offersToTalk == (width == 900), "at \(width): hint shown is \(rig.offersToTalk)")
            for label in rig.footer where label.stringValue.contains("Esc Hide") {
                let needed = label.attributedStringValue.size().width
                check(label.frame.width >= needed, "at \(width): hints need \(needed), have \(label.frame.width)")
            }
        }
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }

    await test("window: a key that never went down here does not repeat into the prompt") {
        let rig = WindowRig()
        rig.bind()
        let panel = rig.controller.panel
        panel.makeFirstResponder(rig.prompt)
        @MainActor func key(_ type: NSEvent.EventType, _ characters: String, _ code: UInt16, repeats: Bool = false) {
            guard let event = NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber,
                context: nil, characters: characters, charactersIgnoringModifiers: characters,
                isARepeat: repeats, keyCode: code)
            else { return check(false, "no key event") }
            panel.sendEvent(event)
        }
        key(.keyDown, " ", 49, repeats: true)
        check(rig.text.isEmpty, "the held shortcut typed \(rig.text.debugDescription)")
        key(.keyDown, "a", 0)
        key(.keyDown, "a", 0, repeats: true)
        check(rig.text == "aa", "prompt is \(rig.text.debugDescription)")
        key(.keyUp, "a", 0)
        key(.keyDown, "a", 0, repeats: true)
        check(rig.text == "aa", "prompt is \(rig.text.debugDescription)")
        check(rig.daemon.prompts.isEmpty, "sent \(rig.daemon.prompts)")
    }
}
