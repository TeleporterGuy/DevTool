import DevToolKit
import SwiftUI

/// One document per key on the chat screen. A second create with the same title
/// changes all cards. The viewer keeps its own copy until the user refreshes.
@Observable @MainActor
final class ArtifactDocument {
    let artifact: ChatArtifact
    private(set) var data: Data?
    private(set) var thumbnail: UIImage?
    private(set) var failed = false
    private var requested: String?
    private var restored = false

    init(_ artifact: ChatArtifact) { self.artifact = artifact }

    func load(itemID: String?, route: ChatRoute, app: AppModel, retry: Bool = false) async {
        if !restored {
            restored = true
            if let cache = app.chatCache as? FileChatCacheStore,
               let cached = cache.loadArtifact(artifact, desktopId: route.desktopId, tabId: route.tabId) {
                data = cached.html
                thumbnail = cached.image.flatMap { UIImage(data: $0) }
            }
        }
        guard let itemID else { requested = nil; return }
        guard retry || requested != itemID, let connection = app.connection(for: route.desktopId) else { return }
        requested = itemID
        failed = false
        do {
            let bytes = try await connection.chatArtifact(tabId: route.tabId, itemId: itemID,
                                                          known: data.map(ChatArtifact.digest))
            guard requested == itemID, let bytes else { return }
            data = bytes
            thumbnail = nil
            save(route: route, app: app)
        } catch {
            if requested == itemID { failed = true }
        }
    }

    func setThumbnail(_ image: UIImage, for html: Data, route: ChatRoute, app: AppModel) {
        guard data == html else { return }
        thumbnail = image
        save(route: route, app: app)
    }

    private func save(route: ChatRoute, app: AppModel) {
        guard let cache = app.chatCache as? FileChatCacheStore, let data,
              app.tab(desktopId: route.desktopId, tabId: route.tabId) != nil else { return }
        let snapshot = CachedArtifact(html: data, image: thumbnail?.jpegData(compressionQuality: 0.82))
        cache.saveArtifact(snapshot, for: artifact, desktopId: route.desktopId, tabId: route.tabId)
    }
}

struct ArtifactCard: View {
    @Environment(AppModel.self) private var app
    let document: ArtifactDocument
    let route: ChatRoute
    let itemID: String?
    let open: () -> Void
    @State private var skipped: Data?

    var body: some View {
        VStack(spacing: 0) {
            Button(action: open) {
                VStack(spacing: 0) {
                    preview.frame(maxWidth: .infinity).frame(height: 182).clipped()
                    Divider()
                    HStack {
                        Image(systemName: "rectangle.on.rectangle")
                        Text(document.artifact.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                        Spacer()
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                    }
                    .padding(12)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(document.data == nil)
            if document.failed, let itemID {
                Button("Couldn't update preview · Retry") {
                    Task { await document.load(itemID: itemID, route: route, app: app, retry: true) }
                }.font(.footnote).padding(.bottom, 10)
            }
        }
        .background(Color(uiColor: .secondarySystemGroupedBackground))
        .clipShape(.rect(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).stroke(.quaternary) }
        .task(id: itemID) { await document.load(itemID: itemID, route: route, app: app) }
    }

    @ViewBuilder private var preview: some View {
        if let thumbnail = document.thumbnail {
            Color.clear.overlay(alignment: .top) {
                Image(uiImage: thumbnail).resizable().scaledToFill().accessibilityHidden(true)
            }
        } else if let html = document.data, skipped != html {
            // Only mount WebKit while capturing. Use a tall viewport for designs
            // that size themselves relative to the screen, then crop the top.
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(uiColor: .secondarySystemGroupedBackground))
                .background(alignment: .top) {
                    ArtifactWebView(html: html, snapshot: { image in
                        if let image { document.setThumbnail(image, for: html, route: route, app: app) }
                        else { skipped = html }
                    })
                    .frame(height: 640).allowsHitTesting(false).accessibilityHidden(true)
                    .id(html)
                    .task {
                        try? await Task.sleep(for: .seconds(8))
                        if !Task.isCancelled { skipped = html }
                    }
                }
        } else if document.data != nil {
            Label("Open artifact", systemImage: "doc.richtext")
        } else if itemID == nil || document.failed {
            Label("Preview unavailable", systemImage: "doc").foregroundStyle(.secondary)
        } else {
            ProgressView()
        }
    }
}

struct ArtifactChips: View {
    @Binding var choices: [ArtifactChoice]
    var source: String?

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack {
                ForEach(choices.filter { source == nil || $0.artifact.id == source }) { choice in
                    Button { choices.removeAll { $0.id == choice.id } } label: {
                        HStack(spacing: 6) {
                            Text(choice.group.isEmpty ? choice.label : "\(choice.group) · \(choice.label)")
                            Image(systemName: "xmark.circle.fill")
                        }
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 12).padding(.vertical, 9)
                        .background(.tint.opacity(0.12), in: Capsule())
                    }
                    .accessibilityLabel("Remove \(choice.label) from \(choice.artifact.title)")
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct ArtifactViewer: View {
    let document: ArtifactDocument
    @Binding var choices: [ArtifactChoice]
    let close: () -> Void
    @State private var displayed: Data?
    @State private var failed = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(document.artifact.title).font(.headline).lineLimit(1)
                Spacer()
                Button("Done", action: close)
            }.padding()
            Divider()
            if let latest = document.data {
                let current = displayed ?? latest
                if current != latest {
                    HStack {
                        Text("New version available")
                        Spacer()
                        Button("Refresh") { failed = false; displayed = latest }
                    }
                    .font(.subheadline).padding().background(.tint.opacity(0.1))
                }
                if failed {
                    VStack {
                        Text("Preview interrupted")
                        Button("Reload") { failed = false }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ArtifactWebView(html: current, failed: { failed = true }, select: { label, group in
                        guard let choice = ArtifactChoice(artifact: document.artifact, group: group, label: label) else { return }
                        choices.removeAll { $0.id == choice.id }
                        choices = Array(choices.suffix(19)) + [choice]
                    })
                    .id(current)
                    .onAppear { displayed = current }
                }
            }
            if choices.contains(where: { $0.artifact == document.artifact }) {
                Divider()
                VStack {
                    ArtifactChips(choices: $choices, source: document.artifact.id)
                    Button(action: close) {
                        Text("Continue in chat").frame(maxWidth: .infinity)
                    }.buttonStyle(.borderedProminent)
                }.padding(12)
            }
        }
        .background(.background)
    }
}
