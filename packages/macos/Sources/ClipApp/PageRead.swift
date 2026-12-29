// What a session gets from its page and where it runs, and the words for both. Foundation only, so
// that the wording can be checked on its own.
import Foundation

/// Mirror of `PageRead` (tasks.ts).
struct PageRead: Decodable, Equatable, Sendable {
    var state: String
    var note: String?
    var url: String?
    var chars: Int?
    var parts: [String]?
    var selection: String?
    var links: [String]?
    var readAt: Double?
    var missing: String?

    /// Read just now, so the next message has it.
    var isFresh: Bool { state == "full" || state == "partial" || state == "selection-only" }
    var hasContent: Bool { isFresh || state == "saved" }
}

/// Mirror of `TaskFolder` (tasks.ts): where a new session on the page runs.
struct TaskFolder: Decodable, Equatable, Sendable {
    var path: String?
    var gone: Bool?
    var chosen: Bool?
    var automatic: String?
    var suggestion: String?
}

/// Mirror of `SessionFolder` (conversation.ts): where an existing session runs.
struct SessionFolder: Decodable, Equatable, Sendable {
    var path: String?
    var worktree: Bool?
}

struct Checkout: Decodable, Equatable, Sendable {
    let path: String
}

/// The `task_folder` reply.
struct FolderReply: Decodable, Sendable {
    let taskId: String
    /// Absent when access to the page was removed.
    let folder: TaskFolder?
    let checkouts: [Checkout]?
    let recent: [String]?
}

enum PageWording {
    /// What an open conversation gets: what was read now goes with its next message, and without
    /// that it has what it was sent before.
    static func inConversation(page: PageRead?, session: PageRead?) -> PageRead? {
        if let page, page.isFresh { return page }
        if var session, session.hasContent {
            session.state = "saved"
            session.missing = page?.missing
            return session
        }
        return page ?? session
    }

    /// The one line. `age` is how long ago it was read, `source` what nothing was read from.
    static func summary(
        _ read: PageRead, age: String, source: String, takesExtension: Bool, extensionSetUp: Bool
    ) -> String? {
        let text: String
        switch read.state {
        case "full": text = "full page text"
        case "partial": text = ["part of the page", read.note].compactMap { $0 }.joined(separator: ". ")
        case "selection-only": text = "your selection only"
        case "saved": text = "a saved copy, read \(age)"
        case "nothing": text = "nothing from \(source)"
        case "url-only":
            let how: String? = switch read.missing {
            case "no-extension" where !takesExtension, "no-reply" where !takesExtension: "Page text needs Chrome."
            case "no-extension":
                extensionSetUp
                    ? "Turn on sharing in the Clip extension." : "Set up the Chrome extension for its text."
            case "no-reply": "Check sharing in the Clip extension."
            case "not-allowed": "Allow this site in the Clip extension."
            case "no-text": "The extension found no text."
            default: nil
            }
            text = ["address and title only", how].compactMap { $0 }.joined(separator: ". ")
        default: return nil
        }
        return "Agent gets: \(text)"
    }

