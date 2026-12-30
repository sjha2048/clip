// Hold-to-talk: what a held shortcut does from key down to words in the prompt. It knows the window
// only as `VoiceHost` and the engine only as `SpeechTranscriptionProvider`.
import Foundation

/// What the coordinator needs of the window. ConversationController conforms.
@MainActor
protocol VoiceHost: AnyObject {
    var isWindowVisible: Bool { get }
    func present()
    func hide(restoreFocus: Bool)
    /// Closes the menu or folder picker, takes the keyboard, focuses the prompt. Returns why the prompt
    /// cannot take words now (read-only session, a message still waiting to be sent), else nil.
    func prepareForDictation() -> String?
    /// The opening of the window (Invocation.id) that the prompt belongs to.
    var dictationTarget: String { get }
    var promptText: String { get }
    var promptSelection: NSRange { get }
    /// One undo step; leaves the caret after `text`.
    func replaceInPrompt(_ range: NSRange, with text: String)
    /// Phase or message changed: draw again.
    func voiceChanged()
    func announce(voice text: String)
}

enum VoicePhase: Equatable {
    case idle
    /// Held, not listening. The step is nil while the microphone is being opened.
    case preparing(SpeechSetupStep?)
    /// Sound is captured. Everything heard so far.
    case listening(String)
    /// The key is up; the last words are still coming.
    case finishing(String)
}

/// Something to tell after a hold. Stays until the next hold, typing, sending or hiding.
struct VoiceMessage: Equatable {
    let text: String
    let isError: Bool
    /// Where the problem can be fixed.
    var link: URL? = nil
}

struct VoiceTiming {
    var hold: Duration = .milliseconds(250)
    var start: Duration = .seconds(5)
    var capture: Duration = .seconds(120)
    var finish: Duration = .seconds(3)
}

@MainActor
final class VoiceCoordinator {
    weak var host: VoiceHost?
    /// Whether the keys are down now, whatever events have arrived.
    var isShortcutHeld: () -> Bool
    private(set) var phase = VoicePhase.idle
    private(set) var message: VoiceMessage?

    private let provider: any SpeechTranscriptionProvider
    private let clock: any Clock<Duration>
    private let timing: VoiceTiming
    private let locale: () -> Locale

    /// The hold whose key is down.
    private var pressing: Hold?
    /// The hold that `phase` shows. A callback for any other hold is stale.
    private var active: Hold?
    /// Held while `active` was still finishing. It starts once that one's words are in.
    private var waiting: Hold?

    init(
        provider: any SpeechTranscriptionProvider, clock: any Clock<Duration> = ContinuousClock(),
        timing: VoiceTiming = VoiceTiming(),
        // Not `Locale.current`, which is English in an app without translations.
        locale: @escaping () -> Locale = { Locale(identifier: Locale.preferredLanguages.first ?? "en-US") },
        isShortcutHeld: @escaping () -> Bool
    ) {
        self.provider = provider
        self.clock = clock
        self.timing = timing
        self.locale = locale
        self.isShortcutHeld = isShortcutHeld
    }

    isolated deinit {
        pressing?.threshold?.cancel()
        active?.drop()
    }

    var isActive: Bool { phase != .idle }
    var isAskingForAccess: Bool { phase == .preparing(.askingForMicrophone) }

    /// The draft with the live words in it, and where they are. Nil unless listening or finishing with words.
    var preview: (text: String, words: NSRange)? {
        let heard: String
        switch phase {
        case .listening(let text), .finishing(let text): heard = text
        case .idle, .preparing: return nil
        }
        let words = heard.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, let host, let anchor = active?.anchor, anchor.target == host.dictationTarget
        else { return nil }
        let draft = host.promptText
        let edit = DictationEdit.place(
            words, anchor: anchor.range, in: anchor.text, now: draft, selection: host.promptSelection)
        let lead = edit.text.hasPrefix(" ") ? 1 : 0
        return (
            (draft as NSString).replacingCharacters(in: edit.range, with: edit.text),
            NSRange(location: edit.range.location + lead, length: words.utf16.count))
    }

    // MARK: - The shortcut

