import SwiftUI
#if os(iOS)
import ImageIO
#endif
#if os(iOS) && !CONVAULT_SHARE
import PhotosUI
import AVFoundation
import QuickLook
#endif
import UniformTypeIdentifiers

// Select SwiftUI's property wrapper explicitly. The newer @State macro needs
// a separate plug-in process that is unavailable in restricted build environments.
typealias ViewState<Value> = SwiftUI.State<Value>

extension Color {
    static let vaultAccent = Color(red: 0.82, green: 0.30, blue: 0.07)
}

@MainActor
struct CaptureView: View {
    @StateObject private var model: CaptureModel
    private let providers: [NSItemProvider]?
    @ViewState private var loadAttempt = 0
    enum Result { case cancelled, queued, delivered(String) }
    private let finish: (Result) -> Void
    @ViewState private var showDestinations = false
    @ViewState private var choosingFiles = false
    @ViewState private var choosingMedia = false
    @ViewState private var preview: URL?
    @ViewState private var readingStatus = ""
    private var reading: Bool { !readingStatus.isEmpty }
    @ViewState private var confirmClose = false
    @ViewState private var query = ""
    @ViewState private var operation: Task<Void, Never>?

    init(server: ServerLocation, providers: [NSItemProvider]? = nil, finish: @escaping (Result) -> Void) {
        _model = StateObject(wrappedValue: CaptureModel(server: server, store: try? TransferStore.open()))
        self.providers = providers
        self.finish = finish
    }

    private var hasDraft: Bool {
        !model.files.isEmpty || !model.note.isEmpty || !model.title.isEmpty
    }

    private var canSwipeDismiss: Bool {
        #if CONVAULT_SHARE
        // The host requires an explicit completion or cancellation.
        false
        #else
        model.phase == .editing && !reading && !choosingFiles && !choosingMedia && preview == nil && !showDestinations && !hasDraft
        #endif
    }

