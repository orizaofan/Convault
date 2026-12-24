import Foundation
import CryptoKit
import UniformTypeIdentifiers

// Process-local test transport. Refuse every URL that the harness hasn't registered.
final class TestEndpoint: URLProtocol, @unchecked Sendable {
    static var posts = [String]()
    static var creates = [String]()
    static var messages = [String: String]()
    static var renamed = false
    static var requests = 0
    private static let lock = NSLock()
    static var dropMessage = true
    static var dropCreate = true
    static var dropChunk = true
    static var files = [Data]()
    static var offsets = [Int]()
    static var uploads = 0
    static var videoSize: Int?
    static var cloudEnabled = false
    static var cloudPart: Data?
    static var dropCloudCommit = false
    static var offline = false
    static var accountID = 42
    static let videoChunk = 512 * 1024

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        do {
            let object = try Self.reply(request)
            let data = try JSONSerialization.data(withJSONObject: object)
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": "application/json"])!
            client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client!.urlProtocol(self, didLoad: data)
            client!.urlProtocolDidFinishLoading(self)
        } catch { client!.urlProtocol(self, didFailWithError: error) }
    }

    static func reply(_ request: URLRequest) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let url = request.url!
        precondition(url.host == "vault.example" && url.scheme == "https")
        precondition(request.value(forHTTPHeaderField: "Cookie") == "cv_session=one; cv_csrf=test")
        precondition(request.value(forHTTPHeaderField: "X-Convault-Space") == nil)
        requests += 1
        if offline { throw URLError(.notConnectedToInternet) }
        let method = request.httpMethod!
        if method != "GET" {
            precondition(request.value(forHTTPHeaderField: "X-CSRF-Token") == "test")
            precondition(request.value(forHTTPHeaderField: "Origin") == "https://vault.example")
        }
        func body() -> Data {
            if let bytes = request.httpBody { return bytes }
            let stream = request.httpBodyStream!
            stream.open()
            defer { stream.close() }
            var bytes = Data()
            var buffer = [UInt8](repeating: 0, count: 256)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                bytes.append(buffer, count: count)
            }
            return bytes
        }
        func json() -> [String: Any] { try! JSONSerialization.jsonObject(with: body()) as! [String: Any] }
        func conversation(_ id: String) -> [String: Any] {
            ["id":id, "title": renamed ? "已改名" : "周报", "archived":false, "private":id != "conv_1"]
        }
        switch (method, url.path) {
        case ("GET", "/api/auth/me"):
            return ["user_id": accountID, "username":"小林", "kind":"user"]
        case ("GET", "/api/config"):
            var config: [String: Any] = ["max_attachments_per_message":2, "max_message_chars":64, "max_upload_bytes":videoSize ?? 64]
            if cloudEnabled { config["gcs_upload_enabled"] = true }
            return config
        case ("GET", "/api/conversations"):
            if url.query?.contains("cursor=") == true {
                return ["items":[conversation("conv_1"), conversation("conv_2")], "next_cursor":NSNull()]
            }
            return ["items":[conversation("conv_1")], "next_cursor":"more"]
        case ("POST", "/api/conversations"):
            let args = json()
            precondition(args["private"] as? Bool == true && args["title"] as? String == "周报")
            creates.append(args["client_request_id"] as! String)
            if dropCreate { dropCreate = false; throw URLError(.networkConnectionLost) }
            return conversation("conv_new")
        case ("GET", "/api/conversations/conv_1"), ("GET", "/api/conversations/conv_new"):
            return conversation(url.lastPathComponent)
        case ("POST", "/api/conversations/conv_1/messages"), ("POST", "/api/conversations/conv_new/messages"):
            let args = json()
            let key = args["client_message_id"] as! String
            let note = args["text"] as! String
            let ids = args["attachment_ids"] as! [String]
            if url.path.contains("conv_1") {
                if videoSize != nil { precondition(ids == ["att_\(uploads)"] && note.isEmpty) }
                else { precondition(ids == ["att_1", "att_2"]) }
            }
            if let prior = messages[key] { precondition(prior == note) }
            messages[key] = note
            posts.append(key)
            if dropMessage { dropMessage = false; throw URLError(.networkConnectionLost) }
            return ["id":"msg_1", "text":note, "conversation_id":url.pathComponents[3], "client_message_id":key,
                    "attachments":ids.map { ["id":$0] }]
        default: break
        }

        if url.path.hasSuffix("/upload-sessions") {
            let args = json()
            precondition(method == "POST")
            if let videoSize {
                precondition(args["filename"] as? String == "样片.mp4")
                precondition(args["mime_type"] as? String == "video/mp4")
                precondition(args["size_bytes"] as? Int == videoSize)
            } else {
                precondition(args["filename"] as? String == "报表.csv")
                precondition(args["size_bytes"] as? Int == 4)
            }
            uploads += 1
            files.append(Data())
        } else { precondition(url.path.hasPrefix("/api/upload-sessions/up_\(uploads)")) }
        let index = uploads - 1
        let expected = videoSize ?? 4
        let chunk = videoSize == nil ? 2 : videoChunk
        if url.path.hasSuffix("/gcs") {
            precondition(cloudEnabled && method == "POST")
            let args = json()
            let offset = files[index].count
            precondition(args["offset"] as? Int == offset)
            precondition(args["size_bytes"] as? Int == min(chunk, expected - offset))
            if args["commit"] as? Bool == false {
                if cloudPart != nil { return ["already_uploaded": true] }
                return ["already_uploaded": false,
                        "session_url": "https://storage.googleapis.com/upload/storage/v1/b/test-bucket/o?upload_id=private-ticket"]
            }
            let bytes = cloudPart!
            let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            precondition(args["sha256"] as? String == digest)
            files[index].append(bytes)
            cloudPart = nil
            if dropCloudCommit { dropCloudCommit = false; throw URLError(.networkConnectionLost) }
        }
        if method == "PUT" {
            precondition(!cloudEnabled)
            let offset = Int(url.lastPathComponent)!
            offsets.append(offset)
            let bytes = body()
            let sha = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            precondition(request.value(forHTTPHeaderField: "X-Chunk-SHA256") == sha)
            precondition(offset == files[index].count && bytes.count == min(chunk, expected - offset))
            files[index].append(bytes)
            if dropChunk { dropChunk = false; throw URLError(.networkConnectionLost) }
        }
        var reply: [String:Any] = [
            "upload_id":"up_\(uploads)", "conversation_id":"conv_1", "status":"pending",
            "received_bytes":files[index].count, "declared_size_bytes":expected, "upload":["max_chunk_bytes":chunk]
        ]
        if url.path.hasSuffix("/complete") {
            let sha = SHA256.hash(data: files[index]).map { String(format: "%02x", $0) }.joined()
            precondition(json()["sha256"] as? String == sha)
            reply["status"] = "ready"
            reply["sha256"] = sha
            reply["attachment_id"] = "att_\(uploads)"
        }
        return reply
    }
}

