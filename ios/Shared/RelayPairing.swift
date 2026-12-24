import Foundation
import Security
import CryptoKit

// Only a routing identifier is shared with the extension. The bookmark
// and secret stay together in the local keychain of the containing app.
struct RelayPairing: Codable {
    let owner: TransferOwner
    let bookmark: Data
    let secret: Data
    let channel: String
    let folderName: String
    var code: String { secret.base64EncodedString() }

    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "io.github.orizaofan.convault.relay.v1",
         kSecAttrAccount as String: "paired-folder"]
    }
    private static var failure: DesktopAPIError {
        .unavailable("无法访问接力配对信息，请解锁设备后重试。")
    }
    private static var preferences: UserDefaults? {
        #if os(iOS)
        guard let group = TransferStore.group else { return nil }
        return UserDefaults(suiteName: group)
        #else
        return .standard
        #endif
    }
    private static let preference = "ConvaultRelayChannel"
    private struct Route: Codable { let owner: TransferOwner; let channel: String }

    static func route(for owner: TransferOwner?) -> String? {
        guard let owner, let bytes = preferences?.data(forKey: preference),
              let route = try? JSONDecoder().decode(Route.self, from: bytes), route.owner == owner else { return nil }
        return route.channel
    }

    #if !CONVAULT_SHARE || CAPTURE_TEST
    static func load() throws -> RelayPairing? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &value)
        guard status != errSecItemNotFound else { return nil }
        guard status == errSecSuccess, let data = value as? Data else { throw failure }
        return try JSONDecoder().decode(Self.self, from: data)
    }

    func save() throws {
        let data = try JSONEncoder().encode(self)
        var fields: [String: Any] = [kSecValueData as String: data]
        #if os(iOS)
        fields[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        #endif
        var status = SecItemUpdate(Self.query as CFDictionary, fields as CFDictionary)
        if status == errSecItemNotFound {
            fields.merge(Self.query) { _, new in new }
            status = SecItemAdd(fields as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Self.failure }
        let route = try JSONEncoder().encode(Route(owner: owner, channel: channel))
        Self.preferences?.set(route, forKey: Self.preference)
    }

    static func forget() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw failure }
        preferences?.removeObject(forKey: preference)
    }

    static func connect(_ folder: URL, owner: TransferOwner, code: String?) async throws -> RelayPairing {
        try await Task.detached(priority: .userInitiated) {
            let scoped = folder.startAccessingSecurityScopedResource()
            defer { if scoped { folder.stopAccessingSecurityScopedResource() } }
            let secret: Data
            if let code {
                guard let decoded = Data(base64Encoded: code.trimmingCharacters(in: .whitespacesAndNewlines)),
                      decoded.count == 32 else { throw RelayFolder.invalid }
                secret = decoded
            } else {
                secret = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
            }
            let relay = try RelayFolder(root: folder, secret: secret, owner: owner)
            let data = try folder.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
            if code == nil { try relay.invite() } else { try relay.verifyInvite() }
            return Self(owner: owner, bookmark: data, secret: secret,
                        channel: relay.channel, folderName: folder.lastPathComponent)
        }.value
    }

    func access<T>(_ body: @escaping (RelayFolder) throws -> T) async throws -> T {
        let operation = Task.detached(priority: .utility) {
            var stale = false
            let root = try URL(resolvingBookmarkData: bookmark, options: [.withoutUI], relativeTo: nil, bookmarkDataIsStale: &stale)
            let scoped = root.startAccessingSecurityScopedResource()
            defer { if scoped { root.stopAccessingSecurityScopedResource() } }
            let folder = try RelayFolder(root: root, secret: secret, owner: owner)
            guard folder.channel == channel else { throw RelayFolder.invalid }
            return try body(folder)
        }
        return try await withTaskCancellationHandler { try await operation.value } onCancel: { operation.cancel() }
    }
    #endif
}
