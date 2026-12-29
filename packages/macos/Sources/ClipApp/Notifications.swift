import AppKit
@preconcurrency import UserNotifications

/// Local notifications that lead to one task or conversation. No-op outside an `.app` bundle.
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
    }

    /// macOS asks the user the first time only. Not asked at launch: the first need is when work goes
    /// on out of sight. `then` runs once there is an answer.
    func requestPermission(then: @escaping @Sendable () -> Void = {}) {
        center?.requestAuthorization(options: [.alert, .sound]) { @Sendable _, error in
            if let error {
                FileHandle.standardError.write(Data("clip: notification authorization: \(error)\n".utf8))
            }
            then()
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
        info["returnUrl"] = notification.returnUrl
        info["conversationId"] = notification.conversationId
        post(
            identifier: notification.id, title: notification.title, body: notification.body, info: info,
            kind: NotificationRules.daemonKind(notification.kind))
    }

    /// A prompt that failed to send while the window was closed.
    func deliverFailure(message: String, taskId: String) {
        post(
            identifier: UUID().uuidString, title: "Your prompt wasn't sent", body: message,
            info: ["taskId": taskId], kind: .failed)
    }

    /// A conversation that waits, finished or failed. A later one for it replaces the earlier.
    func deliverConversation(
        conversationId: String, taskId: String, title: String, body: String, kind: NotificationKind
    ) {
        post(
            identifier: Self.identifier(conversationId), title: title, body: body,
            info: ["taskId": taskId, "conversationId": conversationId], kind: kind)
    }

    func withdrawConversations(_ conversationIds: [String]) {
        let identifiers = conversationIds.map(Self.identifier)
        center?.removePendingNotificationRequests(withIdentifiers: identifiers)
        center?.removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    private static func identifier(_ conversationId: String) -> String { "conversation.\(conversationId)" }

    private func post(
        identifier: String, title: String, body: String, info: [String: String], kind: NotificationKind
    ) {
        guard let center else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if NotificationRules.playsSound(
            kind, finishSoundEnabled: UserDefaults.standard.bool(forKey: NotificationRules.finishSoundKey)) {
            content.sound = .default
        }
        content.userInfo = info
        if info["returnUrl"] != nil { content.categoryIdentifier = Self.category }
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        // Work started elsewhere, as in the Chrome side panel, can get here before any question.
        requestPermission { center.add(request) }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        var options: UNNotificationPresentationOptions = [.banner, .list]
        if notification.request.content.sound != nil { options.insert(.sound) }
        completionHandler(options)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let action = response.actionIdentifier
        let taskId = info["taskId"] as? String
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
                    self?.onOpen(TaskReference(taskId: taskId, conversationId: conversationId), notificationId)
                }
            }
        }
    }
}
