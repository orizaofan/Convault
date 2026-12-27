import AppKit

/// The server classifies unread results (including failed deliveries) and unanswered questions.
struct TaskMenuSnapshot: Equatable {
    struct Item: Decodable, Equatable {
        let workItemID: String
        let conversationID: String
        let title: String
        let conversationTitle: String?
        let excerpt: Excerpt?
        let resultMessageID: String?

        struct Excerpt: Decodable, Equatable {
            let text: String
            let messageID: String?
            enum CodingKeys: String, CodingKey { case text, messageID = "message_id" }
        }
        enum CodingKeys: String, CodingKey {
            case workItemID = "work_item_id", conversationID = "conversation_id"
            case title, conversationTitle = "conversation_title", excerpt
            case resultMessageID = "latest_result_message_id"
        }
    }

    enum Group: String, CaseIterable {
        case questions = "needs_you"
        case stuck
        case results = "new_results"

        var title: String {
            switch self {
            case .questions: "等你回答"
            case .stuck: "协作卡住了"
            case .results: "新结果"
            }
        }
    }

    let items: [Group: [Item]]

    init(_ data: Data) throws {
        struct Payload: Decodable {
            struct Section: Decodable { let key: String; let items: [Item] }
            let sections: [Section]
        }
        let sections = try JSONDecoder().decode(Payload.self, from: data).sections
        var grouped: [Group: [Item]] = [:]
        var seen = Set<String>()
        for group in Group.allCases {
            guard let section = sections.first(where: { $0.key == group.rawValue }) else {
                if group == .stuck { continue } // servers before this section
                throw CocoaError(.coderReadCorrupt)
            }
            grouped[group] = section.items.filter { seen.insert($0.workItemID).inserted }
        }
        items = grouped
    }

    func contains(_ group: Group, conversationID: String, workID: String) -> Bool {
        items[group]?.contains { $0.workItemID == workID && $0.conversationID == conversationID } == true
    }
}

/// Finds questions and results that arrived after the first list of a login.
struct TaskNews {
    struct Arrival: Equatable {
        let questions: [TaskMenuSnapshot.Item]
        let results: [TaskMenuSnapshot.Item]

        /// Titles can quote a private request, and notifications can show on a locked screen.
        var summary: String {
            [questions.isEmpty ? nil : "\(questions.count) 项任务等你回答",
             results.isEmpty ? nil : "\(results.count) 项任务有新结果"].compactMap { $0 }.joined(separator: "，")
        }
        /// One arrival opens that task. Several open the workspace.
        var single: TaskMenuSnapshot.Item? {
            let all = questions + results
            return all.count == 1 ? all[0] : nil
        }
    }

    private var tag: String?
    private var known = Set<String>()

    mutating func update(_ snapshot: TaskMenuSnapshot, tag: String) -> Arrival? {
        let first = self.tag != tag
        if first { known = [] }
        self.tag = tag
        var fresh: [TaskMenuSnapshot.Group: [TaskMenuSnapshot.Item]] = [:]
        for group in TaskMenuSnapshot.Group.allCases {
            for item in snapshot.items[group] ?? [] {
                let version = item.excerpt?.messageID ?? item.resultMessageID ?? ""
                let key = [group.rawValue, item.conversationID, item.workItemID, version].joined(separator: "|")
                if known.insert(key).inserted { fresh[group, default: []].append(item) }
            }
        }
        guard !first, !fresh.isEmpty else { return nil }
        return Arrival(questions: fresh[.questions] ?? [], results: fresh[.results] ?? [])
    }
}

@MainActor
final class TaskMenu: NSObject, NSMenuDelegate {
    private struct Selection {
        let generation: Int
        let group: TaskMenuSnapshot.Group
        let item: TaskMenuSnapshot.Item
    }

    private let statusItem: NSStatusItem
    private let server: () -> ServerLocation
    private let openTask: (String, String) -> Void
    private let login: () -> Void
    private let updated: (TaskMenuSnapshot, String) -> Void
    private let feedback = NSMenuItem()
    private var groupItems: [TaskMenuSnapshot.Group: NSMenuItem] = [:]
    private var timer: Timer?
    private var request: Task<Void, Never>?
    private var session: DesktopSession?
    private var snapshot: TaskMenuSnapshot?
    private var selection: Selection?
    private var generation = 0
    private var active = true

