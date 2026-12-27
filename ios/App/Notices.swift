import Foundation
import CryptoKit

/// A read-only projection of the server's existing personal task inbox.
/// Keep only version fingerprints on disk. A title, question or answer stays in memory.
struct NoticeFeed: Decodable {
    struct Row: Decodable, Identifiable {
        struct Excerpt: Decodable { let message_id: String? }
        let work_item_id, conversation_id, title, status: String
        let conversation_title, updated_at, latest_result_message_id: String?
        let excerpt: Excerpt?
        var id: String { work_item_id }
        var navigable: Bool {
            [work_item_id, conversation_id].allSatisfy {
                !$0.isEmpty && $0.utf8.count <= 80 &&
                $0.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }
            }
        }
        func version(in section: String) -> String {
            let revision = excerpt?.message_id ?? (section == "new_results" || section == "reviews" ? latest_result_message_id : nil)
            let raw = [section, conversation_id, id, status, revision ?? updated_at ?? ""].joined(separator: "|")
            return Data(SHA256.hash(data: Data(raw.utf8))).base64EncodedString()
        }
    }
    struct Group: Decodable, Identifiable {
        let key: String
        let total: Int
        let items: [Row]
        var id: String { key }
        var title: String {
            switch key {
            case "needs_you": "等你回答"
            case "approvals": "等你授权"
            case "stuck": "协作卡住了"
            case "reviews": "等你验收"
            case "additions": "有补充待处理"
            default: "新结果"
            }
        }
    }
    let sections: [Group]
    var visible: [Group] {
        sections.filter { ["needs_you", "approvals", "stuck", "reviews", "additions", "new_results"].contains($0.key) && !$0.items.isEmpty }
    }
    var total: Int { visible.reduce(0) { $0 + min(1_000_000, max(0, $1.total)) } }
    struct Delta {
        var action = 0, failed = 0, result = 0
        var summary: String? {
            let parts = [action > 0 ? "\(action) 项待处理" : nil, failed > 0 ? "\(failed) 项执行失败" : nil,
                         result > 0 ? "\(result) 项有新结果" : nil].compactMap { $0 }
            return parts.isEmpty ? nil : parts.joined(separator: "，")
        }
    }
    func changes(since history: [String]?) -> (Delta, [String]) {
        var known = Set(history ?? [])
        var fresh = [String]()
        var delta = Delta()
        for group in visible {
            for row in group.items where row.navigable {
                let fingerprint = row.version(in: group.key)
                guard known.insert(fingerprint).inserted else { continue }
                fresh.append(fingerprint)
                guard history != nil else { continue } // first load establishes a silent baseline
                if row.status == "failed" { delta.failed += 1 }
                else if group.key == "new_results" { delta.result += 1 }
                else { delta.action += 1 }
            }
        }
        return (delta, Array((fresh + (history ?? [])).prefix(512)))
    }
}

#if os(iOS)
import SwiftUI
import UserNotifications
import BackgroundTasks

