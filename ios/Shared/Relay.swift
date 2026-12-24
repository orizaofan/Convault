import Foundation
import CryptoKit

// A selected iCloud Drive folder is only a transport. The phone serializes
// fresh jobs, never login material, file paths or server-issued upload IDs.
// A single opaque packet can arrive in any order relative to other packets.
struct RelayFolder {
    let root: URL
    private let key: SymmetricKey
    let owner: TransferOwner
    let channel: String
    private static let block = 1_048_576
    private static let overhead = 28 // CryptoKit combined AES.GCM nonce + tag
    static let invalid = DesktopAPIError.unavailable("接力文件不完整或配对不匹配，请检查两端的文件夹和配对码。")

    init(root: URL, secret: Data, owner: TransferOwner) throws {
        guard root.isFileURL, secret.count == 32 else { throw Self.invalid }
        self.root = root
        self.owner = owner
        key = SymmetricKey(data: secret)
        channel = SHA256.hash(data: secret).prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    private var prefix: String { "cv1-" + channel + "-" }
    private func url(_ name: String) -> URL { root.appendingPathComponent(prefix + name) }
    func packet(_ id: UUID) -> URL { url(id.uuidString + ".cvrelay") }
    private func ack(_ id: UUID) -> URL { url(id.uuidString + ".cvdone") }

    private func notice(_ id: UUID) -> URL { url(id.uuidString + ".cvstatus") }
    #if CAPTURE_TEST && os(macOS)
    static var skipUnavailableCoordinator = false
    #endif

    // The coordinator can block on file-provider downloads. Call all folder
    // operations off the main thread, keeping the security scope until return.
    private func coordinated<T>(_ path: URL, writing: Bool = false, _ action: (URL) throws -> T) throws -> T {
        try Task.checkCancellation()
        #if CAPTURE_TEST && os(macOS)
        if Self.skipUnavailableCoordinator { return try action(path) }
        #endif
        if !writing, path != root,
           let status = try? path.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey]).ubiquitousItemDownloadingStatus,
           status == .notDownloaded {
            try FileManager.default.startDownloadingUbiquitousItem(at: path)
        }
        var problem: NSError?
        var result: Result<T, Error>?
        let coordinator = NSFileCoordinator()
        if writing {
            coordinator.coordinate(writingItemAt: path, options: .forReplacing, error: &problem) { local in
                result = Result { try action(local) }
            }
        } else {
            coordinator.coordinate(readingItemAt: path, options: [], error: &problem) { local in
                result = Result { try action(local) }
            }
        }
        if let problem { throw problem }
        guard let result else { throw Self.invalid }
        return try result.get()
    }

    private func seal(_ data: Data, _ purpose: String) throws -> Data {
        guard let bytes = try AES.GCM.seal(data, using: key, authenticating: Data((prefix + purpose).utf8)).combined
        else { throw Self.invalid }
        return bytes
    }

    private func open(_ data: Data, _ purpose: String) throws -> Data {
        do {
            return try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key,
                                    authenticating: Data((prefix + purpose).utf8))
        } catch { throw Self.invalid }
    }

    private func write<T: Encodable>(_ value: T, at path: URL) throws {
        let bytes = try seal(JSONEncoder().encode(value), path.lastPathComponent)
        try coordinated(path, writing: true) { try bytes.write(to: $0, options: .atomic) }
    }

    private func read<T: Decodable>(_ type: T.Type, at path: URL) throws -> T {
        try coordinated(path) { file in
            let handle = try Self.reader(file)
            defer { try? handle.close() }
            let bytes = try handle.read(upToCount: Self.block + 1) ?? Data()
            guard bytes.count <= Self.block else { throw Self.invalid }
            return try JSONDecoder().decode(type, from: open(bytes, path.lastPathComponent))
        }
    }

    private static func reader(_ path: URL) throws -> FileHandle {
        let values = try path.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { throw invalid }
        return try FileHandle(forReadingFrom: path)
    }

    func invite() throws { try write(owner, at: url("pair.cvlink")) }
    func verifyInvite() throws {
        guard try read(TransferOwner.self, at: url("pair.cvlink")) == owner else { throw DesktopAPIError.sessionChanged }
    }

    func available() throws -> [UUID] {
        let entries = try coordinated(root) { try FileManager.default.contentsOfDirectory(at: $0, includingPropertiesForKeys: nil) }
        return entries.compactMap { entry -> UUID? in
            var name = entry.lastPathComponent
            if name.hasPrefix("."), name.hasSuffix(".icloud") { name = String(name.dropFirst().dropLast(7)) }
            guard name.hasPrefix(prefix), name.hasSuffix(".cvrelay"),
                  let id = UUID(uuidString: String(name.dropFirst(prefix.count).dropLast(8))),
                  name == packet(id).lastPathComponent else { return nil }
            return id
        }.sorted { $0.uuidString < $1.uuidString }
    }

    private func check(_ job: TransferJob, id: UUID) throws {
        guard job.id == id, job.owner == owner, job.relayChannel == channel, job.usesGoogleCloud != true,
              job.state == .pending, !job.awaitingReceipt,
              job.target != nil || !job.newTitle.isEmpty,
              !job.files.isEmpty, Set(job.files.map(\.id)).count == job.files.count,
              job.files.allSatisfy({ $0.uploadID == nil && $0.attachmentID == nil && $0.bytes >= 0 }) else {
            throw Self.invalid
        }
    }

    // Packet: 4-byte big-endian encrypted header length, authenticated header,
    // then encrypted 1 MiB frames. Associated data binds every frame to its
    // job, file and offset. File lengths in the header fix the exact frame count.
    func publish(_ original: TransferJob, sources: [URL]) throws {
        var job = original
        job.retry()
        try check(job, id: original.id)
        guard sources.count == job.files.count else { throw Self.invalid }
        let header = try seal(JSONEncoder().encode(job), job.messageID)
        guard header.count <= Self.block else { throw Self.invalid }
        let fm = FileManager.default
        try coordinated(packet(job.id), writing: true) { destination in
            let scratch = destination.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).part")
            defer { try? fm.removeItem(at: scratch) }
            guard fm.createFile(atPath: scratch.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
            let output = try FileHandle(forWritingTo: scratch)
            defer { try? output.close() }
            var size = UInt32(header.count).bigEndian
            try output.write(contentsOf: withUnsafeBytes(of: &size) { Data($0) })
            try output.write(contentsOf: header)
            for (item, path) in zip(job.files, sources) {
                let input = try Self.reader(path)
                defer { try? input.close() }
                try frames(item, job.id) { count, context in
                    let bytes = try Self.take(count, input)
                    try output.write(contentsOf: seal(bytes, context))
                }
                try Self.checkEnd(input)
            }
            try output.synchronize()
            try output.close()
            try Task.checkCancellation()
            if fm.fileExists(atPath: destination.path) {
                _ = try fm.replaceItemAt(destination, withItemAt: scratch)
            } else {
                try fm.moveItem(at: scratch, to: destination)
            }
        }
    }

    private func frames(_ file: TransferJob.File, _ id: UUID, _ body: (Int, String) throws -> Void) throws {
        var offset: Int64 = 0
        while offset < file.bytes {
            try Task.checkCancellation()
            let n = Int(min(Int64(Self.block), file.bytes - offset))
            try autoreleasepool { try body(n, "\(id.uuidString)/\(file.id.uuidString)/\(offset)") }
            offset += Int64(n)
        }
    }

    private static func take(_ count: Int, _ input: FileHandle) throws -> Data {
        guard let bytes = try input.read(upToCount: count), bytes.count == count else { throw invalid }
        return bytes
    }
    private static func checkEnd(_ input: FileHandle) throws {
        if let extra = try input.read(upToCount: 1), !extra.isEmpty { throw invalid }
    }

    func receive(_ id: UUID, into staging: URL) throws -> TransferJob {
        let fm = FileManager.default
        try fm.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        do {
            return try coordinated(packet(id)) { local in
                let input = try Self.reader(local)
                defer { try? input.close() }
                let length = try Self.take(4, input).reduce(0) { $0 * 256 + Int($1) }
                guard (Self.overhead...Self.block).contains(length) else { throw Self.invalid }
                let header = try open(Self.take(length, input), id.uuidString)
                var job = try JSONDecoder().decode(TransferJob.self, from: header)
                try check(job, id: id)
                for item in job.files {
                    let path = try TransferStore.localFile(in: staging, item)
                    try fm.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: false)
                    guard fm.createFile(atPath: path.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
                    let output = try FileHandle(forWritingTo: path)
                    defer { try? output.close() }
                    try frames(item, id) { count, context in
                        let bytes = try Self.take(count + Self.overhead, input)
                        try output.write(contentsOf: open(bytes, context))
                    }
                    try output.synchronize()
                }
                try Self.checkEnd(input)
                job.relayChannel = nil
                return job
            }
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }

    private struct Receipt: Codable {
        let id: UUID
        let owner: TransferOwner
        let target: Destination
    }

    func acknowledge(_ job: TransferJob) throws {
        guard job.state == .delivered, job.owner == owner, let target = job.target else { throw Self.invalid }
        try write(Receipt(id: job.id, owner: owner, target: target), at: ack(job.id))
    }

    // No filenames or server error details in progress notifications.
    // Only a verified final receipt below can authorize local cleanup.
    enum Notice: String, Codable {
        case retry, attention
        var message: String {
            switch self {
            case .retry: return "Mac 已收到，等待自动重试。"
            case .attention: return "Mac 已收到，请打开电脑版「文件」里的「iCloud 接力」检查。"
            }
        }
    }

    func report(_ job: TransferJob) throws {
        guard job.owner == owner, job.state == .attention || job.state == .waiting else { throw Self.invalid }
        try write(job.state == .attention ? Notice.attention : Notice.retry, at: notice(job.id))
    }

    func pendingNotice(_ id: UUID) throws -> Notice? {
        let file = notice(id)
        guard try present(file) else { return nil }
        return try read(Notice.self, at: file)
    }

    private func present(_ file: URL) throws -> Bool {
        let names = try coordinated(root) { try FileManager.default.contentsOfDirectory(atPath: $0.path) }
        return names.contains(file.lastPathComponent) || names.contains("." + file.lastPathComponent + ".icloud")
    }

    func receipt(_ job: TransferJob) throws -> Destination? {
        let file = ack(job.id)
        guard try present(file) else { return nil }
        let result = try read(Receipt.self, at: file)
        guard job.owner == owner, job.relayChannel == channel, result.id == job.id, result.owner == owner,
              job.target.map({ $0 == result.target }) ?? (result.target.isPrivate && result.target.title == job.newTitle)
        else { throw Self.invalid }
        return result.target
    }

    // Only after the durable receipt. Never enumerate unrelated files for deletion.
    func clean(_ id: UUID, includeReceipt: Bool) throws {
        for path in includeReceipt ? [packet(id), notice(id), ack(id)] : [packet(id), notice(id)] {
            guard try present(path) else { continue }
            try coordinated(path, writing: true) { local in
                let fm = FileManager.default
                if fm.fileExists(atPath: local.path) {
                    let attrs = try local.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                    guard attrs.isRegularFile == true, attrs.isSymbolicLink != true else { throw Self.invalid }
                    try fm.removeItem(at: local)
                }
            }
        }
    }
}

