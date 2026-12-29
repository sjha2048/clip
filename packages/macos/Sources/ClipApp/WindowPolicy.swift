// The decisions about the window that need no window.
import Foundation

enum WindowPolicy {
    /// How long the shortcut still returns to a session that has nothing running.
    static let returnWithin: TimeInterval = 30 * 60
    /// The share of the screen's height a conversation takes, and a short one.
    static let share: CGFloat = 0.6
    static let shortShare: CGFloat = 0.36

    /// Whether the shortcut goes back to the conversation that was open on a page.
    static func returns(
        running: Bool, listed: Bool, onPage: Bool, hiddenFor: TimeInterval, aimedElsewhere: Bool
    ) -> Bool {
        // Text written for another session, or a new one, keeps its aim.
        if aimedElsewhere { return false }
        // A session of this page that its list lost is gone or no longer to be shown. One from
        // another page is listed only while it runs.
        if onPage, !listed { return false }
        return running || hiddenFor < returnWithin
    }

    /// The most height a window takes unless the user or a card asks for more.
    static func usual(screen: CGFloat) -> CGFloat { (screen * share).rounded(.down) }

    /// Whether a conversation needs its usual height: what it holds does not fit the short one.
    static func needsRoom(screen: CGFloat, content: CGFloat) -> Bool {
        content > (screen * shortShare).rounded(.down)
    }

    /// The window's height. A conversation is short until it needs room, then has one height, so that
    /// it holds still while a reply streams; `content` can only raise it, for a card that would not
    /// fit. Everything else fits its `content`. A size the user chose wins while `expanded`.
    static func height(
        screen: CGFloat, expanded: Bool, full: Bool, chosen: CGFloat?, conversation: Bool, roomy: Bool,
        content: @autoclosure () -> CGFloat
    ) -> CGFloat {
        let most = screen - 24
        if expanded, full { return most }
        if expanded, let chosen { return min(chosen, most) }
        let usual = usual(screen: screen)
        guard conversation else { return min(content(), usual) }
        return min(max(roomy ? usual : (screen * shortShare).rounded(.down), content()), most)
    }
}
