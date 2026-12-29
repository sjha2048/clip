import AppKit
import ApplicationServices
import Darwin
import UserNotifications

/// Privacy-safe summary of the daemon log tail. Log text is never copied into the report:
/// known lines become our own constant descriptions, and everything else is only counted.
enum DiagnosticsFilter {
    struct Result: Equatable, Sendable {
        let lines: [String]
        let otherLines: Int
    }

    static let maxLines = 30

    private static let timestampPattern = try! NSRegularExpression(
        pattern: #"^\[(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z\] \[host\] (.*)$"#)
    private static let errnoPattern = try! NSRegularExpression(
        pattern: #"(?<![A-Za-z0-9_])(E[A-Z0-9_]+)(?![A-Za-z0-9_])"#)

    private static let errorClasses = [
        "Error: ", "SyntaxError: ", "TypeError: ", "RangeError: ", "ReferenceError: ",
        "URIError: ", "EvalError: ", "AggregateError: ", "error: ",
    ]

    private static let knownErrnos: Set<String> = [
        "E2BIG", "EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EAFNOSUPPORT", "EAGAIN", "EALREADY",
        "EBADF", "EBADMSG", "EBUSY", "ECANCELED", "ECHILD", "ECONNABORTED", "ECONNREFUSED",
        "ECONNRESET", "EDEADLK", "EDESTADDRREQ", "EDOM", "EDQUOT", "EEXIST", "EFAULT", "EFBIG",
        "EHOSTDOWN", "EHOSTUNREACH", "EIDRM", "EILSEQ", "EINPROGRESS", "EINTR", "EINVAL", "EIO",
        "EISCONN", "EISDIR", "ELOOP", "EMFILE", "EMLINK", "EMSGSIZE", "EMULTIHOP", "ENAMETOOLONG",
        "ENETDOWN", "ENETRESET", "ENETUNREACH", "ENFILE", "ENOBUFS", "ENODATA", "ENODEV", "ENOENT",
        "ENOEXEC", "ENOLCK", "ENOLINK", "ENOMEM", "ENOMSG", "ENOPROTOOPT", "ENOSPC", "ENOSR",
        "ENOSTR", "ENOSYS", "ENOTCONN", "ENOTDIR", "ENOTEMPTY", "ENOTSOCK", "ENOTSUP", "ENOTTY",
        "ENXIO", "EOPNOTSUPP", "EOVERFLOW", "EPERM", "EPIPE", "EPROTO", "EPROTONOSUPPORT",
        "EPROTOTYPE", "ERANGE", "EROFS", "ESPIPE", "ESRCH", "ESTALE", "ETIME", "ETIMEDOUT",
        "ETXTBSY", "EWOULDBLOCK", "EXDEV",
        "EAI_AGAIN", "EAI_BADFLAGS", "EAI_FAIL", "EAI_FAMILY", "EAI_MEMORY", "EAI_NODATA",
        "EAI_NONAME", "EAI_OVERFLOW", "EAI_SERVICE", "EAI_SOCKTYPE", "EAI_SYSTEM",
    ]

    /// Keeps the last 30 lines of the file. Known lines become our own constant descriptions
    /// with a strictly parsed timestamp and a known errno code; all other lines are counted.
    static func filterLog(_ text: String) -> Result {
        var rawLines = text.components(separatedBy: "\n")
        if rawLines.last == "" { rawLines.removeLast() }
        var entries: [(line: String, count: Int)] = []
        var other = 0
        for raw in rawLines.suffix(maxLines) {
            let line = raw.hasSuffix("\r") ? String(raw.dropLast()) : raw
            guard let event = classify(line) else {
                other += 1
                continue
            }
            if let last = entries.indices.last, entries[last].line == event {
                entries[last].count += 1
            } else {
                entries.append((event, 1))
            }
        }
        let lines = entries.map { $0.count > 1 ? "\($0.line) (\($0.count) times)" : $0.line }
        return Result(lines: lines, otherLines: other)
    }

    /// Home becomes "~" (compared without case). Outside-home paths only show their last
    /// component, unless they live in a well-known tool location.
    static func displayPath(_ path: String, home: String) -> String {
        let standardized = URL(fileURLWithPath: path).standardizedFileURL.path
        let trimmedHome = home.count > 1 && home.hasSuffix("/") ? String(home.dropLast()) : home
        let lowerPath = standardized.lowercased()
        let lowerHome = trimmedHome.lowercased()
        if lowerHome.count > 1, lowerPath == lowerHome || lowerPath.hasPrefix(lowerHome + "/") {
            let rest = String(standardized.dropFirst(trimmedHome.count))
            return rest.isEmpty ? "~" : "~" + rest
        }
        for known in ["/opt/homebrew", "/usr/local", "/usr/bin", "/Applications"] {
            let lowerKnown = known.lowercased()
            if lowerPath == lowerKnown || lowerPath.hasPrefix(lowerKnown + "/") {
                return standardized
            }
        }
        let last = URL(fileURLWithPath: standardized).lastPathComponent
        return last.isEmpty ? "outside the home folder" : "outside the home folder/\(last)"
    }

    /// Only numbers with dots, and a known pre-release name: a looser rule would let a key pass.
    static func validVersion(_ value: String) -> String? {
        let token = value.trimmed
        let shape = #"^[0-9]{1,5}(\.[0-9]{1,8}){1,3}(-(alpha|beta|rc|canary|nightly|next|dev)(\.?[0-9]{1,8}){0,2})?$"#
        return token.range(of: shape, options: .regularExpression) == nil ? nil : token
    }

    private static func classify(_ line: String) -> String? {
        if let host = classifyHost(line) { return host }
        if line == "[clip] ACP event listener failed"
            || line.hasPrefix("[clip] ACP event listener failed: ") {
            return "Daemon ACP event listener failed"
        }
        return nil
    }

    private static func classifyHost(_ line: String) -> String? {
        let range = NSRange(line.startIndex..., in: line)
        guard let match = timestampPattern.firstMatch(in: line, range: range),
              let time = timestamp(of: match, in: line),
              let messageRange = Range(match.range(at: 8), in: line)
        else { return nil }
        let message = String(line[messageRange])
        if message == "Daemon socket closed" {
            return "\(time) Chrome host lost the daemon connection"
        }
        if let payload = payload(after: "Daemon socket error: ", in: message) {
            guard hasErrorClass(payload) else { return nil }
            return describe(time, "Chrome host could not reach the daemon", errno: errno(in: payload))
        }
        if let payload = payload(after: "stdin error: ", in: message) {
            guard hasErrorClass(payload) else { return nil }
            return describe(time, "Chrome host could not read from Chrome", errno: errno(in: payload))
        }
        if let payload = payload(after: "Failed forwarding daemon frame: ", in: message) {
            guard hasErrorClass(payload) else { return nil }
            if payload.contains("Native message exceeds 1 MiB limit") {
                return "\(time) Chrome host message was too large"
            }
            return describe(time, "Chrome host could not forward a message to the daemon", errno: errno(in: payload))
        }
        if let payload = payload(after: "Invalid native stdin frame: ", in: message) {
            guard hasErrorClass(payload) else { return nil }
            if payload.contains("Invalid native message frame length") {
                return "\(time) Chrome host sent an invalid message frame length"
            }
            if payload.contains("Unexpected end of JSON input") || payload.contains("JSON Parse error") {
                return "\(time) Chrome host received a malformed message"
            }
            return describe(time, "Chrome host received an invalid message from Chrome", errno: errno(in: payload))
        }
        if let payload = payload(after: "Fatal host error: ", in: message) {
            guard hasErrorClass(payload) else { return nil }
            if payload.contains("Timed out waiting for daemon socket") {
                return "\(time) Chrome host timed out waiting for the daemon"
            }
            return describe(time, "Chrome host stopped with an error", errno: errno(in: payload))
        }
        return nil
    }

    private static func payload(after prefix: String, in message: String) -> String? {
        guard message.hasPrefix(prefix) else { return nil }
        return String(message.dropFirst(prefix.count))
    }

    private static func hasErrorClass(_ payload: String) -> Bool {
        errorClasses.contains { payload.hasPrefix($0) }
    }

    private static func describe(_ time: String, _ description: String, errno: String?) -> String {
        guard let errno else { return "\(time) \(description)" }
        return "\(time) \(description) (\(errno))"
    }

    private static func errno(in payload: String) -> String? {
        let source = payload as NSString
        for match in errnoPattern.matches(in: payload, range: NSRange(location: 0, length: source.length)) {
            let code = source.substring(with: match.range(at: 1))
            if knownErrnos.contains(code) { return code }
        }
        return nil
    }

    private static func timestamp(of match: NSTextCheckingResult, in line: String) -> String? {
        func part(_ index: Int) -> Int? {
            Range(match.range(at: index), in: line).flatMap { Int(line[$0]) }
        }
        guard let year = part(1), let month = part(2), let day = part(3),
              let hour = part(4), let minute = part(5), let second = part(6), part(7) != nil,
              year > 0, (1...12).contains(month), (0...23).contains(hour),
              (0...59).contains(minute), (0...59).contains(second), validDay(year, month, day)
        else { return nil }
        return String(format: "%02d:%02d", hour, minute)
    }

    private static func validDay(_ year: Int, _ month: Int, _ day: Int) -> Bool {
        let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
        let days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        guard month >= 1, month <= 12 else { return false }
        return day >= 1 && day <= days[month - 1]
    }
}

/// Everything the Diagnostics window shows. Plain text only and never sent anywhere.
struct DiagnosticsReport: Sendable {
    struct BrowserPermission: Equatable, Sendable {
        let name: String
        let status: String
    }

    let clipVersion: String
    let clipBuild: String
    let macOS: String
    let chip: String
    let daemon: String
    let omp: String
    let shortcut: String
    let shortcutStatus: String
    let browserPermissions: [BrowserPermission]
    let extensionConnection: String
    let notifications: String
    let openSessions: Int
    let waitingSessions: Int
    let logLines: [String]
    let otherLogLines: Int

    var text: String {
        var lines: [String] = [
            "Clip: \(clipVersion) (build \(clipBuild))",
            "macOS: \(macOS)",
            "Chip: \(chip)",
            "Daemon: \(daemon)",
            "omp: \(omp)",
            "Shortcut: \(shortcut) (\(shortcutStatus))",
        ]
        if browserPermissions.isEmpty {
            lines.append("Automation permission: no supported browsers installed")
        } else {
            lines.append("Automation permission:")
            for browser in browserPermissions {
                lines.append("  \(browser.name): \(browser.status)")
            }
        }
        lines.append("Extension connection: \(extensionConnection)")
        lines.append("Notifications: \(notifications)")
        lines.append("Sessions: \(openSessions) open, \(waitingSessions) waiting")
        if logLines.isEmpty && otherLogLines == 0 {
            lines.append("Daemon log: none")
        } else {
            lines.append("Daemon log (last 30 lines):")
            lines.append(contentsOf: logLines)
            if otherLogLines > 0 {
                lines.append("\(otherLogLines) other lines not shown")
            }
        }
        return lines.joined(separator: "\n")
    }
}

/// Collects the report off the main thread, with a time limit on every slow check.
enum Diagnostics {
    struct InstalledBrowser: Sendable {
        let bundleId: String
        let name: String
    }

    private enum DaemonProbe: Sendable {
        case notAnswering
        case answering(version: String?)
    }

    private struct OmpInfo: Sendable {
        let path: String?
        let version: String?
        let versionTimedOut: Bool
    }

    private struct ProcessResult: Sendable {
        let launched: Bool
        let status: Int32
        let output: String
        let timedOut: Bool
    }

    private final class Box<Value>: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Value

        init(_ value: Value) { self.value = value }

        func set(_ newValue: Value) {
            lock.lock()
            value = newValue
            lock.unlock()
        }

        func get() -> Value {
            lock.lock()
            defer { lock.unlock() }
            return value
        }

        func withLock<Result>(_ body: (inout Value) -> Result) -> Result {
            lock.lock()
            defer { lock.unlock() }
            return body(&value)
        }
    }

    /// Mirrors the browsers BrowserCapture can read, in display order.
    static let supportedBrowsers: [InstalledBrowser] = [
        InstalledBrowser(bundleId: "com.google.Chrome", name: "Google Chrome"),
        InstalledBrowser(bundleId: "com.google.Chrome.beta", name: "Google Chrome Beta"),
        InstalledBrowser(bundleId: "com.google.Chrome.dev", name: "Google Chrome Dev"),
        InstalledBrowser(bundleId: "com.google.Chrome.canary", name: "Google Chrome Canary"),
        InstalledBrowser(bundleId: "com.brave.Browser", name: "Brave"),
        InstalledBrowser(bundleId: "com.brave.Browser.beta", name: "Brave Beta"),
        InstalledBrowser(bundleId: "com.brave.Browser.nightly", name: "Brave Nightly"),
        InstalledBrowser(bundleId: "org.chromium.Chromium", name: "Chromium"),
        InstalledBrowser(bundleId: "com.microsoft.edgemac", name: "Microsoft Edge"),
        InstalledBrowser(bundleId: "company.thebrowser.dia", name: "Dia"),
        InstalledBrowser(bundleId: "ai.perplexity.comet", name: "Comet"),
        InstalledBrowser(bundleId: "com.vivaldi.Vivaldi", name: "Vivaldi"),
        InstalledBrowser(bundleId: "com.operasoftware.Opera", name: "Opera"),
        InstalledBrowser(bundleId: "company.thebrowser.Browser", name: "Arc"),
        InstalledBrowser(bundleId: "com.apple.Safari", name: "Safari"),
        InstalledBrowser(bundleId: "com.apple.SafariTechnologyPreview", name: "Safari Technology Preview"),
    ]

    @MainActor
    static func installedBrowsers() -> [InstalledBrowser] {
        supportedBrowsers.filter {
            NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0.bundleId) != nil
        }
    }

