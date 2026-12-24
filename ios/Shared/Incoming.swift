import Foundation
import ImageIO
import UniformTypeIdentifiers

// Each incoming file gets its own private directory, even for identical filenames.
// A provider's temporary URL stops being valid when its completion handler returns.
final class IncomingFile: Identifiable, @unchecked Sendable {
    let id = UUID()
    let url: URL
    let bytes: Int64
    let livePhotoStill: Bool
    private let folder: URL

    // The extension's type registry can be incomplete in a restricted host.
    static func videoExtension(_ ext: String) -> Bool {
        ["mp4", "mov", "m4v", "webm", "mkv", "avi"].contains(ext.lowercased()) ||
            UTType(filenameExtension: ext)?.conforms(to: .movie) == true
    }
    var isVideo: Bool { Self.videoExtension(url.pathExtension) }
    static func imageExtension(_ ext: String) -> Bool {
        ["jpg", "jpeg", "png", "heic", "heif", "gif", "webp", "avif", "tif", "tiff"].contains(ext.lowercased())
            || UTType(filenameExtension: ext)?.conforms(to: .image) == true
    }
    var isImage: Bool { Self.imageExtension(url.pathExtension) }

    init(copying source: URL, name: String? = nil, maximumBytes: Int64? = nil, livePhotoStill: Bool = false) throws {
        self.livePhotoStill = livePhotoStill
        let fm = FileManager.default
        let original = (name ?? source.lastPathComponent).trimmingCharacters(in: .whitespacesAndNewlines)
        guard source.isFileURL, !original.isEmpty, original != ".", original != "..",
              !original.contains("/"), !original.contains("\\"), !original.contains("\0") else {
            throw DesktopAPIError.unavailable("文件名无效，请重新选择。")
        }
        let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else {
            throw DesktopAPIError.unavailable("请选择普通文件。文件夹请先压缩。")
        }
        // Avoid a second large on-disk copy if the selected asset cannot be uploaded.
        if let maximumBytes, let count = values.fileSize, Int64(count) > maximumBytes {
            throw Self.limitError(original, maximumBytes)
        }
        folder = fm.temporaryDirectory.appendingPathComponent("cv-share-" + id.uuidString, isDirectory: true)
        url = folder.appendingPathComponent(original, isDirectory: false)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        do {
            try fm.copyItem(at: source, to: url)
            let copied = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard copied.isRegularFile == true, copied.isSymbolicLink != true,
                  let count = copied.fileSize else { throw CocoaError(.fileReadUnknown) }
            bytes = Int64(count)
            if let maximumBytes, bytes > maximumBytes { throw Self.limitError(original, maximumBytes) }
            #if os(iOS)
            try fm.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
            #endif
        } catch {
            try? fm.removeItem(at: folder)
            throw error
        }
    }

    static func limitError(_ name: String, _ limit: Int64) -> DesktopAPIError {
        let size = ByteCountFormatter.string(fromByteCount: limit, countStyle: .binary)
        return .unavailable("「\(name)」超过单文件上限（\(size)）。请换一个文件或缩短视频。")
    }

    deinit { try? FileManager.default.removeItem(at: folder) }

    static func clearAbandonedCopies() {
        let fm = FileManager.default
        let entries = (try? fm.contentsOfDirectory(at: fm.temporaryDirectory,
                        includingPropertiesForKeys: [.creationDateKey])) ?? []
        for dir in entries where dir.lastPathComponent.hasPrefix("cv-share-") {
            guard let date = try? dir.resourceValues(forKeys: [.creationDateKey]).creationDate,
                  date.timeIntervalSinceNow < -86400 else { continue }
            try? fm.removeItem(at: dir)
        }
    }

    // File coordination also waits for the iCloud Drive provider to materialize remote items.
    static func coordinated(_ source: URL, maximumBytes: Int64? = nil) throws -> IncomingFile {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        var problem: NSError?
        var result: Result<IncomingFile, Error>?
        NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &problem) { local in
            result = Result { try IncomingFile(copying: local, name: source.lastPathComponent, maximumBytes: maximumBytes) }
        }
        if let problem { throw problem }
        guard let result else { throw CocoaError(.fileReadUnknown) }
        return try result.get()
    }
}

struct Incoming {
    var text = ""
    var files: [IncomingFile] = []

    static func picked(_ urls: [URL]) async throws -> Incoming {
        try await Task.detached(priority: .userInitiated) {
            try Incoming(files: urls.map { try IncomingFile.coordinated($0) })
        }.value
    }

