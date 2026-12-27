import Foundation
import CryptoKit

/// Only metadata from the personal list. Never persist message previews, drafts or page HTML.
struct RecentPage: Codable, Equatable, Sendable {
    struct Row: Codable, Equatable, Identifiable, Sendable {
        let id, title: String
        let locked: Bool
        let messages, files: Int?

        static func validID(_ id: String) -> Bool {
            id.hasPrefix("conv_") && id.utf8.count > 5 && id.utf8.count <= 96 &&
            id.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) ||
                                 (97...122).contains($0) || $0 == 45 || $0 == 95 }
        }
        var valid: Bool {
            Self.validID(id) &&
            !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && title.utf8.count <= 1200 &&
            (messages ?? 0) >= 0 && (files ?? 0) >= 0
        }
    }

    static let lifetime: TimeInterval = 24 * 3600
    let saved: Date
    let rows: [Row]
    // Never renew this timestamp on a cache hit, even if messages have changed.
    var entryValidatedAt: Date? = nil

    func reusableEntry(at now: Date) -> Date? {
        guard let date = slowEntryFallback(at: now), now.timeIntervalSince(date) < 300 else { return nil }
        return date
    }

    // If a new navigation has still received no headers, allow a single
    // cache-only fallback. A live account check is still required by the SPA.
    func slowEntryFallback(at now: Date) -> Date? {
        guard usable(at: now), let entryValidatedAt, entryValidatedAt <= now,
              now.timeIntervalSince(entryValidatedAt) < 3600 else { return nil }
        return entryValidatedAt
    }

    static func staticEntry(_ response: HTTPURLResponse, expected: URL) -> Bool {
        guard response.url == expected, response.statusCode == 200, response.mimeType == "text/html",
              response.value(forHTTPHeaderField: "Set-Cookie") == nil else { return false }
        let policy = response.value(forHTTPHeaderField: "Cache-Control")?.lowercased() ?? ""
        let vary = response.value(forHTTPHeaderField: "Vary")?.lowercased() ?? ""
        let csp = response.value(forHTTPHeaderField: "Content-Security-Policy") ?? ""
        return !["no-store", "private", "must-revalidate"].contains(where: policy.contains)
            && !["*", "cookie", "authorization"].contains(where: vary.contains)
            && csp.contains("script-src 'self'") && csp.contains("base-uri 'none'")
    }

    var valid: Bool {
        rows.count <= 40 && rows.allSatisfy(\.valid) && Set(rows.map(\.id)).count == rows.count
    }
    func usable(at now: Date) -> Bool {
        valid && !rows.isEmpty && saved <= now && now.timeIntervalSince(saved) < Self.lifetime
    }
}

/// The web app owns reconciliation. Replace a whole bounded snapshot so edits
/// and deletions cannot be resurrected by appending a newer page.
struct RecentThread: Codable, Equatable, Identifiable, Sendable {
    struct Line: Codable, Equatable, Identifiable, Sendable {
        let id: Int
        let incoming: Bool
        let sender: String
        let text: String
        let clipped: Bool
    }

    let id: String
    let saved: Date
    let lines: [Line]
    var valid: Bool {
        guard RecentPage.Row.validID(id), lines.count <= 30 else { return false }
        var previous = 0
        for line in lines {
            guard line.id > previous, line.sender.utf8.count <= 320,
                  line.text.utf8.count <= 8192 else { return false }
            previous = line.id
        }
        return true
    }
    func usable(at now: Date) -> Bool {
        valid && !lines.isEmpty && saved <= now && now.timeIntervalSince(saved) < RecentPage.lifetime
    }
}

/// A short-lived, read-only view of the last unfiltered personal task list.
struct RecentTasks: Codable, Equatable, Sendable {
    struct Row: Codable, Equatable, Sendable {
        let title, status: String
    }
    let saved: Date
    let rows: [Row]
    static let lifetime: TimeInterval = 3600

