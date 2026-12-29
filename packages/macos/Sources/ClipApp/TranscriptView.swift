// The transcript: one selectable text view, so a selection can run across the whole conversation.
// Each item (or group of items) owns a range of it, and only the ranges that changed are replaced.
import AppKit

@MainActor
final class TranscriptView: NSScrollView, NSTextViewDelegate {
    /// Diffs longer than this start collapsed.
    private static let diffLimit = 20
    /// Command output shows this many of its last lines until expanded.
    private static let outputTail = 8
    private static var indent: CGFloat { Theme.scaled(20) }
    private static var inset: NSSize { NSSize(width: Theme.scaled(20), height: Theme.scaled(8)) }
    /// Below the last line, so that it is as far from the prompt's divider as in the screens.
    private static var bottomSpace: CGFloat { Theme.scaled(8) }

    /// The line that opens or closes a long diff or output.
    private final class Toggle: NSObject {
        let key: String
        init(_ key: String) { self.key = key }
    }

    private struct Spec {
        let range: Range<Int>
        let ids: [String]
        let gap: CGFloat
        /// The row the lines of a finished turn fold into; `ids` are theirs, wherever they are.
        var fold: String?
    }

    /// Where the user was reading a conversation, to put it back after the window was hidden.
    struct Place {
        /// The block at the top of the view: its first item, how far into it, and how far above the
        /// edge that line starts. Nil follows the end.
        let top: (item: String, character: Int, offset: CGFloat)?
        /// The diffs and outputs opened up.
        let expanded: Set<String>
    }

    private struct Block {
        var ids: [String]
        var gap: CGFloat
        /// UTF-16 length in the text storage.
        var length: Int
        var stream: MarkdownStream?
    }

    let textView: TranscriptTextView
    private let storage = NSTextStorage()
    private let manager = TranscriptLayoutManager()
    private let container = NSTextContainer(size: NSSize(width: 640, height: CGFloat.greatestFiniteMagnitude))

    private(set) var conversationId: String?
    private var items: [ConversationItem] = []
    private var positions: [String: Int] = [:]
    private var blocks: [Block] = []
    private var expanded: Set<String> = []
    /// The user is at the end, so new content keeps it in view.
    private var followsEnd = true
    private var adjusting = false

    var onScroll: () -> Void = {}
    /// A diff or output was expanded or collapsed: the height changed.
    var onToggle: () -> Void = {}

    var isAtTop: Bool { contentView.bounds.minY <= 0.5 }

