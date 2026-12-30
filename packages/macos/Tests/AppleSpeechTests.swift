// The Apple speech engine, on sound that `say` writes to a file and a capture that plays it where the
// microphone would be. Nothing here opens the microphone or asks for access to it.
import AVFAudio
import Foundation
import Speech
import Synchronization

/// A file, or silence, in place of the microphone: 100 ms at a time, then silence until it is stopped.
final class FileCapture: AudioCapture {
    enum Input: Sendable {
        case file(URL)
        /// A file whose second half arrives in another format, as after a change of device.
        case changingDevice(URL)
        case silence
        /// Opens and never delivers anything.
        case dead
        /// Stops by itself after the first buffer.
        case unplugged
    }

    private struct State {
        var isOpen = false
        var isStopped = false
        var player: Task<Void, Never>?
    }

    let permission: AVAudioApplication.recordPermission
    /// Yields once the whole file has been handed on.
    let played: AsyncStream<Void>
    private let hasPlayed: AsyncStream<Void>.Continuation
    private let input: Input
    private let pace: Duration
    private let state = Mutex(State())

    init(_ input: Input, permission: AVAudioApplication.recordPermission = .granted,
         pace: Duration = .milliseconds(25)) {
        self.input = input
        self.permission = permission
        self.pace = pace
        (played, hasPlayed) = AsyncStream<Void>.makeStream()
    }

    var isOpen: Bool { state.withLock { $0.isOpen } }

    /// The answer to a question nobody sees: no.
    func requestPermission() async -> Bool { false }

    func start(
        onSound: @escaping @Sendable (CapturedSound) -> Void,
        onFailure: @escaping @Sendable (SpeechProblem) -> Void
    ) async throws {
        var file: AVAudioFile?
        switch input {
        case .file(let url), .changingDevice(let url): file = try AVAudioFile(forReading: url)
        case .silence, .dead, .unplugged: break
        }
        let format = file?.processingFormat
            ?? AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        var buffers: [AVAudioPCMBuffer] = []
        while let file, file.framePosition < file.length {
            let buffer = Self.silence(format)
            try file.read(into: buffer)
            buffers.append(buffer)
        }
        if case .changingDevice = input {
            let half = buffers.count / 2
            buffers = buffers[..<half] + buffers[half...].map(Self.doubled)
        }
        let recorded = buffers.map { CapturedSound(buffer: $0) }
        try state.withLock { state in
            if state.isStopped { throw CancellationError() }
            state.isOpen = true
            guard case .dead = input else {
                state.player = Task.detached { [recorded, pace, input, hasPlayed] in
                    let format = recorded.last?.buffer.format
                        ?? AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
                    for sound in recorded where !Task.isCancelled {
                        onSound(sound)
                        try? await Task.sleep(for: pace)
                    }
                    hasPlayed.yield()
                    while !Task.isCancelled {
                        onSound(CapturedSound(buffer: Self.silence(format)))
                        if case .unplugged = input { return onFailure(.interrupted) }
                        try? await Task.sleep(for: pace)
                    }
                }
                return
            }
        }
    }

    func stop() {
        state.withLock { state in
            state.isStopped = true
            state.isOpen = false
            state.player?.cancel()
        }
    }

    func closed() async {
        await state.withLock { $0.player }?.value
    }

    /// The same sound at twice the rate on two channels.
    private static func doubled(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer {
        let format = AVAudioFormat(standardFormatWithSampleRate: buffer.format.sampleRate * 2, channels: 2)!
        let doubled = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: buffer.frameLength * 2)!
        doubled.frameLength = doubled.frameCapacity
        for channel in 0..<2 {
            for frame in 0..<Int(doubled.frameLength) {
                doubled.floatChannelData![channel][frame] = buffer.floatChannelData![0][frame / 2]
            }
        }
        return doubled
    }

    private static func silence(_ format: AVAudioFormat) -> AVAudioPCMBuffer {
        let tenth = AVAudioFrameCount(format.sampleRate / 10)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: tenth)!
        buffer.frameLength = buffer.frameCapacity
        for channel in 0..<Int(format.channelCount) {
            buffer.floatChannelData?[channel].update(repeating: 0, count: Int(buffer.frameLength))
        }
        return buffer
    }
}