final class TemporaryAsset: NSItemProvider, @unchecked Sendable {
    var source: URL!
    var types = [UTType.png]
    var requested: String?
    override var registeredTypeIdentifiers: [String] { types.map(\.identifier) }
    override func loadFileRepresentation(forTypeIdentifier typeIdentifier: String,
                                         completionHandler: @escaping @Sendable (URL?, Error?) -> Void) -> Progress {
        requested = typeIdentifier
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + source.pathExtension)
        try! FileManager.default.copyItem(at: source, to: file)
        completionHandler(file, nil)
        try! FileManager.default.removeItem(at: file)
        return Progress(totalUnitCount: 1)
    }
}

// Model a cloud item whose completion is withheld until after cancellation.
final class DelayedPhoto: NSItemProvider, @unchecked Sendable {
    private let lock = NSLock()
    private var reply: (@Sendable (URL?, Error?) -> Void)?
    let download = Progress(totalUnitCount: 100)
    var started: Bool { lock.withLock { reply != nil } }
    override var registeredTypeIdentifiers: [String] { [UTType.jpeg.identifier] }
    override func loadFileRepresentation(forTypeIdentifier typeIdentifier: String,
                                         completionHandler: @escaping @Sendable (URL?, Error?) -> Void) -> Progress {
        lock.withLock { reply = completionHandler }
        return download
    }
    func finishLate(_ source: URL) {
        let callback = lock.withLock {
            defer { reply = nil }
            return reply
        }
        callback?(source, nil)
    }
}