    init() {
        storage.addLayoutManager(manager)
        manager.addTextContainer(container)
        container.widthTracksTextView = true
        container.lineFragmentPadding = 0
        textView = TranscriptTextView(frame: NSRect(x: 0, y: 0, width: 680, height: 0), textContainer: container)
        super.init(frame: .zero)

        textView.isEditable = false
        textView.isSelectable = true
        textView.drawsBackground = false
        textView.textContainerInset = Self.inset
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.minSize = .zero
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.autoresizingMask = .width
        textView.linkTextAttributes = [.foregroundColor: Theme.link, .cursor: NSCursor.pointingHand]
        textView.delegate = self
        textView.setAccessibilityLabel("Conversation")

        documentView = textView
        drawsBackground = false
        hasVerticalScroller = true
        autohidesScrollers = true
        scrollerStyle = .overlay
        contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(
            self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: contentView)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: - Content

    /// Shows a whole conversation. Items already on screen unchanged are left alone.
    func show(_ conversationId: String, _ newItems: [ConversationItem]) {
        var dirty: Set<String> = []
        if conversationId != self.conversationId {
            self.conversationId = conversationId
            clearBlocks()
            expanded = []
            followsEnd = true
        } else {
            for item in newItems {
                if let position = positions[item.id], items[position] != item { dirty.insert(item.id) }
            }
        }
        items = newItems
        positions = Dictionary(items.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { $1 })
        rebuild(dirty: dirty, appended: [:])
    }

    func apply(_ changes: [ItemChange]) {
        var dirty: Set<String> = []
        var appended: [String: String] = [:]
        for change in changes {
            switch change {
            case .put(let item):
                if let position = positions[item.id] {
                    if items[position] != item {
                        items[position] = item
                        dirty.insert(item.id)
                    }
                } else {
                    positions[item.id] = items.count
                    items.append(item)
                }
            case let .append(id, text):
                guard let position = positions[id], case .reply(let old) = items[position].content else { continue }
                items[position].content = .reply(old + text)
                appended[id, default: ""] += text
            }
        }
        rebuild(dirty: dirty, appended: appended)
    }

    var place: Place {
        guard !followsEnd, let anchor = readingAnchor() else { return Place(top: nil, expanded: expanded) }
        var start = 0
        for block in blocks {
            if anchor.index < start + block.length {
                return Place(top: (block.ids[0], anchor.index - start, anchor.offset), expanded: expanded)
            }
            start += block.length
        }
        return Place(top: nil, expanded: expanded)
    }

    /// Opens up what was open at a remembered place, before its height is asked for.
    func expand(_ keys: Set<String>) {
        let changed = keys.symmetricDifference(expanded)
        guard !changed.isEmpty else { return }
        expanded = keys
        rebuild(dirty: Set(changed.map(Self.itemId)), appended: [:])
    }

    /// Goes back to a remembered place. The view must be laid out.
    func scroll(to place: Place) {
        followsEnd = place.top == nil
        var anchor: (index: Int, offset: CGFloat)?
        if let top = place.top {
            var start = 0
            for block in blocks {
                if block.ids.contains(top.item) {
                    anchor = (start + min(top.character, max(block.length - 1, 0)), top.offset)
                    break
                }
                start += block.length
            }
        }
        settle(anchor)
    }

    /// Goes back to the end, as after sending a message.
    func follow() {
        followsEnd = true
        settle(nil)
    }

    func clear() {
        conversationId = nil
        items = []
        positions = [:]
        expanded = []
        followsEnd = true
        clearBlocks()
    }

    private func clearBlocks() {
        blocks = []
        adjusting = true
        storage.setAttributedString(NSAttributedString())
        adjusting = false
    }

    /// Consecutive finished reads and searches are one line.
    private static func isQuiet(_ item: ConversationItem) -> Bool {
        guard item.fold == nil, case .tool(let tool) = item.content else { return false }
        return (tool.action == "read" || tool.action == "search") && tool.status == "done"
    }

    private func specs() -> [Spec] {
        var result: [Spec] = []
        result.reserveCapacity(items.count)
        var folds: [String: [String]] = [:]
        for item in items {
            if let fold = item.fold { folds[fold, default: []].append(item.id) }
        }
        var index = 0
        var afterTool = false
        while index < items.count {
            var end = index + 1
            // The row stands where its first line was.
            if let fold = items[index].fold {
                if let ids = folds.removeValue(forKey: fold) {
                    result.append(Spec(range: index..<end, ids: ids, gap: afterTool ? 9 : 12, fold: fold))
                    afterTool = true
                }
                index = end
                continue
            }
            if Self.isQuiet(items[index]) {
                while end < items.count, Self.isQuiet(items[end]) { end += 1 }
            }
            let gap: CGFloat
            var isTool = false
            switch items[index].content {
            case .message: gap = 18
            case .reply: gap = 14
            case .note, .summary: gap = 10
            case .tool, .unknown:
                gap = afterTool ? 9 : 12
                isTool = true
            }
            result.append(Spec(range: index..<end, ids: items[index..<end].map(\.id), gap: gap))
            afterTool = isTool
            index = end
        }
        return result
    }

    /// Re-renders everything with the current fonts and colors.
    func restyle() {
        textView.textContainerInset = Self.inset
        textView.linkTextAttributes = [.foregroundColor: Theme.link, .cursor: NSCursor.pointingHand]
        guard storage.length > 0 else { return }
        let anchor = followsEnd ? nil : readingAnchor()
        blocks = []
        adjusting = true
        storage.setAttributedString(NSAttributedString())
        adjusting = false
        rebuild(dirty: [], appended: [:], anchor: anchor, keepIndex: true)
    }

    /// Replaces the text of the blocks that differ from what is shown.
    private func rebuild(dirty: Set<String>, appended: [String: String]) {
        let anchor = followsEnd ? nil : readingAnchor()
        rebuild(dirty: dirty, appended: appended, anchor: anchor, keepIndex: false)
    }

    private func rebuild(
        dirty: Set<String>, appended: [String: String], anchor: (index: Int, offset: CGFloat)?, keepIndex: Bool
    ) {
        var anchorIndex = anchor?.index ?? 0
        adjusting = true
        storage.beginEditing()

        let next = specs()
        let known = Set(blocks.map { $0.ids[0] })
        var shown: [Block] = []
        shown.reserveCapacity(next.count)
        var old = 0
        var location = 0

        func replace(_ range: NSRange, with text: NSAttributedString) {
            storage.replaceCharacters(in: range, with: text)
            guard !keepIndex else { return }
            if NSMaxRange(range) <= anchorIndex {
                anchorIndex += text.length - range.length
            } else if range.location < anchorIndex {
                anchorIndex = min(anchorIndex, range.location + text.length)
            }
        }

        for spec in next {
            // Blocks that were merged into a group are dropped.
            while old < blocks.count, blocks[old].ids[0] != spec.ids[0], known.contains(spec.ids[0]) {
                replace(NSRange(location: location, length: blocks[old].length), with: NSAttributedString())
                old += 1
            }
            if old < blocks.count, blocks[old].ids[0] == spec.ids[0] {
                var block = blocks[old]
                old += 1
                if block.ids != spec.ids || block.gap != spec.gap || spec.ids.contains(where: dirty.contains) {
                    let rendered = render(spec)
                    replace(NSRange(location: location, length: block.length), with: rendered.text)
                    block = Block(ids: spec.ids, gap: spec.gap, length: rendered.text.length, stream: rendered.stream)
                } else if let delta = appended[spec.ids[0]], let change = block.stream?.append(delta) {
                    replace(NSRange(location: location + block.length - change.drop, length: change.drop), with: change.add)
                    block.length += change.add.length - change.drop
                }
                shown.append(block)
                location += block.length
            } else {
                let rendered = render(spec)
                replace(NSRange(location: location, length: 0), with: rendered.text)
                shown.append(Block(ids: spec.ids, gap: spec.gap, length: rendered.text.length, stream: rendered.stream))
                location += rendered.text.length
            }
        }
        if location < storage.length {
            storage.deleteCharacters(in: NSRange(location: location, length: storage.length - location))
        }
        blocks = shown
        storage.endEditing()
        adjusting = false
        settle(anchor.map { (anchorIndex, $0.offset) })
    }

    // MARK: - Scrolling

    /// The character at the top of the visible area and how far above that edge its line starts.
    private func readingAnchor() -> (index: Int, offset: CGFloat)? {
        // Text of only zero-width or control characters may have no glyph to ask about.
        guard manager.numberOfGlyphs > 0 else { return nil }
        let top = contentView.bounds.minY
        let glyph = manager.glyphIndex(for: NSPoint(x: 0, y: max(0, top - Self.inset.height)), in: container)
        let line = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
        return (manager.characterIndexForGlyph(at: glyph), top - line.minY)
    }

    /// Lays out what changed, then puts the view back where the user was reading.
    private func settle(_ anchor: (index: Int, offset: CGFloat)?) {
        adjusting = true
        defer {
            adjusting = false
            needsDisplay = true
            textView.needsDisplay = true
            onScroll()
        }
        let height = fittingHeight(width: max(contentSize.width, 1))
        textView.setFrameSize(NSSize(width: max(contentSize.width, 1), height: max(height, contentSize.height)))
        guard contentSize.height > 0 else { return }
        var y = contentView.bounds.minY
        if followsEnd {
            y = height - contentSize.height
        } else if let anchor, storage.length > 0, manager.numberOfGlyphs > 0 {
            let glyph = min(
                manager.glyphIndexForCharacter(at: min(anchor.index, storage.length - 1)), manager.numberOfGlyphs - 1)
            y = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil).minY + anchor.offset
        }
        contentView.scroll(to: NSPoint(x: 0, y: max(0, min(y, height - contentSize.height))))
        reflectScrolledClipView(contentView)
    }

