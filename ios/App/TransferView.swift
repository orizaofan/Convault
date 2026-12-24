#if os(iOS)
import SwiftUI
import UniformTypeIdentifiers

@MainActor
struct TransferView: View {
    @ObservedObject var center: TransferCenter
    let server: ServerLocation
    let open: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @ViewState private var removing: TransferJob?

    private var pending: [TransferJob] { center.jobs.filter { $0.state != .delivered } }
    private var receipts: [TransferJob] { center.jobs.filter { $0.state == .delivered }.reversed() }
    private func size(_ n: Int64) -> String { ByteCountFormatter.string(fromByteCount: n, countStyle: .file) }

    var body: some View {
        NavigationStack {
            List {
                if !center.problem.isEmpty {
                    Section {
                        Text(center.problem).foregroundStyle(.secondary)
                        Button("重新读取") { center.activate(server) }
                    }
                }
                if center.reconnecting {
                    Label("正在接回系统后台传输…", systemImage: "arrow.triangle.2.circlepath")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                if !pending.isEmpty {
                    Section {
                        ForEach(pending) { job in row(job) }
                    } header: {
                        Text("待送达 · \(pending.count) 项 · \(size(pending.reduce(0) { $0 + $1.bytes }))")
                    } footer: {
                        Text("收到会话回执后自动清理本机副本。强制退出应用后，重新打开即可继续。")
                    }
                } else if center.problem.isEmpty {
                    Section {
                        ContentUnavailableView {
                            Label(receipts.isEmpty ? "暂无传输" : "已全部送达",
                                  systemImage: receipts.isEmpty ? "tray" : "checkmark.circle")
                        } description: {
                            Text(receipts.isEmpty ? "从「收集」添加视频或文件，在这里查看进度。" : "待传文件已从本机队列清理。")
                        }
                    }
                }
                Section {
                    Toggle(isOn: $center.wifiOnly) {
                        Label("仅通过 Wi-Fi 上传", systemImage: "wifi")
                    }
                    NavigationLink {
                        PhoneRelaySettings(center: center, server: server)
                    } label: {
                        Label("iCloud 与 Mac 接力", systemImage: "icloud")
                    }
                } footer: { Text("仅 Wi-Fi 限制手机直传和接力文件写入时机。iCloud 的同步流量由系统管理。") }
                if !receipts.isEmpty {
                    Section("最近送达 · 会话已确认") {
                        ForEach(receipts) { job in
                            Button { if let id = job.target?.id { open(id) } } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                                    Text(job.target?.label ?? job.title).lineLimit(1).foregroundStyle(.primary)
                                    Spacer()
                                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                                }.frame(minHeight: 44)
                            }.swipeActions(allowsFullSwipe: false) {
                                Button("移除记录", role: .destructive) { center.update(job.id, .remove) }
                            }
                        }
                    }
                }
            }
            .refreshable { center.activate(server) }
            .navigationTitle("传输中心")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .onAppear { center.activate(server) }
            .alert("移除本机传输？", isPresented: Binding(get: { removing != nil },
                                                     set: { if !$0 { removing = nil } }), presenting: removing) { job in
                Button(job.relayChannel == nil ? "移除" : "仅从本机移除", role: .destructive) { center.update(job.id, .remove) }
                Button("保留", role: .cancel) {}
            } message: { job in
                Text(job.relayChannel != nil ? "手机将移除本机副本并停止核对回执。已交给 Mac 的任务仍会继续，无法从手机撤回。" :
                     job.awaitingReceipt ? "这条消息可能已经送达。移除本机副本后无法继续核对，服务器上的内容会保留。" :
                     job.usesGoogleCloud == true ? "手机将停止上传并移除副本。已经上传的临时分块可能保留到云端清理，原文件不受影响。" :
                        "将停止上传并移除本机副本。相册、文件和服务器上已有的内容会保留。")
            }
        }
    }

    private func label(_ job: TransferJob) -> String {
        if job.state == .paused { return "已暂停" }
        if job.state == .attention { return "需要处理" }
        if center.waitingForNetwork { return center.wifiOnly ? "等待 Wi-Fi" : "等待网络" }
        if center.active == job.id { return center.status }
        if job.state == .handedOff { return "等待 iCloud 同步和 Mac 回执" }
        if job.relayChannel != nil { return "等待交给 Mac" }
        if job.state == .waiting { return "等待自动重试" }
        return "已存本机 · 等待上传"
    }

    private func row(_ job: TransferJob) -> some View {
        let active = center.active == job.id
        let canPause = active || job.state == .pending || job.state == .waiting
        let committing = active && (job.awaitingReceipt || job.relayChannel != nil)
        return VStack(alignment: .leading, spacing: 6) {
            Text(job.preview).lineLimit(2).truncationMode(.middle).font(.headline)
            Text("存入 \(job.target?.label ?? job.title)").font(.subheadline).lineLimit(1).foregroundStyle(.secondary)
            if job.usesGoogleCloud == true {
                Label("Google Cloud 暂存", systemImage: "cloud").font(.caption).foregroundStyle(.secondary)
            }
            let displayed = center.meter.displayed(total: job.bytes)
            let confirming = active && job.relayChannel == nil &&
                (job.awaitingReceipt || (job.bytes > 0 && center.sent >= job.bytes))
            if active && job.relayChannel == nil && job.bytes > 0 && !confirming {
                ProgressView(value: Double(displayed), total: Double(job.bytes))
                    .accessibilityLabel("文件传输进度")
            }
            let awaitingChunk = active && job.bytes > 0 && !confirming && displayed == job.bytes
            let status = Text(awaitingChunk ? "等待分块确认" : label(job)).font(.subheadline)
            let amount = Text(active && job.relayChannel == nil && !confirming
                              ? "\(size(displayed)) / \(size(job.bytes))" : size(job.bytes))
                .font(.caption).foregroundStyle(.secondary).monospacedDigit()
            if confirming {
                HStack {
                    ProgressView().controlSize(.small)
                    status
                }
            } else if job.bytes > 0 {
                ViewThatFits(in: .horizontal) {
                    HStack {
                        status.fixedSize()
                        Spacer()
                        amount.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        status
                        amount
                    }
                }
            } else {
                status
            }
            if job.state == .waiting, !active, !center.waitingForNetwork, let next = job.nextAttempt, next > Date() {
                HStack(spacing: 4) {
                    Image(systemName: "clock")
                    Text("下次重试")
                    Text(next, style: .relative)
                }.font(.caption).foregroundStyle(.secondary)
            }
            if let issue = job.issue, !active { Text(issue).font(.footnote).foregroundStyle(.secondary) }
            if !committing {
                HStack {
                    if job.state == .handedOff {
                        Button("核对回执") { center.activate(server) }.frame(minHeight: 44)
                    } else {
                        Button(canPause ? "暂停" : job.state == .paused ? "继续" : "重试") {
                            center.update(job.id, canPause ? .pause : .retry)
                        }.frame(minWidth: 44, minHeight: 44)
                    }
                    if job.state == .waiting && !active && !center.waitingForNetwork {
                        Button("立即重试") { center.update(job.id, .retry) }
                            .frame(minHeight: 44)
                    }
                    Spacer()
                    Button(job.state == .handedOff ? "从本机移除" : "移除", role: .destructive) { removing = job }.frame(minWidth: 44, minHeight: 44)
                }.buttonStyle(.borderless)
            }
        }
        .padding(.vertical, 4)
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if !committing && job.state != .handedOff {
                Button(canPause ? "暂停" : job.state == .paused ? "继续" : "重试") {
                    center.update(job.id, canPause ? .pause : .retry)
                }.tint(canPause ? .orange : .green)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if !committing {
                Button(job.state == .handedOff ? "从本机移除" : "移除", role: .destructive) { removing = job }
            }
        }
    }
}