@main
struct CaptureChecks {
    @MainActor static func main() async throws {
        var meter = UploadMeter()
        meter.acknowledge(8)
        meter.wrote(3)
        meter.wrote(1)
        precondition(meter.displayed(total: 16) == 11 && meter.confirmed == 8)
        meter.wrote(.max)
        precondition(meter.displayed(total: 16) == 16 && meter.confirmed == 8)
        meter.acknowledge(8)
        precondition(meter.displayed(total: 16) == 8)
        print("PASS  live part progress, retries and verified offset isolation")

        setbuf(stdout, nil)
        let server = ServerLocation.mobile("  VAULT.example:443  ")!
        precondition(server.url.absoluteString == "https://vault.example/")
        precondition(ServerLocation.mobile("https://vault.example/app/") == server)
        precondition(ServerLocation.mobile("vault.example/app") == server)
        precondition(server.workspaceURL().absoluteString == "https://vault.example/app/")
        let other = ServerLocation.mobile("vault.example:8443")!
        precondition(other.workspaceURL(conversation: "a/b?#").absoluteString == "https://vault.example:8443/app/#/c/a%2Fb%3F%23")
        precondition(other.workspaceURL(conversation: "a/b?#", atRoot: true).absoluteString == "https://vault.example:8443/#/c/a%2Fb%3F%23")
        print("PASS  workspace entry, root fallback and encoded conversation links")
        for bad in ["", "http://vault.example", "a.example/b", "https://a@b.test", "a.example#x",
                    "vault.example/app?token=a", "vault.example/app/#/c/a", "vault.example/app/other",
                    "vault.example?token=a", "a.example:70000", "https://foo\\bar", "a.example/%2e%2e"] {
            precondition(ServerLocation.mobile(bad) == nil, bad)
        }
        func cookie(_ host: String, _ name: String, _ value: String) -> HTTPCookie {
            HTTPCookie(properties: [.domain:host, .name:name, .value:value, .path:"/", .secure:"TRUE",
                                    .expires:Date().addingTimeInterval(600)])!
        }
        let pair = DesktopSession.credentials(from: [
            cookie(".example", "cv_session", "foreign"), cookie("vault.example", "cv_session", "one"),
            cookie("vault.example", "cv_csrf", "test"), cookie("vault.example", "analytics", "not-for-upload")
        ], for: server)!
        precondition(pair.cookieHeader.contains("one") && !pair.cookieHeader.contains("foreign") && !pair.cookieHeader.contains("analytics"))
        let login = SharedLogin(server: server.url, credentials: .init(cookieHeader: "cv_session=one; cv_csrf=test",
                                                                      csrf:"test", expires:Date().addingTimeInterval(600)))
        CaptureAccess.fixture = login
        do {
            _ = try await DesktopSession.current(for: ServerLocation.mobile("other.example")!)
            fatalError("wrong origin")
        } catch DesktopAPIError.http(401, _) {}
        precondition(server.acceptsMobileResource(URL(string: "blob:https://vault.example/id")!))
        precondition(!server.acceptsMobileResource(URL(string: "blob:https://other.example/id")!))
        precondition(!server.acceptsMobileResource(URL(string: "https://vault.example:8000/files")!))
        print("PASS  HTTPS origins, cookie filtering, download origins and server binding")

        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent("报表.csv")
        try Data("1000".utf8).write(to: file)
        let old = try IncomingFile(copying: file)
        try Data("2000".utf8).write(to: file)
        let new = try IncomingFile(copying: file)
        precondition(old.url != new.url && old.url.lastPathComponent == new.url.lastPathComponent)
        let link = root.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        for url in [root, link] {
            do { _ = try IncomingFile(copying: url); fatalError("not a regular file") } catch {}
        }
        print("PASS  distinct same-name snapshots, reject folders and links")

        let incoming = try await Incoming.shared([
            NSItemProvider(object:"核对文件" as NSString),
            NSItemProvider(object:URL(string:"https://vault.example/report")! as NSURL)
        ])
        precondition(incoming.text == "核对文件\nhttps://vault.example/report", incoming.text)
        print("PASS  native text and URL providers")
        let imageURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
            .appendingPathComponent("ios/App/Assets.xcassets/Brand.imageset/Brand.png")
        let photo = TemporaryAsset()
        photo.source = imageURL
        photo.suggestedName = "示例.png"
        let fromPhoto = try await Incoming.shared([photo])
        let expected = try Data(contentsOf: imageURL)
        let actual = try Data(contentsOf: fromPhoto.files[0].url)
        precondition(fromPhoto.files[0].url.lastPathComponent == "示例.png" && actual == expected)
        print("PASS  simulated photo provider releases its file at callback return")
        var coordinationError: NSError?
        NSFileCoordinator().coordinate(readingItemAt: file, options: [], error: &coordinationError) { _ in }
        if let coordinationError, ProcessInfo.processInfo.environment["CV_ALLOW_UNAVAILABLE_COORDINATOR"] == "1" {
            #if os(macOS)
            RelayFolder.skipUnavailableCoordinator = true
            #endif
            print("SKIP  system file coordination unavailable: \(coordinationError.localizedDescription)")
        } else {
            let picked = try await Incoming.picked([file])
            precondition(picked.files.count == 1 && picked.files[0].bytes == 4)
            let provided = try await Incoming.shared([NSItemProvider(object:file as NSURL)])
            precondition(provided.files.count == 1 && provided.files[0].bytes == 4)
            let provider = NSItemProvider()
            provider.suggestedName = "示例.png"
            provider.registerFileRepresentation(forTypeIdentifier: UTType.png.identifier, fileOptions: [], visibility: .all) { reply in
                reply(imageURL, false, nil)
                return nil
            }
            let fileRep = try await Incoming.shared([provider])
            precondition(fileRep.files.first?.bytes == Int64(expected.count))
            print("PASS  native file and photo providers, coordinated picker copy")
        }

        let manual = CaptureModel(server: server)
        CaptureAccess.fixture = nil
        await manual.load()
        precondition(manual.phase == .editing && !manual.connectionError.isEmpty && !manual.destinationsReady)
        manual.note = "等待读取会话"
        manual.append(Incoming(files: [old]))
        precondition(!manual.canSend && manual.remainingAttachments > 0)
        await manual.send()
        precondition(TestEndpoint.uploads == 0 && TestEndpoint.posts.isEmpty)
        CaptureAccess.fixture = login
        await manual.load()
        precondition(manual.destinationsReady && manual.connectionError.isEmpty)
        precondition(manual.note == "等待读取会话" && manual.files.first?.id == old.id)
        precondition(manual.selection == nil && !manual.canSend && manual.remainingAttachments == 1)
        print("PASS  local attachments survive account retry, no implicit destination or upload")

        let interrupted = CaptureModel(server: server)
        await interrupted.load { _ in
            CaptureAccess.fixture = nil
            return Incoming(text: "旧账号的草稿", files: [old])
        }
        precondition(interrupted.phase == .loading && !interrupted.error.isEmpty && !interrupted.canSend)
        precondition(interrupted.account.isEmpty && interrupted.conversations.isEmpty)
        precondition(interrupted.files.isEmpty && interrupted.note.isEmpty && interrupted.next == nil)
        CaptureAccess.fixture = login
        await interrupted.load { _ in Incoming(text: "重新分享") }
        precondition(interrupted.phase == .editing && interrupted.note == "重新分享" && interrupted.files.isEmpty)
        precondition(interrupted.conversations.count == 1 && interrupted.selection == nil && TestEndpoint.posts.isEmpty)
        print("PASS  no stale account, destinations or files on interrupted load and retry")

        let model = CaptureModel(server: server)
        await model.load { _ in Incoming(text:"核对差异", files:[old, new]) }
        precondition(model.phase == .editing && model.account == "小林", model.error)
        precondition(!model.canSend && model.selection == nil && TestEndpoint.uploads == 0)
        await model.more()
        precondition(model.conversations.count == 2 && model.conversations[0].label != model.conversations[1].label)
        model.selection = model.conversations[0]
        model.append(Incoming(files:[new]))
        await model.send()
        precondition(model.phase == .editing && !model.error.isEmpty && TestEndpoint.uploads == 0)
        model.remove(new)
        model.append(Incoming(files:[new]))
        print("PASS  no automatic target, cursor pagination, disambiguation and server limits")
        await model.send()
        precondition(model.phase == .retry && !model.uncertain && TestEndpoint.offsets == [0], model.error)
        await model.send()
        precondition(model.uncertain && model.phase == .retry && TestEndpoint.posts.count == 1, model.error)
        model.note = "不应被发送"
        model.selection = model.conversations[1]
        await model.send()
        precondition(model.phase == .saved && TestEndpoint.messages.count == 1 && TestEndpoint.posts.count == 2, model.error)
        precondition(TestEndpoint.messages.values.first == "核对差异" && model.selection?.id == "conv_1")
        precondition(TestEndpoint.files == [Data("1000".utf8),Data("2000".utf8)])
        precondition(TestEndpoint.offsets == [0,2,0,2])
        print("PASS  resume at acknowledged chunk, frozen file bytes and one message after lost receipt")

        let fresh = CaptureModel(server: server)
        await fresh.load { _ in Incoming(text:"补充") }
        fresh.creating = true
        fresh.title = "周报"
        await fresh.send()
        precondition(fresh.phase == .retry, fresh.error)
        await fresh.send()
        precondition(fresh.phase == .saved && Set(TestEndpoint.creates).count == 1 && TestEndpoint.creates.count == 2, fresh.error)
        precondition(TestEndpoint.messages.count == 2)
        print("PASS  private conversation creation retry reuses its original request ID")

        let changed = CaptureModel(server: server)
        await changed.load { _ in Incoming(files:[old]) }
        changed.selection = changed.conversations.first
        TestEndpoint.renamed = true
        await changed.send()
        precondition(changed.phase == .retry && TestEndpoint.uploads == 2)
        let before = TestEndpoint.requests
        CaptureAccess.fixture = nil
        await changed.send()
        precondition(TestEndpoint.requests == before && changed.phase == .retry)
        print("PASS  changed destination and signed-out share session block new writes")

        let suppliedMovie = ProcessInfo.processInfo.environment["CV_VIDEO_FIXTURE"]
        let source = root.appendingPathComponent("source.mp4")
        let original: Data
        if let suppliedMovie {
            original = try Data(contentsOf: URL(fileURLWithPath: suppliedMovie))
        } else {
            original = Data(repeating: 0x37, count: 2 * TestEndpoint.videoChunk + 37)
        }
        try original.write(to: source)
        let movie = TemporaryAsset()
        movie.types = [.jpeg, .movie, .mpeg4Movie]
        movie.source = source
        movie.suggestedName = "样片.jpg"
        let shared = try await Incoming.shared([movie])
        precondition(movie.requested == UTType.mpeg4Movie.identifier)
        precondition(shared.files.first?.url.lastPathComponent == "样片.mp4" && shared.files.first?.isVideo == true)
        let savedBytes = try Data(contentsOf: shared.files[0].url)
        precondition(savedBytes == original)
        let second = TemporaryAsset()
        second.source = source
        second.types = [.movie]
        second.suggestedName = "第二段"
        var items = [Int]()
        let chosen = try await Incoming.media([movie, second], maximumBytes: Int64(original.count)) { items.append($0) }
        precondition(items == [1, 2] && chosen.files.map { $0.url.lastPathComponent } == ["样片.mp4", "第二段.mp4"])
        second.types = [.png, .quickTimeMovie]
        second.suggestedName = "随拍.MOV"
        let mov = try await Incoming.shared([second])
        precondition(mov.files[0].url.lastPathComponent == "随拍.MOV" && second.requested == UTType.quickTimeMovie.identifier)
        print("PASS  movie before poster, ordered videos, MP4/MOV names, provider lifetime")
        do {
            _ = try await Incoming.media([movie], maximumBytes: Int64(original.count - 1)) { _ in }
            fatalError("oversize video")
        } catch DesktopAPIError.unavailable(let text) { precondition(text.contains("上限")) }
        do {
            let unsupported = TemporaryAsset()
            unsupported.types = [.pdf]
            _ = try await Incoming.media([unsupported], maximumBytes: 500000) { _ in }
            fatalError("non-media item from photo picker")
        } catch DesktopAPIError.unavailable {}
        let empty = root.appendingPathComponent("empty.mov")
        try Data().write(to: empty)
        second.source = empty
        do {
            _ = try await Incoming.shared([second])
            fatalError("empty video")
        } catch DesktopAPIError.unavailable {}
        CaptureAccess.fixture = login
        TestEndpoint.renamed = false
        let blocked = CaptureModel(server: server)
        CaptureAccess.fixture = nil
        await blocked.load()
        blocked.append(shared)
        precondition(!blocked.canSend && blocked.attachmentIssue == nil)
        CaptureAccess.fixture = login
        await blocked.load()
        blocked.selection = blocked.conversations[0]
        precondition(!blocked.canSend && blocked.attachmentIssue != nil)
        await blocked.send()
        precondition(TestEndpoint.uploads == 2)
        blocked.remove(shared.files[0])
        precondition(blocked.files.isEmpty && blocked.attachmentIssue == nil && blocked.error.isEmpty)
        print("PASS  oversize, empty, non-media rejected without uploads; removal preserves the source")
        TestEndpoint.videoSize = original.count
        try await checkPhotos(root: root, server: server, photo: photo, movie: movie, image: expected, video: original)
        TestEndpoint.dropChunk = true
        TestEndpoint.dropMessage = true
        TestEndpoint.offsets = []
        let upload = CaptureModel(server: server)
        await upload.load()
        upload.append(chosen)
        precondition(upload.remainingAttachments == 0 && !upload.canSend)
        upload.remove(chosen.files[1])
        upload.selection = upload.conversations[0]
        precondition(upload.remainingAttachments == 1 && upload.canSend)
        let beforeMessages = TestEndpoint.messages.count
        await upload.send()
        precondition(upload.phase == .retry && !upload.uncertain && TestEndpoint.offsets == [0], upload.error)
        await upload.send()
        precondition(upload.phase == .retry && upload.uncertain, upload.error)
        await upload.send()
        precondition(upload.phase == .saved && upload.files.isEmpty, upload.error)
        precondition(TestEndpoint.messages.count == beforeMessages + 1 && TestEndpoint.uploads == 3)
        precondition(TestEndpoint.files.last == original)
        precondition(TestEndpoint.offsets == Array(stride(from: 0, to: original.count, by: TestEndpoint.videoChunk)))
        print("PASS  video-only message · \(original.count) bytes, \(TestEndpoint.offsets.count) chunks, 2 lost responses, 1 attachment, 1 message")

        try await checkTransfers(root: root, server: server, sample: shared, original: original, login: login)
        try await checkCloud(root: root, server: server, sample: shared, original: original)
    }

