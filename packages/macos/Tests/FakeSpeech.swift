// A speech engine that does what a test tells it and counts what it was asked. Everything runs on the
// main actor, so `settle()` is enough to see what a call caused.
import Foundation

/// A call that waits until the test lets it through, or until its caller is cancelled.
@MainActor
final class Gate {
    private var waiters: [UUID: CheckedContinuation<Void, any Error>] = [:]
    private var outcome: Result<Void, any Error>?

    /// `cancellable` false is a call that hangs whatever its caller does.
    func wait(cancellable: Bool = true) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if let outcome {
                    continuation.resume(with: outcome)
                } else if cancellable, Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                } else {
                    waiters[id] = continuation
                }
            }
        } onCancel: {
            guard cancellable else { return }
            // Only this caller: another may be waiting at the same gate.
            Task { @MainActor in self.waiters.removeValue(forKey: id)?.resume(throwing: CancellationError()) }
        }
    }

    /// Lets every waiting and later call through. Only the first opening counts.
    func open(_ outcome: Result<Void, any Error> = .success(())) {
        guard self.outcome == nil else { return }
        self.outcome = outcome
        for waiter in waiters.values { waiter.resume(with: outcome) }
        waiters = [:]
    }
}

@MainActor
final class FakeSpeech: SpeechTranscriptionProvider {
    // The script. Set before the hold that should meet it.

    /// What `readiness` answers.
    var readinessAnswer = SpeechReadiness.ready
    /// When set, `readiness` answers only once it is opened.
    var readinessGate: Gate?
    /// Steps `prepare` reports before it waits or returns. More can be sent with `step`.
    var prepareSteps: [SpeechSetupStep] = []
    var prepareGate: Gate?
    var prepareError: (any Error)?
    var startGate: Gate?
    var startError: (any Error)?
    /// False makes a gated `startSession` stay even when its caller gives up.
    var startHonorsCancel = true
    /// Copied into each session when it starts.
    var finishGate: Gate?
    var finishError: (any Error)?
    /// What `finish` returns; nil means the last snapshot sent.
    var finishText: String?
    /// Keeps `updates` open after `finish` and `cancel`, to send snapshots that come too late.
    var keepsStreamOpen = false

    // What happened.

    private(set) var readinessCalls = 0
    private(set) var prepareCalls = 0
    private(set) var startCalls = 0
    private(set) var sessions: [FakeSpeechSession] = []
    private(set) var locales: [Locale] = []
    /// Starts under way plus sessions not yet finished or cancelled.
    private(set) var openMicrophones = 0

    var isMicrophoneOpen: Bool { openMicrophones > 0 }
    var session: FakeSpeechSession? { sessions.last }
    var calls: Int { readinessCalls + prepareCalls + startCalls }

    private var onStep: (@Sendable (SpeechSetupStep) -> Void)?

    func step(_ step: SpeechSetupStep) { onStep?(step) }

    fileprivate func closedMicrophone() { openMicrophones -= 1 }

    func readiness(for locale: Locale) async -> SpeechReadiness {
        readinessCalls += 1
        locales.append(locale)
        try? await readinessGate?.wait(cancellable: false)
        return readinessAnswer
    }

    func prepare(for locale: Locale, onStep: @escaping @Sendable (SpeechSetupStep) -> Void) async throws {
        prepareCalls += 1
        self.onStep = onStep
        for step in prepareSteps { onStep(step) }
        try await prepareGate?.wait()
        if let prepareError { throw prepareError }
    }

    func startSession(for locale: Locale) async throws -> any SpeechTranscriptionSession {
        startCalls += 1
        openMicrophones += 1
        do {
            try await startGate?.wait(cancellable: startHonorsCancel)
            if let startError { throw startError }
        } catch {
            openMicrophones -= 1
            throw error
        }
        let session = FakeSpeechSession(provider: self)
        sessions.append(session)
        return session
    }
}

@MainActor
final class FakeSpeechSession: SpeechTranscriptionSession {
    nonisolated let updates: AsyncThrowingStream<String, any Error>
    private let stream: AsyncThrowingStream<String, any Error>.Continuation
    private let provider: FakeSpeech
    private let finishGate: Gate?
    private let finishError: (any Error)?
    private let finishText: String?
    private let keepsStreamOpen: Bool

    private(set) var finishCalls = 0
    private(set) var cancelCalls = 0
    private(set) var isMicrophoneOpen = true
    private(set) var lastSent = ""

    fileprivate init(provider: FakeSpeech) {
        (updates, stream) = AsyncThrowingStream.makeStream(of: String.self, throwing: (any Error).self)
        self.provider = provider
        finishGate = provider.finishGate
        finishError = provider.finishError
        finishText = provider.finishText
        keepsStreamOpen = provider.keepsStreamOpen
    }

    /// One snapshot: everything heard so far.
    func send(_ text: String) {
        lastSent = text
        stream.yield(text)
    }

    /// Listening stops by itself.
    func fail(_ error: any Error) {
        stream.finish(throwing: error)
    }

    func finish() async throws -> String {
        finishCalls += 1
        closeMicrophone()
        // A real engine can hang here whatever happens to the caller.
        try await finishGate?.wait(cancellable: false)
        if !keepsStreamOpen { stream.finish() }
        if let finishError { throw finishError }
        return finishText ?? lastSent
    }

    /// The protocol's `cancel` is synchronous; Clip calls it on the main actor.
    nonisolated func cancel() {
        MainActor.assumeIsolated {
            cancelCalls += 1
            closeMicrophone()
            if !keepsStreamOpen { stream.finish() }
        }
    }

    private func closeMicrophone() {
        guard isMicrophoneOpen else { return }
        isMicrophoneOpen = false
        provider.closedMicrophone()
    }
}
