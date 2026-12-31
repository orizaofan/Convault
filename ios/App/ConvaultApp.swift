import SwiftUI
import WebKit

@main
struct ConvaultApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(TransferDelegate.self) private var delegate
    #endif
    @AppStorage(ServerLocation.defaultsKey) private var address = ""
    var body: some Scene {
        WindowGroup {
            if let server = ServerLocation.mobile(address) {
                WorkspaceView(server: server) { address = "" }.id(server.url)
            } else {
                Welcome { address = $0.url.absoluteString }
            }
        }
    }
}

struct Welcome: View {
    @ViewState private var address = ""
    @ViewState private var error = ""
    @ViewState private var invalidAddress = false
    let connect: (ServerLocation) -> Void
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Image("Brand").resizable().frame(width: 76, height: 76)
                    .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .shadow(color: Color.vaultAccent.opacity(0.18), radius: 12, y: 6)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 8) {
                    Text("Convault").font(.largeTitle.bold())
                    Text("随手存资料，跟进任务和结果。").foregroundStyle(.secondary)
                }
                VStack(alignment: .leading, spacing: 10) {
                    Text("服务器地址").font(.headline)
                    HStack {
                        Image(systemName: "lock").foregroundStyle(.secondary)
                        TextField("vault.example.com", text: $address)
                            .textFieldStyle(.plain)
                            .autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.never).keyboardType(.URL)
                            #endif
                            .submitLabel(.go).onSubmit(submit)
                            .onChange(of: address) { _, _ in invalidAddress = false }
                    }
                    .padding(14)
                    .background(.background, in: RoundedRectangle(cornerRadius: 14))
                    .overlay(RoundedRectangle(cornerRadius: 14).stroke(.secondary.opacity(0.25)))
                    if invalidAddress {
                        Text("请输入 HTTPS 域名或 /app/ 地址，可包含端口，请去掉账号、参数和其他路径。")
                            .foregroundStyle(.red).font(.footnote)
                    }
                    if !error.isEmpty { Text(error).foregroundStyle(.red).font(.footnote) }
                    Text("填写自己或团队部署的 Convault 域名，也可以粘贴以 /app/ 结尾的工作空间地址。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Button(action: submit) {
                    Text("连接服务器").fontWeight(.semibold).padding(.vertical, 8).frame(maxWidth: .infinity)
                }
                .tint(.vaultAccent).buttonStyle(.borderedProminent)
                .disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Divider()
                Label("登录后，在「文件」、相册或 Safari 里轻点分享，选择 Convault 即可收集材料。",
                      systemImage: "square.and.arrow.up")
                    .font(.callout).foregroundStyle(.secondary)
            }
            .frame(maxWidth: 440).padding(.horizontal, 26).padding(.vertical, 56)
            .frame(maxWidth: .infinity)
        }
        .background(LinearGradient(colors: [Color.vaultAccent.opacity(0.09), .clear],
                                   startPoint: .topLeading, endPoint: .center))
        .onAppear {
            #if os(iOS)
            RecentStorage.shared.clear()
            #endif
            do { try CaptureAccess.replace(with: nil) } catch { self.error = error.localizedDescription }
        }
    }

    private func submit() {
        guard let server = ServerLocation.mobile(address) else {
            invalidAddress = true
            return
        }
        connect(server)
    }
}

@MainActor
struct WorkspaceView: View {
    @StateObject private var workspace: Workspace
    @StateObject private var updates: ClientUpdates
    @ViewState private var showingUpdates = false
    #if os(iOS)
    @ObservedObject private var center = TransferCenter.shared
    @ViewState private var transfers = false
    @ObservedObject private var notices = NoticeCenter.shared
    @ViewState private var inbox = false
    @ViewState private var phonePage: PhonePage?
    @ObservedObject private var requests = LaunchRequests.shared

    private func openPendingRequest() {
        guard let request = requests.pending else { return }
        // Asking again for the page already on screen needs no second copy after it closes.
        if (request == .capture && capture) || (request == .tasks && inbox) { requests.pending = nil; return }
        guard workspace.loggedIn, !capture, !transfers, !inbox, !showingUpdates, workspace.download == nil else { return }
        switch request {
        case .capture: capture = true
        case .tasks: inbox = true
        case .search(let text):
            guard !workspace.loading, workspace.failure.isEmpty else { return }
            phonePage = nil
            workspace.search(text)
        }
        requests.pending = nil
    }

