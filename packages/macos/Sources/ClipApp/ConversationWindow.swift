// The one window of ADR 0005: a prompt that grows into a conversation. The daemon keeps the
// conversation; this draws what it sends and forwards what the user does.
import AppKit

@MainActor
final class ConversationController: NSObject, NSTextViewDelegate, NSWindowDelegate, VoiceHost {
    private static let baseWidth: CGFloat = 680
    private static let draftFile = ClipPaths.stateDir.appendingPathComponent("drafts.json")
    /// Key codes of 1…9, which are the same keys on every layout.
    private static let digitKeys: [UInt16] = [18, 19, 20, 21, 23, 22, 26, 28, 25]

    /// A message that may still be refused, in which case its text goes back to the prompt.
    private struct Sent {
        let conversationId: String
        let taskId: String
        let text: String
        /// The `conversation_start` to repeat after a reconnect; nil for a later prompt.
        let start: ClientMessage?
        /// Sent while a turn was running, so the daemon holds it and a stop drops it.
        var duringTurn = false
        /// ⌘. was pressed before the daemon said what became of it.
        var stopped = false
    }

    /// What was open on a page when the window was hidden; the shortcut goes back to it.
    private struct LeftOpen {
        let conversationId: String
        /// The page's own list has it.
        let onPage: Bool
        let at: Date
        /// Nil is the end of the conversation.
        let place: TranscriptView.Place?
    }
    /// More sessions than this collapse behind "Show all".
    private static let listLimit = 5
    /// The key of text typed on a page Clip has not named yet.
    private static let unboundPage = ""
    /// How much of the conversation stays in view when a card makes the window grow.
    private static let cardContext: CGFloat = 96

    let panel = ClipPanel(width: ConversationController.baseWidth * Theme.scale)
    let view = ConversationContentView()
    private let daemon: DaemonSending
    /// Set by `--render-states`: the views are filled but no window is ever shown.
    var offscreen = false
    /// Called when ⌘+ / ⌘− / ⌘0 changed the text size, so Settings can show it.
    var onStyleChanged: () -> Void = {}
    private var renderedScale: CGFloat = Theme.scale
    private var renderedLight = Theme.isLight
    var fixtureSource: (appName: String, capture: Capture?)?
    /// The clock the list's ages are told by.
    var now: () -> Date = Date.init
    /// Hold-to-talk; nil where nothing can be heard (the benchmark).
    private let voice: VoiceCoordinator?
    /// The shortcut as the footer names it; empty while it can't be held.
    var shortcutName: () -> String = { "⌥Space" }

    /// Stands in for the coordinator in `--render-states`, where nothing runs to reach these states.
    struct VoiceFixture {
        var phase: VoicePhase = .idle
        var preview: (text: String, words: NSRange)?
        var message: VoiceMessage?
    }
    var fixtureVoice: VoiceFixture?
    /// The words of a hold are going into the prompt.
    private var isPlacingWords = false
    private var wasAskingForAccess = false
    var onBackgroundFailure: (_ message: String, _ taskId: String) -> Void = { _, _ in }
    /// The window was hidden while a session was running.
    var onHideWhileRunning: () -> Void = {}
    /// The user stopped a turn, which then needs no notification.
    var onStop: (_ conversationId: String) -> Void = { _ in }
    /// A conversation is on screen, so its finished sign can clear.
    var onViewed: (_ conversationId: String) -> Void = { _ in }

    private var current = Invocation(app: nil)
    private var previousApp: NSRunningApplication?
    /// What was read of the page and where a new session runs.
    private let page: PageModel
    var extensionSetUp: () -> Bool = { SettingsController.extensionSetUp }

    // The page.
    private var snapshot: JSONValue?
    private var candidates: [BindingCandidate] = []
    private var candidateCard: CardView?
    private var changes: [ChangeEntry] = []
    private var suggestions: [Suggestion] = []

    // The sessions of the page.
    /// The task whose list was asked for.
    private var listTask: String?
    private var listPending = false
    private var pageSessions: [ConversationSummary] = []
    private var elsewhere: [ConversationSummary] = []
    /// Running or waiting on any page, from the app's own list: all there is before the page's.
    private var overview: [ConversationSummary] = []
    private var showAll = false
    /// The session Return goes to; nil starts a new one.
    private var selection: String?
    /// The user chose (arrows, ⌘N, a kept draft): a fresh list does not move the selection.
    private var userChose = false
    /// Opened for one task: show its first session as soon as the list says which.
    private var openSelected = false
    /// The first list of this page may still take the window back to what was open on it.
    private var mayReturn = true
    /// By page.
    private var leftOpen: [String: LeftOpen] = [:]
    /// The conversation being opened because it was open here, until it is there.
    private var returning: LeftOpen?
    private var menuOpen = false
    private var menuSelection: String?
    private var clock: Task<Void, Never>?

    // The conversation shown.
    private var conversationId: String?
    private var state: ConversationState?
    /// Its items are on screen.
    private var loaded = false
    /// Its row in the last list that had it.
    private var summary: ConversationSummary?
    /// From the latest list; a list without the conversation says nothing against continuing it.
    private var listedReadOnly: String?
    /// In the order sent: a refusal is of the oldest one for its conversation.
    private var unconfirmed: [Sent] = []
    private var returnedHeld: String?
    /// Held messages asked back from the daemon, until its reply or a lost connection.
    private var takeBacks = TakeBacks()
    /// The held text of each conversation's last state, whose messages are already accounted for.
    private var heldSeen: [String: String] = [:]
    /// ⌘T was pressed for it and may still be refused.
    private var terminalAsked: Set<String> = []
    /// A send was refused because a terminal has it; no list has said so yet.
    private var heldByTerminal = false
    private var requestCards: [String: (card: CardView, numbered: Bool)] = [:]
    /// What was typed on those cards, kept while the window is hidden.
    private var cardTexts = CardTexts()
    private var announcementPlanner = AnnouncementPlanner()

    private let draftStore: DraftStore
    private var drafts: [String: Draft] = [:] {
        didSet { saveDrafts() }
    }
    private var labels: [String: String] = [:]
    /// The title of the page in front, with its name.
    private var pageTitle: String?
    /// The first list of this page has been shown: from here text in the prompt keeps its aim.
    private var listShown = false
    private var agentLine = "omp"
    private var notice: (text: String, isError: Bool)?

    private var pinned = false {
        didSet { view.isPinned = pinned }
    }
    private var shrunk = false
    /// The height a card has made this conversation's window grow to.
    private var grown: CGFloat = 0
    /// The conversation outgrew the short window. It does not shrink back while it is open.
    private var roomy = false
    private var fullHeight = false
    private var userWidth: CGFloat?
    private var userHeight: CGFloat?
    private var liveResizeStartSize: NSSize?
    /// Where the top of the window rests; it grows downwards from here.
    private var top: CGFloat = 0
    private var placing = false

    private var textView: PromptTextView { view.promptView }

