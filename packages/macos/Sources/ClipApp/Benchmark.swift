import AppKit

/// `--benchmark-warm N`: times hotkey receipt → focused, editable prompt, then types a probe
/// through the normal event path to count dropped keystrokes. Prints one JSON object.
@MainActor
final class WarmBenchmark {
    /// The window's requests go nowhere: there is no daemon to measure.
    private final class NoDaemon: DaemonSending {
        func send(_ message: ClientMessage, completion: (@MainActor @Sendable (Bool) -> Void)?) {}
    }

    private struct Report: Encodable {
        let count: Int
        let p50Ms: Double
        let p95Ms: Double
        let minMs: Double
        let maxMs: Double
        let lostKeystrokes: Int
        let machine: String
        let buildMode: String
    }

    private static let probe: [(character: String, keyCode: UInt16)] = [("c", 8), ("l", 37), ("i", 34), ("p", 35)]

    private let window = ConversationController(daemon: NoDaemon(), draftStore: DraftStore(fileURL: nil))
    private var prompt: PromptTextView { window.view.promptView }
    private let iterations: Int

    init(iterations: Int) {
        // Opening reads no browser tab.
        window.fixtureSource = ("Benchmark", .notBrowser)
        self.iterations = iterations
    }

    func start() {
        Task { await run() }
    }

    private func run() async {
        // One unmeasured round so every measured one is warm.
        _ = await invoke()
        var samples: [Double] = []
        var lost = 0
        for _ in 0..<iterations {
            guard let result = await invoke() else { continue }
            samples.append(result.milliseconds)
            lost += result.lost
        }
        guard samples.count == iterations else {
            FileHandle.standardError.write(Data(
                "clip: the window got keyboard focus in only \(samples.count) of \(iterations) invocations\n".utf8))
            exit(1)
        }
        samples.sort()
        // Nearest-rank percentile.
        func percentile(_ p: Double) -> Double { samples[max(0, Int((p * Double(samples.count)).rounded(.up)) - 1)] }
        var buildMode = "release"
        assert({ buildMode = "debug"; return true }())
        let report = Report(
            count: samples.count, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
            minMs: samples[0], maxMs: samples[samples.count - 1], lostKeystrokes: lost,
            machine: Self.machine(), buildMode: buildMode)
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        do {
            print(String(decoding: try encoder.encode(report), as: UTF8.self))
        } catch {
            FileHandle.standardError.write(Data("clip: \(error)\n".utf8))
            exit(1)
        }
        exit(0)
    }

    private func invoke() async -> (milliseconds: Double, lost: Int)? {
        let received = DispatchTime.now()
        window.present()
        window.panel.displayIfNeeded()
        CATransaction.flush()
        var polls = 0
        while !isInputReady, polls < 500 {
            try? await Task.sleep(for: .milliseconds(1))
            polls += 1
        }
        guard isInputReady else {
            window.hide(restoreFocus: true)
            return nil
        }
        let elapsed = DispatchTime.now().uptimeNanoseconds - received.uptimeNanoseconds

        for key in Self.probe {
            guard let event = NSEvent.keyEvent(
                with: .keyDown, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.panel.windowNumber,
                context: nil, characters: key.character, charactersIgnoringModifiers: key.character,
                isARepeat: false, keyCode: key.keyCode)
            else { continue }
            NSApp.postEvent(event, atStart: false)
        }
        // Wait for the text itself: on a busy Mac a fixed delay reports late keys as lost.
        var waits = 0
        while prompt.string.count < Self.probe.count, waits < 1_000 {
            try? await Task.sleep(for: .milliseconds(1))
            waits += 1
        }
        let matched = zip(prompt.string, Self.probe).count { String($0.0) == $0.1.character }
        window.hide(restoreFocus: true)
        try? await Task.sleep(for: .milliseconds(40))
        return ((Double(elapsed) / 1_000).rounded() / 1_000, Self.probe.count - matched)
    }

    private var isInputReady: Bool {
        window.panel.isKeyWindow && window.panel.firstResponder === prompt && prompt.isEditable
    }

    private static func machine() -> String {
        func sysctl(_ name: String) -> String {
            var size = 0
            guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 1 else { return "unknown" }
            var buffer = [UInt8](repeating: 0, count: size)
            guard sysctlbyname(name, &buffer, &size, nil, 0) == 0 else { return "unknown" }
            return String(decoding: buffer.prefix { $0 != 0 }, as: UTF8.self)
        }
        return "\(sysctl("hw.model")), \(sysctl("machdep.cpu.brand_string")), macOS "
            + ProcessInfo.processInfo.operatingSystemVersionString
    }
}