    var valid: Bool {
        rows.count <= 20 && rows.allSatisfy {
            !$0.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                $0.title.utf16.count <= 512 && $0.status.utf16.count <= 80
        }
    }
    func usable(at now: Date) -> Bool {
        valid && !rows.isEmpty && saved <= now && now.timeIntervalSince(saved) < Self.lifetime
    }
}

/// Personal tasks only. Never save HTML, files, tool traces, actions or the reply editor.
struct RecentTaskDetail: Codable, Equatable, Sendable {
    let conversation, id, title: String
    let question, result, instruction: String
    let saved: Date
    static let lifetime: TimeInterval = 3600

    static func validID(_ id: String) -> Bool {
        guard id.hasPrefix("wi_"), id.utf8.count <= 93 else { return false }
        return RecentPage.Row.validID("conv_" + id.dropFirst(3))
    }
    var valid: Bool {
        RecentPage.Row.validID(conversation) && Self.validID(id) &&
        !title.isEmpty && title.utf16.count <= 512 &&
        [question, result, instruction].allSatisfy { $0.utf16.count <= 4096 } &&
        !(question.isEmpty && result.isEmpty && instruction.isEmpty)
    }
    func usable(at now: Date) -> Bool {
        valid && saved <= now && now.timeIntervalSince(saved) < Self.lifetime
    }
}

/// Serial access prevents a queued write from racing a logout or a later edit.
final class RecentStorage: @unchecked Sendable {
    private let queue = DispatchQueue(label: "Convault.RecentStorage", qos: .userInitiated)
    private let file: URL
    static let shared = RecentStorage(directory: URL.cachesDirectory)

    init(directory: URL) {
        file = directory.appendingPathComponent("convault-personal-v1.bin")
    }

