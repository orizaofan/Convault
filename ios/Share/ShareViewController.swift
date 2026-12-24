import SwiftUI
import UIKit

@MainActor
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        isModalInPresentation = true
        IncomingFile.clearAbandonedCopies()
        do {
            guard let login = try CaptureAccess.read(),
                  let server = ServerLocation.mobile(login.server.absoluteString) else {
                throw DesktopAPIError.unavailable("请先在 Convault 登录，然后重新分享。")
            }
            let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
            embed(CaptureView(server: server, providers: providers) { [weak self] destination in
                switch destination {
                case .queued, .delivered: self?.extensionContext?.completeRequest(returningItems: nil)
                case .cancelled: self?.cancel()
                }
            })
        } catch {
            let message = error.localizedDescription
            embed(ContentUnavailableView {
                Label("无法存入 Convault", systemImage: "person.crop.circle.badge.exclamationmark")
            } description: { Text(message) } actions: {
                Button("关闭") { [weak self] in self?.cancel() }
            })
        }
    }

    private func embed<V: View>(_ content: V) {
        let child = UIHostingController(rootView: content)
        addChild(child)
        child.view.frame = view.bounds
        child.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(child.view)
        child.didMove(toParent: self)
    }

    private func cancel() {
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }
}
