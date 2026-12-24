import CryptoKit
import Foundation
import SQLite3
#if os(iOS)
import BackgroundTasks
#endif

struct TransferOwner: Codable, Equatable {
    let origin: URL
    let userID: Int
    let username: String

    var key: String { "\(origin.absoluteString)|\(userID)|\(username)" }
}

struct TransferJob: Identifiable, Codable {
    enum State: String, Codable { case pending, waiting, paused, attention, handedOff, delivered }
    struct File: Codable {
        let id: UUID
        let name: String
        let bytes: Int64
        var uploadID: String?
        var attachmentID: String?
    }

    let id: UUID
    let owner: TransferOwner
    let created: Date
    var note: String
    var newTitle: String
    var target: Destination?
    var files: [File]
    // A phone job assigned to a Mac must never enter the direct upload path.
    // Older direct jobs decode with a nil channel.
    var relayChannel: String?
    // Only an explicit selection may send a copy through a third party.
    var usesGoogleCloud: Bool?
    var state = State.pending
    var failures = 0
    var nextAttempt: Date?
    var retryOnReconnect: Bool?
    var issue: String?
    var awaitingReceipt = false
    var messageID: String { id.uuidString }
    let creationID: UUID
    var bytes: Int64 { files.reduce(0) { $0 + $1.bytes } }
    var title: String { target?.title ?? newTitle }
    var preview: String {
        guard let file = files.first else { return note }
        return files.count > 1 ? "\(file.name) 等 \(files.count) 个文件" : file.name
    }

    init(owner: TransferOwner, target: Destination?, newTitle: String, note: String, sources: [IncomingFile]) {
        self.id = UUID()
        self.creationID = UUID()
        self.created = Date()
        self.owner = owner
        self.target = target
        self.newTitle = newTitle
        self.note = note
        self.files = sources.map { File(id: UUID(), name: $0.url.lastPathComponent, bytes: $0.bytes) }
    }
}

// Only the containing app updates an existing job. The extension inserts new
// UUIDs. SQLite publishes a job only after all its private copies are present.
final class TransferStore {
    static var group: String? {
        Bundle.main.object(forInfoDictionaryKey: "TransferGroup") as? String
    }
    static var processingID: String { (group ?? "group.convault.transfers") + ".process" }
    static func schedule(after date: Date? = nil) {
        #if os(iOS) && !CAPTURE_TEST
        let request = BGProcessingTaskRequest(identifier: processingID)
        request.requiresNetworkConnectivity = true
        request.earliestBeginDate = date
        // Scheduling is opportunistic. Every app activation also scans the queue.
        try? BGTaskScheduler.shared.submit(request)
        #endif
    }

