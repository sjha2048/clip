// Clip's speech engine: SpeechAnalyzer and SpeechTranscriber, entirely on this Mac.
import AVFAudio
import Foundation
import Speech
import Synchronization

private typealias Snapshots = AsyncThrowingStream<String, any Error>.Continuation
private typealias Sounds = AsyncThrowingStream<CapturedSound, any Error>

final class AppleSpeechProvider: SpeechTranscriptionProvider {
    private let makeCapture: @Sendable () -> any AudioCapture
    private let downloads = ModelDownloads()

    init(capture: @escaping @Sendable () -> any AudioCapture = { MicrophoneCapture() }) {
        makeCapture = capture
    }

    func readiness(for locale: Locale) async -> SpeechReadiness {
        guard SpeechTranscriber.isAvailable else { return .unavailable(.unsupportedDevice) }
        guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
            return .unavailable(.unsupportedLanguage)
        }
        let permission = makeCapture().permission
        if permission == .denied { return .unavailable(.microphoneDenied) }
        // `.installed` also means that Clip has reserved the language, which macOS remembers across
        // launches. A model that is on this Mac but not reserved reads `.supported`, and `prepare` then
        // only has to reserve it.
        let transcribers = makeTranscribers(supported)
        let status = await AssetInventory.status(forModules: [transcribers.live, transcribers.accurate])
        return permission == .granted && status == .installed ? .ready : .needsSetup
    }

    func prepare(
        for locale: Locale, onStep: @escaping @Sendable (SpeechSetupStep) -> Void
    ) async throws {
        guard SpeechTranscriber.isAvailable else { throw SpeechProblem.unsupportedDevice }
        guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
            throw SpeechProblem.unsupportedLanguage
        }
        let capture = makeCapture()
        switch capture.permission {
        case .granted: break
        case .undetermined:
            onStep(.askingForMicrophone)
            guard await capture.requestPermission() else { throw SpeechProblem.microphoneDenied }
        default: throw SpeechProblem.microphoneDenied
        }
        try Task.checkCancellation()
        for try await fraction in downloads.install(supported) { onStep(.downloadingModel(fraction)) }
        // A cancelled wait ends the loop without an error.
        try Task.checkCancellation()
    }

    func startSession(for locale: Locale) async throws -> any SpeechTranscriptionSession {
        try Task.checkCancellation()
        let capture = makeCapture()
        // Opening the input without it would make macOS ask in the middle of a hold.
        guard capture.permission == .granted else { throw SpeechProblem.microphoneDenied }
        let session = AppleSpeechSession(locale: locale, capture: capture)
        do {
            try await withTaskCancellationHandler {
                try await session.open()
            } onCancel: {
                session.cancel()
            }
            try Task.checkCancellation()
        } catch {
            session.cancel()
            throw error
        }
        return session
    }
}

/// Two passes go over the same sound. Fast results show words after about a second but get some of them
/// wrong; without them the text is right but none of it shows for about four. So the live pass is the
/// preview and the accurate one is what gets dictated.
private func makeTranscribers(_ locale: Locale) -> (live: SpeechTranscriber, accurate: SpeechTranscriber) {
    func transcriber(_ options: Set<SpeechTranscriber.ReportingOption>) -> SpeechTranscriber {
        SpeechTranscriber(
            locale: locale, transcriptionOptions: [], reportingOptions: options, attributeOptions: [])
    }
    return (transcriber([.volatileResults, .fastResults]), transcriber([]))
}

/// The engine reports an utterance in pieces: finalized segments that stay, then one changing guess at
/// what follows them. Segments bring their own spaces.
struct SegmentedTranscript {
    private var finalized = ""
    private var pending = ""

    mutating func add(_ segment: String, isFinal: Bool) {
        if isFinal {
            finalized += segment
            pending = ""
        } else {
            pending = segment
        }
    }

    /// Everything heard so far.
    var text: String { (finalized + pending).trimmingCharacters(in: .whitespacesAndNewlines) }
}

/// One download for each language, however many callers wait for it, and whether or not they still do.
private final class ModelDownloads: Sendable {
    private typealias Watcher = AsyncThrowingStream<Double?, any Error>.Continuation
    private struct Download {
        var watchers: [Watcher] = []
        /// Nil until there is something to download, then the last fraction reported.
        var progress: Double??
    }

    private let running = Mutex<[String: Download]>([:])

