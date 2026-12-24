import Foundation

// Transport progress is provisional. Only acknowledged server offsets drive
// verification or recovery. A repeated callback cannot double-count a chunk.
struct UploadMeter {
    private(set) var confirmed: Int64 = 0
    private var writing: Int64 = 0

    mutating func acknowledge(_ offset: Int64) {
        confirmed = max(0, offset)
        writing = 0
    }

    mutating func wrote(_ amount: Int64) { writing = max(writing, amount) }

    func displayed(total: Int64) -> Int64 {
        let limit = max(0, total)
        return min(limit, confirmed) + min(max(0, limit - confirmed), writing)
    }
}


// One attempt per instance. Anything needed to resume after process death must
// be committed before the next HTTP side effect, including the message UUID.
@MainActor
final class TransferDelivery {
    private let store: TransferStore
    private let session: DesktopSession
    private(set) var job: TransferJob
    var progress: (Int64, String) -> Void = { _, _ in }
    var changed: (TransferJob) -> Void = { _ in }

    init(_ job: TransferJob, store: TransferStore, session: DesktopSession) {
        self.job = job
        self.store = store
        self.session = session
    }

    static func identify(server: ServerLocation, session: DesktopSession) async throws -> TransferOwner {
        let data = try await session.data("GET", "/api/auth/me")
        let profile = try JSONDecoder().decode(CaptureModel.Profile.self, from: data)
        guard profile.kind == "user" else { throw DesktopAPIError.sessionChanged }
        return TransferOwner(origin: server.url, userID: profile.user_id, username: profile.username)
    }

    private func commit() throws {
        try Task.checkCancellation()
        try store.save(job)
        changed(job)
    }

    private func verify(_ target: Destination) async throws {
        let data = try await session.data("GET", "/api/conversations/" + target.id)
        let current = try JSONDecoder().decode(Destination.self, from: data)
        guard current == target, !current.archived else {
            throw DesktopAPIError.unavailable("会话名称、状态或隐私设置有变化，已停止上传。请核对后重试。")
        }
    }

    typealias CloudUpload = @MainActor (URLRequest, Data) async throws -> HTTPURLResponse

    func run(server: ServerLocation, cloudUpload: CloudUpload? = nil,
             put: BatchCaptureAPI.ChunkTransport? = nil) async throws {
        let transport: BatchCaptureAPI.ChunkTransport?
        if job.usesGoogleCloud == true {
            guard let cloudUpload else { throw DesktopAPIError.unavailable("这项传输需要手机通过 Google Cloud 上传。") }
            transport = { endpoint, bytes, headers in
                try await GoogleCloudChunk.send(self.session, endpoint, bytes, headers, using: cloudUpload)
            }
        } else {
            transport = put
        }
        guard job.relayChannel == nil else {
            throw DesktopAPIError.unavailable("已指定由 Mac 接力，手机不会重复上传。")
        }
        guard job.state == .pending || job.state == .waiting else { return }
        guard server.url == job.owner.origin, session.matches(server),
              try await Self.identify(server: server, session: session) == job.owner else {
            throw DesktopAPIError.sessionChanged
        }
        let api = BatchCaptureAPI(session: session)
        if job.target == nil {
            let body = try JSONSerialization.data(withJSONObject: [
                "title": job.newTitle, "private": true, "client_request_id": job.creationID.uuidString
            ])
            let data = try await session.data("POST", "/api/conversations", body: body)
            let target = try JSONDecoder().decode(Destination.self, from: data)
            guard target.isPrivate, !target.archived, target.title == job.newTitle else {
                throw DesktopAPIError.unavailable("新会话的名称或权限已变，请核对后重试。")
            }
            job.target = target
            try commit()
        }
        guard let target = job.target else { throw DesktopAPIError.sessionChanged }
        try await verify(target)
        var completed: Int64 = 0
        for index in job.files.indices {
            let item = job.files[index]
            defer { completed += item.bytes }
            if item.attachmentID != nil { continue }
            try Task.checkCancellation()
            let file = try store.url(job.id, item)
            let info = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard info.isRegularFile == true, info.isSymbolicLink != true,
                  info.fileSize.map(Int64.init) == item.bytes else {
                throw DesktopAPIError.unavailable("本机副本不完整，请重新选择原文件。")
            }
            let prefix = completed
            let id = try await api.upload(url: file, conversationID: target.id, resuming: item.uploadID,
                                          onSession: { token in
                self.job.files[index].uploadID = token
                try self.commit()
            }, put: transport) { sent, bytes in
                self.progress(prefix + sent, sent == bytes ? "正在校验文件" : "上传中 · \(index + 1)/\(self.job.files.count)")
            }
            job.files[index].attachmentID = id
            try commit()
        }
        if !job.files.isEmpty { try await verify(target) }
        try Task.checkCancellation()
        progress(completed, "等待会话确认")
        job.awaitingReceipt = true
        try commit()
        try await api.postMessage(conversationID: target.id, text: job.note,
                                  attachmentIDs: job.files.compactMap(\.attachmentID), messageID: job.messageID)
        try store.delivered(&job)
        changed(job)
    }
}

