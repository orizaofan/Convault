import Darwin
import Foundation

struct ServerLocation: Equatable {
    static let defaultsKey = "ConvaultServerURL"
    static let production = ServerLocation(address: "http://localhost:8080")!

    let url: URL
    private let origin: Origin

    private struct Origin: Equatable {
        let scheme: String
        let host: String
        let port: Int

        init?(_ url: URL) {
            guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
                  let host = parts.host?.lowercased(), !host.isEmpty,
                  parts.user == nil, parts.password == nil else { return nil }
            let port = parts.port ?? (scheme == "https" ? 443 : 80)
            guard (1...65535).contains(port) else { return nil }
            self.scheme = scheme
            self.host = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            self.port = port
        }
    }

    init?(address: String) {
        let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !text.contains("\\"), text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              let parts = URLComponents(string: text), parts.query == nil, parts.fragment == nil,
              let url = parts.url, let origin = Origin(url),
              origin.scheme == "https" || Self.isLoopback(origin.host) else { return nil }
        self.url = url
        self.origin = origin
    }

    func contains(_ candidate: URL) -> Bool {
        Origin(candidate) == origin
    }

    enum Destination {
        case search(String)
        case capture(String)
        case library
        case conversation(String)
        case task(String, String)
        case message(String, Int, attachment: String?)

        var path: String {
            switch self {
            case .search: return "/search"
            case .capture: return "/share"
            case .library: return "/library"
            case let .conversation(id): return "/c/" + Self.encode(id)
            case let .task(conversation, task): return "/c/" + Self.encode(conversation) + "/w/" + Self.encode(task)
            case let .message(conversation, seq, attachment):
                return "/c/" + Self.encode(conversation) + "/m/\(seq)" + (attachment.map { "/a/" + Self.encode($0) } ?? "")
            }
        }

        static func encode(_ value: String) -> String {
            let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
            return value.addingPercentEncoding(withAllowedCharacters: unreserved)!
        }
    }

    #if os(macOS)
    // Only rewrite desktop page entries. API and upload paths stay on the configured base.
    func desktopEntry(_ target: URL) -> URL {
        guard contains(target), url.path.isEmpty || url.path == "/",
              target.path.isEmpty || target.path == "/" else { return target }
        return target.appendingPathComponent("app", isDirectory: true)
    }
    #endif

    func url(for destination: Destination) -> URL {
        let parameter: (String, String)?
        switch destination {
        case let .search(text): parameter = ("q", text)
        case let .capture(text): parameter = ("text", text)
        case .library, .task, .conversation, .message: parameter = nil
        }

        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        var fragment = destination.path
        if let (key, value) = parameter, !value.isEmpty {
            // URLSearchParams decodes "+" as space. Encode the value before building the hash route.
            fragment += "?\(key)=\(Destination.encode(value))"
        }
        parts.percentEncodedFragment = fragment
        return parts.url!
    }

    func contains(scheme: String, host: String, port: Int) -> Bool {
        let effectivePort = port > 0 ? port : (scheme.lowercased() == "https" ? 443 : 80)
        return origin.scheme == scheme.lowercased() && origin.port == effectivePort
            && origin.host == host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    }

    private static func isLoopback(_ host: String) -> Bool {
        let name = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if name == "localhost" || name == "localhost." { return true }
        var ipv4 = in_addr()
        if inet_pton(AF_INET, name, &ipv4) == 1 {
            return UInt32(bigEndian: ipv4.s_addr) >> 24 == 127
        }
        var ipv6 = in6_addr()
        guard inet_pton(AF_INET6, name, &ipv6) == 1 else { return false }
        return withUnsafeBytes(of: &ipv6) { bytes in
            bytes.dropLast().allSatisfy { $0 == 0 } && bytes.last == 1
        }
    }
}
