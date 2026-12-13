// Compile with the real batch uploader and an in-memory HTTP transport.
// xcrun swiftc macos/Sources/BatchCaptureAPI.swift macos/Tests/BatchCaptureChecks.swift -o /tmp/ConvaultBatchChecks && /tmp/ConvaultBatchChecks
import CryptoKit
import Foundation

enum DesktopAPIError: Error {
    case http(Int, String)
    case unavailable(String)
}

@MainActor final class DesktopSession {
    struct Upload {
        let id: String
        let name: String
        let size: Int
        var bytes = Data()
        var ready = false
        var sha: String { SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() }
        var object: [String: Any] {
            var out: [String: Any] = [
                "upload_id": id, "conversation_id": "conv_demo", "declared_size_bytes": size,
                "status": ready ? "ready" : "pending", "received_bytes": bytes.count,
                "upload": ["max_chunk_bytes": 3, "recommended_chunk_bytes": 2],
            ]
            if ready {
                out["sha256"] = sha
                out["attachment_id"] = "att_" + id
            }
            return out
        }
    }
    var uploads: [String: Upload] = [:]
    var deleted: [String] = []
    var offsets: [String: [Int]] = [:]
    var dropChunkReplyFor = Set<String>()
    var dropCompleteFor = Set<String>()
    var sendKeys = Set<String>()
    var sendCount = 0
    var dropFirstReceipt = true

    func data(
        _ method: String, _ endpoint: String, query: [URLQueryItem] = [], body: Data? = nil,
        headers: [String: String] = [:]
    ) async throws -> Data {
        let path = endpoint.split(separator: "/").map(String.init)
        func result(_ object: Any) throws -> Data { try JSONSerialization.data(withJSONObject: object) }
        func payload() throws -> [String: Any] {
            precondition(headers["Content-Type"] == "application/json")
            return try JSONSerialization.jsonObject(with: body!) as! [String: Any]
        }
        if path == ["api", "conversations"] {
            precondition(query.contains(URLQueryItem(name: "archived", value: "exclude")))
            let second = query.contains(URLQueryItem(name: "cursor", value: "next+page"))
            return try result([
                "items": [["id": second ? "conv_2" : "conv_demo", "title": "中文"]],
                "next_cursor": second ? NSNull() as Any : "next+page",
            ])
        }
        if path.last == "messages" {
            precondition(method == "POST")
            let args = try payload()
            let key = args["client_message_id"] as! String
            let ids = args["attachment_ids"] as! [String]
            precondition(ids.allSatisfy { id in uploads.values.contains { $0.ready && "att_" + $0.id == id } })
            sendKeys.insert(key)
            sendCount += 1
            if dropFirstReceipt {
                dropFirstReceipt = false
                throw URLError(.networkConnectionLost)
            }
            return try result([
                "id": "msg_result", "conversation_id": "conv_demo", "client_message_id": key,
                "text": args["text"] as! String,
                "attachments": ids.map { ["id": $0] },
            ])
        }
        if path.last == "upload-sessions" {
            let args = try payload()
            let upload = Upload(
                id: "up_\(uploads.count+1)", name: args["filename"] as! String, size: args["size_bytes"] as! Int)
            uploads[upload.id] = upload
            return try result(upload.object)
        }
        guard var upload = uploads[path[2]] else { throw DesktopAPIError.http(404, "Unknown upload") }
        if method == "DELETE" {
            deleted.append(upload.id)
            return try result([:])
        }
        if method == "GET" { return try result(upload.object) }
        if path.last == "complete" {
            let args = try payload()
            precondition(args["sha256"] as? String == upload.sha && upload.bytes.count == upload.size)
            upload.ready = true
            uploads[upload.id] = upload
            if dropCompleteFor.remove(upload.name) != nil { throw URLError(.networkConnectionLost) }
        } else {
            precondition(method == "PUT" && path[3] == "chunks" && Int(path[4]) == upload.bytes.count)
            offsets[upload.name, default: []].append(upload.bytes.count)
            let bytes = body!
            let sha = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            precondition(bytes.count <= 2 && headers["X-Chunk-SHA256"] == sha)
            upload.bytes.append(bytes)
            uploads[upload.id] = upload
            if dropChunkReplyFor.remove(upload.name) != nil { throw URLError(.networkConnectionLost) }
        }
        return try result(upload.object)
    }
}

@main struct BatchCaptureChecks {
    @MainActor static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let session = DesktopSession()
        let api = BatchCaptureAPI(session: session)
        let first = try await api.conversations(cursor: nil)
        let second = try await api.conversations(cursor: first.next)
        precondition(first.items[0].id == "conv_demo" && second.items[0].id == "conv_2" && second.next == nil)
        func file(_ name: String, _ data: String) throws -> URL {
            let url = root.appendingPathComponent(name)
            try Data(data.utf8).write(to: url)
            return url
        }
        func upload(_ url: URL) async throws -> String {
            try await api.upload(url: url, conversationID: "conv_demo") { size, total in precondition(size <= total) }
        }
        let a = try file("A.txt", "ABCDEFG")
        let b = try file("B.txt", "中文")
        let c = try file("零.txt", "")
        session.dropChunkReplyFor.insert("A.txt")
        do {
            _ = try await upload(a)
            fatalError("expected lost chunk ACK")
        } catch is URLError {}
        let aid = try await upload(a)
        precondition(session.offsets["A.txt"] == [0, 2, 4, 6])
        session.dropCompleteFor.insert("B.txt")
        do {
            _ = try await upload(b)
            fatalError("expected lost completion ACK")
        } catch is URLError {}
        let bid = try await upload(b)
        precondition(session.offsets["B.txt"] == [0, 2, 4])
        let cid = try await upload(c)
        precondition(session.uploads.count == 3 && session.sendCount == 0 && session.offsets["零.txt"] == nil)
        // The server may explicitly reject just one attachment after its staging lifetime.
        api.forgetUpload(url: c, conversationID: "conv_demo")
        let replacement = try await upload(c)
        precondition(replacement != cid && session.uploads.count == 4)
        let messageID = UUID().uuidString
        let ids = [aid, bid, replacement]
        do {
            try await api.postMessage(conversationID: "conv_demo", text: "说明", attachmentIDs: ids, messageID: messageID)
            fatalError("expected lost message ACK")
        } catch is URLError {}
        try await api.postMessage(conversationID: "conv_demo", text: "说明", attachmentIDs: ids, messageID: messageID)
        precondition(session.sendCount == 2 && session.sendKeys == [messageID])
        let changed = try file("版本.txt", "before")
        session.dropChunkReplyFor.insert("版本.txt")
        do {
            _ = try await upload(changed)
            fatalError("expected lost ACK")
        } catch is URLError {}
        try Data("after".utf8).write(to: changed, options: .atomic)
        do {
            _ = try await upload(changed)
            fatalError("accepted changed file")
        } catch DesktopAPIError.unavailable {}
        precondition(session.offsets["版本.txt"] == [0])
        await api.discardUpload(url: changed, conversationID: "conv_demo")
        precondition(session.deleted.count == 1)
        _ = try await upload(changed)
        await api.discard()
        precondition(session.deleted.count == 2)
        do {
            _ = try await upload(a)
            fatalError("reopened discarded draft")
        } catch is CancellationError {}
        print(
            "PASS: paginated destinations; chunk and whole-file verification; chunk/complete/message ACK recovery; empty file; mutation guard; discard."
        )
    }
}
