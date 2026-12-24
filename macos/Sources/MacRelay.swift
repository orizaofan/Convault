import AppKit
import SwiftUI

@MainActor
final class MacRelay: ObservableObject {
    @Published private(set) var status = "在两台设备上选择同一个私有 iCloud Drive 文件夹。"
    @Published private(set) var busy = false
    @Published private(set) var connected = false
    @Published private(set) var matched = false
    @Published private(set) var folderName = ""
    @Published private(set) var paused = UserDefaults.standard.bool(forKey: "RelayPaused")
    @Published private(set) var receipt: Destination?
    @Published private(set) var issue = ""
    private var pairing: RelayPairing?
    private var window: NSWindow?
    private var server: ServerLocation?
    private var work: Task<Void, Never>?
    private var timer: Timer?
    private var revision = 0
    private let openConversation: (String) -> Void

    init(open: @escaping (String) -> Void) { openConversation = open }

    func start(_ origin: ServerLocation) {
        server = ServerLocation.mobile(origin.url.absoluteString)
        do {
            pairing = try RelayPairing.load()
            connected = pairing != nil
            if connected { status = paused ? "已暂停接收" : "等待 iPhone 交付" }
        } catch { issue = error.localizedDescription }
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.scan() }
        }
        scan()
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        reset()
    }

    func reset() {
        revision += 1
        work?.cancel()
        work = nil
        busy = false
        matched = false
        folderName = ""
        receipt = nil
        issue = ""
        status = connected ? "等待核对登录账号" : "在两台设备上选择同一个私有 iCloud Drive 文件夹。"
    }

    func present() {
        if window == nil {
            let host = NSHostingController(rootView: MacRelayView(relay: self))
            let panel = NSWindow(contentViewController: host)
            panel.title = "iCloud 接力"
            panel.isReleasedWhenClosed = false
            panel.styleMask = [.titled, .closable, .miniaturizable]
            panel.center()
            window = panel
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        if pairing == nil, !connected { issue = server == nil ? "请先连接和 iPhone 相同的 HTTPS 服务器。" : "" }
        scan(checkLogin: true)
    }

    private func run(_ action: @escaping (ServerLocation, DesktopSession) async throws -> Void) {
        guard work == nil else { return }
        guard let server else { issue = "请先连接和 iPhone 相同的 HTTPS 服务器。"; return }
        let current = revision
        busy = true
        issue = ""
        work = Task {
            defer {
                if revision == current { work = nil; busy = false }
            }
            do {
                let client = try await DesktopSession.current(for: server)
                try Task.checkCancellation()
                try await action(server, client)
            } catch {
                guard current == revision else { return }
                if case DesktopAPIError.sessionChanged = error { matched = false; receipt = nil }
                status = "接力暂未完成"
                issue = TransferJob.errorMessage(error)
            }
        }
    }

    func chooseFolder() {
        guard !connected, !busy else { return }
        let picker = NSOpenPanel()
        picker.canChooseFiles = false
        picker.canChooseDirectories = true
        picker.canCreateDirectories = true
        picker.allowsMultipleSelection = false
        picker.message = "在 iCloud Drive 里选择一个私有专用文件夹。配对后，这台 Mac 会自动上传来自手机的接力任务。"
        picker.prompt = "启用接力"
        guard picker.runModal() == .OK, let root = picker.url else { return }
        run { [self] server, client in
            let owner = try await TransferDelivery.identify(server: server, session: client)
            guard try RelayPairing.load() == nil else { throw RelayFolder.invalid }
            let pair = try await RelayPairing.connect(root, owner: owner, code: nil)
            try await client.confirmCurrent()
            try pair.save()
            pairing = pair
            folderName = pair.folderName
            connected = true
            matched = true
            paused = false
            UserDefaults.standard.set(false, forKey: "RelayPaused")
            status = "请把配对码粘贴到 iPhone 的「传输中心」"
        }
    }

    func copyCode() {
        guard let pairing, matched, !busy else { return }
        run { [self] server, session in
            try await check(pairing, server: server, client: session)
            let board = NSPasteboard.general
            board.clearContents()
            board.setString(pairing.code, forType: .string)
            let marker = board.changeCount
            status = "已复制配对码，2 分钟后会清空这次复制的内容"
            Task {
                try? await Task.sleep(nanoseconds: 120_000_000_000)
                if board.changeCount == marker { board.clearContents() }
            }
        }
    }

    func toggle() {
        paused.toggle()
        UserDefaults.standard.set(paused, forKey: "RelayPaused")
        if paused {
            revision += 1
            work?.cancel()
            work = nil
            busy = false
            issue = ""
            status = "已暂停接收"
        } else { scan(checkLogin: true) }
    }

    func forget() {
        guard let pairing, matched, !busy else { return }
        run { [self] server, session in
            try await check(pairing, server: server, client: session)
            let store = try journal(pairing)
            let files = try await pairing.access { try $0.available() }
            guard files.isEmpty, try store.list(pairing.owner).allSatisfy({ $0.state == .delivered }) else {
                throw DesktopAPIError.unavailable("接力文件夹或本机仍有未完成项，请先处理，或暂停接收。")
            }
            try await session.confirmCurrent()
            try RelayPairing.forget()
            self.pairing = nil
            connected = false
            matched = false
            receipt = nil
            folderName = ""
            status = "已解除本机配对，请在 iPhone 上同步解除。"
        }
    }

    func openReceipt() {
        if let receipt, matched { openConversation(receipt.id) }
    }

    private func journal(_ pair: RelayPairing) throws -> TransferStore {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: true)
        var path = base.appendingPathComponent("Convault/Relay/" + pair.channel, isDirectory: true)
        let store = try TransferStore(root: path)
        var settings = URLResourceValues()
        settings.isExcludedFromBackup = true
        try path.setResourceValues(settings)
        return store
    }

    private func check(_ pairing: RelayPairing, server: ServerLocation, client: DesktopSession) async throws {
        guard pairing.owner.origin == server.url,
              try await TransferDelivery.identify(server: server, session: client) == pairing.owner else {
            throw DesktopAPIError.sessionChanged
        }
        try Task.checkCancellation()
        matched = true
        folderName = pairing.folderName
    }

    func scan(checkLogin: Bool = false, retry: Bool = false) {
        guard let pairing, !busy, !paused || checkLogin else { return }
        run { [self] server, session in
            guard server.url == pairing.owner.origin else { throw DesktopAPIError.sessionChanged }
            if checkLogin || !matched { try await check(pairing, server: server, client: session) }
            guard !paused else { status = "已暂停接收"; return }
            let ids = try await pairing.access { try $0.available() }
            try Task.checkCancellation()
            if ids.isEmpty {
                status = "正在接收 · 暂无新任务"
                return
            }
            let store = try journal(pairing)
            try await check(pairing, server: server, client: session)
            var incomplete = 0
            for (index, id) in ids.enumerated() {
                try Task.checkCancellation()
                status = "正在读取接力文件 \(index + 1)/\(ids.count)"
                do {
                    let job = try await RelayReceiver.process(id, pairing: pairing, store: store, session: session,
                                                            server: server, retry: retry) { [weak self] sent, label in
                        guard !Task.isCancelled else { return }
                        self?.status = "\(label) · \(ByteCountFormatter.string(fromByteCount: sent, countStyle: .file))"
                    }
                    try Task.checkCancellation()
                    if job.state == .delivered { receipt = job.target }
                    else { incomplete += 1; issue = job.issue ?? "等待重试" }
                } catch {
                    try Task.checkCancellation()
                    if case DesktopAPIError.sessionChanged = error { throw error }
                    incomplete += 1
                    issue = TransferJob.errorMessage(error)
                }
            }
            status = incomplete == 0 ? "已送达 \(ids.count) 项" : "还有 \(incomplete) 项待送达"
        }
    }
}