    /// The lines the one line opens to.
    static func details(_ read: PageRead, age: String, takesExtension: Bool, extensionSetUp: Bool) -> [String] {
        var lines: [String] = []
        if let url = read.url { lines.append(url.count > 160 ? "\(url.prefix(159))…" : url) }
        // The line of a partly read page already says it.
        if let note = read.note, read.state != "partial" { lines.append(note) }
        if let chars = read.chars {
            let count = chars.formatted(.number.locale(Locale(identifier: "en_US")))
            lines.append("Page text: \(count) \(chars == 1 ? "character" : "characters")")
        }
        if let parts = read.parts, !parts.isEmpty { lines.append("Also: \(parts.joined(separator: ", "))") }
        if let links = read.links, !links.isEmpty {
            let more = links.count > 3 ? " and \(links.count - 3) more" : ""
            lines.append("Links on the page: \(links.prefix(3).joined(separator: ", "))\(more)")
        }
        if let selection = read.selection { lines.append("Selection: “\(selection)”") }
        if read.hasContent || read.state == "url-only" { lines.append("Read \(age)") }

        let chromeOnly = "Clip reads page text only in Chrome, through the Clip extension."
        let share = "“Share pages with the Clip app”"
        let how: String? = switch read.missing {
        case "no-extension" where !takesExtension, "no-reply" where !takesExtension: chromeOnly
        case "no-extension":
            extensionSetUp
                ? "For the page text, install the Clip extension in Chrome and turn on \(share)."
                : "For the page text, set up Chrome in Clip's Settings, then turn on \(share) in the Clip extension."
        case "no-reply":
            "For the page text, turn on \(share) in the Clip extension of this Chrome profile, then open Clip again."
        case "not-allowed":
            "For the page text, choose “Allow on this site” in the Clip extension, then open Clip again."
        case "no-text": "If the page was still loading, open Clip again."
        default: nil
        }
        if let how { lines.append(how) }
        return lines
    }

    /// The empty prompt of a new session, which claims no more than was read.
    static func prompt(state: String?) -> String {
        switch state {
        case "url-only": "Ask about this address…"
        case "selection-only": "Ask about your selection…"
        case "nothing": "Ask anything…"
        default: "Ask about this page…"
        }
    }

    static func name(_ path: String) -> String { (path as NSString).lastPathComponent }

    static func newSessionFolder(_ folder: TaskFolder) -> String {
        let name = folder.path.map(name) ?? "No repo"
        return "New session: \(folder.gone == true ? "\(name) is gone" : name)"
    }

    static func openSessionFolder(_ folder: SessionFolder) -> String {
        guard let path = folder.path else { return "Folder: No repo" }
        return "Folder: \(name(path))\(folder.worktree == true ? " (PR worktree)" : "")"
    }
}

/// The rows of the folder picker.
enum FolderChoices {
    /// Opens the system's folder panel.
    static let browse = "clip:browse"
    /// Drops the choice.
    static let clear = "clip:clear"

    struct Row: Equatable {
        /// A folder's path, `browse` or `clear`.
        let id: String
        let title: String
        /// The folder it is in.
        let detail: String
        let isCurrent: Bool
    }

    struct Section: Equatable {
        let heading: String
        let rows: [Row]
    }

    /// The part of a path before its name, short enough to sit beside it.
    static func parent(_ path: String, home: String) -> String {
        var parent = (path as NSString).deletingLastPathComponent
        if parent == home || parent.hasPrefix(home + "/") { parent = "~" + parent.dropFirst(home.count) }
        return parent.count > 34 ? "…\(parent.suffix(33))" : parent
    }

    static func sections(_ reply: FolderReply?, home: String) -> [Section] {
        let folder = reply?.folder
        func row(_ path: String) -> Row {
            Row(
                id: path, title: PageWording.name(path), detail: parent(path, home: home),
                isCurrent: path == folder?.path && (folder?.automatic == nil || folder?.chosen == true))
        }
        let recent = reply?.recent ?? []
        let others = (reply?.checkouts ?? []).map(\.path).filter { !recent.contains($0) }
        // Without a choice the page's own checkout is used, if it has one.
        let fallback = folder?.automatic.map {
            Row(
                id: clear, title: "Automatic: \(PageWording.name($0))", detail: "",
                isCurrent: folder?.chosen != true)
        } ?? Row(id: clear, title: "No repo", detail: "", isCurrent: folder != nil && folder?.path == nil)
        return [
            Section(heading: "Recent", rows: recent.map(row)),
            Section(
                heading: reply?.checkouts == nil ? "Looking for checkouts…" : "Checkouts", rows: others.map(row)),
            Section(
                heading: "Other",
                rows: [Row(id: browse, title: "Choose folder…", detail: "", isCurrent: false), fallback]),
        ].filter { !$0.rows.isEmpty || $0.heading.hasSuffix("…") }
    }
}
