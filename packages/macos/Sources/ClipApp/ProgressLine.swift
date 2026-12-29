// The status line of a running turn: what the agent last reported doing, and for how long the turn
// has run.
import Foundation

enum ProgressLine {
    /// What fits beside the key hints.
    private static let width = 64

    /// `now` in milliseconds since 1970, as the daemon's times are. Silence is said after a minute,
    /// except while the agent waits for the user. A long step is cut before the times are.
    static func text(_ progress: TurnProgress, waiting: Bool, now: Double) -> String {
        let step = waiting ? "Waiting for you" : progress.step ?? "Starting"
        var times = " · \(duration(Int(max(0, now - progress.startedAt) / 1000)))"
        let idle = Int((now - progress.activeAt) / 1000)
        if !waiting, idle >= 60 { times += " · No activity for \(idle / 60)m" }
        let room = width - times.count
        return (step.count > room ? step.prefix(room - 1) + "…" : step) + times
    }

    /// "0:18", "1:42", "1:02:03".
    private static func duration(_ seconds: Int) -> String {
        let (hours, minutes, rest) = (seconds / 3600, seconds / 60 % 60, seconds % 60)
        let tail = String(format: "%02d", rest)
        return hours > 0 ? "\(hours):\(String(format: "%02d", minutes)):\(tail)" : "\(minutes):\(tail)"
    }
}
