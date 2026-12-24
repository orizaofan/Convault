#if os(iOS)
import SwiftUI
import ImageIO
import UniformTypeIdentifiers

@MainActor
struct PhoneSettingsBar: View {
    @ObservedObject var workspace: Workspace
    @Environment(\.accessibilityReduceTransparency) private var opaque
    private var state: PhoneNavigation.State { workspace.phone }

    @ViewBuilder private func control(_ icon: String, _ label: String, _ action: PhoneNavigation.SettingsAction) -> some View {
        let page = state.settingsPage
        let button = Button {
            workspace.navigation.settings(action, page: page)
        } label: {
            Image(systemName: icon).font(.body.weight(.medium)).frame(width: 44, height: 44)
        }.buttonStyle(.plain).accessibilityLabel(label).contentShape(Circle())
        if #available(iOS 26, *), !opaque {
            button.glassEffect(.regular.interactive(), in: Circle())
        } else {
            button.background(Color(uiColor: .secondarySystemGroupedBackground), in: Circle())
        }
    }

    var body: some View {
        let page = state.settingsPage
        let ticket = state.avatarTicket
        HStack(spacing: 8) {
            control("chevron.backward", "返回", .back)
            Group {
                if page == "index" {
                    Text(state.settingsTitle)
                } else {
                    Button {
                        workspace.navigation.settings(.directory, page: page)
                    } label: {
                        HStack(spacing: 6) {
                            Text(state.settingsTitle)
                            Image(systemName: "chevron.down").font(.subheadline.bold()).foregroundStyle(.secondary)
                        }.frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).accessibilityHint("打开全部设置")
                }
            }
            .font(.headline).multilineTextAlignment(.center)
            .accessibilityAddTraits(.isHeader).frame(maxWidth: .infinity)
            control("questionmark.circle", "帮助文档", .help)
        }
        .disabled(state.settingsBlocked || ticket != nil)
        .padding(.horizontal, 12).padding(.vertical, 2)
        .background(state.canvas.ignoresSafeArea(.container, edges: .top))
        .environment(\.colorScheme, state.dark ? .dark : .light)
        .accessibilityAction(.escape) { workspace.navigation.settings(.back, page: page) }
        .sensoryFeedback(.selection, trigger: page)
        .sheet(isPresented: Binding(get: { workspace.phone.avatarTicket != nil }, set: { visible in
            if !visible, let ticket { workspace.navigation.finishAvatar(ticket, jpeg: nil) }
        })) {
            if let ticket {
                PhoneAvatarEditor { data in workspace.navigation.finishAvatar(ticket, jpeg: data) }
                    .id(ticket)
                    .presentationBackground(Color(uiColor: .systemBackground))
                    .presentationDragIndicator(.visible)
            }
        }
    }
}

private struct PhoneAvatarEditor: View {
    let finish: (Data?) -> Void
    @ViewState private var image: CGImage?
    @ViewState private var loading = false
    @ViewState private var failed = false
    @ViewState private var job: Progress?
    @ViewState private var attempt = UUID()

    var body: some View {
        Group {
            if let image {
                AvatarCropView(image: image, chooseAgain: { self.image = nil }, finish: finish)
            } else if loading {
                VStack(spacing: 24) {
                    ProgressView("正在读取照片…")
                    Button("取消") { finish(nil) }
                }
            } else if failed {
                ContentUnavailableView {
                    Label("无法读取这张照片", systemImage: "photo.badge.exclamationmark")
                } description: {
                    Text("如果原图在 iCloud 中，请检查网络后重试。")
                } actions: {
                    Button("重新选择") { failed = false }
                    Button("取消") { finish(nil) }
                }
            } else {
                MediaPicker(limit: 1, imagesOnly: true) { providers in
                    guard let provider = providers.first else { finish(nil); return }
                    load(provider)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground).ignoresSafeArea())
        .onDisappear { attempt = UUID(); job?.cancel() }
    }

    private func load(_ provider: NSItemProvider) {
        loading = true
        let token = UUID()
        attempt = token
        // The provider file expires at the end of this callback. Keep only
        // a bounded, correctly oriented thumbnail, never the original asset.
        job = provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 1536]
            let thumbnail = url.flatMap { CGImageSourceCreateWithURL($0 as CFURL, nil) }
                .flatMap { CGImageSourceCreateThumbnailAtIndex($0, 0, options as CFDictionary) }
            DispatchQueue.main.async {
                guard attempt == token else { return }
                job = nil
                image = thumbnail
                failed = thumbnail == nil
                loading = false
            }
        }
    }
}

private struct AvatarCropView: View {
    let image: CGImage
    let chooseAgain: () -> Void
    let finish: (Data?) -> Void
    @ViewState private var zoom: CGFloat = 1
    @ViewState private var offset: CGSize = .zero
    @ViewState private var failed = false
    @GestureState private var drag: CGSize = .zero
    @GestureState private var pinch: CGFloat = 1

