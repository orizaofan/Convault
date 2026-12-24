import CryptoKit
import Darwin
import Foundation
import UniformTypeIdentifiers

private func captureError(_ message: String) -> DesktopAPIError { .unavailable(message) }

private func hex<D: Digest>(_ digest: D) -> String {
    digest.map { String(format: "%02x", $0) }.joined()
}

// Keep file reads and hashing off the AppKit thread. A retry may resume a large file near its end.
private actor CaptureReader {
    struct Stamp: Equatable {
        let device: dev_t
        let inode: ino_t
        let size: Int64
        let modified, changed: timespec
        init(_ s: stat) throws {
            guard s.st_mode & S_IFMT == S_IFREG else { throw captureError("请选择普通文件。") }
            device = s.st_dev
            inode = s.st_ino
            size = s.st_size
            modified = s.st_mtimespec
            changed = s.st_ctimespec
        }

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.device == rhs.device && lhs.inode == rhs.inode && lhs.size == rhs.size
                && lhs.modified.tv_sec == rhs.modified.tv_sec && lhs.modified.tv_nsec == rhs.modified.tv_nsec
                && lhs.changed.tv_sec == rhs.changed.tv_sec && lhs.changed.tv_nsec == rhs.changed.tv_nsec
        }
    }

    nonisolated let stamp: Stamp
    private let file: FileHandle
    private let url: URL
    private var hasher = SHA256()
    private var offset: Int64 = 0

    private init(url: URL, file: FileHandle, stamp: Stamp) {
        self.url = url
        self.file = file
        self.stamp = stamp
    }

    static func open(_ url: URL) async throws -> CaptureReader {
        try Task.checkCancellation()
        let fd = Darwin.open(url.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var metadata = stat()
        guard fstat(fd, &metadata) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        return try CaptureReader(url: url, file: file, stamp: Stamp(metadata))
    }

    private func read(_ count: Int) throws -> Data {
        try Task.checkCancellation()
        guard let bytes = try file.read(upToCount: count), !bytes.isEmpty else {
            throw captureError("文件长度已变更，请重新收集。")
        }
        hasher.update(data: bytes)
        offset += Int64(bytes.count)
        return bytes
    }

    func readPrefix(through end: Int64) throws {
        while offset < end {
            try autoreleasepool { _ = try read(Int(min(1_048_576, end - offset))) }
        }
    }

    func nextChunk(limit: Int) throws -> (bytes: Data, digest: String) {
        let bytes = try read(limit)
        return (bytes, hex(SHA256.hash(data: bytes)))
    }

    func finish() throws -> String {
        var held = stat()
        var selected = stat()
        guard offset == stamp.size, fstat(file.fileDescriptor, &held) == 0, stat(url.path, &selected) == 0,
              try Stamp(held) == stamp, try Stamp(selected) == stamp else {
            throw captureError("文件在上传期间已变更，请重新收集。")
        }
        return hex(hasher.finalize())
    }
}

@MainActor
final class BatchCaptureAPI {
    private struct Conversation: Decodable { let id: String; let title: String }
    private struct ConversationPage: Decodable { let items: [Conversation]; let nextCursor: String? }
    private struct Upload: Decodable {
        struct Options: Decodable { let maxChunkBytes: Int; let recommendedChunkBytes: Int? }
        let uploadId, status, conversationId: String
        let declaredSizeBytes, receivedBytes: Int64
        let attachmentId, sha256: String?
        let upload: Options?
    }
    private struct FileKey: Hashable { let url: URL; let conversationID: String }
    private struct Pending { let id: String; let stamp: CaptureReader.Stamp }
    private var pending: [FileKey: Pending] = [:]
    private var active = Set<FileKey>()
    private var discarded = false
    private let session: DesktopSession
    private let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    init(session: DesktopSession) { self.session = session }

