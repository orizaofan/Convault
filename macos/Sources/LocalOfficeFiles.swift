import AppKit
import WebKit

/// Only the viewing links emitted by Convault may start a native document download.
/// Do not pass arbitrary custom schemes, paths, or remote URLs to another application.
struct LocalOfficeRequest {
    let downloadURL: URL
    let copyKey: String?
    let filename: String

    // Macro-enabled formats (docm/xlsm/xlsb/pptm) are deliberately excluded: download those instead.
    static let extensions: [String: Set<String>] = [
        "ms-word": ["doc", "docx", "dot", "dotx", "rtf"],
        "ms-excel": ["xls", "xlsx", "xlt", "xltx", "csv"],
        "ms-powerpoint": ["ppt", "pptx", "pps", "ppsx", "pot", "potx"],
    ]

    static func handles(_ url: URL) -> Bool { extensions[url.scheme?.lowercased() ?? ""] != nil }

    init?(_ url: URL, server: ServerLocation) {
        guard let scheme = url.scheme?.lowercased(), let allowed = Self.extensions[scheme] else { return nil }
        let spec = String(url.absoluteString.dropFirst(scheme.count + 1))
        // Foundation may percent-encode the protocol's separators. Preserve escapes in the URL itself.
        guard let prefix = ["ofv|u|", "ofv%7cu%7c"].first(where: { spec.lowercased().hasPrefix($0) }) else { return nil }
        let target = String(spec.dropFirst(prefix.count))
        // An opaque URL created from raw pipes also escapes the nested scheme and existing percent signs.
        let address = target.lowercased().hasPrefix("https%3a") || target.lowercased().hasPrefix("http%3a")
            ? target.removingPercentEncoding : target
        guard let address, var partsURL = URLComponents(string: address) else { return nil }
        if let hint = partsURL.fragment {
            guard hint.range(of: "^cv-copy=[0-9]+-[0-9]+-[a-zA-Z0-9_-]{1,40}$", options: .regularExpression) != nil else { return nil }
            copyKey = String(hint.dropFirst("cv-copy=".count))
            partsURL.fragment = nil
        } else {
            copyKey = nil
        }
        guard let remote = partsURL.url, server.contains(remote),
              remote.query == nil, remote.fragment == nil, remote.user == nil, remote.password == nil else { return nil }
        let path = remote.pathComponents
        let base = server.url.pathComponents.filter { $0 != "/" }
        let parts = path.filter { $0 != "/" }
        guard parts.count == base.count + 3, Array(parts.prefix(base.count)) == base,
              parts[base.count] == "dl", parts[base.count + 1].hasPrefix("cvd_"),
              parts[base.count + 1].range(of: "^cvd_[A-Za-z0-9_-]{20,}$", options: .regularExpression) != nil else { return nil }
        let name = parts.last!
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
              name.rangeOfCharacter(from: .controlCharacters) == nil,
              allowed.contains((name as NSString).pathExtension.lowercased()) else { return nil }
        downloadURL = remote
        filename = name
    }
}

private final class LocalOfficeTransport: NSObject, URLSessionTaskDelegate, URLSessionDownloadDelegate {
    // Grants are only valid on the selected server; never leak them through a redirect.
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {}
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > LocalOfficeFiles.maxBytes || totalBytesExpectedToWrite > LocalOfficeFiles.maxBytes {
            downloadTask.cancel()
        }
    }
}

