import AppKit
import UserNotifications

/// Posts a system notification when the menu bar list gains a question or a result.
@MainActor
final class TaskNotifier: NSObject, UNUserNotificationCenterDelegate {
    private static let preference = "desktopTaskNotificationsEnabled"
    private static let identifier = "cv.tasks"
    private let center = UNUserNotificationCenter.current()
    private let openTask: (String, String) -> Void
    private let openLibrary: () -> Void
    private var news = TaskNews()
    private var tag: String?
    // A click can launch the app before the login behind the notification is known.
    private var clicked: [String: String]?

    init(openTask: @escaping (String, String) -> Void, openLibrary: @escaping () -> Void) {
        self.openTask = openTask
        self.openLibrary = openLibrary
        super.init()
        center.delegate = self
    }

    var enabled: Bool { UserDefaults.standard.bool(forKey: Self.preference) }

    /// Returns false when macOS does not allow notifications for the app.
    func setEnabled(_ on: Bool) async -> Bool {
        var allowed = true
        if on { allowed = (try? await center.requestAuthorization(options: [.alert, .sound])) == true }
        else { center.removeAllDeliveredNotifications() }
        UserDefaults.standard.set(on && allowed, forKey: Self.preference)
        return allowed
    }

    func update(_ snapshot: TaskMenuSnapshot, tag: String) {
        if self.tag != nil && self.tag != tag { center.removeAllDeliveredNotifications() }
        self.tag = tag
        routeClick()
        let arrival = news.update(snapshot, tag: tag)
        if snapshot.items.values.allSatisfy(\.isEmpty) {
            center.removeDeliveredNotifications(withIdentifiers: [Self.identifier])
        }
        guard enabled, !NSApp.isActive, let arrival else { return }
        let content = UNMutableNotificationContent()
        content.title = "Convault"
        content.body = arrival.summary
        content.sound = .default
        var info = ["tag": tag]
        if let task = arrival.single {
            info["conversation"] = task.conversationID
            info["work"] = task.workItemID
        }
        content.userInfo = info
        center.add(UNNotificationRequest(identifier: Self.identifier, content: content, trigger: nil)) { _ in }
    }

    private func routeClick() {
        guard let info = clicked, let tag else { return }
        clicked = nil
        if info["tag"] == tag, let conversation = info["conversation"], let work = info["work"] {
            openTask(conversation, work)
        } else {
            openLibrary()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
           let info = response.notification.request.content.userInfo as? [String: String] {
            Task { @MainActor in
                self.clicked = info
                self.routeClick()
            }
        }
        completionHandler()
    }
}