    func pressed() {
        guard pressing == nil, let host else { return }
        let hold = Hold(wasVisible: host.isWindowVisible)
        // Before `pressing` is set: opening the window cancels voice, and must not cancel this press.
        if !hold.wasVisible { host.present() }
        pressing = hold
        hold.threshold = Task { [weak self, clock, timing] in
            try? await clock.sleep(for: timing.hold)
            if !Task.isCancelled { self?.held(hold) }
        }
    }

    func released() {
        guard let hold = pressing else { return }
        pressing = nil
        hold.isKeyDown = false
        hold.threshold?.cancel()
        if !hold.isHeld {
            // A tap. A window that was hidden has been shown already.
            if hold.wasVisible { host?.hide(restoreFocus: true) }
        } else if hold === active {
            if case .listening = phase {
                finish(hold)
            } else if hold.isOpening {
                settle(hold, telling: VoiceMessage(text: VoiceWording.keepHolding, isError: false))
            }
        }
    }

    private func held(_ hold: Hold) {
        guard hold === pressing else { return }
        // The main thread was busy and the release is still queued: it was a tap.
        guard isShortcutHeld() else { return released() }
        hold.isHeld = true
        message = nil
        if case .finishing = phase {
            waiting = hold
            host?.voiceChanged()
        } else {
            // An earlier hold still being set up gives way.
            active?.drop()
            begin(hold)
        }
    }

    // MARK: - One utterance

    private func begin(_ hold: Hold) {
        guard let host else { return }
        active = hold
        let reason = host.prepareForDictation()
        guard hold === active else { return }
        if let reason { return settle(hold, telling: VoiceMessage(text: reason, isError: false)) }
        hold.anchor = Anchor(target: host.dictationTarget, text: host.promptText, range: host.promptSelection)
        show(.preparing(nil))
        hold.work = Task { [weak self] in await self?.start(hold) }
    }

    private func start(_ hold: Hold) async {
        guard hold === active else { return }
        let provider = provider
        let locale = locale()
        let readiness = await provider.readiness(for: locale)
        guard hold === active else { return }
        switch readiness {
        case .unavailable(let problem):
            return fail(hold, problem)
        case .ready:
            guard hold.isKeyDown else {
                return settle(hold, telling: VoiceMessage(text: VoiceWording.keepHolding, isError: false))
            }
        case .needsSetup:
            hold.isSettingUp = true
            do {
                try await provider.prepare(for: locale) { [weak self] step in
                    Task { @MainActor in self?.reached(step, in: hold) }
                }
            } catch {
                return fail(hold, error)
            }
            hold.isSettingUp = false
            guard hold === active else { return }
            // Setup can outlast the hold by far. The microphone opens only for keys that are down.
            guard hold.isKeyDown, isShortcutHeld() else {
                return settle(hold, telling: VoiceMessage(text: VoiceWording.readyAgain, isError: false))
            }
            show(.preparing(nil))
        }

        hold.isOpening = true
        let started = await bounded(timing.start, late: { $0.cancel() }) {
            try await provider.startSession(for: locale)
        }
        hold.isOpening = false
        guard hold === active else {
            if case .success(let session) = started { session.cancel() }
            return
        }
        switch started {
        case .success(let session): listen(hold, session)
        case .failure(let error): fail(hold, error)
        case nil: settle(hold, telling: VoiceMessage(text: VoiceWording.notStarted, isError: true))
        }
    }

    private func reached(_ step: SpeechSetupStep, in hold: Hold) {
        guard hold === active, hold.isSettingUp else { return }
        show(.preparing(step))
    }

    private func listen(_ hold: Hold, _ session: any SpeechTranscriptionSession) {
        hold.session = session
        show(.listening(""))
        host?.announce(voice: VoiceWording.status(phase))
        hold.reading = Task { [weak self] in
            do {
                for try await heard in session.updates { self?.heard(heard, in: hold) }
            } catch {
                self?.stoppedListening(hold, error)
            }
        }
        hold.limit = Task { [weak self, clock, timing] in
            try? await clock.sleep(for: timing.capture)
            if !Task.isCancelled { self?.reachedLimit(hold) }
        }
    }

    private func heard(_ text: String, in hold: Hold) {
        guard hold === active else { return }
        hold.heard = text
        switch phase {
        case .listening: show(.listening(text))
        case .finishing: show(.finishing(text))
        case .idle, .preparing: break
        }
    }

    private func stoppedListening(_ hold: Hold, _ error: any Error) {
        // Once the key is up, `finish` decides what becomes of the utterance.
        guard hold === active, case .listening = phase else { return }
        fail(hold, error)
    }