    init(daemon: DaemonSending, draftStore: DraftStore? = nil, voice: VoiceCoordinator? = nil) {
        self.daemon = daemon
        self.voice = voice
        self.draftStore = draftStore ?? DraftStore(fileURL: Self.draftFile)
        self.drafts = self.draftStore.load()
        page = PageModel(daemon: daemon)
        super.init()
        voice?.host = self
        panel.contentView = view
        panel.delegate = self
        panel.onEscape = { [weak self] in
            guard let self else { return }
            if self.voice?.escape() == true { return }
            if self.page.isPicking {
                self.closePicker()
            } else if self.menuOpen {
                self.closeMenu()
            } else {
                self.hide(restoreFocus: true)
            }
        }
        panel.onClose = { [weak self] in self?.hide(restoreFocus: true) }
        panel.onCommand = { [weak self] event in self?.command(event) ?? false }
        view.onHide = { [weak self] in self?.hide(restoreFocus: true) }
        view.onShrink = { [weak self] in
            guard let self, self.loaded else { return }
            self.menuOpen = false
            self.shrunk.toggle()
            self.render()
            // A hidden transcript must not keep the keyboard.
            if self.shrunk { self.focusInput() }
        }
        view.onZoom = { [weak self] in
            guard let self, self.loaded else { return }
            self.fullHeight.toggle()
            self.shrunk = false
            self.render()
        }
        view.onPin = { [weak self] in self?.pinned.toggle() }
        view.onSessions = { [weak self] in self?.toggleMenu() }
        view.onNewSession = { [weak self] in self?.newSession() }
        page.onChange = { [weak self] in
            guard let self else { return }
            self.render()
            if !self.page.isPicking, self.panel.firstResponder === self.view.sessions.keyView, !self.menuOpen {
                self.focusInput()
            }
        }
        page.onBrowsed = { [weak self] in
            guard let self, self.isShown else { return }
            self.panel.makeKeyAndOrderFront(nil)
            self.render()
            self.focusInput()
        }
        view.pageBar.onToggle = { [weak self] in self?.toggleDetails() }
        view.pageBar.onPickFolder = { [weak self] in self?.openPicker() }
        view.pageBar.onSuggestion = { [weak self] in
            guard let self, let path = self.page.folder?.suggestion else { return }
            self.notice = nil
            self.page.requestFolder(choose: .set(path))
        }
        view.sessions.onPick = { [weak self] id in
            guard let self else { return }
            if self.page.isPicking { self.page.use(id) } else { self.pickSession(id) }
        }
        view.suggestions.onUse = { [weak self] index in self?.useSuggestion(index) }
        view.suggestions.onDismiss = { [weak self] id in self?.dismissSuggestion(id) }
        view.sessions.onShowAll = { [weak self] in
            self?.showAll = true
            self?.render()
        }
        view.sessions.keyView.onMove = { [weak self] delta in
            guard let self else { return }
            if self.page.isPicking { self.page.move(delta) } else { self.moveSelection(delta) }
        }
        view.sessions.keyView.onReturn = { [weak self] in
            guard let self else { return }
            if self.page.isPicking {
                if let id = self.page.selection { self.page.use(id) }
            } else if let id = self.menuSelection {
                self.pickSession(id)
            }
        }
        textView.delegate = self
        view.transcript.onToggle = { [weak self] in
            guard let self else { return }
            self.resize()
            self.view.layoutSubtreeIfNeeded()
        }
        view.transcript.textView.onType = { [weak self] event in
            guard let self, self.readOnly == nil else { return }
            self.panel.makeFirstResponder(self.textView)
            self.textView.keyDown(with: event)
        }
        view.transcript.textView.onPaste = { [weak self] in
            guard let self, self.readOnly == nil else { return }
            self.panel.makeFirstResponder(self.textView)
            self.textView.paste(nil)
        }
        view.onAppearanceChange = { [weak self] in self?.applyStyleChange() }

        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.processIdentifier != getpid()
            else { return }
            MainActor.assumeIsolated { self?.previousApp = app }
        }
        NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.cancelVoice()
                self?.stashDraft()
                self?.draftStore.flush()
            }
        }
        // Nobody is there to hear the microphone close later.
        for name in [
            NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification,
            NSWorkspace.sessionDidResignActiveNotification,
        ] {
            NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) {
                [weak self] _ in
                MainActor.assumeIsolated { self?.cancelVoice() }
            }
        }
    }

    private var isShown: Bool { offscreen || panel.isVisible }

    private var defaultWidth: CGFloat { Self.baseWidth * Theme.scale }

    /// Re-applies the current appearance and text size to the window.
    func applyStyleChange() {
        let scale = Theme.scale
        let light = Theme.isLight
        panel.applyStyle()
        guard light != renderedLight || scale != renderedScale else { return }
        renderedLight = light
        renderedScale = scale
        view.restyle()
        render()
    }

    // MARK: - Voice

    var isWindowVisible: Bool { isShown }

    var dictationTarget: String { current.id }

    var promptText: String { textView.string }

    var promptSelection: NSRange { textView.selectedRange() }

    func prepareForDictation() -> String? {
        if page.isPicking { closePicker() }
        if menuOpen { closeMenu() }
        if !offscreen, !panel.isKeyWindow { panel.makeKeyAndOrderFront(nil) }
        focusInput()
        if let readOnly { return "\(readOnly) ⌘N starts a new session." }
        if current.queued { return "Your message is still waiting to be sent." }
        return nil
    }

    func replaceInPrompt(_ range: NSRange, with text: String) {
        // The prompt shows itself again before the words land in it.
        renderVoice()
        // The session may have turned read-only during the hold; what was said is kept all the same.
        isPlacingWords = true
        defer { isPlacingWords = false }
        textView.breakUndoCoalescing()
        textView.insertText(text, replacementRange: range)
        textView.breakUndoCoalescing()
        textView.setSelectedRange(NSRange(location: range.location + (text as NSString).length, length: 0))
        view.layoutSubtreeIfNeeded()
        view.scrollPromptAsPreview()
        textView.scrollRangeToVisible(textView.selectedRange())
    }

    func voiceChanged() {
        let asking = voice?.isAskingForAccess == true
        // The system's permission panel had the keyboard.
        if wasAskingForAccess, !asking, !offscreen, panel.isVisible {
            panel.makeKeyAndOrderFront(nil)
            focusInput()
        }
        wasAskingForAccess = asking
        renderVoice()
        renderNotice()
        renderStatus()
        resize()
    }

    func announce(voice text: String) {
        post(text, priority: .high)
    }

    private var voicePhase: VoicePhase { fixtureVoice?.phase ?? voice?.phase ?? .idle }

    /// The microphone and the live words in the prompt's place.
    private func renderVoice() {
        view.showVoice(voicePhase, preview: fixtureVoice?.preview ?? voice?.preview)
    }

    /// The prompt is about to belong to something else, or to nobody: nothing heard is added to it.
    private func cancelVoice() {
        wasAskingForAccess = false
        voice?.cancel()
        voice?.dismissMessage()
    }

    // MARK: - Summon / Dismiss

    func toggle() {
        if panel.isVisible {
            hide(restoreFocus: true)
        } else {
            present()
        }
    }

    func present() {
        // A pinned window is still there: it only takes the keyboard back.
        if panel.isVisible, panel.isKeyWindow || pinned {
            if !panel.isKeyWindow { panel.makeKeyAndOrderFront(nil) }
            focusInput()
            return
        }
        rememberPreviousApp()
        let invocation = fixtureSource.map { Invocation(appName: $0.appName) } ?? Invocation(app: previousApp)
        begin(invocation)
        startCapture(invocation)
        showPanel()
        if invocation.capture != nil { captureResolved(invocation) }
    }

    /// Opens one task, from the menu bar or a notification.
    func open(taskId: String) {
        rememberPreviousApp()
        let invocation = Invocation(app: previousApp, requestedTaskId: taskId)
        begin(invocation)
        showPanel()
        requestList(taskId)
        openSelected = true
        sendInvoke(invocation)
    }

    private func begin(_ invocation: Invocation) {
        cancelVoice()
        if isShown { remember() }
        stashDraft()
        detach()
        current = invocation
        resetPage()
        setText("")
    }

    private func resetPage() {
        snapshot = nil
        candidates = []
        candidateCard = nil
        changes = []
        suggestions = []
        listTask = nil
        listPending = false
        listShown = false
        pageTitle = nil
        pageSessions = []
        elsewhere = []
        showAll = false
        selection = nil
        userChose = false
        openSelected = false
        mayReturn = true
        menuOpen = false
        notice = nil
        drafts[Self.unboundPage] = nil
        page.reset()
    }

    /// Opens one conversation, from a notification or the menu bar.
    func open(conversationId id: String, taskId: String) {
        cancelVoice()
        rememberPreviousApp()
        if isShown, loaded, conversationId == id {
            if menuOpen || shrunk {
                (menuOpen, shrunk) = (false, false)
                render()
                focusInput()
            }
            if !offscreen { panel.makeKeyAndOrderFront(nil) }
            return
        }
        let invocation = Invocation(app: previousApp, requestedTaskId: taskId)
        begin(invocation)
        attach(id)
        showPanel()
        requestList(taskId)
        sendInvoke(invocation)
    }

    /// Stops following the conversation shown. The work goes on.
    private func detach() {
        saveEdits()
        if let id = conversationId {
            conversationId = nil
            announcementPlanner.leave(id)
            daemon.send(.conversationLeave(conversationId: id))
        }
        state = nil
        loaded = false
        summary = nil
        listedReadOnly = nil
        shrunk = false
        (grown, roomy) = (0, false)
        returning = nil
        returnedHeld = nil
        heldByTerminal = false
        requestCards = [:]
    }

    func hide(restoreFocus: Bool) {
        guard isShown else { return }
        cancelVoice()
        // A pinned window can be hidden while the keyboard is already elsewhere; it stays there.
        let restores = restoreFocus && (!pinned || panel.isKeyWindow)
        if isRunning || !unconfirmed.isEmpty || (pageSessions + elsewhere).contains(where: \.status.isRunning) {
            onHideWhileRunning()
        }
        remember()
        stashDraft()
        current.queued = false
        detach()
        resetPage()
        clock?.cancel()
        setText("")
        panel.orderOut(nil)
        pinned = false
        if restores, let previousApp, !previousApp.isTerminated { previousApp.activate() }
    }

    func isViewing(conversationId id: String) -> Bool {
        panel.isVisible && loaded && !menuOpen && conversationId == id
    }

    /// Clicking anywhere outside Clip hides the window, unless it is pinned. The work goes on.
    func windowDidResignKey(_ notification: Notification) {
        // The folder panel takes the keyboard while it is open, as does the system's microphone question.
        guard !offscreen, !pinned, panel.isVisible, !page.isBrowsing, voice?.isAskingForAccess != true
        else { return }
        hide(restoreFocus: false)
    }

    private func rememberPreviousApp() {
        if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != getpid() {
            previousApp = front
        }
    }

    private static func pageKey(_ task: DurableTask) -> String { task.scopedKey ?? task.taskId }

    /// Notes what the shortcut should come back to on this page. Before the page's list there is
    /// nothing new to note.
    private func remember() {
        guard let task = current.task else { return }
        let page = Self.pageKey(task)
        if let id = conversationId {
            // One still opening was not seen again: what was noted about it stays.
            if !loaded, leftOpen[page]?.conversationId == id { return }
            let place = loaded && view.transcript.conversationId == id ? view.transcript.place : nil
            let onPage = (state?.taskId ?? summary?.taskId ?? task.taskId) == task.taskId
                || pageSessions.contains { $0.conversationId == id }
            leftOpen[page] = LeftOpen(conversationId: id, onPage: onPage, at: now(), place: place)
        } else if listShown {
            leftOpen[page] = nil
        }
    }

    /// The unsent text in the prompt and the page it is for. A conversation still opening has no state
    /// yet, and may belong to another page than the one in front.
    private var promptDraft: (page: String, draft: Draft)? {
        let unbound = conversationId == nil ? Self.unboundPage : nil
        guard let page = state?.taskId ?? summary?.taskId ?? current.task?.taskId ?? unbound,
              !textView.string.isBlank
        else { return nil }
        // Once the list is up the prompt names its target, also one the user did not choose.
        return (page, Draft(
            text: textView.string, session: conversationId ?? selection,
            chosen: conversationId != nil || userChose || listShown))
    }

    private func stashDraft() {
        if let (page, draft) = promptDraft { drafts[page] = draft }
    }

    private func saveDrafts() {
        var all = drafts
        if let (page, draft) = promptDraft { all[page] = draft }
        // Without a page it would come back on whichever unnamed page is next, days later.
        all[Self.unboundPage] = nil
        draftStore.save(all)
    }

    /// Back on the start screen, what was typed there comes back, if it is still aimed the same way.
    private func restoreStartText() {
        let page = current.task?.taskId ?? Self.unboundPage
        guard conversationId == nil, textView.string.isEmpty, let draft = drafts[page], draft.session == selection
        else { return }
        drafts[page] = nil
        setText(draft.text)
    }

    // MARK: - Window size

    private var visibleFrame: NSRect {
        // A fixed screen keeps rendered states the same on every Mac.
        if offscreen { return NSRect(x: 0, y: 0, width: 1440, height: 1000) }
        return (panel.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }

    private func showPanel() {
        if !offscreen { panel.animationBehavior = .none }
        applyStyleChange()
        // A pinned window that is opened to something else stays where the user has it.
        if !panel.isVisible {
            let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? visibleFrame
            let screen = offscreen ? visibleFrame : visible
            top = screen.maxY - screen.height * 0.18
            let width = min(userWidth ?? defaultWidth, screen.width - 24)
            let height = Theme.scaled(136)
            place(NSRect(x: screen.midX - width / 2, y: top - height, width: width, height: height))
        }
        render()
        guard !offscreen else { return }
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(textView)
        // A running turn's time, "running · 3m" and "2h ago" move on by themselves.
        clock?.cancel()
        clock = Task { [weak self] in
            var seconds = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, !Task.isCancelled else { return }
                seconds += 1
                if self.state?.progress != nil { self.renderStatus() }
                guard seconds % 30 == 0 else { continue }
                if self.view.showsList || self.view.showsMenu { self.renderList() }
                // So do the ages the page's details tell.
                if self.page.expanded { self.renderPageBar() }
            }
        }
    }

    private func place(_ frame: NSRect) {
        placing = true
        panel.setFrame(frame, display: panel.isVisible)
        placing = false
        view.needsLayout = true
    }

    /// Fits the start screen to what it holds. A conversation keeps its height while it streams.
    private func resize() {
        view.needsLayout = true
        guard !panel.inLiveResize else { return }
        let visible = visibleFrame
        let width = min(userWidth.map { max($0, panel.minSize.width) } ?? defaultWidth, visible.width - 24)
        let expanded = view.showsTranscript || view.showsMenu
        let usual = WindowPolicy.usual(screen: visible.height)
        let chosen = userHeight.map { max($0, panel.minSize.height) }
        let sized = WindowPolicy.sized(screen: visible.height, expanded: expanded, full: fullHeight, chosen: chosen)
        view.draftLimit = floor((sized ?? usual) * ConversationContentView.draftShare)
        // The conversation, also behind its menu and while one picked there opens.
        let conversation = !shrunk && (loaded || (menuOpen && conversationId != nil))
        if conversation, !menuOpen {
            let around = view.naturalHeight(width: width, maxHeight: usual)
            if view.hasCards { grown = max(grown, around + Theme.scaled(Self.cardContext)) }
            if !roomy {
                roomy = WindowPolicy.needsRoom(
                    screen: visible.height, content: around + view.transcript.fittingHeight(width: width))
            }
        }
        let height = WindowPolicy.height(
            screen: visible.height, expanded: expanded, full: fullHeight, chosen: chosen,
            conversation: conversation, roomy: roomy || menuOpen,
            content: conversation ? grown : view.naturalHeight(width: width, maxHeight: usual))
        let ceiling = expanded && fullHeight ? visible.maxY - 12 : top
        let y = max(ceiling - height, visible.minY + 12)
        let x = min(max(panel.frame.midX - width / 2, visible.minX + 12), visible.maxX - 12 - width)
        let frame = NSRect(x: x, y: y, width: width, height: height)
        if frame != panel.frame { place(frame) }
    }

    func windowDidMove(_ notification: Notification) {
        if !placing { top = panel.frame.maxY }
    }

    func windowDidResize(_ notification: Notification) {
        if panel.inLiveResize { view.draftLimit = floor(panel.frame.height * ConversationContentView.draftShare) }
        view.needsLayout = true
    }

    func windowWillStartLiveResize(_ notification: Notification) {
        liveResizeStartSize = panel.frame.size
    }

    /// A size the user chose is kept, each dimension only when it actually changed.
    func windowDidEndLiveResize(_ notification: Notification) {
        let start = liveResizeStartSize
        liveResizeStartSize = nil
        let end = panel.frame.size
        let changedWidth = start.map { abs(end.width - $0.width) > 0.5 } ?? true
        let changedHeight = start.map { abs(end.height - $0.height) > 0.5 } ?? true
        if changedWidth { userWidth = end.width }
        top = panel.frame.maxY
        if view.showsTranscript || view.showsMenu, changedHeight {
            userHeight = end.height
            fullHeight = false
        }
        resize()
    }

    // MARK: - Capture & Binding

    private func startCapture(_ invocation: Invocation) {
        if let fixtureSource {
            invocation.capture = fixtureSource.capture
            return
        }
        guard let bundleId = invocation.bundleId, BrowserCapture.isBrowser(bundleId) else {
            invocation.capture = .notBrowser
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let capture = BrowserCapture.capture(bundleId: bundleId)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    invocation.capture = capture
                    self?.captureResolved(invocation)
                }
            }
        }
    }

    private func captureResolved(_ invocation: Invocation) {
        guard invocation === current, isShown else { return }
        sendInvoke(invocation)
        render()
    }

    private func sendInvoke(_ invocation: Invocation) {
        invocation.bindingError = nil
        invocation.bindingAttempt += 1
        let attempt = invocation.bindingAttempt
        var url: String?
        var title: String?
        if case .tab(let tabURL, let tabTitle) = invocation.capture {
            url = tabURL
            title = tabTitle
        }
        daemon.send(.invoke(invocationId: invocation.id, url: url, title: title, taskId: invocation.requestedTaskId)) {
            [weak self] ok in
            if !ok { self?.bindingFailed(invocation, Helpers.unreachableMessage) }
        }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            if invocation.bindingAttempt == attempt, invocation.bindingError == nil, invocation.result == nil {
                self?.bindingFailed(invocation, "Clip took too long to read the page. Try again.")
            }
        }
    }

    private func bindingFailed(_ invocation: Invocation, _ message: String) {
        guard invocation === current, invocation.result == nil, invocation.task == nil else { return }
        invocation.bindingError = message
        invocation.queued = false
        render()
    }

    private func invoked(_ result: InvocationResult) {
        let invocation = current
        guard result.invocationId == invocation.id else { return }
        if let requested = invocation.requestedTaskId, result.task.taskId != requested { return }
        invocation.result = result
        invocation.bindingError = nil

        if result.bindingStatus == "ambiguous", invocation.requestedTaskId == nil,
           let options = result.candidates, !options.isEmpty {
            // The text stays in the prompt; sending it needs a target first.
            invocation.queued = false
            pageTitle = nil
            candidates = options
            let heading = result.ambiguityReason ?? "Which one do you mean?"
            candidateCard = OptionsCard(
                heading: heading, detail: nil, note: nil,
                options: options.map(\.label), numbered: true, stacked: true
            ) { [weak self] index in self?.choose(index) }
            announce(announcementPlanner.choice(
                id: invocation.id, heading: heading, options: options.map(\.label),
                visible: !offscreen && panel.isVisible))
            render()
            return
        }
        bound(
            result.task, snapshot: result.snapshot, read: result.read, changes: result.pendingChanges,
            suggestions: result.suggestions)
    }

    private func choose(_ index: Int) {
        guard candidates.indices.contains(index) else { return }
        let candidate = candidates[index]
        candidates = []
        candidateCard = nil
        notice = nil
        bound(
            candidate.task, snapshot: candidate.snapshot, read: candidate.read,
            changes: candidate.task.pendingChanges, suggestions: candidate.suggestions)
    }

    private func bound(
        _ task: DurableTask, snapshot: JSONValue?, read: PageRead?, changes: [ChangeEntry],
        suggestions: SuggestionList?
    ) {
        current.task = task
        if case .object(let fields) = snapshot, case .string("revoked") = fields["accessState"] {
            drafts[task.taskId] = nil
        }
        self.snapshot = snapshot
        self.changes = changes
        self.suggestions = suggestions?.items ?? []
        page.bound(taskId: task.taskId, read: read)
        labels[task.taskId] = switch task.kind {
        case "scratch": current.appName
        // "demo-repo #42", as the daemon names the page in its lists.
        case "github-pr", "github-issue":
            task.label.replacingOccurrences(of: "(?<=\\S)#", with: " #", options: .regularExpression)
        default: task.label
        }
        var captured: String?
        if case .object(let fields) = snapshot, case .string(let title) = fields["title"] { captured = title }
        if captured == nil, case .tab(_, let title) = current.capture { captured = title }
        pageTitle = PageTitle.window(kind: task.kind, label: labels[task.taskId] ?? task.label, title: captured)
        guard isShown else {
            current.queued = false
            return
        }
        // Typed before the page had a name, and left there for a session opened over it.
        if let parked = drafts.removeValue(forKey: Self.unboundPage) { drafts[task.taskId] = parked }
        // A kept reply must not land in another conversation that is already open.
        if textView.string.isEmpty, let draft = drafts[task.taskId],
           conversationId == nil || draft.session == conversationId {
            drafts[task.taskId] = nil
            if draft.chosen { (selection, userChose) = (draft.session, true) }
            setText(draft.text)
        }
        if listTask != task.taskId { requestList(task.taskId) }
        flushQueued()
        render()
    }

    // MARK: - Sessions

    private func requestList(_ taskId: String) {
        listTask = taskId
        listPending = true
        daemon.send(.conversationList(taskId: taskId)) { [weak self] ok in
            guard let self, !ok, self.listTask == taskId else { return }
            self.listPending = false
            self.flushQueued()
        }
    }

    private func listed(page: [ConversationSummary], others: [ConversationSummary]) {
        pageSessions = page.sorted(by: ConversationSummary.listOrder)
        elsewhere = others.sorted(by: ConversationSummary.listOrder)
        listPending = false
        // Asked before the selection moves: it says what the typed text is aimed at.
        let back = returnTarget()
        mayReturn = false
        let gone = selection != nil && !pageSessions.contains { $0.conversationId == selection }
        if gone, !textView.string.isBlank {
            // What is typed was meant for a session that is no longer there: aim it nowhere else.
            (selection, userChose) = (nil, true)
        } else if textView.string.isBlank || !listShown {
            // The first one, until the user chooses; "new" only when they asked for it.
            if gone || !userChose { selection = pageSessions.first?.conversationId }
        }
        listShown = true
        if let id = conversationId {
            let row = (page + others).first { $0.conversationId == id }
            let wasInTerminal = readOnly == ConversationMessage.inTerminal
            listedReadOnly = row?.readOnly
            if let row {
                summary = row
                heldByTerminal = false
                // Opening it again brings in the turns made in the terminal.
                if wasInTerminal, row.readOnly == nil { send(.conversationOpen(conversationId: id), for: id) }
            }
        }
        settleMenu()
        if openSelected {
            openSelected = false
            if conversationId == nil, !userChose, let id = selection { attach(id) }
        }
        if let back { reopen(back) }
        flushQueued()
        render()
    }

    /// What was open on this page, if the shortcut should show it again.
    private func returnTarget() -> LeftOpen? {
        guard mayReturn, current.requestedTaskId == nil, conversationId == nil, !menuOpen,
              let task = current.task, let open = leftOpen[Self.pageKey(task)]
        else { return nil }
        // Words being spoken on this page must not land in a conversation of another one.
        guard open.onPage || voice?.isActive != true else { return nil }
        let row = (pageSessions + elsewhere).first { $0.conversationId == open.conversationId }
        let returns = WindowPolicy.returns(
            running: row?.status.isRunning == true, listed: row != nil, onPage: open.onPage,
            hiddenFor: now().timeIntervalSince(open.at),
            aimedElsewhere: !textView.string.isBlank && userChose && selection != open.conversationId)
        return returns ? open : nil
    }

    private func reopen(_ open: LeftOpen) {
        // Return was pressed before the user saw where the text would go: it waits.
        current.queued = false
        if pageSessions.contains(where: { $0.conversationId == open.conversationId }) {
            (selection, userChose) = (open.conversationId, true)
        }
        attach(open.conversationId)
        returning = open
    }

    /// Sessions running or waiting on other pages.
    private var otherSessions: [ConversationSummary] { listShown ? elsewhere : overview }

    private var menuRows: [ConversationSummary] { pageSessions + otherSessions }

    /// Return was pressed before the page and its sessions were known.
    private func flushQueued() {
        guard current.queued, voice?.isActive != true, conversationId == nil, current.task != nil, !listPending
        else { return }
        current.queued = false
        // With sessions on the page the text waits: the user has not seen where it would go.
        if selection == nil || pageSessions.isEmpty { submit() }
    }

    // MARK: - Suggestions

    /// Puts the step in the prompt to be edited. Nothing is sent.
    private func useSuggestion(_ index: Int) {
        view.layoutSubtreeIfNeeded()
        guard view.showsSuggestions, suggestions.indices.contains(index),
              index < view.suggestions.visibleCount else { return }
        cancelVoice()
        // A new question about the page, not a reply to whichever session happens to be selected.
        (selection, userChose) = (nil, true)
        openSelected = false
        notice = nil
        setText(suggestions[index].text)
        render()
        panel.makeFirstResponder(textView)
    }

    private func dismissSuggestion(_ id: String) {
        guard let taskId = current.task?.taskId, let index = suggestions.firstIndex(where: { $0.id == id })
        else { return }
        let dismissed = suggestions.remove(at: index)
        daemon.send(.dismissSuggestion(taskId: taskId, suggestionId: dismissed.id, signals: dismissed.signals))
        render()
    }

    private var selected: ConversationSummary? {
        pageSessions.first { $0.conversationId == selection }
    }

    private func moveSelection(_ delta: Int) {
        let rows = menuOpen ? menuRows : pageSessions
        // While a session is opening from the list, the prompt must keep naming it.
        guard !rows.isEmpty, menuOpen || conversationId == nil else { return }
        let from = menuOpen ? menuSelection : selection
        let index = rows.firstIndex { $0.conversationId == from }
            .map { min(max($0 + delta, 0), rows.count - 1) } ?? 0
        if menuOpen {
            menuSelection = rows[index].conversationId
        } else {
            selection = rows[index].conversationId
            userChose = true
            if index >= Self.listLimit { showAll = true }
        }
        notice = nil
        render()
    }

    /// A row was clicked, or Return was pressed in the menu. Nothing typed is sent by this.
    private func pickSession(_ id: String) {
        if menuOpen {
            if id == conversationId {
                if loaded { closeMenu() }
                return
            }
            // What was typed belongs to the conversation, or the start screen, being left.
            cancelVoice()
            current.queued = false
            stashDraft()
            setText("")
            detach()
            menuSelection = id
        } else {
            if current.queued { return }
            selection = id
            userChose = true
            if conversationId == id { return }
            cancelVoice()
            detach()
        }
        notice = nil
        attach(id)
        render()
    }

    private func toggleMenu() {
        if menuOpen {
            closeMenu()
            return
        }
        // A conversation still opening keeps the window until it is there.
        guard conversationId == nil || loaded else { return }
        let rows = menuRows
        guard loaded || !rows.isEmpty else { return }
        cancelVoice()
        page.closePicker()
        menuOpen = true
        // Away from a conversation, a session waiting elsewhere is the likeliest wish.
        let wanted = conversationId
            ?? otherSessions.first { $0.status == .waiting }?.conversationId ?? selection
        menuSelection = rows.contains { $0.conversationId == wanted } ? wanted : rows.first?.conversationId
        render()
        panel.makeFirstResponder(view.sessions.keyView)
    }

    /// After a new list: the menu chooses only what it shows, and closes when it has nothing left.
    private func settleMenu() {
        guard menuOpen, !menuRows.contains(where: { $0.conversationId == menuSelection }) else { return }
        menuSelection = menuRows.first?.conversationId
        if menuSelection == nil, !loaded { closeMenu() }
    }

    private func closeMenu() {
        menuOpen = false
        // Closing while another session is still opening gives that up.
        if !loaded {
            detach()
            restoreStartText()
        }
        render()
        focusInput()
    }

    /// The menu while it is open, else the prompt, or the transcript when there is nothing to type into.
    private func focusInput() {
        let input: NSView = if menuOpen || page.isPicking {
            view.sessions.keyView
        } else if readOnly == nil {
            textView
        } else {
            view.transcript.textView
        }
        panel.makeFirstResponder(input)
    }

    private var readOnly: String? {
        loaded ? listedReadOnly ?? (heldByTerminal ? ConversationMessage.inTerminal : nil) : nil
    }

    /// ⌘T: the session on screen, or the selected row.
    private func openInTerminal() {
        let target: String? = if menuOpen {
            menuSelection
        } else if loaded {
            conversationId
        } else if view.showsList, conversationId == nil {
            selection
        } else {
            nil
        }
        // Asked already: the daemon answers once.
        guard let id = target, !terminalAsked.contains(id) else { return }
        // A refusal names only the conversation, so a ⌘T must not be in flight beside a message.
        let row = menuRows.first { $0.conversationId == id }
        let running = id == conversationId && state != nil ? isRunning : row?.status.isRunning == true
        if running || unconfirmed.contains(where: { $0.conversationId == id }) {
            notice = ("Wait for this turn to finish, or stop it, before opening the terminal.", false)
            render()
            return
        }
        terminalAsked.insert(id)
        notice = nil
        send(.conversationTerminal(conversationId: id), for: id)
        render()
    }

    // MARK: - Conversation

    private func attach(_ id: String) {
        page.closePicker()
        conversationId = id
        state = nil
        loaded = false
        summary = menuRows.first { $0.conversationId == id }
        listedReadOnly = summary?.readOnly
        heldByTerminal = false
        send(.conversationOpen(conversationId: id), for: id)
    }

    private func send(_ message: ClientMessage, for id: String) {
        daemon.send(message) { [weak self] ok in
            if !ok { self?.refused(id, Helpers.unreachableMessage) }
        }
    }

    /// Return in the prompt.
    private func submit() {
        // Nothing is sent, or queued, while words are still on their way.
        guard voice?.isActive != true else { return }
        voice?.dismissMessage()
        guard !current.queued, !menuOpen, !page.isPicking else { return }
        let text = textView.string.trimmed
        if current.bindingError != nil, conversationId == nil {
            sendInvoke(current)
            current.queued = !text.isEmpty
            render()
            return
        }
        if let id = conversationId {
            guard !text.isEmpty, readOnly == nil else { return }
            if terminalAsked.contains(id) {
                notice = ("Opening the terminal…", false)
                render()
                return
            }
            // Until it is open, or its start is answered, the text waits: a refusal now can only mean
            // that it cannot be opened or was never started.
            guard loaded, !isStarting(id), let taskId = state?.taskId ?? current.task?.taskId ?? current.requestedTaskId
            else {
                current.queued = true
                render()
                return
            }
            // Something already on its way starts the turn this one would be held by.
            let duringTurn = isRunning || unconfirmed.contains { $0.conversationId == id }
            unconfirmed.append(
                Sent(conversationId: id, taskId: taskId, text: text, start: nil, duringTurn: duringTurn))
            setText("")
            shrunk = false
            notice = nil
            view.transcript.follow()
            send(.conversationPrompt(conversationId: id, prompt: text), for: id)
        } else if !candidates.isEmpty {
            if !text.isEmpty { notice = ("Choose one with ⌘1…⌘\(min(candidates.count, 9)) first.", false) }
        } else if current.task == nil || listPending {
            current.queued = !text.isEmpty
        } else if let session = selected {
            if !text.isEmpty, let reason = session.readOnly {
                notice = (reason, true)
            } else {
                attach(session.conversationId)
                current.queued = !text.isEmpty
            }
        } else if let task = current.task, !text.isEmpty {
            if let folder = page.folder, folder.gone == true, let path = folder.path {
                notice = ("\(PageWording.name(path)) is gone. Choose another folder (⌘O).", true)
            } else {
                start(text, taskId: task.taskId)
            }
        }
        render()
    }

    private func start(_ text: String, taskId: String) {
        let id = UUID().uuidString.lowercased()
        let message = ClientMessage.conversationStart(conversationId: id, taskId: taskId, prompt: text, snapshot: snapshot)
        unconfirmed.append(Sent(conversationId: id, taskId: taskId, text: text, start: message))
        // If it is refused, the text is still meant for a new session.
        (selection, userChose) = (nil, true)
        conversationId = id
        state = nil
        summary = nil
        listedReadOnly = nil
        loaded = true
        shrunk = false
        notice = nil
        setText("")
        // The daemon's snapshot replaces this as soon as it arrives.
        view.transcript.show(id, [ConversationItem(id: "sending", content: .message(text))])
        send(message, for: id)
    }

    /// The daemon (or the socket) turned down something sent for this conversation.
    private func refused(_ id: String, _ message: String) {
        // A refused ⌘T says nothing about whether the conversation can be shown.
        let terminal = terminalAsked.remove(id) != nil
        let wasShown = conversationId == id
        var removedTaskIds: Set<String> = []
        if message == ConversationMessage.removed {
            if let state, state.conversationId == id { removedTaskIds.insert(state.taskId) }
            if let summary, summary.conversationId == id { removedTaskIds.insert(summary.taskId) }
            for row in pageSessions + elsewhere where row.conversationId == id {
                removedTaskIds.insert(row.taskId)
            }
        }
        var concernsThisWindow = wasShown || terminal
        if wasShown {
            requestCards.values.forEach { $0.card.isAnswered = false }
            if loaded, message == ConversationMessage.inTerminal {
                heldByTerminal = true
                // So that the daemon's last list says it too, and the one after it lets go differs.
                if let listTask { daemon.send(.conversationList(taskId: listTask)) }
            }
            // Nothing read from a revoked page stays; what the user typed does.
            if message == ConversationMessage.removed,
               pageSessions.contains(where: { $0.conversationId == id })
               || (state?.taskId ?? summary?.taskId ?? unconfirmed.first { $0.conversationId == id }?.taskId)
                   == current.task?.taskId {
                (changes, pageTitle, snapshot, suggestions) = ([], nil, nil, [])
                page.read = PageRead(state: "nothing")
                page.expanded = false
                // The daemon offers no folder for a removed page.
                page.requestFolder()
            }
            // It could not be opened, or may no longer be shown.
            if (!loaded && !terminal) || message == ConversationMessage.removed {
                current.queued = false
                forget()
                restoreStartText()
            }
        }
        if !terminal, let index = unconfirmed.firstIndex(where: { $0.conversationId == id }) {
            let sent = unconfirmed.remove(at: index)
            if message == ConversationMessage.removed { removedTaskIds.insert(sent.taskId) }
            concernsThisWindow = true
            if sent.start != nil {
                unconfirmed.removeAll { $0.conversationId == id }
                if conversationId == id {
                    current.queued = false
                    forget()
                }
            }
            // A start came before whatever waited behind it in the prompt.
            giveBack(sent, first: sent.start != nil, wasShown: wasShown)
            if !isShown { onBackgroundFailure(message, sent.taskId) }
        }
        for taskId in removedTaskIds { drafts[taskId] = nil }
        guard isShown, concernsThisWindow else { return }
        notice = (message, true)
        render()
        focusInput()
    }

    /// Puts text the daemon did not keep back where it can be sent again. `samePage` is false for
    /// text that belongs to one session, which must not land in another session's prompt.
    private func giveBack(_ sent: Sent, first: Bool, wasShown: Bool, samePage: Bool = true) {
        let here = wasShown || (samePage && conversationId == nil && current.task?.taskId == sent.taskId)
        func joined(_ kept: String) -> String {
            if kept.isBlank { return sent.text }
            return first ? "\(sent.text)\n\n\(kept)" : "\(kept)\n\n\(sent.text)"
        }
        if isShown, here {
            setText(joined(textView.string))
        } else {
            drafts[sent.taskId] = Draft(
                text: joined(drafts[sent.taskId]?.text ?? ""),
                session: sent.start == nil ? sent.conversationId : nil, chosen: true)
        }
    }

    /// Returns the held text a take-back released to its prompt or its page's draft.
    private func returnHeld(_ text: String, for takeBack: TakeBack) {
        giveBack(
            Sent(conversationId: takeBack.conversationId, taskId: takeBack.taskId, text: text, start: nil),
            first: false,
            wasShown: conversationId == takeBack.conversationId,
            samePage: conversationId == takeBack.conversationId)
        if conversationId == takeBack.conversationId, state?.held == text {
            returnedHeld = text
        }
    }

    private func isStarting(_ id: String) -> Bool {
        unconfirmed.contains { $0.conversationId == id && $0.start != nil }
    }

    /// The unconfirmed prompts, among those `considered`, that `text` holds as whole messages. The daemon
    /// joins held ones with blank lines in the order sent, and a message may hold blank lines itself.
    private func matched(in text: Substring, where considered: (Sent) -> Bool) -> [Int] {
        var found: [Int] = []
        var rest = text
        for (index, sent) in unconfirmed.enumerated() where sent.start == nil && considered(sent) {
            var search = rest.startIndex..<rest.endIndex
            while let range = rest.range(of: sent.text, options: .literal, range: search) {
                if range.lowerBound == text.startIndex || text[..<range.lowerBound].hasSuffix("\n\n"),
                   range.upperBound == text.endIndex || text[range.upperBound...].hasPrefix("\n\n") {
                    found.append(index)
                    rest = rest[range.upperBound...]
                    break
                }
                search = rest.index(after: range.lowerBound)..<rest.endIndex
            }
        }
        return found
    }

    /// The part of `held` that is not in `seen`: the daemon only ever appends to it.
    private static func added(to seen: String?, in held: String) -> Substring {
        guard let seen, held == seen || held.hasPrefix(seen + "\n\n") else { return held[...] }
        return held.dropFirst(seen.count)
    }

    /// Drops what a state shows the daemon has taken, and gives back what a stop dropped.
    private func confirm(_ new: ConversationState) {
        let id = new.conversationId
        let taken = new.held.map { held in
            matched(in: Self.added(to: heldSeen[id], in: held)) { $0.conversationId == id }
        } ?? []
        heldSeen[id] = new.held
        var dropped: [Sent] = []
        unconfirmed = unconfirmed.enumerated().compactMap { index, sent in
            var sent = sent
            guard sent.conversationId == id else { return sent }
            // A refused start has no state at all.
            if sent.start != nil { return nil }
            if sent.stopped {
                guard !new.status.isRunning else { return sent }
                dropped.append(sent)
                return nil
            }
            if taken.contains(index) { return nil }
            if new.status.isRunning { return sent.duringTurn ? sent : nil }
            // The turn it was sent into is over, so it starts one of its own.
            sent.duringTurn = false
            return sent
        }
        for sent in dropped { giveBack(sent, first: false, wasShown: conversationId == id) }
    }

    private func forget() {
        cancelVoice()
        if let id = conversationId { announcementPlanner.leave(id) }
        conversationId = nil
        state = nil
        summary = nil
        listedReadOnly = nil
        loaded = false
        menuOpen = false
        (grown, roomy) = (0, false)
        returning = nil
        requestCards = [:]
        view.transcript.clear()
    }

    private var isRunning: Bool {
        guard conversationId != nil else { return false }
        if let state { return state.status.isRunning }
        return conversationId.map(isStarting) ?? false
    }

    /// Up on an empty prompt takes the held message back to edit instead of sending it next.
    private func takeBackHeld() -> Bool {
        guard loaded, readOnly == nil, let id = conversationId, let state, let held = state.held,
              held != returnedHeld, !held.isEmpty, textView.string.isEmpty
        else { return false }
        guard takeBacks.begin(conversationId: id, taskId: state.taskId, text: held) else { return true }
        daemon.send(.conversationTakeBack(conversationId: id)) { [weak self] ok in
            guard let self, !ok, let takeBack = self.takeBacks.finish(conversationId: id) else { return }
            self.takeBacks.restore(conversationId: id, text: takeBack.text)
            self.returnHeld(takeBack.text, for: takeBack)
            guard self.conversationId == id else { return }
            self.notice = (Helpers.unreachableMessage, true)
            self.render()
            self.focusInput()
        }
        return true
    }

    private func stop() {
        guard let id = conversationId, isRunning else { return }
        onStop(id)
        send(.conversationStop(conversationId: id), for: id)
        // Stopping drops the held message, so it goes back into the prompt, each part of it once,
        // unless a take-back already asked for it and will return it.
        let held = takeBacks.isPending(conversationId: id) ? nil : state?.held
        let added = held.map { Self.added(to: returnedHeld, in: $0) }
        // A message an earlier ⌘. still waits on comes back with the held text if it is in it now.
        if let added {
            for index in matched(in: added, where: { $0.conversationId == id && $0.stopped }).reversed() {
                unconfirmed.remove(at: index)
            }
        }
        // A message not yet reported as held is dropped too, unless it turns out to have started a turn.
        for index in unconfirmed.indices where unconfirmed[index].conversationId == id && unconfirmed[index].duringTurn {
            unconfirmed[index].stopped = true
        }
        if let held, let added, held != returnedHeld {
            returnedHeld = held
            let text = String(added.drop(while: \.isNewline))
            if textView.string.isBlank {
                setText(text)
            } else if added.count < held.count {
                setText("\(textView.string)\n\n\(text)")
            } else {
                setText("\(text)\n\n\(textView.string)")
            }
            render()
        }
    }

    private func toggleDetails() {
        guard !menuOpen, !page.isPicking, let read = visibleRead, read.state != "nothing" else { return }
        page.expanded.toggle()
        render()
    }

    /// The folder of a new session; an existing one keeps its own.
    private func openPicker() {
        guard !loaded, !menuOpen, conversationId == nil, candidates.isEmpty, !current.queued else { return }
        cancelVoice()
        notice = nil
        page.openPicker()
        if page.isPicking { panel.makeFirstResponder(view.sessions.keyView) }
    }

    private func closePicker() {
        page.closePicker()
        render()
        focusInput()
    }

    /// The next message starts a session; the others stay in the list.
    private func newSession() {
        cancelVoice()
        current.queued = false
        menuOpen = false
        page.closePicker()
        // Text typed here moves to the new session, but not from another page's conversation.
        if conversationId != nil, let from = state?.taskId ?? summary?.taskId, from != current.task?.taskId {
            stashDraft()
            setText("")
        }
        detach()
        (selection, userChose) = (nil, true)
        openSelected = false
        mayReturn = false
        notice = nil
        view.transcript.clear()
        restoreStartText()
        render()
        panel.makeFirstResponder(textView)
    }

    private func answer(_ requestId: String, _ answer: ConversationAnswer) {
        guard let id = conversationId, let entry = requestCards[requestId], !entry.card.isAnswered else { return }
        entry.card.isAnswered = true
        send(.conversationAnswer(conversationId: id, requestId: requestId, answer: answer), for: id)
    }

    /// Rejects the command and sends what to do instead, as a message of the conversation.
    private func sendInstead(_ text: String, of requestId: String) {
        guard let id = conversationId, let taskId = state?.taskId,
              let entry = requestCards[requestId], !entry.card.isAnswered
        else { return }
        entry.card.isAnswered = true
        cardTexts.remove(requestId)
        // Tracked like any message: it goes back to the prompt if the daemon does not take it.
        unconfirmed.append(Sent(conversationId: id, taskId: taskId, text: text, start: nil, duringTurn: isRunning))
        notice = nil
        view.transcript.follow()
        send(.conversationPrompt(conversationId: id, prompt: text, rejects: requestId), for: id)
        focusInput()
        render()
    }

    /// Posts the text the card shows, or pushes what it describes.
    private func accept(_ requestId: String) {
        guard let card = requestCards[requestId]?.card as? DraftCard else { return }
        answer(requestId, card.isEditable ? .post(card.text) : .option("accept"))
    }

    /// So that a changed draft is the same wherever it is approved, also after the window is gone.
    private func saveEdits() {
        guard let id = conversationId else { return }
        for edit in cardTexts.takeEdits(conversationId: id) {
            daemon.send(.conversationAnswer(conversationId: id, requestId: edit.requestId, answer: .edit(edit.text)))
        }
    }

    private var isTypingOnCard: Bool {
        guard let focused = panel.firstResponder as? NSView else { return false }
        return view.cards.contains { focused.isDescendant(of: $0) }
    }

    /// ⌘1…⌘9: the targets of an ambiguous page, else the options of the first approval, else a suggestion.
    private func pick(_ index: Int) {
        // Never answer something the menu hides.
        guard !menuOpen, !page.isPicking else { return }
        if !candidates.isEmpty, conversationId == nil {
            choose(index)
        } else if loaded, let request = state?.requests.first(where: \.isApproval) {
            if let options = request.options, options.indices.contains(index) {
                answer(request.id, .option(options[index].id))
            }
        } else {
            useSuggestion(index)
        }
    }

    private func command(_ event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .shift, .option, .control])
        let key = event.charactersIgnoringModifiers?.lowercased()
        if flags == .command || flags == [.command, .shift] {
            if key == "+" || key == "=" {
                if Theme.increaseScale() { styleChanged() }
                return true
            }
            if key == "-" {
                if Theme.decreaseScale() { styleChanged() }
                return true
            }
            if key == "0" {
                if Theme.resetScale() { styleChanged() }
                return true
            }
        }
        guard flags == .command else { return false }
        if let index = Self.digitKeys.firstIndex(of: event.keyCode) {
            // Held keys must not answer the next approval too.
            if !event.isARepeat { pick(index) }
            return true
        }
        // Caps Lock makes these capitals.
        switch key {
        case ".": stop()
        case "n": newSession()
        case "k": toggleMenu()
        case "p":
            if !event.isARepeat { pinned.toggle() }
        case "t": openInTerminal()
        case "i": toggleDetails()
        case "o": openPicker()
        default: return false
        }
        return true
    }

    private func styleChanged() {
        applyStyleChange()
        onStyleChanged()
    }

    // MARK: - Daemon Events

    func handle(_ message: ServerMessage) {
        switch message {
        case .invoked(let result):
            invoked(result)

        case let .conversationOpened(new, items):
            agentLine = Self.agentLine(new)
            confirm(new)
            guard new.conversationId == conversationId else { return }
            let arriving = !loaded
            let returned = returning
            returning = nil
            state = new
            loaded = true
            menuOpen = false
            heldByTerminal = false
            requestCards = [:]
            if new.held == nil { returnedHeld = nil }
            if takeBacks.stillHeld(conversationId: new.conversationId, held: new.held) {
                returnedHeld = new.held
                daemon.send(.conversationTakeBack(conversationId: new.conversationId))
            }
            view.transcript.show(new.conversationId, items)
            // Unsent text comes back with the session it was written for.
            if arriving, textView.string.isEmpty, let draft = drafts[new.taskId],
               draft.session == new.conversationId {
                drafts[new.taskId] = nil
                setText(draft.text)
            }
            if returned != nil { current.queued = false }
            if let place = returned?.place { view.transcript.expand(place.expanded) }
            render()
            if let place = returned?.place {
                view.layoutSubtreeIfNeeded()
                view.transcript.scroll(to: place)
            }
            if arriving { focusInput() }
            if current.queued, voice?.isActive != true {
                current.queued = false
                submit()
            }

        case let .conversationItems(id, changes):
            for case .put(let item) in changes {
                guard case .message(let text) = item.content else { continue }
                // Held messages starting their turn were counted when held; only a stop still waits on them.
                let wasHeld = heldSeen[id] == text
                let taken = matched(in: text[...]) { $0.conversationId == id && (!wasHeld || $0.stopped) }
                for index in taken.reversed() { unconfirmed.remove(at: index) }
            }
            guard id == conversationId, loaded else { return }
            view.transcript.apply(changes)
            resize()

        case .conversationState(let new):
            agentLine = Self.agentLine(new)
            confirm(new)
            guard new.conversationId == conversationId else { return }
            state = new
            if new.held == nil { returnedHeld = nil }
            render()

        case let .conversationTakenBack(id, held):
            guard let takeBack = takeBacks.finish(conversationId: id), let held else { return }
            // Prompts this window still thought in flight came back with it; drop them so a stop or
            // refusal cannot give them back a second time. An absent `held` means it was sent already.
            for index in matched(in: held[...], where: { $0.conversationId == id }).reversed() {
                unconfirmed.remove(at: index)
            }
            returnHeld(held, for: takeBack)
            if id == conversationId { render() }

        case let .conversationProgress(id, progress):
            guard id == conversationId, state != nil else { return }
            state?.progress = progress
            renderStatus()

        case let .conversationList(taskId, page, others):
            // Any list will do: it says the terminal has the session, so ⌘T is answered.
            for row in [page, others].joined() where row.readOnly == ConversationMessage.inTerminal {
                terminalAsked.remove(row.conversationId)
            }
            guard let taskId else {
                overview = others.filter(\.status.isRunning).sorted(by: ConversationSummary.listOrder)
                if isShown, !listShown {
                    settleMenu()
                    if menuOpen || conversationId == nil { render() }
                }
                return
            }
            guard taskId == listTask else { return }
            listed(page: page, others: others)

        case .taskFolder(let reply):
            page.received(reply)

        case .error(let error):
            if let id = error.conversationId {
                refused(id, error.message)
            } else if error.invocationId == current.id {
                bindingFailed(current, error.message)
            } else if isShown, error.invocationId == nil, let taskId = error.taskId, taskId == page.taskId {
                // A folder that could not be chosen.
                notice = (error.message, true)
                render()
            }

        case .menuStatus, .notification, .modelState, .setupCheck, .other:
            break
        }
    }

    func connectionChanged(_ connected: Bool) {
        if connected {
            // Repeating a start never starts twice, and a fresh snapshot covers what was missed.
            // Whether a prompt arrived is not known; the snapshot shows it if it did.
            unconfirmed.removeAll { $0.start == nil }
            for sent in unconfirmed { if let start = sent.start { send(start, for: sent.conversationId) } }
            if isShown, let listTask { requestList(listTask) }
            if isShown { page.requestFolder() }
            if isShown, let id = conversationId {
                send(.conversationOpen(conversationId: id), for: id)
                notice = nil
                render()
            }
            return
        }
        listPending = false
        // How the turn goes on is not known either.
        state?.progress = nil
        // No answer is coming for a ⌘T, and states may be missed.
        terminalAsked = []
        heldSeen = [:]
        overview = []
        // The daemon may have released a held message before the reply was lost.
        for takeBack in takeBacks.dropConnection() {
            takeBacks.restore(conversationId: takeBack.conversationId, text: takeBack.text)
            returnHeld(takeBack.text, for: takeBack)
        }
        guard isShown else { return }
        if current.result == nil, current.task == nil {
            bindingFailed(current, "Clip stopped responding. Try again.")
        }
        if conversationId != nil {
            notice = ("Clip stopped responding.", true)
            render()
        }
    }

    // MARK: - Prompt

    private func setText(_ text: String) {
        textView.string = text
        textView.undoManager?.removeAllActions()
        textView.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
        textView.needsDisplay = true
        view.needsLayout = true
        saveDrafts()
        if voice?.isActive == true { renderVoice() }
    }

    func textView(_ textView: NSTextView, shouldChangeTextIn range: NSRange, replacementString: String?) -> Bool {
        isPlacingWords || (!current.queued && readOnly == nil)
    }

    func textDidChange(_ notification: Notification) {
        saveDrafts()
        if !isPlacingWords { voice?.dismissMessage() }
        // Typed or pasted during a hold: the live words move with it.
        if voice?.isActive == true { renderVoice() }
        // Suggestions show only while nothing is typed.
        if notice != nil || view.showsList || (conversationId == nil && !suggestions.isEmpty) {
            notice = nil
            render()
        } else {
            // The hint to talk shows only over an empty prompt.
            if voice != nil { renderStatus() }
            resize()
        }
    }

    func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.insertNewline(_:)):
            if NSApp.currentEvent?.modifierFlags.contains(.shift) == true {
                textView.insertNewlineIgnoringFieldEditor(nil)
            } else {
                submit()
            }
            return true
        case #selector(NSResponder.moveUp(_:)):
            if view.showsList, caretIsOnEdgeLine(first: true) {
                moveSelection(-1)
                return true
            }
            return takeBackHeld()
        case #selector(NSResponder.moveDown(_:)) where view.showsList && caretIsOnEdgeLine(first: false):
            moveSelection(1)
            return true
        default:
            return false
        }
    }

    /// The arrows choose a session while they would not move the caret to another line.
    private func caretIsOnEdgeLine(first: Bool) -> Bool {
        let range = textView.selectedRange()
        guard range.length == 0, let manager = textView.layoutManager, manager.numberOfGlyphs > 0 else {
            return range.length == 0
        }
        let length = (textView.string as NSString).length
        func lineTop(_ index: Int) -> CGFloat {
            // A trailing newline leaves an empty last line with no glyph of its own.
            if index >= length, manager.extraLineFragmentRect.height > 0 { return manager.extraLineFragmentRect.minY }
            let glyph = min(manager.glyphIndexForCharacter(at: index), manager.numberOfGlyphs - 1)
            return manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil).minY
        }
        return lineTop(range.location) == lineTop(first ? 0 : length)
    }

    // MARK: - Rendering

    private var title: String {
        let pageTask = current.task?.taskId ?? current.requestedTaskId
        if loaded {
            // The conversation's page, which need not be the one in front: then its label alone.
            if let taskId = state?.taskId ?? summary?.taskId ?? pageTask, taskId != pageTask {
                return labels[taskId] ?? summary?.pageLabel ?? state?.title ?? "Clip"
            }
        }
        if let pageTitle { return pageTitle }
        if let pageTask, let label = labels[pageTask] { return label }
        if loaded, let title = summary?.pageLabel ?? state?.title { return title }
        if case .tab(let url, let title) = current.capture { return title.isEmpty ? (URL(string: url)?.host() ?? url) : title }
        return current.requestedTaskId == nil ? current.appName : "Clip"
    }

    private func render() {
        view.showsMenu = menuOpen || page.isPicking
        view.showsTranscript = loaded && !shrunk && !menuOpen
        if panel.isVisible, view.showsTranscript, let id = conversationId {
            onViewed(id)
        }
        view.showsList = !view.showsMenu && !loaded && candidates.isEmpty && !pageSessions.isEmpty && returning == nil
        // Only on the start screen, once the sessions are known, and never over text being typed.
        view.showsSuggestions = !view.showsMenu && conversationId == nil && candidates.isEmpty && listShown
            && !suggestions.isEmpty && textView.string.isBlank
        view.suggestions.show(suggestions)
        // On the start screen a session waiting on another page must not go unnoticed.
        let waiting = loaded || menuOpen || conversationId != nil
            ? 0 : otherSessions.count { $0.status == .waiting }
        view.waitingLine = switch waiting {
        case 0: nil
        case 1: "Waiting for you on another page · ⌘K"
        default: "\(waiting) sessions on other pages wait for you · ⌘K"
        }
        view.sessionsTitle = menuOpen ? "Sessions ▴" : (loaded || waiting > 0 ? "Sessions ▾" : nil)
        view.title = title
        textView.textColor = current.queued ? Theme.dim : Theme.text
        renderList()
        renderPageBar()
        renderCards()
        let held = loaded ? state?.held : nil
        view.setHeld(held == returnedHeld ? nil : held)
        let links = changes.compactMap { ReturnLink.url($0.openUrl) }
        // A look that saw only part of the page may have kept an older comparison behind a newer entry.
        view.setChange(
            loaded || !candidates.isEmpty ? nil : changeLine,
            url: links.first { $0.path.contains("/compare/") } ?? links.first)
        view.readOnlyReason = readOnly
        if readOnly != nil, panel.firstResponder === textView { focusInput() }
        renderVoice()
        renderNotice()
        renderStatus()
        resize()
    }

    private var changeLine: String? {
        guard !changes.isEmpty else { return nil }
        // New commits say more than the name of the newest one.
        let told = changes.contains { $0.kind == "commits-added" }
            ? changes.filter { $0.kind != "revision-updated" } : changes
        if told.count == 1, told[0].kind == "commits-added" { return "\(told[0].summary) since you were last here" }
        return told.map { change in
            if change.section == "status", let before = change.before, let after = change.after {
                return "Status changed: \(before) → \(after)"
            }
            return change.summary
        }.joined(separator: " · ")
    }

    /// What the bar says the agent gets from the page: the page's read, or the open session's.
    private var visibleRead: PageRead? {
        guard loaded else { return candidates.isEmpty ? page.read : nil }
        let pageTask = current.task?.taskId ?? current.requestedTaskId
        let samePage = (state?.taskId ?? summary?.taskId ?? pageTask) == pageTask
        return PageWording.inConversation(
            page: candidates.isEmpty && samePage ? page.read : nil, session: state?.read)
    }

    private func renderPageBar() {
        var bar = PageBarContent()
        let takesExtension = current.bundleId.map(BrowserCapture.takesExtension) ?? true
        let read = visibleRead
        if loaded {
            if let folder = state?.folder {
                bar.folder = PageWording.openSessionFolder(folder)
                bar.folderTip = folder.path.map { "This session works in \($0)" }
                    ?? "This session works in an empty folder"
            }
        } else if candidates.isEmpty, let folder = page.folder {
            bar.folder = PageWording.newSessionFolder(folder)
            bar.folderTip = "\(folder.path ?? "An empty folder"). Choose the folder for new sessions on this page (⌘O)"
            bar.picksFolder = true
            bar.folderGone = folder.gone == true
            if let path = folder.suggestion {
                bar.suggestion = "Use \(PageWording.name(path))"
                bar.suggestionTip = "\(path), chosen for another page from here"
            }
        }
        if let read {
            let age = SessionRowText.age(Date(timeIntervalSince1970: (read.readAt ?? 0) / 1000), now: now())
            var source = "this page"
            if current.requestedTaskId == nil {
                if case .tab = current.capture {} else { source = current.appName }
            }
            let setUp = extensionSetUp()
            bar.line = PageWording.summary(
                read, age: age, source: source, takesExtension: takesExtension, extensionSetUp: setUp)
            // Said on every page without the extension, so it waits behind the ⓘ.
            bar.isCollapsed = read.state == "url-only"
            if bar.line != nil, read.state != "nothing" {
                bar.details = PageWording.details(
                    read, age: age, takesExtension: takesExtension, extensionSetUp: setUp)
            }
            bar.expanded = page.expanded
        } else if !loaded, current.task == nil, candidates.isEmpty, current.bindingError == nil,
                  current.requestedTaskId == nil {
            switch current.capture {
            case nil, .tab: bar.line = "Reading the page…"
            default: break
            }
        }
        view.pageBar.show(bar)
    }

    private func renderList() {
        let now = now()
        view.sessions.keyView.setAccessibilityLabel(page.isPicking ? "Folders" : "Sessions")
        if page.isPicking {
            view.sessions.show(
                page.sections.map { section in
                    SessionSection(heading: section.heading, rows: section.rows.map { row in
                        let status = row.isCurrent ? "current" : row.detail
                        return SessionRow(
                            id: row.id, title: row.title, chip: nil, status: status, state: status,
                            statusColor: Theme.dim, dot: row.isCurrent ? Theme.green : Theme.chipBorder)
                    })
                },
                selected: page.selection)
        } else if view.showsMenu {
            var sections: [SessionSection] = []
            if !pageSessions.isEmpty {
                sections.append(SessionSection(heading: "This page", rows: pageSessions.map {
                    SessionRowText.row(
                        $0, chip: $0.passage, turns: false, isOpen: $0.conversationId == conversationId, now: now)
                }))
            }
            if !otherSessions.isEmpty {
                sections.append(SessionSection(heading: "Working on other pages", rows: otherSessions.map {
                    SessionRowText.row(
                        $0, chip: $0.pageLabel, turns: false, isOpen: $0.conversationId == conversationId, now: now)
                }))
            }
            view.sessions.show(sections, selected: menuSelection)
        } else if view.showsList {
            if let index = pageSessions.firstIndex(where: { $0.conversationId == selection }), index >= Self.listLimit {
                showAll = true
            }
            let shown = showAll ? pageSessions[...] : pageSessions.prefix(Self.listLimit)
            let heading = switch current.task?.kind {
            case "github-pr": "On this pull request"
            case "jira", "github-issue": "On this ticket"
            default: "On this page"
            }
            view.sessions.show(
                [SessionSection(
                    heading: heading,
                    rows: shown.map { SessionRowText.row($0, chip: $0.passage, turns: true, isOpen: false, now: now) },
                    hidden: pageSessions.count - shown.count)],
                selected: selection)
        }
    }

    private func renderCards() {
        if let candidateCard, conversationId == nil {
            view.setCards([candidateCard])
            return
        }
        guard loaded, let state else {
            requestCards = [:]
            view.setCards([])
            return
        }
        // What was typed for a command that has since been answered or withdrawn goes to the prompt.
        let orphans = cardTexts.close(conversationId: state.conversationId, open: Set(state.requests.map(\.id)))
        let typedOn = (panel.firstResponder as? NSView).flatMap { focused in
            requestCards.first { focused.isDescendant(of: $0.value.card) }
        }
        var cards: [CardView] = []
        var kept: [String: (card: CardView, numbered: Bool)] = [:]
        var numberNext = true
        var newQuestion: QuestionCard?
        for request in state.requests {
            let numbered = request.isApproval && numberNext
            if request.isApproval { numberNext = false }
            let entry: (card: CardView, numbered: Bool)
            if let existing = requestCards[request.id], existing.numbered == numbered {
                entry = existing
            } else if request.isApproval {
                let card = approvalCard(request, numbered: numbered)
                card.isAnswered = requestCards[request.id]?.card.isAnswered ?? false
                entry = (card, numbered)
            } else if request.kind == "question" {
                let card = QuestionCard(request) { [weak self] answer in self?.answer(request.id, answer) }
                newQuestion = card
                entry = (card, false)
            } else if request.kind == "decision" {
                entry = (decisionCard(request), false)
            } else if request.kind == "draft" {
                entry = (draftCard(request), false)
            } else {
                continue
            }
            (entry.card as? DraftCard)?.show(request, text: cardTexts[request.id] ?? request.text ?? "")
            kept[request.id] = entry
            cards.append(entry.card)
        }
        requestCards = kept
        view.setCards(cards)
        announce(announcementPlanner.update(state, visible: !offscreen && panel.isVisible && !menuOpen))
        if !orphans.isEmpty {
            setText(([textView.string] + orphans).filter { !$0.isBlank }.joined(separator: "\n\n"))
        }
        // The field that had the keyboard is gone with its card, or was drawn again with a number. AppKit
        // may have given the keyboard to another card, where the next key must not land.
        if let typedOn, kept[typedOn.key]?.card !== typedOn.value.card {
            if let card = kept[typedOn.key]?.card as? ApprovalCard {
                // A field that gets its size while it has the keyboard selects its text again.
                view.layoutSubtreeIfNeeded()
                card.focusField()
            } else {
                focusInput()
            }
        }
        // Not offscreen: a rendered state shows no field as focused.
        if !offscreen, let newQuestion { focusIfIdle(newQuestion) }
    }

    /// Only when nothing is being typed or said: a question must not take the keyboard from a reply.
    func focusIfIdle(_ question: QuestionCard) {
        guard textView.string.isEmpty, voice?.isActive != true, !isTypingOnCard, let input = question.firstInput
        else { return }
        view.layoutSubtreeIfNeeded()
        panel.makeFirstResponder(input)
    }

    private func approvalCard(_ request: ConversationRequest, numbered: Bool) -> ApprovalCard {
        let options = request.options ?? []
        return ApprovalCard(
            request, numbered: numbered, typed: cardTexts[request.id] ?? "",
            onPick: { [weak self] index in self?.answer(request.id, .option(options[index].id)) },
            onType: { [weak self] text in
                guard let self, let id = self.conversationId else { return }
                self.cardTexts.type(text, on: request.id, conversationId: id, isDraft: false)
            },
            onInstead: { [weak self] text in self?.sendInstead(text, of: request.id) })
    }

    /// Never numbered: ⌘1…⌘9 answer what the agent waits for, and a proposal holds nothing up.
    private func decisionCard(_ request: ConversationRequest) -> OptionsCard {
        OptionsCard(
            heading: "Save this decision?", detail: request.text,
            note: request.rationale.flatMap { $0.isEmpty ? nil : $0 },
            options: ["Save", "Discard"], numbered: false, stacked: false, prose: true
        ) { [weak self] index in self?.answer(request.id, index == 0 ? .option("accept") : .decline) }
    }

    /// Never numbered: what leaves the Mac is approved with a click on the card that shows it.
    private func draftCard(_ request: ConversationRequest) -> DraftCard {
        let card = DraftCard(
            request, text: cardTexts[request.id] ?? request.text ?? "",
            onAccept: { [weak self] in self?.accept(request.id) },
            onDiscard: { [weak self] in self?.answer(request.id, .decline) })
        card.onResize = { [weak self] in self?.resize() }
        card.onEdit = { [weak self] text in
            guard let self, let id = self.conversationId else { return }
            self.cardTexts.type(text, on: request.id, conversationId: id, isDraft: true)
        }
        card.onEndEditing = { [weak self] in self?.saveEdits() }
        return card
    }

    private func renderNotice() {
        var shown = notice
        var link: URL?
        if view.showsMenu {
            // Only what was asked in the menu; the conversation's own lines are behind it.
        } else if let message = fixtureVoice?.message ?? voice?.message {
            shown = (message.text, message.isError)
            link = message.link
        } else if let error = current.bindingError {
            shown = (error, true)
        } else if shown == nil, loaded, let state, state.status == .failed {
            shown = ("\(state.error ?? "The agent stopped with an error.")\nSend a message to try again.", true)
        } else if shown == nil, !loaded {
            if case .failed(let denied) = current.capture {
                shown = (denied
                    ? "Allow Clip to control \(current.appName) in System Settings → Privacy & Security → Automation."
                    : "Couldn't read the tab in \(current.appName).", true)
            } else if case .privateWindow = current.capture {
                shown = ("Private window. Clip didn't read the page.", false)
            }
        }
        view.setNotice(shown?.text, isError: shown?.isError ?? false, link: link)
    }

    /// Tells VoiceOver about requests and the end of a turn, never while hidden or rendering states.
    private func announce(_ announcements: [AnnouncementPlanner.Announcement]) {
        for announcement in announcements {
            post(announcement.text, priority: announcement.priority == .high ? .high : .medium)
        }
    }

    private func post(_ text: String, priority: NSAccessibilityPriorityLevel) {
        guard !offscreen, panel.isVisible else { return }
        NSAccessibility.post(
            element: panel, notification: .announcementRequested,
            userInfo: [.announcement: text, .priority: priority.rawValue])
    }

    private static func agentLine(_ state: ConversationState) -> String {
        state.model.map { "\(state.agent) · \($0)" } ?? state.agent
    }

    private func renderStatus() {
        let phase = voicePhase
        if phase != .idle {
            view.setStatus(VoiceWording.status(phase), hints: VoiceWording.hints(phase))
            textView.placeholder = placeholder
            return
        }
        // Offered only where a hold would work and the words would go into an empty prompt.
        var talk: String?
        if voice != nil || fixtureVoice != nil, textView.string.isBlank, readOnly == nil, !current.queued {
            let name = shortcutName()
            if !name.isEmpty { talk = "Hold \(name) Talk · " }
        }
        var line = (loaded ? state.map(Self.agentLine) : nil) ?? agentLine
        if page.isPicking {
            view.setStatus("New sessions only · ↑↓ Choose · ⏎ Use", hints: "Esc Back")
            return
        }
        if menuOpen {
            view.setStatus("⌘K Close · ↑↓ Choose", hints: "⌘T Open in Terminal · ⌘N New session")
            return
        }
        let word: String? = if loaded {
            switch state?.status {
            case nil, .starting: "starting…"
            case .working: "working"
            case .waiting: "waiting for you"
            case .stopped: "stopped"
            case .failed: "failed"
            case .idle: nil
            }
        } else if conversationId != nil {
            "opening…"
        } else if current.queued {
            "reading the page…"
        } else {
            nil
        }
        if let word { line += " · \(word)" }
        // A running turn says what it is doing and for how long, not which agent does it.
        if loaded, let state, state.status.isRunning, let progress = state.progress {
            line = ProgressLine.text(
                progress, waiting: state.status == .waiting, now: now().timeIntervalSince1970 * 1000)
        }

        if view.showsList {
            // Under a list the status line says what Return will do instead.
            let verb: String? = if let session = selected {
                if session.readOnly != nil {
                    // Return opens it, but will not send what is typed to it.
                    textView.string.isBlank ? "⏎ Open" : nil
                } else if session.status.isRunning {
                    textView.string.isBlank ? "⏎ Open" : "⏎ Send"
                } else {
                    "⏎ Continue"
                }
            } else {
                "⏎ Send"
            }
            view.setStatus(
                word ?? verb.map { "\($0) · ↑↓ Choose" } ?? "↑↓ Choose", hints: "⌘N New session", lead: talk)
            textView.placeholder = placeholder
            return
        }

        let hints: String
        var lead: String?
        if !candidates.isEmpty, conversationId == nil {
            hints = "⌘1 Choose · Esc Hide"
        } else if current.bindingError != nil, conversationId == nil {
            hints = "⏎ Retry · Esc Hide"
        } else if isRunning {
            hints = "⌘. Stop · Esc Hide"
        } else if readOnly != nil {
            hints = "Esc Hide"
        } else if loaded {
            hints = "⏎ Send · ⌘N New · Esc Hide"
            lead = talk
        } else {
            hints = "⏎ Send · Esc Hide"
            if conversationId == nil { lead = talk }
        }
        view.setStatus(line, hints: hints, lead: lead)
        textView.placeholder = placeholder
    }

    /// Always names the session the text will go to.
    private var placeholder: String {
        if case .listening(let words) = voicePhase, words.isEmpty { return "Speak now…" }
        if loaded || returning != nil { return isRunning ? "Reply when this turn ends…" : "Reply…" }
        if view.showsList {
            guard let session = selected else { return "Ask in a new session…" }
            let title = session.title.count > 52 ? session.title.prefix(51) + "…" : session.title[...]
            let verb = session.readOnly != nil ? "Read" : (session.status == .waiting ? "Answer" : "Continue")
            return "\(verb) “\(title)”…"
        }
        guard case .tab = current.capture else { return "Ask anything…" }
        // Until the page is read, and until one is chosen, nothing is claimed about it.
        if current.task == nil { return "Ask anything…" }
        return PageWording.prompt(state: page.read?.state)
    }
}