@MainActor
final class NoticeCenter: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = NoticeCenter()
    static let refreshID = (TransferStore.group ?? "group.convault.transfers") + ".notices"
    private let notifications = UNUserNotificationCenter.current()
    private let defaults = UserDefaults.standard
    private let storeKey = "CVNoticePreferences.v1"
    enum Destination: String { case tasks, transfers }
    private struct Settings: Codable {
        let tag: String
        var binding = UUID().uuidString
        var tasks = false, transfers = false
        var history: [String]?
        var registered = false
        var pendingRegistration: Bool?
    }
    @Published private var settings: Settings?
    @Published private(set) var feed: NoticeFeed?
    @Published private(set) var issue = ""
    @Published private(set) var loading = false
    @Published private(set) var denied = false
    @Published private(set) var changing = false
    @Published private(set) var remoteIssue = ""
    @Published var pending: Destination?
    private var server: ServerLocation?
    private var registering: String?
    private var tap: (String, Destination)?
    var tasks: Bool { settings?.tasks == true }
    var transfers: Bool { settings?.transfers == true }
    var ready: Bool { settings != nil }
    var count: Int { tasks ? feed?.total ?? 0 : 0 }
    var remote: Bool { settings?.registered == true && environment != nil }
    var needsRemoval: Bool { settings?.registered == true || settings?.pendingRegistration == true }
    private var environment: String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "CVPushEnvironment") as? String,
              ["development", "production"].contains(value) else { return nil }
        return value
    }

    func start() {
        notifications.delegate = self
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshID, using: .main) { task in
            Task { @MainActor in
                let check = Task {
                    let ok = await self.backgroundRefresh()
                    task.setTaskCompleted(success: ok && !Task.isCancelled)
                }
                task.expirationHandler = { check.cancel() }
            }
        }
    }

    /// The Home Screen icon shows the same number as the task tab.
    private func updateBadge() {
        notifications.setBadgeCount(denied ? 0 : count) { _ in }
    }

    private func persist() {
        if let settings, let data = try? JSONEncoder().encode(settings) { defaults.set(data, forKey: storeKey) }
        else { defaults.removeObject(forKey: storeKey) }
    }

    func disconnect() {
        if needsRemoval || registering != nil { UIApplication.shared.unregisterForRemoteNotifications() }
        registering = nil
        server = nil
        settings = nil
        feed = nil
        pending = nil
        tap = nil
        denied = false
        issue = ""
        remoteIssue = ""
        updateBadge()
        notifications.removeAllDeliveredNotifications()
        notifications.removeAllPendingNotificationRequests()
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshID)
        persist()
    }

    func connect(_ location: ServerLocation, tag: String) {
        if settings?.tag != tag {
            let saved = defaults.data(forKey: storeKey).flatMap { try? JSONDecoder().decode(Settings.self, from: $0) }
            if saved != nil && saved?.tag != tag { disconnect() }
            settings = saved?.tag == tag ? saved : Settings(tag: tag)
            feed = nil
            issue = ""
            server = location
            persist()
        }
        routeTap()
    }

    func foreground() async {
        guard let tag = settings?.tag else { return }
        let state = await notifications.notificationSettings()
        guard settings?.tag == tag else { return }
        denied = state.authorizationStatus == .denied
        if (denied || !tasks || environment == nil) && needsRemoval { await unsubscribe() }
        guard settings?.tag == tag, tasks else { return }
        if denied {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshID)
        } else {
            register()
            schedule()
        }
        _ = await refresh()
    }

    func change(_ target: Destination, enabled: Bool) async {
        guard !changing, let tag = settings?.tag else { return }
        changing = true
        defer { changing = false }
        if enabled {
            let allowed = (try? await notifications.requestAuthorization(options: [.alert, .sound, .badge])) == true
            guard settings?.tag == tag else { return }
            denied = !allowed
            guard allowed else { return }
        }
        switch target {
        case .tasks:
            settings?.tasks = enabled
            settings?.history = nil
            persist()
            if enabled {
                register()
                schedule()
                _ = await refresh()
            } else {
                updateBadge()
                BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshID)
                let delivered = await notifications.deliveredNotifications()
                guard settings?.tag == tag else { return }
                let ids = delivered.filter { $0.request.content.threadIdentifier == "cv.tasks" }.map { $0.request.identifier }
                notifications.removeDeliveredNotifications(withIdentifiers: ids)
                await unsubscribe()
            }
        case .transfers:
            settings?.transfers = enabled
            persist()
            if !enabled { notifications.removeDeliveredNotifications(withIdentifiers: ["cv.upload", "cv.issue"]) }
        }
    }

    private func schedule() {
        guard tasks, !denied, !remote else { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.refreshID)
        request.earliestBeginDate = Date().addingTimeInterval(20 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    private func backgroundRefresh() async -> Bool {
        guard let address = defaults.string(forKey: ServerLocation.defaultsKey),
              let location = ServerLocation.mobile(address),
              let data = defaults.data(forKey: storeKey),
              let saved = try? JSONDecoder().decode(Settings.self, from: data), saved.tasks, !(saved.registered && environment != nil) else { return true }
        // Enqueue the next opportunity even if cookies are temporarily unavailable while locked.
        guard settings == nil || settings?.tag == saved.tag else { return false }
        connect(location, tag: saved.tag)
        schedule()
        return await refresh()
    }

    @discardableResult
    func refresh() async -> Bool {
        guard let server, let tag = settings?.tag, !loading else { return false }
        loading = true
        defer { loading = false }
        do {
            let client = try await DesktopSession.current(for: server)
            guard client.cacheTag == tag else { throw DesktopAPIError.sessionChanged }
            let bytes = try await client.data("GET", "/api/work-items/continue")
            let latest = try JSONDecoder().decode(NoticeFeed.self, from: bytes)
            guard settings?.tag == tag, !Task.isCancelled else { return false }
            feed = latest
            issue = ""
            updateBadge()
            if tasks {
                let (delta, history) = latest.changes(since: settings?.history)
                settings?.history = history
                persist()
                if !remote, let text = delta.summary, UIApplication.shared.applicationState == .background {
                    post("cv.tasks", text, .tasks)
                }
            }
            return true
        } catch {
            if settings?.tag == tag && !Task.isCancelled {
                issue = "暂时无法更新任务，请检查连接和登录状态。"
                if case DesktopAPIError.http(401, _) = error { feed = nil }
                if case DesktopAPIError.sessionChanged = error { feed = nil }
                updateBadge()
            }
            return false
        }
    }

    func transferFinished(_ item: TransferJob, tag: String) {
        guard UIApplication.shared.applicationState != .active else { return }
        if settings == nil, let data = defaults.data(forKey: storeKey),
           let saved = try? JSONDecoder().decode(Settings.self, from: data), saved.tag == tag,
           let address = defaults.string(forKey: ServerLocation.defaultsKey), let location = ServerLocation.mobile(address) {
            connect(location, tag: tag)
        }
        guard transfers, settings?.tag == tag else { return }
        if item.state == .attention {
            post("cv.issue", "有上传需要处理，点此查看传输中心。", .transfers)
        } else if item.state == .delivered {
            post("cv.upload", "附件已送达，打开传输中心查看回执。", .transfers)
        }
    }

    private func post(_ id: String, _ text: String, _ target: Destination) {
        guard let binding = settings?.binding, !denied else { return }
        let content = UNMutableNotificationContent()
        content.title = "Convault"
        content.body = text
        content.threadIdentifier = id
        content.userInfo = ["binding": binding, "screen": target.rawValue]
        notifications.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { _ in }
    }

    private func routeTap() {
        guard let (binding, target) = tap, let settings else { return }
        tap = nil
        if binding == settings.binding && (target == .tasks ? tasks : transfers) { pending = target }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let binding = info["binding"] as? String, let raw = info["screen"] as? String,
              let destination = Destination(rawValue: raw) else { completionHandler(); return }
        Task { @MainActor in
            self.tap = (binding, destination)
            self.routeTap()
            completionHandler()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        Task { @MainActor in
            if self.tasks { await self.refresh() }
        }
        completionHandler([])
    }

    // Only signed APNs builds register. The default personal-team build never requests a device token.
    private func register() {
        guard environment != nil, tasks, !denied, registering == nil else { return }
        registering = settings?.tag
        UIApplication.shared.registerForRemoteNotifications()
    }

    func registrationFailed() {
        guard registering != nil else { return }
        registering = nil
        fallback("未能注册远程推送，请检查签名和网络。")
    }

    private func fallback(_ message: String) {
        if remote { settings?.pendingRegistration = true }
        settings?.registered = false
        remoteIssue = message
        persist()
        schedule()
    }

    func registered(_ token: Data) async {
        guard let tag = registering, let server, let environment, let value = settings, value.tag == tag,
              tasks, !denied, let bundle = Bundle.main.bundleIdentifier else { return }
        defer { if registering == tag { registering = nil } }
        do {
            let client = try await DesktopSession.current(for: server)
            guard tag == client.cacheTag, registering == tag, tasks else { return }
            let data = try JSONSerialization.data(withJSONObject: [
                "token": token.map { String(format: "%02x", $0) }.joined(),
                "environment": environment, "topic": bundle, "binding": value.binding
            ])
            // A lost PUT response can still mean the server has an active registration.
            settings?.pendingRegistration = true
            persist()
            _ = try await client.data("PUT", "/api/ios/device", body: data)
            guard settings?.binding == value.binding else { return }
            if !tasks || denied {
                settings?.pendingRegistration = true
                await unsubscribe()
                return
            }
            settings?.pendingRegistration = nil
            settings?.registered = true
            persist()
            remoteIssue = ""
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshID)
        } catch {
            guard settings?.binding == value.binding, tasks, !denied else { return }
            fallback("远程推送尚未连接，请检查服务器配置。")
        }
    }

    func unsubscribe() async {
        if registering != nil || needsRemoval { UIApplication.shared.unregisterForRemoteNotifications() }
        registering = nil
        guard let server, let tag = settings?.tag, needsRemoval else { return }
        do {
            let client = try await DesktopSession.current(for: server)
            guard client.cacheTag == tag else { return }
            _ = try await client.data("DELETE", "/api/ios/device")
            guard tag == settings?.tag else { return }
            settings?.registered = false
            settings?.pendingRegistration = nil
            remoteIssue = ""
            persist()
        } catch {
            if settings?.tag == tag { remoteIssue = "本机已停止接收，服务器解绑待重试。" }
        }
    }
}
#endif

#if os(iOS)
struct NoticeView: View {
    @ObservedObject var notices: NoticeCenter
    var open: (String, String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @ViewState private var options = false
    var body: some View {
        NavigationStack {
            List {
                if !notices.issue.isEmpty {
                    Section {
                        Text(notices.issue).foregroundStyle(.secondary)
                        Button("重新读取") { Task { await notices.refresh() } }
                    }
                }
                if let feed = notices.feed {
                    if feed.visible.isEmpty && notices.issue.isEmpty {
                        ContentUnavailableView("暂时没有新提醒", systemImage: "checkmark.circle",
                                               description: Text("待处理的任务和新结果会显示在这里。"))
                    }
                    ForEach(feed.visible) { group in
                        Section {
                            ForEach(group.items.filter(\.navigable)) { row in
                                Button {
                                    open(row.conversation_id, row.id)
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: row.status == "failed" ? "exclamationmark.circle" :
                                                group.key == "new_results" ? "checkmark.circle" : "bubble.left")
                                            .foregroundStyle(row.status == "failed" ? Color.red : Color.vaultAccent)
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text(row.title).font(.headline).foregroundStyle(Color.primary)
                                                .lineLimit(4).fixedSize(horizontal: false, vertical: true)
                                            if row.status == "failed" { Text("执行失败").font(.caption.bold()).foregroundStyle(.red) }
                                            Text(row.conversation_title ?? "打开任务").font(.subheadline)
                                                .foregroundStyle(Color.secondary).lineLimit(2)
                                                .fixedSize(horizontal: false, vertical: true)
                                        }.frame(maxWidth: .infinity, alignment: .leading)
                                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                                    }.frame(minHeight: 52).contentShape(Rectangle())
                                }.buttonStyle(.plain)
                            }
                        } header: { Text("\(group.title) · \(group.total)") }
                        footer: {
                            if group.total > group.items.count { Text("仅显示最近 \(group.items.count) 项，更多内容请到工作空间的「任务」查看。") }
                        }
                    }
                } else if notices.loading {
                    HStack { ProgressView(); Text("正在读取任务…") }
                }
                Section {
                    Button { options = true } label: {
                        HStack {
                            Label("通知设置", systemImage: "bell").foregroundStyle(Color.primary)
                            Spacer()
                            Text(notices.denied ? "系统已关闭" : notices.tasks || notices.transfers ? "已开启" : "未开启")
                                .font(.subheadline).foregroundStyle(Color.secondary)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                        }.frame(minHeight: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                } footer: { Text("仅显示个人空间。点开任务查看详情，刷新列表不会标记已读。") }
            }
            .navigationTitle("提醒")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await notices.refresh() }
            .task { await notices.refresh() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("通知设置", systemImage: "gearshape") { options = true }
                }
            }
            .navigationDestination(isPresented: $options) { preferences }
        }
    }

    private func toggle(_ label: String, _ target: NoticeCenter.Destination) -> some View {
        Toggle(label, isOn: Binding(get: { target == .tasks ? notices.tasks : notices.transfers },
                                   set: { value in Task { await notices.change(target, enabled: value) } }))
            .disabled(notices.changing || !notices.ready)
    }

    private var preferences: some View {
        List {
            Section {
                toggle("任务和新结果", .tasks)
                toggle("后台送达和上传异常", .transfers)
            } footer: { Text("通知不显示会话名、文件名和正文。首次开启不会补发旧任务。") }
            if notices.denied {
                Section {
                    Text("系统通知已关闭。可以继续在 App 内查看提醒。")
                    Button("打开通知设置") {
                        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                    }
                }
            }
            Section {
                if notices.remote && notices.tasks && !notices.denied {
                    Label("远程推送已登记", systemImage: "bell.badge")
                } else {
                    Label("本机提醒", systemImage: "bell")
                    Text("任务在打开应用或系统安排后台刷新时更新，锁屏提醒可能延迟。").foregroundStyle(.secondary)
                }
                if !notices.remoteIssue.isEmpty { Text(notices.remoteIssue).foregroundStyle(.secondary) }
                if notices.needsRemoval && (!notices.tasks || notices.denied) {
                    Button("重试解绑") { Task { await notices.unsubscribe() } }
                }
            } header: { Text("当前方式") }
        }
        .navigationTitle("通知设置")
        .navigationBarTitleDisplayMode(.inline)
    }
}
#endif