    private func showPendingNotice() {
        guard workspace.loggedIn, !capture, !transfers, !inbox, !showingUpdates, workspace.download == nil,
              let target = notices.pending else { return }
        notices.pending = nil
        if target == .tasks { inbox = true } else { transfers = true }
    }
    /// Everything that decides whether a waiting notice or request can open now.
    private struct Opening: Equatable {
        let notice: NoticeCenter.Destination?
        let request: LaunchRequests.Request?
        let loading, capture, transfers, inbox, showingUpdates: Bool
        let download: UUID?
    }
    private var opening: Opening {
        Opening(notice: notices.pending, request: requests.pending, loading: workspace.loading,
                capture: capture, transfers: transfers, inbox: inbox, showingUpdates: showingUpdates, download: workspace.download?.id)
    }
    private func showPending() {
        showPendingNotice()
        openPendingRequest()
    }
    #endif
    @ViewState private var capture = false
    @ViewState private var reset = false
    @ViewState private var disconnecting = false
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let disconnected: () -> Void

    init(server: ServerLocation, disconnected: @escaping () -> Void) {
        _workspace = StateObject(wrappedValue: Workspace(server: server))
        _updates = StateObject(wrappedValue: ClientUpdates(server: server))
        self.disconnected = disconnected
    }

    private var useOriginalToolbar: Bool {
        #if os(iOS)
        return showingRecents || !workspace.loggedIn || !workspace.failure.isEmpty || workspace.phone.mode == .legacy
        #else
        return true
        #endif
    }

    private var previewing: Bool {
        #if os(iOS)
        workspace.localThread != nil
        #else
        false
        #endif
    }

    private var showingRecents: Bool {
        #if os(iOS)
        workspace.recentPage != nil
        #else
        false
        #endif
    }

