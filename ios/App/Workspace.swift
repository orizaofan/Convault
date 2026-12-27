import Foundation
import WebKit
import Combine

@MainActor
final class Workspace: NSObject, ObservableObject, WKNavigationDelegate, WKHTTPCookieStoreObserver, WKDownloadDelegate {
    let server: ServerLocation
    #if DEBUG && os(iOS)
    private let started = ProcessInfo.processInfo.systemUptime
    private var measuredFirstScreen = false
    func traceFirstScreen() {
        guard !measuredFirstScreen else { return }
        measuredFirstScreen = true
        traceWeb("first workspace controls")
        navigation.traceSignIn()
    }
    // Only stage names and elapsed times. Never log URLs, page contents or credentials.
    func traceWeb(_ stage: StaticString) {
        let ms = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
        print("CVWeb +\(ms)ms \(stage)")
    }
    #endif
    let web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    #if os(iOS)
    // Only cover the empty web view on first launch, never an open document or a draft.
    @Published private(set) var awaitingFirstDocument = true
    /// Covers the first launch on iPhone until the page and native controls agree on a layout.
    @Published private(set) var opening = UIDevice.current.userInterfaceIdiom == .phone
    private var openingLimit: Task<Void, Never>?
    private var openingSettles = false
    @Published private(set) var recentPage: RecentPage?
    @Published private(set) var queuedTasks = false
    @Published private(set) var taskSession = 0
    private var openingTasks = false
    @Published private(set) var selectedRecent: String?
    @Published private(set) var localThread: RecentThread?
    private var personalRows: [RecentPage.Row] = []
    private var pendingThread: String?
    @Published private(set) var taskPreview: (detail: RecentTaskDetail, top: CGFloat)?
    private var taskRead: Task<Void, Never>?
    private var threadRead: Task<Void, Never>?
    private var startup = true
    private var preparingEntry = false
    private var entryValidatedAt: Date?
    private var usingStoredShell = false
    private var entryDeadline: Task<Void, Never>?
    private var cacheOnlyEntry: WKNavigation?
    private var recentExpiry: Task<Void, Never>?
    private var webFallback: Task<Void, Never>?
    @Published private(set) var slowList = false
    @Published var phone = PhoneNavigation.State()
    private(set) lazy var navigation = PhoneNavigation(self)
    #endif
    @Published var loading = true
    @Published var failure = "" {
        didSet {
            #if os(iOS)
            if !failure.isEmpty { finishOpening() }
            #endif
        }
    }
    @Published var sharingError = ""
    @Published var external: URL?
    @Published var loggedIn = false
    @Published var transferError = ""
    @Published var download: Export?
    @Published var downloading = false
    struct Export: Identifiable {
        let id = UUID()
        let url: URL
    }
    private var saveTo: URL?
    private var activeDownload: WKDownload?
    private var observing = false
    private var workspaceAtRoot = false
    private var pendingRootEntry: URL?
    private var revision = 0
    private var previousLogin: SharedLogin?
    private var cookies: WKHTTPCookieStore { web.configuration.websiteDataStore.httpCookieStore }

    init(server: ServerLocation) {
        self.server = server
        super.init()
        #if DEBUG && os(iOS)
        traceWeb("view created")
        #endif
        web.navigationDelegate = self
        web.allowsBackForwardNavigationGestures = true
        #if os(iOS)
        web.scrollView.keyboardDismissMode = .interactive
        // Start WebKit's cookie-store IPC before constructing the phone toolbar,
        // reading the bridge resources or waiting for SwiftUI's first onAppear.
        // Navigation itself is deferred until the bridge has been installed.
        if UIDevice.current.userInterfaceIdiom == .phone { start() }
        _ = self.navigation
        #if DEBUG
        traceWeb("bridge installed")
        #endif
        #endif
    }