    // A Photos asset may expose a JPEG poster as well as the movie. Prefer the
    // concrete movie format, even if the preview or a generic URL is listed first.
    private static func movieType(_ types: [UTType]) -> UTType? {
        let movies = types.filter {
            $0 == .mpeg4Movie || $0 == .quickTimeMovie || $0 == .movie || $0.conforms(to: .movie)
        }
        return movies.first(where: { $0 != .movie && $0.preferredFilenameExtension != nil }) ?? movies.first
    }

    private static func imageType(_ types: [UTType]) -> UTType? {
        let photos = types.filter {
            $0 != .livePhoto && ([.image, .jpeg, .png, .heic].contains($0) || $0.conforms(to: .image))
        }
        return photos.first(where: { $0 != .image && $0.preferredFilenameExtension != nil }) ?? photos.first
    }

    // A Live Photo is one selection. Never silently attach its motion component
    // or the opaque bundle when the user expects to share a still picture.
    private static func mediaFile(_ provider: NSItemProvider, types: [UTType], maximumBytes: Int64?) async throws -> IncomingFile {
        let live = types.contains(.livePhoto)
        let type = live ? imageType(types) : movieType(types) ?? imageType(types)
        guard let type else {
            throw DesktopAPIError.unavailable(live
                ? "实况照片没有提供静态图。请在「照片」中选取静态版本后重试。"
                : "相册未提供可读取的照片或视频，请从「文件」添加原片。")
        }
        return try await readFile(provider, type: type, maximumBytes: maximumBytes, livePhotoStill: live)
    }

    static func media(_ providers: [NSItemProvider], maximumBytes: Int64?,
                      onItem: @MainActor (Int) -> Void) async throws -> Incoming {
        var result = Incoming()
        for (index, provider) in providers.enumerated() {
            try Task.checkCancellation()
            await onItem(index + 1)
            let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
            let file = try await mediaFile(provider, types: types, maximumBytes: maximumBytes)
            try Task.checkCancellation()
            result.files.append(file)
        }
        return result
    }

