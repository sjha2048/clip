// What Clip needs from a speech engine. Nothing here names one: another engine is another type that
// conforms to `SpeechTranscriptionProvider`, passed in where `AppDelegate` makes the window.
import Foundation

/// Why Clip cannot listen. `VoiceWording` says each one and what to do about it.
enum SpeechProblem: Error, Equatable, Sendable {
    case microphoneDenied
    case noMicrophone
    /// This Mac cannot recognize speech locally. Nothing is ever sent to a server instead.
    case unsupportedDevice
    case unsupportedLanguage
    case modelUnavailable
    /// The microphone or the engine stopped by itself.
    case interrupted
}

enum SpeechReadiness: Equatable, Sendable {
    case ready
    /// `prepare` has something to ask or to download first.
    case needsSetup
    case unavailable(SpeechProblem)
}

enum SpeechSetupStep: Equatable, Sendable {
    case askingForMicrophone
    /// From 0 to 1; nil before the size is known.
    case downloadingModel(Double?)
}

/// A local speech engine together with its microphone.
protocol SpeechTranscriptionProvider: Sendable {
    /// Only looks: never asks for access, downloads, or opens the microphone.
    func readiness(for locale: Locale) async -> SpeechReadiness

    /// Asks for access and gets the model, and never opens the microphone. It may take longer than the
    /// hold that caused it. Cancelling the caller stops the wait, not a download under way, which the
    /// next call joins. Throws a `SpeechProblem`.
    func prepare(
        for locale: Locale, onStep: @escaping @Sendable (SpeechSetupStep) -> Void
    ) async throws

    /// Opens the microphone for one utterance and returns once sound is being captured: from then on
    /// no word is lost. Cancelling the caller closes the microphone and throws. Throws a `SpeechProblem`.
    func startSession(for locale: Locale) async throws -> any SpeechTranscriptionSession
}

/// One utterance. A session shares nothing with the one before or after it.
protocol SpeechTranscriptionSession: Sendable {
    /// Each element is everything heard so far and replaces the element before it. Ends after `finish`
    /// or `cancel`; throws a `SpeechProblem` when listening stops by itself. Read by one consumer.
    var updates: AsyncThrowingStream<String, any Error> { get }

    /// Closes the microphone before anything else, then returns the whole utterance once the engine has
    /// caught up. Empty when nothing was said.
    func finish() async throws -> String

    /// Closes the microphone and drops the utterance. Works at any time, also during `finish`, and does
    /// nothing the second time.
    func cancel()
}
