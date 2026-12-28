import AppKit
@preconcurrency import UserNotifications

/// Local notifications bound to an exact (taskId, runId, returnUrl). No-op outside an `.app` bundle.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    private static let category = "clip.task"
    private static let returnAction = "clip.return"
    private static let deliveredKey = "deliveredNotifications"

    var onOpen: (_ task: TaskReference, _ notificationId: String?) -> Void = { _, _ in }

    private let center: UNUserNotificationCenter?
    private var delivered: [String]
    private var deliveredSet: Set<String>

    override init() {
        let bundled = Bundle.main.bundleIdentifier != nil && Bundle.main.bundleURL.pathExtension == "app"
        center = bundled ? UNUserNotificationCenter.current() : nil
        delivered = UserDefaults.standard.stringArray(forKey: Self.deliveredKey) ?? []
        deliveredSet = Set(delivered)
        super.init()
        guard let center else { return }
        center.delegate = self
        let back = UNNotificationAction(identifier: Self.returnAction, title: "Return to Source", options: [])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.category, actions: [back], intentIdentifiers: [], options: [])
        ])
        center.requestAuthorization(options: [.alert, .sound]) { @Sendable _, error in
            if let error {
                FileHandle.standardError.write(Data("clip: notification authorization: \(error)\n".utf8))
            }
        }
    }

    /// Posts each daemon notification once, across restarts.
    func deliver(_ notification: ClipNotification) {
        guard center != nil, !notification.read, !notification.acted,
              deliveredSet.insert(notification.id).inserted
        else { return }
        delivered.append(notification.id)
        if delivered.count > 500 {
            for id in delivered.prefix(delivered.count - 500) { deliveredSet.remove(id) }
            delivered.removeFirst(delivered.count - 500)
        }
        UserDefaults.standard.set(delivered, forKey: Self.deliveredKey)

        var info = ["taskId": notification.taskId, "notificationId": notification.id]
        info["runId"] = notification.runId
        info["returnUrl"] = notification.returnUrl
        post(identifier: notification.id, title: notification.title, body: notification.body, info: info)
    }

    /// A prompt that failed to send while the panel was closed.
    func deliverFailure(message: String, taskId: String) {
        post(
            identifier: UUID().uuidString, title: "Your prompt wasn't sent", body: message,
            info: ["taskId": taskId])
    }

    /// A conversation that waits, finished or failed. A later one for it replaces the earlier.
    func deliverConversation(conversationId: String, taskId: String, title: String, body: String) {
        post(
            identifier: Self.identifier(conversationId), title: title, body: body,
            info: ["taskId": taskId, "conversationId": conversationId])
    }

    func withdrawConversations(_ conversationIds: [String]) {
        let identifiers = conversationIds.map(Self.identifier)
        center?.removePendingNotificationRequests(withIdentifiers: identifiers)
        center?.removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    private static func identifier(_ conversationId: String) -> String { "conversation.\(conversationId)" }

    /// Posts a notification when a background PTY session changes lifecycle activity.
    func deliverPtyActivity(
        taskId: String,
        title: String?,
        url: String?,
        activity: PtyActivity
    ) {
        let body: String
        switch activity {
        case .finished:
            body = "Finished, ready for you"
        case .permission:
            body = "Needs your approval"
        case .question:
            body = "Has a question for you"
        case .failed:
            body = "Stopped with an error"
        case .interrupted, .working:
            return
        }
        postPty(taskId: taskId, title: title, url: url, body: body)
    }

    /// Posts a notification when a background PTY session exits.
    func deliverPtyExit(
        taskId: String,
        title: String?,
        url: String?,
        exitCode: Int?
    ) {
        let body: String
        if let exitCode, exitCode != 0 {
            body = "Session exited (code \(exitCode))"
        } else {
            body = "Session completed"
        }
        postPty(taskId: taskId, title: title, url: url, body: body)
    }

    private func postPty(taskId: String, title: String?, url: String?, body: String) {
        let heading = (title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? "Clip session"
        var info: [String: String] = ["taskId": taskId]
        if let url, !url.isEmpty { info["returnUrl"] = url }
        post(
            identifier: "pty.\(taskId).\(Int(Date().timeIntervalSince1970 * 1000))",
            title: heading,
            body: body,
            info: info)
    }

    private func post(identifier: String, title: String, body: String, info: [String: String]) {
        guard let center else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = info
        if info["returnUrl"] != nil { content.categoryIdentifier = Self.category }
        center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let action = response.actionIdentifier
        let taskId = info["taskId"] as? String
        let runId = info["runId"] as? String
        let returnUrl = info["returnUrl"] as? String
        let notificationId = info["notificationId"] as? String
        let conversationId = info["conversationId"] as? String
        completionHandler()
        guard let taskId, action != UNNotificationDismissActionIdentifier else { return }
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                if action == Self.returnAction {
                    if let url = ReturnLink.url(returnUrl) { NSWorkspace.shared.open(url) }
                } else {
                    let task = TaskReference(
                        taskId: taskId, runId: runId, returnUrl: returnUrl, conversationId: conversationId)
                    self?.onOpen(task, notificationId)
                }
            }
        }
    }
}