@MainActor
final class LocalOfficeFiles {
    nonisolated static let maxBytes: Int64 = 512 * 1024 * 1024
    private static let transport: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 300
        return URLSession(configuration: config, delegate: LocalOfficeTransport(), delegateQueue: nil)
    }()
    private var task: Task<Void, Never>?
    private var progress: NSAlert?

    // Store only the generated directory ID. A page can suggest a starting folder,
    // never supply a local path or select a file on the user's behalf.
    private static func folderKey(_ server: ServerLocation, _ key: String) -> String {
        "OfficeCopy:" + server.url.absoluteString + ":" + key
    }

    static func suggestedDirectory(server: ServerLocation, key: String) -> URL? {
        guard let id = UserDefaults.standard.string(forKey: folderKey(server, key)),
              UUID(uuidString: id) != nil,
              let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        else { return nil }
        return support.appendingPathComponent("Convault/Opened Documents", isDirectory: true)
            .appendingPathComponent(id, isDirectory: true)
    }

    /// Each open gets a separate folder; opening again must never replace the user's local edits.
    static func preserve(_ temporary: URL, filename: String, root: URL) throws -> URL {
        let dir = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                               attributes: [.posixPermissions: 0o700])
        var file = dir.appendingPathComponent(filename)
        do {
            try FileManager.default.moveItem(at: temporary, to: file)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            // Mark it as downloaded so the opening app applies its usual protections (e.g. Office Protected View).
            var values = URLResourceValues()
            values.quarantineProperties = [kLSQuarantineTypeKey as String: kLSQuarantineTypeWebDownload,
                                           kLSQuarantineAgentNameKey as String: "Convault"]
            try? file.setResourceValues(values)
            return file
        } catch {
            try? FileManager.default.removeItem(at: dir)
            throw error
        }
    }

    func open(_ request: LocalOfficeRequest, server: ServerLocation, in window: NSWindow) {
        guard task == nil else { return }
        let alert = NSAlert()
        alert.messageText = "正在打开本地文档"
        alert.informativeText = request.filename
        alert.addButton(withTitle: "取消")
        progress = alert
        alert.beginSheetModal(for: window) { [weak self, weak alert] _ in
            guard let self, self.progress === alert else { return }
            self.task?.cancel()
        }
        task = Task { [weak self, weak window] in
            guard let self, let window else { return }
            var saved: URL?
            do {
                let login = try await DesktopSession.current(for: server)
                var download = URLRequest(url: request.downloadURL, cachePolicy: .reloadIgnoringLocalCacheData)
                download.setValue("Convault-Mac/0.3.1", forHTTPHeaderField: "User-Agent")
                let (temporary, response) = try await Self.transport.download(for: download)
                defer { try? FileManager.default.removeItem(at: temporary) }
                try await login.confirmCurrent()
                guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    throw DesktopAPIError.unavailable(status == 401 ? "下载链接已失效，请重新点击打开。" : "文件下载失败（HTTP \(status)），请重试。")
                }
                let type = (http.mimeType ?? "").lowercased()
                let size = try temporary.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard size > 0, Int64(size) <= Self.maxBytes,
                      !["text/html", "application/json"].contains(type) else {
                    throw DesktopAPIError.unavailable("返回的文件无效或超过 512 MB，请下载原文件后打开。")
                }
                let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                          appropriateFor: nil, create: true)
                let root = support.appendingPathComponent("Convault/Opened Documents", isDirectory: true)
                let file = try Self.preserve(temporary, filename: request.filename, root: root)
                saved = file
                try await login.confirmCurrent()
                guard let application = NSWorkspace.shared.urlForApplication(toOpen: file),
                      application.standardizedFileURL != Bundle.main.bundleURL.standardizedFileURL else {
                    throw DesktopAPIError.unavailable("没有找到可打开此文件的应用。请安装 WPS、Word 或其他兼容的办公软件后重试。")
                }
                if let key = request.copyKey {
                    UserDefaults.standard.set(file.deletingLastPathComponent().lastPathComponent,
                                              forKey: Self.folderKey(server, key))
                }
                self.finish(in: window)
                // Open the local copy with the user's default application, not a vendor-specific URI.
                NSWorkspace.shared.open([file], withApplicationAt: application,
                                        configuration: NSWorkspace.OpenConfiguration()) { _, error in
                    if error != nil {
                        DispatchQueue.main.async {
                            let notice = NSAlert()
                            notice.messageText = "未能启动本地应用"
                            notice.informativeText = "文件已保存在本机，可在访达中打开。"
                            notice.addButton(withTitle: "在访达中显示")
                            notice.addButton(withTitle: "关闭")
                            notice.beginSheetModal(for: window) { result in
                                if result == .alertFirstButtonReturn { NSWorkspace.shared.activateFileViewerSelecting([file]) }
                            }
                        }
                    }
                }
            } catch {
                if let saved { try? FileManager.default.removeItem(at: saved.deletingLastPathComponent()) }
                let cancelled = Task.isCancelled
                self.finish(in: window)
                if !cancelled {
                    let notice = NSAlert()
                    notice.messageText = "无法打开本地文档"
                    notice.informativeText = (error as? DesktopAPIError)?.errorDescription ?? "下载未完成，请检查网络后重试。"
                    notice.beginSheetModal(for: window) { _ in }
                }
            }
        }
    }

    private func finish(in window: NSWindow) {
        task = nil
        if let progress { window.endSheet(progress.window) }
        progress = nil
    }

    func cancel() { task?.cancel() }
}
