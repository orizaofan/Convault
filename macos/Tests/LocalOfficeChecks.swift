// xcrun swiftc macos/Sources/{ServerLocation,DesktopSession,LocalOfficeFiles}.swift macos/Tests/LocalOfficeChecks.swift -o /tmp/ConvaultOfficeChecks && /tmp/ConvaultOfficeChecks
import AppKit

@main struct LocalOfficeChecks {
    @MainActor static func main() throws {
        let server = ServerLocation(address: "https://convault.example")!
        let grant = "cvd_abcdefgh_abcdefghijklmnopqrstuvwxyz"
        let target = "https://convault.example/dl/\(grant)/%E6%8A%A5%E5%91%8A.docx"
        let normal = LocalOfficeRequest(URL(string: "ms-word:ofv|u|\(target)")!, server: server)!
        precondition(normal.filename == "报告.docx")
        precondition(normal.downloadURL.absoluteString == target)
        precondition(LocalOfficeRequest(URL(string: "ms-word:ofv%7Cu%7C\(target)")!, server: server) != nil)
        let keyed = LocalOfficeRequest(URL(string: "ms-word:ofv|u|\(target)#cv-copy=5-0-att_1")!, server: server)!
        precondition(keyed.copyKey == "5-0-att_1" && keyed.downloadURL == normal.downloadURL)
        precondition(normal.copyKey == nil)
        for bad in [
            "ms-word:ofv|u|\(target)#cv-copy=5-0-../bad",
            "ms-word:ofe|u|\(target)", "ms-word:ofv|u|file:///tmp/report.docx",
            "ms-word:ofv|u|https://evil.example/dl/\(grant)/report.docx",
            "ms-word:ofv|u|https://user:password@convault.example/dl/\(grant)/report.docx",
            "ms-word:ofv|u|https://convault.example:444/dl/\(grant)/report.docx",
            "ms-word:ofv|u|https://convault.example/api/attachments/report.docx",
            "ms-word:ofv|u|https://convault.example/dl/\(grant)/run.app",
            "ms-word:ofv|u|https://convault.example/dl/\(grant)/macro.docm",
            "ms-excel:ofv|u|https://convault.example/dl/\(grant)/macro.xlsm",
            "ms-word:ofv|u|https://convault.example/dl/\(grant)/report.docx?next=other",
            "ms-word:ofv|u|https://convault.example/dl/\(grant)/report.docx#extra",
            "ms-word:ofv|u|https://convault.example/dl/\(grant)/..%2Freport.docx",
            "ms-excel:ofv|u|\(target)", "mailto:user@example.com"
        ] { precondition(LocalOfficeRequest(URL(string: bad)!, server: server) == nil, bad) }
        let prefixed = ServerLocation(address: "https://convault.example/my-service/")!
        precondition(LocalOfficeRequest(URL(string: "ms-word:ofv|u|https://convault.example/my-service/dl/\(grant)/report.docx")!, server: prefixed) != nil)
        precondition(LocalOfficeRequest(URL(string: "ms-word:ofv|u|\(target)")!, server: prefixed) == nil)
        for (scheme, name) in [("ms-excel","预算.xlsx"),("ms-powerpoint","计划.pptx")] {
            precondition(LocalOfficeRequest(URL(string: "\(scheme):ofv|u|https://convault.example/dl/\(grant)/\(name)")!, server: server) != nil)
        }
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        let a = root.appendingPathComponent("first.tmp"), b = root.appendingPathComponent("second.tmp")
        try Data("first".utf8).write(to: a); try Data("second".utf8).write(to: b)
        let first = try LocalOfficeFiles.preserve(a, filename: "报告.docx", root: root)
        try Data("local user edit".utf8).write(to: first)
        let second = try LocalOfficeFiles.preserve(b, filename: "报告.docx", root: root)
        precondition(first != second)
        let firstBytes = try Data(contentsOf: first), secondBytes = try Data(contentsOf: second)
        precondition(firstBytes == Data("local user edit".utf8) && secondBytes == Data("second".utf8))
        print("PASS Office request validation, encoded/Unicode names, server prefixes, type restrictions and preserved local edits")
        // Read-only Launch Services lookup; actual application launch is verified through the UI.
        print("Default DOCX application: \(NSWorkspace.shared.urlForApplication(toOpen: first)?.lastPathComponent ?? "none")")
    }
}