    static func key(origin: URL, cookie: String) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(cookie.utf8)),
                               salt: Data(origin.absoluteString.utf8),
                               info: Data("Convault.personalList.v1".utf8), outputByteCount: 32)
    }

    private var taskFile: URL {
        file.deletingLastPathComponent().appendingPathComponent("convault-tasks-v1.bin")
    }

    func saveTasks(_ page: RecentTasks, key: SymmetricKey) {
        queue.async { [taskFile, details] in
            if page.rows.isEmpty { try? FileManager.default.removeItem(at: details) }
            guard page.valid, !page.rows.isEmpty,
                  let json = try? JSONEncoder().encode(page),
                  let sealed = try? AES.GCM.seal(json, using: key, authenticating: Data("tasks.v1".utf8)).combined,
                  (try? Self.write(sealed, to: taskFile)) != nil else {
                try? FileManager.default.removeItem(at: taskFile)
                return
            }
        }
    }

    func readTasks(key: SymmetricKey, now: Date = Date()) async -> RecentTasks? {
        await withCheckedContinuation { continuation in
            queue.async { [taskFile] in
                guard let data = try? Data(contentsOf: taskFile), data.count <= 96 * 1024,
                      let box = try? AES.GCM.SealedBox(combined: data),
                      let json = try? AES.GCM.open(box, using: key, authenticating: Data("tasks.v1".utf8)),
                      let page = try? JSONDecoder().decode(RecentTasks.self, from: json),
                      page.usable(at: now) else {
                    try? FileManager.default.removeItem(at: taskFile)
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: page)
            }
        }
    }

    func clear() {
        queue.async { [file, threads, taskFile, details] in
            try? FileManager.default.removeItem(at: details)
            try? FileManager.default.removeItem(at: taskFile)
            try? FileManager.default.removeItem(at: file)
            try? FileManager.default.removeItem(at: threads)
        }
    }

    func save(_ page: RecentPage, key: SymmetricKey) {
        guard page.valid, !page.rows.isEmpty else { clear(); return }
        queue.async { [file, threads] in
            do {
                let encoded = try JSONEncoder().encode(page)
                guard let box = try AES.GCM.seal(encoded, using: key).combined else { return }
                try Self.write(box, to: file)
                if FileManager.default.fileExists(atPath: threads.path) {
                    Self.prune(threads, keeping: Set(page.rows.map { Self.slot($0.id, key: key) }))
                }
            } catch { try? FileManager.default.removeItem(at: file) }
        }
    }

    private var threads: URL {
        file.deletingLastPathComponent().appendingPathComponent("convault-history-v1", isDirectory: true)
    }

    // The filename contains neither a user name nor a conversation ID. Bind the
    // encrypted payload to its slot so an old file cannot open in another chat.
    private static func slot(_ id: String, key: SymmetricKey) -> String {
        HMAC<SHA256>.authenticationCode(for: Data(("chat/" + id).utf8), using: key)
            .map { String(format: "%02x", $0) }.joined()
    }

    private static func prune(_ directory: URL, keeping allowed: Set<String>? = nil,
                              limit: Int = 8, lifetime: TimeInterval = RecentPage.lifetime) {
        let manager = FileManager.default
        let key = URLResourceKey.contentModificationDateKey
        guard let files = try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: [key]) else { return }
        let cutoff = Date().addingTimeInterval(-lifetime)
        let sorted = files.map { item in
            (item, (try? item.resourceValues(forKeys: [key]).contentModificationDate) ?? .distantPast)
        }.sorted { $0.1 > $1.1 }
        for (index, pair) in sorted.enumerated() where index >= limit || pair.1 < cutoff ||
            allowed?.contains(pair.0.lastPathComponent) == false {
            try? manager.removeItem(at: pair.0)
        }
    }

    private var details: URL {
        file.deletingLastPathComponent().appendingPathComponent("convault-task-details-v1", isDirectory: true)
    }

    // Names and authenticated payloads are scoped to the server, session and both IDs.
    func storeDetail(_ snapshot: RecentTaskDetail?, conversation: String, id: String, key: SymmetricKey) {
        guard RecentPage.Row.validID(conversation), RecentTaskDetail.validID(id) else { return }
        queue.async { [details] in
            let slot = Self.slot("task/\(conversation)/\(id)", key: key)
            let target = details.appendingPathComponent(slot)
            guard let snapshot, snapshot.valid, snapshot.conversation == conversation, snapshot.id == id,
                  let bytes = try? JSONEncoder().encode(snapshot),
                  let sealed = try? AES.GCM.seal(bytes, using: key, authenticating: Data(slot.utf8)).combined,
                  (try? Self.write(sealed, to: target)) != nil else {
                try? FileManager.default.removeItem(at: target)
                return
            }
            Self.prune(details, limit: 16, lifetime: RecentTaskDetail.lifetime)
        }
    }

    func readDetail(conversation: String, id: String, title: String, key: SymmetricKey,
                    now: Date = Date()) async -> RecentTaskDetail? {
        guard RecentPage.Row.validID(conversation), RecentTaskDetail.validID(id) else { return nil }
        return await withCheckedContinuation { continuation in
            queue.async { [details] in
                let slot = Self.slot("task/\(conversation)/\(id)", key: key)
                let target = details.appendingPathComponent(slot)
                guard let data = try? Data(contentsOf: target), data.count <= 96 * 1024,
                      let box = try? AES.GCM.SealedBox(combined: data),
                      let bytes = try? AES.GCM.open(box, using: key, authenticating: Data(slot.utf8)),
                      let value = try? JSONDecoder().decode(RecentTaskDetail.self, from: bytes),
                      value.conversation == conversation, value.id == id, value.title == title,
                      value.usable(at: now) else {
                    try? FileManager.default.removeItem(at: target)
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: value)
            }
        }
    }

    func saveThread(_ thread: RecentThread, key: SymmetricKey) {
        guard thread.valid else { return }
        queue.async { [threads] in
            let slot = Self.slot(thread.id, key: key)
            let target = threads.appendingPathComponent(slot)
            do {
                guard !thread.lines.isEmpty else { try? FileManager.default.removeItem(at: target); return }
                let data = try JSONEncoder().encode(thread)
                let box = try AES.GCM.seal(data, using: key, authenticating: Data(slot.utf8))
                guard let encrypted = box.combined else { return }
                try Self.write(encrypted, to: target)
                Self.prune(threads)
            } catch { try? FileManager.default.removeItem(at: target) }
        }
    }

    func readThread(_ id: String, key: SymmetricKey, now: Date = Date()) async -> RecentThread? {
        await withCheckedContinuation { continuation in
            queue.async { [threads] in
                let slot = Self.slot(id, key: key)
                let target = threads.appendingPathComponent(slot)
                guard let data = try? Data(contentsOf: target), data.count <= 512 * 1024,
                      let box = try? AES.GCM.SealedBox(combined: data),
                      let json = try? AES.GCM.open(box, using: key, authenticating: Data(slot.utf8)),
                      let thread = try? JSONDecoder().decode(RecentThread.self, from: json),
                      thread.id == id, thread.usable(at: now) else {
                    try? FileManager.default.removeItem(at: target)
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: thread)
            }
        }
    }

    private static func write(_ data: Data, to file: URL) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(iOS)
        try data.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: file, options: .atomic)
        #endif
    }

    func read(key: SymmetricKey, now: Date = Date()) async -> RecentPage? {
        await withCheckedContinuation { continuation in
            queue.async { [file, threads] in
                guard let data = try? Data(contentsOf: file) else {
                    continuation.resume(returning: nil)
                    return
                }
                guard data.count <= 128 * 1024, let box = try? AES.GCM.SealedBox(combined: data),
                      let decoded = try? AES.GCM.open(box, using: key),
                      let page = try? JSONDecoder().decode(RecentPage.self, from: decoded),
                      page.usable(at: now) else {
                    try? FileManager.default.removeItem(at: file)
                    try? FileManager.default.removeItem(at: threads)
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: page)
            }
        }
    }
}

