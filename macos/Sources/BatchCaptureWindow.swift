import AppKit

@MainActor
final class BatchCaptureWindow: NSWindowController, NSWindowDelegate, NSTableViewDataSource, NSTableViewDelegate {
    private enum Phase {
        case choosing, uploading, retryFiles, writing, retryMessage, accountChanged, saved
    }

    private struct Entry {
        let url: URL
        var attachmentID: String?
        var status = "待上传"
        var failure: String?
    }

    private struct Limits: Decodable {
        let max_attachments_per_message: Int?
        let max_message_chars: Int?
    }

    private let server: ServerLocation
    private let onSaved: (String) -> Void
    private let onClose: () -> Void
    private let onOpenLibrary: () -> Void
    private var files: [Entry]
    private var session: DesktopSession?
    private var api: BatchCaptureAPI?
    private var choices: [(id: String, title: String)] = []
    private var nextCursor: String?
    private var phase = Phase.choosing
    private var operation: Task<Void, Never>?
    private var checkingAccount: Task<Void, Never>?
    private var closed = false
    private var lockedDestination: String?
    private var lockedNote: String?
    private var showLibraryAction = false
    private let messageID = UUID().uuidString

    private let picker = NSPopUpButton(frame: .zero, pullsDown: false)
    private let more = NSButton(title: "刷新会话", target: nil, action: nil)
    private let table = NSTableView()
    private let fileCount = NSTextField(labelWithString: "")
    private let remove = NSButton(title: "移除所选", target: nil, action: nil)
    private let noteScroll = NSTextView.scrollableTextView()
    private var note: NSTextView { noteScroll.documentView as! NSTextView }
    private let feedback = NSTextField(wrappingLabelWithString: "")
    private let submit = NSButton(title: "存入会话", target: nil, action: nil)
    private let libraryButton = NSButton(title: "打开 Convault", target: nil, action: nil)

