// Run with: xcrun swiftc macos/Sources/BrowserFiles.swift macos/Tests/FileTransfers.swift -o /tmp/ConvaultFileChecks && /tmp/ConvaultFileChecks
import AppKit

@main struct FileTransferChecks {
    @MainActor static func main() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        let target = root.appendingPathComponent("会话资料.zip")
        let original = Data("previous version".utf8)
        let downloaded = Data("complete document".utf8)

        do {
            let task = try DownloadDestination(target)
            try downloaded.write(to: task.incoming)
            precondition(!manager.fileExists(atPath: target.path))
            try task.finish()
        }
        let saved = try Data(contentsOf: target)
        precondition(saved == downloaded)

        try original.write(to: target)
        var scratch: URL!
        do {
            let interrupted = try DownloadDestination(target)
            scratch = interrupted.incoming
            try Data("incomplete".utf8).write(to: scratch)
        }
        precondition(!manager.fileExists(atPath: scratch.path))
        let untouched = try Data(contentsOf: target)
        precondition(untouched == original)

        do {
            let confirmedReplacement = try DownloadDestination(target)
            try downloaded.write(to: confirmedReplacement.incoming)
            try confirmedReplacement.finish()
        }
        let replaced = try Data(contentsOf: target)
        precondition(replaced == downloaded)

        for existedWhenChosen in [true, false] {
            if !existedWhenChosen { try manager.removeItem(at: target) }
            let task = try DownloadDestination(target)
            try downloaded.write(to: task.incoming)
            try original.write(to: target, options: .atomic)
            do {
                try task.finish()
                preconditionFailure("overwrote a file that changed after destination selection")
            } catch {
                let current = try Data(contentsOf: target)
                precondition(current == original)
            }
        }

        let trusted = BrowserFiles(isTrustedURL: { $0.scheme == "https" && $0.host == "files.example" && $0.port == nil })
        for address in ["https://files.example/api/files", "blob:https://files.example/id"] {
            precondition(trusted.accepts(URL(string: address)))
        }
        for address in ["blob:null/id", "https://other.example/document", "blob:https://other.example/id",
                        "blob:http://files.example/id", "blob:https://files.example:9000/id", "file:///tmp/private"] {
            precondition(!trusted.accepts(URL(string: address)))
        }
        print("Passed file creation, replacement, cancellation, concurrent edits and download origins.")
    }
}