    /// Called from a background queue; blocks until every check settles or its time limit passes.
    static func gather(
        installedBrowsers: [InstalledBrowser],
        shortcut: String,
        shortcutStatus: String,
        openSessions: Int,
        waitingSessions: Int
    ) -> DiagnosticsReport {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let daemon = Box<DaemonProbe>(.notAnswering)
        let omp = Box<OmpInfo>(OmpInfo(path: nil, version: nil, versionTimedOut: false))
        let notifications = Box<String>("unknown")
        let permissions = Box<[DiagnosticsReport.BrowserPermission]>([])
        let extensionStatus = Box<String>("not registered")
        let log = Box<DiagnosticsFilter.Result>(DiagnosticsFilter.Result(lines: [], otherLines: 0))

        let group = DispatchGroup()
        func spawn(_ work: @escaping @Sendable () -> Void) {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                work()
                group.leave()
            }
        }
        spawn { daemon.set(bounded(1.5) { probeDaemon() } ?? .notAnswering) }
        spawn { omp.set(findOmp()) }
        spawn { notifications.set(bounded(2.0) { notificationStatus() } ?? "timed out") }
        spawn { permissions.set(browserPermissions(installedBrowsers)) }
        spawn { extensionStatus.set(extensionRegistration(home: home)) }
        spawn { log.set(readLog()) }
        _ = group.wait(timeout: .now() + 4.0)