#if !CONVAULT_SHARE || CAPTURE_TEST
@MainActor
enum RelaySender {
    static func advance(_ item: TransferJob, store: TransferStore, session: DesktopSession,
                        pairing: RelayPairing) async throws {
        guard pairing.owner == item.owner, pairing.channel == item.relayChannel,
              item.state == .pending || item.state == .waiting || item.state == .handedOff else {
            throw DesktopAPIError.unavailable("找不到原来配对的 Mac。请检查接力设置。")
        }
        try await session.confirmCurrent()
        var job = item
        let sources = try job.files.map { try store.url(item.id, $0) }
        let (receipt, notice) = try await pairing.access { folder -> (Destination?, RelayFolder.Notice?) in
            if let receipt = try folder.receipt(item) { return (receipt, nil) }
            if let notice = try folder.pendingNotice(item.id) { return (nil, notice) }
            if item.state != .handedOff { try folder.publish(item, sources: sources) }
            return (nil, nil)
        }
        try await session.confirmCurrent()
        if let receipt {
            job.target = receipt
            try store.delivered(&job)
            try? await pairing.access { try $0.clean(item.id, includeReceipt: true) }
        } else if item.state != .handedOff || notice?.message != item.issue {
            job.retry()
            job.issue = notice?.message
            job.state = .handedOff
            try store.save(job)
        }
    }
}