    func conversations(cursor: String?) async throws -> (items: [(id: String, title: String)], next: String?) {
        var query = [URLQueryItem(name: "archived", value: "exclude"), URLQueryItem(name: "limit", value: "200")]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        let data = try await session.data("GET", "/api/conversations", query: query)
        let page = try decoder.decode(ConversationPage.self, from: data)
        return (page.items.map { ($0.id, $0.title) }, page.nextCursor)
    }

    private func json(_ method: String, _ path: String, _ payload: [String: Any]) async throws -> Data {
        let data = try JSONSerialization.data(withJSONObject: payload)
        return try await session.data(method, path, body: data, headers: ["Content-Type": "application/json"])
    }

    private func checkActive() throws {
        try Task.checkCancellation()
        if discarded { throw CancellationError() }
    }

    private func validate(_ state: Upload, key: FileKey, size: Int64) throws {
        guard Self.isID(state.uploadId), state.conversationId == key.conversationID, state.declaredSizeBytes == size,
              (0...size).contains(state.receivedBytes) else { throw captureError("服务器返回的文件上传进度无效。") }
    }

    // Convault's API identifiers are opaque single path segments, including those on self-hosted instances.
    private static func isID(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0)
            || (97...122).contains($0) || $0 == 45 || $0 == 95 }
    }

    private func startOrResume(_ key: FileKey, stamp: CaptureReader.Stamp) async throws -> Upload {
        if let previous = pending[key] {
            guard previous.stamp == stamp else { throw captureError("文件自上次上传后已变更，请重新收集。") }
            do {
                let data = try await session.data("GET", "/api/upload-sessions/\(previous.id)")
                let state = try decoder.decode(Upload.self, from: data)
                try validate(state, key: key, size: stamp.size)
                guard state.uploadId == previous.id else { throw captureError("上传记录不一致，请重试。") }
                switch state.status {
                case "ready", "pending": return state
                case "cancelled", "expired", "failed": break
                default: throw captureError("该文件的上传状态已变更，请重新收集。")
                }
            } catch DesktopAPIError.http(404, _) {
                // A self-hosted instance may already have swept the old staging record.
            }
        }
        try checkActive()
        var payload: [String: Any] = ["filename": key.url.lastPathComponent, "size_bytes": stamp.size]
        // Some share hosts expose the file extension without a MIME mapping.
        // This is a hint only. Convault still inspects the uploaded bytes.
        let ext = key.url.pathExtension.lowercased()
        let videoTypes = ["mp4": "video/mp4", "mov": "video/quicktime", "webm": "video/webm", "m4v": "video/x-m4v"]
        if let mime = UTType(filenameExtension: ext)?.preferredMIMEType ?? videoTypes[ext] {
            payload["mime_type"] = mime
        }
        let data = try await json("POST", "/api/conversations/\(key.conversationID)/upload-sessions", payload)
        let state = try decoder.decode(Upload.self, from: data)
        try validate(state, key: key, size: stamp.size)
        if discarded {
            _ = try? await session.data("DELETE", "/api/upload-sessions/\(state.uploadId)")
            throw CancellationError()
        }
        pending[key] = Pending(id: state.uploadId, stamp: stamp)
        return state
    }

    typealias ChunkTransport = @MainActor (String, Data, [String: String]) async throws -> Data

    func upload(url: URL, conversationID: String, resuming: String? = nil,
                onSession: ((String) throws -> Void)? = nil, put: ChunkTransport? = nil,
                progress: @escaping (Int64, Int64) -> Void) async throws -> String {
        try checkActive()
        guard url.isFileURL, Self.isID(conversationID) else { throw captureError("文件或目标会话无效。") }
        let key = FileKey(url: url.standardizedFileURL, conversationID: conversationID)
        guard active.insert(key).inserted else { throw captureError("正在上传这个文件。") }
        defer { active.remove(key) }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let reader = try await CaptureReader.open(url)
        let size = reader.stamp.size
        if let resuming {
            guard Self.isID(resuming) else { throw captureError("本机上传编号无效。") }
            pending[key] = Pending(id: resuming, stamp: reader.stamp)
        }
        let state = try await startOrResume(key, stamp: reader.stamp)
        try onSession?(state.uploadId)
        try checkActive()
        guard state.status == "pending" || (state.status == "ready" && state.receivedBytes == size) else {
            throw captureError("服务器未返回可继续的文件上传记录。")
        }
        let path = "/api/upload-sessions/\(state.uploadId)"
        var offset = state.receivedBytes
        progress(offset, size)
        // Reconstruct the digest of bytes already acknowledged. The same reader then hashes each new chunk.
        try await reader.readPrefix(through: offset)
        let limit = min(state.upload?.recommendedChunkBytes ?? 4_194_304,
                        state.upload?.maxChunkBytes ?? 4_194_304, 4_194_304)
        guard limit > 0 else { throw captureError("服务器返回的分块大小无效。") }
        while offset < size {
            try checkActive()
            let chunk = try await reader.nextChunk(limit: Int(min(Int64(limit), size - offset)))
            let endpoint = "\(path)/chunks/\(offset)"
            let headers = ["Content-Type": "application/octet-stream", "X-Chunk-SHA256": chunk.digest]
            let data: Data
            if let put {
                data = try await put(endpoint, chunk.bytes, headers)
            } else {
                data = try await session.data("PUT", endpoint, body: chunk.bytes, headers: headers)
            }
            let reply = try decoder.decode(Upload.self, from: data)
            try validate(reply, key: key, size: size)
            guard reply.uploadId == state.uploadId, reply.status == "pending",
                  reply.receivedBytes == offset + Int64(chunk.bytes.count) else {
                throw captureError("服务器未确认当前分块，请重试以恢复进度。")
            }
            offset = reply.receivedBytes
            progress(offset, size)
        }
        let digest = try await reader.finish()
        try checkActive()
        let result = try await json("POST", "\(path)/complete", ["sha256": digest])
        let reply = try decoder.decode(Upload.self, from: result)
        try validate(reply, key: key, size: size)
        guard reply.uploadId == state.uploadId, reply.status == "ready", reply.receivedBytes == size,
              reply.sha256 == digest, let attachment = reply.attachmentId, Self.isID(attachment) else {
            throw captureError("服务器未确认文件校验结果，请重试。")
        }
        return attachment
    }

    func postMessage(conversationID: String, text: String, attachmentIDs: [String], messageID: String) async throws {
        struct Receipt: Decodable {
            struct Attachment: Decodable { let id: String }
            let id, conversationId, clientMessageId, text: String
            let attachments: [Attachment]
        }
        try checkActive()
        guard Self.isID(conversationID), !messageID.isEmpty else { throw captureError("目标会话或保存编号无效。") }
        let data = try await json("POST", "/api/conversations/\(conversationID)/messages", [
            "text": text, "attachment_ids": attachmentIDs, "client_message_id": messageID
        ])
        let receipt = try decoder.decode(Receipt.self, from: data)
        guard !receipt.id.isEmpty, receipt.conversationId == conversationID, receipt.clientMessageId == messageID,
              receipt.text == text.replacingOccurrences(of: "\r\n", with: "\n"),
              Set(receipt.attachments.map(\.id)) == Set(attachmentIDs) else {
            throw captureError("服务器未确认这条消息，请重试以核对结果。")
        }
        pending.removeAll()
    }

    // A definite server rejection can name one previously staged attachment that is no longer usable.
    func forgetUpload(url: URL, conversationID: String) {
        pending.removeValue(forKey: FileKey(url: url.standardizedFileURL, conversationID: conversationID))
    }

    func discardUpload(url: URL, conversationID: String) async {
        let key = FileKey(url: url.standardizedFileURL, conversationID: conversationID)
        if let upload = pending.removeValue(forKey: key) {
            _ = try? await session.data("DELETE", "/api/upload-sessions/\(upload.id)")
        }
    }

    func discard() async {
        discarded = true
        let uploads = pending.values.map(\.id)
        pending.removeAll()
        for id in uploads { _ = try? await session.data("DELETE", "/api/upload-sessions/\(id)") }
    }
}
