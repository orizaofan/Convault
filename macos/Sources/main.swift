import AppKit
import WebKit
import SwiftUI
import Combine

@MainActor
final class DesktopApp: NSObject, NSApplicationDelegate, NSMenuItemValidation, WKHTTPCookieStoreObserver {
    private var server = UserDefaults.standard.string(forKey: ServerLocation.defaultsKey)
        .flatMap(ServerLocation.init(address:)) ?? .production
    private var browsers: [BrowserWindow] = []
    private var settingsWindow: SettingsWindow?
    private lazy var updates = ClientUpdates(server: server)
    private var updateWindow: NSWindow?
    private var updateItem: NSMenuItem?
    private var updateCheck: Task<Void, Never>?
    private var updateObserver: AnyCancellable?

    func applicationDidBecomeActive(_ notification: Notification) {
        scheduleUpdateCheck()
    }

    private func scheduleUpdateCheck() {
        updateCheck?.cancel()
        updateCheck = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 8_000_000_000) } catch { return }
            await self?.updates.check()
        }
    }

    private func observeUpdates() {
        updateObserver = updates.$latest.sink { [weak self] _ in
            DispatchQueue.main.async { self?.displayUpdate() }
        }
    }

    private func displayUpdate() {
        let available = updates.update
        updateItem?.title = available.map { "查看新版 " + $0.label + "…" } ?? "检查更新…"
        for browser in browsers {
            browser.window?.subtitle = available.map { "可更新至 " + $0.label } ?? ""
        }
    }

    @objc private func checkUpdates() {
        if let window = updateWindow, window.isVisible {
            window.makeKeyAndOrderFront(nil)
            Task { await updates.check(manual: true) }
            return
        }
        let controller = NSHostingController(rootView: ClientUpdateView(updates: updates)
            .frame(width: 380, height: 360))
        let window = NSWindow(contentViewController: controller)
        window.title = "检查更新"
        window.styleMask = [.titled, .closable]
        window.isReleasedWhenClosed = false
        window.center()
        window.makeKeyAndOrderFront(nil)
        updateWindow = window
    }
    private let webProcessPool = WKProcessPool()
    private var desktopAccess: DesktopAccess?
    private var quickSearch: QuickSearchPanel?
    private lazy var relay = MacRelay { [weak self] id in self?.openDestination(.conversation(id)) }
    private var collections: [UUID: BatchCaptureWindow] = [:]

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenus()
        observeUpdates()
        relay.start(server)
        NSApp.servicesProvider = self
        WKWebsiteDataStore.default().httpCookieStore.add(self)
        desktopAccess = DesktopAccess(
            showSearch: { [weak self] in self?.presentSearch() },
            showCapture: { [weak self] in self?.openDestination(.capture("")) },
            showLibrary: { [weak self] in self?.openDestination(.library) },
            server: { [weak self] in self?.server ?? .production },
            openTask: { [weak self] conversation, work in self?.openDestination(.task(conversation, work)) }
        )
        if collections.isEmpty { _ = newWindow() }
        if UserDefaults.standard.string(forKey: ServerLocation.defaultsKey) == nil {
            settings()
        }
        NSApp.activate(ignoringOtherApps: true)
    }
    func applicationWillTerminate(_ notification: Notification) {
        relay.stop()
        desktopAccess?.invalidate()
        WKWebsiteDataStore.default().httpCookieStore.remove(self)
    }
    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        relay.reset()
        desktopAccess?.resetTasks()
        for collection in collections.values { collection.sessionCookiesDidChange() }
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        mayCloseCollections(action: "退出 Convault") ? .terminateNow : .terminateCancel
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { _ = newWindow() }
        return true
    }

    @discardableResult
    func newWindow(configuration supplied: WKWebViewConfiguration? = nil, initialURL: URL? = nil) -> BrowserWindow? {
        let configuration: WKWebViewConfiguration
        if let supplied = supplied {
            configuration = supplied // WebKit requires its own configuration for a window opened by a page.
        } else {
            configuration = WKWebViewConfiguration()
            configuration.processPool = webProcessPool
            configuration.websiteDataStore = .default()
            configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        }
        let browser = BrowserWindow(server: server, configuration: configuration, owner: self)
        guard let window = browser.window else { return nil }
        if let previous = browsers.last?.window {
            let top = NSPoint(x: previous.frame.minX + 20, y: previous.frame.maxY - 20)
            window.cascadeTopLeft(from: top)
        } else {
            if !window.setFrameUsingName("ConvaultBrowser") { window.center() }
            window.setFrameAutosaveName("ConvaultBrowser")
        }
        browsers.append(browser)
        displayUpdate()
        browser.showWindow(nil)
        window.makeKeyAndOrderFront(nil)
        if supplied == nil { browser.loadEntry(initialURL ?? server.url) }
        return browser
    }

    func didClose(_ browser: BrowserWindow) { browsers.removeAll { $0 === browser } }

    private var current: BrowserWindow? {
        browsers.first { $0.window === NSApp.keyWindow } ?? browsers.first { $0.window === NSApp.mainWindow }
    }
    @objc func newDocument() { _ = newWindow() }
    @objc private func newTab() {
        if let current { openTab(beside: current) } else { _ = newWindow() }
    }
    func openTab(beside browser: BrowserWindow) {
        guard let host = browser.window, let tab = newWindow()?.window, tab.tabGroup !== host.tabGroup || tab.tabGroup == nil
        else { return }
        host.addTabbedWindow(tab, ordered: .above)
        tab.makeKeyAndOrderFront(nil)
    }
    @objc private func findInPage() { current?.showFind() }
    @objc private func findNext() { current?.findNext() }
    @objc private func findPrevious() { current?.findPrevious() }
    /// The menu item's tag is the direction. Zero returns to the actual size.
    @objc private func changeZoom(_ sender: NSMenuItem) {
        guard let zoom = BrowserWindow.zoom(sender.tag) else { return }
        BrowserWindow.saveZoom(zoom)
        for browser in browsers { browser.webView.pageZoom = zoom }
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        for (title, action) in [("快速搜索…", #selector(searchFromMenu)), ("快速收集…", #selector(captureFromMenu)),
                                ("新建窗口", #selector(newDocument))] {
            menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
        }
        return menu
    }

    @objc func back() { current?.goBack() }
    @objc func forward() { current?.goForward() }
    @objc func reload() { current?.reloadPage() }
    @objc func home() { current?.home() }
    @objc private func relayFromMenu() { relay.present() }
    @objc private func searchFromMenu() { presentSearch() }
    @objc private func captureFromMenu() { openDestination(.capture("")) }
    @objc private func togglePin() {
        guard let window = current?.window else { return }
        window.level = window.level == .floating ? .normal : .floating
    }

    private func presentSearch(prefill: String? = nil) {
        if quickSearch == nil {
            quickSearch = QuickSearchPanel(
                server: { [weak self] in self?.server ?? .production },
                onSearch: { [weak self] text in self?.openDestination(.search(text)) },
                onOpen: { [weak self] destination in self?.openDestination(destination) })
        }
        quickSearch?.present(prefill: prefill)
    }

    private func openDestination(_ destination: ServerLocation.Destination) {
        let url = server.url(for: destination)
        NSApp.activate(ignoringOtherApps: true)
        // A collection form may already contain edited text, files or an upload.
        // Only reuse read-only pages already showing the requested view.
        if case .capture = destination { _ = newWindow(initialURL: url); return }
        let existing = (NSApp.orderedWindows.compactMap { $0.windowController as? BrowserWindow } + browsers).first { // background tabs last
            guard $0.window?.attachedSheet == nil, let shown = $0.webView.url, server.contains(shown) else { return false }
            return URLComponents(url: shown, resolvingAgainstBaseURL: false)?.percentEncodedFragment?
                .split(separator: "?", maxSplits: 1).first.map(String.init) == destination.path
        }
        if let browser = existing, let window = browser.window {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            if case .search = destination, browser.webView.url != browser.entryURL(url) { browser.loadEntry(url) }
        } else {
            _ = newWindow(initialURL: url)
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        do { try showCollection(urls) }
        catch {
            let alert = NSAlert()
            alert.messageText = "无法收集所选文件"
            alert.informativeText = error.localizedDescription
            alert.runModal()
        }
    }

    @objc(captureFiles:userData:error:)
    func captureFiles(_ pasteboard: NSPasteboard, userData: String?,
                      error reply: AutoreleasingUnsafeMutablePointer<NSString?>) {
        var urls = pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        if urls.isEmpty, let paths = pasteboard.propertyList(forType: .init("NSFilenamesPboardType")) as? [String] {
            urls = paths.map { URL(fileURLWithPath: $0) }
        }
        do { try showCollection(urls) }
        catch { reply.pointee = error.localizedDescription as NSString }
    }

    private func showCollection(_ urls: [URL]) throws {
        guard !urls.isEmpty else { throw DesktopAPIError.unavailable("请先在 Finder 中选择文件。") }
        var seen = Set<URL>()
        var files: [URL] = []
        for url in urls {
            let file = url.standardizedFileURL
            guard url.isFileURL, (try? file.resolvingSymlinksInPath().resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
                throw DesktopAPIError.unavailable("请检查「\(url.lastPathComponent)」。收集支持普通文件，文件夹可先压缩后添加。")
            }
            if seen.insert(file).inserted { files.append(file) }
        }
        let id = UUID()
        let owner = server
        let collection = BatchCaptureWindow(urls: files, server: owner, onSaved: { [weak self] conversation in
            guard let self, self.server == owner else { return }
            self.openDestination(.conversation(conversation))
        }, onClose: { [weak self] in self?.collections[id] = nil }, onOpenLibrary: { [weak self] in
            guard let self, self.server == owner else { return }
            self.openDestination(.library)
        })
        collections[id] = collection
        NSApp.activate(ignoringOtherApps: true)
        collection.showWindow(nil)
        collection.window?.makeKeyAndOrderFront(nil)
    }

    private func mayCloseCollections(action: String) -> Bool {
        guard !collections.isEmpty else { return true }
        let alert = NSAlert()
        alert.messageText = "关闭打开的文件收集单？"
        alert.informativeText = "还有 \(collections.count) 张收集单打开。\(action)会关闭这些窗口，未完成的收集将停止。"
        alert.addButton(withTitle: "继续收集")
        alert.addButton(withTitle: action)
        return alert.runModal() == .alertSecondButtonReturn
    }

    // Services receives the selection on its own pasteboard, including when invoked by another app.
    @objc(searchSelection:userData:error:)
    func searchSelection(_ pasteboard: NSPasteboard, userData: String?,
                         error: AutoreleasingUnsafeMutablePointer<NSString?>) {
        guard let text = selectedText(from: pasteboard, error: error) else { return }
        presentSearch(prefill: text)
    }

    @objc(captureSelection:userData:error:)
    func captureSelection(_ pasteboard: NSPasteboard, userData: String?,
                          error: AutoreleasingUnsafeMutablePointer<NSString?>) {
        guard let text = selectedText(from: pasteboard, error: error) else { return }
        openDestination(.capture(text))
    }

    private func selectedText(from pasteboard: NSPasteboard, error: AutoreleasingUnsafeMutablePointer<NSString?>) -> String? {
        let text = pasteboard.string(forType: .string) ?? pasteboard.readObjects(forClasses: [NSString.self])?.first as? String
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            error.pointee = "请先选中一段文字。"
            return nil
        }
        return text
    }
    @objc func openInBrowser() {
        guard let browser = current else { return }
        let url = browser.webView.url.flatMap { server.contains($0) ? $0 : nil } ?? server.url
        NSWorkspace.shared.open(url)
    }
    @objc func settings() {
        if settingsWindow == nil {
            settingsWindow = SettingsWindow { [weak self] next in
                guard let self = self, next != self.server else { return }
                guard self.mayCloseCollections(action: "切换服务器") else { return }
                DesktopSession.serverDidChange()
                for collection in Array(self.collections.values) { collection.close() }
                self.quickSearch?.close()
                self.quickSearch = nil
                self.relay.stop()
                self.updateCheck?.cancel()
                self.updateWindow?.close()
                self.updateWindow = nil
                self.server = next
                self.updates = ClientUpdates(server: next)
                self.observeUpdates()
                self.scheduleUpdateCheck()
                self.relay.start(next)
                self.desktopAccess?.resetTasks()
                UserDefaults.standard.set(next.url.absoluteString, forKey: ServerLocation.defaultsKey)
                // Old windows have a different origin policy and history.
                for browser in self.browsers { browser.close() }
                _ = self.newWindow()
            }
        }
        settingsWindow?.present(server)
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        switch menuItem.action {
        case #selector(back): return current?.webView.canGoBack == true
        case #selector(forward): return current?.webView.canGoForward == true
        case #selector(togglePin):
            menuItem.state = current?.window?.level == .floating ? .on : .off
            return current != nil
        case #selector(changeZoom): return !browsers.isEmpty && BrowserWindow.zoom(menuItem.tag) != nil
        case #selector(reload), #selector(home), #selector(openInBrowser),
             #selector(findInPage), #selector(findNext), #selector(findPrevious): return current != nil
        default: return true
        }
    }

    private func buildMenus() {
        let bar = NSMenu()
        func menu(_ name: String) -> NSMenu {
            let m = NSMenu(title: name)
            bar.addItem(withTitle: name, action: nil, keyEquivalent: "").submenu = m
            return m
        }
        func item(_ m: NSMenu, _ title: String, _ action: Selector, _ key: String = "",
                  _ modifiers: NSEvent.ModifierFlags = [.command], _ target: AnyObject? = nil) {
            let entry = m.addItem(withTitle: title, action: action, keyEquivalent: key)
            entry.keyEquivalentModifierMask = modifiers
            entry.target = target
        }
        let application = menu("Convault")
        item(application, "关于 Convault", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), "", [], NSApp)
        item(application, "检查更新…", #selector(checkUpdates), "", [], self)
        updateItem = application.items.last
        application.addItem(.separator())
        item(application, "服务器设置…", #selector(settings), ",", [.command], self)
        application.addItem(.separator())
        let services = NSMenu(title: "服务")
        application.addItem(withTitle: "服务", action: nil, keyEquivalent: "").submenu = services
        NSApp.servicesMenu = services
        application.addItem(.separator())
        item(application, "隐藏 Convault", #selector(NSApplication.hide(_:)), "h", [.command], NSApp)
        item(application, "隐藏其他", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option], NSApp)
        item(application, "显示全部", #selector(NSApplication.unhideAllApplications(_:)), "", [], NSApp)
        application.addItem(.separator())
        item(application, "退出 Convault", #selector(NSApplication.terminate(_:)), "q", [.command], NSApp)

        let file = menu("文件")
        item(file, "新建窗口", #selector(newDocument), "n", [.command], self)
        item(file, "新建标签页", #selector(newTab), "t", [.command], self)
        item(file, "快速收集…", #selector(captureFromMenu), "n", [.command, .shift], self)
        item(file, "iCloud 接力…", #selector(relayFromMenu), "", [], self)
        item(file, "关闭窗口", #selector(NSWindow.performClose(_:)), "w")
        let edit = menu("编辑")
        for (title, selector, key, modifiers) in [
            ("撤销", "undo:", "z", NSEvent.ModifierFlags.command),
            ("重做", "redo:", "z", [.command, .shift]),
            ("剪切", "cut:", "x", [.command]), ("拷贝", "copy:", "c", [.command]),
            ("粘贴", "paste:", "v", [.command]), ("全选", "selectAll:", "a", [.command]),
        ] { item(edit, title, NSSelectorFromString(selector), key, modifiers) }
        edit.addItem(.separator())
        item(edit, "在页面中查找…", #selector(findInPage), "f", [.command], self)
        item(edit, "查找下一个", #selector(findNext), "g", [.command], self)
        item(edit, "查找上一个", #selector(findPrevious), "g", [.command, .shift], self)
        let view = menu("显示")
        for (title, key, direction) in [("放大", "+", 1), ("放大", "=", 1), ("缩小", "-", -1), ("实际大小", "0", 0)] {
            item(view, title, #selector(changeZoom), key, [.command], self)
            view.items.last?.tag = direction
            if key == "=" { // The same key without Shift.
                view.items.last?.isHidden = true
                view.items.last?.allowsKeyEquivalentWhenHidden = true
            }
        }
        let navigate = menu("导航")
        item(navigate, "快速搜索…", #selector(searchFromMenu), "f", [.command, .shift], self)
        item(navigate, "后退", #selector(back), "[", [.command], self)
        item(navigate, "前进", #selector(forward), "]", [.command], self)
        item(navigate, "重新载入", #selector(reload), "r", [.command], self)
        item(navigate, "打开服务器首页", #selector(home), "", [], self)
        item(navigate, "在默认浏览器中打开", #selector(openInBrowser), "", [], self)

        let window = menu("窗口")
        item(window, "保持窗口置顶", #selector(togglePin), "", [], self)
        item(window, "最小化", #selector(NSWindow.performMiniaturize(_:)), "m")
        item(window, "缩放", #selector(NSWindow.performZoom(_:)))
        item(window, "进入/退出全屏", #selector(NSWindow.toggleFullScreen(_:)), "f", [.control, .command])
        window.addItem(.separator())
        item(window, "全部置于顶层", #selector(NSApplication.arrangeInFront(_:)), "", [], NSApp)
        NSApp.windowsMenu = window
        NSApp.mainMenu = bar
    }
}

@MainActor
private final class SettingsWindow: NSWindowController {
    private let field = NSTextField(string: "")
    private let error = NSTextField(wrappingLabelWithString: "")
    private let apply: (ServerLocation) -> Void

    init(apply: @escaping (ServerLocation) -> Void) {
        self.apply = apply
        let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 494, height: 205),
                             styleMask: [.titled, .closable], backing: .buffered, defer: false)
        super.init(window: panel)
        panel.title = "服务器设置"
        panel.isReleasedWhenClosed = false
        panel.center()
        let label = NSTextField(labelWithString: "Convault 服务器地址")
        label.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
        field.placeholderString = "https://convault.example.com"
        field.setAccessibilityLabel(label.stringValue)
        let detail = NSTextField(wrappingLabelWithString: "请输入 HTTPS 地址。本机开发服务也可使用 http://localhost 或回环 IP。")
        detail.textColor = .secondaryLabelColor
        error.textColor = .systemRed
        error.isHidden = true
        let cancel = NSButton(title: "取消", target: self, action: #selector(dismiss))
        cancel.keyEquivalent = "\u{1b}"
        let save = NSButton(title: "保存", target: self, action: #selector(saveAddress))
        save.keyEquivalent = "\r"
        let buttons = NSStackView(views: [cancel, save])
        let content = NSView()
        panel.contentView = content
        let stack = NSStackView(views: [label, field, detail, error])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        for view in [stack, buttons] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
            field.widthAnchor.constraint(equalTo: stack.widthAnchor),
            buttons.trailingAnchor.constraint(equalTo: stack.trailingAnchor),
            buttons.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
        ])
        panel.initialFirstResponder = field
    }

    required init?(coder: NSCoder) { nil }

    func present(_ server: ServerLocation) {
        if window?.isVisible != true {
            field.stringValue = server.url.absoluteString
            error.isHidden = true
        }
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        window?.makeFirstResponder(field)
    }

    @objc private func dismiss() { close() }
    @objc private func saveAddress() {
        guard let next = ServerLocation(address: field.stringValue) else {
            error.stringValue = "地址无效。请检查协议、主机和端口，并移除账号、查询参数和片段。"
            error.isHidden = false
            window?.makeFirstResponder(field)
            return
        }
        close()
        apply(next)
    }
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = DesktopApp()
    application.setActivationPolicy(.regular)
    application.delegate = delegate
    withExtendedLifetime(delegate) { application.run() }
}
