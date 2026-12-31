import Foundation

@main
struct UpdateChecks {
    @MainActor
    static func main() async throws {
        typealias Release = ClientRelease
        if CommandLine.arguments.count == 2 {
            // UpdateHTTP.py supplies the loopback server and responses in this order.
            let local = ServerLocation(address: CommandLine.arguments[1])!
            precondition(local.url.host == "127.0.0.1")
            let expected: [String?] = ["0.4.0 (6)", "0.4.1 (7)", nil, nil, nil, nil, nil, "0.4.0 (6)"]
            for (index, label) in expected.enumerated() {
                let value = try? await Release.fetch(local)
                precondition(value?.label == label, "Unexpected version result for HTTP case \(index)")
            }
            print("PASS  HTTP versions, redirect, HTML fallback, MIME, oversized stream, missing file and recovery")
            return
        }
        let manifest = try Data(contentsOf: URL(fileURLWithPath: "frontend/public/apple-clients.json"))
        for platform in [Release.Platform.ios, .macos] {
            _ = try Release.read(manifest, for: platform)
        }
        let data = Data(#"{"schema":1,"macos":{"version":"0.10.0","build":1},"ios":{"version":"0.9.0","build":9}}"#.utf8)
        let mac = try Release.read(data, for: .macos)
        let phone = try Release.read(data, for: .ios)
        let old = Release(version: "0.9.0", build: 8)
        precondition(mac.newer(than: phone) && phone.newer(than: old))
        precondition(!phone.newer(than: mac) && !old.newer(than: old))
        print("PASS  public manifest, platform separation, numeric version precedence and build tie-break")
        for text in ["<html>", "{}", #"{"schema":2,"ios":{"version":"1.0.0","build":2}}"#,
                     #"{"schema":1,"ios":{"version":"1.0.0","build":-1}}"#,
                     #"{"schema":1,"ios":{"version":"2.1.2-beta","build":2}}"#,
                     #"{"schema":1,"ios":{"version":"01.2.3","build":2}}"#,
                     #"{"schema":1,"ios":{"version":"1.2.3","build":2}}"# + String(repeating: " ", count: 8192)] {
            precondition((try? Release.read(Data(text.utf8), for: .ios)) == nil)
        }
        let server = ServerLocation(address: "https://example.com:8443/app/")!
        let other = ServerLocation(address: "https://other.example.com/")!
        let task = other.url(for: .task("conv_1", "wi_2"))
        precondition(other.desktopEntry(task).absoluteString == "https://other.example.com/app/#/c/conv_1/w/wi_2")
        precondition(server.desktopEntry(server.url) == server.url)
        let prefixed = ServerLocation(address: "https://example.com/custom/")!
        precondition(prefixed.desktopEntry(prefixed.url) == prefixed.url)
        precondition(other.desktopEntry(server.url) == server.url)
        print("PASS  Mac workspace entry, task fragment, explicit app path and custom base")
        let request = Release.request(server)
        precondition(request.url?.absoluteString == "https://example.com:8443/apple-clients.json")
        precondition(!request.httpShouldHandleCookies && request.value(forHTTPHeaderField: "Authorization") == nil)
        print("PASS  malformed, oversized or old-server responses rejected, anonymous same-origin request")

        let suite = "ConvaultTests." + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        var calls = 0
        var fail = false
        let fetch: (ServerLocation) async throws -> Release = { origin in
            precondition(origin == server)
            calls += 1
            if fail { throw URLError(.notConnectedToInternet) }
            return phone
        }
        let check = ClientUpdates(server: server, installed: old, defaults: defaults, fetch: fetch)
        await check.check()
        precondition(check.update == phone && calls == 1)
        await check.check()
        precondition(calls == 1)
        let restored = ClientUpdates(server: server, installed: old, defaults: defaults, fetch: fetch)
        await restored.check()
        precondition(calls == 1 && restored.update == phone)
        fail = true
        await restored.check(manual: true)
        await restored.check()
        precondition(restored.failed && calls == 2 && restored.update == nil && !restored.checking)
        precondition(restored.checked != nil && restored.title == "暂时无法检查更新")
        let restarted = ClientUpdates(server: server, installed: old, defaults: defaults, fetch: fetch)
        precondition(restarted.latest == nil && restarted.update == nil)
        fail = false
        await restored.check(manual: true)
        precondition(!restored.failed && calls == 3 && restored.update == phone)
        precondition(ClientUpdates(server: other, installed: old, defaults: defaults).latest == nil)
        let updated = ClientUpdates(server: server, installed: phone, defaults: defaults, fetch: fetch)
        precondition(updated.latest == nil)
        await updated.check()
        precondition(updated.update == nil && updated.title == "已是最新版本" && calls == 4)
        let ahead = ClientUpdates(server: server, installed: mac, defaults: defaults, fetch: fetch)
        await ahead.check()
        precondition(ahead.update == nil && ahead.title == "本机版本较新")
        print("PASS  auto-check throttle across restarts, explicit retry, offline hint, server change and upgrade")
        let cancel = ClientUpdates(server: other, installed: old, defaults: defaults) { _ in
            try await Task.sleep(nanoseconds: 5_000_000_000)
            return mac
        }
        let pending = Task { await cancel.check() }
        while !cancel.checking { await Task.yield() }
        await cancel.check(manual: true)
        pending.cancel()
        await pending.value
        precondition(!cancel.checking && !cancel.failed && cancel.latest == nil)
        print("PASS  duplicate requests coalesced, cancellation leaves no stale result")
    }
}
