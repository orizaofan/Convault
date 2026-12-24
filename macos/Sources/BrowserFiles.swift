import AppKit
import WebKit

/// WebKit needs a *new* file, even when the user has confirmed replacing an existing one.
/// Keep all incoming bytes separate until the download succeeds.
final class DownloadDestination {
    let selected: URL
    let incoming: URL
    private let scratch: URL
    private let scoped: Bool
    private let original: [FileAttributeKey: Any]?

    init(_ selected: URL) throws {
        let manager = FileManager.default
        self.selected = selected
        scoped = selected.startAccessingSecurityScopedResource()
        do {
            original = try Self.attributes(at: selected)
            if let original, original[.type] as? FileAttributeType != .typeRegular {
                throw CocoaError(.fileWriteInvalidFileName)
            }
            // Foundation can create an empty placeholder at a missing "appropriateFor"
            // URL. Ask for the same volume using the existing directory in that case.
            let existing = original == nil ? selected.deletingLastPathComponent() : selected
            scratch = try manager.url(for: .itemReplacementDirectory, in: .userDomainMask,
                                      appropriateFor: existing, create: true)
            incoming = scratch.appendingPathComponent(selected.lastPathComponent)
        } catch {
            if scoped { selected.stopAccessingSecurityScopedResource() }
            throw error
        }
    }

    private static func attributes(at url: URL) throws -> [FileAttributeKey: Any]? {
        do { return try FileManager.default.attributesOfItem(atPath: url.path) }
        catch let error as NSError where error.domain == NSCocoaErrorDomain
                && error.code == NSFileReadNoSuchFileError { return nil }
    }

    func finish() throws {
        let manager = FileManager.default
        if let original {
            let current = try Self.attributes(at: selected)
            // A replacement was confirmed for this particular file when the panel closed.
            for key in [FileAttributeKey.systemNumber, .systemFileNumber, .size, .modificationDate] {
                guard let saved = original[key] as? NSObject, saved.isEqual(current?[key]) else {
                    throw CocoaError(.fileWriteFileExists)
                }
            }
            _ = try manager.replaceItemAt(selected, withItemAt: incoming, options: .usingNewMetadataOnly)
        } else {
            // moveItem refuses to overwrite a file created after the user chose this name.
            try manager.moveItem(at: incoming, to: selected)
        }
    }

    deinit {
        try? FileManager.default.removeItem(at: scratch)
        if scoped { selected.stopAccessingSecurityScopedResource() }
    }
}

@MainActor
final class BrowserFiles: NSObject, WKDownloadDelegate {
    @MainActor private final class Transfer {
        let download: WKDownload
        weak var window: NSWindow?
        var selection: NSSavePanel?
        var destinationReply: (@MainActor @Sendable (URL?) -> Void)?
        var destination: DownloadDestination?
        var progress: NSPanel?

        init(_ download: WKDownload, window: NSWindow?) {
            self.download = download
            self.window = window
        }

        func reply(_ url: URL?) {
            let callback = destinationReply
            destinationReply = nil
            callback?(url)
        }
    }

    typealias ChooseDestination = @MainActor (NSSavePanel, NSWindow, @escaping (URL?) -> Void) -> Void
    private let chooseDestination: ChooseDestination
    private let isTrustedURL: (URL) -> Bool
    private var transfers: [ObjectIdentifier: Transfer] = [:]
    private var uploads: [NSOpenPanel: ([URL]?) -> Void] = [:]

    init(isTrustedURL: @escaping (URL) -> Bool, chooseDestination: @escaping ChooseDestination = { panel, window, reply in
        panel.beginSheetModal(for: window) { reply($0 == .OK ? panel.url : nil) }
    }) {
        self.isTrustedURL = isTrustedURL
        self.chooseDestination = chooseDestination
    }

    func accepts(_ url: URL?) -> Bool {
        guard var url else { return false }
        if url.scheme?.lowercased() == "blob" {
            // blob:https://host/uuid has the origin of the URL embedded after "blob:".
            guard let origin = URL(string: String(url.absoluteString.dropFirst(5))) else { return false }
            url = origin
        }
        guard ["http", "https"].contains(url.scheme?.lowercased()), url.host != nil,
              url.user == nil, url.password == nil else { return false }
        return isTrustedURL(url)
    }

    func openPanel(_ webView: WKWebView, parameters: WKOpenPanelParameters, frame: WKFrameInfo, directory: URL? = nil,
                   completion: @escaping ([URL]?) -> Void) {
        let origin = frame.securityOrigin
        var source = URLComponents()
        source.scheme = origin.protocol
        let host = origin.host
        source.host = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        if origin.port > 0 { source.port = origin.port }
        guard let window = webView.window, accepts(webView.url), accepts(source.url) else {
            completion(nil)
            return
        }
        let panel = NSOpenPanel()
        if let directory { panel.directoryURL = directory }
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = !parameters.allowsDirectories
        uploads[panel] = completion
        panel.beginSheetModal(for: window) { [weak self] result in
            self?.uploads.removeValue(forKey: panel)?(result == .OK ? panel.urls : nil)
        }
    }

