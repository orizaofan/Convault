import AppKit
import Carbon.HIToolbox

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

    init(showSearch: @escaping () -> Void, showCapture: @escaping () -> Void, showLibrary: @escaping () -> Void,
         server: @escaping () -> ServerLocation, openTask: @escaping (String, String) -> Void) {
        self.showSearch = showSearch
        self.showCapture = showCapture
        self.showLibrary = showLibrary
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
        tasks = TaskMenu(menu: menu, statusItem: statusItem, server: server, login: showLibrary, openTask: openTask)
        menu.addItem(.separator())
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