    static func open() throws -> TransferStore {
        #if os(iOS)
        guard let group, let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
            throw DesktopAPIError.unavailable("无法访问本机传输队列，请检查应用与扩展的共享组。")
        }
        return try TransferStore(root: base.appendingPathComponent("Library/Application Support/Transfers", isDirectory: true))
        #else
        throw DesktopAPIError.unavailable("当前环境没有共享容器。")
        #endif
    }

    let root: URL
    private let db: OpaquePointer
    private static var failure: DesktopAPIError {
        .unavailable("本机传输队列不可用，请检查可用空间并重试。")
    }

    init(root: URL) throws {
        var root = root
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        #if os(iOS)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try root.setResourceValues(values)
        try Self.protect(root)
        #endif
        self.root = root
        var handle: OpaquePointer?
        guard sqlite3_open_v2(root.appendingPathComponent("queue.sqlite").path, &handle,
                              SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
              let handle else {
            sqlite3_close(handle)
            throw Self.failure
        }
        db = handle
        sqlite3_busy_timeout(db, 1000)
        try run("PRAGMA secure_delete=ON")
        try run("CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, owner TEXT NOT NULL, value TEXT NOT NULL)")
        try run("CREATE TABLE IF NOT EXISTS cache(origin TEXT PRIMARY KEY, tag TEXT NOT NULL, value TEXT NOT NULL)")
    }

    deinit { sqlite3_close(db) }

    private static func protect(_ url: URL) throws {
        #if os(iOS)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                              ofItemAtPath: url.path)
        #endif
    }

    @discardableResult
    private func run(_ sql: String, _ args: [String] = []) throws -> [String] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw Self.failure }
        defer { sqlite3_finalize(statement) }
        for (index, value) in args.enumerated() {
            guard sqlite3_bind_text(statement, Int32(index + 1), value, -1,
                                    unsafeBitCast(-1, to: sqlite3_destructor_type.self)) == SQLITE_OK else { throw Self.failure }
        }
        var rows: [String] = []
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW:
                if let value = sqlite3_column_text(statement, 0) { rows.append(String(cString: value)) }
            case SQLITE_DONE: return rows
            default: throw Self.failure
            }
        }
    }

    private func encode<T: Encodable>(_ value: T) throws -> String {
        String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
    }

    // Never put a login, CSRF token or background request in SQLite. Only a
    // matching, still valid device session can use the last verified picker.
    struct Cache: Codable {
        let owner: TransferOwner
        let destinations: [Destination]
        let limits: CaptureModel.Limits
        let next: String?
    }

    func remember(_ cache: Cache, tag: String) throws {
        try run("INSERT OR REPLACE INTO cache VALUES(?,?,?)", [cache.owner.origin.absoluteString, tag, try encode(cache)])
    }

    func cached(_ server: ServerLocation, tag: String) throws -> Cache? {
        guard let row = try run("SELECT value FROM cache WHERE origin=? AND tag=?", [server.url.absoluteString, tag]).first
        else { return nil }
        let cache = try JSONDecoder().decode(Cache.self, from: Data(row.utf8))
        return cache.owner.origin == server.url ? cache : nil
    }

    func clearCache(_ server: ServerLocation) throws {
        try run("DELETE FROM cache WHERE origin=?", [server.url.absoluteString])
    }

    func hasJobs() throws -> Bool { try !run("SELECT id FROM jobs LIMIT 1").isEmpty }

    func find(_ id: UUID, owner: TransferOwner) throws -> TransferJob? {
        guard let row = try run("SELECT value FROM jobs WHERE id=? AND owner=?", [id.uuidString, owner.key]).first else {
            return nil
        }
        let job = try JSONDecoder().decode(TransferJob.self, from: Data(row.utf8))
        guard job.owner == owner, job.id == id else { throw Self.failure }
        return job
    }

    func list(_ owner: TransferOwner) throws -> [TransferJob] {
        try run("SELECT value FROM jobs WHERE owner=? ORDER BY rowid", [owner.key])
            .map { try JSONDecoder().decode(TransferJob.self, from: Data($0.utf8)) }
            .filter { $0.owner == owner }
    }

    func directory(_ id: UUID) -> URL { root.appendingPathComponent(id.uuidString, isDirectory: true) }

    func url(_ id: UUID, _ file: TransferJob.File) throws -> URL {
        try Self.localFile(in: directory(id), file)
    }

    static func localFile(in folder: URL, _ file: TransferJob.File) throws -> URL {
        guard !file.name.isEmpty, ![".", ".."].contains(file.name), !file.name.contains("/"),
              !file.name.contains("\\"), !file.name.contains("\0") else { throw Self.failure }
        return folder.appendingPathComponent(file.id.uuidString, isDirectory: true).appendingPathComponent(file.name)
    }

    // Copy outside the main actor. Each file has its own directory so same-name
    // items keep the original name and never overwrite one another.
    @MainActor
    func insert(_ job: TransferJob, sources: [IncomingFile], session: DesktopSession) async throws {
        guard job.files.count == sources.count, !sources.isEmpty || !job.note.isEmpty,
              job.target != nil || !job.newTitle.isEmpty else { throw Self.failure }
        let dest = directory(job.id)
        let paths = try job.files.map { try url(job.id, $0) }
        let fm = FileManager.default
        try fm.createDirectory(at: dest, withIntermediateDirectories: false)
        do {
            let task = Task.detached(priority: .userInitiated) {
                for (index, item) in sources.enumerated() {
                    try Task.checkCancellation()
                    let output = paths[index]
                    try fm.createDirectory(at: output.deletingLastPathComponent(), withIntermediateDirectories: false)
                    try fm.copyItem(at: item.url, to: output)
                    try Self.protect(output)
                    let info = try output.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
                    guard info.isRegularFile == true, info.isSymbolicLink != true,
                          info.fileSize.map(Int64.init) == job.files[index].bytes else { throw Self.failure }
                }
            }
            try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
            try await session.confirmCurrent()
            try run("INSERT INTO jobs VALUES(?,?,?)", [job.messageID, job.owner.key, try encode(job)])
        } catch {
            try? fm.removeItem(at: dest)
            throw error
        }
    }

    // The receiver stages the entire authenticated packet before publishing
    // a row. An interrupted import leaves no runnable partial attachment.
    func admitRelay(_ job: TransferJob, staging: URL) throws {
        guard job.relayChannel == nil, job.state == .pending,
              try run("SELECT id FROM jobs WHERE id=?", [job.messageID]).isEmpty else { throw Self.failure }
        let folder = directory(job.id)
        let fm = FileManager.default
        if fm.fileExists(atPath: folder.path) { try fm.removeItem(at: folder) }
        try fm.moveItem(at: staging, to: folder)
        do { try run("INSERT INTO jobs VALUES(?,?,?)", [job.messageID, job.owner.key, try encode(job)]) }
        catch { try? fm.removeItem(at: folder); throw error }
    }

    func save(_ job: TransferJob) throws {
        try run("UPDATE jobs SET value=? WHERE id=? AND owner=?", [try encode(job), job.messageID, job.owner.key])
        guard sqlite3_changes(db) == 1 else { throw CancellationError() }
    }

    func delete(_ job: TransferJob) throws {
        try run("DELETE FROM jobs WHERE id=? AND owner=?", [job.messageID, job.owner.key])
        if sqlite3_changes(db) == 1 { try? FileManager.default.removeItem(at: directory(job.id)) }
    }

    func delivered(_ job: inout TransferJob) throws {
        job.state = .delivered
        job.awaitingReceipt = false
        job.files = []
        job.note = ""
        job.newTitle = ""
        job.issue = nil
        job.nextAttempt = nil
        job.retryOnReconnect = nil
        try save(job)
        try? FileManager.default.removeItem(at: directory(job.id))
    }

    func tidy(_ owner: TransferOwner) throws {
        let receipts = try list(owner).filter { $0.state == .delivered }
        for item in receipts { try? FileManager.default.removeItem(at: directory(item.id)) }
        for item in receipts.dropLast(20) { try delete(item) }
        // Recover abandoned staging directories after interrupted imports.
        let fm = FileManager.default
        for path in try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.creationDateKey]) {
            guard let id = UUID(uuidString: path.lastPathComponent),
                  let created = try? path.resourceValues(forKeys: [.creationDateKey]).creationDate,
                  created.timeIntervalSinceNow < -86400,
                  try run("SELECT id FROM jobs WHERE id=?", [id.uuidString]).isEmpty else { continue }
            try? fm.removeItem(at: path)
        }
    }
}