    /// The height of all of the conversation at this width; 0 when there is none.
    func fittingHeight(width: CGFloat) -> CGFloat {
        guard storage.length > 0 else { return 0 }
        let textWidth = width - Self.inset.width * 2
        if container.size.width != textWidth {
            let wasAdjusting = adjusting
            adjusting = true
            textView.setFrameSize(NSSize(width: width, height: textView.frame.height))
            adjusting = wasAdjusting
        }
        manager.ensureLayout(for: container)
        // The newline that ends the last block opens an empty line, which is not content.
        return ceil(manager.usedRect(for: container).maxY - manager.extraLineFragmentRect.height)
            + Self.inset.height * 2 + Self.bottomSpace
    }

    override func setFrameSize(_ newSize: NSSize) {
        guard newSize != frame.size else { return }
        // A new width moves every line, so the place being read is found again.
        let anchor = followsEnd || newSize.width == frame.width ? nil : readingAnchor()
        adjusting = true
        super.setFrameSize(newSize)
        tile()
        adjusting = false
        settle(anchor)
    }

    @objc private func scrolled() {
        guard !adjusting else { return }
        followsEnd = contentView.bounds.maxY >= textView.frame.height - 8
        onScroll()
    }

    /// Scrolls as the user would, for `--render-states`.
    func scroll(toFraction fraction: CGFloat) {
        followsEnd = false
        contentView.scroll(to: NSPoint(x: 0, y: max(0, (textView.frame.height - contentSize.height) * fraction)))
        reflectScrolledClipView(contentView)
        onScroll()
    }

