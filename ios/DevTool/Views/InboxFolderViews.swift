import DevToolKit
import SwiftUI

/// A folder of the Inbox (§8.35) in its list: a chevron, its name, how many
/// tasks it holds, and a dot for the most urgent of them. Tap to open or close
/// it in place.
struct FolderHeaderRow: View {
    let rows: InboxFolderRows
    let open: Bool
    let onToggle: () -> Void

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 10) {
                Image(systemName: open ? "folder.fill" : "folder")
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .frame(width: 22)
                (Text(rows.folder.name).fontWeight(.semibold) + Text("  \(rows.entries.count)").foregroundStyle(.secondary))
                    .lineLimit(1)
                Spacer(minLength: 4)
                switch rows.state {
                case .needsYou: StateDot(.needsYou)
                case .unread: StateDot(.unread)
                case .working: StateDot(.working)
                case nil: EmptyView()
                }
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .rotationEffect(.degrees(open ? 90 : 0))
            }
            .frame(minHeight: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel("Folder \(rows.folder.name), \(rows.entries.count) \(rows.entries.count == 1 ? "task" : "tasks")\(stateText)")
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityAction { onToggle() }
    }

    private var stateText: String {
        switch rows.state {
        case .needsYou: ", needs you"
        case .unread: ", unread"
        case .working: ", working"
        case nil: ""
        }
    }

    /// What an open folder without rows says.
    static func emptyText(_ rows: InboxFolderRows) -> String {
        if rows.snoozed > 0 { return rows.snoozed == 1 ? "Its task is snoozed." : "Its tasks are snoozed." }
        // Tasks of a server this phone isn't paired with, or not caught up yet.
        if !rows.folder.taskIds.isEmpty { return "Its tasks aren’t on this phone." }
        return "Long-press a task to move it here."
    }
}

/// The state of a task (or a folder's most urgent one): orange needs you, blue
/// unread, pulsing green while its agent works.
struct StateDot: View {
    enum Kind { case needsYou, unread, working }
    let kind: Kind
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(_ kind: Kind) { self.kind = kind }

    var body: some View {
        switch kind {
        case .needsYou: dot(.orange).accessibilityLabel("Needs you")
        case .unread: dot(.accentColor).accessibilityLabel("Unread")
        case .working:
            Group {
                if reduceMotion {
                    dot(.green)
                } else {
                    dot(.green).phaseAnimator([1, 0.35]) { $0.opacity($1) } animation: { _ in .easeInOut(duration: 1) }
                }
            }
            .accessibilityLabel("Working")
        }
    }

    private func dot(_ color: Color) -> some View {
        Circle().fill(color).frame(width: 8, height: 8)
    }
}

/// Move to folder ▸: the folders the task can go in, the one it is in checked,
/// Remove from folder and New folder….
struct FolderMenu: View {
    @Environment(AppModel.self) private var model
    let ref: TaskRef
    let onNewFolder: () -> Void

    var body: some View {
        let current = model.folder(of: ref)
        let folders = model.foldersFor(ref)
        Menu {
            ForEach(Array(folders.enumerated()), id: \.offset) { _, item in
                let isCurrent = current?.desktopId == item.desktopId && current?.folder.id == item.folder.id
                Button {
                    guard !isCurrent else { return }
                    Task { await model.fileTask(ref, in: item.folder.id, host: item.desktopId) }
                } label: {
                    if isCurrent {
                        Label(item.folder.name, systemImage: "checkmark")
                    } else {
                        Text(item.folder.name)
                    }
                }
                .disabled(model.isOffline(item.desktopId))
            }
            if !folders.isEmpty { Divider() }
            if let current {
                Button("Remove from folder", systemImage: "folder.badge.minus") {
                    Task { await model.unfileTask(ref) }
                }
                .disabled(model.isOffline(current.desktopId))
            }
            Button("New folder…", systemImage: "folder.badge.plus", action: onNewFolder)
        } label: {
            Label("Move to folder", systemImage: "folder")
        }
        .disabled(!model.canFileNow(ref))
    }
}

/// What the folder name prompt is for.
enum FolderNaming {
    /// A new folder holding this task.
    case new(TaskRef)
    case rename(InboxFolder, host: String)
}

extension View {
    /// Asks for a folder's name (New folder…, Rename…) and does it.
    func folderNaming(_ naming: Binding<FolderNaming?>) -> some View {
        modifier(FolderNamingPrompt(naming: naming))
    }
}

private struct FolderNamingPrompt: ViewModifier {
    @Environment(AppModel.self) private var model
    @Binding var naming: FolderNaming?
    @State private var name = ""

    func body(content: Content) -> some View {
        content
            .alert(title, isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } }), presenting: naming) { naming in
                TextField("Name", text: $name)
                Button(isNew ? "Create" : "Rename") { apply(naming) }
                Button("Cancel", role: .cancel) {}
            }
            .onChange(of: naming != nil) { _, shown in
                guard shown else { return }
                if case .rename(let folder, _) = naming { name = folder.name } else { name = "" }
            }
    }

    private var isNew: Bool {
        if case .rename = naming { return false }
        return true
    }

    private var title: String { isNew ? "New folder" : "Rename folder" }

    private func apply(_ naming: FolderNaming) {
        // As on the desktop: a new folder without a name is "New folder", a blank rename changes nothing.
        let clean = NameLine.clean(name, limit: FolderUpdateParams.maxNameLength)
        Task {
            switch naming {
            case .new(let ref):
                await model.addFolder(named: clean ?? "New folder", task: ref)
            case .rename(let folder, let host):
                if let clean, clean != folder.name { await model.renameFolder(folder.id, to: clean, host: host) }
            }
        }
    }
}
