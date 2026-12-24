import Combine
import Foundation

struct Destination: Identifiable, Codable, Hashable {
    let id, title: String
    let archived: Bool
    let isPrivate: Bool
    enum CodingKeys: String, CodingKey { case id, title, archived, isPrivate = "private" }
    var label: String { title + " · " + String(id.suffix(8)) }
}

@MainActor
final class CaptureModel: ObservableObject {
    enum Phase { case loading, editing, sending, retry, saved }
    struct Profile: Decodable { let kind, username: String; let user_id: Int }
    private struct Page: Decodable { let items: [Destination]; let next_cursor: String? }
    struct Limits: Codable {
        let max_attachments_per_message, max_message_chars: Int
        let max_upload_bytes: Int64
        var gcs_upload_enabled: Bool?
    }
    private struct Draft {
        let note: String
        let files: [IncomingFile]
        let newTitle: String
        var target: Destination?
        let createID = UUID().uuidString
        let messageID = UUID().uuidString
        var attachmentIDs = [String]()
        var awaitingReceipt = false
    }

    let server: ServerLocation
    let store: TransferStore?
    private(set) var owner: TransferOwner?
    @Published private(set) var queued = false
    @Published private(set) var cachedPicker = false
    enum UploadRoute: Hashable {
        case direct, mac(String), google
    }
    @Published var uploadRoute = UploadRoute.direct
    var relayChannel: String? {
        if case let .mac(channel) = uploadRoute { return channel }
        return nil
    }
    var useGoogleCloud: Bool { uploadRoute == .google }
    var offersGoogleCloud: Bool { limits?.gcs_upload_enabled == true }
    var usesQueue: Bool { store != nil && (!files.isEmpty || cachedPicker) }
    @Published private(set) var phase = Phase.loading
    @Published private(set) var account = ""
    @Published private(set) var connectionError = ""
    @Published private(set) var conversations: [Destination] = []
    @Published private(set) var next: String?
    @Published private(set) var paging = false
    @Published private(set) var status = ""
    @Published private(set) var progress: Double?
    @Published private(set) var files: [IncomingFile] = []
    @Published var note = ""
    @Published var selection: Destination?
    @Published var creating = false
    @Published var title = ""
    @Published var error = ""

    private var session: DesktopSession?
    private var api: BatchCaptureAPI?
    private var limits: Limits?
    private var draft: Draft?
    private var seenCursors = Set<String>()
    private var initialized = false

    init(server: ServerLocation, store: TransferStore? = nil) {
        self.server = server
        self.store = store
    }

    var destinationsReady: Bool { session != nil && limits != nil }
    // Use the standard picker count while connecting. Recheck the actual
    // deployment's limits for the entire draft before allowing upload.
    var remainingAttachments: Int { max(0, (limits?.max_attachments_per_message ?? 50) - files.count) }
    var maximumBytes: Int64? { limits?.max_upload_bytes }
    var attachmentIssue: String? {
        guard let limits else { return nil }
        if files.count > limits.max_attachments_per_message {
            return "一条消息最多可存入 \(limits.max_attachments_per_message) 个文件，请移除多余附件。"
        }
        if let file = files.first(where: { $0.bytes > limits.max_upload_bytes }) {
            return IncomingFile.limitError(file.url.lastPathComponent, limits.max_upload_bytes).localizedDescription
        }
        if files.contains(where: { $0.bytes == 0 && $0.isVideo }) { return "视频内容为空，请重新选择原片。" }
        return nil
    }

    var canSend: Bool {
        if phase == .retry { return true }
        return phase == .editing && destinationsReady && !paging && attachmentIssue == nil && (creating ? !trim(title).isEmpty : selection != nil)
            && (!trim(note).isEmpty || !files.isEmpty)
    }

    var uncertain: Bool { draft?.awaitingReceipt == true }
    private func trim(_ string: String) -> String { string.trimmingCharacters(in: .whitespacesAndNewlines) }

    func load(sharing providers: [NSItemProvider]?) async {
        guard let providers else { await load(); return }
        await load { limits in
            try await Incoming.shared(providers, maximumBytes: limits.max_upload_bytes) { index in
                self.status = "正在读取分享内容 \(index)/\(providers.count)…"
            }
        }
    }

