// The part of markdown a reply uses: paragraphs, headings, lists, inline code, bold, italic, links
// and fenced code. Rendering is incremental, so a long streamed reply only re-lays its last block.
import AppKit

/// Colors and type of the conversation window, taken from docs/adr/0005/*.svg.
@MainActor
enum Theme {
    typealias Appearance = WindowStyle.Appearance
    static let scaleSteps = WindowStyle.scaleSteps

    /// Multiplier of every font size and the spacing that depends on text height.
    private(set) static var scale: CGFloat = WindowStyle.savedScale()
    private(set) static var appearance: Appearance = WindowStyle.savedAppearance()

    @MainActor
    private struct Pair {
        let dark: NSColor
        let light: NSColor

        init(_ dark: UInt32, _ light: UInt32) {
            self.dark = Theme.color(dark)
            self.light = Theme.color(light)
        }

        var current: NSColor { Theme.isLight ? light : dark }
    }

    private static let palette = (
        background: Pair(0x25282F, 0xF7F8FA),
        border: Pair(0x3F444E, 0xC8CDD5),
        divider: Pair(0x4A505B, 0xD4D8DF),
        text: Pair(0xE6E6E6, 0x1E2126),
        dim: Pair(0xA0A6B1, 0x565C67),
        link: Pair(0x7FB4E8, 0x12599C),
        green: Pair(0x9CC27E, 0x2E6B34),
        yellow: Pair(0xF4BF4F, 0x8C5600),
        amber: Pair(0xF4BF4F, 0xB87400),
        red: Pair(0xF58378, 0xB0231B),
        removeFill: Pair(0x45282C, 0xFBE7E6),
        removeText: Pair(0xE8CBCB, 0x7A1D1A),
        addFill: Pair(0x263B2A, 0xE4F3E5),
        addText: Pair(0xCDE8CB, 0x1B5A25),
        codeFill: Pair(0x1D2026, 0xECEEF2),
        selection: Pair(0x343944, 0xDFE6F1),
        hover: Pair(0x2D313A, 0xEDEFF3),
        chipBorder: Pair(0x5A606C, 0x9AA1AC),
        purple: Pair(0xBE9CF5, 0x5B3A8E)
    )

    static var isLight: Bool {
        switch appearance {
        case .light: true
        case .dark: false
        case .system: NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .aqua
        }
    }

    static var background: NSColor { palette.background.current }
    static var border: NSColor { palette.border.current }
    static var divider: NSColor { palette.divider.current }
    static var text: NSColor { palette.text.current }
    static var dim: NSColor { palette.dim.current }
    static var link: NSColor { palette.link.current }
    static var green: NSColor { palette.green.current }
    static var yellow: NSColor { palette.yellow.current }
    static var amber: NSColor { palette.amber.current }
    static var red: NSColor { palette.red.current }
    static var removeFill: NSColor { palette.removeFill.current }
    static var removeText: NSColor { palette.removeText.current }
    static var addFill: NSColor { palette.addFill.current }
    static var addText: NSColor { palette.addText.current }
    static var codeFill: NSColor { palette.codeFill.current }
    static var selection: NSColor { palette.selection.current }
    static var hover: NSColor { palette.hover.current }
    static var chipBorder: NSColor { palette.chipBorder.current }
    static var purple: NSColor { palette.purple.current }

