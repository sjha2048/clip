import Darwin
import Foundation

/// Where the panel sends its requests.
protocol DaemonSending: AnyObject {
    func send(_ message: ClientMessage, completion: (@MainActor @Sendable (Bool) -> Void)?)
}

extension DaemonSending {
    func send(_ message: ClientMessage) { send(message, completion: nil) }
}

/// NDJSON client for the daemon's Unix socket. All socket state is confined to `queue`.
final class DaemonClient: DaemonSending, @unchecked Sendable {
    typealias MessageHandler = @MainActor @Sendable (ServerMessage) -> Void
    typealias ConnectionHandler = @MainActor @Sendable (Bool) -> Void

    private let queue = DispatchQueue(label: "dev.clip.daemon-client", qos: .userInitiated)
    private let onMessage: MessageHandler
    private let onConnectionChange: ConnectionHandler
    private var descriptor: Int32 = -1
    private var reader: DispatchSourceRead?
    private var buffer = Data()
    private var lastSpawn: DispatchTime?
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    init(onMessage: @escaping MessageHandler, onConnectionChange: @escaping ConnectionHandler) {
        self.onMessage = onMessage
        self.onConnectionChange = onConnectionChange
    }

    /// Connects (auto-starting the daemon) if needed. `completion(false)` means the message was
    /// dropped; nothing is ever delivered later behind the caller's back.
    func send(_ message: ClientMessage, completion: (@MainActor @Sendable (Bool) -> Void)? = nil) {
        queue.async { [self] in
            let ok = ensureConnected() && write(message)
            if let completion {
                DispatchQueue.main.async { MainActor.assumeIsolated { completion(ok) } }
            }
        }
    }

    private func write(_ message: ClientMessage) -> Bool {
        guard var data = try? encoder.encode(message) else { return false }
        data.append(0x0A)
        let written = data.withUnsafeBytes { bytes -> Bool in
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(descriptor, bytes.baseAddress! + offset, bytes.count - offset)
                if count > 0 {
                    offset += count
                } else if errno != EINTR {
                    return false
                }
            }
            return true
        }
        if !written { disconnect() }
        return written
    }

    private func ensureConnected() -> Bool {
        if descriptor >= 0 { return true }
        if openSocket() { return true }
        // Spawn at most once per 10s; only the spawning call waits for the socket to appear.
        let now = DispatchTime.now()
        if let lastSpawn, now.uptimeNanoseconds - lastSpawn.uptimeNanoseconds < 10_000_000_000 { return false }
        lastSpawn = now
        guard spawnDaemon() else { return false }
        // Up to 15 s: a daemon that is being replaced first stops its agents.
        for _ in 0..<300 {
            usleep(50_000)
            if openSocket() { return true }
        }
        return false
    }

    private func openSocket() -> Bool {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let path = Array(ClipPaths.socket.utf8)
        guard path.count < MemoryLayout.size(ofValue: address.sun_path) else { return false }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path) }

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        let status = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard status == 0 else {
            close(fd)
            return false
        }

        descriptor = fd
        buffer.removeAll(keepingCapacity: true)
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.readAvailable() }
        source.setCancelHandler { close(fd) }
        reader = source
        source.resume()
        notifyConnection(true)
        return true
    }

    private func readAvailable() {
        var chunk = [UInt8](repeating: 0, count: 64 * 1024)
        let count = Darwin.read(descriptor, &chunk, chunk.count)
        if count < 0, errno == EINTR { return }
        guard count > 0 else {
            disconnect()
            return
        }
        // Only the new bytes can contain a newline.
        var scanFrom = buffer.endIndex
        buffer.append(contentsOf: chunk[0..<count])
        var lineStart = buffer.startIndex
        while let newline = buffer[scanFrom...].firstIndex(of: 0x0A) {
            deliver(buffer[lineStart..<newline])
            lineStart = buffer.index(after: newline)
            scanFrom = lineStart
        }
        if lineStart != buffer.startIndex {
            buffer.removeSubrange(buffer.startIndex..<lineStart)
        }
    }

    private func deliver(_ line: Data) {
        if line.isEmpty { return }
        let message: ServerMessage
        do {
            message = try decoder.decode(ServerMessage.self, from: line)
        } catch {
            FileHandle.standardError.write(Data("clip: undecodable daemon message: \(error)\n".utf8))
            return
        }
        if case .other = message { return }
        let handler = onMessage
        DispatchQueue.main.async { MainActor.assumeIsolated { handler(message) } }
    }

    private func disconnect() {
        guard descriptor >= 0 else { return }
        reader?.cancel()
        reader = nil
        descriptor = -1
        notifyConnection(false)
    }

    private func notifyConnection(_ connected: Bool) {
        let handler = onConnectionChange
        DispatchQueue.main.async { MainActor.assumeIsolated { handler(connected) } }
    }

    private func spawnDaemon() -> Bool {
        guard let command = Helpers.daemon() else {
            FileHandle.standardError.write(Data("clip: \(Helpers.unreachableMessage)\n".utf8))
            return false
        }
        try? FileManager.default.createDirectory(
            at: ClipPaths.stateDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let logDescriptor = open(ClipPaths.log, O_WRONLY | O_APPEND | O_CREAT, 0o600)
        let log = logDescriptor >= 0
            ? FileHandle(fileDescriptor: logDescriptor, closeOnDealloc: true)
            : FileHandle.nullDevice
        let process = Process()
        process.executableURL = command.executable
        process.arguments = command.arguments
        process.environment = Helpers.environment()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = log
        do {
            try process.run()
        } catch {
            FileHandle.standardError.write(Data("clip: could not start daemon: \(error)\n".utf8))
            return false
        }
        return true
    }
}