@MainActor
private struct PhoneRelaySettings: View {
    @ObservedObject var center: TransferCenter
    let server: ServerLocation
    @ViewState private var pairing: RelayPairing?
    @ViewState private var code = ""
    @ViewState private var choosing = false
    @ViewState private var working = false
    @ViewState private var confirmForget = false
    @ViewState private var issue = ""
    @ViewState private var identity: TransferOwner?

    var body: some View {
        Form {
            if let pairing {
                if identity == pairing.owner {
                    Section {
                        Label("已配对", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                        LabeledContent("文件夹", value: pairing.folderName)
                        LabeledContent("账号", value: pairing.owner.username)
                    } footer: {
                        Text("在「收集」添加附件后打开「交给 Mac 上传」。手机会保留副本，直到 Mac 确认送达。")
                    }
                    Section {
                        Button("解除配对", role: .destructive) { confirmForget = true }
                            .disabled(center.jobs.contains { $0.relayChannel != nil && $0.state != .delivered })
                    } footer: { Text("请先处理完待送达的接力任务。解除配对不会撤回已交给 Mac 的文件。") }
                } else if identity != nil {
                    Text("本机已与其他账号配对。请切回原账号管理接力。")
                }
            } else {
                Section {
                    Label("先打开 Mac 版 Convault", systemImage: "desktopcomputer")
                    Text("在「文件」→「iCloud 接力」里选择专用的 iCloud Drive 文件夹，复制配对码。两端需登录同一 Convault 账号。")
                    SecureField("粘贴 Mac 配对码", text: $code)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    Button("选择同一个 iCloud Drive 文件夹") { choosing = true }
                        .disabled(code.isEmpty || working || identity == nil)
                } footer: {
                    Text("仅使用自己的私有文件夹。配对码能解密文件并允许向你的 Mac 发送任务，请勿分享。默认仍由手机直传。")
                }
            }
            if working { ProgressView("正在核对…") }
            if !issue.isEmpty {
                Section {
                    Text(issue).foregroundStyle(.red)
                    if identity == nil { Button("重试") { Task { await load() } } }
                }
            }
        }
        .navigationTitle("iCloud 与 Mac 接力")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.folder]) { result in
            guard case .success(let folder) = result else { return }
            Task {
                working = true
                defer { working = false }
                do {
                    guard let identity, try RelayPairing.load() == nil else { throw DesktopAPIError.sessionChanged }
                    let client = try await DesktopSession.current(for: server)
                    guard try await TransferDelivery.identify(server: server, session: client) == identity else {
                        throw DesktopAPIError.sessionChanged
                    }
                    let pair = try await RelayPairing.connect(folder, owner: identity, code: code)
                    try await client.confirmCurrent()
                    try pair.save()
                    code = ""
                    pairing = pair
                    issue = ""
                } catch {
                    issue = "未完成配对。请等待 iCloud 同步，核对两端的账号、配对码和文件夹后再试。"
                }
            }
        }
        .alert("解除这台手机的配对？", isPresented: $confirmForget) {
            Button("解除配对", role: .destructive) {
                do {
                    guard let pairing, pairing.owner == identity,
                          try TransferStore.open().list(pairing.owner).allSatisfy({ $0.relayChannel == nil || $0.state == .delivered })
                    else { throw DesktopAPIError.unavailable("请先处理完待送达的接力任务。") }
                    try RelayPairing.forget()
                    self.pairing = nil
                } catch { issue = error.localizedDescription }
            }
            Button("取消", role: .cancel) {}
        }
    }

    private func load() async {
        working = true
        defer { working = false }
        do {
            pairing = try RelayPairing.load()
            let client = try await DesktopSession.current(for: server)
            identity = try await TransferDelivery.identify(server: server, session: client)
            issue = ""
        } catch { issue = error.localizedDescription }
    }
}
#endif