#if os(iOS)
import SwiftUI

struct RecentConversationList: View {
    let page: RecentPage
    let selected: String?
    let failed: Bool
    let slow: Bool
    let choose: (String?) -> Void
    let retry: () -> Void
    let showWeb: () -> Void
    let showTasks: () -> Void
    @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 30
    @Environment(\.dynamicTypeSize) private var typeSize

    private var lastSync: String {
        let time = page.saved.formatted(date: .omitted, time: .shortened)
        return Calendar.current.isDateInToday(page.saved) ? time : "昨天 " + time
    }

    private func action(_ title: String, _ perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Text(title).fontWeight(.semibold).foregroundStyle(Color.vaultAccent)
                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }.layoutPriority(1)
    }

    private var syncStatus: some View {
        HStack(spacing: 8) {
            if failed {
                Image(systemName: "wifi.exclamationmark")
                Text("连接失败，显示上次的列表")
                Spacer()
                action("重试", retry)
            } else if selected != nil {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.vaultAccent)
                Text("同步后打开所选会话")
                Spacer()
                action("取消") { choose(nil) }
            } else {
                Button(action: showTasks) {
                    Label("任务", systemImage: "checklist")
                        .fontWeight(.semibold).foregroundStyle(Color.vaultAccent)
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }.layoutPriority(1)
                Text(slow ? "同步较慢" : "更新中 · \(lastSync)")
                    .lineLimit(1).accessibilityLabel("上次同步 \(lastSync)")
                Spacer()
                if slow { action("重试", retry) }
                action("查看网页", showWeb)
            }
        }
        .font(.footnote).foregroundStyle(.secondary)
        .padding(.horizontal, 16).frame(minHeight: 44)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 24))
        .padding(.horizontal, 12).padding(.vertical, 6)
    }

    var body: some View {
        // Match the web sidebar's 48 pt header and 59 pt rows at standard
        // type sizes. Changing sync status must never move the first row.
        VStack(spacing: 0) {
            List(page.rows) { row in
                Button {
                    choose(row.id == selected ? nil : row.id)
                } label: {
                    HStack(spacing: 14) {
                        Image(systemName: row.locked ? "lock.fill" : "bubble.left.fill")
                            .font(.callout).foregroundStyle(Color.vaultAccent)
                            .frame(width: min(50, iconSize), height: min(50, iconSize))
                            .background(Color.vaultAccent.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
                            .accessibilityLabel(row.locked ? "私密会话" : "会话")
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: row.title).font(.callout.weight(.medium))
                                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                                .multilineTextAlignment(.leading).foregroundStyle(.primary)
                            if let count = row.messages {
                                HStack(spacing: 10) {
                                    Text("\(count) 条消息")
                                    if let files = row.files, files > 0 {
                                        HStack(spacing: 3) {
                                            Image(systemName: "paperclip").font(.caption)
                                            Text("\(files)")
                                        }
                                        .accessibilityElement(children: .ignore)
                                        .accessibilityLabel("\(files) 个附件")
                                    }
                                }.font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 4)
                        if row.id == selected {
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.vaultAccent)
                        }
                    }
                    .padding(.vertical, 5).frame(minHeight: 59)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected == row.id ? .isSelected : [])
                .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 18))
                .listRowSeparator(.hidden)
            }
            .listStyle(.plain)
            .padding(.top, 5)
            .privacySensitive()
            syncStatus
        }
        .background(Color(uiColor: .systemBackground))
    }
}