    // MARK: - Links

    /// Expands or collapses a long diff or output.
    func toggle(_ key: String) {
        if expanded.remove(key) == nil { expanded.insert(key) }
        // The line that was clicked stays where it is.
        followsEnd = false
        rebuild(dirty: [Self.itemId(of: key)], appended: [:])
        onToggle()
        followsEnd = contentView.bounds.maxY >= textView.frame.height - 8
    }

    /// Item ids come from the agent and may contain "#": the suffix is after the last one.
    private static func itemId(of key: String) -> String {
        String(key[..<(key.lastIndex(of: "#") ?? key.endIndex)])
    }

    func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
        if let toggle = link as? Toggle {
            self.toggle(toggle.key)
        } else if let url = ReturnLink.url((link as? URL)?.absoluteString ?? link as? String) {
            NSWorkspace.shared.open(url)
        }
        return true
    }

    // MARK: - Rendering

    private func render(_ spec: Spec) -> (text: NSAttributedString, stream: MarkdownStream?) {
        let item = items[spec.range.lowerBound]
        let out = NSMutableAttributedString()
        if let fold = spec.fold {
            foldLines(fold, ids: spec.ids, gap: spec.gap, into: out)
            return (out, nil)
        }
        if spec.range.count > 1 {
            groupLine(items[spec.range], into: out, gap: spec.gap)
            return (out, nil)
        }
        switch item.content {
        case .message(let text):
            line(
                text, into: out, font: Theme.bodyBold, color: Theme.text,
                style: Theme.paragraph(indent: 0, before: spec.gap, spacing: 3))
        case .reply(let text):
            var stream = MarkdownStream(indent: Self.indent, gap: spec.gap)
            out.append(stream.append(text).add)
            return (out, stream)
        case .note(let text):
            line(
                text, into: out, font: Theme.small, color: Theme.dim,
                style: Theme.paragraph(indent: Self.indent, before: spec.gap, spacing: 2))
        case .summary(let parts):
            summaryLine(parts, gap: spec.gap, into: out)
        case .unknown(let title):
            header([(title, Theme.body, Theme.text)], dot: Theme.dim, gap: spec.gap, into: out)
        case .tool(let tool):
            toolLines(tool, id: item.id, gap: spec.gap, into: out)
        }
        return (out, nil)
    }

    private func line(
        _ text: String, into out: NSMutableAttributedString, font: NSFont, color: NSColor, style: NSParagraphStyle
    ) {
        let start = out.length
        out.append(NSAttributedString(
            string: text + "\n", attributes: [.font: font, .foregroundColor: color, .paragraphStyle: style]))
        Self.spaceOnce(out, from: start)
    }

    /// The space above a block belongs to its first line, not to every line of the text.
    private static func spaceOnce(_ out: NSMutableAttributedString, from start: Int) {
        let first = (out.string as NSString).paragraphRange(for: NSRange(location: start, length: 0))
        guard NSMaxRange(first) < out.length,
              let style = out.attribute(.paragraphStyle, at: start, effectiveRange: nil) as? NSParagraphStyle,
              let tight = style.mutableCopy() as? NSMutableParagraphStyle
        else { return }
        tight.paragraphSpacingBefore = 0
        out.addAttribute(.paragraphStyle, value: tight, range: NSRange(location: NSMaxRange(first), length: out.length - NSMaxRange(first)))
    }

    /// A line with a status dot in front of it.
    private func header(
        _ parts: [(String, NSFont, NSColor)], dot: NSColor, gap: CGFloat, into out: NSMutableAttributedString,
        toolTip: String? = nil
    ) {
        let start = out.length
        let style = Theme.paragraph(indent: Self.indent, before: gap)
        for (text, font, color) in parts {
            out.append(NSAttributedString(
                string: text, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: style]))
        }
        out.append(NSAttributedString(string: "\n", attributes: [.font: Theme.body, .paragraphStyle: style]))
        Self.spaceOnce(out, from: start)
        // The first character may be two UTF-16 units, as an emoji is.
        out.addAttribute(
            .clipDot,
            value: ClipDot(color: dot, size: Theme.scaled(8), x: Theme.scaled(2), offset: Theme.scaled(5)),
            range: (out.string as NSString).rangeOfComposedCharacterSequence(at: start))
        if let toolTip { out.addAttribute(.toolTip, value: toolTip, range: NSRange(location: start, length: out.length - start)) }
    }

    private static func dot(_ status: String) -> NSColor {
        switch status {
        case "done": Theme.green
        case "failed": Theme.red
        default: Theme.amber
        }
    }

    private func groupLine(_ group: ArraySlice<ConversationItem>, into out: NSMutableAttributedString, gap: CGFloat) {
        var reads = 0
        var titles: [String] = []
        for item in group {
            guard case .tool(let tool) = item.content else { continue }
            if tool.action == "read" { reads += 1 }
            titles.append(tool.title)
        }
        let searches = group.count - reads
        let text: String
        if searches == 0 {
            text = "Read \(reads) files"
        } else if reads == 0 {
            text = "Searched \(searches) times"
        } else {
            text = "Read \(reads) \(reads == 1 ? "file" : "files"), searched \(searches) \(searches == 1 ? "time" : "times")"
        }
        header([(text, Theme.body, Theme.dim)], dot: Theme.green, gap: gap, into: out, toolTip: titles.joined(separator: "\n"))
    }

    private func toolLines(_ tool: ToolItem, id: String, gap: CGFloat, into out: NSMutableAttributedString) {
        let dot = Self.dot(tool.status)
        let failed = tool.status == "failed"
        let running = tool.status == "running" || tool.status == "pending"
        let diffs = tool.diffs ?? []
        let failure: [(String, NSFont, NSColor)] = failed ? [("  failed", Theme.small, Theme.red)] : []

        if !diffs.isEmpty {
            let verb = switch tool.action {
            case "delete": failed ? "Couldn't delete" : (running ? "Deleting" : "Deleted")
            case "move": failed ? "Couldn't move" : (running ? "Moving" : "Moved")
            default: failed ? "Couldn't edit" : (running ? "Editing" : "Edited")
            }
            for (number, diff) in diffs.enumerated() {
                header(
                    [
                        (verb + " ", Theme.body, Theme.text),
                        ((diff.path as NSString).lastPathComponent, Theme.bodyBold, Theme.text),
                        ("  +\(diff.added) −\(diff.removed)", Theme.small, Theme.dim),
                    ],
                    dot: dot, gap: number == 0 ? gap : 12, into: out, toolTip: diff.path)
                diffLines(diff, key: "\(id)#\(number)", into: out)
            }
        } else if let command = tool.command, !command.isEmpty {
            header(
                [(running ? "Running " : "Ran ", Theme.body, Theme.text), (command, Theme.bodyBold, Theme.text)] + failure,
                dot: dot, gap: gap, into: out)
        } else {
            let quiet = tool.action == "read" || tool.action == "search" || tool.action == "think"
            header(
                [(tool.title, Theme.body, quiet ? Theme.dim : Theme.text)] + failure, dot: dot, gap: gap, into: out)
        }

        if tool.action == "execute" || failed, let output = tool.output, !output.isEmpty {
            outputLines(output, cut: tool.outputCut == true, key: "\(id)#output", into: out)
        }
    }

    /// "12 steps", which opens to the lines it stands for.
    private func foldLines(_ fold: String, ids: [String], gap: CGFloat, into out: NSMutableAttributedString) {
        let key = "\(fold)#steps"
        let open = expanded.contains(key)
        toggleLine("\(open ? "▾" : "▸") \(ids.count) \(ids.count == 1 ? "step" : "steps")", key: key, into: out, before: gap)
        guard open else { return }
        for id in ids {
            guard let position = positions[id], case .tool(let tool) = items[position].content else { continue }
            toolLines(tool, id: id, gap: 9, into: out)
        }
    }

    private func summaryLine(_ parts: [SummaryPart], gap: CGFloat, into out: NSMutableAttributedString) {
        let style = Theme.paragraph(indent: Self.indent, before: gap)
        // One line, whatever the commands are called; all of it is in the tooltip.
        style.lineBreakMode = .byTruncatingTail
        let start = out.length
        func add(_ text: String, _ color: NSColor) {
            out.append(NSAttributedString(
                string: text, attributes: [.font: Theme.small, .foregroundColor: color, .paragraphStyle: style]))
        }
        for (index, part) in parts.enumerated() {
            if index > 0 { add(" · ", Theme.dim) }
            let color = switch part.tone {
            case "passed": Theme.green
            case "failed": Theme.red
            default: Theme.dim
            }
            add(part.text, color)
        }
        add("\n", Theme.dim)
        out.addAttribute(
            .toolTip, value: parts.map(\.text).joined(separator: "\n"),
            range: NSRange(location: start, length: out.length - start))
    }

    private func toggleLine(_ text: String, key: String, into out: NSMutableAttributedString, before: CGFloat = 6) {
        let start = out.length
        line(
            text, into: out, font: Theme.small, color: Theme.link,
            style: Theme.paragraph(indent: Self.indent, before: before))
        out.addAttribute(.link, value: Toggle(key), range: NSRange(location: start, length: out.length - start - 1))
    }

    private func diffLines(_ diff: FileDiff, key: String, into out: NSMutableAttributedString) {
        let long = diff.lines.count > Self.diffLimit
        let open = !long || expanded.contains(key)
        if long {
            toggleLine(
                open ? "▾ Hide \(diff.lines.count) lines" : "▸ Show \(diff.lines.count) lines", key: key, into: out)
        }
        guard open else { return }
        let width = String(diff.lines.reduce(0) { max($0, $1.line ?? 0) }).count
        let hanging = CGFloat(width + 3) * Theme.cell * 13 / 14
        let first = Theme.paragraph(
            indent: Self.indent + Theme.scaled(10), hanging: hanging, tail: -Theme.scaled(8),
            before: long ? 5 : 7, height: 23)
        let rest = Theme.paragraph(
            indent: Self.indent + Theme.scaled(10), hanging: hanging, tail: -Theme.scaled(8), height: 23)
        for (index, row) in diff.lines.enumerated() {
            var attributes: [NSAttributedString.Key: Any] = [
                .font: Theme.code, .paragraphStyle: index == 0 ? first : rest,
                .baselineOffset: Theme.scaled(3.5),
            ]
            let sign: String
            switch row.kind {
            case "add":
                sign = "+"
                attributes[.foregroundColor] = Theme.addText
                attributes[.clipFill] = TextFill(Theme.addFill, indent: Self.indent)
            case "remove":
                sign = "-"
                attributes[.foregroundColor] = Theme.removeText
                attributes[.clipFill] = TextFill(Theme.removeFill, indent: Self.indent)
            default:
                sign = " "
                attributes[.foregroundColor] = Theme.dim
            }
            let number = row.line.map(String.init) ?? ""
            let padding = String(repeating: " ", count: max(0, width - number.count))
            let text = row.kind == "gap" ? row.text : "\(padding)\(number) \(sign) \(row.text)"
            out.append(NSAttributedString(string: text + "\n", attributes: attributes))
        }
        if diff.cut == true {
            line(
                "The rest of this diff is not shown.", into: out, font: Theme.small, color: Theme.dim,
                style: Theme.paragraph(indent: Self.indent, before: 6))
        }
    }

    private func outputLines(_ output: String, cut: Bool, key: String, into out: NSMutableAttributedString) {
        var lines = Self.plain(output).split(separator: "\n", omittingEmptySubsequences: false)[...]
        while lines.last?.isEmpty == true { lines.removeLast() }
        guard !lines.isEmpty else { return }
        let hidden = lines.count - Self.outputTail
        let open = expanded.contains(key)
        if hidden > 0 {
            toggleLine(
                open ? "▾ Show the last \(Self.outputTail) lines" : "▸ Show \(hidden) earlier \(hidden == 1 ? "line" : "lines")",
                key: key, into: out)
            if !open { lines = lines.suffix(Self.outputTail) }
        }
        let fill = TextFill(Theme.codeFill, indent: Self.indent, padding: Theme.scaled(6))
        let first = Theme.paragraph(
            indent: Self.indent + Theme.scaled(10), tail: -Theme.scaled(10), before: 13)
        let rest = Theme.paragraph(
            indent: Self.indent + Theme.scaled(10), tail: -Theme.scaled(10))
        var rows = lines.map(String.init)
        if cut, hidden <= 0 || open { rows.insert("… earlier output was not kept", at: 0) }
        let start = out.length
        out.append(NSAttributedString(
            string: rows[0] + "\n",
            attributes: [.font: Theme.small, .foregroundColor: Theme.dim, .paragraphStyle: first]))
        if rows.count > 1 {
            out.append(NSAttributedString(
                string: rows.dropFirst().joined(separator: "\n") + "\n",
                attributes: [.font: Theme.small, .foregroundColor: Theme.dim, .paragraphStyle: rest]))
        }
        out.addAttribute(.clipFill, value: fill, range: NSRange(location: start, length: out.length - start))
    }

    /// Terminal output without its color codes and overwritten progress lines.
    private static func plain(_ output: String) -> String {
        guard output.unicodeScalars.contains(where: { $0 == "\u{1B}" || $0 == "\r" }) else { return output }
        var lines: [String] = []
        for raw in output.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false) {
            let shown = raw.split(separator: "\r").last ?? ""
            var text = String.UnicodeScalarView()
            var escape = 0
            for scalar in shown.unicodeScalars {
                switch escape {
                case 0:
                    if scalar == "\u{1B}" { escape = 1 } else { text.append(scalar) }
                case 1:
                    escape = scalar == "[" ? 2 : 0
                default:
                    if (0x40...0x7E).contains(scalar.value) { escape = 0 }
                }
            }
            lines.append(String(text))
        }
        return lines.joined(separator: "\n")
    }
}

