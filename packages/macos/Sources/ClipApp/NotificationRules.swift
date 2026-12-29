import Foundation

/// How urgent a notification is: it decides the sound and whether finishing adds the menu bar dot.
enum NotificationKind: Equatable, Sendable {
    /// An approval, question or draft waits for the user.
    case needsUser
    /// A turn or a prompt failed.
    case failed
    /// A turn ended normally.
    case finished
}

/// The menu bar's badge: a number for sessions waiting for the user and one quiet dot for finished
/// sessions that were not opened yet.
struct MenuBarBadge: Equatable, Sendable {
    let waiting: Int
    let finishedUnseen: Int
    let shortcutUnavailable: Bool

    var showsWaitingCount: Bool { waiting > 0 }
    var showsFinishedDot: Bool { finishedUnseen > 0 }

    /// The button title: the count only for waiting sessions, "DEV" for a development build.
    func title(isDev: Bool) -> String {
        var title = isDev ? " DEV" : ""
        if showsWaitingCount { title += " \(waiting)" }
        return title
    }

    var accessibilityLabel: String {
        var parts = ["Clip"]
        if waiting > 0 { parts.append("\(waiting) waiting for you") }
        if finishedUnseen > 0 {
            parts.append(finishedUnseen == 1 ? "1 session finished" : "\(finishedUnseen) sessions finished")
        }
        if shortcutUnavailable { parts.append("shortcut unavailable") }
        return parts.joined(separator: ", ")
    }
}

/// Pure rules shared by the notifier, the conversation monitor and the menu bar.
enum NotificationRules {
    static let finishSoundKey = "playSoundWhenFinished"
    static let finishSoundTitle = "Play a sound when a session finishes"

    /// What a conversation's change of state asks for, if anything.
    static func conversationKind(
        previous: ConversationStatus, current: ConversationStatus
    ) -> NotificationKind? {
        guard previous != current else { return nil }
        switch current {
        case .waiting: return .needsUser
        case .idle where previous.isRunning: return .finished
        case .failed: return .failed
        default: return nil
        }
    }

    /// A daemon notification's urgency. Older kinds keep their meaning; anything unknown rings.
    static func daemonKind(_ kind: String) -> NotificationKind {
        switch kind {
        case "completed": return .finished
        case "failed": return .failed
        default: return .needsUser
        }
    }

    /// Needs-the-user and failed notifications ring; finished ones only when the setting is on.
    static func playsSound(_ kind: NotificationKind, finishSoundEnabled: Bool) -> Bool {
        switch kind {
        case .needsUser, .failed: return true
        case .finished: return finishSoundEnabled
        }
    }
}