    func load(_ input: ((Limits) async throws -> Incoming)? = nil) async {
        guard !initialized else { return }
        initialized = true
        // A manual draft stays local and editable even while offline. A share
        // provider must still be read between two checks of the same login.
        phase = input == nil ? .editing : .loading
        status = "正在读取账号和会话…"
        connectionError = ""
        if input != nil { error = "" }
        do {
            let client = try await DesktopSession.current(for: server)
            // The last successful picker is scoped to this exact, unexpired
            // device login. Always revalidate owner and destination on delivery.
            if let cache = try? store?.cached(server, tag: client.cacheTag) {
                try await client.confirmCurrent()
                if let input {
                    let incoming = try await input(cache.limits)
                    try Task.checkCancellation()
                    try await client.confirmCurrent()
                    files = incoming.files
                    note = incoming.text
                }
                session = client
                api = BatchCaptureAPI(session: client)
                owner = cache.owner
                account = cache.owner.username
                limits = cache.limits
                apply(Page(items: cache.destinations, next_cursor: cache.next), replacing: true)
                cachedPicker = true
                phase = .editing
                await refreshPicker()
                return
            }
            // The three reads share the same session. Keep results local until the
            // identity and incoming data are both validated, including on retry.
            async let profile = client.data("GET", "/api/auth/me")
            async let config = client.data("GET", "/api/config")
            async let firstPage = readPage(using: client, cursor: nil)
            let user = try JSONDecoder().decode(Profile.self, from: await profile)
            guard user.kind == "user" else { throw DesktopAPIError.unavailable("请用个人账号登录。") }
            let rules = try JSONDecoder().decode(Limits.self, from: await config)
            let page = try await firstPage
            try await client.confirmCurrent()
            if let input {
                status = "正在读取分享内容…"
                let incoming = try await input(rules)
                try Task.checkCancellation()
                try await client.confirmCurrent()
                files = incoming.files
                note = incoming.text
            }
            session = client
            api = BatchCaptureAPI(session: client)
            limits = rules
            apply(page, replacing: true)
            account = user.username
            let identity = TransferOwner(origin: server.url, userID: user.user_id, username: user.username)
            owner = identity
            try? store?.remember(.init(owner: identity, destinations: conversations, limits: rules, next: next),
                                 tag: client.cacheTag)
            phase = .editing
        } catch {
            initialized = false
            if input == nil { connectionError = error.localizedDescription }
            else { self.error = error.localizedDescription }
        }
    }

    private func refreshPicker() async {
        guard let session, let owner else { return }
        do {
            async let profile = session.data("GET", "/api/auth/me")
            async let config = session.data("GET", "/api/config")
            async let first = readPage(using: session, cursor: nil)
            let user = try JSONDecoder().decode(Profile.self, from: await profile)
            let rules = try JSONDecoder().decode(Limits.self, from: await config)
            let page = try await first
            try await session.confirmCurrent()
            guard phase == .editing, !paging else { return }
            guard user.kind == "user", user.user_id == owner.userID, user.username == owner.username else {
                try? store?.clearCache(server)
                self.session = nil
                self.owner = nil
                self.limits = nil
                initialized = false
                cachedPicker = false
                conversations = []
                selection = nil
                connectionError = DesktopAPIError.sessionChanged.localizedDescription
                return
            }
            limits = rules
            apply(page, replacing: true)
            cachedPicker = false
            try? store?.remember(.init(owner: owner, destinations: conversations, limits: rules, next: next),
                                 tag: session.cacheTag)
        } catch {
            // Offline drafts are safe to enqueue. No network write happens
            // before the worker has checked the current account.
        }
    }

    func enqueue() async {
        guard let store, let session, let owner, phase == .editing, canSend else { return }
        do {
            let item = try newDraft()
            phase = .sending
            status = "正在保存到本机…"
            error = ""
            var job = TransferJob(owner: owner, target: item.target, newTitle: item.newTitle,
                                  note: item.note, sources: item.files)
            if useGoogleCloud {
                guard offersGoogleCloud, !item.files.isEmpty else {
                    throw DesktopAPIError.unavailable("请重新选择本次上传方式。")
                }
                job.usesGoogleCloud = true
            }
            if let relayChannel, !item.files.isEmpty {
                guard RelayPairing.route(for: owner) == relayChannel else {
                    throw DesktopAPIError.unavailable("Mac 配对已更改，请重新选择上传方式。")
                }
                job.relayChannel = relayChannel
            }
            try await store.insert(job, sources: item.files, session: session)
            queued = true
            files = []
            phase = .saved
            TransferStore.schedule()
            #if os(iOS) && !CONVAULT_SHARE
            TransferCenter.shared.handoff(server)
            #endif
        } catch {
            phase = .editing
            if error is CancellationError {
                self.error = "已停止保存，原文件仍在。"
            } else if (error as? CocoaError)?.code == .fileWriteOutOfSpace {
                self.error = "本机空间不足，尚未入队。请释放空间后重试。"
            } else {
                self.error = error.localizedDescription
            }
        }
    }