    init(menu: NSMenu, statusItem: NSStatusItem, server: @escaping () -> ServerLocation,
         login: @escaping () -> Void, updated: @escaping (TaskMenuSnapshot, String) -> Void,
         openTask: @escaping (String, String) -> Void) {
        self.statusItem = statusItem
        self.server = server
        self.login = login
        self.updated = updated
        self.openTask = openTask
        super.init()
        menu.addItem(feedback)
        for group in TaskMenuSnapshot.Group.allCases {
            let item = NSMenuItem(title: group.title, action: nil, keyEquivalent: "")
            groupItems[group] = item
            menu.addItem(item)
        }
        menu.delegate = self
        reset()
        let poll = Timer(timeInterval: 120, target: self, selector: #selector(refresh), userInfo: nil, repeats: true)
        poll.tolerance = 20
        timer = poll
        RunLoop.main.add(poll, forMode: .common)
    }

    func menuWillOpen(_ menu: NSMenu) { refresh() }

    func reset() {
        guard active else { return }
        generation += 1
        request?.cancel()
        request = nil
        session = nil
        selection = nil
        clearRows("正在读取待办…")
        refresh()
    }

    func invalidate() {
        active = false
        generation += 1
        request?.cancel()
        request = nil
        timer?.invalidate()
        timer = nil
        session = nil
        selection = nil
    }

    @objc private func refresh() {
        guard active, request == nil else { return }
        let started = generation
        let location = server()
        request = Task { [weak self] in
            guard let self else { return }
            do {
                let auth: DesktopSession
                if let cached = self.session { auth = cached }
                else { auth = try await DesktopSession.current(for: location) }
                let data = try await auth.data("GET", "/api/work-items/continue")
                let latest = try TaskMenuSnapshot(data)
                try await auth.confirmCurrent()
                guard started == self.generation, location == self.server(), !Task.isCancelled else { return }
                self.request = nil
                self.session = auth
                self.apply(latest)
                self.updated(latest, auth.cacheTag)
                if let next = self.selection {
                    self.selection = nil
                    if next.generation == started &&
                        latest.contains(next.group, conversationID: next.item.conversationID, workID: next.item.workItemID) {
                        self.openTask(next.item.conversationID, next.item.workItemID)
                    } else {
                        NSSound.beep()
                    }
                }
            } catch {
                guard started == self.generation, location == self.server(), !Task.isCancelled else { return }
                self.request = nil
                self.session = nil
                self.selection = nil
                switch error {
                case DesktopAPIError.http(401, _):
                    self.clearRows("登录 Convault 查看待办…", action: #selector(self.openLogin))
                case DesktopAPIError.sessionChanged:
                    self.clearRows("登录状态已变化，点此刷新待办", action: #selector(self.refresh))
                default:
                    self.clearRows("待办读取失败，点此重试", action: #selector(self.refresh))
                }
            }
        }
    }

    @objc private func openLogin() { login() }

    @objc private func selectTask(_ sender: NSMenuItem) {
        guard let selected = sender.representedObject as? Selection, selected.generation == generation,
              snapshot?.contains(selected.group, conversationID: selected.item.conversationID,
                                 workID: selected.item.workItemID) == true else { return }
        // Reuse an in-flight refresh so opening the menu and clicking a task only need one read.
        selection = selected
        refresh()
    }

    private func clearRows(_ message: String, action: Selector? = nil) {
        snapshot = nil
        for item in groupItems.values {
            item.submenu?.removeAllItems()
            item.submenu = nil
            item.isHidden = true
        }
        feedback.isHidden = false
        feedback.title = message
        feedback.action = action
        feedback.target = self
        feedback.isEnabled = action != nil
        updateButton(count: 0, description: message)
    }

    private func apply(_ latest: TaskMenuSnapshot) {
        guard snapshot != latest else { return }
        snapshot = latest
        var total = 0
        var summary: [String] = []
        for group in TaskMenuSnapshot.Group.allCases {
            guard let container = groupItems[group], let entries = latest.items[group] else { continue }
            container.isHidden = entries.isEmpty
            container.submenu = nil
            guard !entries.isEmpty else { continue }
            total += entries.count
            container.title = "\(group.title)（\(entries.count)）"
            summary.append(container.title)
            let submenu = NSMenu(title: group.title)
            for entry in entries {
                var label = entry.title
                if let detail = entry.excerpt?.text, !detail.isEmpty { label += " · " + detail }
                let line = label.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
                let title = line.count > 54 ? String(line.prefix(53)) + "…" : line
                let row = submenu.addItem(withTitle: title, action: #selector(selectTask(_:)), keyEquivalent: "")
                row.toolTip = [entry.conversationTitle, label].compactMap { $0 }.joined(separator: "\n")
                row.representedObject = Selection(generation: generation, group: group, item: entry)
                row.target = self
            }
            container.submenu = submenu
        }
        feedback.title = "暂无待回答任务或新结果"
        feedback.action = nil
        feedback.isEnabled = false
        feedback.isHidden = total > 0
        updateButton(count: total, description: total > 0 ? summary.joined(separator: "，") : feedback.title)
    }

    private func updateButton(count: Int, description: String) {
        let button = statusItem.button
        button?.title = count == 0 ? "" : " \(count)"
        NSApp.dockTile.badgeLabel = count == 0 ? nil : String(count)
        button?.toolTip = "Convault · " + description
        button?.setAccessibilityLabel("Convault，" + description)
    }
}
