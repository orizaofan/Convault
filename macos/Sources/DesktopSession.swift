import Foundation
import CryptoKit
#if !CONVAULT_SHARE
import WebKit
#endif

enum DesktopAPIError: LocalizedError {
    case http(Int, String)
    case sessionChanged
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case let .http(_, message), let .unavailable(message): return message
        case .sessionChanged: return "登录状态或服务器已更改，请重新打开收集窗口。"
        }
    }
}

private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class DesktopSession {
    struct Credentials: Equatable, Codable {
        let cookieHeader: String
        let csrf: String
        let expires: Date?
    }

    private static let transport: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
#if CAPTURE_TEST
        config.protocolClasses = [TestEndpoint.self]
#endif
        return URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }()
    private static var generation = 0
    static func serverDidChange() { generation += 1 }

    private let server: ServerLocation
    private let generation: Int
    private let credentials: Credentials
    var allowsCellularAccess = true

    private init(_ server: ServerLocation, _ credentials: Credentials, _ generation: Int) {
        self.server = server
        self.credentials = credentials
        self.generation = generation
    }

    private static func credentials(for server: ServerLocation) async -> Credentials? {
#if CONVAULT_SHARE
        guard let login = try? CaptureAccess.read(), login.server == server.url else { return nil }
        return login.credentials
#else
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return credentials(from: cookies, for: server)
#endif
    }

    static func credentials(from cookies: [HTTPCookie], for server: ServerLocation) -> Credentials? {
        guard let host = server.url.host?.lowercased() else { return nil }
        let now = Date()
        // Convault sets host-only cookies. Do not inherit a sibling service's domain cookies.
        let eligible = cookies.filter {
            $0.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")) ==
                host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")) &&
            ($0.path == "/" || server.url.path == $0.path || (server.url.path + "/").hasPrefix($0.path.hasSuffix("/") ? $0.path : $0.path + "/")) &&
            (!$0.isSecure || server.url.scheme?.lowercased() == "https") && ($0.expiresDate ?? .distantFuture) > now
        }.sorted { $0.path.count > $1.path.count }
        for prefix in ["__Host-", ""] {
            guard let session = eligible.first(where: { $0.name == prefix + "cv_session" }) else { continue }
            let csrf = eligible.first { $0.name == prefix + "cv_csrf" }
            let pair = [session, csrf].compactMap { $0 }
            guard let header = HTTPCookie.requestHeaderFields(with: pair)["Cookie"] else { return nil }
            return Credentials(cookieHeader: header, csrf: csrf?.value ?? "", expires: session.expiresDate)
        }
        return nil
    }

    static func current(for server: ServerLocation) async throws -> DesktopSession {
        let initialGeneration = generation
        guard let credentials = await credentials(for: server) else {
            throw DesktopAPIError.http(401, "请先在 Convault 窗口登录。")
        }
        guard initialGeneration == generation else { throw DesktopAPIError.sessionChanged }
        return DesktopSession(server, credentials, initialGeneration)
    }

    func confirmCurrent() async throws {
        try Task.checkCancellation()
        let current = await Self.credentials(for: server)
        guard generation == Self.generation, current == credentials else { throw DesktopAPIError.sessionChanged }
        try Task.checkCancellation()
    }

    func matches(_ location: ServerLocation) -> Bool { server == location }

    var cacheTag: String { Self.cacheTag(server, credentials) }

    static func cacheTag(_ server: ServerLocation, _ credentials: Credentials) -> String {
        let source = server.url.absoluteString + "\n" + credentials.cookieHeader + "\n" + credentials.csrf
        return Data(SHA256.hash(data: Data(source.utf8))).base64EncodedString()
    }

    func data(_ method: String, _ endpoint: String, query: [URLQueryItem] = [], body: Data? = nil,
              headers: [String: String] = [:]) async throws -> Data {
        let request = try await prepare(method, endpoint, query: query, body: body, headers: headers)
        let (data, response) = try await Self.transport.data(for: request)
        return try await checked(data, response)
    }

    func prepare(_ method: String, _ endpoint: String, query: [URLQueryItem] = [], body: Data? = nil,
                 headers: [String: String] = [:]) async throws -> URLRequest {
        try await confirmCurrent()
        let segments = endpoint.split(separator: "/", omittingEmptySubsequences: false)
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        guard endpoint.hasPrefix("/api/"), segments.dropFirst().allSatisfy({ !$0.isEmpty && $0.unicodeScalars.allSatisfy(allowed.contains) }),
              var base = URLComponents(url: server.url, resolvingAgainstBaseURL: false) else {
            throw DesktopAPIError.unavailable("接口地址无效。")
        }
        let prefix = base.percentEncodedPath
        base.percentEncodedPath = (prefix.hasSuffix("/") ? String(prefix.dropLast()) : prefix) + endpoint
        base.queryItems = query.isEmpty ? nil : query
        // URLComponents leaves "+" alone, and the server would read it as a space.
        base.percentEncodedQuery = base.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = base.url, server.contains(url) else { throw DesktopAPIError.unavailable("服务器地址无效。") }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = method
        request.allowsCellularAccess = allowsCellularAccess
        request.httpBody = body
        request.allHTTPHeaderFields = headers
        if body != nil && request.value(forHTTPHeaderField: "Content-Type") == nil {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(credentials.cookieHeader, forHTTPHeaderField: "Cookie")
        if !["GET", "HEAD"].contains(method) {
            guard !credentials.csrf.isEmpty else { throw DesktopAPIError.http(403, "请在 Convault 中刷新登录后重试。") }
            request.setValue(credentials.csrf, forHTTPHeaderField: "X-CSRF-Token")
            base.percentEncodedPath = ""
            base.queryItems = nil
            request.setValue(base.url?.absoluteString, forHTTPHeaderField: "Origin")
        }
        return request
    }

    func checked(_ data: Data, _ response: URLResponse) async throws -> Data {
        try await confirmCurrent()
        guard let http = response as? HTTPURLResponse else { throw DesktopAPIError.unavailable("服务器响应无效。") }
        guard (200..<300).contains(http.statusCode) else {
            let detail = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["detail"] as? String
            let message = http.statusCode == 401 ? "请先在 Convault 窗口登录。" : detail ?? "服务器返回 HTTP \(http.statusCode)。"
            throw DesktopAPIError.http(http.statusCode, message)
        }
        return data
    }
}
