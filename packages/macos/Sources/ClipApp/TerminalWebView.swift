import AppKit
import WebKit

/// Breaks the strong retain cycle between WKUserContentController and its message handler.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?

    init(_ target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// Transparent WKWebView hosting the bundled xterm.js terminal emulator.
@MainActor
final class TerminalWebView: NSView, WKScriptMessageHandler, WKNavigationDelegate {
    var onReady: ((_ cols: Int, _ rows: Int) -> Void)?
    var onInput: ((String) -> Void)?
    var onBinaryInput: ((String) -> Void)?
    var onResize: ((_ cols: Int, _ rows: Int) -> Void)?

    private(set) var currentCols: Int = 80
    private(set) var currentRows: Int = 24
    private(set) var isReady: Bool = false

    private let webView: WKWebView
    private var pendingWrites: [String] = []
    private var pendingFocus = false
    private var writeGeneration = 0

    override init(frame frameRect: NSRect) {
        let controller = WKUserContentController()
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        webView = WKWebView(frame: frameRect, configuration: config)

        super.init(frame: frameRect)

        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor

        let proxy = WeakScriptMessageHandler(self)
        for name in ["ready", "input", "binaryInput", "resize", "copy", "openUrl"] {
            controller.add(proxy, name: name)
        }

        webView.setValue(false, forKey: "drawsBackground")
        webView.wantsLayer = true
        webView.layer?.backgroundColor = NSColor.clear.cgColor
        webView.navigationDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(webView)

        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: topAnchor),
            webView.bottomAnchor.constraint(equalTo: bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: trailingAnchor),
        ])

        loadTerminalPage()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: - Public API

    func write(_ text: String) {
        guard !text.isEmpty else { return }
        guard isReady else {
            pendingWrites.append(text)
            return
        }
        let b64 = Data(text.utf8).base64EncodedString()
        let gen = writeGeneration
        webView.evaluateJavaScript("window.clipTerminal?.writeBase64('\(b64)', \(gen))", completionHandler: nil)
    }

    func paste(_ text: String) {
        guard isReady, !text.isEmpty else { return }
        guard let encoded = try? JSONEncoder().encode(text),
              let jsonLiteral = String(data: encoded, encoding: .utf8)
        else { return }
        webView.evaluateJavaScript("window.clipTerminal?.paste(\(jsonLiteral))", completionHandler: nil)
    }

    /// Pastes only when the harness has enabled bracketed paste; reports whether the page accepted it.
    func pasteBracketed(_ text: String, completion: @escaping @MainActor (Bool) -> Void) {
        guard isReady, !text.isEmpty else {
            completion(false)
            return
        }
        guard let encoded = try? JSONEncoder().encode(text),
              let jsonLiteral = String(data: encoded, encoding: .utf8)
        else {
            completion(false)
            return
        }
        webView.evaluateJavaScript("window.clipTerminal?.pasteBracketed(\(jsonLiteral))") { result, error in
            completion(error == nil && (result as? Bool) == true)
        }
    }

    func reset() {
        writeGeneration += 1
        pendingWrites.removeAll()
        guard isReady else { return }
        webView.evaluateJavaScript("window.clipTerminal?.reset(\(writeGeneration))", completionHandler: nil)
    }

    func focusTerminal() {
        window?.makeFirstResponder(webView)
        guard isReady else {
            pendingFocus = true
            return
        }
        webView.evaluateJavaScript("window.clipTerminal?.focus()", completionHandler: nil)
    }

    func fit() {
        guard isReady else { return }
        webView.evaluateJavaScript("window.clipTerminal?.fit()", completionHandler: nil)
    }

    func copySelection() {
        guard isReady else { return }
        webView.evaluateJavaScript("window.clipTerminal?.copySelection()", completionHandler: nil)
    }

    // MARK: - Loading

    private func loadTerminalPage() {
        guard let htmlURL = Self.resolveTerminalHTML() else { return }
        webView.loadFileURL(htmlURL, allowingReadAccessTo: htmlURL.deletingLastPathComponent())
    }

    private static func resolveTerminalHTML() -> URL? {
        if let bundled = Bundle.main.url(forResource: "terminal", withExtension: "html", subdirectory: "xterm") {
            return bundled
        }
        var dir = Bundle.main.bundleURL.deletingLastPathComponent()
        while dir.path != "/" {
            let candidate = dir.appendingPathComponent("packages/macos/Resources/xterm/terminal.html")
            if FileManager.default.fileExists(atPath: candidate.path) { return candidate }
            let direct = dir.appendingPathComponent("Resources/xterm/terminal.html")
            if FileManager.default.fileExists(atPath: direct.path) { return direct }
            dir.deleteLastPathComponent()
        }
        let cwdCandidate = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
            .appendingPathComponent("packages/macos/Resources/xterm/terminal.html")
        if FileManager.default.fileExists(atPath: cwdCandidate.path) { return cwdCandidate }
        return nil
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        switch message.name {
        case "ready":
            if let (cols, rows) = Self.parseSize(message.body) {
                currentCols = cols
                currentRows = rows
            }
            isReady = true
            if writeGeneration > 0 {
                webView.evaluateJavaScript("window.clipTerminal?.reset(\(writeGeneration))", completionHandler: nil)
            }
            if !pendingWrites.isEmpty {
                let queued = pendingWrites.joined()
                pendingWrites.removeAll()
                write(queued)
            }
            if pendingFocus {
                pendingFocus = false
                focusTerminal()
            }
            onReady?(currentCols, currentRows)

        case "input":
            if let text = message.body as? String {
                onInput?(text)
            }

        case "binaryInput":
            if let b64 = message.body as? String {
                onBinaryInput?(b64)
            }

        case "resize":
            if let (cols, rows) = Self.parseSize(message.body) {
                currentCols = cols
                currentRows = rows
                onResize?(cols, rows)
            }

        case "copy":
            if let text = message.body as? String {
                let pasteboard = NSPasteboard.general
                pasteboard.clearContents()
                pasteboard.setString(text, forType: .string)
            }

        case "openUrl":
            if let raw = message.body as? String,
               let url = URL(string: raw),
               let scheme = url.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                NSWorkspace.shared.open(url)
            }

        default:
            break
        }
    }

    private static func parseSize(_ body: Any) -> (Int, Int)? {
        guard let dict = body as? [String: Any],
              let colsNum = dict["cols"] as? NSNumber,
              let rowsNum = dict["rows"] as? NSNumber
        else { return nil }
        return (max(20, colsNum.intValue), max(5, rowsNum.intValue))
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if url.isFileURL {
            decisionHandler(.allow)
            return
        }
        if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }
}
