import Foundation

/// Identifies a development build, which keeps its state separate from the installed Clip.
enum ClipVariant {
    static let isDev = Bundle.main.object(forInfoDictionaryKey: "ClipDev") as? Bool == true
}

enum ClipPaths {
    static let stateDir: URL = {
        if let override = ProcessInfo.processInfo.environment["CLIP_STATE_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true).standardizedFileURL
        }
        let directory = ClipVariant.isDev ? ".clip-dev" : ".clip"
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(directory, isDirectory: true)
    }()

    static let socket = stateDir.appendingPathComponent("daemon.sock").path
    static let log = stateDir.appendingPathComponent("daemon.log").path
}

/// Locates the daemon: `$CLIP_DAEMON_PATH` if set, else the bundled helper, else (development)
/// `bun` running the TypeScript sources of the checkout that contains this build.
enum Helpers {
    struct Command: Sendable {
        let executable: URL
        let arguments: [String]
    }

    private static let helpersDir = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers", isDirectory: true)
    private static let override: String? = ProcessInfo.processInfo.environment["CLIP_DAEMON_PATH"]
        .flatMap { $0.isEmpty ? nil : $0 }

    private static func executable(_ url: URL) -> URL? {
        FileManager.default.isExecutableFile(atPath: url.path) ? url : nil
    }

    static var bundledDaemonPath: String? { executable(helpersDir.appendingPathComponent("clip-daemon"))?.path }

    /// Starts the daemon.
    static func daemon() -> Command? {
        command(sourceEntry: "daemon.ts", arguments: [])
    }

    /// Runs a daemon subcommand such as `install-host`.
    static func cli(_ arguments: [String]) -> Command? {
        command(sourceEntry: "cli.ts", arguments: arguments)
    }

    private static func command(sourceEntry: String, arguments: [String]) -> Command? {
        if let override {
            // An explicit override is never silently replaced by another daemon.
            return executable(URL(fileURLWithPath: override)).map { Command(executable: $0, arguments: arguments) }
        }
        if let bundled = executable(helpersDir.appendingPathComponent("clip-daemon")) {
            return Command(executable: bundled, arguments: arguments)
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let bun = ["\(home)/.bun/bin/bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
            .lazy.compactMap { executable(URL(fileURLWithPath: $0)) }.first
        guard let bun, let root = developmentRoot() else { return nil }
        let script = root.appendingPathComponent("packages/daemon/src/\(sourceEntry)").path
        return Command(executable: bun, arguments: [script] + arguments)
    }

    /// `CLIP_DEV_ROOT`, or the checkout containing this build (`packages/macos/.build/Clip.app`).
    private static func developmentRoot() -> URL? {
        if let root = ProcessInfo.processInfo.environment["CLIP_DEV_ROOT"], !root.isEmpty {
            return URL(fileURLWithPath: root, isDirectory: true)
        }
        var directory = Bundle.main.bundleURL.deletingLastPathComponent()
        while directory.path != "/" {
            let marker = directory.appendingPathComponent("packages/daemon/src/daemon.ts")
            if FileManager.default.fileExists(atPath: marker.path) { return directory }
            directory.deleteLastPathComponent()
        }
        return nil
    }

    /// Set when there is no daemon to run.
    static var missingDaemonMessage: String? {
        guard daemon() == nil else { return nil }
        if let override { return "The program set in CLIP_DAEMON_PATH can't be run: \(override)" }
        return "Clip is missing a file it needs. Reinstall Clip."
    }

    /// What to tell the user when the daemon cannot be reached.
    static var unreachableMessage: String { missingDaemonMessage ?? "Clip isn't responding. Try again." }

    /// Finder-launched apps get a minimal PATH; add the usual harness install locations.
    static func environment() -> [String: String] {
        var environment = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var path = (environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
        for extra in ["\(home)/.local/bin", "\(home)/.bun/bin", "/opt/homebrew/bin", "/usr/local/bin", "\(home)/.npm-global/bin"]
        where !path.contains(extra) {
            path.append(extra)
        }
        environment["PATH"] = path.joined(separator: ":")
        if ClipVariant.isDev {
            // The daemon and CLI launched from this build share the dev state directory.
            environment["CLIP_STATE_DIR"] = ClipPaths.stateDir.path
        }
        return environment
    }

    /// Runs a daemon subcommand to completion. Blocking: call off the main thread.
    static func runCLI(_ arguments: [String]) -> (ok: Bool, output: String) {
        guard let command = cli(arguments) else { return (false, unreachableMessage) }
        let process = Process()
        let pipe = Pipe()
        process.executableURL = command.executable
        process.arguments = command.arguments
        process.environment = environment()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
        } catch {
            return (false, error.localizedDescription)
        }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let output = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return (process.terminationStatus == 0, output)
    }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var isBlank: Bool { allSatisfy(\.isWhitespace) }
}

/// Only web pages and the supported apps' deep links may be opened from daemon data.
enum ReturnLink {
    static func url(_ string: String?) -> URL? {
        guard let string, let url = URL(string: string),
              ["http", "https", "slack", "notion", "figma"].contains(url.scheme?.lowercased() ?? "")
        else { return nil }
        return url
    }
}
