#if os(iOS)
import SwiftUI
import WebKit

/// The web application's selected tab and current workspace are authoritative.
/// Only a verified personal chat can send a bounded plain-text page for local display.
/// The isolated bridge never exposes cached messages to page scripts.
@MainActor
final class PhoneNavigation: NSObject, WKScriptMessageHandler, UIGestureRecognizerDelegate {
    struct State: Equatable {
        enum Mode: String { case legacy, chats, tasks, search, covered, settings, detail }
        var mode = Mode.legacy
        // Match the sidebar rail in the non-interactive safe areas.
        var dark = false
        var canvas: Color {
            if mode == .settings { return dark ? .black : Color(red: 242/255, green: 242/255, blue: 247/255) }
            if mode == .search || mode == .detail { return dark ? Color(red: 17/255, green: 17/255, blue: 19/255) : .white }
            return dark ? Color(red: 12/255, green: 12/255, blue: 14/255)
                 : Color(red: 247/255, green: 247/255, blue: 248/255)
        }
        var settingsPage = ""
        var settingsTitle = ""
        var settingsBlocked = false
        var avatarTicket: UUID?
        var hasSettingsBar: Bool { mode == .settings && personal && !settingsPage.isEmpty }
        var scope = ""
        var count = 0
        var taskLoading = false
        var canCreate = false
        var canClip = false
        var canArchive = false
        var canLogout = false
        var stewardNeeds = 0
        var stewardPending = false
        var backupDue = false
        var profileDetail = false
        var hasStewardReminder: Bool { stewardNeeds > 0 || stewardPending }
        var profileRevision = 0
        var chat = false
        var thread: String?
        var chatBack = 0
        var usesEdge: Bool { hasSettingsBar || chat }
        var edgeRoute: EdgeRoute? {
            if hasSettingsBar && !settingsBlocked && avatarTicket == nil { return .settings(settingsPage) }
            if chat && chatBack > 0 { return .chat(chatBack) }
            return nil
        }
        var personal: Bool { scope == "personal" }
        var visible: Bool { mode == .chats || mode == .tasks || mode == .search }
    }
    enum Action: String {
        case chats, tasks, home, space, search, create, clip, collect, notices
        case profile, agents, tokens, appearance, members, directory
        case library, archive, help, logout, steward, backup
    }

    private weak var workspace: Workspace?
    private let world = WKContentWorld.world(name: "Convault.PhoneNavigation.v1")
    private var documentID = ""
    private let edge = UIPanGestureRecognizer()
    private var edgeOrigin = CGPoint.zero
    enum EdgeRoute: Equatable { case settings(String), chat(Int) }
    private var edgePage: EdgeRoute?
    // At most one move is in flight, so a busy page never queues stale positions.
    private var edgeSending = false
    private var edgeNext: CGFloat?
    private var edgeTicked = false
    // The settings page that moved aside and is waiting for its route to change.
    private var leaving: EdgeRoute?
    // The web view's own background while its page is moved aside.
    private var uncovered: UIColor??
    private let feedback = UISelectionFeedbackGenerator()
    private var source: String?
    private var styles: String?

    // Resolve symbols locally so the web view does not need to fetch icons.
    private static let bubbleIcons: String = {
        let names = [
            "copy": "doc.on.doc", "quote": "quote.bubble", "text": "text.viewfinder",
            "multi": "checklist", "edit": "square.and.pencil", "pin": "pin",
            "unpin": "pin.slash", "collect": "folder.badge.plus", "remove": "folder.badge.minus",
            "summary": "sparkles", "task": "list.clipboard", "source": "text.alignleft",
            "more": "ellipsis", "back": "chevron.backward", "action": "ellipsis.circle",
            "brief": "text.badge.checkmark", "consult": "person.2", "project": "folder",
            "addTask": "plus.rectangle.on.folder", "clear": "xmark.circle", "delete": "trash",
        ]
        let config = UIImage.SymbolConfiguration(pointSize: 23, weight: .medium)
        let declarations = names.compactMap { key, name -> String? in
            guard let symbol = UIImage(systemName: name, withConfiguration: config) ??
                    UIImage(systemName: "ellipsis.circle", withConfiguration: config),
                  let data = symbol.withTintColor(.white, renderingMode: .alwaysOriginal).pngData() else { return nil }
            return "--cv-icon-\(key):url(data:image/png;base64,\(data.base64EncodedString()));"
        }
        return ".cv-bubble-grid,.cv-swipe-hint{" + declarations.joined() + "}"
    }()