    static func color(_ hex: UInt32) -> NSColor {
        NSColor(
            srgbRed: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }

    static func scaled(_ value: CGFloat) -> CGFloat { value * scale }

    @discardableResult
    static func setScale(_ new: CGFloat, persist: Bool = true) -> Bool {
        let clamped = WindowStyle.clamp(new)
        guard clamped != scale else { return false }
        scale = clamped
        if persist { WindowStyle.save(clamped) }
        return true
    }

    static func increaseScale() -> Bool { setScale(WindowStyle.larger(than: scale)) }
    static func decreaseScale() -> Bool { setScale(WindowStyle.smaller(than: scale)) }
    static func resetScale() -> Bool { setScale(WindowStyle.defaultScale) }

    static func setAppearance(_ new: Appearance, persist: Bool = true) {
        guard new != appearance else { return }
        appearance = new
        if persist { WindowStyle.save(new) }
    }

    static func font(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont {
        .monospacedSystemFont(ofSize: size * scale, weight: weight)
    }

    static var body: NSFont { font(14) }
    static var bodyBold: NSFont { font(14, .semibold) }
    static var code: NSFont { font(13) }
    static var small: NSFont { font(12) }

    private static var cellScale: CGFloat = 0
    private static var cellWidth: CGFloat = 0
    /// Advance of one character of `body`.
    static var cell: CGFloat {
        if cellScale != scale {
            cellScale = scale
            cellWidth = ("0" as NSString).size(withAttributes: [.font: body]).width
        }
        return cellWidth
    }

    static func paragraph(
        indent: CGFloat, hanging: CGFloat = 0, tail: CGFloat = 0, before: CGFloat = 0, spacing: CGFloat = 0,
        height: CGFloat = 0
    ) -> NSMutableParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.firstLineHeadIndent = indent
        style.headIndent = indent + hanging
        style.tailIndent = tail
        style.paragraphSpacingBefore = scaled(before)
        style.lineSpacing = scaled(spacing)
        let lineHeight = scaled(height)
        style.minimumLineHeight = lineHeight
        style.maximumLineHeight = lineHeight
        style.tabStops = []
        style.defaultTabInterval = cell * 4
        return style
    }
}

/// A filled rectangle behind a run of lines: a code block, command output or a diff row.
/// Runs are told apart by identity, so each block needs its own instance.
final class TextFill: NSObject {
    let color: NSColor
    let indent: CGFloat
    let padding: CGFloat

    init(_ color: NSColor, indent: CGFloat, padding: CGFloat = 0) {
        self.color = color
        self.indent = indent
        self.padding = padding
    }
}

extension NSAttributedString.Key {
    static let clipFill = NSAttributedString.Key("clip.fill")
    /// The status dot in front of a tool line.
    static let clipDot = NSAttributedString.Key("clip.dot")
}

/// A status dot with the geometry the layout manager draws it with.
final class ClipDot: NSObject {
    let color: NSColor
    let size: CGFloat
    let x: CGFloat
    let offset: CGFloat

    init(color: NSColor, size: CGFloat, x: CGFloat, offset: CGFloat) {
        self.color = color
        self.size = size
        self.x = x
        self.offset = offset
    }
}

/// Renders a reply that arrives in pieces. Everything up to the last finished block is final; only
/// the text after it is parsed again.
@MainActor
struct MarkdownStream {
    private struct Fence {
        let marker: Character
        let count: Int
        let fill: TextFill
        var hasLines = false
    }

    private enum Open {
        case paragraph(String)
        case item(level: Int, marker: String, text: String)
    }

    private let indent: CGFloat
    private let gap: CGFloat
    private var pending = ""
    private var pendingLength = 0
    private var fence: Fence?
    private var hasCommitted = false
    private var afterCode = false

    /// `gap` separates the reply from what is above it.
    init(indent: CGFloat, gap: CGFloat) {
        self.indent = indent
        self.gap = gap
    }