    // Normalized offsets in viewport widths survive rotation. Preview and
    // export use the same source rectangle, even at the image edges.
    private func crop(_ scale: CGFloat, _ shift: CGSize) -> CGRect {
        let width = CGFloat(image.width), height = CGFloat(image.height)
        let side = max(1, (min(width, height) / scale).rounded(.down))
        let x = min(width - side, max(0, (width - side) / 2 - shift.width * side))
        let y = min(height - side, max(0, (height - side) / 2 - shift.height * side))
        return CGRect(x: x.rounded(), y: y.rounded(), width: side, height: side)
    }

    private func bounded(_ scale: CGFloat, _ shift: CGSize) -> CGSize {
        let rect = crop(scale, shift)
        return CGSize(width: (CGFloat(image.width) / 2 - rect.midX) / rect.width,
                      height: (CGFloat(image.height) / 2 - rect.midY) / rect.height)
    }

    private func nudge(_ x: CGFloat, _ y: CGFloat) {
        offset = bounded(zoom, CGSize(width: offset.width + x, height: offset.height + y))
    }

    private func save() {
        guard let cropped = image.cropping(to: crop(zoom, offset)) else { failed = true; return }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let size = CGSize(width: 512, height: 512)
        let data = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.88) { ctx in
            let rect = CGRect(origin: .zero, size: size)
            UIColor.white.setFill()
            ctx.fill(rect)
            UIImage(cgImage: cropped).draw(in: rect)
        }
        finish(data)
    }

    private func preview(_ side: CGFloat) -> some View {
        let scale = min(3, max(1, zoom * pinch))
        let moved = CGSize(width: offset.width + drag.width / side, height: offset.height + drag.height / side)
        let rect = crop(scale, moved)
        let ratio = side / rect.width
        return Image(decorative: image, scale: 1)
            .resizable()
            .frame(width: CGFloat(image.width) * ratio, height: CGFloat(image.height) * ratio)
            .offset(x: -rect.minX * ratio, y: -rect.minY * ratio)
            .frame(width: side, height: side, alignment: .topLeading)
            .background(.white).clipShape(Circle()).contentShape(Circle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("头像预览")
            .accessibilityValue("缩放至百分之\(Int(zoom * 100))")
            .accessibilityAction(named: "向左移动") { nudge(-0.08, 0) }
            .accessibilityAction(named: "向右移动") { nudge(0.08, 0) }
            .accessibilityAction(named: "向上移动") { nudge(0, -0.08) }
            .accessibilityAction(named: "向下移动") { nudge(0, 0.08) }
            .gesture(DragGesture().updating($drag) { value, drag, _ in drag = value.translation }
                .onEnded { value in
                    offset = bounded(zoom, CGSize(width: offset.width + value.translation.width / side,
                                                  height: offset.height + value.translation.height / side))
                })
            .simultaneousGesture(MagnifyGesture().updating($pinch) { value, pinch, _ in pinch = value.magnification }
                .onEnded { value in
                    zoom = min(3, max(1, zoom * value.magnification))
                    offset = bounded(zoom, offset)
                })
    }

    var body: some View {
        NavigationStack {
            GeometryReader { size in
                ScrollView {
                    VStack(spacing: 18) {
                        preview(max(1, min(320, size.size.width - 64, size.size.height * 0.53)))
                        Text("拖动或双指缩放，调整头像").font(.subheadline).foregroundStyle(.secondary)
                        HStack(spacing: 4) {
                            Button { zoom = max(1, zoom - 0.25) } label: {
                                Image(systemName: "minus.magnifyingglass").frame(width: 44, height: 44)
                            }.accessibilityLabel("缩小").disabled(zoom <= 1)
                            Slider(value: $zoom, in: 1...3).accessibilityLabel("缩放头像")
                                .onChange(of: zoom) { _, value in offset = bounded(value, offset) }
                            Button { zoom = min(3, zoom + 0.25) } label: {
                                Image(systemName: "plus.magnifyingglass").frame(width: 44, height: 44)
                            }.accessibilityLabel("放大").disabled(zoom >= 3)
                        }
                        HStack(spacing: 12) {
                            Button(action: chooseAgain) {
                                Text("重新选择").frame(maxWidth: .infinity)
                            }
                            Button {
                                zoom = 1
                                offset = .zero
                            } label: {
                                Text("居中").frame(maxWidth: .infinity)
                            }
                        }
                        .buttonStyle(.bordered).controlSize(.large)
                        .buttonBorderShape(.capsule)
                        if failed { Text("照片处理失败，请重新选择。").foregroundStyle(.red) }
                        Button(action: save) {
                            Text("使用头像").font(.headline).frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                        .buttonBorderShape(.capsule).tint(Color(red: 0.61, green: 0.25, blue: 0.04))
                        Text("确认后仅上传裁剪好的头像。").font(.footnote).foregroundStyle(.secondary)
                    }.padding(24).frame(maxWidth: 460).frame(maxWidth: .infinity)
                }
            }
            .background(Color(uiColor: .systemBackground).ignoresSafeArea())
            .navigationTitle("调整头像").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { finish(nil) } } }
        }
    }
}
#endif