/// The live task header and back button stay available above the preview.
struct RecentTaskBody: View {
    let detail: RecentTaskDetail
    let top: CGFloat
    @Environment(\.scenePhase) private var phase

    private func section(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
            Text(verbatim: value).font(.body).lineLimit(8).multilineTextAlignment(.leading)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    var body: some View {
        GeometryReader { bounds in
            if phase == .active, bounds.size.height > top + 84 {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 5) {
                        Image(systemName: "clock")
                        Text("上次查看")
                        Text(detail.saved, style: .time)
                        Text("· 只读")
                    }.font(.caption).foregroundStyle(.secondary)
                    if !detail.question.isEmpty { section("执行者的问题", detail.question) }
                    if !detail.result.isEmpty { section("上次结果", detail.result) }
                    if !detail.instruction.isEmpty { section("任务要求", detail.instruction) }
                }
                .padding(.horizontal, 20)
                .frame(maxHeight: bounds.size.height - top - 12, alignment: .top)
                .clipped()
                .padding(.top, top)
            }
        }.allowsHitTesting(false)
    }
}

/// Display only while waiting for the first live task response. Tapping
/// a stale task must never open a result or mark it as seen.
struct RecentTaskPreview: View {
    @ObservedObject var workspace: Workspace
    @ViewState private var snapshot: RecentTasks?
    @ViewState private var slow = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                if workspace.queuedTasks {
                    Button { workspace.chooseTasks(false) } label: {
                        Image(systemName: "chevron.backward").frame(width: 44, height: 44)
                    }.accessibilityLabel("返回会话列表")
                    Text("任务").font(.headline)
                }
                Spacer(minLength: 0)
                if workspace.queuedTasks && (!workspace.failure.isEmpty || slow) {
                    Button("重试") { workspace.load() }.frame(minWidth: 44, minHeight: 44)
                } else {
                    ProgressView().controlSize(.small)
                }
                if let snapshot {
                    Text("\(workspace.failure.isEmpty ? (slow ? "同步较慢" : "同步中") : "同步失败") · 只读 · \(snapshot.saved.formatted(date: .omitted, time: .shortened))")
                } else {
                    Text(workspace.failure.isEmpty ? (slow ? "同步较慢" : "正在同步任务…") : "同步失败")
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44).padding(.horizontal, 10)
            .font(.footnote).foregroundStyle(.secondary)
            if let snapshot {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(snapshot.rows.indices, id: \.self) { index in
                            let row = snapshot.rows[index]
                            VStack(alignment: .leading, spacing: 5) {
                                Text(verbatim: row.title).font(.callout.weight(.medium)).lineLimit(2)
                                if !row.status.isEmpty {
                                    Text(verbatim: row.status).font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 12)
                            Divider()
                        }
                    }.padding(.horizontal, 20)
                }
            } else {
                Spacer()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground))
        .privacySensitive()
        .redacted(reason: phase == .active ? [] : .placeholder)
        .accessibilityHidden(phase != .active)
        .task {
            guard let (page, expiry) = await workspace.savedTasks(), !Task.isCancelled else { return }
            snapshot = page
            #if DEBUG
            workspace.traceWeb("saved tasks visible")
            #endif
            try? await Task.sleep(for: .seconds(max(0, expiry.timeIntervalSinceNow)))
            if !Task.isCancelled { snapshot = nil }
        }
        .task(id: workspace.loading) {
            slow = false
            try? await Task.sleep(for: .seconds(7))
            if !Task.isCancelled { slow = true }
        }
    }
}

