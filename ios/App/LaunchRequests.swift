#if os(iOS)
import AppIntents
import SwiftUI
import UIKit

/// Something asked for from outside the app: Siri, Shortcuts, Spotlight, the Action button or the
/// Home Screen icon. It waits here until the workspace is signed in and no other sheet is open.
@MainActor
final class LaunchRequests: ObservableObject {
    enum Request: Equatable {
        case capture, tasks, search(String)

        init?(shortcut type: String) {
            switch type {
            case "capture": self = .capture
            case "tasks": self = .tasks
            case "search": self = .search("")
            default: return nil
            }
        }
    }
    static let shared = LaunchRequests()
    @Published var pending: Request?

    func accept(_ item: UIApplicationShortcutItem) -> Bool {
        guard let request = Request(shortcut: item.type) else { return false }
        pending = request
        return true
    }
}

final class QuickActionScene: NSObject, UIWindowSceneDelegate {
    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        completionHandler(LaunchRequests.shared.accept(shortcutItem))
    }
}

struct CaptureIntent: AppIntent {
    static let title: LocalizedStringResource = "收集到 Convault"
    static let description: IntentDescription? = IntentDescription("打开收集页，存入照片、视频、文件或文字。")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        LaunchRequests.shared.pending = .capture
        return .result()
    }
}

struct SearchIntent: AppIntent {
    static let title: LocalizedStringResource = "搜索 Convault"
    static let description: IntentDescription? = IntentDescription("在个人空间中搜索消息、文件和会话。")
    static let openAppWhenRun = true

    @Parameter(title: "关键词") var text: String?

    @MainActor
    func perform() async throws -> some IntentResult {
        // The server accepts at most 200 characters.
        let query = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        LaunchRequests.shared.pending = .search(String(query.unicodeScalars.prefix(200)))
        return .result()
    }
}

struct TasksIntent: AppIntent {
    static let title: LocalizedStringResource = "查看 Convault 待办"
    static let description: IntentDescription? = IntentDescription("打开等你回答、验收的任务和新结果。")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        LaunchRequests.shared.pending = .tasks
        return .result()
    }
}

struct ConvaultShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: CaptureIntent(), phrases: ["收集到\(.applicationName)", "用\(.applicationName)收集"],
                    shortTitle: "收集", systemImageName: "tray.and.arrow.down")
        AppShortcut(intent: SearchIntent(), phrases: ["搜索\(.applicationName)", "用\(.applicationName)搜索"],
                    shortTitle: "搜索", systemImageName: "magnifyingglass")
        AppShortcut(intent: TasksIntent(), phrases: ["查看\(.applicationName)待办", "打开\(.applicationName)任务"],
                    shortTitle: "待办", systemImageName: "checklist")
    }
}
#endif