    /// The fractions of a download, ending once the model can be used. Nothing is yielded when it is
    /// already on this Mac. Leaving the iteration early leaves the download running.
    func install(_ locale: Locale) -> AsyncThrowingStream<Double?, any Error> {
        let (stream, watcher) = AsyncThrowingStream<Double?, any Error>.makeStream(
            bufferingPolicy: .bufferingNewest(1))
        let key = locale.identifier
        let isFirst = running.withLock { running in
            let isFirst = running[key] == nil
            running[key, default: Download()].watchers.append(watcher)
            if let progress = running[key]?.progress { watcher.yield(progress) }
            return isFirst
        }
        if isFirst {
            Task {
                var failure: SpeechProblem?
                do { try await download(locale) } catch { failure = .modelUnavailable }
                let download = running.withLock { $0.removeValue(forKey: key) }
                for watcher in download?.watchers ?? [] { watcher.finish(throwing: failure) }
            }
        }
        return stream
    }

    private func download(_ locale: Locale) async throws {
        let reserved = await AssetInventory.reservedLocales
        if !reserved.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) }) {
            if reserved.count >= AssetInventory.maximumReservedLocales, let other = reserved.first {
                await AssetInventory.release(reservedLocale: other)
            }
            try await AssetInventory.reserve(locale: locale)
        }
        let transcribers = makeTranscribers(locale)
        let modules = [transcribers.live, transcribers.accurate]
        guard let request = try await AssetInventory.assetInstallationRequest(supporting: modules) else {
            return
        }
        let key = locale.identifier
        report(nil, for: key)
        let observation = request.progress.observe(\.fractionCompleted) { [self] progress, _ in
            report(progress.isIndeterminate ? nil : progress.fractionCompleted, for: key)
        }
        defer { observation.invalidate() }
        try await request.downloadAndInstall()
    }

    private func report(_ fraction: Double?, for key: String) {
        running.withLock { running in
            running[key]?.progress = .some(fraction)
            for watcher in running[key]?.watchers ?? [] { watcher.yield(fraction) }
        }
    }
}

/// The microphone feeds a queue in memory from the first moment; a task of its own loads the model and
/// then works through the queue, so that no word waits for the model or is lost to it.
private final class AppleSpeechSession: SpeechTranscriptionSession {
    let updates: AsyncThrowingStream<String, any Error>
    private let snapshots: Snapshots
    private let capture: any AudioCapture
    private let sound: Sounds.Continuation
    /// Yields when sound arrives, and fails if the session does before that.
    private let arrival: AsyncThrowingStream<Void, any Error>
    private let arrived: AsyncThrowingStream<Void, any Error>.Continuation
    private let transcription: Task<String, any Error>

    init(locale: Locale, capture: any AudioCapture) {
        let (updates, snapshots) = AsyncThrowingStream<String, any Error>.makeStream(
            bufferingPolicy: .bufferingNewest(1))
        let (sounds, sound) = Sounds.makeStream()
        let (arrival, arrived) = AsyncThrowingStream<Void, any Error>.makeStream(
            bufferingPolicy: .bufferingNewest(1))
        self.updates = updates
        self.snapshots = snapshots
        self.capture = capture
        self.sound = sound
        self.arrival = arrival
        self.arrived = arrived
        // Holds no reference to the session, so that a session nobody keeps still closes the microphone.
        transcription = Task {
            do {
                let text = try await transcribe(sounds, in: locale, into: snapshots)
                snapshots.finish()
                return text
            } catch {
                capture.stop()
                // Cancellation is not a problem to tell anyone about.
                let failure: any Error =
                    Task.isCancelled ? CancellationError() : error as? SpeechProblem ?? .interrupted
                snapshots.finish(throwing: failure)
                arrived.finish(throwing: failure)
                throw failure
            }
        }
    }

    deinit { cancel() }

    /// Returns once sound is being captured.
    func open() async throws {
        try await capture.start(
            onSound: { [sound, arrived] captured in
                sound.yield(captured)
                arrived.yield()
            },
            onFailure: { [sound, arrived] problem in
                sound.finish(throwing: problem)
                arrived.finish(throwing: problem)
            })
        var first = arrival.makeAsyncIterator()
        guard try await first.next() != nil else {
            try Task.checkCancellation()
            throw SpeechProblem.interrupted
        }
    }

    func finish() async throws -> String {
        capture.stop()
        // What arrives until the input is closed still belongs to the utterance.
        await capture.closed()
        sound.finish()
        return try await transcription.value
    }

    func cancel() {
        capture.stop()
        snapshots.finish()
        arrived.finish()
        // Before the queue ends, so that the task does not take the end for a `finish`.
        transcription.cancel()
        sound.finish()
    }
}

