import Foundation

@main
struct RecentChecks {
    static func main() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = RecentStorage(directory: directory)
        let origin = URL(string: "https://demo.invalid")!
        let cookie = "cv_session=synthetic-credential"
        let key = RecentStorage.key(origin: origin, cookie: cookie)
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let row = RecentPage.Row(id: "conv_onlyHere", title: "设备测试标题", locked: true, messages: 40, files: 1)
        let sample = RecentPage(saved: now, rows: [row])
        func expect(_ value: RecentPage?, _ expected: RecentPage?) { precondition(value == expected) }
        expect(await storage.read(key: key, now: now), nil)
        storage.save(sample, key: key)
        expect(await storage.read(key: key, now: now), sample)
        let contents = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        precondition(contents.count == 1)
        let file = contents[0]
        let bytes = try Data(contentsOf: file)
        for field in [row.id, row.title, cookie] { precondition(bytes.range(of: Data(field.utf8)) == nil) }
        for other in [RecentStorage.key(origin: origin, cookie: "another-login"),
                      RecentStorage.key(origin: URL(string: "https://others.invalid")!, cookie: cookie)] {
            storage.save(sample, key: key)
            expect(await storage.read(key: other, now: now), nil)
            precondition(!FileManager.default.fileExists(atPath: file.path))
        }
        print("PASS  recent list encrypted round trip, no plaintext, session and origin isolation")
        storage.save(sample, key: key)
        expect(await storage.read(key: key, now: now.addingTimeInterval(86_399)), sample)
        expect(await storage.read(key: key, now: now.addingTimeInterval(86_400)), nil)
        storage.save(sample, key: key)
        expect(await storage.read(key: key, now: now.addingTimeInterval(-1)), nil)
        var modified = bytes
        modified[modified.count - 1] ^= 1
        for data in [modified, Data(bytes.prefix(7)), Data(count: 128 * 1024 + 1)] {
            try data.write(to: file)
            expect(await storage.read(key: key, now: now), nil)
            precondition(!FileManager.default.fileExists(atPath: file.path))
        }
        print("PASS  expired, future, corrupt, truncated and oversized recent files discarded")
        let rows = (0...40).map {
            RecentPage.Row(id: "conv_\($0)", title: "会话 \($0)", locked: false, messages: nil, files: nil)
        }
        let latest = RecentPage(saved: now, rows: Array(rows.prefix(40)))
        precondition(latest.valid && !RecentPage(saved: now, rows: rows).valid)
        precondition(!RecentPage(saved: now, rows: [row, row]).valid)
        for invalid in ["conv_", "conv_../file", "conv_x?bad", "other"] {
            precondition(!RecentPage.Row(id: invalid, title: "T", locked: false, messages: 0, files: nil).valid)
        }
        precondition(!RecentPage.Row(id: "conv_x", title: "", locked: false, messages: 0, files: nil).valid)
        precondition(!RecentPage.Row(id: "conv_x", title: "T", locked: false, messages: -1, files: nil).valid)
        storage.save(sample, key: key)
        storage.clear()
        storage.save(latest, key: key)
        expect(await storage.read(key: key, now: now), latest)
        storage.save(RecentPage(saved: now, rows: []), key: key)
        expect(await storage.read(key: key, now: now), nil)
        storage.save(sample, key: key)
        storage.clear()
        expect(await storage.read(key: key, now: now), nil)
        print("PASS  bounded rows, valid IDs, last write wins, empty list and logout purge")
        let launch = Date()
        let entry = origin.appendingPathComponent("app", isDirectory: true)
        let headers = ["Content-Type":"text/html", "Cache-Control":"no-cache",
                       "Content-Security-Policy":"script-src 'self'; base-uri 'none'"]
        func accepts(_ url: URL, _ h: [String: String]) -> Bool {
            RecentPage.staticEntry(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                                   headerFields: h)!, expected: entry)
        }
        precondition(accepts(entry, headers) && !accepts(origin, headers))
        for (field, value) in [("Cache-Control", "no-store"), ("Vary", "Cookie"),
                               ("Set-Cookie", "synthetic"), ("Content-Security-Policy", "")] {
            var changed = headers
            changed[field] = value
            precondition(!accepts(entry, changed))
        }
        let page = RecentPage(saved: launch, rows: [row], entryValidatedAt: launch)
        precondition(page.reusableEntry(at: launch.addingTimeInterval(299)) == launch)
        precondition(page.reusableEntry(at: launch.addingTimeInterval(300)) == nil)
        precondition(sample.reusableEntry(at: now) == nil)
        precondition(page.slowEntryFallback(at: launch.addingTimeInterval(3599)) == launch)
        precondition(page.slowEntryFallback(at: launch.addingTimeInterval(3600)) == nil)
        precondition(sample.slowEntryFallback(at: now) == nil)
        var previous = RecentPage(saved: launch.addingTimeInterval(-86000), rows: [row])
        previous.entryValidatedAt = launch
        precondition(previous.reusableEntry(at: launch) == launch)
        precondition(previous.reusableEntry(at: launch.addingTimeInterval(-1)) == nil)
        precondition(previous.slowEntryFallback(at: launch.addingTimeInterval(400)) == nil)
        print("PASS  static app entry only, restricted headers and bounded revalidation interval")

        typealias Line = RecentThread.Line
        func message(_ index: Int, text: String = "测试内容") -> Line {
            Line(id: index, incoming: true, sender: "示例", text: text, clipped: false)
        }
        let original = RecentThread(id: row.id, saved: launch, lines: [message(1), message(2)])
        func checkHistory(_ actual: RecentThread?, _ expected: RecentThread?) { precondition(actual == expected) }
        storage.save(page, key: key)
        storage.saveThread(original, key: key)
        checkHistory(await storage.readThread(row.id, key: key), original)
        let historyFolder = directory.appendingPathComponent("convault-history-v1")
        let files = try FileManager.default.contentsOfDirectory(at: historyFolder, includingPropertiesForKeys: nil)
        precondition(files.count == 1 && !files[0].lastPathComponent.contains(row.id))
        let payload = try Data(contentsOf: files[0])
        for literal in [row.id, "测试内容", "示例"] { precondition(payload.range(of: Data(literal.utf8)) == nil) }
        checkHistory(await storage.readThread("conv_other", key: key), nil)
        for other in [RecentStorage.key(origin: origin, cookie: "different"),
                      RecentStorage.key(origin: entry, cookie: cookie)] {
            checkHistory(await storage.readThread(row.id, key: other), nil)
        }
        let revised = RecentThread(id: row.id, saved: launch, lines: [message(2, text: "已改"), message(3)])
        storage.saveThread(revised, key: key)
        checkHistory(await storage.readThread(row.id, key: key), revised)
        checkHistory(await storage.readThread(row.id, key: key, now: launch.addingTimeInterval(86_400)), nil)
        storage.saveThread(original, key: key)
        checkHistory(await storage.readThread(row.id, key: key), original)
        try Data(payload.prefix(12)).write(to: files[0])
        checkHistory(await storage.readThread(row.id, key: key), nil)
        print("PASS  encrypted messages isolated by origin, login and thread, edits replace, expiration and corruption")
        for invalid in [[message(2),message(1)], [message(1),message(1)], [message(-1)],
                        (1...31).map { message($0) }, [message(1,text:String(repeating:"x",count:8193))]] {
            precondition(!RecentThread(id:row.id, saved:launch,lines:invalid).valid)
        }
        storage.saveThread(original, key: key)
        storage.saveThread(RecentThread(id:row.id,saved:launch,lines:[]), key:key)
        checkHistory(await storage.readThread(row.id,key:key),nil)
        for index in 0...9 {
            storage.saveThread(RecentThread(id:"conv_\(index)",saved:launch,lines:[message(1)]), key:key)
        }
        checkHistory(await storage.readThread("conv_0", key:key),nil)
        let remaining = try FileManager.default.contentsOfDirectory(atPath:historyFolder.path)
        precondition(remaining.count == 8)
        storage.save(page,key:key)
        checkHistory(await storage.readThread("conv_8", key:key),nil)
        storage.saveThread(original,key:key)
        storage.clear()
        checkHistory(await storage.readThread(row.id,key:key),nil)
        precondition(!FileManager.default.fileExists(atPath:historyFolder.path))
        print("PASS  history bounds, sequence order, empty page, removal from recent list and logout")

        let task = RecentTasks.Row(title: "个人任务标题", status: "等你处理")
        let tasks = RecentTasks(saved: now, rows: [task])
        func expectTasks(_ actual: RecentTasks?, _ expected: RecentTasks?) { precondition(actual == expected) }
        storage.saveTasks(tasks, key: key)
        expectTasks(await storage.readTasks(key: key, now: now.addingTimeInterval(3599)), tasks)
        let path = directory.appendingPathComponent("convault-tasks-v1.bin")
        let sealed = try Data(contentsOf: path)
        for value in [task.title, task.status, cookie] { precondition(sealed.range(of: Data(value.utf8)) == nil) }
        expectTasks(await storage.readTasks(key: key, now: now.addingTimeInterval(3600)), nil)
        for other in [RecentStorage.key(origin: origin, cookie: "different"),
                      RecentStorage.key(origin: URL(string: "https://other.invalid")!, cookie: cookie)] {
            storage.saveTasks(tasks, key: key)
            expectTasks(await storage.readTasks(key: other, now: now), nil)
        }
        storage.saveTasks(tasks, key: key)
        storage.saveTasks(RecentTasks(saved: now, rows: []), key: key)
        expectTasks(await storage.readTasks(key: key, now: now), nil)
        storage.saveTasks(tasks, key: key)
        storage.clear()
        expectTasks(await storage.readTasks(key: key, now: now), nil)
        precondition(!RecentTasks(saved: now, rows: Array(repeating: task, count: 21)).valid)
        precondition(!RecentTasks(saved: now, rows: [.init(title: " ", status: "")]).valid)
        print("PASS  personal task titles encrypted, bounded, expire in one hour, isolated by login and origin, cleared on empty list or logout")
        func detail(_ id: String = "wi_private") -> RecentTaskDetail {
            RecentTaskDetail(conversation: row.id, id: id, title: "个人任务",
                             question: "本地问题", result: "测试结果", instruction: "准备材料", saved: now)
        }
        let cachedDetail = detail()
        func write(_ value: RecentTaskDetail) {
            storage.storeDetail(value, conversation: value.conversation, id: value.id, key: key)
        }
        func read(_ id: String = "wi_private", title: String = "个人任务", age: Double = 0) async -> RecentTaskDetail? {
            await storage.readDetail(conversation: row.id, id: id, title: title, key: key, now: now.addingTimeInterval(age))
        }
        func check(_ actual: RecentTaskDetail?, _ wanted: RecentTaskDetail?) { precondition(actual == wanted) }
        write(cachedDetail)
        check(await read(age: 3599), cachedDetail)
        let folder = directory.appendingPathComponent("convault-task-details-v1")
        let pathDetail = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)[0]
        let raw = try Data(contentsOf: pathDetail)
        for text in [cachedDetail.id, row.id, cachedDetail.title, cachedDetail.result, cachedDetail.question, cachedDetail.instruction, cookie] {
            precondition(!pathDetail.path.contains(text) && raw.range(of: Data(text.utf8)) == nil)
        }
        for other in [RecentStorage.key(origin: origin, cookie: "other"),
                      RecentStorage.key(origin: URL(string: "https://other.invalid")!, cookie: cookie)] {
            check(await storage.readDetail(conversation: row.id, id: cachedDetail.id, title: cachedDetail.title, key: other, now: now), nil)
        }
        check(await storage.readDetail(conversation: "conv_2", id: cachedDetail.id, title: cachedDetail.title, key: key, now: now), nil)
        check(await read("wi_other"), nil)
        check(await read(age: 3600), nil)
        write(cachedDetail)
        check(await read(title: "已更名"), nil)
        write(cachedDetail)
        check(await read(age: -1), nil)
        write(cachedDetail)
        check(await read(), cachedDetail)
        try Data(raw.dropLast()).write(to: pathDetail)
        check(await read(), nil)
        for invalid in ["wi_", "wi_../file", "wi_id?x", "no"] { precondition(!detail(invalid).valid) }
        for n in 0..<20 { write(detail("wi_\(n)")) }
        _ = await read()
        let count = try FileManager.default.contentsOfDirectory(atPath: folder.path).count
        precondition(count == 16)
        write(cachedDetail)
        storage.storeDetail(nil, conversation: row.id, id: cachedDetail.id, key: key)
        check(await read(), nil)
        write(cachedDetail)
        storage.saveTasks(RecentTasks(saved: now, rows: []), key: key)
        check(await read(), nil)
        write(cachedDetail)
        storage.clear()
        check(await read(), nil)
        precondition(!FileManager.default.fileExists(atPath: folder.path))
        print("PASS  task bodies: encryption, origin, session, route, title, expiry, corruption, pruning and logout")
    }
}