/// Read-only until React has a live page. No draft or send controls on the cached surface.
struct RecentThreadView: View {
    let history: RecentThread
    let title: String
    let failed: Bool
    let slow: Bool
    let back: () -> Void
    let retry: () -> Void
    @ViewState private var expanded: Set<Int> = []

    @ViewBuilder
    private func bodyText(_ line: RecentThread.Line) -> some View {
        let long = line.text.count > 280 || line.text.prefix(280).filter { $0 == "\n" }.count >= 8
        let full = expanded.contains(line.id)
        Text(verbatim: line.text)
            .lineLimit(long && !full ? 8 : nil).fixedSize(horizontal: false, vertical: true)
        if long {
            Button(full ? "收起" : "展开文字") {
                if full { expanded.remove(line.id) } else { expanded.insert(line.id) }
            }.font(.callout.weight(.medium)).frame(minHeight: 36)
        }
        if line.clipped && (!long || full) {
            Text("同步后查看余下内容").font(.caption).foregroundStyle(.secondary)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button(action: back) {
                    Image(systemName: "chevron.backward").frame(width: 44, height: 44)
                }.accessibilityLabel("返回会话列表")
                Text(verbatim: title).font(.headline).lineLimit(1)
                Spacer(minLength: 4)
                if failed || slow {
                    Button("重试", action: retry).frame(minWidth: 44, minHeight: 44)
                } else {
                    ProgressView().controlSize(.small).frame(width: 44, height: 44)
                }
            }
            .padding(.horizontal, 6)
            Divider()
            ScrollView {
                LazyVStack(spacing: 14) {
                    ForEach(history.lines) { line in
                        HStack {
                            if !line.incoming { Spacer(minLength: 36) }
                            VStack(alignment: line.incoming ? .leading : .trailing, spacing: 5) {
                                if !line.sender.isEmpty {
                                    Text(verbatim: line.sender).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                VStack(alignment: .leading, spacing: 6) {
                                    if line.text.isEmpty {
                                        Label("联网后查看完整消息", systemImage: "doc")
                                            .font(.callout).foregroundStyle(.secondary)
                                    } else {
                                        bodyText(line)
                                    }
                                }
                                .padding(.horizontal, 14).padding(.vertical, 10)
                                .background(line.incoming ? Color(uiColor: .secondarySystemBackground) :
                                    Color(uiColor: .tertiarySystemFill), in: RoundedRectangle(cornerRadius: 18))
                            }
                            if line.incoming { Spacer(minLength: 36) }
                        }
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
            }
            .defaultScrollAnchor(.bottom)
            HStack(spacing: 6) {
                Image(systemName: failed ? "wifi.exclamationmark" : "clock.arrow.circlepath")
                Text(failed ? "暂时离线 · 只读" : "正在同步 · 只读")
                Text("·")
                Text(history.saved, format: .dateTime.hour().minute())
                Text("保存")
            }
            .font(.footnote).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 44).background(.thinMaterial)
        }
        .privacySensitive()
        .background(Color(uiColor: .systemBackground).ignoresSafeArea())
        .simultaneousGesture(DragGesture(minimumDistance: 16).onEnded { value in
            if value.startLocation.x < 36,
               value.translation.width > 58 || (value.translation.width > 28 && value.predictedEndTranslation.width > 120),
               value.translation.width > 1.2 * abs(value.translation.height) { back() }
        })
    }
}
#endif