/// Runs until the sound ends and the engine has caught up, then returns the whole utterance.
private func transcribe(
    _ sounds: Sounds, in locale: Locale, into snapshots: Snapshots
) async throws -> String {
    guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
        throw SpeechProblem.unsupportedLanguage
    }
    let (live, accurate) = makeTranscribers(supported)
    // Nil when the model is not on this Mac.
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [live, accurate]) else {
        throw SpeechProblem.modelUnavailable
    }
    let (liveSound, liveInput) = AsyncStream<AnalyzerInput>.makeStream()
    let (accurateSound, accurateInput) = AsyncStream<AnalyzerInput>.makeStream()
    // Only a preview: dictation goes on if it fails, and nothing waits for it to end.
    let preview = Task {
        _ = try? await analyze(liveSound, with: live) { snapshots.yield($0) }
    }
    defer { preview.cancel() }

    return try await withThrowingTaskGroup(of: String?.self) { group in
        group.addTask { try await analyze(accurateSound, with: accurate) }
        group.addTask {
            try await convert(sounds, to: format, into: [liveInput, accurateInput])
            return nil
        }
        var text = ""
        for try await part in group { text = part ?? text }
        try Task.checkCancellation()
        return text
    }
}

/// One pass: an analyzer of its own, because two transcribers in one share a worker and blend their
/// options. Returns the text once `inputs` has ended and the engine has caught up.
private func analyze(
    _ inputs: AsyncStream<AnalyzerInput>, with transcriber: SpeechTranscriber,
    onText: @Sendable (String) -> Void = { _ in }
) async throws -> String {
    let analyzer = SpeechAnalyzer(
        modules: [transcriber],
        options: .init(priority: .userInitiated, modelRetention: .lingering))
    return try await withTaskCancellationHandler {
        try Task.checkCancellation()
        try await analyzer.start(inputSequence: inputs)
        // Waits for the end of the input, then ends the results.
        async let ending: Void = analyzer.finalizeAndFinishThroughEndOfInput()
        do {
            var transcript = SegmentedTranscript()
            for try await result in transcriber.results {
                transcript.add(String(result.text.characters), isFinal: result.isFinal)
                onText(transcript.text)
            }
            try await ending
            return transcript.text
        } catch {
            // Lets `ending` return.
            await analyzer.cancelAndFinishNow()
            throw error
        }
    } onCancel: {
        Task { await analyzer.cancelAndFinishNow() }
    }
}

/// Converts the sound once for both passes.
private func convert(
    _ sounds: Sounds, to format: AVAudioFormat, into inputs: [AsyncStream<AnalyzerInput>.Continuation]
) async throws {
    func pass(on buffer: AVAudioPCMBuffer?) {
        guard let buffer else { return }
        for input in inputs { input.yield(AnalyzerInput(buffer: buffer)) }
    }
    var resampler: Resampler?
    for try await captured in sounds {
        // The input can change mid-utterance, and its format with it.
        if resampler?.source != captured.buffer.format {
            pass(on: try resampler?.convert(nil))
            resampler = try Resampler(from: captured.buffer.format, to: format)
        }
        pass(on: try resampler?.convert(captured.buffer))
    }
    try Task.checkCancellation()
    pass(on: try resampler?.convert(nil))
    for input in inputs { input.finish() }
}

/// Turns the input's buffers into the model's format as one continuous stream.
private struct Resampler {
    private let converter: AVAudioConverter
    var source: AVAudioFormat { converter.inputFormat }

    init(from source: AVAudioFormat, to target: AVAudioFormat) throws {
        guard let converter = AVAudioConverter(from: source, to: target) else {
            throw SpeechProblem.interrupted
        }
        // Priming would delay the start of the utterance.
        converter.primeMethod = .none
        if source.channelCount > 2 {
            // An interface with many inputs: they are not a surround mix, so take the first.
            converter.channelMap = [0]
        } else {
            converter.downmix = source.channelCount == 2
        }
        self.converter = converter
    }

    /// Nil flushes what the converter still holds. Returns nil when there is nothing to hand on.
    func convert(_ buffer: AVAudioPCMBuffer?) throws -> AVAudioPCMBuffer? {
        let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
        let frames = buffer.map { Double($0.frameLength) * ratio } ?? 0
        guard let output = AVAudioPCMBuffer(
            pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(frames.rounded(.up)) + 1024)
        else { throw SpeechProblem.interrupted }
        // The converter calls the block on this thread, before `convert` returns.
        nonisolated(unsafe) var next = buffer
        let ended = buffer == nil
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if let current = next {
                next = nil
                inputStatus.pointee = .haveData
                return current
            }
            inputStatus.pointee = ended ? .endOfStream : .noDataNow
            return nil
        }
        if status == .error { throw SpeechProblem.interrupted }
        return output.frameLength > 0 ? output : nil
    }
}