extension TransferJob {
    mutating func retry() {
        state = .pending
        nextAttempt = nil
        issue = nil
        failures = 0
        retryOnReconnect = nil
    }

    mutating func pause() {
        state = .paused
        nextAttempt = nil
        issue = nil
        retryOnReconnect = nil
    }

    mutating func resumeIfConnected() {
        guard state == .waiting, retryOnReconnect == true else { return }
        retry()
    }

    static func errorMessage(_ error: Error) -> String {
        guard let reason = error as? URLError else { return error.localizedDescription }
        switch reason.code {
        case .notConnectedToInternet, .dataNotAllowed:
            return "网络不可用，连接恢复后会自动重试。"
        case .networkConnectionLost, .timedOut, .cancelled:
            return "连接中断，将自动核对进度并续传。"
        case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed:
            return "暂时连不上服务器，稍后会自动重试。"
        case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate:
            return "无法确认服务器的安全连接，请检查服务器地址和证书。"
        default:
            return "传输失败，请检查网络和服务器后重试。"
        }
    }

    mutating func recordFailure(_ error: Error, now: Date = Date()) {
        failures += 1
        var temporary = false
        var message = Self.errorMessage(error)
        switch error {
        case let failure as URLError:
            temporary = [.timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost,
                         .cannotFindHost, .dnsLookupFailed, .dataNotAllowed, .cancelled].contains(failure.code)
        case let DesktopAPIError.http(code, _):
            temporary = [408, 409, 425, 429].contains(code) || (500...599).contains(code)
            if code == 401 || code == 403 { message = "请检查登录状态及会话权限后重试。" }
        default: break
        }
        retryOnReconnect = temporary && error is URLError
        state = temporary ? .waiting : .attention
        nextAttempt = temporary ? now.addingTimeInterval(min(900, 5 * pow(2, Double(min(failures - 1, 8))))) : nil
        issue = awaitingReceipt ? "保存结果待核对。\(message)" : message
    }
}

// Only the two small JSON calls go through the authenticated Convault session.
// Re-obtain a session on retry. Never copy the Google capability URL into the job.
@MainActor
enum GoogleCloudChunk {
    private struct Ticket: Decodable {
        let already_uploaded: Bool
        let session_url: String?
    }

    static func request(_ raw: String, size: Int) throws -> URLRequest {
        guard let parts = URLComponents(string: raw), parts.scheme == "https",
              parts.percentEncodedHost == "storage.googleapis.com", parts.port == nil,
              parts.user == nil, parts.password == nil, parts.fragment == nil,
              parts.percentEncodedPath.range(of: "^/upload/storage/v1/b/[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]/o$",
                                             options: .regularExpression) != nil,
              parts.queryItems?.contains(where: { $0.name == "upload_id" && $0.value?.isEmpty == false }) == true,
              let url = parts.url, size > 0 else {
            throw DesktopAPIError.unavailable("Google Cloud 上传地址无效。")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "PUT"
        request.httpShouldHandleCookies = false
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(String(size), forHTTPHeaderField: "Content-Length")
        return request
    }

    static func send(_ client: DesktopSession, _ endpoint: String, _ bytes: Data, _ headers: [String: String],
                     using upload: TransferDelivery.CloudUpload) async throws -> Data {
        let path = endpoint.split(separator: "/")
        guard path.count == 5, path[0] == "api", path[1] == "upload-sessions", path[3] == "chunks",
              let offset = Int64(path[4]), offset >= 0, let digest = headers["X-Chunk-SHA256"] else {
            throw DesktopAPIError.unavailable("分块信息不完整。")
        }
        func post(commit: Bool) async throws -> Data {
            let body = try JSONSerialization.data(withJSONObject: [
                "offset": offset, "sha256": digest, "size_bytes": bytes.count, "commit": commit
            ] as [String: Any])
            return try await client.data("POST", "/api/upload-sessions/\(path[2])/gcs", body: body)
        }
        let ticket = try JSONDecoder().decode(Ticket.self, from: await post(commit: false))
        if !ticket.already_uploaded {
            let req = try request(ticket.session_url ?? "", size: bytes.count)
            try await client.confirmCurrent()
            let response = try await upload(req, bytes)
            guard response.url == req.url else { throw DesktopAPIError.unavailable("Google Cloud 上传地址已更改。") }
            guard [200, 201].contains(response.statusCode) else {
                let code = response.statusCode
                let retry = [308, 404, 408, 409, 410, 412, 429].contains(code) || (500...599).contains(code)
                throw DesktopAPIError.http(retry ? 503 : code, "Google Cloud 未确认分块，请核对上传进度。")
            }
        }
        return try await post(commit: true)
    }
}