    func start() {
        if !observing {
            observing = true
            cookies.add(self)
            refreshLogin()
            #if os(iOS)
            if UIDevice.current.userInterfaceIdiom == .phone {
                limitOpening()
                // Let the parallel cookie/list read choose the policy. Never hold up
                // a first install or a slow cookie store for more than this budget.
                preparingEntry = true
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(180)) { [weak self] in
                    self?.startEntry()
                }
                return
            }
            #endif
            load()
        }
    }

    func load(_ id: String? = nil, task: String? = nil) {
        loadEntry(id, task: task, cachedAt: nil)
    }

    #if os(iOS)
    /// Changes only the hash route, so the open page keeps its lists and drafts.
    func search(_ text: String) {
        guard let current = web.url, server.contains(current),
              var page = URLComponents(url: current, resolvingAgainstBaseURL: false) else { return }
        finishRecents()
        stopThread()
        page.percentEncodedFragment = server.url(for: .search(text)).fragment(percentEncoded: true)
        if let url = page.url { web.load(URLRequest(url: url)) }
    }
    #endif

    private func loadEntry(_ id: String?, task: String?, cachedAt: Date?, cacheOnly: Bool = false) {
        #if os(iOS)
        cancelEntryDeadline()
        preparingEntry = false
        openingTasks = false
        webFallback?.cancel()
        if slowList { slowList = false }
        usingStoredShell = cachedAt != nil
        entryValidatedAt = cachedAt
        if id != nil { finishRecents(); stopThread() }
        // didFinish can itself be tens of seconds away. Offer retry on the
        // read-only list even while waiting for the first response headers.
        if startup && !cacheOnly {
            webFallback = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(7)) } catch { return }
                guard let self, !Task.isCancelled, self.startup, self.loading,
                      self.observing, self.recentPage != nil, self.failure.isEmpty else { return }
                self.slowList = true
            }
        }
        #endif
        loading = true
        failure = ""
        func entry(_ root: Bool) -> URL {
            let base = server.workspaceURL(conversation: id, atRoot: root)
            guard id != nil, let task, var url = URLComponents(url: base, resolvingAgainstBaseURL: false),
                  let path = url.percentEncodedFragment else { return base }
            url.fragment = path + "/w/" + task
            return url.url ?? base
        }
        pendingRootEntry = workspaceAtRoot ? nil : entry(true)
        #if DEBUG && os(iOS)
        measuredFirstScreen = false
        traceWeb("request")
        #endif
        var request = URLRequest(url: entry(workspaceAtRoot))
        if cachedAt != nil {
            // Top-level static /app/ document only. API calls and explicit reloads stay live.
            request.cachePolicy = cacheOnly ? .returnCacheDataDontLoad : .returnCacheDataElseLoad
            #if DEBUG && os(iOS)
            traceWeb("try stored shell")
            #endif
        }
        let navigation = web.load(request)
        #if os(iOS)
        if cacheOnly {
            guard let navigation else { load(); return }
            cacheOnlyEntry = navigation
            // Some versions of WebKit silently drop a cache-only main frame
            // with no history. Do not leave the native list waiting indefinitely.
            entryDeadline = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                self?.retryCacheMiss(navigation)
            }
        }
        #endif
    }

    func disconnect() async throws {
        #if os(iOS)
        clearRecents()
        self.navigation.reset()
        await NoticeCenter.shared.unsubscribe()
        NoticeCenter.shared.disconnect()
        #endif
        try CaptureAccess.replace(with: nil)
        revision += 1
        observing = false
        cookies.remove(self)
        #if os(iOS)
        TransferCenter.shared.signOut(server)
        #endif
        DesktopSession.serverDidChange()
        web.stopLoading()
        web.navigationDelegate = nil
        _ = await activeDownload?.cancel()
        cleanExport()
        let store = web.configuration.websiteDataStore
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) { refreshLogin() }

    func refreshLogin() {
        guard observing else { return }
        revision += 1
        let current = revision
        #if DEBUG && os(iOS)
        if previousLogin == nil { traceWeb("cookie lookup") }
        #endif
        cookies.getAllCookies { [weak self] all in
            guard let self, self.observing, self.revision == current else { return }
            #if DEBUG && os(iOS)
            if previousLogin == nil { traceWeb("cookie store ready") }
            #endif
            let login = DesktopSession.credentials(from: all, for: server).map {
                SharedLogin(server: self.server.url, credentials: $0)
            }
            #if os(iOS)
            let changed = previousLogin != login
            if previousLogin != nil && changed {
                clearRecents()
                TransferCenter.shared.signOut(server)
                // Invalidate a photo selection made under a different login.
                if phone.avatarTicket != nil { self.navigation.reset() }
            }
            previousLogin = login
            if let login, login.valid {
                if changed { restoreRecents(login) }
                let notices = NoticeCenter.shared
                let tag = DesktopSession.cacheTag(server, login.credentials)
                notices.connect(server, tag: tag)
                TransferCenter.shared.activate(server)
                if changed && UIApplication.shared.applicationState == .active { Task { await notices.foreground() } }
            } else {
                if startup { clearRecents() }
                startEntry()
                if loggedIn { NoticeCenter.shared.disconnect() }
            }
            #endif
            loggedIn = login?.valid == true
            #if os(iOS)
            if loggedIn { self.navigation.attach() }
            else {
                self.navigation.reset()
                // The sign-in page never gets native controls.
                if !loading { finishOpening() }
            }
            #endif
            do {
                if try CaptureAccess.read() != login || login == nil {
                    try CaptureAccess.replace(with: login)
                }
                sharingError = ""
            } catch { sharingError = error.localizedDescription }
        }
    }

    #if os(iOS)
    #if DEBUG
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        traceWeb("provisional")
    }
    #endif

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        cancelEntryDeadline()
        #if DEBUG
        traceWeb("redirect")
        #endif
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        #if DEBUG
        traceWeb("committed")
        #endif
        if awaitingFirstDocument { awaitingFirstDocument = false }
        self.navigation.reset()
    }
    #endif

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        #if DEBUG && os(iOS)
        traceWeb("finished")
        #endif
        loading = false
        #if os(iOS)
        // Older servers may not expose the personal list. Never cover them indefinitely.
        if startup {
            webFallback?.cancel()
            webFallback = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(7))
                    guard !Task.isCancelled, let self, self.startup, self.failure.isEmpty else { return }
                    guard self.recentPage != nil || self.usingStoredShell else { return }
                    let stage = await self.navigation.entryState()
                    guard !Task.isCancelled, self.startup, self.failure.isEmpty else { return }
                    if stage == .pending, self.recentPage != nil {
                        if !self.slowList {
                            self.slowList = true
                            #if DEBUG
                            self.traceWeb("waiting for live list")
                            #endif
                        }
                        continue
                    }
                    if stage == .empty, self.usingStoredShell, self.phone.mode == .legacy {
                        self.load()
                        return
                    }
                    if self.selectedRecent != nil && self.phone.mode == .chats && self.phone.personal { return }
                    self.finishRecents()
                    return
                }
            }
        }
        #endif
        refreshLogin()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        #if os(iOS)
        // The network request we just superseded and a cache miss can BOTH
        // produce -999. Only the current cache navigation may trigger recovery.
        if let navigation, navigation === cacheOnlyEntry {
            retryCacheMiss(navigation)
            return
        }
        #endif
        failed(error)
    }

    private func failed(_ error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled,
              (error as NSError).domain != "WebKitErrorDomain" || (error as NSError).code != 102 else { return }
        #if os(iOS)
        cancelEntryDeadline()
        #endif
        loading = false
        failure = error.localizedDescription
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        #if DEBUG && os(iOS)
        traceWeb("web process terminated")
        #endif
        #if os(iOS)
        // Invalidate callbacks and edge gestures from the dead document.
        cancelEntryDeadline()
        self.navigation.reset()
        #endif
        loading = false
        failure = "页面已暂停，请重新载入。"
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let embedded = action.targetFrame?.isMainFrame == false
        let blank = ["about:srcdoc", "about:blank"].contains(url.absoluteString)
        let origin = action.sourceFrame.securityOrigin
        let trusted = server.contains(scheme: origin.protocol, host: origin.host, port: origin.port)
        if !action.sourceFrame.isMainFrame {
            decisionHandler(embedded && blank ? .allow : .cancel)
        } else if embedded {
            decisionHandler(blank || server.acceptsMobileResource(url) ? .allow : .cancel)
        } else if server.acceptsMobileResource(url) {
            if action.shouldPerformDownload { decisionHandler(trusted ? .download : .cancel) }
            else if url.scheme == "blob" { decisionHandler(.cancel) }
            else if action.targetFrame == nil {
                decisionHandler(.cancel)
                webView.load(action.request)
            } else { decisionHandler(.allow) }
        } else {
            decisionHandler(.cancel)
            if trusted, action.navigationType == .linkActivated, url.user == nil, url.password == nil,
               ["https", "http"].contains(url.scheme ?? "") {
                external = url
            } else {
                loading = false
                transferError = "已阻止离开当前服务器的跳转。请使用 Convault 用户名和密码登录。"
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let url = response.response.url, server.acceptsMobileResource(url) ||
                (!response.isForMainFrame && ["about:blank", "about:srcdoc"].contains(url.absoluteString)) else {
            decisionHandler(.cancel)
            return
        }
        guard response.isForMainFrame else { decisionHandler(.allow); return }
        #if DEBUG && os(iOS)
        traceWeb("response headers")
        #endif
        #if os(iOS)
        let wasCacheOnly = cacheOnlyEntry != nil
        cancelEntryDeadline()
        if wasCacheOnly {
            guard let http = response.response as? HTTPURLResponse,
                  RecentPage.staticEntry(http, expected: server.workspaceURL()),
                  previousLogin?.valid == true, recentPage?.usable(at: Date()) == true else {
                decisionHandler(.cancel)
                load()
                return
            }
        }
        if let http = response.response as? HTTPURLResponse, [401, 403].contains(http.statusCode) {
            clearRecents()
        }
        #endif
        #if os(iOS)
        if !usingStoredShell, let http = response.response as? HTTPURLResponse {
            entryValidatedAt = RecentPage.staticEntry(http, expected: server.workspaceURL()) ? Date() : nil
            // The user can enter Tasks before the web conversation list appears.
            // Preserve the shell validation without extending the lifetime of the list.
            if var page = recentPage, let login = previousLogin, login.valid, page.usable(at: Date()) {
                page.entryValidatedAt = entryValidatedAt
                RecentStorage.shared.save(page, key: RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader))
            }
            #if DEBUG
            if entryValidatedAt != nil { traceWeb("verified static entry") }
            #endif
        }
        #endif
        // A root-only reverse proxy may not expose /app/. Retry just this entry once,
        // preserving the original conversation fragment even if WebKit stripped it.
        let fallback = pendingRootEntry
        pendingRootEntry = nil
        if let fallback, (response.response as? HTTPURLResponse)?.statusCode == 404,
           server.contains(url), url.path == "/app", url.query == nil {
            workspaceAtRoot = true
            decisionHandler(.cancel)
            webView.load(URLRequest(url: fallback))
            return
        }
        if let http = response.response as? HTTPURLResponse, http.statusCode >= 500 {
            failure = "服务器返回 HTTP \(http.statusCode)。"
            loading = false
            decisionHandler(.cancel)
            return
        }
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        let file = disposition?.lowercased().hasPrefix("attachment") == true || !response.canShowMIMEType
        decisionHandler(file ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void) {
        decisionHandler(request.url.map(server.contains) == true ? .allow : .cancel)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let name = (suggestedFilename as NSString).lastPathComponent
        guard let url = response.url, server.acceptsMobileResource(url),
              !name.isEmpty, ![".", "..", "/"].contains(name),
              activeDownload == nil, saveTo == nil else {
            transferError = "无法导出，请先完成正在保存的文件并检查来源。"
            completionHandler(nil)
            return
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("cv-share-" + UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
            let target = folder.appendingPathComponent(name)
            activeDownload = download
            downloading = true
            saveTo = target
            completionHandler(target)
        } catch {
            transferError = error.localizedDescription
            completionHandler(nil)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard activeDownload === download, let saveTo else { return }
        activeDownload = nil
        downloading = false
        self.download = Export(url: saveTo)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard activeDownload === download else { return }
        transferError = error.localizedDescription
        cleanExport()
    }

    func cleanExport() {
        if let saveTo { try? FileManager.default.removeItem(at: saveTo.deletingLastPathComponent()) }
        activeDownload = nil
        saveTo = nil
        download = nil
        downloading = false
    }
}

#if os(iOS)
extension Workspace {
    // A slow start must not hide the saved list, the retry button or an older server's page.
    private func limitOpening() {
        guard opening, openingLimit == nil else { return }
        openingLimit = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
            guard let self, !Task.isCancelled else { return }
            if self.recentPage != nil { self.finishOpening(); return }
            do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
            guard !Task.isCancelled else { return }
            self.finishOpening()
        }
    }

    /// Called whenever the page reports its layout or the saved list gives way to the live one.
    func reviewOpening() {
        guard opening, !openingSettles, !startup, phone.mode != .legacy else { return }
        openingSettles = true
        openingLimit?.cancel()
        // The bar and dock change the web view's size. Let that layout land under the cover.
        openingLimit = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
            guard !Task.isCancelled else { return }
            self?.finishOpening()
        }
    }

    private func finishOpening() {
        guard opening else { return }
        openingLimit?.cancel()
        openingLimit = nil
        opening = false
    }

    private func retryCacheMiss(_ navigation: WKNavigation) {
        guard cacheOnlyEntry === navigation, observing, startup, awaitingFirstDocument else { return }
        #if DEBUG
        traceWeb("static cache missed, retry online")
        #endif
        // load() clears the attempt before issuing a normal, non-recursive navigation.
        load()
    }

    private func cancelEntryDeadline() {
        cacheOnlyEntry = nil
        entryDeadline?.cancel()
        entryDeadline = nil
    }

    private func startEntry(_ page: RecentPage? = nil) {
        guard preparingEntry, observing else { return }
        let date = previousLogin?.valid == true && startup ? page?.reusableEntry(at: Date()) : nil
        loadEntry(nil, task: nil, cachedAt: date)
        guard date == nil, startup, let page, page.slowEntryFallback(at: Date()) != nil,
              let login = previousLogin, login.valid, !workspaceAtRoot else { return }
        entryDeadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            guard let self, !Task.isCancelled, self.observing, self.loading, self.startup,
                  self.awaitingFirstDocument, self.previousLogin == login, login.valid,
                  self.recentPage == page, let verified = page.slowEntryFallback(at: Date()) else { return }
            #if DEBUG
            self.traceWeb("slow entry cache fallback")
            #endif
            self.loadEntry(nil, task: nil, cachedAt: verified, cacheOnly: true)
        }
    }

    // Only the first root navigation may display cached rows. A live list, a deep link
    // or signing out permanently wins the race against a pending disk read.
    private func restoreRecents(_ login: SharedLogin) {
        guard startup, UIDevice.current.userInterfaceIdiom == .phone else { return }
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        recentExpiry = Task { [weak self] in
            let stored = await RecentStorage.shared.read(key: key)
            guard !Task.isCancelled, let self, self.startup, self.observing,
                  self.previousLogin == login, login.valid else { return }
            #if DEBUG
            self.traceWeb("personal cache read")
            #endif
            self.startEntry(stored)
            guard let page = stored, page.usable(at: Date()) else { return }
            self.personalRows = page.rows
            self.recentPage = page
            let end = min(page.saved.addingTimeInterval(RecentPage.lifetime),
                          login.credentials.expires ?? .distantPast)
            try? await Task.sleep(for: .seconds(max(0, end.timeIntervalSinceNow)))
            guard !Task.isCancelled, self.startup else { return }
            self.clearRecents()
        }
    }

    var localThreadTitle: String {
        personalRows.first(where: { $0.id == localThread?.id })?.title ?? "会话"
    }

    func stopThread() {
        threadRead?.cancel()
        threadRead = nil
        pendingThread = nil
        if localThread != nil { localThread = nil }
    }

    func cancelThread() {
        stopThread()
        if startup { selectedRecent = nil }
        else { navigation.returnFromThread() }
    }

    func threadRouteChanged(_ state: PhoneNavigation.State) {
        guard let pendingThread, state.thread != pendingThread else { return }
        if startup && (state.mode == .legacy || (state.personal && state.mode == .chats)) { return }
        stopThread()
    }

    func openThread(_ id: String) {
        guard pendingThread != id else { return }
        stopThread()
        guard observing, loggedIn, let login = previousLogin, login.valid,
              personalRows.contains(where: { $0.id == id }) else { return }
        pendingThread = id
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        threadRead = Task { [weak self] in
            guard let saved = await RecentStorage.shared.readThread(id, key: key),
                  !Task.isCancelled, let self, self.pendingThread == id, self.observing,
                  self.previousLogin == login, login.valid, saved.usable(at: Date()) else { return }
            self.localThread = saved
            let end = min(saved.saved.addingTimeInterval(RecentPage.lifetime),
                          login.credentials.expires ?? .distantPast)
            try? await Task.sleep(for: .seconds(max(0, end.timeIntervalSinceNow)))
            guard !Task.isCancelled else { return }
            self.stopThread()
        }
    }

    func receiveThread(_ id: String, lines: [RecentThread.Line]) {
        guard observing, loggedIn, let login = previousLogin, login.valid, phone.personal,
              phone.thread == id, phone.chat, phone.mode == .detail else { return }
        if pendingThread == id { stopThread() }
        guard personalRows.contains(where: { $0.id == id }) else { return }
        let thread = RecentThread(id: id, saved: Date(), lines: lines)
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        RecentStorage.shared.saveThread(thread, key: key)
    }

    func stopTaskPreview() {
        taskRead?.cancel()
        taskRead = nil
        if taskPreview != nil { taskPreview = nil }
    }

    func showTaskPreview(_ cid: String, _ id: String, _ title: String, top: CGFloat) {
        stopTaskPreview()
        guard observing, loggedIn, let login = previousLogin, login.valid, phone.personal else { return }
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        taskRead = Task { [weak self] in
            let value = await RecentStorage.shared.readDetail(conversation: cid, id: id, title: title, key: key)
            guard let value, let self, !Task.isCancelled, self.previousLogin == login, login.valid,
                  self.observing, self.phone.personal, self.phone.mode == .detail, value.usable(at: Date()),
                  self.web.url?.fragment == "/c/\(cid)/w/\(id)" else { return }
            self.taskPreview = (value, top)
            let end = min(value.saved.addingTimeInterval(RecentTaskDetail.lifetime),
                          login.credentials.expires ?? .distantPast)
            try? await Task.sleep(for: .seconds(min(15, max(0, end.timeIntervalSinceNow))))
            guard !Task.isCancelled else { return }
            self.stopTaskPreview()
        }
    }

    func updateTaskPreview(_ cid: String, _ id: String, _ snapshot: RecentTaskDetail?) {
        stopTaskPreview()
        guard observing, loggedIn, let login = previousLogin, login.valid, phone.personal else { return }
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        RecentStorage.shared.storeDetail(snapshot, conversation: cid, id: id, key: key)
    }

    func receiveTasks(_ rows: [RecentTasks.Row]) {
        guard observing, loggedIn, let login = previousLogin, login.valid,
              phone.personal, phone.mode == .tasks else { return }
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        RecentStorage.shared.saveTasks(RecentTasks(saved: Date(), rows: rows), key: key)
        #if DEBUG
        traceWeb("task list synchronized")
        #endif
    }

    func savedTasks() async -> (RecentTasks, Date)? {
        guard observing, loggedIn, let login = previousLogin, login.valid,
              queuedTasks || (phone.personal && phone.taskLoading) else { return nil }
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        let page = await RecentStorage.shared.readTasks(key: key)
        guard !Task.isCancelled, observing, previousLogin == login, login.valid,
              queuedTasks || (phone.personal && phone.taskLoading) else { return nil }
        guard let page else { return nil }
        let end = min(page.saved.addingTimeInterval(RecentTasks.lifetime),
                      login.credentials.expires ?? .distantPast)
        return end > Date() ? (page, end) : nil
    }

    func chooseTasks(_ show: Bool) {
        guard startup, recentPage != nil, previousLogin?.valid == true else { return }
        queuedTasks = show
        if !show { openingTasks = false }
        if show {
            selectRecent(nil)
            if !failure.isEmpty { load() }
            else { openQueuedTasks() }
        }
    }

    // Use the already running task request as soon as React has mounted
    // the personal sidebar. Never wait for the unrelated conversation GET.
    func openQueuedTasks() {
        guard queuedTasks, !openingTasks, startup, failure.isEmpty,
              phone.personal, phone.mode == .chats else { return }
        // Keep the same preview mounted until the browser confirms the new tab.
        openingTasks = true
        navigation.perform(.tasks, scope: phone.scope, rejected: { [weak self] in self?.finishRecents() })
    }

    func finishRecents(keepThread: Bool = false) {
        guard startup else { return }
        if !keepThread { stopThread() }
        cancelEntryDeadline()
        startup = false
        openingTasks = false
        if queuedTasks { queuedTasks = false }
        if slowList { slowList = false }
        recentExpiry?.cancel()
        recentExpiry = nil
        webFallback?.cancel()
        webFallback = nil
        if recentPage != nil { recentPage = nil }
        if selectedRecent != nil { selectedRecent = nil }
        reviewOpening()
    }

    func clearRecents() {
        taskSession += 1
        stopTaskPreview()
        stopThread()
        personalRows = []
        finishRecents()
        RecentStorage.shared.clear()
    }

    func selectRecent(_ id: String?) {
        guard let recentPage, recentPage.usable(at: Date()), previousLogin?.valid == true,
              id == nil || recentPage.rows.contains(where: { $0.id == id }) else { return }
        selectedRecent = id
        if let id {
            openThread(id)
            if !failure.isEmpty { load() }
        } else { stopThread() }
    }

    func receiveRecents(_ rows: [RecentPage.Row]) {
        guard observing, loggedIn, let login = previousLogin, login.valid,
              phone.mode == .chats, phone.personal, UIDevice.current.userInterfaceIdiom == .phone else { return }
        let page = RecentPage(saved: Date(), rows: rows, entryValidatedAt: entryValidatedAt)
        guard page.valid else { finishRecents(); return }
        #if DEBUG
        if startup { traceWeb("personal list synchronized") }
        #endif
        personalRows = page.rows
        let target = selectedRecent
        if !queuedTasks {
            finishRecents(keepThread: target != nil && page.rows.contains(where: { $0.id == target }))
        }
        let key = RecentStorage.key(origin: server.url, cookie: login.credentials.cookieHeader)
        RecentStorage.shared.save(page, key: key)
        // Resolve the ID against all current links, even if its position moved beyond 40.
        if let target { navigation.openRecent(target) }
    }
}
#endif