    private var originalToolbar: some View {
        HStack {
            Menu {
                Button("回到工作空间", systemImage: "house") { workspace.load() }
                Button("重新载入", systemImage: "arrow.clockwise") { workspace.web.reload() }
                Button(updates.update == nil ? "检查更新" : "有新版本可用", systemImage: "arrow.down.circle") {
                    showingUpdates = true
                }
                Button("切换服务器", systemImage: "arrow.left.arrow.right", role: .destructive) { reset = true }
            } label: {
                HStack(spacing: 7) {
                    Image("Brand").resizable().frame(width: 24, height: 24).clipShape(RoundedRectangle(cornerRadius: 6))
                    Text(showingRecents ? "我的空间" : workspace.server.url.host.map { $0 + (workspace.server.url.port.map { ":\($0)" } ?? "") } ?? "Convault").font(.subheadline.weight(.medium)).lineLimit(1)
                    Image(systemName: "chevron.down").font(.caption2)
                }.frame(minHeight: 44)
            }.foregroundStyle(.primary)
            Spacer()
            if workspace.downloading || workspace.loading { ProgressView().controlSize(.small) }
            if workspace.loggedIn {
                #if os(iOS)
                Button { inbox = true } label: {
                    Image(systemName: notices.count > 0 ? "bell.badge.fill" : "bell")
                        .font(.title3).frame(width: 44, height: 44)
                }
                .keyboardShortcut("i", modifiers: [.command, .shift])
                .accessibilityLabel("任务提醒")
                .accessibilityValue(notices.count > 0 ? "\(notices.count) 项" : "")
                Button { transfers = true } label: {
                    Image(systemName: center.count > 0 ? "arrow.up.circle.fill" : "arrow.up.circle")
                        .font(.title3).frame(width: 44, height: 44)
                        .overlay(alignment: .topTrailing) {
                            if center.count > 0 {
                                Text("\(center.count)").font(.caption2.bold()).foregroundStyle(.white)
                                    .padding(4).background(Color.vaultAccent, in: Capsule())
                            }
                        }
                }
                .keyboardShortcut("u", modifiers: [.command, .shift])
                .accessibilityLabel("传输中心")
                .accessibilityValue("\(center.count) 项待送达")
                #endif
                Button { capture = true } label: {
                    ViewThatFits(in: .horizontal) {
                        Label("收集", systemImage: "tray.and.arrow.down").fixedSize()
                        Image(systemName: "tray.and.arrow.down").accessibilityLabel("收集")
                    }.frame(minWidth: 44, minHeight: 44)
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])
            }
        }.padding(.horizontal, 16)
    }

    var body: some View {
        VStack(spacing: 0) {
            if useOriginalToolbar && !previewing {
                originalToolbar
                Divider()
            }
            #if os(iOS)
            if !useOriginalToolbar && workspace.phone.hasSettingsBar {
                PhoneSettingsBar(workspace: workspace)
            }
            #endif
            if !workspace.sharingError.isEmpty {
                Text(workspace.sharingError).font(.footnote).foregroundStyle(.secondary)
            }
            ZStack {
                #if os(iOS)
                let dockVisible = !previewing && !useOriginalToolbar && workspace.phone.visible
                Browser(web: workspace.web).opacity(workspace.failure.isEmpty ? 1 : 0)
                    .accessibilityHidden(previewing || showingRecents || (dockVisible && phonePage != nil))
                    .allowsHitTesting(!previewing && !showingRecents && (!dockVisible || phonePage == nil))
                    .ignoresSafeArea(.container, edges: dockVisible ? .bottom : [])
                    .overlay {
                        if let preview = workspace.taskPreview, !previewing, !showingRecents, workspace.failure.isEmpty {
                            RecentTaskBody(detail: preview.detail, top: preview.top)
                                .onAppear {
                                    #if DEBUG
                                    workspace.traceWeb("saved task body visible")
                                    #endif
                                }
                        }
                        if workspace.queuedTasks || (dockVisible && workspace.phone.taskLoading && phonePage == nil) {
                            RecentTaskPreview(workspace: workspace)
                                .id(workspace.taskSession)
                                .padding(.top, workspace.queuedTasks ? 0 : 48)
                                .padding(.bottom, workspace.queuedTasks ? 0 : 80)
                        }
                        ZStack {
                            if dockVisible {
                                GeometryReader { frame in
                                    PhoneDock(workspace: workspace, center: center, notices: notices,
                                              capture: { capture = true }, transfers: { transfers = true },
                                              inbox: { inbox = true }, switchServer: { reset = true },
                                              update: updates.update, showUpdates: { showingUpdates = true },
                                              bottomInset: frame.safeAreaInsets.bottom, page: $phonePage)
                                }
                                .transition(reduceMotion ? AnyTransition.identity : AnyTransition.opacity.combined(with: .offset(y: 24)))
                            }
                        }
                        .animation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.86), value: dockVisible)
                    }
                    .background {
                        if dockVisible || (!useOriginalToolbar && (workspace.phone.mode == .covered ||
                            workspace.phone.mode == .settings || workspace.phone.mode == .detail)) {
                            workspace.phone.canvas.ignoresSafeArea(.container)
                        }
                    }
                if let history = workspace.localThread {
                    RecentThreadView(history: history, title: workspace.localThreadTitle,
                                     failed: !workspace.failure.isEmpty, slow: workspace.slowList,
                                     back: workspace.cancelThread,
                                     retry: { workspace.load() })
                        .id(history.id)
                        .redacted(reason: scenePhase == .active ? [] : .placeholder)
                        .accessibilityHidden(scenePhase != .active)
                        .onAppear {
                            #if DEBUG
                            workspace.traceWeb("saved messages visible")
                            #endif
                        }
                } else if let page = workspace.recentPage, !workspace.queuedTasks {
                    RecentConversationList(page: page, selected: workspace.selectedRecent,
                                           failed: !workspace.failure.isEmpty, slow: workspace.slowList,
                                           choose: workspace.selectRecent, retry: { workspace.load() },
                                           showWeb: { workspace.finishRecents() },
                                           showTasks: { workspace.chooseTasks(true) })
                        .redacted(reason: scenePhase == .active ? [] : .placeholder)
                        .onAppear {
                            #if DEBUG
                            workspace.traceWeb("local list visible")
                            #endif
                        }
                } else if !workspace.queuedTasks && workspace.awaitingFirstDocument && workspace.loading && workspace.failure.isEmpty {
                    WorkspaceConnection(signedIn: workspace.loggedIn, retry: { workspace.load() })
                }
                #endif
                if !previewing && !showingRecents && !workspace.failure.isEmpty {
                    ContentUnavailableView {
                        Label("未能连接服务器", systemImage: "wifi.exclamationmark")
                    } description: { Text(workspace.failure) } actions: {
                        Button("重试") { workspace.load() }.buttonStyle(.borderedProminent)
                    }
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .tint(.vaultAccent)
        .disabled(disconnecting)
        #if os(iOS)
        .modifier(OpeningCover(shown: workspace.opening))
        #endif
        .onAppear { workspace.start() }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            do { try await Task.sleep(nanoseconds: 8_000_000_000) } catch { return }
            await updates.check()
        }
        .sheet(isPresented: $showingUpdates) {
            NavigationStack {
                ClientUpdateView(updates: updates)
                    .navigationTitle("检查更新")
                    .toolbar { Button("完成") { showingUpdates = false } }
            }
            #if os(iOS)
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            #endif
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { workspace.refreshLogin() }
            #if os(iOS)
            if phase == .active && workspace.loggedIn {
                Task { await notices.foreground() }
            } else if phase == .background && workspace.loggedIn && center.count > 0 {
                center.handoff(workspace.server)
            }
            #endif
        }
        .sheet(isPresented: $capture) {
            CaptureView(server: workspace.server) { destination in
                capture = false
                if case .delivered(let id) = destination { workspace.load(id) }
            }
        }
        #if os(iOS)
        .onChange(of: workspace.phone) { old, new in
            let inProfile = phonePage == .profile && (new.mode == .settings || new.profileDetail)
            if (!new.visible && !inProfile) || old.scope != new.scope { phonePage = nil }
        }
        .sensoryFeedback(.selection, trigger: inbox) { _, new in new }
        .sensoryFeedback(.selection, trigger: transfers) { _, new in new }
        .onChange(of: opening, initial: true) { _, _ in showPending() }
        .sheet(isPresented: $inbox) {
            NoticeView(notices: notices) { conversation, task in
                inbox = false
                workspace.load(conversation, task: task)
            }.presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $transfers) {
            TransferView(center: center, server: workspace.server) { id in
                transfers = false
                workspace.load(id)
            }.presentationDragIndicator(.visible)
        }
        .onChange(of: workspace.loggedIn) { _, loggedIn in
            if !loggedIn { transfers = false; capture = false; inbox = false }
            else { showPending() }
        }
        .sheet(item: $workspace.download, onDismiss: workspace.cleanExport) { item in
            ExportPicker(url: item.url) { workspace.download = nil }
        }
        #endif
        .confirmationDialog("断开当前服务器？", isPresented: $reset, titleVisibility: .visible) {
            Button("清除本机登录与草稿，切换服务器", role: .destructive) {
                disconnecting = true
                Task {
                    do { try await workspace.disconnect(); disconnected() }
                    catch { workspace.transferError = error.localizedDescription; disconnecting = false }
                }
            }
        } message: { Text("队列会停止，未送达的本机副本将保留至同一账号重新登录。服务器上的会话和文件会保留。") }
        .alert("Convault", isPresented: Binding(get: { !workspace.transferError.isEmpty },
                                             set: { if !$0 { workspace.transferError = "" } })) {
            Button("好") {}
        } message: { Text(workspace.transferError) }
        .alert("使用浏览器打开？", isPresented: Binding(get: { workspace.external != nil },
                                              set: { if !$0 { workspace.external = nil } }), presenting: workspace.external) { url in
            Button("打开") { openURL(url) }
            Button("取消", role: .cancel) {}
        } message: { url in Text(url.host ?? "外部网站") }
    }
}