    var body: some View {
        NavigationStack {
            Group {
                if model.phase == .loading {
                    if model.error.isEmpty {
                        ProgressView(model.status.isEmpty ? "正在准备收集内容…" : model.status)
                    } else {
                        ContentUnavailableView {
                            Label("暂时无法收集", systemImage: "tray")
                        } description: { Text(model.error) }
                        actions: { Button("重新读取") { loadAttempt += 1 } }
                    }
                } else if model.phase == .saved {
                    ContentUnavailableView {
                        Label(model.queued ? "已保存到本机" : "已存入会话",
                              systemImage: model.queued ? "tray.and.arrow.down.fill" : "checkmark.circle.fill")
                    } description: {
                        Text(model.selection?.label ?? model.title)
                        if model.queued {
                            Text(model.relayChannel == nil ? "可以离开此页。打开 Convault 的「传输中心」查看进度。" :
                                 "等待通过 iCloud Drive 交给 Mac。请在 Mac 上保持 Convault 运行，可在「传输中心」查看回执。")
                        }
                    }
                    actions: {
                        Button("完成") {
                            if model.queued { finish(.queued) }
                            else if let id = model.selection?.id { finish(.delivered(id)) }
                        }.buttonStyle(.borderedProminent)
                    }
                } else {
                    editor.safeAreaInset(edge: .bottom) { sendBar }
                }
            }
            .navigationTitle("存入 Convault")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                #if os(iOS) && !CONVAULT_SHARE
                // Provide a larger drag target than the system grabber. The
                // list, file rows and text editor keep their own gestures.
                ToolbarItem(placement: .principal) {
                    Text("存入 Convault")
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                        .frame(minHeight: 44)
                        .padding(.horizontal, 8)
                        .contentShape(Rectangle())
                        .simultaneousGesture(
                            DragGesture(minimumDistance: 14, coordinateSpace: .global)
                                .onEnded { drag in
                                    let offset = drag.translation
                                    if canSwipeDismiss && offset.height >= 72 &&
                                        offset.height > abs(offset.width) * 1.6 { close() }
                                }
                        )
                }
                #endif
                if model.phase != .saved {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(reading ? "停止读取" : model.phase == .sending ? (model.usesQueue ? "停止保存" : "暂停") : "取消") {
                            if reading || model.phase == .sending { operation?.cancel() }
                            else if model.phase == .retry || hasDraft {
                                confirmClose = true
                            } else { close() }
                        }
                        .disabled(model.phase == .sending && model.uncertain)
                    }
                }
            }
            .alert("关闭这次收集？", isPresented: $confirmClose) {
                Button("确认关闭", role: .destructive) { close() }
                Button("继续收集", role: .cancel) {}
            } message: {
                Text(model.uncertain ? "服务器可能已经保存。请先到目标会话核对，避免重复发送。" :
                     "未保存的内容和临时副本会被移除。原文件不受影响。")
            }
        }
        .tint(.vaultAccent)
        .interactiveDismissDisabled(!canSwipeDismiss)
        #if os(iOS)
        .presentationDragIndicator(canSwipeDismiss ? .visible : .hidden)
        .sensoryFeedback(.success, trigger: model.phase == .saved) { _, saved in saved }
        .sensoryFeedback(.selection, trigger: model.selection?.id) { _, id in id != nil }
        #endif
        .task(id: loadAttempt) { await model.load(sharing: providers) }
        .onDisappear { if model.phase != .saved { operation?.cancel() } }
    }

    private func close() {
        operation?.cancel()
        Task { await model.abandon() }
        finish(.cancelled)
    }

    #if !CONVAULT_SHARE
    private func read(_ status: String, source: @escaping @MainActor () async throws -> Incoming) {
        guard model.phase == .editing, !reading else { return }
        readingStatus = status
        model.error = ""
        operation = Task {
            defer { readingStatus = "" }
            do {
                let incoming = try await source()
                try Task.checkCancellation()
                model.append(incoming)
            } catch is CancellationError {
                // The user dismissed the picker or closed this draft.
            } catch let error as CocoaError where error.code == .userCancelled {
                return
            } catch {
                if !Task.isCancelled { model.error = error.localizedDescription }
            }
        }
    }
    #endif

    private var destinationButton: some View {
        Button { showDestinations = true } label: {
            HStack(spacing: 12) {
                Image(systemName: model.creating || model.selection?.isPrivate == true ? "lock.fill" : "bubble.left")
                Text(model.creating ? "新建私密会话" : model.selection?.label ?? "选择会话")
                    .multilineTextAlignment(.leading)
                Spacer()
                Image(systemName: "chevron.right").font(.caption)
            }
        }
    }

    private var editor: some View {
        List {
            Section {
                if !model.destinationsReady {
                    if model.connectionError.isEmpty {
                        HStack {
                            ProgressView()
                            Text("正在读取会话，可先添加内容").foregroundStyle(.secondary)
                        }
                    } else {
                        Text(model.connectionError).font(.footnote).foregroundStyle(.secondary)
                    }
                } else {
                    destinationButton
                }
                if model.creating { TextField("会话名称", text: $model.title) }
            } header: { Text(model.destinationsReady ? "个人空间 · \(model.account)" : "个人空间") }
            footer: {
                Text(model.server.url.absoluteString)
                if model.cachedPicker { Text("使用本机记录的会话，上传前将重新核对。") }
                if model.selection?.isPrivate == false && !model.creating {
                    Text("已有该会话访问权限的智能体也能读取这条消息。")
                }
            }
            Section {
                TextField("补充一句说明，或直接写下想法", text: $model.note, axis: .vertical)
                    .lineLimit(3...8)
                ForEach(model.files) { file in
                    HStack(spacing: 12) {
                        #if os(iOS) && !CONVAULT_SHARE
                        if file.isVideo || file.isImage {
                            Button { preview = file.url } label: { MediaTile(file: file) }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("预览\(file.isVideo ? "视频" : "图片") \(file.url.lastPathComponent)")
                        } else { Image(systemName: "doc.fill").foregroundStyle(.secondary) }
                        #elseif os(iOS)
                        MediaTile(file: file)
                        #else
                        Image(systemName: file.isVideo ? "film" : file.isImage ? "photo" : "doc.fill")
                        #endif
                        VStack(alignment: .leading, spacing: 3) {
                            Text(file.url.lastPathComponent).lineLimit(2).truncationMode(.middle)
                            if file.livePhotoStill {
                                Text("实况照片 · 仅静态图").font(.caption).foregroundStyle(.secondary)
                            }
                            Text(ByteCountFormatter.string(fromByteCount: file.bytes, countStyle: .file))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button { model.remove(file) } label: {
                            Image(systemName: "minus.circle").frame(width: 44, height: 44)
                        }
                            .accessibilityLabel("移除 \(file.url.lastPathComponent)").buttonStyle(.borderless)
                    }
                    #if os(iOS)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button(role: .destructive) { model.remove(file) } label: {
                            Label("移除", systemImage: "minus.circle")
                        }
                    }
                    #endif
                }
                #if !CONVAULT_SHARE
                if reading {
                    ProgressView(readingStatus)
                } else if model.remainingAttachments == 0 {
                    Text("已达到附件数量上限，移除后可以继续添加。").font(.footnote).foregroundStyle(.secondary)
                } else {
                    #if os(iOS)
                    Button { choosingMedia = true } label: { Label("添加照片或视频", systemImage: "photo.on.rectangle.angled") }
                    #endif
                    Button { choosingFiles = true } label: { Label("从「文件」添加", systemImage: "paperclip") }
                }
                #endif
            } header: { Text(model.files.isEmpty ? "内容" : "内容 · \(model.files.count) 个附件") }
            footer: {
                if !model.files.isEmpty {
                    let total = model.files.reduce(Int64(0)) { $0 + $1.bytes }
                    let size = ByteCountFormatter.string(fromByteCount: total, countStyle: .file)
                    Text(model.usesQueue ? "合计 \(size) · 先存本机，后台上传。" : "合计 \(size) · 本机队列不可用，直接上传时请保持此页打开。")
                } else {
                    Text(model.usesQueue ? "先存本机，联网后自动上传。不会自动派单。" : "存入会话后可在电脑端打开。不会自动派单。")
                }
            }
            if model.usesQueue, !model.files.isEmpty {
                uploadOptions
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .disabled(model.phase != .editing || reading)
        .sheet(isPresented: $showDestinations) { destinations }
        #if !CONVAULT_SHARE
        #if os(iOS)
        .quickLookPreview($preview)
        .sheet(isPresented: $choosingMedia) {
            MediaPicker(limit: model.remainingAttachments) { providers in
                choosingMedia = false
                guard !providers.isEmpty else { return }
                read("正在准备照片和视频…") {
                    try await Incoming.media(providers, maximumBytes: model.maximumBytes) { index in
                        readingStatus = "正在从相册或 iCloud 读取第 \(index)/\(providers.count) 项…"
                    }
                }
            }
        }
        #endif
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            read("正在读取文件…") { try await Incoming.picked(result.get()) }
        }
        #endif
    }

    @ViewBuilder
    private var uploadOptions: some View {
        let mac = RelayPairing.route(for: model.owner)
        if mac != nil || model.offersGoogleCloud || model.uploadRoute != .direct {
            Section {
                Picker("本次上传方式", selection: $model.uploadRoute) {
                    Label("手机直传", systemImage: "iphone").tag(CaptureModel.UploadRoute.direct)
                    if let mac {
                        Label("交给 Mac 上传", systemImage: "desktopcomputer").tag(CaptureModel.UploadRoute.mac(mac))
                    }
                    if model.offersGoogleCloud {
                        Label("Google Cloud 暂存", systemImage: "cloud").tag(CaptureModel.UploadRoute.google)
                    }
                    if (model.useGoogleCloud && !model.offersGoogleCloud) ||
                        (model.relayChannel != nil && model.relayChannel != mac) {
                        Text("已不可用，请重新选择").tag(model.uploadRoute).disabled(true)
                    }
                }
                .pickerStyle(.menu)
                .frame(minHeight: 44)
            } footer: {
                switch model.uploadRoute {
                case .direct:
                    Text("手机直接上传到当前 Convault 服务器。")
                case .mac:
                    Text("文件和说明将加密写入配对的 iCloud Drive 文件夹。Mac 收到后自动存入所选会话。")
                case .google:
                    Text("文件将分块上传到服务器指定的 Google Cloud 存储桶。Convault 取回校验后请求删除临时分块。")
                }
            }
        }
    }

    private var destinations: some View {
        NavigationStack {
            List {
                Button {
                    model.selection = nil
                    model.creating = true
                    if model.title.isEmpty { model.title = query }
                    showDestinations = false
                } label: { Label("新建私密会话", systemImage: "plus.circle") }
                ForEach(model.conversations.filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) }) { target in
                    Button {
                        model.selection = target
                        model.creating = false
                        showDestinations = false
                    } label: {
                        HStack {
                            Image(systemName: target.isPrivate ? "lock.fill" : "bubble.left").foregroundStyle(.secondary)
                            VStack(alignment: .leading) {
                                Text(target.title).foregroundStyle(.primary)
                                Text(String(target.id.suffix(8))).font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if target == model.selection { Image(systemName: "checkmark") }
                        }
                    }
                }
                if model.paging { ProgressView() }
                else if model.next != nil {
                    Button("加载更多会话") { Task { await model.more() } }
                }
                if !model.error.isEmpty { Text(model.error).foregroundStyle(.red) }
            }
            .searchable(text: $query, prompt: "搜索已加载的会话")
            .navigationTitle("选择会话")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { showDestinations = false } } }
        }
    }

    private var needsDestination: Bool {
        model.phase == .editing && !model.creating && model.selection == nil &&
            (!model.files.isEmpty || !model.note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    private var sendTitle: String {
        if model.phase == .retry { return model.uncertain ? "核对保存结果" : "重试" }
        if model.phase == .sending { return model.usesQueue ? "正在保存到本机…" : "正在存入…" }
        if !model.destinationsReady { return model.connectionError.isEmpty ? "正在读取会话…" : "重新读取会话" }
        if needsDestination { return "选择存入的会话" }
        if model.useGoogleCloud { return "存本机并传至 Google Cloud" }
        if model.relayChannel != nil { return model.creating ? "交给 Mac 新建私密会话" : "保存到本机并交给 Mac" }
        if model.usesQueue { return model.creating ? "加入队列并新建私密会话" : "保存到本机并排队上传" }
        return model.creating ? "新建并存入" : "存入会话"
    }

    private var sendBar: some View {
        VStack(spacing: 9) {
            if model.phase == .sending {
                ProgressView(value: model.progress)
                HStack {
                    Text(model.status).lineLimit(2).truncationMode(.middle)
                    Spacer()
                    if let progress = model.progress {
                        Text(progress, format: .percent.precision(.fractionLength(0))).monospacedDigit()
                    }
                }.font(.caption)
            }
            if let issue = model.attachmentIssue {
                Text(issue).font(.footnote).foregroundStyle(.red)
            } else if !model.error.isEmpty {
                Text(model.error).font(.footnote).foregroundStyle(.red).lineLimit(4)
            }
            Button {
                if !model.destinationsReady { Task { await model.load() } }
                else if needsDestination { showDestinations = true }
                else if model.usesQueue { operation = Task { await model.enqueue() } }
                else { operation = Task { await model.send() } }
            } label: {
                Text(sendTitle)
                    .fontWeight(.semibold).frame(maxWidth: .infinity).padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .disabled(reading || (model.destinationsReady
                ? model.attachmentIssue != nil || (!needsDestination && !model.canSend)
                : model.connectionError.isEmpty))
        }
        .padding().background(.regularMaterial)
    }
}

#if os(iOS)
private struct MediaTile: View {
    let file: IncomingFile
    @ViewState private var thumbnail: CGImage?

    var body: some View {
        ZStack {
            if let thumbnail {
                Image(decorative: thumbnail, scale: 1).resizable().scaledToFill()
            } else {
                Color.secondary.opacity(0.1)
                if !file.isVideo {
                    Image(systemName: file.isImage ? "photo" : "doc.fill").foregroundStyle(.secondary)
                }
            }
            if file.isVideo {
                #if CONVAULT_SHARE
                Image(systemName: "film").font(.title3).foregroundStyle(.secondary)
                #else
                Image(systemName: "play.circle.fill").font(.title2)
                    .foregroundStyle(.white, .black.opacity(0.55))
                #endif
            }
        }
        .frame(width: 48, height: 48)
        .clipShape(RoundedRectangle(cornerRadius: 9))
        .accessibilityHidden(true)
        .task(id: file.id) {
            guard thumbnail == nil else { return }
            let image = await Self.makeThumbnail(file)
            if !Task.isCancelled { thumbnail = image }
        }
    }

    // Bound decoded previews, especially in the share extension. Never load
    // the full image into a UIImage or decode a movie in the extension.
    nonisolated private static func makeThumbnail(_ file: IncomingFile) async -> CGImage? {
        if file.isImage, let source = CGImageSourceCreateWithURL(file.url as CFURL, nil) {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 144,
                kCGImageSourceShouldCacheImmediately: true
            ]
            return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        }
        #if !CONVAULT_SHARE
        if file.isVideo {
            let generator = AVAssetImageGenerator(asset: AVURLAsset(url: file.url))
            generator.maximumSize = CGSize(width: 144, height: 144)
            generator.appliesPreferredTrackTransform = true
            return try? await generator.image(at: .zero).image
        }
        #endif
        return nil
    }
}
#endif

#if os(iOS) && !CONVAULT_SHARE
// Use the system's selection-scoped access. The app only receives providers
// for selected photos and videos. Keep their selection order and current format.
struct MediaPicker: UIViewControllerRepresentable {
    let limit: Int
    var imagesOnly = false
    let selected: ([NSItemProvider]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(selected) }

    func makeUIViewController(context: Context) -> PHPickerViewController {
        var config = PHPickerConfiguration()
        config.filter = imagesOnly ? .images : .any(of: [.images, .videos])
        if !imagesOnly { config.selection = .ordered }
        config.selectionLimit = max(1, limit)
        config.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: PHPickerViewController, context: Context) {}

    final class Coordinator: NSObject, PHPickerViewControllerDelegate {
        let selected: ([NSItemProvider]) -> Void
        init(_ selected: @escaping ([NSItemProvider]) -> Void) { self.selected = selected }
        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            selected(results.map(\.itemProvider))
        }
    }
}
#endif