    private func reachedLimit(_ hold: Hold) {
        guard hold === active, case .listening = phase else { return }
        finish(hold, note: VoiceWording.stopped(after: timing.capture))
    }

    private func finish(_ hold: Hold, note: String? = nil) {
        guard let session = hold.session else { return }
        hold.limit?.cancel()
        show(.finishing(hold.heard))
        hold.work = Task { [weak self] in await self?.drain(hold, session, note: note) }
    }

    private func drain(_ hold: Hold, _ session: any SpeechTranscriptionSession, note: String?) async {
        guard hold === active else { return }
        let finished = await bounded(timing.finish) { try await session.finish() }
        guard hold === active else { return }
        if case .success(let words) = finished {
            hold.session = nil
            settle(hold, adding: words, telling: note.map { VoiceMessage(text: $0, isError: false) })
        } else {
            // Hung or failed: what was on screen is better than nothing.
            settle(hold, adding: hold.heard, telling: VoiceMessage(text: VoiceWording.incomplete, isError: false))
        }
    }

    private func fail(_ hold: Hold, _ error: any Error) {
        let problem = error as? SpeechProblem ?? .interrupted
        settle(hold, telling: VoiceMessage(
            text: VoiceWording.problem(problem), isError: true, link: VoiceWording.link(problem)))
    }

    /// The hold on screen is over: closes what it still has open, adds its words, says what there is to
    /// say and starts the hold that waited for it.
    private func settle(_ hold: Hold, adding words: String? = nil, telling note: VoiceMessage? = nil) {
        guard hold === active else { return }
        active = nil
        hold.drop()
        phase = .idle
        var note = note
        var added: String?
        if let words = words?.trimmingCharacters(in: .whitespacesAndNewlines), let host, let anchor = hold.anchor {
            if words.isEmpty {
                note = VoiceMessage(text: VoiceWording.nothingHeard, isError: false)
            } else if host.dictationTarget != anchor.target {
                note = VoiceMessage(text: VoiceWording.pageChanged, isError: false)
            } else {
                let edit = DictationEdit.place(
                    words, anchor: anchor.range, in: anchor.text, now: host.promptText,
                    selection: host.promptSelection)
                host.replaceInPrompt(edit.range, with: edit.text)
                added = words
            }
        }
        // After the insertion: typing dismisses a message, and this one is about the words just typed.
        message = note
        host?.voiceChanged()
        if let added { host?.announce(voice: VoiceWording.added(added)) }
        if let note { host?.announce(voice: note.text) }
        if let next = waiting {
            waiting = nil
            begin(next)
        }
    }

    // MARK: - Ending from outside

    /// True when it cancelled something.
    func escape() -> Bool {
        guard isActive else { return false }
        cancel()
        return true
    }

    /// Window hidden, other session, sleep, quit. Closes the microphone, adds nothing, forgets a pending hold.
    func cancel(because message: String? = nil) {
        let wasActive = isActive
        let hadMessage = self.message != nil
        pressing?.threshold?.cancel()
        pressing = nil
        waiting = nil
        active?.drop()
        active = nil
        phase = .idle
        self.message = wasActive ? message.map { VoiceMessage(text: $0, isError: false) } : nil
        guard wasActive || hadMessage else { return }
        host?.voiceChanged()
        if wasActive { host?.announce(voice: message ?? VoiceWording.cancelled) }
    }

    func dismissMessage() {
        guard message != nil else { return }
        message = nil
        host?.voiceChanged()
    }

    // MARK: - Helpers

    private func show(_ next: VoicePhase) {
        guard phase != next else { return }
        phase = next
        host?.voiceChanged()
    }

    /// The result of `call`, or nil when `limit` passes first. A call that ignores cancellation is left
    /// behind rather than waited for, and `late` gets what it returns after all. A task group would wait.
    private func bounded<Value: Sendable>(
        _ limit: Duration, late: @escaping @MainActor (Value) -> Void = { _ in },
        _ call: @escaping @MainActor () async throws -> Value
    ) async -> Result<Value, any Error>? {
        let first = FirstResult<Result<Value, any Error>?>()
        let work = Task {
            do {
                let value = try await call()
                if !first.offer(.success(value)) { late(value) }
            } catch {
                first.offer(.failure(error))
            }
        }
        let timer = Task { [clock] in
            try? await clock.sleep(for: limit)
            if !Task.isCancelled { first.offer(nil) }
        }
        defer {
            work.cancel()
            timer.cancel()
        }
        return await withTaskCancellationHandler {
            await first.value()
        } onCancel: {
            work.cancel()
        }
    }
}