@MainActor
enum RelayReceiver {
    // One local journal per pairing. A replay only regenerates the receipt,
    // including after a crash between the server commit and the Drive write.
    static func process(_ id: UUID, pairing: RelayPairing, store: TransferStore,
                        session: DesktopSession, server: ServerLocation, retry: Bool,
                        progress: @escaping (Int64, String) -> Void) async throws -> TransferJob {
        guard pairing.owner.origin == server.url, session.matches(server) else { throw DesktopAPIError.sessionChanged }
        try await session.confirmCurrent()
        var job: TransferJob
        if let saved = try store.find(id, owner: pairing.owner) {
            job = saved
        } else {
            let staging = store.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
            defer { try? FileManager.default.removeItem(at: staging) }
            job = try await pairing.access { try $0.receive(id, into: staging) }
            try await session.confirmCurrent()
            try store.admitRelay(job, staging: staging)
        }
        if job.state != .delivered {
            if !retry && (job.state == .attention || (job.nextAttempt ?? .distantPast) > Date()) { return job }
            if retry { job.retry(); try store.save(job) }
            let delivery = TransferDelivery(job, store: store, session: session)
            delivery.progress = progress
            do {
                try await delivery.run(server: server)
                job = delivery.job
            } catch {
                try Task.checkCancellation()
                if case DesktopAPIError.sessionChanged = error { throw error }
                job = delivery.job
                job.recordFailure(error)
                try store.save(job)
                let failed = job
                try? await pairing.access { try $0.report(failed) }
                return job
            }
        }
        let delivered = job
        try await session.confirmCurrent()
        try await pairing.access { folder in
            try folder.acknowledge(delivered)
            try folder.clean(id, includeReceipt: false)
        }
        return job
    }
}
#endif