        let app = appVersion()
        let daemonText: String
        switch daemon.get() {
        case .notAnswering:
            daemonText = "not answering"
        case .answering(let version):
            daemonText = version.map { "answering (version \($0))" } ?? "answering (version unknown)"
        }
        let ompText: String
        let ompInfo = omp.get()
        if let path = ompInfo.path {
            let shown = DiagnosticsFilter.displayPath(path, home: home)
            if let version = ompInfo.version {
                ompText = "\(shown) (version \(version))"
            } else if ompInfo.versionTimedOut {
                ompText = "\(shown) (version check timed out)"
            } else {
                ompText = "\(shown) (version unknown)"
            }
        } else {
            ompText = "not found"
        }
        let logResult = log.get()
        return DiagnosticsReport(
            clipVersion: app.version,
            clipBuild: app.build,
            macOS: macOSVersion(),
            chip: chip(),
            daemon: daemonText,
            omp: ompText,
            shortcut: shortcut,
            shortcutStatus: shortcutStatus,
            browserPermissions: permissions.get(),
            extensionConnection: extensionStatus.get(),
            notifications: notifications.get(),
            openSessions: openSessions,
            waitingSessions: waitingSessions,
            logLines: logResult.lines,
            otherLogLines: logResult.otherLines)
    }

    /// Runs `work` on a global queue and gives up after `seconds`.
    private static func bounded<Value: Sendable>(
        _ seconds: Double, _ work: @escaping @Sendable () -> Value
    ) -> Value? {
        let box = Box<Value?>(nil)
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            box.set(work())
            done.signal()
        }
        guard done.wait(timeout: .now() + seconds) == .success else { return nil }
        return box.get() ?? nil
    }

    private static func appVersion() -> (version: String, build: String) {
        let version = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)?
            .trimmed ?? ""
        let build = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String)?
            .trimmed ?? ""
        return (version.isEmpty ? "unknown" : version, build.isEmpty ? "unknown" : build)
    }

    private static func macOSVersion() -> String {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        let number = "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
        let plist = NSDictionary(contentsOfFile: "/System/Library/CoreServices/SystemVersion.plist") as? [String: Any]
        guard let build = plist?["ProductBuildVersion"] as? String, !build.isEmpty else { return number }
        return "\(number) (\(build))"
    }

    private static func chip() -> String {
        var size = 0
        if sysctlbyname("machdep.cpu.brand_string", nil, &size, nil, 0) == 0, size > 0 {
            var buffer = [CChar](repeating: 0, count: size)
            if sysctlbyname("machdep.cpu.brand_string", &buffer, &size, nil, 0) == 0 {
                let bytes = buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
                let value = String(decoding: bytes, as: UTF8.self).trimmed
                if !value.isEmpty { return value }
            }
        }
        var info = utsname()
        guard Darwin.uname(&info) == 0 else { return "unknown" }
        return withUnsafeBytes(of: &info.machine) { raw in
            let bytes = raw.bindMemory(to: UInt8.self).prefix { $0 != 0 }
            let text = String(decoding: bytes, as: UTF8.self)
            return text.isEmpty ? "unknown" : text
        }
    }

    /// One ping on the daemon socket with short send/receive timeouts. Never starts a daemon.
    private static func probeDaemon() -> DaemonProbe {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return .notAnswering }
        defer { close(fd) }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        var timeout = timeval(tv_sec: 1, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let path = Array(ClipPaths.socket.utf8)
        guard path.count < MemoryLayout.size(ofValue: address.sun_path) else { return .notAnswering }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path) }
        let connected = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connected == 0 else { return .notAnswering }
        let request = Array("{\"type\":\"ping\"}\n".utf8)
        let written = request.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        guard written == request.count else { return .notAnswering }
        var response: [UInt8] = []
        var buffer = [UInt8](repeating: 0, count: 1024)
        while response.count < 4096 {
            let count = Darwin.read(fd, &buffer, buffer.count)
            if count <= 0 { break }
            response.append(contentsOf: buffer[0..<count])
            if response.contains(0x0A) { break }
        }
        guard let newline = response.firstIndex(of: 0x0A),
              let object = try? JSONSerialization.jsonObject(with: Data(response[..<newline])) as? [String: Any],
              object["type"] as? String == "pong"
        else { return .notAnswering }
        let safeVersion = (object["version"] as? String).flatMap(DiagnosticsFilter.validVersion)
        return .answering(version: safeVersion)
    }

    private static func findOmp() -> OmpInfo {
        let environment = Helpers.environment()
        let path = environment["PATH"] ?? ""
        let fileManager = FileManager.default
        var found: String?
        for directory in path.split(separator: ":") {
            let candidate = URL(fileURLWithPath: String(directory))
                .appendingPathComponent("omp").standardizedFileURL.path
            var isDirectory: ObjCBool = false
            guard fileManager.fileExists(atPath: candidate, isDirectory: &isDirectory),
                  !isDirectory.boolValue, fileManager.isExecutableFile(atPath: candidate)
            else { continue }
            found = candidate
            break
        }
        guard let found else { return OmpInfo(path: nil, version: nil, versionTimedOut: false) }
        guard let result = bounded(3.0, {
            runProcess(executable: found, arguments: ["--version"], environment: environment, timeout: 2.0)
        }) else {
            return OmpInfo(path: found, version: nil, versionTimedOut: true)
        }
        if !result.launched {
            return OmpInfo(path: found, version: nil, versionTimedOut: false)
        }
        if result.timedOut {
            return OmpInfo(path: found, version: nil, versionTimedOut: true)
        }
        guard result.status == 0, let version = ompVersion(result.output) else {
            return OmpInfo(path: found, version: nil, versionTimedOut: false)
        }
        return OmpInfo(path: found, version: version, versionTimedOut: false)
    }

    private static func ompVersion(_ output: String) -> String? {
        var line = output.split(whereSeparator: \.isNewline).map(String.init)
            .map(\.trimmed).first(where: { !$0.isEmpty }) ?? ""
        for prefix in ["omp/", "omp "] where line.lowercased().hasPrefix(prefix) {
            line = String(line.dropFirst(prefix.count)).trimmed
            break
        }
        return DiagnosticsFilter.validVersion(line)
    }

    private static func runProcess(
        executable: String, arguments: [String], environment: [String: String], timeout: TimeInterval
    ) -> ProcessResult {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            return ProcessResult(launched: false, status: -1, output: "", timedOut: false)
        }
        let pid = process.processIdentifier
        let timedOut = Box(false)
        let killer = DispatchWorkItem {
            timedOut.set(true)
            kill(pid, SIGTERM)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: killer)
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        killer.cancel()
        let status = process.terminationReason == .exit ? process.terminationStatus : -1
        return ProcessResult(
            launched: true, status: status,
            output: String(decoding: data, as: UTF8.self), timedOut: timedOut.get())
    }

    private static func notificationStatus() -> String {
        let bundled = Bundle.main.bundleIdentifier != nil && Bundle.main.bundleURL.pathExtension == "app"
        guard bundled else { return "unavailable" }
        let box = Box<String>("unknown")
        let done = DispatchSemaphore(value: 0)
        Task {
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            box.set(describe(settings.authorizationStatus))
            done.signal()
        }
        guard done.wait(timeout: .now() + 1.5) == .success else { return "timed out" }
        return box.get()
    }

    private static func describe(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized: return "allowed"
        case .denied: return "denied"
        case .notDetermined: return "not asked"
        case .provisional: return "quiet"
        case .ephemeral: return "temporary"
        @unknown default: return "unknown"
        }
    }

    private static func browserPermissions(_ browsers: [InstalledBrowser]) -> [DiagnosticsReport.BrowserPermission] {
        guard !browsers.isEmpty else { return [] }
        let results = Box<[Int: String]>([:])
        let group = DispatchGroup()
        for (index, browser) in browsers.enumerated() {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                let status = bounded(1.5) { automatePermission(browser.bundleId) } ?? "timed out"
                results.withLock { $0[index] = status }
                group.leave()
            }
        }
        _ = group.wait(timeout: .now() + 2.0)
        return browsers.enumerated().map { index, browser in
            let status = results.withLock { $0[index] } ?? "timed out"
            return DiagnosticsReport.BrowserPermission(name: browser.name, status: status)
        }
    }

    /// Asks TCC without prompting. `askUserIfNeeded: false` makes an undecided browser return
    /// errAEEventWouldRequireUserConsent instead of showing a dialog.
    private static func automatePermission(_ bundleId: String) -> String {
        var target = AEDesc()
        let data = Data(bundleId.utf8)
        let created = data.withUnsafeBytes { buffer in
            AECreateDesc(typeApplicationBundleID, buffer.baseAddress, buffer.count, &target)
        }
        guard created == noErr else { return "unknown" }
        defer { AEDisposeDesc(&target) }
        let status = AEDeterminePermissionToAutomateTarget(&target, typeWildCard, typeWildCard, false)
        switch status {
        case noErr: return "allowed"
        case -1743: return "denied"
        case -1744: return "not asked"
        case -600: return "not running"
        default: return "unknown (\(status))"
        }
    }

    private static let browserSupportDirs: [(path: String, name: String)] = [
        ("Google/Chrome", "Chrome"),
        ("Google/Chrome for Testing", "Chrome for Testing"),
        ("Chromium", "Chromium"),
        ("BraveSoftware/Brave-Browser", "Brave"),
        ("Arc/User Data", "Arc"),
        ("Microsoft Edge", "Edge"),
    ]

    private static func extensionRegistration(home: String) -> String {
        let base = URL(fileURLWithPath: home).appendingPathComponent("Library/Application Support", isDirectory: true)
        var found: [String] = []
        for browser in browserSupportDirs {
            let manifest = base.appendingPathComponent(browser.path)
                .appendingPathComponent("NativeMessagingHosts").appendingPathComponent("dev.clip.host.json")
            if FileManager.default.fileExists(atPath: manifest.path) { found.append(browser.name) }
        }
        return found.isEmpty ? "not registered" : "registered (\(found.joined(separator: ", ")))"
    }

    private static func readLog() -> DiagnosticsFilter.Result {
        let url = URL(fileURLWithPath: ClipPaths.log)
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return DiagnosticsFilter.Result(lines: [], otherLines: 0)
        }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        let maxBytes: UInt64 = 256 * 1024
        let data: Data
        if size > maxBytes {
            let start = size - maxBytes
            try? handle.seek(toOffset: start - 1)
            let before = (try? handle.read(upToCount: 1)) ?? Data()
            let rest = (try? handle.readToEnd()) ?? Data()
            if before.first == 0x0A {
                data = rest
            } else if let newline = rest.firstIndex(of: 0x0A) {
                data = Data(rest[rest.index(after: newline)...])
            } else {
                return DiagnosticsFilter.Result(lines: [], otherLines: 1)
            }
        } else {
            try? handle.seek(toOffset: 0)
            data = (try? handle.readToEnd()) ?? Data()
        }
        return DiagnosticsFilter.filterLog(String(decoding: data, as: UTF8.self))
    }
}

