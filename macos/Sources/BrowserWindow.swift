import AppKit
import WebKit

@MainActor
final class BrowserWindow: NSWindowController, NSWindowDelegate, NSSearchFieldDelegate, WKNavigationDelegate, WKUIDelegate {
    let webView: WKWebView
    let server: ServerLocation
    private weak var appOwner: DesktopApp?
    private let localOffice = LocalOfficeFiles()
    private let files: BrowserFiles
    private let errorPanel = NSStackView()
    private let errorDetail = NSTextField(wrappingLabelWithString: "")
    private var retryURL: URL
    private var pendingRootEntry: URL?
    private var rootOnly = false
    private var failed = false
    private var hasCommittedPage = false
    private var retryButton: NSButton?
    private var backButton: NSButton?
    private var forwardButton: NSButton?
    private let findBar = NSStackView()
    private let findField = NSSearchField(string: "")
    private let findResult = NSTextField(labelWithString: "")
    private var historyObservers: [NSKeyValueObservation] = []

    init(server: ServerLocation, configuration: WKWebViewConfiguration, owner: DesktopApp) {
        self.server = server
        self.appOwner = owner
        self.retryURL = server.url
        self.files = BrowserFiles(isTrustedURL: server.contains)
        configuration.userContentController.addUserScript(WKUserScript(
            source: "window.__convaultNativeOffice = true; window.__convaultReturnCopy = true;", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView = WKWebView(frame: .zero, configuration: configuration)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 800),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        super.init(window: window)
        window.title = "Convault"
        window.minSize = NSSize(width: 420, height: 360)
        window.isReleasedWhenClosed = false
        window.tabbingMode = .automatic
        window.tabbingIdentifier = "ConvaultBrowser"
        window.delegate = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.pageZoom = Self.savedZoom

        let root = NSView()
        window.contentView = root
        let controls = NSStackView()
        controls.orientation = .horizontal
        controls.spacing = 4
        let back = button("chevron.backward", "后退", #selector(goBack))
        let forward = button("chevron.forward", "前进", #selector(goForward))
        backButton = back
        forwardButton = forward
        for item in [back, forward, button("arrow.clockwise", "重新载入", #selector(reloadPage))] {
            controls.addArrangedSubview(item)
        }
        let accessories = NSTitlebarAccessoryViewController()
        accessories.layoutAttribute = .left
        controls.frame.size = controls.fittingSize
        accessories.view = controls
        window.addTitlebarAccessoryViewController(accessories)

        root.addSubview(webView)
        webView.translatesAutoresizingMaskIntoConstraints = false
        let title = NSTextField(labelWithString: "无法打开此页面")
        title.font = .systemFont(ofSize: 21, weight: .semibold)
        errorDetail.alignment = .center
        errorDetail.textColor = .secondaryLabelColor
        let retry = NSButton(title: "重试", target: self, action: #selector(reloadPage))
        retryButton = retry
        let actions = NSStackView(views: [
            retry,
            NSButton(title: "服务器设置…", target: owner, action: #selector(DesktopApp.settings)),
        ])
        actions.spacing = 8
        errorPanel.orientation = .vertical
        errorPanel.alignment = .centerX
        errorPanel.spacing = 12
        for view in [title, errorDetail, actions] { errorPanel.addArrangedSubview(view) }
        errorPanel.isHidden = true
        errorPanel.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(errorPanel)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: root.leadingAnchor), webView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            webView.topAnchor.constraint(equalTo: root.topAnchor), webView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            errorPanel.centerXAnchor.constraint(equalTo: root.centerXAnchor), errorPanel.centerYAnchor.constraint(equalTo: root.centerYAnchor),
            errorPanel.leadingAnchor.constraint(greaterThanOrEqualTo: root.leadingAnchor, constant: 24),
            errorPanel.widthAnchor.constraint(lessThanOrEqualToConstant: 480),
        ])
        buildFindBar(in: root)
        window.initialFirstResponder = webView
        historyObservers = [
            webView.observe(\.canGoBack, options: [.initial, .new]) { [weak self] _, _ in
                DispatchQueue.main.async { [weak self] in self?.updateNavigationButtons() }
            },
            webView.observe(\.canGoForward, options: [.initial, .new]) { [weak self] _, _ in
                DispatchQueue.main.async { [weak self] in self?.updateNavigationButtons() }
            },
        ]
    }

    required init?(coder: NSCoder) { nil }

    private func updateNavigationButtons() {
        backButton?.isEnabled = webView.canGoBack
        forwardButton?.isEnabled = webView.canGoForward
    }

    private func button(_ symbol: String, _ label: String, _ action: Selector) -> NSButton {
        let button = NSButton(image: NSImage(systemSymbolName: symbol, accessibilityDescription: label)!,
                              target: self, action: action)
        button.bezelStyle = .texturedRounded
        button.toolTip = label
        button.setAccessibilityLabel(label)
        return button
    }

    // MARK: Zoom, shared by every window

    private static let zoomKey = "desktopPageZoom"
    private static let zoomSteps: [CGFloat] = [0.75, 0.85, 1, 1.15, 1.3, 1.5, 1.75, 2]
    static var savedZoom: CGFloat {
        let value = CGFloat(UserDefaults.standard.double(forKey: zoomKey))
        return zoomSteps.contains(value) ? value : 1
    }
    /// The next size in a direction, or nil at either end. Zero returns to the actual size.
    static func zoom(_ direction: Int) -> CGFloat? {
        guard direction != 0 else { return savedZoom == 1 ? nil : 1 }
        let index = (zoomSteps.firstIndex(of: savedZoom) ?? 2) + direction
        return zoomSteps.indices.contains(index) ? zoomSteps[index] : nil
    }
    static func saveZoom(_ value: CGFloat) { UserDefaults.standard.set(Double(value), forKey: zoomKey) }

    // MARK: Find in page

    private func buildFindBar(in root: NSView) {
        findField.placeholderString = "在页面中查找"
        findField.setAccessibilityLabel("在页面中查找")
        findField.delegate = self
        findField.sendsWholeSearchString = true
        findResult.textColor = .secondaryLabelColor
        findResult.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        let done = NSButton(title: "完成", target: self, action: #selector(closeFind))
        done.bezelStyle = .rounded
        for view in [findField, findResult, button("chevron.up", "上一个", #selector(findPrevious)),
                     button("chevron.down", "下一个", #selector(findNext)), done] {
            findBar.addArrangedSubview(view)
        }
        findBar.spacing = 6
        findBar.edgeInsets = NSEdgeInsets(top: 8, left: 10, bottom: 8, right: 10)
        findBar.wantsLayer = true
        findBar.layer?.cornerRadius = 10
        let material = NSVisualEffectView()
        material.material = .popover
        material.wantsLayer = true
        material.layer?.cornerRadius = 10
        material.isHidden = true
        for view in [material, findBar] { view.translatesAutoresizingMaskIntoConstraints = false }
        material.addSubview(findBar)
        root.addSubview(material)
        NSLayoutConstraint.activate([
            findBar.leadingAnchor.constraint(equalTo: material.leadingAnchor), findBar.trailingAnchor.constraint(equalTo: material.trailingAnchor),
            findBar.topAnchor.constraint(equalTo: material.topAnchor), findBar.bottomAnchor.constraint(equalTo: material.bottomAnchor),
            material.topAnchor.constraint(equalTo: root.topAnchor, constant: 8),
            material.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -16),
            findField.widthAnchor.constraint(equalToConstant: 200),
        ])
    }

    @objc func showFind() {
        guard !failed else { return }
        findBar.superview?.isHidden = false
        window?.makeFirstResponder(findField)
        findField.selectText(nil)
    }

    @objc func closeFind() {
        findBar.superview?.isHidden = true
        findResult.stringValue = ""
        window?.makeFirstResponder(webView)
    }

    @objc func findNext() { find(backwards: false) }
    @objc func findPrevious() { find(backwards: true) }

    private func find(backwards: Bool) {
        let text = findField.stringValue
        guard !text.isEmpty else { showFind(); return }
        let options = WKFindConfiguration()
        options.backwards = backwards
        options.wraps = true
        webView.find(text, configuration: options) { [weak self] result in
            guard let self, self.findField.stringValue == text else { return }
            self.findResult.stringValue = result.matchFound ? "" : "未找到"
        }
    }

    func controlTextDidChange(_ notification: Notification) {
        if notification.object as? NSSearchField === findField { findResult.stringValue = "" }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
        guard control === findField, !textView.hasMarkedText() else { return false }
        switch command {
        case #selector(NSResponder.insertNewline(_:)):
            find(backwards: NSApp.currentEvent?.modifierFlags.contains(.shift) == true)
        case #selector(NSResponder.cancelOperation(_:)): closeFind()
        default: return false
        }
        return true
    }

    // The "+" button of the system tab bar.
    override func newWindowForTab(_ sender: Any?) { appOwner?.openTab(beside: self) }

    func entryURL(_ target: URL) -> URL {
        rootOnly ? target : server.desktopEntry(target)
    }

    func loadEntry(_ target: URL) {
        let page = entryURL(target)
        pendingRootEntry = page == target ? nil : target
        webView.load(URLRequest(url: page))
    }

    func home() { loadEntry(server.url) }
    @objc func goBack() { webView.goBack() }
    @objc func goForward() { webView.goForward() }
    @objc func reloadPage() {
        if failed || webView.url == nil {
            webView.load(URLRequest(url: retryURL, cachePolicy: .reloadIgnoringLocalCacheData))
        } else {
            webView.reload()
        }
    }

    func windowWillClose(_ notification: Notification) {
        localOffice.cancel()
        files.cancelAll()
        webView.stopLoading()
        appOwner?.didClose(self)
    }

    private func showError(_ message: String) {
        failed = true
        findBar.superview?.isHidden = true
        errorDetail.stringValue = message
        webView.isHidden = true
        errorPanel.isHidden = false
        window?.makeFirstResponder(retryButton)
    }

    private func trusts(_ origin: WKSecurityOrigin) -> Bool {
        server.contains(scheme: origin.protocol, host: origin.host, port: origin.port)
    }

    private func externalLink(_ action: WKNavigationAction) {
        guard action.sourceFrame.isMainFrame else { return }
        if let url = action.request.url, LocalOfficeRequest.handles(url) {
            guard trusts(action.sourceFrame.securityOrigin),
                  let current = webView.url, server.contains(current), let window else { return }
            guard let request = LocalOfficeRequest(url, server: server) else {
                let alert = NSAlert()
                alert.messageText = "无法打开本地文档"
                alert.informativeText = "文件链接无效，请重新打开文件预览后重试。"
                alert.beginSheetModal(for: window)
                return
            }
            localOffice.open(request, server: server, in: window)
            return
        }
        guard let url = action.request.url, let scheme = url.scheme?.lowercased(),
              ["https", "http", "mailto"].contains(scheme),
              url.user == nil, url.password == nil,
              trusts(action.sourceFrame.securityOrigin),
              action.navigationType == .linkActivated || action.targetFrame == nil else { return }
        NSWorkspace.shared.open(url)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if !action.sourceFrame.isMainFrame {
            let local = url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc"
            decisionHandler(action.targetFrame?.isMainFrame == false && local ? .allow : .cancel)
            return
        }
        if action.shouldPerformDownload {
            decisionHandler(files.accepts(url) && trusts(action.sourceFrame.securityOrigin) ? .download : .cancel)
        } else if server.contains(url) {
            if action.targetFrame?.isMainFrame == true { retryURL = url }
            decisionHandler(.allow)
        } else if action.targetFrame?.isMainFrame == false && (url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc" || files.accepts(url)) {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            if action.targetFrame?.isMainFrame != false { externalLink(action) }
            if action.targetFrame?.isMainFrame == true && !hasCommittedPage {
                showError("该地址转到了另一个来源。请在服务器设置中填写最终的服务器地址。")
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let url = response.response.url,
              files.accepts(url) || (!response.isForMainFrame && ["about:blank", "about:srcdoc"].contains(url.absoluteString))
        else { decisionHandler(.cancel); return }
        if response.isForMainFrame, let root = pendingRootEntry {
            // A transient error followed by Retry still belongs to the same entry.
            // Response URLs omit fragments. Keep the original target for a root-only server.
            let status = (response.response as? HTTPURLResponse)?.statusCode ?? 0
            let matches = server.contains(url) && url.path == "/app" && url.query == root.query
            if !matches || status < 500 { pendingRootEntry = nil }
            if matches && status == 404 {
                rootOnly = true
                decisionHandler(.cancel)
                loadEntry(root)
                return
            }
        }
        if let http = response.response as? HTTPURLResponse {
            if response.isForMainFrame && http.statusCode >= 500 {
                decisionHandler(.cancel)
                showError("服务器返回 HTTP \(http.statusCode)。请稍后重试，或检查服务器地址。")
                return
            }
            let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased()
                .split(separator: ";", maxSplits: 1).first?.trimmingCharacters(in: .whitespaces)
            if disposition == "attachment" { decisionHandler(.download); return }
        }
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        failed = false
        errorPanel.isHidden = true
        webView.isHidden = false
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        hasCommittedPage = true
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let url = webView.url, server.contains(url) { retryURL = url }
    }

    private func handleError(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        // WebKit reports a navigation being handed to a download as a policy cancellation.
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return }
        showError(e.localizedDescription)
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleError(error)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleError(error)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        showError("页面进程已退出。重新载入可继续使用。")
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard action.sourceFrame.isMainFrame, action.targetFrame == nil, let url = action.request.url, server.contains(url),
              trusts(action.sourceFrame.securityOrigin) else {
            externalLink(action)
            return nil
        }
        return appOwner?.newWindow(configuration: configuration)?.webView
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        let allowed = type == .microphone && frame.isMainFrame && trusts(origin) && trusts(frame.securityOrigin)
        decisionHandler(allowed ? .prompt : .deny)
    }

    func webViewDidClose(_ webView: WKWebView) { window?.performClose(nil) }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, trusts(frame.securityOrigin) else { completionHandler(nil); return }
        if parameters.allowsMultipleSelection || parameters.allowsDirectories {
            files.openPanel(webView, parameters: parameters, frame: frame, completion: completionHandler)
            return
        }
        webView.evaluateJavaScript("document.querySelector('input[data-cv-return]')?.dataset.cvReturn") { [weak self] value, _ in
            guard let self else { completionHandler(nil); return }
            let folder = (value as? String).flatMap { LocalOfficeFiles.suggestedDirectory(server: self.server, key: $0) }
            self.files.openPanel(webView, parameters: parameters, frame: frame, directory: folder,
                                 completion: completionHandler)
        }
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        files.attach(download)
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        files.attach(download)
    }
}