/// Each session takes the capture that `next` holds when it starts.
final class CaptureSlot: Sendable {
    private let capture: Mutex<FileCapture>

    init(_ capture: FileCapture) { self.capture = Mutex(capture) }

    var next: FileCapture {
        get { capture.withLock { $0 } }
        set { capture.withLock { $0 = newValue } }
    }
}

/// Has `say` write the words to a file, which plays nothing, and deletes it after `body`.
@MainActor
func withSpokenFile(_ words: String, _ body: (URL) async throws -> Void) async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("clip-\(UUID().uuidString).aiff")
    defer { try? FileManager.default.removeItem(at: url) }
    let say = Process()
    say.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    // The pause stands for the moment between holding the shortcut and speaking.
    say.arguments = ["-v", "Samantha", "-o", url.path, "[[slnc 300]] " + words]
    try say.run()
    say.waitUntilExit()
    check(say.terminationStatus == 0, "say failed")
    try await body(url)
}

private func collect(_ session: any SpeechTranscriptionSession) -> Task<[String], any Error> {
    Task {
        var snapshots: [String] = []
        for try await snapshot in session.updates { snapshots.append(snapshot) }
        return snapshots
    }
}

@MainActor
func runAppleSpeechTests() async {
    await test("apple speech: finalized segments stay and the guess after them is replaced") {
        var transcript = SegmentedTranscript()
        check(transcript.text == "")
        transcript.add("add a", isFinal: false)
        transcript.add("Add a test.", isFinal: false)
        check(transcript.text == "Add a test.", transcript.text)
        transcript.add("Add a test.", isFinal: true)
        check(transcript.text == "Add a test.", transcript.text)
        transcript.add(" Keep", isFinal: false)
        transcript.add(" Keep the API.", isFinal: false)
        check(transcript.text == "Add a test. Keep the API.", transcript.text)
        transcript.add(" Keep the API.", isFinal: true)
        transcript.add(" ", isFinal: false)
        check(transcript.text == "Add a test. Keep the API.", transcript.text)
    }

    let english = Locale(identifier: "en-US")
    let installed = await SpeechTranscriber.installedLocales.map { $0.identifier(.bcp47) }
    guard SpeechTranscriber.isAvailable, installed.contains("en-US") else {
        print("SKIPPED apple speech engine tests: no speech recognition or no en-US model on this Mac")
        return
    }

    await test("apple speech: a refused microphone is never opened") {
        let denied = FileCapture(.silence, permission: .denied)
        let provider = AppleSpeechProvider { denied }
        let readiness = await provider.readiness(for: english)
        check(readiness == .unavailable(.microphoneDenied), "\(readiness)")
        do {
            _ = try await provider.startSession(for: english)
            check(false, "started without access")
        } catch {
            check(error as? SpeechProblem == .microphoneDenied, "\(error)")
        }
        check(!denied.isOpen)

        let undecided = FileCapture(.silence, permission: .undetermined)
        let asking = AppleSpeechProvider { undecided }
        let before = await asking.readiness(for: english)
        check(before == .needsSetup, "\(before)")
        let steps = Mutex<[SpeechSetupStep]>([])
        do {
            try await asking.prepare(for: english) { step in steps.withLock { $0.append(step) } }
            check(false, "prepared after a refusal")
        } catch {
            check(error as? SpeechProblem == .microphoneDenied, "\(error)")
        }
        check(steps.withLock { $0 } == [.askingForMicrophone])
    }

    let slot = CaptureSlot(FileCapture(.silence))
    let provider = AppleSpeechProvider { slot.next }
    do {
        try await provider.prepare(for: english) { _ in }
    } catch {
        check(false, "prepare threw \(error)")
        return
    }

    await test("apple speech: two utterances in a row, each with cumulative snapshots and its own text") {
        let readiness = await provider.readiness(for: english)
        check(readiness == .ready, "\(readiness)")
        let utterances = [
            ("Add a regression test for the empty result. Keep the public API unchanged.",
             ["add a regression test", "empty result", "public api unchanged"], "regression"),
            ("Check the FastAPI route that queries pgvector, and don't push it yet.",
             ["route that queries", "don't push"], "route"),
        ]
        for (words, expected, early) in utterances {
            try await withSpokenFile(words) { url in
                let capture = FileCapture(.file(url))
                slot.next = capture
                let session = try await provider.startSession(for: english)
                let heard = collect(session)
                for await _ in capture.played { break }
                let text = try await session.finish()
                check(!capture.isOpen, "still open after finish")
                let lowercased = text.lowercased().replacingOccurrences(of: "\u{2019}", with: "'")
                for part in expected { check(lowercased.contains(part), "no \"\(part)\" in: \(text)") }
                if early == "regression" { check(text.hasPrefix("Add"), text) }
                check(text == text.trimmingCharacters(in: .whitespacesAndNewlines), "not trimmed: \(text)")

                let snapshots = try await heard.value.map { $0.lowercased() }
                check(snapshots.count > 1, "\(snapshots)")
                let first = snapshots.firstIndex { $0.contains(early) } ?? snapshots.endIndex
                check(first < snapshots.endIndex, "no snapshot has \(early): \(snapshots)")
                check(
                    snapshots[first...].allSatisfy { $0.contains(early) }, "words were dropped: \(snapshots)")
            }
        }
    }

    await test("apple speech: a format change mid-utterance keeps every word") {
        let spoken = "Add a regression test for the empty result. Keep the public API unchanged."
        try await withSpokenFile(spoken) { url in
            let capture = FileCapture(.changingDevice(url))
            slot.next = capture
            let session = try await provider.startSession(for: english)
            for await _ in capture.played { break }
            let text = try await session.finish()
            let words = text.lowercased().split { !$0.isLetter }.joined(separator: " ")
            check(
                words == "add a regression test for the empty result keep the public api unchanged",
                text)
        }
    }

    await test("apple speech: cancelling mid-utterance closes the input and ends the updates") {
        try await withSpokenFile(
            "Add a regression test for the empty result. Keep the API unchanged."
        ) { url in
            let capture = FileCapture(.file(url))
            slot.next = capture
            let session = try await provider.startSession(for: english)
            var heard = 0
            for try await _ in session.updates {
                heard += 1
                session.cancel()
                check(!capture.isOpen, "still open after cancel")
            }
            check(heard >= 1)
            session.cancel()
            do {
                let text = try await session.finish()
                check(false, "finish after cancel returned \(text)")
            } catch {
                check(error is CancellationError, "\(error)")
            }
        }
    }

    await test("apple speech: finishing straight away gives no text") {
        let capture = FileCapture(.silence)
        slot.next = capture
        let session = try await provider.startSession(for: english)
        let heard = collect(session)
        let text = try await session.finish()
        check(text == "", text)
        let snapshots = try await heard.value
        check(snapshots.allSatisfy { $0.isEmpty }, "\(snapshots)")
        check(!capture.isOpen)
    }

    await test("apple speech: cancelling a start that hears nothing closes the input") {
        let capture = FileCapture(.dead)
        slot.next = capture
        let start = Task { try await provider.startSession(for: english) }
        while !capture.isOpen { try await Task.sleep(for: .milliseconds(5)) }
        start.cancel()
        do {
            _ = try await start.value
            check(false, "started without sound")
        } catch {
            check(error is CancellationError, "\(error)")
        }
        check(!capture.isOpen)
    }

    await test("apple speech: an input that stops by itself fails the updates and finish") {
        let capture = FileCapture(.unplugged)
        slot.next = capture
        let session = try await provider.startSession(for: english)
        do {
            for try await _ in session.updates {}
            check(false, "updates ended without a problem")
        } catch {
            check(error as? SpeechProblem == .interrupted, "\(error)")
        }
        do {
            _ = try await session.finish()
            check(false, "finish returned")
        } catch {
            check(error as? SpeechProblem == .interrupted, "\(error)")
        }
        check(!capture.isOpen)
    }

    await test("apple speech: a session nobody keeps closes the input") {
        let capture = FileCapture(.silence)
        slot.next = capture
        _ = try await provider.startSession(for: english)
        check(!capture.isOpen)
    }
}