    /// Returns the new end of the rendering: drop `drop` characters and append `add`.
    mutating func append(_ delta: String) -> (drop: Int, add: NSAttributedString) {
        pending += delta
        let out = NSMutableAttributedString()
        var fence = fence
        var afterCode = afterCode
        var open: Open?
        // The last point before which nothing can change any more.
        var commit = (source: pending.startIndex, length: 0, fence: fence, afterCode: afterCode)

        func before(_ spacing: CGFloat) -> CGFloat {
            let value = (out.length == 0 && !hasCommitted ? gap : spacing) + (afterCode ? 6 : 0)
            afterCode = false
            return value
        }
        func flush() {
            switch open {
            case .paragraph(let text):
                inline(text, into: out, font: Theme.body, style: Theme.paragraph(indent: indent, before: before(10), spacing: 3))
            case let .item(level, marker, text):
                let prefix = marker + " "
                let style = Theme.paragraph(
                    indent: indent + CGFloat(level) * Theme.cell * 2, hanging: CGFloat(prefix.count) * Theme.cell,
                    before: before(5), spacing: 3)
                out.append(NSAttributedString(
                    string: prefix,
                    attributes: [.font: Theme.body, .foregroundColor: Theme.dim, .paragraphStyle: style]))
                inline(text, into: out, font: Theme.body, style: style)
            case nil:
                return
            }
            open = nil
        }
        func mark(_ source: String.Index) {
            commit = (source, out.length, fence, afterCode)
        }

        var start = pending.startIndex
        while start < pending.endIndex {
            // "\r\n" is one Character, so lines end at any newline grapheme.
            let newline = pending[start...].firstIndex { $0.isNewline }
            let line = pending[start..<(newline ?? pending.endIndex)]
            let next = newline.map { pending.index(after: $0) } ?? pending.endIndex
            let complete = newline != nil
            let trimmed = line.drop { $0 == " " || $0 == "\t" }

            if var code = fence {
                let run = trimmed.prefix { $0 == code.marker }.count
                if run >= code.count, trimmed.dropFirst(run).allSatisfy(\.isWhitespace) {
                    fence = nil
                    afterCode = code.hasLines
                } else {
                    let style = Theme.paragraph(
                        indent: indent + Theme.scaled(10), tail: -Theme.scaled(10),
                        before: code.hasLines ? 0 : before(10) + 6)
                    code.hasLines = true
                    fence = code
                    out.append(NSAttributedString(
                        string: line + "\n",
                        attributes: [
                            .font: Theme.code, .foregroundColor: Theme.text, .paragraphStyle: style, .clipFill: code.fill,
                        ]))
                }
                if complete { mark(next) }
            } else if trimmed.isEmpty {
                flush()
                if complete { mark(next) }
            } else if let first = trimmed.first, first == "`" || first == "~",
                      trimmed.prefix(while: { $0 == first }).count >= 3 {
                flush()
                fence = Fence(
                    marker: first, count: trimmed.prefix { $0 == first }.count,
                    fill: TextFill(Theme.codeFill, indent: indent, padding: Theme.scaled(6)))
                if complete { mark(next) }
            } else if let (level, text) = Self.heading(trimmed) {
                flush()
                let size: CGFloat = level == 1 ? 17 : (level == 2 ? 15.5 : 14)
                inline(
                    String(text), into: out, font: Theme.font(size, .bold),
                    style: Theme.paragraph(indent: indent, before: before(14), spacing: 3))
                if complete { mark(next) }
            } else if let (marker, text) = Self.listMarker(trimmed) {
                flush()
                mark(start)
                let level = min(line.distance(from: line.startIndex, to: trimmed.startIndex) / 2, 4)
                open = .item(level: level, marker: marker, text: String(text))
            } else if let first = trimmed.first, first == "|" || first == ">" {
                // Tables and quotes are not drawn, but their lines must not run together.
                flush()
                inline(
                    String(trimmed), into: out, font: Theme.body,
                    style: Theme.paragraph(indent: indent, before: before(3), spacing: 3))
                if complete { mark(next) }
            } else {
                // Taken out first, so the text is appended to in place rather than copied for each line.
                let previous = open
                open = nil
                switch consume previous {
                case .paragraph(var text):
                    text += " "
                    text += trimmed
                    open = .paragraph(text)
                case .item(let level, let marker, var text):
                    text += " "
                    text += trimmed
                    open = .item(level: level, marker: marker, text: text)
                case nil:
                    open = .paragraph(String(trimmed))
                }
            }
            start = next
        }
        flush()

        let drop = pendingLength
        pendingLength = out.length - commit.length
        if commit.length > 0 { hasCommitted = true }
        pending.removeSubrange(pending.startIndex..<commit.source)
        self.fence = commit.fence
        self.afterCode = commit.afterCode
        return (drop, out)
    }