    @MainActor
    private static func checkPhotos(root: URL, server: ServerLocation, photo: TemporaryAsset,
                                    movie: TemporaryAsset, image: Data, video: Data) async throws {
        let before = (TestEndpoint.posts.count, TestEndpoint.uploads)
        let live = TemporaryAsset()
        live.source = photo.source
        live.types = [.quickTimeMovie, .livePhoto, .image, .png]
        live.suggestedName = "实况.MOV"
        var steps = [Int]()
        let result = try await Incoming.media([photo, movie, live, photo], maximumBytes: nil) { steps.append($0) }
        precondition(steps == [1, 2, 3, 4])
        precondition(result.files.map { $0.url.lastPathComponent } == ["示例.png", "样片.mp4", "实况.png", "示例.png"])
        precondition(result.files[0].url != result.files[3].url && result.files[1].isVideo)
        precondition(result.files[2].livePhotoStill && result.files[2].isImage && live.requested == UTType.png.identifier)
        let still = try await Incoming.shared([live])
        precondition(still.files[0].livePhotoStill && !still.files[0].isVideo && live.requested == UTType.png.identifier)
        live.types = [.livePhoto, .quickTimeMovie]
        live.requested = nil
        do {
            _ = try await Incoming.shared([live])
            fatalError("live photo motion leaked")
        } catch DesktopAPIError.unavailable(let text) { precondition(text.contains("静态") && live.requested == nil) }
        print("PASS  Photos ordered mixed media and duplicate names, Live Photo still only in both paths")

        let stalled = DelayedPhoto()
        let task = Task {
            try await Incoming.media([photo, stalled, movie], maximumBytes: nil) { _ in }
        }
        for _ in 0..<500 where !stalled.started { try await Task.sleep(nanoseconds: 2_000_000) }
        precondition(stalled.started)
        task.cancel()
        do { _ = try await task.value; fatalError("cancelled batch returned partial files") }
        catch is CancellationError {}
        precondition(stalled.download.isCancelled)
        stalled.finishLate(photo.source)
        print("PASS  cancel in-flight photo provider, discard incomplete batch and ignore late completion")

        let generic = TemporaryAsset()
        generic.source = photo.source
        generic.types = [.image]
        generic.suggestedName = "照片"
        let named = try await Incoming.media([generic], maximumBytes: Int64(image.count)) { _ in }
        precondition(named.files[0].url.lastPathComponent == "照片.png")
        let untouched = TemporaryAsset()
        untouched.source = photo.source
        do {
            _ = try await Incoming.shared([generic, untouched], maximumBytes: Int64(image.count - 1))
            fatalError("oversize photo accepted")
        } catch DesktopAPIError.unavailable(let text) { precondition(text.contains("上限") && untouched.requested == nil) }
        generic.source = root.appendingPathComponent("empty.png")
        try Data().write(to: generic.source)
        let retry = CaptureModel(server: server)
        await retry.load(sharing: [photo, generic])
        precondition(retry.phase == .loading && retry.files.isEmpty && !retry.canSend && retry.error.contains("为空"))
        generic.source = photo.source
        await retry.load(sharing: [photo, generic])
        precondition(retry.files.count == 2 && retry.error.isEmpty && retry.phase == .editing)
        print("PASS  generic image naming, share size gate, empty second photo leaves no partial draft, retry")

        let folder = root.appendingPathComponent("photos")
        let store = try TransferStore(root: folder)
        let setup = CaptureModel(server: server, store: store)
        await setup.load(sharing: [photo, movie])
        precondition(setup.files.count == 2 && !setup.canSend && setup.selection == nil, setup.error)
        let owner = setup.owner!
        TestEndpoint.offline = true
        defer { TestEndpoint.offline = false }
        let model = CaptureModel(server: server, store: store)
        await model.load(sharing: [movie, photo])
        precondition(model.cachedPicker && model.remainingAttachments == 0 && model.usesQueue)
        model.selection = model.conversations[0]
        await model.enqueue()
        let recovered = try TransferStore(root: folder)
        let jobs = try recovered.list(owner)
        precondition(jobs.count == 1 && jobs[0].files.count == 2 && jobs[0].state == .pending)
        let bytes = try jobs[0].files.map { try Data(contentsOf: recovered.url(jobs[0].id, $0)) }
        precondition(bytes == [video, image] && before == (TestEndpoint.posts.count, TestEndpoint.uploads))
        print("PASS  Photos share into one offline job, ordered exact movie and photo after queue reopen, no writes")
    }

