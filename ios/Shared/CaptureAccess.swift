import Foundation
import Security

extension ServerLocation {
    // Keep the API and keychain bound to the origin, even when / is the product site.
    func workspaceURL(conversation id: String? = nil, atRoot: Bool = false) -> URL {
        let target = id.map { url(for: .conversation($0)) } ?? url
        return atRoot ? target : target.appendingPathComponent("app", isDirectory: true)
    }

    func acceptsMobileResource(_ url: URL) -> Bool {
        if url.scheme == "blob" {
            guard let source = URL(string: String(url.absoluteString.dropFirst(5))) else { return false }
            return contains(source)
        }
        return contains(url)
    }

    // Cookies are scoped by host, not port. Switching hosts/ports also clears the WebKit store.
    static func mobile(_ input: String) -> ServerLocation? {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              !value.contains("%"), !value.contains("\\"),
              var parts = URLComponents(string: value.contains("://") ? value : "https://" + value),
              parts.scheme?.lowercased() == "https", let host = parts.host, !host.isEmpty,
              !host.hasSuffix("."), ["", "/", "/app", "/app/"].contains(parts.path) else { return nil }
        parts.scheme = "https"
        parts.host = host.lowercased()
        if parts.port == 443 { parts.port = nil }
        parts.path = "/"
        return parts.string.flatMap { ServerLocation(address: $0) }
    }
}

struct SharedLogin: Codable, Equatable {
    let server: URL
    let credentials: DesktopSession.Credentials

    var valid: Bool {
        ServerLocation.mobile(server.absoluteString)?.url == server &&
        !credentials.csrf.isEmpty && !credentials.cookieHeader.isEmpty &&
        (credentials.expires ?? .distantPast) > Date()
    }
}

// Never pass a session through a URL, a web script message or a shared preferences file.
enum CaptureAccess {
    #if !CAPTURE_TEST
    private static func query() throws -> [String: Any] {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "CaptureAccessGroup") as? String,
              !group.isEmpty, !group.contains("$") else { throw failure }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccessGroup as String: group,
            kSecAttrService as String: "convault.capture.v1",
            kSecAttrAccount as String: "active"
        ]
    }
    private static var failure: DesktopAPIError { .unavailable("分享扩展未能访问钥匙串，请核对签名和共享组。") }

    static func read() throws -> SharedLogin? {
        var request = try query()
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw failure }
        let item = try JSONDecoder().decode(SharedLogin.self, from: data)
        return item.valid ? item : nil
    }

    #if !CONVAULT_SHARE
    static func replace(with login: SharedLogin?) throws {
        var item = try query()
        // Remove any prior account even if a new credential cannot be written.
        let removed = SecItemDelete(item as CFDictionary)
        guard removed == errSecSuccess || removed == errSecItemNotFound else { throw failure }
        guard let login, login.valid else { return }
        item[kSecValueData as String] = try JSONEncoder().encode(login)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw failure }
    }
    #endif
    #else
    static var fixture: SharedLogin?
    static func read() throws -> SharedLogin? { fixture?.valid == true ? fixture : nil }
    #endif
}
