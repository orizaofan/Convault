import AppKit
import Carbon.HIToolbox
import ServiceManagement

@MainActor
final class DesktopAccess: NSObject {
    private static let preference = "desktopGlobalSearchShortcutEnabled"
    private static let hotKeyID = EventHotKeyID(signature: 0x43564C54, id: 1) // CVLT
    private let showSearch: () -> Void
    private let showCapture: () -> Void
    private let showLibrary: () -> Void
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let toggle = NSMenuItem()
    private let retry = NSMenuItem()
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?

    private var tasks: TaskMenu?
    private let notifier: TaskNotifier
    private let notify = NSMenuItem()
    private let loginItem = NSMenuItem()

    init(showSearch: @escaping () -> Void, showCapture: @escaping () -> Void, showLibrary: @escaping () -> Void,
         server: @escaping () -> ServerLocation, openTask: @escaping (String, String) -> Void) {
        self.showSearch = showSearch
        self.showCapture = showCapture
        self.showLibrary = showLibrary
        notifier = TaskNotifier(openTask: openTask, openLibrary: showLibrary)
        super.init()
        let button = statusItem.button
        let image = NSApp.applicationIconImage.copy() as? NSImage
        image?.size = NSSize(width: 20, height: 20)
        button?.imagePosition = .imageLeading
        button?.image = image
        button?.toolTip = "Convault"
        button?.setAccessibilityLabel("Convault")
        let menu = NSMenu(title: "Convault")
        menu.addItem(withTitle: "快速搜索…", action: #selector(search), keyEquivalent: "").target = self
        menu.addItem(withTitle: "快速收集…", action: #selector(capture), keyEquivalent: "").target = self
        menu.addItem(withTitle: "打开 Convault", action: #selector(library), keyEquivalent: "").target = self
        menu.addItem(.separator())
        tasks = TaskMenu(menu: menu, statusItem: statusItem, server: server, login: showLibrary,
                         updated: { [notifier] in notifier.update($0, tag: $1) }, openTask: openTask)
        menu.addItem(.separator())
        notify.title = "通知新问题和新结果"
        notify.target = self
        notify.action = #selector(toggleNotifications)
        notify.state = notifier.enabled ? .on : .off
        menu.addItem(notify)
        if #available(macOS 13.0, *) {
            loginItem.title = "登录 Mac 时打开"
            loginItem.target = self
            loginItem.action = #selector(toggleLoginItem)
            menu.addItem(loginItem)
            updateLoginItem()
        }
        toggle.title = "启用全局快捷键（⌃⌥空格）"
        toggle.target = self
        toggle.action = #selector(toggleShortcut)
        menu.addItem(toggle)
        retry.target = self
        retry.action = #selector(registerShortcut)
        menu.addItem(retry)
        statusItem.menu = menu
        UserDefaults.standard.register(defaults: [Self.preference: true])
        if UserDefaults.standard.bool(forKey: Self.preference) {
            registerShortcut()
        } else {
            retry.isHidden = true
        }
    }

    @objc private func search() { showSearch() }
    @objc private func capture() { showCapture() }
    @objc private func library() { showLibrary() }

    @objc private func toggleNotifications() {
        let on = !notifier.enabled
        Task {
            let allowed = await notifier.setEnabled(on)
            notify.state = notifier.enabled ? .on : .off
            guard !allowed else { return }
            let alert = NSAlert()
            alert.messageText = "macOS 未允许 Convault 发送通知"
            alert.informativeText = "请在「系统设置」→「通知」→「Convault」中允许通知，再打开这一项。"
            alert.addButton(withTitle: "好")
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
        }
    }

    @available(macOS 13.0, *)
    @objc private func toggleLoginItem() {
        do {
            if SMAppService.mainApp.status == .notRegistered || SMAppService.mainApp.status == .notFound {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
        } catch { NSSound.beep() }
        // macOS may still ask the user to approve the item in System Settings.
        if SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        updateLoginItem()
    }

    @available(macOS 13.0, *)
    private func updateLoginItem() {
        switch SMAppService.mainApp.status {
        case .enabled: loginItem.state = .on
        case .requiresApproval: loginItem.state = .mixed
        default: loginItem.state = .off
        }
    }

    @objc private func toggleShortcut() {
        let enabled = !UserDefaults.standard.bool(forKey: Self.preference)
        UserDefaults.standard.set(enabled, forKey: Self.preference)
        if enabled {
            registerShortcut()
        } else {
            releaseShortcut()
            toggle.state = .off
            retry.isHidden = true
        }
    }

    @objc private func registerShortcut() {
        guard hotKey == nil else { return }
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let target = GetApplicationEventTarget()
        var status = InstallEventHandler(target, { _, event, context in
            guard let event, let context else { return OSStatus(eventNotHandledErr) }
            var id = EventHotKeyID()
            guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    nil, MemoryLayout<EventHotKeyID>.size, nil, &id) == noErr else {
                return OSStatus(eventNotHandledErr)
            }
            // An application event target delivers its events on the main run loop.
            return MainActor.assumeIsolated {
                guard id.signature == DesktopAccess.hotKeyID.signature, id.id == DesktopAccess.hotKeyID.id else {
                    return OSStatus(eventNotHandledErr)
                }
                Unmanaged<DesktopAccess>.fromOpaque(context).takeUnretainedValue().search()
                return noErr
            }
        }, 1, &eventType, Unmanaged.passUnretained(self).toOpaque(), &handler)
        if status == noErr {
            status = RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey | optionKey), Self.hotKeyID,
                                         target, OptionBits(kEventHotKeyExclusive), &hotKey)
        }
        if status != noErr {
            releaseShortcut()
            retry.title = status == eventHotKeyExistsErr ? "快捷键已被占用，点此重试" : "快捷键注册失败，点此重试"
        }
        toggle.state = status == noErr ? .on : .mixed
        retry.isHidden = status == noErr
    }

    private func releaseShortcut() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        if let handler { RemoveEventHandler(handler) }
        hotKey = nil
        handler = nil
    }

    func resetTasks() { tasks?.reset() }

    // The app delegate retains this object until applicationWillTerminate.
    func invalidate() {
        guard statusItem.menu != nil else { return }
        releaseShortcut()
        tasks?.invalidate()
        tasks = nil
        statusItem.menu = nil
        NSStatusBar.system.removeStatusItem(statusItem)
    }
}