    @MainActor
    private static func checkTransfers(root: URL, server: ServerLocation, sample: Incoming,
                                       original: Data, login: SharedLogin) async throws {
        let base = root.appendingPathComponent("outbox")
        let client = try await DesktopSession.current(for: server)
        let owner = TransferOwner(origin: server.url, userID: 42, username: "小林")
        let other = TransferOwner(origin: server.url, userID: 45, username: "小林")
        let previousPosts = TestEndpoint.posts.count
        let previousUploads = TestEndpoint.uploads
        do {
            let store = try TransferStore(root: base)
            let online = CaptureModel(server: server, store: store)
            await online.load()
            precondition(online.owner == owner && !online.offersGoogleCloud && !online.useGoogleCloud)
            TestEndpoint.offline = true
            let model = CaptureModel(server: server, store: store)
            await model.load { _ in sample }
            precondition(model.cachedPicker && model.usesQueue && model.conversations.count == 1)
            model.selection = model.conversations[0]
            await model.enqueue()
            await model.enqueue()
            precondition(model.queued && model.phase == .saved && model.files.isEmpty, model.error)
            let jobs = try store.list(owner)
            let others = try store.list(other)
            precondition(jobs.count == 1 && others.isEmpty && jobs[0].state == .pending)
            let wrongTag = try store.cached(server, tag: "another login")
            precondition(wrongTag == nil)
            let staged = try store.url(jobs[0].id, jobs[0].files[0])
            let local = try Data(contentsOf: staged)
            precondition(local == original && staged != sample.files[0].url)
            precondition(TestEndpoint.posts.count == previousPosts && TestEndpoint.uploads == previousUploads)
            let db = try Data(contentsOf: base.appendingPathComponent("queue.sqlite"))
            precondition(db.range(of: Data("cv_session=one".utf8)) == nil)
            precondition(db.range(of: Data("cv_csrf=test".utf8)) == nil)
            print("PASS  offline share, one durable enqueue, account isolation and credential-free SQLite")
        }
        TestEndpoint.offline = false
        do {
            let store = try TransferStore(root: base)
            var item = try store.list(owner)[0]
            let start = Date()
            item.recordFailure(URLError(.notConnectedToInternet), now: start)
            precondition(item.issue?.contains("网络不可用") == true && item.state == .waiting)
            precondition(item.nextAttempt == start.addingTimeInterval(5))
            item.resumeIfConnected()
            precondition(item.state == .pending && item.nextAttempt == nil)
            item.recordFailure(DesktopAPIError.http(429, "稍后重试"))
            item.resumeIfConnected()
            precondition(item.state == .waiting && item.nextAttempt != nil)
            item.recordFailure(URLError(.networkConnectionLost))
            item.pause()
            item.resumeIfConnected()
            precondition(item.state == .paused && item.nextAttempt == nil)
            try store.save(item)
            print("PASS  reconnect wakes only network retries, HTTP backoff and manual pause retained")
            let requests = TestEndpoint.requests
            try await TransferDelivery(item, store: store, session: client).run(server: server)
            precondition(TestEndpoint.requests == requests)
            item.retry()
            try store.save(item)
            TestEndpoint.accountID = 45
            do {
                try await TransferDelivery(item, store: store, session: client).run(server: server)
                fatalError("sent to another account")
            } catch DesktopAPIError.sessionChanged {}
            TestEndpoint.accountID = 42
            TestEndpoint.renamed = true
            do {
                try await TransferDelivery(item, store: store, session: client).run(server: server)
                fatalError("sent to renamed conversation")
            } catch DesktopAPIError.unavailable {}
            TestEndpoint.renamed = false
            precondition(TestEndpoint.uploads == previousUploads && TestEndpoint.posts.count == previousPosts)
            print("PASS  paused jobs stay paused, account and destination changes block before first byte")
        }
        TestEndpoint.dropChunk = true
        TestEndpoint.dropMessage = true
        TestEndpoint.offsets = []
        for attempt in 1...3 {
            // Recreate the store, model and transport between every attempt.
            let store = try TransferStore(root: base)
            let item = try store.list(owner)[0]
            let fresh = try await DesktopSession.current(for: server)
            let worker = TransferDelivery(item, store: store, session: fresh)
            do {
                try await worker.run(server: server, put: { path, bytes, headers in
                    var request = try await fresh.prepare("PUT", path, headers: headers)
                    request.httpBody = bytes
                    let data = try JSONSerialization.data(withJSONObject: TestEndpoint.reply(request))
                    let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    return try await fresh.checked(data, response)
                })
                precondition(attempt == 3)
            } catch {
                precondition(attempt != 3, error.localizedDescription)
                var persisted = try store.list(owner)[0]
                precondition(persisted.files[0].uploadID != nil)
                precondition(persisted.awaitingReceipt == (attempt == 2))
                precondition((persisted.files[0].attachmentID != nil) == (attempt == 2))
                persisted.recordFailure(error)
                precondition(persisted.state == .waiting && persisted.nextAttempt != nil)
                try store.save(persisted)
                precondition(FileManager.default.fileExists(atPath: store.directory(item.id).path))
            }
        }
        let reopened = try TransferStore(root: base)
        let receipt = try reopened.list(owner)[0]
        precondition(receipt.state == .delivered && receipt.files.isEmpty && !receipt.awaitingReceipt)
        precondition(!FileManager.default.fileExists(atPath: reopened.directory(receipt.id).path))
        precondition(TestEndpoint.posts.count == previousPosts + 2 && Set(TestEndpoint.posts.suffix(2)) == [receipt.messageID])
        precondition(TestEndpoint.uploads == previousUploads + 1 && TestEndpoint.files.last == original)
        precondition(TestEndpoint.offsets == Array(stride(from: 0, to: original.count, by: TestEndpoint.videoChunk)))
        print("PASS  durable resume after 2 lost receipts, single message, original bytes, automatic cleanup")
        let job = TransferJob(owner: owner, target: receipt.target, newTitle: "", note: "", sources: sample.files)
        CaptureAccess.fixture = nil
        do {
            try await reopened.insert(job, sources: sample.files, session: client)
            fatalError("stale login during staging")
        } catch DesktopAPIError.sessionChanged {}
        precondition(!FileManager.default.fileExists(atPath: reopened.directory(job.id).path))
        CaptureAccess.fixture = login
        try await reopened.insert(job, sources: sample.files, session: client)
        try reopened.delete(job)
        let remaining = try reopened.list(owner)
        precondition(remaining.count == 1 && !FileManager.default.fileExists(atPath: reopened.directory(job.id).path))
        let unchanged = try Data(contentsOf: sample.files[0].url)
        precondition(unchanged == original)
        print("PASS  interrupted admission rolls back, removal preserves original and previous receipt")
        try await checkRelay(root: root, server: server, sample: sample, original: original,
                             target: receipt.target!, owner: owner, other: other, session: client)
    }

