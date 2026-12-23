import AppKit

/// Collapsible left rail showing active, idle, and recent PTY harness sessions across all pages.
@MainActor
final class SessionRailView: NSView {
    var onSelect: ((PtySessionInfo) -> Void)?
    var onNewSession: (() -> Void)?
    var onKill: ((String) -> Void)?

    private let scroll = NSScrollView()
    private let stack = NSStackView()
    private var activeTaskId: String?
    private var sessions: [PtySessionInfo] = []

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.black.withAlphaComponent(0.24).cgColor

        let divider = NSView()
        divider.wantsLayer = true
        divider.layer?.backgroundColor = Palette.divider.cgColor
        divider.translatesAutoresizingMaskIntoConstraints = false
        addSubview(divider)

        // Header bar with "+ New" button
        let header = NSView()
        header.translatesAutoresizingMaskIntoConstraints = false
        addSubview(header)

        let title = NSTextField(labelWithString: "SESSIONS")
        title.font = .systemFont(ofSize: 10, weight: .bold)
        title.textColor = Palette.secondary
        title.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(title)

        let newButton = ActionButton("+ New") { [weak self] in
            self?.onNewSession?()
        }
        newButton.makeQuiet(Palette.primary)
        newButton.font = .systemFont(ofSize: 11, weight: .semibold)
        newButton.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(newButton)

        let headerDivider = NSView()
        headerDivider.wantsLayer = true
        headerDivider.layer?.backgroundColor = Palette.divider.cgColor
        headerDivider.translatesAutoresizingMaskIntoConstraints = false
        addSubview(headerDivider)

        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 4
        stack.edgeInsets = NSEdgeInsets(top: 10, left: 8, bottom: 10, right: 8)
        stack.translatesAutoresizingMaskIntoConstraints = false

        let clip = FlippedClip()
        clip.drawsBackground = false
        scroll.contentView = clip
        scroll.documentView = stack
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        addSubview(scroll)

        NSLayoutConstraint.activate([
            divider.topAnchor.constraint(equalTo: topAnchor),
            divider.bottomAnchor.constraint(equalTo: bottomAnchor),
            divider.trailingAnchor.constraint(equalTo: trailingAnchor),
            divider.widthAnchor.constraint(equalToConstant: 1),

            header.topAnchor.constraint(equalTo: topAnchor),
            header.leadingAnchor.constraint(equalTo: leadingAnchor),
            header.trailingAnchor.constraint(equalTo: divider.leadingAnchor),
            header.heightAnchor.constraint(equalToConstant: 32),

            title.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 10),
            title.centerYAnchor.constraint(equalTo: header.centerYAnchor),

            newButton.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -6),
            newButton.centerYAnchor.constraint(equalTo: header.centerYAnchor),

            headerDivider.topAnchor.constraint(equalTo: header.bottomAnchor),
            headerDivider.leadingAnchor.constraint(equalTo: leadingAnchor),
            headerDivider.trailingAnchor.constraint(equalTo: divider.leadingAnchor),
            headerDivider.heightAnchor.constraint(equalToConstant: 1),

