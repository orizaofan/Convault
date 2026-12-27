#if os(iOS)
import Foundation
import UIKit
import BackgroundTasks

// The server accepts only the next contiguous range. Hand one range at a
// time to the system. An orphaned completion after a relaunch is reconciled
// with GET /upload-sessions/<id>, never inferred from a local byte count.
@MainActor
final class BackgroundChunks: NSObject, @preconcurrency URLSessionDataDelegate {
    static let shared = BackgroundChunks()
    static let identifier = (Bundle.main.bundleIdentifier ?? "convault") + ".chunks.v1"
    var systemCompletion: (() -> Void)?
    private struct Pending {
        let file: URL
        let job: UUID
        let task: URLSessionUploadTask
        let size: Int64
        let progress: @MainActor (Int64) -> Void
        let reply: CheckedContinuation<(Data, URLResponse), Error>
        var body = Data()
    }
    private var pending: [Int: Pending] = [:]
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: Self.identifier)
        config.isDiscretionary = false
        config.sessionSendsLaunchEvents = true
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.httpMaximumConnectionsPerHost = 1
        config.timeoutIntervalForResource = 3600
        return URLSession(configuration: config, delegate: self, delegateQueue: .main)
    }()

    func reconnect() { _ = session }

    func outstanding(for ids: Set<UUID>) async -> Bool {
        var waiting = false
        for task in await session.allTasks {
            guard let token = task.taskDescription, let id = UUID(uuidString: token),
                  ids.contains(id), task.state != .suspended else {
                task.cancel()
                continue
            }
            waiting = true
        }
        return waiting
    }

    func cancelJobs(_ ids: Set<UUID>) {
        guard !ids.isEmpty else { return }
        // A new attempt for the same job may have started by the time
        // allTasks returns. Only cancel live requests captured now, plus orphans.
        for entry in pending.values where ids.contains(entry.job) { entry.task.cancel() }
        Task {
            for task in await session.allTasks {
                if pending[task.taskIdentifier] == nil, let text = task.taskDescription, let id = UUID(uuidString: text), ids.contains(id) {
                    task.cancel()
                }
            }
        }
    }

    func put(client: DesktopSession, job: UUID, folder: URL, endpoint: String, bytes: Data,
             headers: [String: String], wifiOnly: Bool,
             progress: @escaping @MainActor (Int64) -> Void) async throws -> Data {
        let request = try await client.prepare("PUT", endpoint, headers: headers)
        let (data, response) = try await upload(client, job, folder, request, bytes, wifiOnly, progress)
        return try await client.checked(data, response)
    }

    func putCloud(client: DesktopSession, job: UUID, folder: URL, request: URLRequest, bytes: Data,
                  wifiOnly: Bool, progress: @escaping @MainActor (Int64) -> Void) async throws -> HTTPURLResponse {
        let (_, response) = try await upload(client, job, folder, request, bytes, wifiOnly, progress)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return http
    }

    private func upload(_ client: DesktopSession, _ job: UUID, _ folder: URL, _ original: URLRequest,
                        _ bytes: Data, _ wifiOnly: Bool, _ progress: @escaping @MainActor (Int64) -> Void) async throws -> (Data, URLResponse) {
        var request = original
        request.allowsCellularAccess = !wifiOnly
        request.httpShouldHandleCookies = false
        let file = folder.appendingPathComponent("part-\(UUID().uuidString)")
        try await Task.detached(priority: .utility) {
            try bytes.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }.value
        defer { try? FileManager.default.removeItem(at: file) }
        try await client.confirmCurrent()
        let task = session.uploadTask(with: request, fromFile: file)
        task.taskDescription = job.uuidString
        let (data, response): (Data, URLResponse) = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { reply in
                if Task.isCancelled {
                    task.cancel()
                    reply.resume(throwing: CancellationError())
                } else {
                    pending[task.taskIdentifier] = Pending(file: file, job: job, task: task,
                        size: Int64(bytes.count), progress: progress, reply: reply)
                    task.resume()
                }
            }
        } onCancel: { task.cancel() }
        guard response.url == request.url else { throw DesktopAPIError.unavailable("上传地址发生变化，请检查服务器。") }
        return (data, response)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard let item = pending[task.taskIdentifier], task.state != .canceling else { return }
        item.progress(min(item.size, max(0, totalBytesSent)))
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let key = dataTask.taskIdentifier
        guard let size = pending[key]?.body.count else { return }
        guard size + data.count <= 1_048_576 else { dataTask.cancel(); return }
        pending[key]?.body.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let item = pending.removeValue(forKey: task.taskIdentifier) else {
            TransferCenter.shared.resumeConfigured()
            return
        }
        try? FileManager.default.removeItem(at: item.file)
        if let error { item.reply.resume(throwing: error) }
        else if let response = task.response { item.reply.resume(returning: (item.body, response)) }
        else { item.reply.resume(throwing: URLError(.badServerResponse)) }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let complete = systemCompletion
        systemCompletion = nil
        TransferCenter.shared.resumeConfigured()
        complete?()
    }
}

@MainActor
final class TransferDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        NoticeCenter.shared.start()
        IncomingFile.clearAbandonedCopies()
        BGTaskScheduler.shared.register(forTaskWithIdentifier: TransferStore.processingID, using: .main) { task in
            Task { @MainActor in TransferCenter.shared.process(task) }
        }
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        // A Home Screen action that launches the app arrives here, a later one reaches the scene delegate.
        if let item = options.shortcutItem { _ = LaunchRequests.shared.accept(item) }
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = QuickActionScene.self
        return configuration
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Task { await NoticeCenter.shared.registered(token) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NoticeCenter.shared.registrationFailed()
    }

    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        guard identifier == BackgroundChunks.identifier else { completionHandler(); return }
        BackgroundChunks.shared.systemCompletion = completionHandler
        BackgroundChunks.shared.reconnect()
    }
}
#endif
