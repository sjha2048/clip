import Foundation

/// One on-demand read of the originating browser's active tab. No monitoring, no clipboard access.
enum Capture: Sendable {
    case notBrowser
    case tab(url: String, title: String)
    case noPage
    case privateWindow
    case failed(denied: Bool)
}

enum BrowserCapture {
    /// Chromium browsers whose scripting dictionary exposes `mode` (normal / incognito).
    private static let chromium: Set<String> = [
        "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary",
        "com.brave.Browser", "com.brave.Browser.beta", "com.brave.Browser.nightly",
        "org.chromium.Chromium", "com.microsoft.edgemac",
        "company.thebrowser.dia", "ai.perplexity.comet", "com.vivaldi.Vivaldi", "com.operasoftware.Opera",
    ]
    private static let arc = "company.thebrowser.Browser"
    private static let safari: Set<String> = ["com.apple.Safari", "com.apple.SafariTechnologyPreview"]

    static func isBrowser(_ bundleId: String) -> Bool {
        chromium.contains(bundleId) || safari.contains(bundleId) || bundleId == arc
    }

    /// Whether the Clip extension can be installed in it.
    static func takesExtension(_ bundleId: String) -> Bool {
        chromium.contains(bundleId) || bundleId == arc
    }

    private static func script(for bundleId: String) -> String {
        let incognitoGuard = chromium.contains(bundleId)
            ? "if mode of front window is \"incognito\" then return \"incognito\""
            : ""
        let tab = safari.contains(bundleId) ? "current tab" : "active tab"
        let title = safari.contains(bundleId) ? "name" : "title"
        return """
        tell application id "\(bundleId)"
            if (count of windows) is 0 then return ""
            \(incognitoGuard)
            set t to \(tab) of front window
            return (URL of t) & linefeed & (\(title) of t)
        end tell
        """
    }

    /// Blocking (bounded to 5s): call off the main thread. `bundleId` must satisfy `isBrowser`.
    static func capture(bundleId: String) -> Capture {
        let process = Process()
        let output = Pipe()
        let errors = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", script(for: bundleId)]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = errors
        do {
            try process.run()
        } catch {
            return .failed(denied: false)
        }
        let pid = process.processIdentifier
        let timeout = DispatchWorkItem { kill(pid, SIGTERM) }
        DispatchQueue.global().asyncAfter(deadline: .now() + 5, execute: timeout)
        let data = output.fileHandleForReading.readDataToEndOfFile()
        let errorData = errors.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        timeout.cancel()

        guard process.terminationStatus == 0 else {
            // -1743: errAEEventNotPermitted (Automation permission refused).
            return .failed(denied: String(decoding: errorData, as: UTF8.self).contains("-1743"))
        }
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .newlines)
        if text == "incognito" { return .privateWindow }
        let parts = text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        guard let url = parts.first, url.contains("://") else { return .noPage }
        return .tab(url: String(url), title: parts.count > 1 ? String(parts[1]) : "")
    }
}