            scroll.topAnchor.constraint(equalTo: headerDivider.bottomAnchor),
            scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: divider.leadingAnchor),

            stack.topAnchor.constraint(equalTo: clip.topAnchor),
            stack.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            stack.widthAnchor.constraint(equalTo: scroll.widthAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func update(sessions: [PtySessionInfo], activeTaskId: String?) {
        let sorted = sessions.sorted { lhs, rhs in
            if lhs.lastActivityAt != rhs.lastActivityAt { return lhs.lastActivityAt > rhs.lastActivityAt }
            return lhs.createdAt > rhs.createdAt
        }
        guard sorted != self.sessions || activeTaskId != self.activeTaskId else { return }
        self.sessions = sorted
        self.activeTaskId = activeTaskId
        rebuild()
    }

    private func rebuild() {
        for v in stack.arrangedSubviews {
            stack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }

        let groups: [(PtySessionState, String)] = [
            (.running, "RUNNING"),
            (.idle, "IDLE"),
            (.exited, "RECENT"),
        ]
        var renderedAny = false
        for (state, heading) in groups {
            let matches = sessions.filter { $0.state == state }
            guard !matches.isEmpty else { continue }
            renderedAny = true

            let header = NSTextField(labelWithString: "\(heading) (\(matches.count))")
            header.font = .systemFont(ofSize: 10, weight: .bold)
            header.textColor = Palette.secondary
            header.translatesAutoresizingMaskIntoConstraints = false
            stack.addArrangedSubview(header)
            stack.setCustomSpacing(4, after: header)

            for session in matches {
                let row = RailRow(
                    session: session,
                    selected: session.taskId == activeTaskId,
                    onClick: { [weak self] in self?.onSelect?(session) },
                    onKill: session.state == .exited ? nil : { [weak self] in self?.onKill?(session.taskId) }
                )
                row.translatesAutoresizingMaskIntoConstraints = false
                stack.addArrangedSubview(row)
                row.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -16).isActive = true
            }
            if let last = stack.arrangedSubviews.last {
                stack.setCustomSpacing(10, after: last)
            }
        }

        if !renderedAny {
            let empty = NSTextField(wrappingLabelWithString: "No sessions yet.")
            empty.font = .systemFont(ofSize: 11.5)
            empty.textColor = Palette.secondary
            stack.addArrangedSubview(empty)
        }
    }

    private static func subtitle(for session: PtySessionInfo) -> String {
        var parts: [String] = []
        if let root = session.repoRoot, !root.isEmpty {
            parts.append(URL(fileURLWithPath: root).lastPathComponent)
        } else if let rawUrl = session.url, let host = URL(string: rawUrl)?.host(), !host.isEmpty {
            parts.append(host)
        } else if !session.cwd.isEmpty {
            parts.append(URL(fileURLWithPath: session.cwd).lastPathComponent)
        }
        if !session.harness.isEmpty {
            parts.append(session.harness)
        }
        return parts.isEmpty ? session.taskId : parts.joined(separator: " · ")
    }

    private final class FlippedClip: NSClipView {
        override var isFlipped: Bool { true }
    }

    private final class RailRow: NSBox {
        private let onClick: () -> Void
        private let onKill: (() -> Void)?
        private let isSelected: Bool
        private var isHovered = false
        private var killButton: NSButton?

        init(
            session: PtySessionInfo,
            selected: Bool,
            onClick: @escaping () -> Void,
            onKill: (() -> Void)?
        ) {
            self.isSelected = selected
            self.onClick = onClick
            self.onKill = onKill
            super.init(frame: .zero)
            boxType = .custom
            cornerRadius = 0
            borderWidth = 1
            contentViewMargins = .zero

            let dot = NSView()
            dot.wantsLayer = true
            dot.layer?.cornerRadius = 3
            switch session.state {
            case .running:
                dot.layer?.backgroundColor = NSColor(srgbRed: 0.34, green: 0.83, blue: 0.39, alpha: 1).cgColor
            case .idle:
                dot.layer?.backgroundColor = NSColor(srgbRed: 0.94, green: 0.71, blue: 0.16, alpha: 1).cgColor
            case .exited:
                dot.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.35).cgColor
            }
            dot.translatesAutoresizingMaskIntoConstraints = false

            let displayTitle = session.title.isEmpty ? session.taskId : session.title
            let title = NSTextField(labelWithString: displayTitle)
            title.font = .systemFont(ofSize: 12, weight: .semibold)
            title.textColor = Palette.primary
            title.lineBreakMode = .byTruncatingTail
            title.translatesAutoresizingMaskIntoConstraints = false

            let sub = NSTextField(labelWithString: SessionRailView.subtitle(for: session))
            sub.font = .systemFont(ofSize: 11, weight: .regular)
            sub.textColor = Palette.secondary
            sub.lineBreakMode = .byTruncatingTail
            sub.translatesAutoresizingMaskIntoConstraints = false

            contentView?.addSubview(dot)
            contentView?.addSubview(title)
            contentView?.addSubview(sub)

            var trailingAnchorForText = trailingAnchor
            var trailingConstant: CGFloat = -8

            if onKill != nil {
                let btn = NSButton(title: "×", target: self, action: #selector(handleKill))
                btn.isBordered = false
                btn.font = .systemFont(ofSize: 13, weight: .medium)
                btn.contentTintColor = Palette.secondary
                btn.toolTip = "Kill session"
                btn.translatesAutoresizingMaskIntoConstraints = false
                contentView?.addSubview(btn)
                NSLayoutConstraint.activate([
                    btn.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -4),
                    btn.centerYAnchor.constraint(equalTo: centerYAnchor),
                    btn.widthAnchor.constraint(equalToConstant: 20),
                    btn.heightAnchor.constraint(equalToConstant: 20),
                ])
                killButton = btn
                trailingAnchorForText = btn.leadingAnchor
                trailingConstant = -2
            }

            NSLayoutConstraint.activate([
                heightAnchor.constraint(equalToConstant: 44),
                dot.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
                dot.topAnchor.constraint(equalTo: topAnchor, constant: 12),
                dot.widthAnchor.constraint(equalToConstant: 6),
                dot.heightAnchor.constraint(equalToConstant: 6),

                title.leadingAnchor.constraint(equalTo: dot.trailingAnchor, constant: 7),
                title.trailingAnchor.constraint(equalTo: trailingAnchorForText, constant: trailingConstant),
                title.topAnchor.constraint(equalTo: topAnchor, constant: 6),

                sub.leadingAnchor.constraint(equalTo: title.leadingAnchor),
                sub.trailingAnchor.constraint(equalTo: trailingAnchorForText, constant: trailingConstant),
                sub.topAnchor.constraint(equalTo: title.bottomAnchor, constant: 2),
            ])
            updateColors()
        }

        required init?(coder: NSCoder) { fatalError("not used") }

        @objc private func handleKill() {
            onKill?()
        }

        private func updateColors() {
            if isSelected {
                fillColor = NSColor.white.withAlphaComponent(0.14)
                borderColor = NSColor.white.withAlphaComponent(0.35)
            } else if isHovered {
                fillColor = NSColor.white.withAlphaComponent(0.08)
                borderColor = NSColor.white.withAlphaComponent(0.16)
            } else {
                fillColor = NSColor.white.withAlphaComponent(0.03)
                borderColor = NSColor.white.withAlphaComponent(0.08)
            }
            killButton?.alphaValue = (isHovered || isSelected) ? 0.9 : 0.4
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            for area in trackingAreas { removeTrackingArea(area) }
            addTrackingArea(NSTrackingArea(
                rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }

        override func mouseEntered(with event: NSEvent) {
            isHovered = true
            updateColors()
        }

        override func mouseExited(with event: NSEvent) {
            isHovered = false
            updateColors()
        }

        override func mouseDown(with event: NSEvent) { onClick() }

        override func hitTest(_ point: NSPoint) -> NSView? {
            if let killButton {
                let local = convert(point, from: superview)
                if killButton.frame.contains(local) {
                    return killButton
                }
            }
            return super.hitTest(point) == nil ? nil : self
        }
    }
}