    @MainActor
    private static func checkRelay(root: URL, server: ServerLocation, sample: Incoming, original: Data,
                                   target: Destination, owner: TransferOwner, other: TransferOwner,
                                   session: DesktopSession) async throws {
        let fm = FileManager.default
        let drive = root.appendingPathComponent("test-drive", isDirectory: true)
        try fm.createDirectory(at: drive, withIntermediateDirectories: false)
        let untouched = drive.appendingPathComponent("keep.txt")
        try Data("keep".utf8).write(to: untouched)
        let mac = try await RelayPairing.connect(drive, owner: owner, code: nil)
        do {
            _ = try await RelayPairing.connect(drive, owner: other, code: mac.code)
            fatalError("paired with a different account")
        } catch DesktopAPIError.sessionChanged {}
        let phone = try await RelayPairing.connect(drive, owner: owner, code: mac.code)
        precondition(phone.channel == mac.channel)
        let folder = try RelayFolder(root: drive, secret: phone.secret, owner: owner)
        let phoneStore = try TransferStore(root: root.appendingPathComponent("phone"))
        let macRoot = root.appendingPathComponent("mac")
        let journal = try TransferStore(root: macRoot)
        var job = TransferJob(owner: owner, target: target, newTitle: "", note: "", sources: sample.files)
        job.relayChannel = phone.channel
        try await phoneStore.insert(job, sources: sample.files, session: session)
        let writes = TestEndpoint.uploads
        let messages = TestEndpoint.messages.count
        let reads = TestEndpoint.requests
        do {
            try await TransferDelivery(job, store: phoneStore, session: session).run(server: server)
            fatalError("phone must not send a Mac job")
        } catch DesktopAPIError.unavailable {}
        TestEndpoint.offline = true
        try await RelaySender.advance(job, store: phoneStore, session: session, pairing: phone)
        let waiting = try phoneStore.list(owner)[0]
        precondition(waiting.state == .handedOff && fm.fileExists(atPath: phoneStore.directory(job.id).path))
        let ids = try folder.available()
        precondition(ids == [job.id])
        let packet = folder.packet(job.id)
        let sealed = try Data(contentsOf: packet)
        for hidden in ["样片.mp4", "cv_session", "conv_1", "小林", "vault.example"] {
            precondition(sealed.range(of: Data(hidden.utf8)) == nil)
        }
        precondition(sealed.range(of: original.prefix(64)) == nil)
        try await RelaySender.advance(waiting, store: phoneStore, session: session, pairing: phone)
        let unchanged = try Data(contentsOf: packet)
        precondition(unchanged == sealed && TestEndpoint.requests == reads)
        print("PASS  paired folder and identity, encrypted phone handoff, no direct request, original retained")
        let stage = macRoot.appendingPathComponent("reject")
        for kind in 0..<3 {
            var bad = sealed
            if kind == 0 { bad[bad.count - 1] ^= 1 }
            else if kind == 1 { bad.removeLast() }
            else { bad.append(1) }
            try bad.write(to: packet)
            do { _ = try folder.receive(job.id, into: stage); fatalError("accepted damaged file") }
            catch { precondition(!fm.fileExists(atPath: stage.path)) }
        }
        try sealed.write(to: packet)
        let empty = try journal.list(owner)
        precondition(empty.isEmpty && TestEndpoint.requests == reads)
        print("PASS  modified, truncated and oversized packets rejected before any upload")
        TestEndpoint.offline = false
        TestEndpoint.dropChunk = true
        TestEndpoint.dropMessage = true
        TestEndpoint.offsets = []
        TestEndpoint.accountID = other.userID
        do {
            _ = try await RelayReceiver.process(job.id, pairing: mac, store: journal, session: session,
                                                server: server, retry: false) { _, _ in }
            fatalError("Mac login changed")
        } catch DesktopAPIError.sessionChanged {}
        precondition(TestEndpoint.uploads == writes)
        TestEndpoint.accountID = owner.userID
        for turn in 1...3 {
            let reopened = try TransferStore(root: macRoot)
            let result = try await RelayReceiver.process(job.id, pairing: mac, store: reopened, session: session,
                                                         server: server, retry: turn != 1) { _, _ in }
            let ack = try folder.receipt(waiting)
            if turn < 3 {
                precondition(result.state == .waiting && ack == nil, result.issue ?? "bad retry")
                try await RelaySender.advance(waiting, store: phoneStore, session: session, pairing: phone)
                let pending = try phoneStore.find(job.id, owner: owner)
                precondition(pending?.state == .handedOff && pending?.issue == RelayFolder.Notice.retry.message)
                precondition(fm.fileExists(atPath: phoneStore.directory(job.id).path))
                precondition(fm.fileExists(atPath: packet.path))
            } else {
                precondition(result.state == .delivered && ack == target)
                precondition(!fm.fileExists(atPath: packet.path))
            }
        }
        precondition(TestEndpoint.uploads == writes + 1 && TestEndpoint.files.last == original)
        precondition(TestEndpoint.messages.count == messages + 1)
        precondition(TestEndpoint.offsets == Array(stride(from: 0, to: original.count, by: TestEndpoint.videoChunk)))
        print("PASS  Mac relaunch after lost chunk and message replies, one upload, one verified message")
        let after = TestEndpoint.requests
        try sealed.write(to: packet)
        _ = try await RelayReceiver.process(job.id, pairing: mac, store: journal, session: session,
                                            server: server, retry: true) { _, _ in }
        precondition(TestEndpoint.requests == after)
        try await RelaySender.advance(waiting, store: phoneStore, session: session, pairing: phone)
        let delivered = try phoneStore.list(owner)[0]
        let remaining = try fm.contentsOfDirectory(atPath: drive.path)
        precondition(remaining.count == 2 && remaining.contains("keep.txt"))
        precondition(delivered.state == .delivered && delivered.target == target && delivered.files.isEmpty)
        precondition(!fm.fileExists(atPath: phoneStore.directory(job.id).path))
        precondition(!fm.fileExists(atPath: journal.directory(job.id).path))
        let originalAfter = try Data(contentsOf: sample.files[0].url)
        precondition(originalAfter == original)
        print("PASS  duplicate packet returns receipt without new request, both copies removed, unrelated files intact")
    }