/// Read-only, but typing or pasting while it has the keyboard goes to the prompt.
final class TranscriptTextView: NSTextView {
    var onType: (NSEvent) -> Void = { _ in }
    var onPaste: () -> Void = {}

    override func keyDown(with event: NSEvent) {
        let typed = event.characters?.unicodeScalars.first.map { $0.value >= 0x20 && $0.value < 0xF700 || $0 == "\r" } ?? false
        if typed, event.modifierFlags.isDisjoint(with: [.command, .control]) {
            onType(event)
        } else {
            super.keyDown(with: event)
        }
    }

    override func paste(_ sender: Any?) { onPaste() }
}

/// Draws the fills behind code and diff lines and the dots in front of tool lines.
private final class TranscriptLayoutManager: NSLayoutManager {
    override func drawBackground(forGlyphRange glyphs: NSRange, at origin: NSPoint) {
        if let textStorage, let container = textContainers.first {
            let characters = characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
            var index = characters.location
            while index < NSMaxRange(characters) {
                var run = NSRange()
                let value = textStorage.attribute(
                    .clipFill, at: index, longestEffectiveRange: &run,
                    in: NSRange(location: 0, length: textStorage.length))
                let lines = value == nil ? NSRange() : glyphRange(forCharacterRange: run, actualCharacterRange: nil)
                if let fill = value as? TextFill, lines.length > 0 {
                    let first = lineFragmentUsedRect(forGlyphAt: lines.location, effectiveRange: nil)
                    let last = lineFragmentUsedRect(forGlyphAt: NSMaxRange(lines) - 1, effectiveRange: nil)
                    let rect = NSRect(
                        x: origin.x + fill.indent, y: origin.y + first.minY - fill.padding,
                        width: container.size.width - fill.indent,
                        height: last.maxY - first.minY + fill.padding * 2)
                    fill.color.setFill()
                    let radius: CGFloat = fill.padding > 0 ? fill.padding : 0
                    NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
                }
                index = NSMaxRange(run)
            }
            textStorage.enumerateAttribute(.clipDot, in: characters) { value, range, _ in
                guard let mark = value as? ClipDot else { return }
                let glyph = glyphIndexForCharacter(at: range.location)
                guard glyph < numberOfGlyphs else { return }
                let line = lineFragmentUsedRect(forGlyphAt: glyph, effectiveRange: nil)
                mark.color.setFill()
                NSBezierPath(
                    ovalIn: NSRect(
                        x: origin.x + mark.x, y: origin.y + line.minY + mark.offset,
                        width: mark.size, height: mark.size)
                ).fill()
            }
        }
        super.drawBackground(forGlyphRange: glyphs, at: origin)
    }
}
