import AppKit

/// State for one opening of the window. Replies are only applied to the invocation that asked.
@MainActor
final class Invocation {
    let id = UUID().uuidString.lowercased()
    let appName: String
    let bundleId: String?
    /// Set when opened for one specific task (menu bar / notification): nothing is captured.
    let requestedTaskId: String?
    var capture: Capture?
    var result: InvocationResult?
    var task: DurableTask?
    /// Return was pressed before the message could go.
    var queued = false
    var bindingError: String?
    var bindingAttempt = 0

    init(app: NSRunningApplication?, requestedTaskId: String? = nil) {
        appName = app?.localizedName ?? "Scratch"
        bundleId = app?.bundleIdentifier
        self.requestedTaskId = requestedTaskId
    }

    init(appName: String) {
        self.appName = appName
        bundleId = nil
        requestedTaskId = nil
    }
}