    func append(_ input: Incoming) {
        guard phase == .editing else { return }
        files.append(contentsOf: input.files)
        error = ""
    }

    func remove(_ file: IncomingFile) {
        guard phase == .editing else { return }
        files.removeAll { $0.id == file.id }
        if files.isEmpty { uploadRoute = .direct }
        error = ""
    }

    private func readPage(using session: DesktopSession, cursor: String?) async throws -> Page {
        var query = [URLQueryItem(name: "archived", value: "exclude"), URLQueryItem(name: "limit", value: "50")]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        let data = try await session.data("GET", "/api/conversations", query: query)
        return try JSONDecoder().decode(Page.self, from: data)
    }

    private func apply(_ page: Page, replacing: Bool) {
        if replacing { conversations = []; seenCursors = [] }
        var ids = Set(conversations.map(\.id))
        conversations += page.items.filter { !$0.archived && ids.insert($0.id).inserted }
        next = page.next_cursor.flatMap { !$0.isEmpty && seenCursors.insert($0).inserted ? $0 : nil }
    }

    func more() async {
        guard let session, let next, phase == .editing, !paging else { return }
        paging = true
        defer { paging = false }
        do {
            let page = try await readPage(using: session, cursor: next)
            apply(page, replacing: false)
            error = ""
        } catch { self.error = error.localizedDescription }
    }

    private func newDraft() throws -> Draft {
        guard let limits else { throw DesktopAPIError.sessionChanged }
        if trim(note).unicodeScalars.count > limits.max_message_chars {
            throw DesktopAPIError.unavailable("正文最多 \(limits.max_message_chars) 个字符。")
        }
        if creating && trim(title).unicodeScalars.count > 300 {
            throw DesktopAPIError.unavailable("会话名称最多 300 个字符。")
        }
        return Draft(note: trim(note), files: files, newTitle: trim(title), target: creating ? nil : selection)
    }

    func send() async {
        if phase == .editing, let issue = attachmentIssue { error = issue; return }
        guard canSend, let session, let api else { return }
        error = ""
        do {
            if draft == nil { draft = try newDraft() }
            guard var job = draft else { return }
            phase = .sending
            status = "正在核对会话…"
            try await session.confirmCurrent()
            if job.target == nil {
                let body = try JSONSerialization.data(withJSONObject: [
                    "title": job.newTitle, "private": true, "client_request_id": job.createID
                ])
                let data = try await session.data("POST", "/api/conversations", body: body)
                let created = try JSONDecoder().decode(Destination.self, from: data)
                guard created.isPrivate, !created.archived, created.title == job.newTitle else {
                    throw DesktopAPIError.unavailable("新建会话的名称或权限已变化，请重新核对。")
                }
                job.target = created
                draft = job
                selection = created
                creating = false
            }
            guard let target = job.target else { throw DesktopAPIError.sessionChanged }
            if !job.awaitingReceipt {
                // Revalidate a selected destination after time away, before sending a single byte.
                let data = try await session.data("GET", "/api/conversations/" + target.id)
                let current = try JSONDecoder().decode(Destination.self, from: data)
                guard current == target, !current.archived else {
                    throw DesktopAPIError.unavailable("会话名称、状态或隐私设置已变，请关闭后重新选择。")
                }
            }
            for i in job.attachmentIDs.count..<job.files.count {
                let name = job.files[i].url.lastPathComponent
                status = "上传 \(i + 1)/\(job.files.count) · \(name)"
                progress = 0
                let id = try await api.upload(url: job.files[i].url, conversationID: target.id) { [weak self] sent, size in
                    self?.progress = size == 0 ? 1 : Double(sent) / Double(size)
                    if sent == size { self?.status = "正在校验 · \(name)" }
                }
                job.attachmentIDs.append(id)
                draft = job
            }
            progress = nil
            try Task.checkCancellation()
            status = "正在确认保存结果…"
            job.awaitingReceipt = true
            draft = job
            try await api.postMessage(conversationID: target.id, text: job.note,
                                      attachmentIDs: job.attachmentIDs, messageID: job.messageID)
            draft = nil
            files = []
            selection = target
            phase = .saved
        } catch {
            progress = nil
            if draft != nil { phase = .retry }
            if Task.isCancelled && !uncertain {
                self.error = "已暂停。重试时会核对上传进度。"
                return
            }
            self.error = (uncertain ? "尚未确认是否已保存。重试会核对原消息。\n" : "") + error.localizedDescription
        }
    }

    func abandon() async {
        if !uncertain && phase != .saved { await api?.discard() }
        files = []
        draft = nil
    }
}