    func attach(_ download: WKDownload) {
        let document = download.webView?.url
        let request = download.originalRequest?.url
        // A trusted download opened in a new window can precede its first document commit.
        let emptyWindow = document == nil || document?.absoluteString == "about:blank"
        guard let window = download.webView?.window, request == nil || accepts(request),
              accepts(document) || (emptyWindow && accepts(request)) else {
            download.cancel(nil)
            return
        }
        transfers[ObjectIdentifier(download)] = Transfer(download, window: window)
        download.delegate = self
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, decisionHandler: @escaping @MainActor @Sendable (WKDownload.RedirectPolicy) -> Void) {
        if accepts(request.url) {
            decisionHandler(.allow)
        } else {
            let id = ObjectIdentifier(download)
            let window = transfers[id]?.window
            discard(id)
            decisionHandler(.cancel)
            showError("下载链接已转向其他服务器。", in: window)
        }
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        let id = ObjectIdentifier(download)
        guard let transfer = transfers[id], let window = transfer.window else {
            transfers.removeValue(forKey: id)
            completionHandler(nil)
            return
        }
        guard accepts(response.url) else {
            discard(id)
            completionHandler(nil)
            showError("下载来源与当前服务器不符。", in: window)
            return
        }
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            transfers.removeValue(forKey: id)
            completionHandler(nil)
            showError("服务器返回 HTTP \(http.statusCode)。", in: window)
            return
        }
        let panel = NSSavePanel()
        panel.title = "保存下载"
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        let leaf = (suggestedFilename as NSString).lastPathComponent
        panel.nameFieldStringValue = ["", ".", "..", "/"].contains(leaf) ? "下载文件" : leaf
        transfer.selection = panel
        transfer.destinationReply = completionHandler
        chooseDestination(panel, window) { [weak self] selected in
            guard let self, self.transfers[id] === transfer else { return }
            transfer.selection = nil
            guard let selected else {
                self.discard(id)
                return
            }
            do {
                let destination = try DownloadDestination(selected)
                transfer.destination = destination
                transfer.reply(destination.incoming)
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in
                    self?.showProgress(for: id)
                }
            } catch {
                self.discard(id)
                self.showError(error.localizedDescription, in: window)
            }
        }
    }

    private func showProgress(for id: ObjectIdentifier) {
        guard let transfer = transfers[id], let url = transfer.destination?.selected else { return }
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 350, height: 102),
                            styleMask: [.titled, .utilityWindow, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.title = "正在下载"
        let name = NSTextField(labelWithString: url.lastPathComponent)
        name.lineBreakMode = .byTruncatingMiddle
        name.frame = NSRect(x: 18, y: 67, width: 314, height: 18)
        let progress = NSProgressIndicator(frame: NSRect(x: 18, y: 43, width: 314, height: 12))
        if #available(macOS 14.0, *) { progress.observedProgress = transfer.download.progress }
        progress.startAnimation(nil)
        let cancel = NSButton(title: "取消下载", target: self, action: #selector(cancelProgress(_:)))
        cancel.frame = NSRect(x: 245, y: 8, width: 94, height: 28)
        panel.contentView?.addSubview(name)
        panel.contentView?.addSubview(progress)
        panel.contentView?.addSubview(cancel)
        transfer.progress = panel
        panel.center()
        panel.orderFront(nil)
    }

    @objc private func cancelProgress(_ button: NSButton) {
        guard let id = transfers.first(where: { $0.value.progress === button.window })?.key else { return }
        cancel(id)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let id = ObjectIdentifier(download)
        guard let transfer = transfers[id] else { return }
        defer { discard(id) }
        do { try transfer.destination?.finish() }
        catch { showError(error.localizedDescription, in: transfer.window) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let id = ObjectIdentifier(download)
        guard let transfer = transfers[id] else { return }
        discard(id)
        let reason = error as NSError
        if reason.domain != NSURLErrorDomain || reason.code != NSURLErrorCancelled {
            showError(reason.localizedDescription, in: transfer.window)
        }
    }

    private func showError(_ message: String, in window: NSWindow?) {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = "未能保存下载"
        alert.informativeText = message
        alert.beginSheetModal(for: window)
    }

    private func discard(_ id: ObjectIdentifier) {
        guard let transfer = transfers.removeValue(forKey: id) else { return }
        transfer.selection?.cancel(nil)
        transfer.reply(nil)
        transfer.progress?.close()
    }

    private func cancel(_ id: ObjectIdentifier) {
        let download = transfers[id]?.download
        discard(id)
        download?.cancel(nil)
    }

    func cancelAll() {
        let panels = uploads
        uploads.removeAll()
        for (panel, reply) in panels {
            panel.cancel(nil)
            reply(nil)
        }
        for id in Array(transfers.keys) { cancel(id) }
    }
}