/// Where the words of a hold go, as the prompt was when it began.
private struct Anchor {
    let target: String
    let text: String
    let range: NSRange
}

/// One press of the shortcut, from key down until its words are in or it is dropped.
@MainActor
private final class Hold {
    let wasVisible: Bool
    var isKeyDown = true
    /// Down long enough to be a hold, not a tap.
    var isHeld = false
    var isSettingUp = false
    var isOpening = false
    var anchor: Anchor?
    var session: (any SpeechTranscriptionSession)?
    var heard = ""
    var threshold: Task<Void, Never>?
    /// Setting up and opening the microphone, then finishing.
    var work: Task<Void, Never>?
    var reading: Task<Void, Never>?
    var limit: Task<Void, Never>?

    init(wasVisible: Bool) {
        self.wasVisible = wasVisible
    }

    /// Closes the microphone and stops everything under way.
    func drop() {
        work?.cancel()
        reading?.cancel()
        limit?.cancel()
        session?.cancel()
        session = nil
    }
}

/// Takes the first value offered and refuses the rest, so that their owner can clean up.
@MainActor
private final class FirstResult<Value: Sendable> {
    private var taken: Value?
    private var waiter: CheckedContinuation<Value, Never>?

    @discardableResult
    func offer(_ value: Value) -> Bool {
        guard taken == nil else { return false }
        taken = value
        waiter?.resume(returning: value)
        waiter = nil
        return true
    }

    func value() async -> Value {
        if let taken { return taken }
        return await withCheckedContinuation { waiter = $0 }
    }
}

/// Where an utterance goes in a draft that may have changed since the hold began.
enum DictationEdit {
    private static let opening: Set<Character> = ["(", "[", "{", "“", "‘", "«", "（", "「", "『"]
    private static let closing: Set<Character> = [
        ".", ",", ";", ":", "!", "?", "%", ")", "]", "}", "…", "”", "’", "»",
        "。", "、", "！", "？", "：", "；", "，", "）", "」", "』",
    ]
    /// The same character opens and closes these; what stands on its other side tells which.
    private static let quotes: Set<Character> = ["\"", "'"]

    /// All NSRange values are UTF-16.
    static func place(
        _ words: String, anchor: NSRange, in old: String, now new: String, selection: NSRange
    ) -> (range: NSRange, text: String) {
        let draft = new as NSString
        let range = target(anchor, old, new, selection)
        let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = words.first else { return (NSRange(location: NSMaxRange(range), length: 0), "") }
        var text = words
        if needsSpace(before: range.location, in: draft), !closing.contains(first) { text = " " + text }
        if needsSpace(after: NSMaxRange(range), in: draft) { text += " " }
        return (range, text)
    }