/// The app has no main menu, so route the report window's common shortcuts itself.
private final class DiagnosticsWindow: NSWindow {
    var onClose: () -> Void = {}

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .shift, .option, .control])
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
            onClose()
            return true
        }
        if super.performKeyEquivalent(with: event) { return true }
        guard flags == .command, let key = event.charactersIgnoringModifiers?.lowercased(),
              let responder = firstResponder
        else { return false }
        switch key {
        case "c": return responder.tryToPerform(#selector(NSText.copy(_:)), with: nil)
        case "a": return responder.tryToPerform(#selector(NSText.selectAll(_:)), with: nil)
        default: return false
        }
    }
}

/// Small window showing the report with a Copy button. Nothing is ever sent.
@MainActor
final class DiagnosticsController: NSObject, NSWindowDelegate {
    private var window: NSWindow?
    private var textView: NSTextView?
    private var copyButton: ActionButton?
    private var report = ""
    private var generation = 0

    func show(
        shortcut: String, shortcutStatus: HotKeyController.Status, sessions: (open: Int, waiting: Int)
    ) {
        let window = window ?? makeWindow()
        self.window = window
        generation += 1
        let current = generation
        copyButton?.title = "Copy"
        setReport("Checking…", copyable: false)
        NSApp.activate()
        window.center()
        window.makeKeyAndOrderFront(nil)
        if let textView { window.makeFirstResponder(textView) }

        let status: String
        switch shortcutStatus {
        case .registered: status = "registered"
        case .conflict(let reason): status = "not registered: \(reason)"
        }
        let browsers = Diagnostics.installedBrowsers()
        let open = sessions.open
        let waiting = sessions.waiting
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let report = Diagnostics.gather(
                installedBrowsers: browsers, shortcut: shortcut, shortcutStatus: status,
                openSessions: open, waitingSessions: waiting)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, self.generation == current else { return }
                    self.setReport(report.text, copyable: true)
                }
            }
        }
    }

    /// The window's content with fixed text, for `--render-states`. Never shows the window.
    func snapshotView(_ text: String) -> NSView {
        let window = window ?? makeWindow()
        self.window = window
        setReport(text, copyable: true)
        return window.contentView!
    }

    private func makeWindow() -> NSWindow {
        let window = DiagnosticsWindow(
            contentRect: NSRect(x: 0, y: 0, width: 600, height: 440),
            styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.onClose = { [weak self] in self?.window?.close() }
        window.title = "Clip Diagnostics"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.minSize = NSSize(width: 420, height: 280)

        let note = Views.wrapping(12, color: .secondaryLabelColor, lines: 2)
        note.stringValue = "Copy this into a bug report. Nothing is sent."
        note.translatesAutoresizingMaskIntoConstraints = false

        let scroll = NSScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .bezelBorder
        let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 560, height: 340))
        text.isEditable = false
        text.isSelectable = true
        text.isRichText = false
        text.font = .monospacedSystemFont(ofSize: 11.5, weight: .regular)
        text.textColor = .labelColor
        text.backgroundColor = .textBackgroundColor
        text.drawsBackground = true
        text.textContainerInset = NSSize(width: 10, height: 10)
        text.autoresizingMask = [.width]
        text.isVerticallyResizable = true
        text.isHorizontallyResizable = false
        text.textContainer?.widthTracksTextView = true
        text.textContainer?.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
        scroll.documentView = text
        self.textView = text

        let copy = ActionButton("Copy") { [weak self] in self?.copy() }
        copy.setAccessibilityLabel("Copy diagnostics")
        copy.translatesAutoresizingMaskIntoConstraints = false
        self.copyButton = copy

        let content = window.contentView!
        content.addSubview(note)
        content.addSubview(scroll)
        content.addSubview(copy)
        NSLayoutConstraint.activate([
            note.topAnchor.constraint(equalTo: content.topAnchor, constant: 14),
            note.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
            note.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            scroll.topAnchor.constraint(equalTo: note.bottomAnchor, constant: 10),
            scroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
            scroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            scroll.bottomAnchor.constraint(equalTo: copy.topAnchor, constant: -12),
            copy.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            copy.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -14),
        ])
        return window
    }

    private func setReport(_ text: String, copyable: Bool) {
        report = text
        textView?.string = text
        copyButton?.isEnabled = copyable
    }

    private func copy() {
        let board = NSPasteboard.general
        board.clearContents()
        board.setString(report, forType: .string)
        copyButton?.title = "Copied"
    }
}