#if os(iOS)
/// The same mark, size and position as #boot in frontend/index.html, so the two read as one screen.
private struct OpeningCover: ViewModifier {
    let shown: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ViewState private var waiting = false

    func body(content: Content) -> some View {
        content
            .accessibilityHidden(shown)
            .overlay {
                ZStack {
                    if shown { mark.transition(.opacity) }
                }
                .animation(reduceMotion ? nil : .easeOut(duration: 0.24), value: shown)
            }
    }

    private var mark: some View {
        ZStack {
            Color(uiColor: .systemBackground)
            Image("Brand").resizable().frame(width: 58, height: 58)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .accessibilityHidden(true)
            // A quick start shows only the logo.
            ProgressView().opacity(waiting ? 1 : 0).offset(y: 63)
                .accessibilityLabel("正在打开 Convault")
        }
        .ignoresSafeArea()
        .task {
            do { try await Task.sleep(for: .seconds(0.6)) } catch { return }
            withAnimation(.easeOut(duration: 0.25)) { waiting = true }
        }
    }
}

private struct WorkspaceConnection: View {
    let signedIn: Bool
    let retry: () -> Void
    @ViewState private var slow = false
    var body: some View {
        VStack(spacing: 16) {
            Image("Brand").resizable().frame(width: 58, height: 58)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .accessibilityHidden(true)
            Text("正在连接工作区").font(.headline)
            if slow {
                Text(signedIn ? "连接时间较长，可先从右上角收集资料或查看传输进度。" : "仍在等待服务器响应，请检查网络连接。")
                    .font(.subheadline).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center).frame(maxWidth: 268)
                Button("重试", action: retry).buttonStyle(.bordered).frame(minHeight: 44)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground))
        .task {
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            slow = true
        }
    }
}

private struct Browser: UIViewRepresentable {
    let web: WKWebView
    func makeUIView(context: Context) -> WKWebView {
        web.scrollView.contentInsetAdjustmentBehavior = .never
        return web
    }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

private struct ExportPicker: UIViewControllerRepresentable {
    let url: URL
    let done: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(done: done) }
    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}
    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let done: () -> Void
        init(done: @escaping () -> Void) { self.done = done }
        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { done() }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { done() }
    }
}
#endif