    private static func heading(_ line: Substring) -> (Int, Substring)? {
        let level = line.prefix { $0 == "#" }.count
        guard (1...6).contains(level), line.dropFirst(level).first == " " else { return nil }
        return (level, line.dropFirst(level + 1))
    }

    private static func listMarker(_ line: Substring) -> (String, Substring)? {
        if let first = line.first, "-*+".contains(first), line.dropFirst().first == " " {
            return ("•", line.dropFirst(2))
        }
        let digits = line.prefix { $0.isASCII && $0.isNumber }
        let rest = line.dropFirst(digits.count)
        guard (1...9).contains(digits.count), let dot = rest.first, dot == "." || dot == ")",
              rest.dropFirst().first == " "
        else { return nil }
        return (digits + ".", rest.dropFirst(2))
    }

    /// Appends one block's text with its inline markup, ending the line.
    private func inline(_ text: String, into out: NSMutableAttributedString, font: NSFont, style: NSParagraphStyle) {
        let base: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: Theme.text, .paragraphStyle: style]
        InlineParser(text).render(into: out, attributes: base)
        out.append(NSAttributedString(string: "\n", attributes: base))
    }
}

@MainActor
private struct InlineParser {
    /// Deeper nesting than this is shown as written.
    private static let maxDepth = 16

    private let characters: [Character]
    /// Where each "[" and "(" is closed, found once so that no text makes the search repeat.
    private let closers: [Int: Int]
    /// Delimiters known to have no closer further on, which keeps unmatched ones cheap.
    private final class Misses { var keys: Set<String> = [] }
    private let misses = Misses()

    init(_ text: String) {
        characters = Array(text)
        var closers: [Int: Int] = [:]
        var brackets: [Int] = []
        var parentheses: [Int] = []
        for (index, character) in characters.enumerated() {
            switch character {
            case "[": brackets.append(index)
            case "]": if let open = brackets.popLast() { closers[open] = index }
            case "(": parentheses.append(index)
            case ")": if let open = parentheses.popLast() { closers[open] = index }
            default: break
            }
        }
        self.closers = closers
    }

    func render(into out: NSMutableAttributedString, attributes: [NSAttributedString.Key: Any]) {
        render(characters.startIndex..<characters.endIndex, into: out, attributes: attributes, depth: 0)
    }

