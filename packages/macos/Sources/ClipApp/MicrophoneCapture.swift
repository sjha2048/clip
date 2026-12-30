// The microphone, through AVAudioEngine. Only `AppleSpeechProvider` uses it.
import AVFAudio
import Foundation
import Synchronization

/// The input as the speech engine sees it, one instance for each utterance, so that a file can stand in
/// for the microphone in tests.
protocol AudioCapture: Sendable {
    var permission: AVAudioApplication.recordPermission { get }
    func requestPermission() async -> Bool
    /// Opens the input. `onSound` gets every buffer in order, off the main actor. `onFailure` is called
    /// if capture stops by itself.
    func start(
        onSound: @escaping @Sendable (CapturedSound) -> Void,
        onFailure: @escaping @Sendable (SpeechProblem) -> Void
    ) async throws
    /// Closes the input. Starts at once and never waits, from any thread and any number of times. A
    /// `start` under way closes the input itself and throws.
    func stop()
    /// Returns once the input that `stop` closed is closed.
    func closed() async
}

/// A buffer that has left the capture thread: a private copy with one owner, which AVFAudio cannot say.
struct CapturedSound: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
}

final class MicrophoneCapture: AudioCapture, @unchecked Sendable {
    // Starting or stopping an engine can block (Bluetooth), so it is never done on the main actor.
    private let queue = DispatchQueue(label: "dev.clip.microphone", qos: .userInitiated)
    private let isStopped = Mutex(false)
    // Only touched on `queue`.
    private var engine: AVAudioEngine?
    private var observer: (any NSObjectProtocol)?
    private var openings = 0

    var permission: AVAudioApplication.recordPermission { AVAudioApplication.shared.recordPermission }

    func requestPermission() async -> Bool { await AVAudioApplication.requestRecordPermission() }

    func start(
        onSound: @escaping @Sendable (CapturedSound) -> Void,
        onFailure: @escaping @Sendable (SpeechProblem) -> Void
    ) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            queue.async {
                continuation.resume(with: Result { try self.open(onSound: onSound, onFailure: onFailure) })
            }
        }
    }

    func stop() {
        isStopped.withLock { $0 = true }
        queue.async { self.close() }
    }

    func closed() async {
        await withCheckedContinuation { continuation in queue.async { continuation.resume() } }
    }

    private func open(
        onSound: @escaping @Sendable (CapturedSound) -> Void,
        onFailure: @escaping @Sendable (SpeechProblem) -> Void
    ) throws {
        if isStopped.withLock({ $0 }) { throw CancellationError() }
        openings += 1
        let opening = openings
        // A new engine each time, so that it never holds the format of a device that has gone.
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { throw SpeechProblem.noMicrophone }
        // Formed here, outside any actor: a block that inherits the main actor traps on the audio thread.
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            // The engine reuses the tap's buffer.
            if let copy = buffer.copy() as? AVAudioPCMBuffer { onSound(CapturedSound(buffer: copy)) }
        }
        self.engine = engine
        observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in
            // Stopping the engine from inside its own notification can deadlock.
            guard let self else { return }
            self.queue.async { self.reopen(after: opening, onSound: onSound, onFailure: onFailure) }
        }
        do {
            engine.prepare()
            try engine.start()
        } catch {
            close()
            throw SpeechProblem.noMicrophone
        }
        if isStopped.withLock({ $0 }) {
            close()
            throw CancellationError()
        }
    }

    /// The engine stops itself when the input changes: AirPods switching to their microphone, a device
    /// plugged in. The utterance goes on with whatever is the input now.
    private func reopen(
        after opening: Int, onSound: @escaping @Sendable (CapturedSound) -> Void,
        onFailure: @escaping @Sendable (SpeechProblem) -> Void
    ) {
        // Not for a notification left over from an engine that is already closed.
        guard opening == openings, engine != nil else { return }
        close()
        do {
            // Three times at most, so that a device that keeps changing cannot loop.
            guard openings <= 3 else { throw SpeechProblem.interrupted }
            try open(onSound: onSound, onFailure: onFailure)
        } catch is CancellationError {
            // Stopped meanwhile.
        } catch {
            onFailure(.interrupted)
        }
    }

    private func close() {
        guard let engine else { return }
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        self.engine = nil
    }
}
