import Darwin
import Foundation

/// A page's unsent text, kept across launches.
struct Draft: Codable, Equatable, Sendable {
    var text: String
    /// Nil is a new session.
    var session: String?
    /// The session is the user's choice, not just the list's first.
    var chosen: Bool
    /// When the text or its target last changed.
    var updatedAt: Date

    init(text: String, session: String?, chosen: Bool, updatedAt: Date = Date()) {
        self.text = text
        self.session = session
        self.chosen = chosen
        self.updatedAt = updatedAt
    }
}

/// Keeps unsent text for each page in one small file. The latest snapshot is written off the main
/// thread, at most once every half second, and only when it differs from what is on disk.
@MainActor
final class DraftStore {
    static let retention: TimeInterval = 14 * 24 * 60 * 60
    static let saveInterval: TimeInterval = 0.5

    private let fileURL: URL?
    private let now: () -> Date
    private let queue = DispatchQueue(label: "dev.clip.drafts", qos: .utility)
    private var written: [String: Draft] = [:]
    private var pending: [String: Draft]?
    private var pendingWrite: Task<Void, Never>?
    private var lastWrite: DispatchTime?

    /// `fileURL == nil` keeps everything in memory and touches no file, for rendering and benchmarks.
    init(fileURL: URL?, now: @escaping () -> Date = Date.init) {
        self.fileURL = fileURL
        self.now = now
    }

    /// Reads the kept drafts, dropping expired or damaged entries. A leftover cleanup is written
    /// once so expired text does not stay in the file.
    func load() -> [String: Draft] {
        guard let fileURL, let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode([String: Draft].self, from: data)
        else {
            written = [:]
            return [:]
        }
        let cutoff = now().addingTimeInterval(-Self.retention)
        var kept: [String: Draft] = [:]
        for (taskId, draft) in decoded where !Self.isBlank(draft.text) && draft.updatedAt >= cutoff {
            kept[taskId] = draft
        }
        written = kept
        pending = nil
        if kept.count != decoded.count {
            lastWrite = .now()
            let path = fileURL.path
            queue.sync { Self.write(kept, to: path) }
        }
        return kept
    }

    /// Takes a full snapshot of unsent text. Blank entries are dropped, changed entries get a
    /// fresh date while unchanged ones keep theirs, and an unchanged snapshot is not written.
    func save(_ all: [String: Draft]) {
        guard fileURL != nil else { return }
        let date = now()
        let cutoff = date.addingTimeInterval(-Self.retention)
        var next: [String: Draft] = [:]
        for (taskId, draft) in all where !Self.isBlank(draft.text) {
            var entry = draft
            let previous = [pending?[taskId], written[taskId]].compactMap { $0 }
            if let same = previous.first(where: {
                $0.text == draft.text && $0.session == draft.session && $0.chosen == draft.chosen
            }) {
                entry.updatedAt = same.updatedAt
            } else {
                entry.updatedAt = date
            }
            if entry.updatedAt >= cutoff { next[taskId] = entry }
        }
        if next == written {
            pending = nil
            pendingWrite?.cancel()
            pendingWrite = nil
            return
        }
        if next == pending { return }
        pending = next
        scheduleWrite()
    }

    /// Writes pending changes now, or waits for an earlier write. For tests and before quitting.
    func flush() {
        guard let fileURL else { return }
        pendingWrite?.cancel()
        pendingWrite = nil
        let snapshot = pending
        pending = nil
        guard let snapshot, snapshot != written else {
            queue.sync {}
            return
        }
        written = snapshot
        lastWrite = .now()
        let path = fileURL.path
        queue.sync { Self.write(snapshot, to: path) }
    }

    private func scheduleWrite() {
        guard pendingWrite == nil else { return }
        let delay: TimeInterval
        if let lastWrite {
            let elapsed = Double(DispatchTime.now().uptimeNanoseconds - lastWrite.uptimeNanoseconds) / 1_000_000_000
            delay = max(0, Self.saveInterval - elapsed)
        } else {
            delay = Self.saveInterval
        }
        pendingWrite = Task { [weak self] in
            if delay > 0 { try? await Task.sleep(for: .milliseconds(Int64(delay * 1000))) }
            guard !Task.isCancelled else { return }
            self?.writePending()
        }
    }

    private func writePending() {
        pendingWrite = nil
        guard let snapshot = pending else { return }
        pending = nil
        guard snapshot != written, let fileURL else { return }
        written = snapshot
        lastWrite = .now()
        let path = fileURL.path
        queue.async { Self.write(snapshot, to: path) }
    }

    private static func isBlank(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    nonisolated private static func write(_ entries: [String: Draft], to path: String) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(entries) else { return }
        let fileURL = URL(fileURLWithPath: path)
        let directory = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let temporary = directory.appendingPathComponent(".\(fileURL.lastPathComponent).\(UUID().uuidString)")
        let fd = temporary.path.withCString { open($0, O_WRONLY | O_CREAT | O_EXCL, 0o600) }
        guard fd >= 0 else { return }
        var ok = true
        data.withUnsafeBytes { buffer in
            guard var pointer = buffer.baseAddress else { return }
            var remaining = buffer.count
            while remaining > 0 {
                let count = Darwin.write(fd, pointer, remaining)
                if count > 0 {
                    pointer = pointer.advanced(by: count)
                    remaining -= count
                } else if errno == EINTR {
                    continue
                } else {
                    ok = false
                    break
                }
            }
        }
        if ok { ok = fchmod(fd, 0o600) == 0 }
        if ok { _ = fsync(fd) }
        close(fd)
        let renamed = ok && rename(temporary.path, path) == 0
        if !renamed { unlink(temporary.path) }
    }
}