    init(_ workspace: Workspace) {
        self.workspace = workspace
        super.init()
        guard UIDevice.current.userInterfaceIdiom == .phone,
              let js = Bundle.main.url(forResource: "PhoneNavigation", withExtension: "js"),
              let css = Bundle.main.url(forResource: "PhoneNavigation", withExtension: "css") else { return }
        source = try? String(contentsOf: js, encoding: .utf8)
        styles = try? String(contentsOf: css, encoding: .utf8) + Self.bubbleIcons
        // Keep the app icon in the actual workspace button, including when
        // offline. No extra overlay or separate tap target on top of WebKit.
        if let logo = UIImage(named: "Brand")?.pngData()?.base64EncodedString() {
            styles = styles?.replacingOccurrences(of: "url(/icon.svg)", with: "url(data:image/png;base64,\(logo))")
        }
        workspace.web.configuration.userContentController.add(self, contentWorld: world, name: "cvNavigation")
        // The first interactive DOM can precede slow subresources by seconds.
        // Keep the existing didFinish path as a fallback for late login and restored pages.
        let readyScript = WKUserScript(source: """
        if (document.body && document.head) {
          window.webkit.messageHandlers.cvNavigation.postMessage({version:1, event:'documentReady'});
        }
        """, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: world)
        workspace.web.configuration.userContentController.addUserScript(readyScript)
        #if DEBUG
        // Count failed loads even when React removes the image immediately.
        // Never inspect URLs, pixels, alt text or message contents.
        let imageCheck = WKUserScript(source: """
        (() => {
          const errors = window.cvImageErrors = [0, 0];
          // Ignore time spent suspended or behind the lock screen.
          let last = performance.now();
          window.cvStartupDelay = 0;
          const reset = () => { last = performance.now(); };
          document.addEventListener('visibilitychange', reset);
          const pulse = setInterval(() => {
            const now = performance.now();
            if (!document.hidden) window.cvStartupDelay = Math.max(window.cvStartupDelay, now - last - 200);
            last = now;
          }, 200);
          const onError = e => {
            if (!(e.target instanceof HTMLImageElement)) return;
            errors[0]++;
            if (e.target.matches('.user-avatar-img')) errors[1]++;
          };
          window.addEventListener('error', onError, true);
          setTimeout(() => {
            clearInterval(pulse);
            document.removeEventListener('visibilitychange', reset);
            window.removeEventListener('error', onError, true);
          }, 15000);
        })()
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world)
        workspace.web.configuration.userContentController.addUserScript(imageCheck)
        #endif
        edge.maximumNumberOfTouches = 1
        edge.delegate = self
        edge.isEnabled = false
        edge.addTarget(self, action: #selector(handleEdge(_:)))
        workspace.web.addGestureRecognizer(edge)
    }

    private var ready: Workspace? {
        guard let workspace, workspace.loggedIn, workspace.failure.isEmpty,
              let url = workspace.web.url, workspace.server.contains(url),
              ["/", "", "/app", "/app/"].contains(url.path) else { return nil }
        return workspace
    }

    func reset() {
        workspace?.stopTaskPreview()
        documentID = ""
        workspace?.phone = State()
        edge.isEnabled = false
        edgePage = nil
        edgeNext = nil
        edgeSending = false
        edgeTicked = false
        leaving = nil
        slide(0)
        workspace?.web.allowsBackForwardNavigationGestures = true
    }

    func attach(documentReady: Bool = false) {
        guard let workspace = ready, (documentReady || !workspace.loading), documentID.isEmpty,
              let source, let styles else { return }
        let id = UUID().uuidString
        documentID = id
        #if DEBUG
        workspace.traceWeb("navigation attach")
        #endif
        workspace.web.callAsyncJavaScript(source, arguments: ["documentID": id, "styles": styles, "nativeSettings": true],
                                          in: nil, in: world) { [weak self] result in
            guard let self, id == self.documentID else { return }
            if case .failure = result {
                #if DEBUG
                self.workspace?.traceWeb("navigation failed")
                #endif
                self.reset()
                return
            }
            #if DEBUG
            self.workspace?.traceWeb("navigation ready")
            self.checkPage(id)
            #endif
        }
    }

    #if DEBUG
    // Measure the initial account check when controls mount. A fixed 4 s
    // sample misses long requests. Only timing numbers cross the bridge.
    func traceSignIn() {
        let id = documentID
        let probe = """
        const entry = performance.getEntriesByType('resource').find(item =>
          item.initiatorType === 'fetch' && new URL(item.name).pathname === '/api/auth/me');
        if (!entry) return [];
        const tls = entry.secureConnectionStart;
        return [entry.startTime, entry.duration, entry.requestStart - entry.startTime,
          entry.domainLookupEnd - entry.domainLookupStart, entry.connectEnd - entry.connectStart,
          tls > 0 ? entry.connectEnd - tls : -1, entry.responseStart - entry.requestStart,
          entry.responseEnd - entry.responseStart, performance.now() - entry.responseEnd].map(Math.round);
        """
        ready?.web.callAsyncJavaScript(probe, arguments: [:], in: nil, in: world) { [weak self] result in
            guard self?.documentID == id, case .success(let raw) = result,
                  let times = raw as? [NSNumber], times.count == 9 else { return }
            let keys = ["authStart", "authDuration", "preRequest", "dns", "connect", "tls",
                        "authWait", "download", "afterAuth"]
            print("CVWeb " + zip(keys, times).map { $0.0 + "=" + $0.1.stringValue }.joined(separator: " "))
        }
    }

    // Take one aggregate sample. A missing probe is distinct from zero failures.
    private func checkPage(_ id: String) {
        let probe = """
        await new Promise(resolve => setTimeout(resolve, 4000));
        const nav = performance.getEntriesByType('navigation')[0];
        const times = ['domainLookupStart', 'domainLookupEnd', 'connectEnd', 'requestStart',
                       'responseStart', 'responseEnd', 'domInteractive'].map(k => Math.round(nav?.[k] ?? -1));
        const resources = performance.getEntriesByType('resource');
        const longest = types => Math.round(resources.reduce((max, entry) =>
          types.includes(entry.initiatorType) ? Math.max(max, entry.duration) : max, 0));
        const pictures = Array.from(document.images);
        const ready = i => i.complete && i.naturalWidth > 0;
        return [...(window.cvImageErrors ?? [-1,-1]), pictures.filter(ready).length,
          pictures.filter(i => i.matches('.account-avatar img') && ready(i)).length, ...times,
          Math.round(window.cvStartupDelay ?? -1), longest(['script','link','css']), longest(['fetch','xmlhttprequest'])];
        """
        workspace?.web.callAsyncJavaScript(probe, arguments: [:], in: nil, in: world) { [weak self] result in
            guard let self, id == self.documentID else { return }
            guard case .success(let value) = result, let counts = value as? [NSNumber], counts.count == 14 else {
                self.workspace?.traceWeb("sample unavailable")
                return
            }
            let keys = ["imageErrors", "avatarErrors", "imagesReady", "accountReady", "dnsStart", "dnsEnd",
                        "connectEnd", "requestStart", "responseStart", "responseEnd", "interactive",
                        "jsDelay", "longestAsset", "longestAPI"]
            print("CVWeb " + zip(keys, counts).map { $0.0 + "=" + $0.1.stringValue }.joined(separator: " "))
        }
    }
    #endif

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let workspace = ready, message.webView === workspace.web, message.frameInfo.isMainFrame,
              let frame = message.frameInfo.request.url, workspace.server.contains(frame),
              let body = message.body as? [String: Any], body["version"] as? Int == 1 else { return }
        if body["event"] as? String == "documentReady" {
            #if DEBUG
            workspace.traceWeb("document ready")
            #endif
            attach(documentReady: true)
            return
        }
        guard !documentID.isEmpty, body["documentID"] as? String == documentID else { return }
        switch body["event"] as? String {
        case "threadLoading", "threadVisible", "threadFailed", "thread":
            guard let target = body["id"] as? String, workspace.phone.personal,
                  workspace.phone.thread == target, workspace.phone.chat,
                  workspace.phone.mode == .detail else { return }
            if body["event"] as? String == "threadLoading" {
                workspace.openThread(target)
            } else if body["event"] as? String != "thread" {
                // Reveal a warm page or retry control without renewing or clearing the cache.
                workspace.stopThread()
            } else if let rows = body["lines"] as? [[String: Any]], rows.count <= 30,
                      let data = try? JSONSerialization.data(withJSONObject: rows),
                      let lines = try? JSONDecoder().decode([RecentThread.Line].self, from: data) {
                workspace.receiveThread(target, lines: lines)
            } else { workspace.stopThread() }
            return
        case "taskDetail":
            if body["phase"] as? String == "close" { workspace.stopTaskPreview(); return }
            guard workspace.phone.personal, workspace.phone.mode == .detail,
                  let cid = body["conversation"] as? String, RecentPage.Row.validID(cid),
                  let item = body["id"] as? String, RecentTaskDetail.validID(item),
                  let title = body["title"] as? String, !title.isEmpty, title.utf16.count <= 512,
                  workspace.web.url?.fragment == "/c/\(cid)/w/\(item)" else {
                workspace.stopTaskPreview()
                return
            }
            switch body["phase"] as? String {
            case "loading":
                guard let top = body["top"] as? Int, (50...1200).contains(top) else {
                    workspace.stopTaskPreview()
                    return
                }
                workspace.showTaskPreview(cid, item, title, top: CGFloat(top))
            case "ready":
                guard let question = body["question"] as? String, let result = body["result"] as? String,
                      let instruction = body["instruction"] as? String else { workspace.stopTaskPreview(); return }
                let snapshot = RecentTaskDetail(conversation: cid, id: item, title: title, question: question,
                                                result: result, instruction: instruction, saved: Date())
                workspace.updateTaskPreview(cid, item, snapshot)
            case "failed": workspace.updateTaskPreview(cid, item, nil)
            default: workspace.stopTaskPreview()
            }
            return
        case "taskPage":
            guard workspace.phone.mode == .tasks, workspace.phone.personal, !workspace.phone.taskLoading,
                  let rows = body["rows"] as? [[String: Any]], rows.count <= 20,
                  let data = try? JSONSerialization.data(withJSONObject: rows),
                  let decoded = try? JSONDecoder().decode([RecentTasks.Row].self, from: data) else { return }
            workspace.receiveTasks(decoded)
            return
        case "recents":
            guard let rows = body["rows"] as? [[String: Any]], rows.count <= 40,
                  let data = try? JSONSerialization.data(withJSONObject: rows),
                  let decoded = try? JSONDecoder().decode([RecentPage.Row].self, from: data) else { return }
            workspace.receiveRecents(decoded)
            return
        case "signedOut":
            workspace.clearRecents()
            return
        case "listFailed":
            if workspace.recentPage != nil { workspace.failure = "会话列表暂时无法更新。" }
            else { workspace.finishRecents() }
            return
        case "listUnsupported":
            workspace.finishRecents()
            return
        default: break
        }
        if body["event"] as? String == "bubbleHeld" {
            if workspace.phone.chatBack > 0 { feedback.selectionChanged() }
            return
        }
        if body["event"] as? String == "swipeReady" {
            if workspace.phone.chatBack > 0 || workspace.phone.mode == .chats { feedback.selectionChanged() }
            return
        }
        guard let mode = State.Mode(rawValue: body["mode"] as? String ?? "") else { return }
        var state = State()
        state.mode = mode
        if mode != .legacy {
            guard let scope = body["scope"] as? String, scope.utf8.count < 50,
                  scope == "personal" || scope.hasPrefix("shared-") else { return }
            state.scope = scope
            state.taskLoading = mode == .tasks && body["taskLoading"] as? Bool == true
            state.dark = body["dark"] as? Bool == true
            state.count = min(9999, max(0, body["count"] as? Int ?? 0))
            state.canCreate = body["canCreate"] as? Bool == true
            state.canClip = body["canClip"] as? Bool == true
            state.canArchive = body["canArchive"] as? Bool == true
            state.canLogout = body["canLogout"] as? Bool == true
            state.profileDetail = mode == .detail && body["profileDetail"] as? Bool == true
            if state.personal {
                state.stewardNeeds = min(9999, max(0, body["stewardNeeds"] as? Int ?? 0))
                state.stewardPending = body["stewardPending"] as? Bool == true
                state.backupDue = body["backupDue"] as? Bool == true
            }
            if state.personal { state.profileRevision = body["profileRevision"] as? Int ?? 0 }
            if mode == .detail && body["chat"] as? Bool == true {
                state.chat = true
                if state.personal, let thread = body["thread"] as? String, RecentPage.Row.validID(thread) {
                    state.thread = thread
                }
                state.chatBack = body["chatBack"] as? Int ?? 0
            }
        }
        if mode == .settings, state.personal, let page = body["settingsPage"] as? String,
           !page.isEmpty, page.count <= 33, let title = body["settingsTitle"] as? String,
           !title.isEmpty, title.count <= 80 {
            state.settingsPage = page
            state.settingsTitle = title
            state.settingsBlocked = body["settingsBlocked"] as? Bool == true
            if page == "account", let ticket = body["avatarTicket"] as? String {
                state.avatarTicket = UUID(uuidString: ticket)
            }
        }
        #if DEBUG
        if state.visible || state.chat || state.hasSettingsBar { workspace.traceFirstScreen() }
        #endif
        if workspace.phone.usesEdge != state.usesEdge {
            workspace.web.allowsBackForwardNavigationGestures = !state.usesEdge
        }
        edge.isEnabled = state.edgeRoute != nil
        if let page = leaving, state.edgeRoute != page { arrive() }
        #if DEBUG
        if state.mode == .tasks && (workspace.phone.mode != .tasks || workspace.phone.taskLoading != state.taskLoading) {
            if state.taskLoading { workspace.traceWeb("task list waiting") }
            else { workspace.traceWeb("task tab rendered") }
        }
        #endif
        if !state.personal || state.mode != .detail { workspace.stopTaskPreview() }
        if workspace.phone != state { workspace.phone = state }
        if state.mode == .chats && state.personal { workspace.openQueuedTasks() }
        workspace.threadRouteChanged(state)
        if mode != .legacy && (mode != .chats || !state.personal) { workspace.finishRecents() }
        workspace.reviewOpening()
    }

    func openRecent(_ target: String) {
        guard let workspace = ready, !documentID.isEmpty,
              workspace.phone.mode == .chats, workspace.phone.personal else { return }
        let id = documentID
        workspace.web.callAsyncJavaScript("return window.cvPhone?.openRecent(target, id) ?? false",
                                          arguments: ["target": target, "id": id], in: nil, in: world) {
            [weak self, weak workspace] result in
            guard self?.documentID == id, let workspace, workspace.phone.mode == .chats,
                  workspace.phone.personal else { return }
            if case .success(let value) = result, value as? Bool == true { return }
            workspace.stopThread()
            workspace.transferError = "列表已更新，请重新选择会话。"
        }
    }

    enum EntryState: String { case empty, pending, other }

    // Only an empty, previously cached root can justify a network reload.
    // A mounted React splash is still waiting for the account or the list.
    func entryState() async -> EntryState {
        guard let workspace = ready, let url = workspace.web.url else { return .other }
        let id = documentID
        let state: EntryState = await withCheckedContinuation { continuation in
            workspace.web.callAsyncJavaScript("""
            if (window.cvPhone?.waitingForList(id)) return 'pending';
            const root = document.getElementById('root');
            return root && !root.hasChildNodes() && !location.hash && !document.querySelector('form,textarea,input,[contenteditable]')
              ? 'empty' : 'other';
            """, arguments: ["id": id], in: nil, in: world) { result in
                let raw = (try? result.get()) as? String
                continuation.resume(returning: EntryState(rawValue: raw ?? "") ?? .other)
            }
        }
        guard id == documentID, workspace.web.url == url else { return .other }
        if state == .empty, url != workspace.server.workspaceURL() { return .other }
        return state
    }

    func returnFromThread() {
        guard let workspace = ready, workspace.phone.thread != nil, !documentID.isEmpty,
              case .chat(let revision) = workspace.phone.edgeRoute else { return }
        workspace.web.callAsyncJavaScript("return window.cvPhone?.chatBack(revision, id)",
            arguments: ["revision": revision, "id": documentID], in: nil, in: world, completionHandler: nil)
    }

    enum SettingsAction: String { case back, directory, help }

    // Browser history can point to an unrelated search, or a previous chat.
    // Use exactly the visible back button, even for deep links.
    func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard gesture === edge, let web = workspace?.web else { return false }
        // Generous 36pt edge zone makes one-handed swipe-back effortless even with cases.
        guard touch.location(in: web).x <= 36 else { return false }
        edgeOrigin = touch.location(in: web)
        edgePage = workspace?.phone.edgeRoute
        edgeTicked = false
        return true
    }

    func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
        guard gesture === edge, let web = workspace?.web else { return false }
        let move = edge.translation(in: web)
        return move.x > 0 && move.x > abs(move.y) * 1.2
    }

    func gestureRecognizer(_ gesture: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        // WebKit's nested scroll surfaces also install pan recognizers.
        gesture === edge && other is UIPanGestureRecognizer
    }

    private func dragChat(_ phase: String, _ revision: Int, x: CGFloat, speed: CGFloat = 0, done: @escaping () -> Void = {}) {
        guard let workspace = ready, !documentID.isEmpty else { return }
        workspace.web.callAsyncJavaScript("return window.cvPhone?.dragBack(phase, revision, x, speed, id)",
            arguments: ["phase": phase, "revision": revision, "x": x, "speed": speed, "id": documentID],
            in: nil, in: world) { _ in done() }
    }

    private func moveChat(_ revision: Int, x: CGFloat) {
        guard !edgeSending else { edgeNext = x; return }
        edgeSending = true
        let id = documentID
        dragChat("move", revision, x: x) { [weak self] in
            guard let self, id == self.documentID else { return }
            self.edgeSending = false
            guard let next = self.edgeNext else { return }
            self.edgeNext = nil
            if self.edgePage == .chat(revision) { self.moveChat(revision, x: next) }
        }
    }

    // Move only the page, below the native title bar. The gesture is measured
    // in the web view itself, which stays in place.
    private func slide(_ x: CGFloat) {
        guard let web = workspace?.web else { return }
        if x > 0, uncovered == nil {
            uncovered = .some(web.backgroundColor)
            web.backgroundColor = workspace.map { UIColor($0.phone.canvas) }
        } else if x == 0, let original = uncovered {
            web.backgroundColor = original
            uncovered = nil
        }
        web.scrollView.transform = x == 0 ? .identity : CGAffineTransform(translationX: x, y: 0)
    }

    private func arrive() {
        guard leaving != nil, let web = workspace?.web else { return }
        leaving = nil
        web.scrollView.layer.removeAllAnimations()
        slide(0)
        guard !UIAccessibility.isReduceMotionEnabled else { return }
        web.scrollView.alpha = 0
        UIView.animate(withDuration: 0.2) { web.scrollView.alpha = 1 }
    }

    private func finishSettings(_ page: EdgeRoute, commit: Bool, speed: CGFloat) {
        guard let workspace = ready, case .settings(let name) = page else { slide(0); return }
        let view = workspace.web.scrollView
        let width = workspace.web.bounds.width
        guard commit else {
            UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0 : 0.36, delay: 0,
                           usingSpringWithDamping: 0.86, initialSpringVelocity: 0,
                           options: [.allowUserInteraction]) {
                view.transform = .identity
            } completion: { [weak self] finished in
                // A new drag may already have taken over.
                if finished, self?.edgePage == nil { self?.slide(0) }
            }
            return
        }
        leaving = page
        let left = max(0, width - view.transform.tx)
        let time = UIAccessibility.isReduceMotionEnabled ? 0 : min(0.26, max(0.12, left / max(speed, 950)))
        UIView.animate(withDuration: time, delay: 0, options: [.curveEaseOut]) {
            view.transform = CGAffineTransform(translationX: width, y: 0)
        } completion: { [weak self] _ in
            guard let self, self.leaving == page else { return }
            self.settings(.back, page: name)
            // The page may ask about unsaved changes and stay. Bring it back.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                guard let self, self.leaving == page else { return }
                self.arrive()
            }
        }
    }

    @objc private func handleEdge(_ gesture: UIPanGestureRecognizer) {
        guard let workspace = ready else { return }
        let x = max(0, gesture.location(in: workspace.web).x - edgeOrigin.x)
        let threshold = min(92, workspace.web.bounds.width * 0.22)
        switch gesture.state {
        case .began, .changed:
            guard let page = edgePage else { return }
            guard page == workspace.phone.edgeRoute, leaving == nil else { cancelEdge(); return }
            if !edgeTicked, x >= threshold {
                edgeTicked = true
                feedback.selectionChanged()
            } else if edgeTicked, x < threshold * 0.72 {
                edgeTicked = false
            }
            switch page {
            case .settings:
                slide(x)
            case .chat(let revision):
                if gesture.state == .began { edgeNext = nil; dragChat("begin", revision, x: 0) }
                moveChat(revision, x: x)
            }
        case .ended:
            // Translation can reset to zero at .began, including the entire
            // displacement of a fast swipe. Measure from touch-down instead.
            // Once locked horizontally by ShouldBegin, tolerate natural thumb arc drift on release.
            let end = gesture.location(in: workspace.web)
            let dx = end.x - edgeOrigin.x
            let speed = gesture.velocity(in: workspace.web).x
            guard let page = edgePage, page == workspace.phone.edgeRoute,
                  speed > -260,
                  dx > threshold || (dx > 28 && speed > 360) else { cancelEdge(); return }
            edgePage = nil
            edgeNext = nil
            edgeTicked = false
            switch page {
            case .settings: finishSettings(page, commit: true, speed: speed)
            case .chat(let revision): dragChat("commit", revision, x: x, speed: speed)
            }
        case .cancelled, .failed: cancelEdge()
        default: break
        }
    }

    private func cancelEdge() {
        guard let page = edgePage else { return }
        edgePage = nil
        edgeNext = nil
        edgeTicked = false
        switch page {
        case .settings: finishSettings(page, commit: false, speed: 0)
        case .chat(let revision): dragChat("cancel", revision, x: 0)
        }
    }

    struct Profile {
        let name: String
        let picture: UIImage?
    }

    func profile(_ revision: Int) async -> Profile? {
        guard let workspace = ready, workspace.phone.personal, revision > 0,
              revision == workspace.phone.profileRevision else { return nil }
        let id = documentID
        let value: [String: String]? = await withCheckedContinuation { continuation in
            workspace.web.callAsyncJavaScript("return window.cvPhone?.profile(revision, id)",
                arguments: ["revision": revision, "id": id], in: nil, in: world) { result in
                continuation.resume(returning: (try? result.get()) as? [String: String])
            }
        }
        guard !Task.isCancelled, id == documentID, ready === workspace, workspace.phone.personal,
              revision == workspace.phone.profileRevision, let fields = value,
              let name = fields["name"], !name.isEmpty, name.count <= 128 else { return nil }
        var picture: UIImage?
        if let encoded = fields["thumbnail"], encoded.utf8.count < 100_000,
           let data = Data(base64Encoded: encoded), let image = UIImage(data: data),
           image.size == CGSize(width: 128, height: 128) { picture = image }
        return Profile(name: name, picture: picture)
    }

    func settings(_ action: SettingsAction, page: String) {
        guard let workspace = ready, workspace.phone.hasSettingsBar,
              !workspace.phone.settingsBlocked, workspace.phone.avatarTicket == nil,
              page == workspace.phone.settingsPage, !documentID.isEmpty else { return }
        workspace.web.callAsyncJavaScript("return window.cvPhone?.settings(action, page, id)",
            arguments: ["action": action.rawValue, "page": page, "id": documentID], in: nil, in: world,
            completionHandler: nil)
    }

    func finishAvatar(_ ticket: UUID, jpeg: Data?) {
        guard let workspace = ready, workspace.phone.avatarTicket == ticket, !documentID.isEmpty else { return }
        let id = documentID
        workspace.phone.avatarTicket = nil
        workspace.web.callAsyncJavaScript("return window.cvPhone?.finishAvatar(ticket, jpeg, id)",
            arguments: ["ticket": ticket.uuidString.lowercased(), "jpeg": jpeg?.base64EncodedString() ?? "", "id": id],
            in: nil, in: world) { [weak self] result in
                guard let self, id == self.documentID, jpeg != nil else { return }
                if case .success(let value) = result, value as? Bool == true { return }
                self.ready?.transferError = "未能提交头像，请返回当前账户重新选择。"
            }
    }

    // Recheck the scope on both sides after switching pages. Never forward an
    // arbitrary script, URL or account identifier from the page to a native API.
    func perform(_ action: Action, scope: String, rejected: @escaping () -> Void = {},
                 accepted: @escaping () -> Void = {}) {
        guard let workspace = ready, workspace.phone.visible, workspace.phone.scope == scope,
              !documentID.isEmpty else { rejected(); return }
        let id = documentID
        #if DEBUG
        if action == .tasks { workspace.traceWeb("task tab requested") }
        #endif
        workspace.web.callAsyncJavaScript("return window.cvPhone?.perform(action, scope, id) ?? false",
            arguments: ["action": action.rawValue, "scope": scope, "id": id], in: nil, in: world) {
                [weak self] result in
                guard let self, self.documentID == id, let current = self.ready else { return }
                switch result {
                case .success(let value) where value as? Bool == true:
                    if current.phone.scope == scope { accepted() } else { rejected() }
                case .success:
                    rejected()
                    current.transferError = "页面或空间已变化，请重新选择。"
                case .failure:
                    rejected()
                    self.reset()
                    current.transferError = "导航已暂停，请重新载入工作空间。"
                }
            }
    }

    func updateInsets(height: CGFloat, transfer: Bool) {
        guard let workspace = ready, !documentID.isEmpty else { return }
        workspace.web.callAsyncJavaScript("window.cvPhone?.insets(height, transfer, id)",
            arguments: ["height": height, "transfer": transfer, "id": documentID],
            in: nil, in: world, completionHandler: nil)
    }
}

enum PhonePage: String { case collect = "收集", profile = "我的" }

private struct AccountLabel: View {
    let navigation: PhoneNavigation
    let revision: Int
    let accent: Color
    @ViewState private var account: PhoneNavigation.Profile?

    var body: some View {
        HStack(spacing: 14) {
            ZStack {
                if let picture = account?.picture {
                    Image(uiImage: picture).resizable().scaledToFill()
                } else if let name = account?.name {
                    Circle().fill(accent.opacity(0.13))
                    Text(String(name.prefix(1)).uppercased()).font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(accent).lineLimit(1).minimumScaleFactor(0.5)
                } else {
                    Image(systemName: "person.crop.circle.fill").font(.system(size: 48)).foregroundStyle(accent)
                }
            }.frame(width: 52, height: 52).clipShape(Circle()).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: account?.name ?? "账户").font(.headline).lineLimit(2).truncationMode(.middle)
                Text(account == nil ? "更换头像、修改密码与登录方式" : "账户")
                    .font(.subheadline).foregroundStyle(.secondary)
            }.frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
        }
        .multilineTextAlignment(.leading).padding(16).contentShape(Rectangle())
        .task { account = await navigation.profile(revision) }
    }
}

private struct DockPress: ButtonStyle {
    let still: Bool
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !still ? 0.9 : 1)
            .animation(still ? nil : .spring(response: 0.28, dampingFraction: 0.62), value: configuration.isPressed)
    }
}

@MainActor
struct PhoneDock: View {
    @ObservedObject var workspace: Workspace
    @ObservedObject var center: TransferCenter
    @ObservedObject var notices: NoticeCenter
    let capture: () -> Void
    let transfers: () -> Void
    let inbox: () -> Void
    let switchServer: () -> Void
    let update: ClientRelease?
    let showUpdates: () -> Void
    let bottomInset: CGFloat
    @Binding var page: PhonePage?
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @Environment(\.colorScheme) private var scheme
    @Environment(\.verticalSizeClass) private var vertical
    @Environment(\.accessibilityReduceMotion) private var still
    @Namespace private var highlight
    @ScaledMetric(relativeTo: .caption2) private var textSize = 11.5
    @ViewState private var measured: CGFloat = 88
    @ViewState private var confirmLogout = false
    private var state: PhoneNavigation.State { workspace.phone }
    private var compact: Bool { vertical == .compact }
    private var showTransfer: Bool { state.personal && center.count > 0 }
    private var height: CGFloat { compact ? 44 : max(54, min(textSize, 16) + 42) }
    private var accent: Color { scheme == .dark ? Color(red: 1, green: 0.71, blue: 0.43) : Color(red: 0.61, green: 0.25, blue: 0.04) }

    private func item(_ title: String, _ icon: String, selected: Bool = false, badge: Int = 0, dot: Bool = false) -> some View {
        VStack(spacing: 2) {
            Image(systemName: icon).font(.system(size: compact ? 19 : 22, weight: .medium))
                .frame(width: 26, height: compact ? 21 : 25)
                .overlay(alignment: .topTrailing) {
                    if badge > 0 {
                        Text(badge > 99 ? "99+" : String(badge)).font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.white).padding(.horizontal, 4).frame(minWidth: 16, minHeight: 16)
                            .background(.red, in: Capsule()).offset(x: 10, y: -4)
                    } else if dot {
                        Circle().fill(.red).frame(width: 8, height: 8).offset(x: 3)
                    }
                }
            Text(title).font(.system(size: min(textSize, compact ? 13 : 16), weight: selected ? .semibold : .medium))
                .lineLimit(1).minimumScaleFactor(0.8)
        }
        .foregroundStyle(selected ? accent : Color.primary)
        .frame(minWidth: 44, maxWidth: .infinity, minHeight: height)
        .background {
            if selected {
                // One capsule travels between the tabs.
                Capsule().fill(Color.vaultAccent.opacity(scheme == .dark ? 0.21 : 0.11))
                    .matchedGeometryEffect(id: "selected", in: highlight)
            }
        }
        .contentShape(Rectangle())
    }

    // Native pages cover the web content without unloading its lists, drafts
    // or positions. A web tab is selected by the acknowledged web route.
    private func webTab(_ action: PhoneNavigation.Action, _ mode: PhoneNavigation.State.Mode,
                        title: String, icon: String, badge: Int = 0) -> some View {
        let current = state
        let selected = page == nil && current.mode == mode
        return Button {
            if page == nil || current.mode != mode {
                workspace.navigation.perform(action, scope: current.scope)
            }
            page = nil
        } label: {
            item(title, icon, selected: selected, badge: badge)
        }
        .accessibilityLabel(title)
        .accessibilityValue(badge > 0 ? "\(badge) 项待处理" : "")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func nativeTab(_ destination: PhonePage, _ icon: String, dot: Bool = false) -> some View {
        let current = state
        return Button {
            if current.mode == .search {
                // Restore the sidebar controls behind the new page. Search
                // does not mount every sidebar action.
                workspace.navigation.perform(.home, scope: current.scope)
            }
            page = destination
        } label: {
            item(destination.rawValue, icon, selected: page == destination, dot: dot)
        }
        .accessibilityLabel(destination.rawValue)
        .accessibilityAddTraits(page == destination ? .isSelected : [])
    }

    private func row(_ title: String, _ symbol: String, detail: String = "",
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: symbol).font(.system(size: 19, weight: .medium)).frame(width: 26)
                    .foregroundStyle(accent)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 4) {
                        Text(title).fixedSize()
                        Spacer(minLength: 4)
                        if !detail.isEmpty { Text(detail).font(.subheadline).foregroundStyle(.secondary).fixedSize() }
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(title)
                        if !detail.isEmpty { Text(detail).font(.subheadline).foregroundStyle(.secondary) }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
                }.multilineTextAlignment(.leading)
                Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 16).frame(minHeight: 54).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func group<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(spacing: 0, content: content)
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 20))
    }

    private var profileHeader: some View {
        let current = state
        return Button {
            workspace.navigation.perform(.profile, scope: current.scope)
        } label: {
            AccountLabel(navigation: workspace.navigation, revision: current.profileRevision, accent: accent)
                .id(current.profileRevision)
        }
        .buttonStyle(.plain)
    }

    private var transferRow: some View {
        row("传输中心", "arrow.up.circle", detail: state.personal && center.count > 0
            ? "\(center.count) 项待送达" : "", action: transfers)
    }

    private func pageBody(_ destination: PhonePage) -> some View {
        let current = state
        return ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text(destination.rawValue).font(.headline).accessibilityAddTraits(.isHeader)
                    .frame(maxWidth: .infinity, minHeight: 44)
                if destination == .collect {
                    if current.personal {
                        Button {
                            workspace.navigation.perform(.collect, scope: current.scope, accepted: capture)
                        } label: {
                            HStack(spacing: 14) {
                                Image(systemName: "photo.on.rectangle.angled").font(.title)
                                VStack(alignment: .leading, spacing: 5) {
                                    Text("导入到我的空间").font(.headline)
                                    Text("照片、视频和文件")
                                        .font(.subheadline).foregroundStyle(.white.opacity(0.92))
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "plus.circle.fill").font(.title2)
                            }
                            .multilineTextAlignment(.leading).foregroundStyle(.white)
                            .padding(18).background(Color(red: 0.61, green: 0.25, blue: 0.04), in: RoundedRectangle(cornerRadius: 22))
                        }.buttonStyle(.plain).accessibilityLabel("收集照片、视频与文件到我的空间")
                    } else {
                        group {
                            row("切换空间", "arrow.left.arrow.right") {
                                workspace.navigation.perform(.space, scope: current.scope)
                            }
                        }
                        Text("本机收集仅支持「我的空间」。切换空间后再选择照片或文件。")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                    group {
                        row("新建会话", "square.and.pencil") {
                            workspace.navigation.perform(.create, scope: current.scope)
                        }.disabled(!current.canCreate)
                        Divider().padding(.leading, 54)
                        row("剪藏网页", "globe") {
                            workspace.navigation.perform(.clip, scope: current.scope)
                        }.disabled(!current.canClip)
                    }
                    if current.personal { group { transferRow } }
                } else {
                    if current.personal { group { profileHeader } }
                    group {
                        if current.personal {
                            row("我的智能体", "cpu", detail: "参与空间与接单") {
                                workspace.navigation.perform(.agents, scope: current.scope)
                            }
                            Divider().padding(.leading, 54)
                            row("智能体访问令牌", "key", detail: "连接与权限") {
                                workspace.navigation.perform(.tokens, scope: current.scope)
                            }
                        } else {
                            row("当前空间设置", "person.2") {
                                workspace.navigation.perform(.members, scope: current.scope)
                            }
                            Divider().padding(.leading, 54)
                            row("切换空间", "arrow.left.arrow.right", detail: "个人设置在我的空间") {
                                workspace.navigation.perform(.space, scope: current.scope)
                            }
                        }
                        Divider().padding(.leading, 54)
                        row("外观与角色", "circle.lefthalf.filled") {
                            workspace.navigation.perform(.appearance, scope: current.scope)
                        }
                        Divider().padding(.leading, 54)
                        row("全部设置", "list.bullet", detail: current.personal ? "工作组织、管家等" : "空间设置") {
                            workspace.navigation.perform(.directory, scope: current.scope)
                        }
                    }
                    group {
                        if current.hasStewardReminder {
                            row("管家", "sparkles", detail: current.stewardNeeds > 0
                                ? "\(current.stewardNeeds) 项待决定" : "有整理待处理") {
                                workspace.navigation.perform(.steward, scope: current.scope)
                            }
                            Divider().padding(.leading, 54)
                        }
                        if current.backupDue {
                            row("备份提醒", "externaldrive", detail: "查看服务器状态") {
                                workspace.navigation.perform(.backup, scope: current.scope)
                            }
                            Divider().padding(.leading, 54)
                        }
                        row("任务提醒", "bell", detail: current.personal
                            ? (notices.count > 0 ? "\(notices.count) 项" : "") : "仅限我的空间") {
                            workspace.navigation.perform(.notices, scope: current.scope, accepted: inbox)
                        }.disabled(!current.personal)
                        Divider().padding(.leading, 54)
                        transferRow
                        Divider().padding(.leading, 54)
                        row("全部文件", "folder") {
                            workspace.navigation.perform(.library, scope: current.scope)
                        }
                        if current.canArchive {
                            Divider().padding(.leading, 54)
                            row("已归档的会话", "archivebox") {
                                workspace.navigation.perform(.archive, scope: current.scope, accepted: { page = nil })
                            }
                        }
                    }
                    group {
                        row("使用帮助", "questionmark.circle") {
                            workspace.navigation.perform(.help, scope: current.scope)
                        }
                        Divider().padding(.leading, 54)
                        row("检查更新", "arrow.down.circle",
                            detail: update.map { "新版 " + $0.label } ?? ClientRelease.installed?.version ?? "",
                            action: showUpdates)
                        Divider().padding(.leading, 54)
                        row("重新载入", "arrow.clockwise", detail: workspace.server.url.host ?? "Convault") { workspace.web.reload() }
                        Divider().padding(.leading, 54)
                        row("切换服务器", "arrow.left.arrow.right", action: switchServer)
                    }
                    if current.canLogout {
                        group {
                            Button(role: .destructive) { confirmLogout = true } label: {
                                Text("退出登录").frame(maxWidth: .infinity, minHeight: 54).contentShape(Rectangle())
                            }
                            .confirmationDialog("退出当前账户？", isPresented: $confirmLogout, titleVisibility: .visible) {
                                Button("退出登录", role: .destructive) {
                                    workspace.navigation.perform(.logout, scope: current.scope, accepted: { page = nil })
                                }
                                Button("取消", role: .cancel) {}
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 2)
            .padding(.bottom, max(height + 24, measured + 6))
        }
        .mask {
            VStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                    .frame(height: 24)
                Color.clear.frame(height: max(0, measured - 18))
            }
        }
        .background(Color(uiColor: .systemGroupedBackground).ignoresSafeArea(.container))
    }

    private var bar: some View {
        let current = state
        return HStack(spacing: 0) {
            webTab(.chats, .chats, title: "会话", icon: "bubble.left.fill")
            webTab(.tasks, .tasks, title: "任务", icon: "checklist", badge: current.count)
            webTab(.search, .search, title: "搜索", icon: "magnifyingglass")
            nativeTab(.collect, "tray.and.arrow.down.fill", dot: current.personal && center.count > 0)
            nativeTab(.profile, "person.fill", dot: update != nil || current.hasStewardReminder || current.backupDue || (current.personal && notices.count > 0))
        }
        .buttonStyle(DockPress(still: still))
        .animation(still ? nil : .spring(response: 0.36, dampingFraction: 0.76), value: page?.rawValue ?? current.mode.rawValue)
        .padding(.horizontal, 5)
        .padding(.vertical, compact ? 3 : 5)
        .background {
            if #available(iOS 26.0, *), !opaque {
                Color.clear.glassEffect(.regular, in: Capsule())
            } else {
                Capsule()
                    .fill(opaque ? AnyShapeStyle(Color(uiColor: .systemBackground)) : AnyShapeStyle(.regularMaterial))
                    .overlay { Capsule().strokeBorder(.primary.opacity(0.10), lineWidth: 0.7) }
                    .shadow(color: .black.opacity(0.12), radius: 9, y: 2)
            }
        }
        .frame(maxWidth: 440)
        .padding(.horizontal, 14)
        .padding(.bottom, compact ? 4 : 0)
        .background {
            GeometryReader { proxy in
                Color.clear.onChange(of: proxy.size.height + bottomInset, initial: true) { _, h in
                    measured = h + 8
                    workspace.navigation.updateInsets(height: measured, transfer: showTransfer)
                }
            }
        }
        .onChange(of: showTransfer) { _, value in
            workspace.navigation.updateInsets(height: measured, transfer: value)
        }
        .sensoryFeedback(.selection, trigger: page?.rawValue ?? current.mode.rawValue)
    }

    private var transferButton: some View {
        Button(action: transfers) {
            Group {
                if center.jobs.contains(where: { $0.state == .attention }) {
                    Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red)
                } else if let job = center.jobs.first(where: { $0.id == center.active }), job.bytes > 0 {
                    ZStack {
                        Circle().stroke(.secondary.opacity(0.2), lineWidth: 2.5)
                        Circle().trim(from: 0, to: CGFloat(center.meter.displayed(total: job.bytes)) / CGFloat(job.bytes))
                            .stroke(Color.vaultAccent, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                        Image(systemName: "arrow.up").font(.caption.bold())
                    }.frame(width: 23, height: 23)
                } else {
                    Image(systemName: "arrow.up.circle")
                }
            }.font(.title2).frame(width: 44, height: 48).contentShape(Rectangle())
        }
        .accessibilityLabel("传输中心").accessibilityValue("\(center.count) 项待送达")
        .padding(.trailing, 7)
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            if let page {
                pageBody(page).id(page)
                    .transition(still ? AnyTransition.identity : AnyTransition.opacity.combined(with: .offset(y: 10)))
            } else { Color.clear.allowsHitTesting(false) }
            bar.zIndex(1)
        }
        .animation(still ? nil : .easeOut(duration: 0.2), value: page)
        .overlay(alignment: .topTrailing) { if page == nil && state.mode != .search && showTransfer { transferButton } }
    }
}
#endif
