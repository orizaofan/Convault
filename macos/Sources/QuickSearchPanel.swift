import AppKit

@MainActor
final class QuickSearchPanel: NSWindowController, NSTextFieldDelegate, NSWindowDelegate,
    NSTableViewDataSource, NSTableViewDelegate {
    private static let baseHeight: CGFloat = 78
    private static let rowHeight: CGFloat = 44
    private static let limit = 7
    private let field = NSTextField(string: "")
    private let hint = NSTextField(labelWithString: "")
    private let search = NSButton(title: "搜索", target: nil, action: nil)
    private let table = NSTableView()
    private let scroll = NSScrollView()
    private let server: () -> ServerLocation
    private let onSearch: (String) -> Void
    private let onOpen: (ServerLocation.Destination) -> Void
    private var hits: [SearchHit] = []
    private var hitQuery = ""
    private var note = ""
    private var request: Task<Void, Never>?
    private weak var sourceWindow: NSWindow?

    init(server: @escaping () -> ServerLocation, onSearch: @escaping (String) -> Void,
         onOpen: @escaping (ServerLocation.Destination) -> Void) {
        self.server = server
        self.onOpen = onOpen
        self.onSearch = onSearch
        // A nonactivating panel takes keyboard focus without switching the user's app or Space.
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 560, height: Self.baseHeight),
                            styleMask: [.titled, .closable, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        super.init(window: panel)
        panel.title = "Convault 快速搜索"
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        panel.delegate = self

        field.placeholderString = "搜索消息、文件和会话"
        field.setAccessibilityLabel("搜索消息、文件和会话")
        field.font = .systemFont(ofSize: 16)
        field.bezelStyle = .roundedBezel
        field.usesSingleLineMode = true
        field.delegate = self
        search.bezelStyle = .rounded
        search.target = self
        search.action = #selector(submit)
        hint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)

        table.addTableColumn(NSTableColumn(identifier: .init("hit")))
        table.headerView = nil
        table.rowHeight = Self.rowHeight
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.style = .inset
        table.refusesFirstResponder = true
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.action = #selector(openClicked)
        table.setAccessibilityLabel("搜索结果")
        scroll.documentView = table
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false

        let content = NSView()
        panel.contentView = content
        for view in [field, search, hint, scroll] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        NSLayoutConstraint.activate([
            field.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 18),
            field.topAnchor.constraint(equalTo: content.topAnchor, constant: 14),
            field.heightAnchor.constraint(equalToConstant: 30),
            search.leadingAnchor.constraint(equalTo: field.trailingAnchor, constant: 10),
            search.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -18),
            search.centerYAnchor.constraint(equalTo: field.centerYAnchor),
            hint.leadingAnchor.constraint(equalTo: field.leadingAnchor, constant: 2),
            hint.topAnchor.constraint(equalTo: field.bottomAnchor, constant: 8),
            scroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 8),
            scroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -8),
            scroll.topAnchor.constraint(equalTo: content.topAnchor, constant: Self.baseHeight),
            scroll.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])
        panel.initialFirstResponder = field
        updateControls()
    }

    required init?(coder: NSCoder) { nil }

    func present(prefill: String? = nil) {
        guard let panel = window else { return }
        if !panel.isVisible {
            sourceWindow = NSApp.isActive ? NSApp.keyWindow : nil
            if let screen = NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }) ?? NSScreen.main {
                let area = screen.visibleFrame
                panel.setFrameTopLeftPoint(NSPoint(x: area.midX - panel.frame.width / 2,
                                                   y: area.midY + area.height / 5))
            }
        }
        if let prefill {
            field.stringValue = prefill.components(separatedBy: .newlines).joined(separator: " ")
        }
        hitQuery = "" // Kept text is searched again: the list or the login may have changed.
        updateControls()
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(field)
        if prefill != nil { field.selectText(nil) }
        lookUp()
    }

    private var query: String { field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func updateControls() {
        let text = query
        let tooLong = text.unicodeScalars.count > 200
        search.isEnabled = !text.isEmpty && !tooLong
        let keys = hits.isEmpty ? "按回车搜索，按 Esc 返回" : "↑↓ 选择，回车打开。未选择时回车查看全部结果"
        hint.stringValue = tooLong ? "最多可搜索 200 个字符，请缩短选段。" : note.isEmpty ? keys : note
        hint.textColor = tooLong ? .labelColor : .secondaryLabelColor
    }

    func controlTextDidChange(_ notification: Notification) {
        updateControls()
        lookUp()
    }

    /// Reads a short list while the user types. Return without a selection still opens the full search page.
    private func lookUp() {
        // Unfinished input-method text is not a query yet.
        guard (field.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
        let text = query
        guard text != hitQuery else { return }
        request?.cancel()
        request = nil
        table.deselectAll(nil)
        guard search.isEnabled else { show([], for: ""); return }
        let location = server()
        request = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: 220_000_000)
                let session = try await DesktopSession.current(for: location)
                let data = try await session.data("GET", "/api/search", query: [
                    URLQueryItem(name: "q", value: text), URLQueryItem(name: "limit", value: String(Self.limit)),
                ])
                let found = try SearchHit.decode(data)
                guard let self, !Task.isCancelled, location == self.server(), self.query == text else { return }
                self.show(found, for: text, note: found.isEmpty ? "没有匹配的内容，可换个关键词" : "")
            } catch {
                guard let self, !Task.isCancelled, self.query == text else { return }
                var note = "暂时无法显示即时结果，按回车在窗口中搜索"
                if case DesktopAPIError.http(401, _) = error { note = "登录 Convault 后可在这里显示结果" }
                self.show([], for: "", note: note)
            }
        }
    }

    private func show(_ found: [SearchHit], for text: String, note: String = "") {
        hits = found
        hitQuery = text
        self.note = note
        table.deselectAll(nil)
        table.reloadData()
        updateControls()
        guard let panel = window else { return }
        let content = Self.baseHeight + (found.isEmpty ? 0 : CGFloat(found.count) * Self.rowHeight + 20)
        var frame = panel.frame
        let height = panel.frameRect(forContentRect: NSRect(x: 0, y: 0, width: 560, height: content)).height
        // Keep the search field still and grow downwards.
        frame.origin.y = frame.maxY - height
        frame.size.height = height
        guard panel.isVisible, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            panel.setFrame(frame, display: true)
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.16
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().setFrame(frame, display: true) // Typing continues while the panel grows.
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { hits.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard hits.indices.contains(row) else { return nil }
        let hit = hits[row]
        let icon = NSImageView(image: NSImage(systemSymbolName: hit.symbol, accessibilityDescription: nil) ?? NSImage())
        icon.contentTintColor = .secondaryLabelColor
        icon.setContentHuggingPriority(.required, for: .horizontal)
        let title = NSTextField(labelWithString: hit.title)
        let detail = NSTextField(labelWithString: hit.detail)
        detail.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        detail.textColor = .secondaryLabelColor
        for label in [title, detail] {
            label.lineBreakMode = .byTruncatingTail
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        let text = NSStackView(views: [title, detail])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 1
        let line = NSStackView(views: [icon, text])
        line.spacing = 10
        let cell = NSTableCellView()
        line.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(line)
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 22),
            line.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 4),
            line.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -4),
            line.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
        ])
        return cell
    }

    private func moveSelection(_ step: Int) -> Bool {
        guard !hits.isEmpty else { return false }
        let next = table.selectedRow + step
        // Moving up from the first row returns to the typed query.
        if next < 0 { table.deselectAll(nil); return true }
        let row = min(next, hits.count - 1)
        table.selectRowIndexes([row], byExtendingSelection: false)
        table.scrollRowToVisible(row)
        NSAccessibility.post(element: field, notification: .announcementRequested, userInfo: [
            .announcement: hits[row].title + "，" + hits[row].detail,
            .priority: NSAccessibilityPriorityLevel.high.rawValue,
        ])
        return true
    }

    @objc private func openClicked() { open(table.clickedRow) }

    private func open(_ row: Int) {
        guard hits.indices.contains(row) else { return }
        let destination = hits[row].destination
        finish()
        onOpen(destination)
    }

    private func finish() {
        request?.cancel()
        request = nil
        sourceWindow = nil
        window?.orderOut(nil)
        field.stringValue = ""
        show([], for: "")
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
        guard !textView.hasMarkedText() else { return false }
        switch command {
        case #selector(NSResponder.insertNewline(_:)):
            if table.selectedRow >= 0 { open(table.selectedRow) } else { submit() }
        case #selector(NSResponder.moveDown(_:)):
            return moveSelection(1)
        case #selector(NSResponder.moveUp(_:)):
            return moveSelection(-1)
        case #selector(NSResponder.cancelOperation(_:)):
            close()
        default:
            return false
        }
        return true
    }

    override func cancelOperation(_ sender: Any?) { close() }

    @objc private func submit() {
        guard (field.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
        updateControls()
        guard search.isEnabled else { return }
        let text = query
        finish()
        onSearch(text)
    }

    func windowWillClose(_ notification: Notification) {
        if NSApp.isActive { sourceWindow?.makeKeyAndOrderFront(nil) }
        sourceWindow = nil
    }

    func windowDidResignKey(_ notification: Notification) {
        request?.cancel()
        request = nil
        window?.orderOut(nil)
    }
}
