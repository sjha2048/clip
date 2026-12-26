// The window's title for a page: its label and what the site calls it, without the site's own words.
import Foundation

enum PageTitle {
    /// "clip #11 · model picker", "PAY-214 · Retry failed payments". The label alone when the browser's
    /// title says nothing more, and for Notion, Confluence and the rest, whose label is already the title.
    static func window(kind: String, label: String, title: String?) -> String {
        guard let title, let name = name(kind: kind, title: title), !name.isEmpty, name != label else { return label }
        return "\(label) · \(name)"
    }

    /// The page's own name inside a browser title, when the title has the shape the site gives it.
    private static func name(kind: String, title: String) -> String? {
        let pattern: String
        switch kind {
        // "Name by user · Pull Request #11 · owner/repo · GitHub"
        case "github-pr": pattern = #"^(.*?)(?:\s+by\s+[^\s·]+)?\s+·\s+Pull Request #\d+(?:\s+·.*)?$"#
        // "Name · Issue #5 · owner/repo · GitHub"
        case "github-issue": pattern = #"^(.*?)\s+·\s+Issue #\d+(?:\s+·.*)?$"#
        // "[PAY-214] Name - Jira", with the site's name before "Jira" on some sites.
        case "jira": pattern = #"^\[[A-Za-z][A-Za-z0-9_]*-\d+\]\s*(.*?)(?:\s+[-–]\s+(?:[^-–]*\s)?(?i:jira))?$"#
        default: return nil
        }
        guard let expression = try? NSRegularExpression(pattern: pattern),
              let match = expression.firstMatch(in: title, range: NSRange(title.startIndex..., in: title)),
              let range = Range(match.range(at: 1), in: title)
        else { return nil }
        return title[range].trimmingCharacters(in: .whitespaces)
    }
}