@MainActor
private struct MacRelayView: View {
    @ObservedObject var relay: MacRelay
    private typealias RelayState<Value> = SwiftUI.State<Value>
    @RelayState private var confirm = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Image(systemName: "icloud").font(.largeTitle).foregroundColor(.accentColor)
                VStack(alignment: .leading, spacing: 4) {
                    Text("接收 iPhone 文件").font(.title2.bold())
                    Text(relay.status).foregroundColor(.secondary).lineLimit(2)
                }
                Spacer()
                if relay.busy { ProgressView().controlSize(.small) }
            }
            Divider()
            if relay.connected {
                if relay.matched {
                    Label(relay.folderName, systemImage: "folder").lineLimit(1)
                    Text("在 iPhone 上打开「传输中心」→「iCloud 与 Mac 接力」，粘贴配对码并选择同一个文件夹。配对码可用于解密和发起上传，请勿分享。")
                    HStack {
                        Button("复制配对码") { relay.copyCode() }.disabled(relay.busy)
                        if let target = relay.receipt {
                            Button("查看回执 · \(target.title)") { relay.openReceipt() }.lineLimit(1)
                        }
                    }
                }
            } else {
                Text("先在 iCloud Drive 创建专用文件夹。手机主动交给 Mac 的附件和说明会加密同步到这里。Convault 运行时自动接收，核对账号和目标会话后上传。")
                Button("选择文件夹并启用接力…") { relay.chooseFolder() }
                    .disabled(relay.busy).keyboardShortcut(.defaultAction)
            }
            if !relay.issue.isEmpty { Text(relay.issue).foregroundColor(.red).lineLimit(3) }
            Spacer(minLength: 8)
            if relay.connected {
                Divider()
                HStack {
                    Button(relay.paused ? "恢复接收" : "暂停接收") { relay.toggle() }
                    Button("检查并重试") { relay.scan(checkLogin: true, retry: true) }
                        .disabled(relay.busy || relay.paused)
                    Spacer()
                    Button("解除配对", role: .destructive) { confirm = true }.disabled(relay.busy || !relay.matched)
                }
            }
        }
        .padding(24).frame(width: 486, height: 366, alignment: .topLeading)
        .alert("解除这台 Mac 的配对？", isPresented: $confirm) {
            Button("解除配对", role: .destructive) { relay.forget() }
            Button("取消", role: .cancel) {}
        } message: { Text("先确认 iPhone 没有等待同步的接力文件。解除后，旧配对码对应的文件将无法接收。") }
    }
}