    static func shared(_ providers: [NSItemProvider], maximumBytes: Int64? = nil,
                       onItem: @MainActor (Int) -> Void = { _ in }) async throws -> Incoming {
        guard !providers.isEmpty else { throw DesktopAPIError.unavailable("没有收到可分享的内容。") }
        var result = Incoming()
        var lines = [String]()
        for (index, provider) in providers.enumerated() {
            try Task.checkCancellation()
            await onItem(index + 1)
            let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
            if types.contains(.livePhoto) || movieType(types) != nil {
                result.files.append(try await mediaFile(provider, types: types, maximumBytes: maximumBytes))
            } else if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                let file: IncomingFile = try await withURL(provider) { url in
                    guard url.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
                    return try IncomingFile.coordinated(url, maximumBytes: maximumBytes)
                }
                result.files.append(file)
            } else if imageType(types) != nil {
                result.files.append(try await mediaFile(provider, types: types, maximumBytes: maximumBytes))
            } else if let type = types.first(where: {
                $0 == .pdf || $0.conforms(to: .audiovisualContent) || $0.conforms(to: .pdf)
            }) {
                result.files.append(try await readFile(provider, type: type, maximumBytes: maximumBytes))
            } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                let url = try await withURL(provider) { $0 }
                guard ["https", "http"].contains(url.scheme?.lowercased() ?? ""), url.host != nil else {
                    throw DesktopAPIError.unavailable("仅支持 HTTP 或 HTTPS 网页链接。")
                }
                lines.append(url.absoluteString)
            } else if provider.canLoadObject(ofClass: NSString.self),
                      (types.contains(.utf8PlainText) || types.contains(.plainText)
                       || provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier)),
                      provider.suggestedName?.isEmpty != false {
                let text: String = try await withCheckedThrowingContinuation { next in
                    provider.loadObject(ofClass: NSString.self) { value, error in
                        if let string = value as? String { next.resume(returning: string) }
                        else { next.resume(throwing: error ?? CocoaError(.fileReadUnknown)) }
                    }
                }
                lines.append(text)
            } else if let type = types.first(where: { $0.conforms(to: .data) }) {
                result.files.append(try await readFile(provider, type: type, maximumBytes: maximumBytes))
            } else {
                throw DesktopAPIError.unavailable("有一项无法读取，请先存到「文件」后重试。")
            }
        }
        try Task.checkCancellation()
        result.text = lines.joined(separator: "\n")
        return result
    }

    private static func withURL<T>(_ provider: NSItemProvider, use: @escaping (URL) throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { next in
            provider.loadObject(ofClass: NSURL.self) { value, error in
                guard let url = value as? URL else {
                    next.resume(throwing: error ?? CocoaError(.fileReadUnknown))
                    return
                }
                next.resume(with: Result { try use(url) })
            }
        }
    }

    private static func videoName(_ name: String, source: URL, type: UTType) -> String {
        let supplied = (name as NSString).pathExtension
        // A generic public.movie does not imply QuickTime. Prefer the extension
        // of the delivered file when there is no concrete type identifier.
        let ext: String
        if type != .movie, let specific = type.preferredFilenameExtension {
            ext = specific
        } else if IncomingFile.videoExtension(source.pathExtension) {
            ext = source.pathExtension
        } else {
            return name
        }
        if ext.lowercased() == supplied.lowercased() { return name }
        let poster = ["jpg", "jpeg", "png", "heic", "heif", "webp"].contains(supplied.lowercased())
            || UTType(filenameExtension: supplied)?.conforms(to: .image) == true
        let stem = poster || IncomingFile.videoExtension(supplied) ? (name as NSString).deletingPathExtension : name
        return stem + "." + ext
    }

    private static func photoName(_ name: String, source: URL, type: UTType) throws -> String {
        let suffix = (name as NSString).pathExtension
        // public.image alone says nothing about the encoding. Read metadata
        // without decoding pixels, then fall back to a known file extension.
        let ext: String
        if type != .image, let specific = type.preferredFilenameExtension {
            ext = specific
        } else if let image = CGImageSourceCreateWithURL(source as CFURL, nil),
                  let identifier = CGImageSourceGetType(image), let detected = UTType(identifier as String),
                  let detectedSuffix = detected.preferredFilenameExtension {
            ext = detectedSuffix
        } else if IncomingFile.imageExtension(source.pathExtension) {
            ext = source.pathExtension
        } else if IncomingFile.imageExtension(suffix) {
            return name
        } else {
            throw DesktopAPIError.unavailable("无法确认照片格式，请从「文件」添加原片。")
        }
        if suffix.lowercased() == ext.lowercased() { return name }
        if let original = UTType(filenameExtension: suffix), original == UTType(filenameExtension: ext) { return name }
        let replace = IncomingFile.imageExtension(suffix) || IncomingFile.videoExtension(suffix)
        return (replace ? (name as NSString).deletingPathExtension : name) + "." + ext
    }

    private static func readFile(_ provider: NSItemProvider, type: UTType,
                                 maximumBytes: Int64? = nil, livePhotoStill: Bool = false) async throws -> IncomingFile {
        let name = provider.suggestedName
        let request = ProviderRead()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { next in
                guard request.begin(next) else { return }
                let progress = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                    guard !request.isCancelled else { return }
                    request.complete(Result {
                        guard let url else { throw error ?? CocoaError(.fileReadUnknown) }
                        var filename = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        if filename.isEmpty { filename = url.lastPathComponent }
                        let movie = movieType([type]) != nil
                        let photo = imageType([type]) != nil
                        if movie {
                            filename = videoName(filename, source: url, type: type)
                        } else if photo {
                            filename = try photoName(filename, source: url, type: type)
                        } else if (filename as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension {
                            filename += "." + ext
                        }
                        let file = try IncomingFile(copying: url, name: filename, maximumBytes: maximumBytes,
                                                    livePhotoStill: livePhotoStill)
                        if (movie || photo) && file.bytes == 0 {
                            throw DesktopAPIError.unavailable("照片或视频内容为空，请确认原片已下载后重试。")
                        }
                        return file
                    })
                }
                request.attach(progress)
            }
        } onCancel: { request.cancel() }
    }
}

// The provider may finish synchronously, or deliver a late callback after
// cancellation. Resume once even if iCloud never calls the completion handler.
private final class ProviderRead: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<IncomingFile, Error>?
    private var progress: Progress?
    private var cancelled = false
    var isCancelled: Bool { lock.withLock { cancelled } }

    func begin(_ next: CheckedContinuation<IncomingFile, Error>) -> Bool {
        let accepted = lock.withLock {
            if cancelled { return false }
            continuation = next
            return true
        }
        if !accepted { next.resume(throwing: CancellationError()) }
        return accepted
    }

    func attach(_ handle: Progress) {
        let stop = lock.withLock {
            if continuation != nil { progress = handle }
            return cancelled
        }
        if stop { handle.cancel() }
    }

    func complete(_ result: Result<IncomingFile, Error>) {
        let next = lock.withLock {
            defer { progress = nil; continuation = nil }
            return continuation
        }
        next?.resume(with: result)
    }

    func cancel() {
        let (handle, next) = lock.withLock {
            cancelled = true
            defer { progress = nil; continuation = nil }
            return (progress, continuation)
        }
        handle?.cancel()
        next?.resume(throwing: CancellationError())
    }
}