    private func render(
        _ range: Range<Int>, into out: NSMutableAttributedString, attributes: [NSAttributedString.Key: Any], depth: Int
    ) {
        if depth > Self.maxDepth {
            out.append(NSAttributedString(string: String(characters[range]), attributes: attributes))
            return
        }
        var plain = ""
        var index = range.lowerBound
        func flush() {
            guard !plain.isEmpty else { return }
            out.append(NSAttributedString(string: plain, attributes: attributes))
            plain = ""
        }
        while index < range.upperBound {
            let character = characters[index]
            if character == "\\", index + 1 < range.upperBound, characters[index + 1].isPunctuation || characters[index + 1].isSymbol {
                plain.append(characters[index + 1])
                index += 2
                continue
            }
            if character == "`" {
                let count = run("`", at: index, in: range)
                if let close = codeClose(count, from: index + count, in: range) {
                    flush()
                    var code = String(characters[(index + count)..<close])
                    if code.count > 2, code.hasPrefix(" "), code.hasSuffix(" ") { code = String(code.dropFirst().dropLast()) }
                    var style = attributes
                    style[.backgroundColor] = Theme.codeFill
                    out.append(NSAttributedString(string: code, attributes: style))
                    index = close + count
                } else {
                    plain += String(repeating: "`", count: count)
                    index += count
                }
                continue
            }
            // A link's label holds no further links.
            if character == "[", attributes[.link] == nil, let link = link(at: index, in: range) {
                if let url = ReturnLink.url(link.url) {
                    flush()
                    var style = attributes
                    style[.link] = url
                    style[.toolTip] = url.absoluteString
                    render(link.label, into: out, attributes: style, depth: depth + 1)
                } else {
                    // Not a link Clip will open: show all of it, so nothing is hidden behind a label.
                    plain += String(characters[index..<link.end])
                }
                index = link.end
                continue
            }
            if character == "*" || character == "_" {
                let count = min(run(character, at: index, in: range), 3)
                if opens(character, at: index, count: count),
                   let close = emphasisClose(character, count: count, from: index + count, in: range) {
                    flush()
                    var style = attributes
                    if let font = attributes[.font] as? NSFont {
                        var traits = font.fontDescriptor.symbolicTraits
                        if count != 1 { traits.insert(.bold) }
                        if count != 2 { traits.insert(.italic) }
                        let descriptor = font.fontDescriptor.withSymbolicTraits(traits)
                        style[.font] = NSFont(descriptor: descriptor, size: font.pointSize) ?? font
                    }
                    render((index + count)..<close, into: out, attributes: style, depth: depth + 1)
                    index = close + count
                } else {
                    plain += String(repeating: character, count: count)
                    index += count
                }
                continue
            }
            plain.append(character)
            index += 1
        }
        flush()
    }

    private func run(_ character: Character, at index: Int, in range: Range<Int>) -> Int {
        var end = index
        while end < range.upperBound, characters[end] == character { end += 1 }
        return end - index
    }

    private func codeClose(_ count: Int, from: Int, in range: Range<Int>) -> Int? {
        let key = "`\(count)@\(range.upperBound)"
        guard !misses.keys.contains(key) else { return nil }
        var index = from
        while index < range.upperBound {
            if characters[index] == "`" {
                let found = run("`", at: index, in: range)
                if found == count { return index }
                index += found
            } else {
                index += 1
            }
        }
        misses.keys.insert(key)
        return nil
    }

    private func opens(_ marker: Character, at index: Int, count: Int) -> Bool {
        let after = index + count
        guard after < characters.count, !characters[after].isWhitespace else { return false }
        // `snake_case` is a name, not emphasis.
        return marker != "_" || index == 0 || !(characters[index - 1].isLetter || characters[index - 1].isNumber)
    }

    private func emphasisClose(_ marker: Character, count: Int, from: Int, in range: Range<Int>) -> Int? {
        let key = "\(marker)\(count)@\(range.upperBound)"
        guard !misses.keys.contains(key) else { return nil }
        var index = from
        while index < range.upperBound {
            let character = characters[index]
            if character == "`" {
                let ticks = run("`", at: index, in: range)
                index = codeClose(ticks, from: index + ticks, in: range).map { $0 + ticks } ?? index + ticks
                continue
            }
            if character == "\\" {
                index += 2
                continue
            }
            if character == marker {
                let found = run(marker, at: index, in: range)
                let after = index + found
                if found >= count, index > from, !characters[index - 1].isWhitespace,
                   marker != "_" || after >= characters.count || !(characters[after].isLetter || characters[after].isNumber) {
                    // In "**a *b***" the outer closer is the end of the run.
                    return index + found - count
                }
                index += found
                continue
            }
            index += 1
        }
        misses.keys.insert(key)
        return nil
    }

    private func link(at start: Int, in range: Range<Int>) -> (label: Range<Int>, url: String, end: Int)? {
        guard let close = closers[start], close + 1 < range.upperBound, characters[close + 1] == "(",
              let end = closers[close + 1], end < range.upperBound
        else { return nil }
        let url = String(characters[(close + 2)..<end]).trimmingCharacters(in: .whitespaces)
        return ((start + 1)..<close, url, end + 1)
    }
}