    /// The anchor, moved past edits before it. Never a range that takes away what was typed meanwhile.
    private static func target(_ anchor: NSRange, _ old: String, _ new: String, _ selection: NSRange) -> NSRange {
        // By code unit: `==` on strings calls two spellings of an accent equal, and their offsets differ.
        let before = Array(old.utf16)
        let after = Array(new.utf16)
        if before == after { return anchor }
        let shortest = min(before.count, after.count)
        var prefix = 0
        while prefix < shortest, before[prefix] == after[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < shortest - prefix, before[before.count - 1 - suffix] == after[after.count - 1 - suffix] {
            suffix += 1
        }
        let draft = new as NSString
        var moved: NSRange?
        if prefix > NSMaxRange(anchor) {
            moved = anchor
        } else if before.count - suffix < anchor.location {
            moved = NSRange(location: anchor.location + after.count - before.count, length: anchor.length)
        }
        if let moved, isBoundary(moved.location, in: draft), isBoundary(NSMaxRange(moved), in: draft) {
            return moved
        }
        var end = min(NSMaxRange(selection), draft.length)
        if !isBoundary(end, in: draft) { end = NSMaxRange(draft.rangeOfComposedCharacterSequence(at: end)) }
        return NSRange(location: end, length: 0)
    }

    /// False inside a surrogate pair, an accented letter or a joined emoji.
    private static func isBoundary(_ index: Int, in draft: NSString) -> Bool {
        index <= 0 || index >= draft.length || draft.rangeOfComposedCharacterSequence(at: index).location == index
    }

    private static func character(at index: Int, in draft: NSString) -> Character? {
        guard index >= 0, index < draft.length else { return nil }
        return draft.substring(with: draft.rangeOfComposedCharacterSequence(at: index)).first
    }

    private static func needsSpace(before location: Int, in draft: NSString) -> Bool {
        guard location > 0, let previous = character(at: location - 1, in: draft) else { return false }
        if previous.isWhitespace || opening.contains(previous) { return false }
        guard quotes.contains(previous) else { return true }
        let start = draft.rangeOfComposedCharacterSequence(at: location - 1).location
        guard let earlier = character(at: start - 1, in: draft) else { return false }
        return !(earlier.isWhitespace || opening.contains(earlier))
    }

    private static func needsSpace(after location: Int, in draft: NSString) -> Bool {
        guard let next = character(at: location, in: draft) else { return false }
        if next.isWhitespace || closing.contains(next) { return false }
        guard quotes.contains(next) else { return true }
        let end = NSMaxRange(draft.rangeOfComposedCharacterSequence(at: location))
        guard let later = character(at: end, in: draft) else { return false }
        return !(later.isWhitespace || closing.contains(later))
    }
}

/// Everything hold-to-talk says.
enum VoiceWording {
    static let cancelled = "Dictation cancelled"
    static let keepHolding = "Keep holding until it says Listening."
    static let readyAgain = "Ready. Hold again to talk."
    static let notStarted = "The microphone didn't start. Hold again."
    static let incomplete = "The last words may be missing. Check the text."
    static let nothingHeard = "Didn't hear anything."
    static let pageChanged = "The page changed, so nothing was added."

    /// The footer's left side. Empty when idle.
    static func status(_ phase: VoicePhase) -> String {
        switch phase {
        case .idle: return ""
        case .preparing(nil): return "Getting ready…"
        case .preparing(.askingForMicrophone?): return "Allow the microphone"
        case .preparing(.downloadingModel(let fraction)?):
            let status = "Getting speech model…"
            guard let fraction else { return status }
            return "\(status) \(Int((min(max(fraction, 0), 1) * 100).rounded(.down)))%"
        case .listening: return "Listening"
        case .finishing: return "Adding your words…"
        }
    }

    /// The footer's right side. Empty when idle.
    static func hints(_ phase: VoicePhase) -> String {
        switch phase {
        case .idle: return ""
        case .listening: return "Release Add · Esc Cancel"
        case .preparing, .finishing: return "Esc Cancel"
        }
    }

    /// After "Don't Allow" macOS never asks again, so the message opens the setting itself.
    static func link(_ problem: SpeechProblem) -> URL? {
        guard problem == .microphoneDenied else { return nil }
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
    }

    static func problem(_ problem: SpeechProblem) -> String {
        switch problem {
        case .microphoneDenied:
            return "Clip isn't allowed to use the microphone. Open Microphone settings"
        case .noMicrophone:
            return "No microphone found. Connect one and hold again."
        case .unsupportedDevice:
            return "This Mac can't turn speech into text by itself, and Clip never sends sound elsewhere. "
                + "You can still type."
        case .unsupportedLanguage:
            return "Clip can't listen in your Mac's language yet. You can still type."
        case .modelUnavailable:
            return "Couldn't download the speech model. Check the connection and hold again."
        case .interrupted:
            return "The microphone stopped. Nothing was added."
        }
    }

    static func added(_ words: String) -> String {
        "Added: \(AnnouncementPlanner.shorten(words, limit: 160))"
    }

    static func stopped(after limit: Duration) -> String {
        let seconds = Int(limit.components.seconds)
        let (count, unit) = seconds % 60 == 0 ? (seconds / 60, "minute") : (seconds, "second")
        let spelled = NumberFormatter()
        spelled.locale = Locale(identifier: "en_US")
        spelled.numberStyle = .spellOut
        let number = spelled.string(from: NSNumber(value: count)) ?? "\(count)"
        return "Stopped after \(number) \(unit)\(count == 1 ? "" : "s")."
    }
}
