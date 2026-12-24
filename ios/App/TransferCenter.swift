#if os(iOS)
import UIKit
import Combine
import Network
import BackgroundTasks

@MainActor
final class TransferCenter: ObservableObject {
    static let shared = TransferCenter()
    @Published private(set) var jobs: [TransferJob] = []
    @Published private(set) var active: UUID?
    @Published private(set) var meter = UploadMeter()
    var sent: Int64 { meter.confirmed }
    @Published private(set) var reconnecting = false
    @Published private(set) var status = ""
    @Published private(set) var problem = ""
    @Published private(set) var waitingForNetwork = false
    @Published var wifiOnly = UserDefaults.standard.bool(forKey: "TransferWiFiOnly") {
        didSet {
            UserDefaults.standard.set(wifiOnly, forKey: "TransferWiFiOnly")
            networkChanged(monitor.currentPath)
        }
    }
    var count: Int { jobs.filter { $0.state != .delivered }.count }
    private let monitor = NWPathMonitor()
    private var server: ServerLocation?
    @Published private(set) var owner: TransferOwner?
    private var store: TransferStore?
    private var work: Task<Void, Never>?
    private var later: Task<Void, Never>?
    private var rerun = false
    private var processing: BGTask?
    private var runway = UIBackgroundTaskIdentifier.invalid

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in self?.networkChanged(path) }
        }
        monitor.start(queue: DispatchQueue(label: "Convault.Reachability"))
        waitingForNetwork = wifiOnly && !monitor.currentPath.usesInterfaceType(.wifi)
    }

    private func networkChanged(_ path: NWPath) {
        let blocked = path.status != .satisfied || (wifiOnly && !path.usesInterfaceType(.wifi))
        let reconnect = waitingForNetwork && !blocked
        waitingForNetwork = blocked
        if reconnect, let store {
            // Only bring forward transport failures. Respect server backoff
            // and an explicit pause, even if the connection changes repeatedly.
            for var item in jobs where item.retryOnReconnect == true && item.state == .waiting && item.id != active {
                item.resumeIfConnected()
                do { try store.save(item) } catch { problem = error.localizedDescription }
            }
        }
        if blocked, wifiOnly {
            work?.cancel()
            BackgroundChunks.shared.cancelJobs(Set(jobs.map(\.id)))
        }
        if let server { activate(server) }
    }

    // Start the short execution allowance before any asynchronous cookie or
    // database read. The user may lock the screen as soon as admission ends.
    func handoff(_ location: ServerLocation) {
        beginRunway()
        activate(location)
    }

    func resumeConfigured() {
        if let address = UserDefaults.standard.string(forKey: ServerLocation.defaultsKey),
           let server = ServerLocation.mobile(address) { handoff(server) }
        else { finishProcessing(false) }
    }

    func process(_ task: BGTask) {
        processing = task
        task.expirationHandler = { [weak self] in
            Task { @MainActor in
                guard self?.processing === task else { return }
                self?.finishProcessing(false)
                TransferStore.schedule()
            }
        }
        resumeConfigured()
    }

    private func finishProcessing(_ success: Bool) {
        processing?.setTaskCompleted(success: success)
        processing = nil
    }

    func signOut(_ location: ServerLocation) {
        BackgroundChunks.shared.cancelJobs(Set(jobs.map(\.id)))
        work?.cancel()
        later?.cancel()
        rerun = false
        try? store?.clearCache(location)
        server = nil
        reconnecting = false
        owner = nil
        jobs = []
        problem = ""
    }

    func activate(_ location: ServerLocation) {
        if let server, server != location { signOut(server) }
        server = location
        later?.cancel()
        if work != nil { rerun = true; return }
        work = Task {
            defer {
                active = nil
                work = nil
                if rerun, let server {
                    rerun = false
                    activate(server)
                } else {
                    endRunway()
                    finishProcessing(problem.isEmpty)
                }
            }
            do {
                if store == nil { store = try TransferStore.open() }
                guard let store else { return }
                let client = try await DesktopSession.current(for: location)
                client.allowsCellularAccess = !wifiOnly
                let identity: TransferOwner
                if let cache = try store.cached(location, tag: client.cacheTag) {
                    identity = cache.owner
                } else {
                    guard try store.hasJobs() else {
                        owner = nil
                        jobs = []
                        problem = ""
                        return
                    }
                    identity = try await TransferDelivery.identify(server: location, session: client)
                }
                try await client.confirmCurrent()
                try Task.checkCancellation()
                owner = identity
                problem = ""
                try store.tidy(identity)
                try reload()
                let ids = Set(jobs.filter { $0.state == .pending || $0.state == .waiting }.map(\.id))
                let busy = await BackgroundChunks.shared.outstanding(for: wifiOnly && waitingForNetwork ? [] : ids)
                try Task.checkCancellation()
                reconnecting = busy
                if busy {
                    // A system-owned part may finish without the old continuation.
                    // Keep a second wake scheduled in case its callback is delayed.
                    schedule(after: 60)
                    return
                }
                if !waitingForNetwork {
                    for item in jobs where item.state == .handedOff {
                        guard jobs.contains(where: { $0.id == item.id }) else { continue }
                        try await relay(item, store: store, client: client)
                    }
                    try reload()
                }
                if !ids.isEmpty { TransferStore.schedule(after: Date().addingTimeInterval(60)) }
                while !waitingForNetwork, let item = jobs.first(where: {
                    $0.state == .pending || ($0.state == .waiting && ($0.nextAttempt ?? .distantPast) <= Date())
                }) {
                    try Task.checkCancellation()
                    beginRunway()
                    if item.relayChannel != nil {
                        try await relay(item, store: store, client: client)
                    } else {
                        try await deliver(item, store: store, client: client, location: location)
                    }
                    try reload()
                }
                scheduleRetry()
            } catch is CancellationError {
                // A pause, account switch or network preference stopped this run.
            } catch {
                if !Task.isCancelled {
                    problem = TransferJob.errorMessage(error)
                    if case DesktopAPIError.sessionChanged = error { jobs = []; owner = nil }
                    if error is URLError { schedule(after: 30) }
                }
            }
        }
    }

    private func beginRunway() {
        guard runway == .invalid else { return }
        runway = UIApplication.shared.beginBackgroundTask(withName: "Convault 传输") { [weak self] in
            Task { @MainActor in
                self?.endRunway()
                TransferStore.schedule()
            }
        }
    }

    private func endRunway() {
        if runway != .invalid { UIApplication.shared.endBackgroundTask(runway); runway = .invalid }
    }

    private func deliver(_ item: TransferJob, store: TransferStore, client: DesktopSession,
                         location: ServerLocation) async throws {
        active = item.id
        meter = UploadMeter()
        status = item.awaitingReceipt ? "核对保存结果" : "核对会话"
        defer { active = nil }
        let worker = TransferDelivery(item, store: store, session: client)
        worker.changed = { [weak self] updated in
            guard let self, let index = jobs.firstIndex(where: { $0.id == updated.id }) else { return }
            jobs[index] = updated
        }
        worker.progress = { [weak self] bytes, text in
            self?.meter.acknowledge(bytes)
            self?.status = text
        }
        let report: @MainActor (Int64) -> Void = { [weak self] bytes in
            guard let self, self.active == item.id, self.owner == item.owner else { return }
            self.meter.wrote(bytes)
        }
        let folder = store.directory(item.id)
        do {
            // An incomplete copy affects only this job. A lost message receipt
            // may still be reconciled without re-reading the attachment.
            if FileManager.default.fileExists(atPath: folder.path) {
                for part in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
                    where part.lastPathComponent.hasPrefix("part-") { try? FileManager.default.removeItem(at: part) }
            }
            try await worker.run(server: location, cloudUpload: { request, data in
                try await BackgroundChunks.shared.putCloud(client: client, job: item.id, folder: folder,
                    request: request, bytes: data, wifiOnly: self.wifiOnly, progress: report)
            }) { endpoint, data, headers in
                try await BackgroundChunks.shared.put(client: client, job: item.id, folder: folder,
                    endpoint: endpoint, bytes: data, headers: headers, wifiOnly: self.wifiOnly, progress: report)
            }
            if !Task.isCancelled && owner == item.owner {
                NoticeCenter.shared.transferFinished(worker.job, tag: client.cacheTag)
            }
        } catch {
            try Task.checkCancellation()
            var failed = worker.job
            failed.recordFailure(error)
            try store.save(failed)
            NoticeCenter.shared.transferFinished(failed, tag: client.cacheTag)
            if case DesktopAPIError.sessionChanged = error {
                try store.clearCache(location)
                throw error
            }
        }
    }

    private func relay(_ item: TransferJob, store: TransferStore, client: DesktopSession) async throws {
        active = item.id
        meter = UploadMeter()
        status = item.state == .handedOff ? "核对 Mac 回执" : "正在加密并写入接力文件夹"
        defer { active = nil }
        do {
            guard let pairing = try RelayPairing.load() else { throw RelayFolder.invalid }
            try await RelaySender.advance(item, store: store, session: client, pairing: pairing)
        } catch {
            try Task.checkCancellation()
            if item.state == .handedOff {
                // Never republish an already handed-off packet on a read error.
                var waiting = item
                waiting.issue = "暂时无法读取回执。请检查接力文件夹和 Mac 上的 Convault。"
                try store.save(waiting)
                return
            }
            var failed = item
            failed.recordFailure(error)
            try store.save(failed)
        }
    }

    private func scheduleRetry() {
        guard !waitingForNetwork else { return }
        var dates = jobs.filter { $0.state == .waiting }.compactMap(\.nextAttempt)
        if jobs.contains(where: { $0.state == .handedOff }) { dates.append(Date().addingTimeInterval(45)) }
        if let earliest = dates.min() {
            schedule(after: max(1, earliest.timeIntervalSinceNow))
        }
    }

    private func schedule(after delay: TimeInterval) {
        TransferStore.schedule(after: Date().addingTimeInterval(delay))
        later?.cancel()
        later = Task {
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            if let server { activate(server) }
        }
    }

    private func reload() throws {
        guard let store, let owner else { return }
        jobs = try store.list(owner)
    }

    enum Action { case retry, pause, remove }

    func update(_ id: UUID, _ action: Action) {
        guard let store, let server, var item = jobs.first(where: { $0.id == id }), item.owner == owner else { return }
        guard !((item.awaitingReceipt || item.relayChannel != nil) && active == id),
              item.state != .handedOff || action == .remove else { return }
        do {
            switch action {
            case .retry:
                guard active != id, item.state != .delivered else { return }
                item.retry()
                try store.save(item)
            case .pause:
                guard item.state != .delivered else { return }
                item.pause()
                try store.save(item)
            case .remove:
                try store.delete(item)
            }
            if action != .retry {
                if active == id { work?.cancel() }
                BackgroundChunks.shared.cancelJobs([id])
            }
            try reload()
            activate(server)
        } catch { problem = error.localizedDescription }
    }
}
#endif