    @MainActor
    private static func checkCloud(root: URL, server: ServerLocation, sample: Incoming, original: Data) async throws {
        let path = "/upload/storage/v1/b/cv-test/o?upload_id=test"
        for bad in ["http://storage.googleapis.com" + path, "https://storage.googleapis.com.evil" + path,
                    "https://storage.googleapis.com:443" + path, "https://user@storage.googleapis.com" + path,
                    "https://storage.googleapis.com/oauth?upload_id=test", "https://storage.googleapis.com/upload/storage/v1/b/cv-test/o"] {
            precondition((try? GoogleCloudChunk.request(bad, size: 1)) == nil)
        }
        TestEndpoint.cloudEnabled = true
        defer { TestEndpoint.cloudEnabled = false }
        let base = root.appendingPathComponent("cloud-queue")
        let store = try TransferStore(root: base)
        let model = CaptureModel(server: server, store: store)
        await model.load { _ in sample }
        precondition(model.offersGoogleCloud && !model.useGoogleCloud)
        model.selection = model.conversations[0]
        model.uploadRoute = .google
        model.remove(sample.files[0])
        precondition(!model.useGoogleCloud)
        model.append(sample)
        model.uploadRoute = .google
        await model.enqueue()
        precondition(model.queued, model.error)
        let owner = model.owner!
        let session = try await DesktopSession.current(for: server)
        let start = TestEndpoint.messages.count
        let writes = TestEndpoint.uploads
        let job = try store.list(owner)[0]
        precondition(job.usesGoogleCloud == true && job.relayChannel == nil)
        do {
            try await TransferDelivery(job, store: store, session: session).run(server: server)
            preconditionFailure("cloud job fell back to direct transfer")
        } catch DesktopAPIError.unavailable {}
        var puts = 0
        let upload: TransferDelivery.CloudUpload = { request, bytes in
            precondition(request.url?.host == "storage.googleapis.com" && request.httpMethod == "PUT")
            precondition(!request.httpShouldHandleCookies && request.value(forHTTPHeaderField: "Cookie") == nil)
            precondition(request.value(forHTTPHeaderField: "Authorization") == nil)
            precondition(request.value(forHTTPHeaderField: "Origin") == nil)
            precondition(request.value(forHTTPHeaderField: "X-CSRF-Token") == nil)
            precondition(request.value(forHTTPHeaderField: "Content-Length") == String(bytes.count))
            TestEndpoint.cloudPart = bytes
            puts += 1
            if puts == 1 { throw URLError(.networkConnectionLost) }
            return HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        }
        TestEndpoint.accountID += 1
        do {
            try await TransferDelivery(job, store: store, session: session).run(server: server, cloudUpload: upload)
            preconditionFailure("wrong account reached cloud")
        } catch DesktopAPIError.sessionChanged {}
        TestEndpoint.accountID -= 1
        precondition(puts == 0 && TestEndpoint.uploads == writes)
        TestEndpoint.dropCloudCommit = true
        for attempt in 0...2 {
            let reopened = try TransferStore(root: base)
            let current = try reopened.list(owner)[0]
            let worker = TransferDelivery(current, store: reopened, session: session)
            do {
                try await worker.run(server: server, cloudUpload: upload)
                precondition(attempt == 2 && worker.job.state == .delivered)
            } catch let e as URLError {
                precondition(attempt < 2 && puts == 1 && e.code == .networkConnectionLost)
            }
            let json = try JSONEncoder().encode(worker.job)
            precondition(json.range(of: Data("private-ticket".utf8)) == nil)
        }
        let expected = (original.count + TestEndpoint.videoChunk - 1) / TestEndpoint.videoChunk
        precondition(puts == expected && TestEndpoint.files.last == original && TestEndpoint.cloudPart == nil)
        precondition(TestEndpoint.messages.count == start + 1 && TestEndpoint.uploads == writes + 1)
        print("PASS  Google Cloud · \(puts) isolated PUTs, lost PUT and commit responses, one verified video, no direct fallback")
    }
}
