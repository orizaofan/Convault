import AppKit

@MainActor
final class QuickSearchPanel: NSWindowController, NSTextFieldDelegate, NSWindowDelegate {
    private let field = NSTextField(string: "")
    private let hint = NSTextField(labelWithString: "")
    private let search = NSButton(title: "搜索", target: nil, action: nil)
    private let onSearch: (String) -> Void
    private weak var sourceWindow: NSWindow?

    init(onSearch: @escaping (String) -> Void) {
        self.onSearch = onSearch
        // A nonactivating panel takes keyboard focus without switching the user's app or Space.
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 490, height: 86),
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

        let content = NSView()
        panel.contentView = content
        for view in [field, search, hint] {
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
        updateControls()
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(field)
        if prefill != nil { field.selectText(nil) }
    }

    private var query: String { field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func updateControls() {
        let text = query
        let tooLong = text.unicodeScalars.count > 200
        search.isEnabled = !text.isEmpty && !tooLong
        hint.stringValue = tooLong ? "最多可搜索 200 个字符，请缩短选段。" : "按回车搜索，按 Esc 返回"
        hint.textColor = tooLong ? .labelColor : .secondaryLabelColor
    }

    func controlTextDidChange(_ notification: Notification) { updateControls() }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
        guard !textView.hasMarkedText() else { return false }
        switch command {
        case #selector(NSResponder.insertNewline(_:)):
            submit()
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
        sourceWindow = nil
        window?.orderOut(nil)
        field.stringValue = ""
        onSearch(text)
    }

    func windowWillClose(_ notification: Notification) {
        if NSApp.isActive { sourceWindow?.makeKeyAndOrderFront(nil) }
        sourceWindow = nil
    }

    func windowDidResignKey(_ notification: Notification) {
        window?.orderOut(nil)
    }
}