    init(urls: [URL], server: ServerLocation, onSaved: @escaping (String) -> Void,
         onClose: @escaping () -> Void, onOpenLibrary: @escaping () -> Void = {}) {
        var unique = Set<URL>()
        files = urls.filter { unique.insert($0.standardizedFileURL).inserted }.map { Entry(url: $0) }
        self.server = server
        self.onSaved = onSaved
        self.onClose = onClose
        self.onOpenLibrary = onOpenLibrary
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 570, height: 480),
                              styleMask: [.titled, .closable, .resizable, .miniaturizable],
                              backing: .buffered, defer: false)
        super.init(window: window)
        window.title = "收集到 Convault"
        window.contentMinSize = NSSize(width: 390, height: 408)
        window.isReleasedWhenClosed = false
        window.delegate = self
        buildContent(in: window)
        window.center()
        rebuildPicker()
        updateControls()
    }

    required init?(coder: NSCoder) { nil }

    override func showWindow(_ sender: Any?) {
        super.showWindow(sender)
        if api == nil && operation == nil && phase == .choosing { loadConversations() }
    }

    private func buildContent(in window: NSWindow) {
        let content = NSView()
        window.contentView = content
        picker.target = self
        picker.action = #selector(changeDestination)
        picker.setAccessibilityLabel("目标会话")
        picker.lineBreakMode = .byTruncatingTail
        picker.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        picker.setContentHuggingPriority(.defaultLow, for: .horizontal)
        more.target = self
        more.action = #selector(loadConversations)
        remove.target = self
        remove.action = #selector(removeSelected)
        submit.target = self
        submit.action = #selector(save)
        libraryButton.target = self
        libraryButton.action = #selector(openLibrary)
        let cancel = NSButton(title: "关闭", target: self, action: #selector(requestClose))
        cancel.keyEquivalent = "\u{1b}"

        let destinationLabel = NSTextField(labelWithString: "存入哪个会话")
        let destinationRow = NSStackView(views: [picker, more])
        destinationRow.distribution = .fill
        let filesRow = NSStackView(views: [fileCount, NSView(), remove])
        let buttons = NSStackView(views: [libraryButton, NSView(), cancel, submit])
        for row in [destinationRow, filesRow, buttons] { row.spacing = 8 }
        let nameColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("name"))
        nameColumn.title = "文件名"
        nameColumn.minWidth = 72
        nameColumn.width = 290
        nameColumn.resizingMask = [.autoresizingMask]
        let statusColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("status"))
        statusColumn.title = "状态"
        statusColumn.minWidth = 85
        statusColumn.width = 150
        statusColumn.resizingMask = [.userResizingMask]
        for column in [nameColumn, statusColumn] { table.addTableColumn(column) }
        table.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        table.allowsColumnReordering = false
        table.allowsMultipleSelection = true
        table.usesAlternatingRowBackgroundColors = true
        table.rowHeight = 25
        table.dataSource = self
        table.delegate = self
        table.setAccessibilityLabel("待收集文件")
        let scroll = NSScrollView()
        scroll.documentView = table
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .bezelBorder

        note.isRichText = false
        note.allowsUndo = true
        note.font = .systemFont(ofSize: NSFont.systemFontSize)
        note.textContainerInset = NSSize(width: 5, height: 4)
        note.setAccessibilityLabel("说明（选填）")
        noteScroll.borderType = .bezelBorder
        let noteLabel = NSTextField(labelWithString: "说明（选填）")
        feedback.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        feedback.setContentCompressionResistancePriority(.required, for: .vertical)

        let stack = NSStackView(views: [destinationLabel, destinationRow, filesRow, scroll, noteLabel, noteScroll, feedback, buttons])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 7
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 18),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -18),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 16),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
            scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 68),
            noteScroll.heightAnchor.constraint(equalToConstant: 64)
        ])
        for view in [destinationRow, filesRow, scroll, noteScroll, feedback, buttons] {
            view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }
        feedback.maximumNumberOfLines = 3
        window.initialFirstResponder = picker
    }

    func numberOfRows(in tableView: NSTableView) -> Int { files.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard let id = tableColumn?.identifier, files.indices.contains(row) else { return nil }
        let cell = tableView.makeView(withIdentifier: id, owner: self) as? NSTextField ?? NSTextField(labelWithString: "")
        cell.identifier = id
        let file = files[row]
        if id.rawValue == "name" {
            cell.stringValue = file.url.lastPathComponent
            cell.lineBreakMode = .byTruncatingMiddle
            cell.toolTip = file.url.path
        } else {
            cell.stringValue = file.status
            cell.toolTip = file.failure ?? file.status
            cell.lineBreakMode = .byTruncatingTail
            cell.textColor = file.failure == nil ? .secondaryLabelColor : .systemRed
        }
        return cell
    }

    func tableViewSelectionDidChange(_ notification: Notification) { updateControls() }

    @objc private func removeSelected() {
        let selected = table.selectedRowIndexes
        guard operation == nil, !selected.isEmpty,
              selected.allSatisfy({ canRemoveFile(at: $0) }) else { return }
        let removed = selected.map { files[$0].url }
        for index in selected.reversed() { files.remove(at: index) }
        if let api, let destination = lockedDestination {
            Task { for url in removed { await api.discardUpload(url: url, conversationID: destination) } }
            say(files.isEmpty ? "已移除全部文件，可以关闭窗口。" : "已移除所选文件。")
        }
        table.reloadData()
        updateControls()
    }

    private func canRemoveFile(at index: Int) -> Bool {
        guard files.indices.contains(index) else { return false }
        return phase == .choosing || (phase == .retryFiles && files[index].attachmentID == nil)
    }

    @objc private func openLibrary() { onOpenLibrary() }

    private func rebuildPicker() {
        let selected = picker.selectedItem?.representedObject as? String
        picker.removeAllItems()
        picker.addItem(withTitle: "选择目标会话…")
        for choice in choices {
            // NSPopUpButton.addItem(withTitle:) replaces existing titles, which can legitimately repeat.
            let item = NSMenuItem(title: choice.title, action: nil, keyEquivalent: "")
            item.representedObject = choice.id
            item.toolTip = choice.title
            picker.menu?.addItem(item)
            if choice.id == selected { picker.select(item) }
        }
    }

    @objc private func changeDestination() { updateControls() }

    private func updateControls() {
        let choosing = phase == .choosing
        let idle = operation == nil
        picker.isEnabled = choosing && !choices.isEmpty
        more.isHidden = !choosing || (!choices.isEmpty && nextCursor == nil)
        more.isEnabled = idle
        more.title = nextCursor == nil ? "刷新会话" : "加载更多"
        fileCount.stringValue = "文件（\(files.count)）"
        let selected = table.selectedRowIndexes
        remove.isEnabled = idle && !selected.isEmpty && selected.allSatisfy { canRemoveFile(at: $0) }
        libraryButton.isHidden = !showLibraryAction
        note.isEditable = (choosing || phase == .retryFiles) && lockedNote == nil
        switch phase {
        case .retryFiles:
            submit.title = files.contains(where: { $0.attachmentID == nil }) ? "重试未上传的文件" : "存入会话"
        case .retryMessage: submit.title = "重试保存"
        case .uploading: submit.title = "正在上传…"
        case .writing: submit.title = "正在保存…"
        default: submit.title = "存入会话"
        }
        let canSubmit = choosing || phase == .retryFiles || phase == .retryMessage
        submit.isEnabled = idle && canSubmit && !files.isEmpty && picker.selectedItem?.representedObject is String
    }

    private func say(_ message: String, isError: Bool = false) {
        feedback.stringValue = message
        feedback.toolTip = message
        feedback.textColor = isError ? .systemRed : .secondaryLabelColor
    }

    @objc private func loadConversations() {
        guard !closed, phase == .choosing, operation == nil else { return }
        say("正在读取会话…")
        operation = Task {
            defer { operation = nil; updateControls() }
            do {
                let candidate: DesktopSession
                if let session { candidate = session } else { candidate = try await DesktopSession.current(for: server) }
                let client = api ?? BatchCaptureAPI(session: candidate)
                let page = try await client.conversations(cursor: nextCursor)
                try await candidate.confirmCurrent()
                try Task.checkCancellation()
                guard !closed else { return }
                session = candidate
                api = client
                var ids = Set(choices.map(\.id))
                choices.append(contentsOf: page.items.filter { ids.insert($0.id).inserted })
                nextCursor = page.next
                rebuildPicker()
                showLibraryAction = choices.isEmpty
                libraryButton.title = "打开 Convault"
                say(choices.isEmpty ? "当前没有可用会话。请在 Convault 中新建会话，然后刷新。" : "")
            } catch {
                guard !Task.isCancelled, !closed else { return }
                if session != nil && sessionEnded(error) { accountChanged(); return }
                if sessionEnded(error) {
                    showLibraryAction = true
                    libraryButton.title = "打开 Convault 登录"
                }
                say("未能读取会话。\(error.localizedDescription)", isError: true)
            }
        }
        updateControls()
    }

    func sessionCookiesDidChange() {
        guard !closed, phase != .accountChanged else { return }
        guard let session else {
            if phase == .choosing && operation == nil { loadConversations() }
            return
        }
        checkingAccount?.cancel()
        checkingAccount = Task {
            do { try await session.confirmCurrent() }
            catch DesktopAPIError.sessionChanged {
                if !Task.isCancelled && !closed { accountChanged() }
            } catch {}
        }
    }

    private func sessionEnded(_ error: Error) -> Bool {
        switch error {
        case DesktopAPIError.sessionChanged, DesktopAPIError.http(401, _): return true
        default: return false
        }
    }

    private func accountChanged() {
        operation?.cancel()
        phase = .accountChanged
        showLibraryAction = true
        libraryButton.title = "打开 Convault"
        choices.removeAll()
        nextCursor = nil
        rebuildPicker()
        say("登录账号或会话已变更。请从 Finder 重新收集文件。", isError: true)
        updateControls()
    }

    private func updateRow(_ index: Int, status: String, failure: String? = nil) {
        files[index].status = status
        files[index].failure = failure
        table.reloadData(forRowIndexes: IndexSet(integer: index), columnIndexes: IndexSet(integer: 1))
    }

    @objc private func save() {
        guard submit.isEnabled, let api, let session,
              let destination = lockedDestination ?? picker.selectedItem?.representedObject as? String else { return }
        let text = lockedNote ?? note.string.trimmingCharacters(in: .whitespacesAndNewlines)
        let previous = phase
        phase = .uploading
        say("正在检查收集内容…")
        operation = Task {
            defer { operation = nil; updateControls() }
            do {
                try await session.confirmCurrent()
                if previous == .choosing || previous == .retryFiles {
                    let data = try await session.data("GET", "/api/config")
                    let limits = try JSONDecoder().decode(Limits.self, from: data)
                    if let max = limits.max_attachments_per_message, files.count > max {
                        throw DesktopAPIError.unavailable("每条消息最多包含 \(max) 个文件，请移除部分文件。")
                    }
                    if let max = limits.max_message_chars, text.unicodeScalars.count > max {
                        throw DesktopAPIError.unavailable("说明最多可输入 \(max) 个字符。")
                    }
                }
                try Task.checkCancellation()
                lockedDestination = destination
                for index in files.indices where files[index].attachmentID == nil {
                    try Task.checkCancellation()
                    updateRow(index, status: "正在上传")
                    say("正在上传第 \(index + 1) / \(files.count) 个文件…")
                    do {
                        let id = try await api.upload(url: files[index].url, conversationID: destination) { [weak self] bytes, total in
                            guard let self, !self.closed, self.phase == .uploading else { return }
                            let percent = total > 0 ? Int(100 * Double(bytes) / Double(total)) : 0
                            self.updateRow(index, status: "上传中 \(percent)%")
                        }
                        try Task.checkCancellation()
                        files[index].attachmentID = id
                        updateRow(index, status: "已上传")
                    } catch {
                        try Task.checkCancellation()
                        if sessionEnded(error) { throw error }
                        updateRow(index, status: "上传失败", failure: error.localizedDescription)
                    }
                }
                let failed = files.filter { $0.attachmentID == nil }
                if let first = failed.first {
                    phase = .retryFiles
                    say("\(failed.count) 个文件上传失败。\(first.url.lastPathComponent)：\(first.failure ?? "")", isError: true)
                    return
                }
                try Task.checkCancellation()
                try await session.confirmCurrent()
                try Task.checkCancellation()
                phase = .writing
                lockedNote = text
                updateControls()
                say("正在将 \(files.count) 个附件存入会话…")
                try await api.postMessage(conversationID: destination, text: text, attachmentIDs: files.compactMap(\.attachmentID), messageID: messageID)
                try Task.checkCancellation()
                phase = .saved
                close()
                onSaved(destination)
            } catch {
                guard !Task.isCancelled, !closed else { return }
                if sessionEnded(error) { accountChanged(); return }
                if phase == .writing {
                    if previous != .retryMessage, case let DesktopAPIError.http(code, detail) = error, [400, 413, 422].contains(code) {
                        if code == 400 {
                            for index in files.indices {
                                guard let id = files[index].attachmentID, detail.contains(id) else { continue }
                                api.forgetUpload(url: files[index].url, conversationID: destination)
                                files[index].attachmentID = nil
                                updateRow(index, status: "附件需重传", failure: detail)
                            }
                        }
                        lockedNote = nil
                        phase = .retryFiles
                        say("服务器未接受这条消息。\(error.localizedDescription)", isError: true)
                    } else {
                        phase = .retryMessage
                        say("尚未确认保存。重试会核对同一条消息。\(error.localizedDescription)", isError: true)
                    }
                } else {
                    phase = lockedDestination != nil && previous != .retryMessage ? .retryFiles : previous
                    say(error.localizedDescription, isError: true)
                }
            }
        }
        updateControls()
    }

    @objc private func requestClose() { window?.performClose(nil) }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard [.uploading, .retryFiles, .writing, .retryMessage].contains(phase) else { return true }
        guard sender.attachedSheet == nil else { return false }
        let confirmation = NSAlert()
        confirmation.messageText = "关闭这次收集？"
        confirmation.informativeText = (phase == .writing || phase == .retryMessage)
            ? "服务器可能已收到这条消息。关闭后请到目标会话查看保存结果。"
            : "关闭后会停止这次收集。原文件仍保存在 Finder 中。"
        confirmation.addButton(withTitle: "继续收集")
        confirmation.addButton(withTitle: "关闭")
        confirmation.beginSheetModal(for: sender) { [weak self] response in
            if response == .alertSecondButtonReturn { self?.close() }
        }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        guard !closed else { return }
        closed = true
        let pending = operation
        pending?.cancel()
        checkingAccount?.cancel()
        if let api, phase != .saved && phase != .writing && phase != .retryMessage {
            Task { await pending?.value; await api.discard() }
        }
        onClose()
    }
}
