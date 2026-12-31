import Foundation
import SwiftUI

// Only native version metadata is accepted. Installation is always a separate,
// user-initiated action through the existing distribution channel.
struct ClientRelease: Codable, Equatable {
    let version: String
    let build: Int
    var label: String { "\(version) (\(build))" }

    var valid: Bool {
        let fields = version.split(separator: ".", omittingEmptySubsequences: false)
        return (1...9999).contains(build) && fields.count == 3 && fields.enumerated().allSatisfy { i, part in
            guard part.utf8.count <= (i == 0 ? 4 : 2), let n = Int(part), n >= 0 else { return false }
            return String(n) == part
        }
    }

    func newer(than other: Self) -> Bool {
        let left = version.split(separator: ".").compactMap { Int($0) }
        let right = other.version.split(separator: ".").compactMap { Int($0) }
        return left == right ? build > other.build : right.lexicographicallyPrecedes(left)
    }

    static var installed: Self? {
        guard let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              let number = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
              let build = Int(number) else { return nil }
        let value = Self(version: version, build: build)
        return value.valid ? value : nil
    }

    enum Platform: String {
        case ios, macos
        #if os(iOS)
        static let current = Platform.ios
        #else
        static let current = Platform.macos
        #endif
    }

    static func read(_ data: Data, for platform: Platform) throws -> Self {
        struct Manifest: Decodable {
            let schema: Int
            let ios: ClientRelease?
            let macos: ClientRelease?
        }
        guard data.count <= 8192, let manifest = try? JSONDecoder().decode(Manifest.self, from: data),
              manifest.schema == 1,
              let release = platform == .ios ? manifest.ios : manifest.macos,
              release.valid else { throw URLError(.cannotParseResponse) }
        return release
    }

    private static let transport: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }()

    static func request(_ server: ServerLocation) -> URLRequest {
        // Like /assets/, the public manifest lives at the origin root, even at /app/.
        let url = URL(string: "/apple-clients.json", relativeTo: server.url)!.absoluteURL
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        return request
    }

    static func fetch(_ server: ServerLocation) async throws -> Self {
        let request = request(server)
        let (stream, response) = try await transport.bytes(for: request)
        defer { stream.task.cancel() }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url == request.url, http.mimeType == "application/json",
              http.expectedContentLength <= 8192 else { throw URLError(.badServerResponse) }
        var data = Data()
        for try await byte in stream {
            guard data.count < 8192 else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        return try read(data, for: .current)
    }
}

@MainActor
final class ClientUpdates: ObservableObject {
    private struct Receipt: Codable {
        let server: URL
        let installed: ClientRelease
        let release: ClientRelease
        let checked: Date
    }

    private static let key = "ConvaultNativeReleaseCheck.v1"
    private let defaults: UserDefaults
    let installed: ClientRelease?
    private let server: ServerLocation
    private let fetch: (ServerLocation) async throws -> ClientRelease
    @Published private(set) var latest: ClientRelease?
    @Published private(set) var checked: Date?
    @Published private(set) var checking = false
    @Published private(set) var failed = false
    private var attempted: Date?
    var update: ClientRelease? {
        guard let installed, let latest, latest.newer(than: installed) else { return nil }
        return latest
    }
    var title: String {
        if checking { return "正在检查更新…" }
        if failed { return "暂时无法检查更新" }
        if update != nil { return "有新版本可用" }
        if let latest { return latest == installed ? "已是最新版本" : "本机版本较新" }
        return "Convault"
    }

    init(server: ServerLocation, installed: ClientRelease? = .installed,
         defaults: UserDefaults = .standard,
         fetch: @escaping (ServerLocation) async throws -> ClientRelease = ClientRelease.fetch) {
        self.server = server
        self.installed = installed
        self.defaults = defaults
        self.fetch = fetch
        if let data = defaults.data(forKey: Self.key),
           let last = try? JSONDecoder().decode(Receipt.self, from: data),
           last.server == server.url, last.installed == installed, last.release.valid,
           last.checked <= Date() {
            checked = last.checked
            if Date().timeIntervalSince(last.checked) < 43200 { latest = last.release }
        }
    }

    func check(manual: Bool = false) async {
        guard !checking else { return }
        if !manual {
            let elapsed = -(attempted ?? checked ?? Date.distantPast).timeIntervalSinceNow
            guard elapsed < 0 || elapsed >= (failed ? 900 : 43200) else { return }
        }
        guard let installed else { failed = true; return }
        checking = true
        defer { checking = false }
        do {
            let release = try await fetch(server)
            guard !Task.isCancelled else { return }
            let now = Date()
            latest = release
            attempted = now
            checked = now
            failed = false
            let receipt = Receipt(server: server.url, installed: installed, release: release, checked: now)
            defaults.set(try? JSONEncoder().encode(receipt), forKey: Self.key)
            #if DEBUG
            print("CVUpdate \(ClientRelease.Platform.current.rawValue) local=\(installed.label) remote=\(release.label)")
            #endif
        } catch {
            guard !Task.isCancelled else { return }
            // Keep the timestamp for context, but never advertise an unverified release.
            // A failed check must not revive an old update badge on the next launch.
            attempted = Date()
            failed = true
            latest = nil
            if let data = defaults.data(forKey: Self.key),
               let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
               receipt.server == server.url, receipt.installed == installed {
                defaults.removeObject(forKey: Self.key)
            }
            #if DEBUG
            print("CVUpdate unavailable code=\((error as NSError).code)")
            #endif
        }
    }
}

struct ClientUpdateView: View {
    @ObservedObject var updates: ClientUpdates

    private var icon: String {
        if updates.checking { return "arrow.triangle.2.circlepath.circle" }
        if updates.failed { return "exclamationmark.circle" }
        return updates.update == nil ? "arrow.triangle.2.circlepath.circle" : "arrow.down.circle.fill"
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView { details }
            Button("重新检查") { Task { await updates.check(manual: true) } }
                .buttonStyle(.borderedProminent).disabled(updates.checking)
                .padding(.vertical, 16)
        }
        .task { await updates.check(manual: true) }
    }

    private var details: some View {
        VStack(spacing: 14) {
            Image(systemName: icon)
                .font(.system(size: 38)).foregroundStyle(Color.accentColor)
            Text(updates.title).font(.title2.bold())
            Text("当前版本 \(updates.installed?.label ?? "未知")").font(.body.monospacedDigit())
            if !updates.checking, let available = updates.update {
                Text("可更新至 \(available.label)").font(.headline)
                #if os(iOS)
                Text("请用配对的 Mac 通过 Xcode 覆盖安装，保留本机数据。")
                #else
                Text("请退出 Convault 并用新版 Mac 安装包替换原应用。")
                #endif
            }
            if !updates.checking && updates.failed {
                Text("请检查网络，或确认服务器已发布版本清单。仍可正常使用应用。")
            }
            if let date = updates.checked {
                Text("上次成功检查 \(date.formatted(date: .abbreviated, time: .shortened))")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24).padding(.top, 24).padding(.bottom, 8)
        .frame(maxWidth: .infinity)
    }
}
