import DevToolKit
import SwiftUI

/// Every task of every paired desktop in the desktop inbox's groups (§8.3):
/// Needs you, the folders made by hand (§8.35), then Ready; Working and
/// Snoozed folded into one-line summaries. The toolbar switches to cards by
/// project. A filed task stays in its folder in every state but Snoozed.
/// Above them, Apps: stream app runs that are running or crashed (§8.19);
/// above everything, a tile per Claude account's plan limits (§4.4 `limits`).
struct InboxView: View {
    @Environment(AppModel.self) private var model
    @Binding var selection: TaskRef?
    /// A row's long-press Open project (its queue lives there).
    var onOpenProject: (ProjectRef) -> Void = { _ in }
    @State private var showWorking = false
    @State private var showSnoozed = false
    /// The row whose Snooze swipe is asking for a preset.
    @State private var snoozing: InboxEntry?
    @AppStorage(InboxSettings.groupedKey) private var grouped = false
    /// Settings → One line per task.
    @AppStorage(InboxSettings.oneLineKey) private var oneLine = false
    /// Folders opened or closed on this phone, by host and folder.
    @State private var folderOpen = InboxSettings.folderOpen
    /// The folder being named: a new one, or a rename.
    @State private var naming: FolderNaming?
    /// The task whose New title sheet is up (§8.36).
    @State private var titling: TaskRef?
    @State private var newTask: NewTaskTarget?
    @State private var closing: CloseTaskRequest?
    /// The app run whose logs are pushed (§8.19).
    @State private var logs: StreamLogsTarget?
    @State private var showTokens = false
    /// The project a Token usage row asked for, opened once the sheet is gone.
    @State private var openAfterTokens: ProjectRef?
    /// Parents whose started tasks were shown or hidden by hand (§8.26).
    @State private var expandedChoice: [String: Bool] = [:]
    /// The secret prompt whose value is being typed (§8.32).
    @State private var enteringSecret: SecretPrompt?

    var body: some View {
        // Wait times and snooze expiry are worked out against the clock; the
        // desktop's inbox ticks every 15 s for the same reason.
        TimelineView(.periodic(from: .now, by: 15)) { context in
            list(now: context.date)
        }
        .navigationTitle("Inbox")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    withAnimation { grouped.toggle() }
                } label: {
                    Label(grouped ? "Show as list" : "Group by project",
                          systemImage: grouped ? "list.bullet" : "rectangle.stack")
                }
            }
            if model.desktops.contains(where: { model.supports(DesktopFeature.tokensUsage, on: $0.id) }) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Token usage", systemImage: "chart.bar.xaxis") { showTokens = true }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                NewTaskToolbarButton(desktopIds: model.desktops.map(\.id), newTask: $newTask)
            }
        }
        .sheet(item: $newTask) { target in
            NewTaskSheet(target: target)
        }
        .sheet(item: $enteringSecret) { prompt in
            SecretValueSheet(prompt: prompt)
        }
        .sheet(item: $titling) { TaskTitleSheet(ref: $0) }
        .folderNaming($naming)
        .sheet(isPresented: $showTokens, onDismiss: {
            if let ref = openAfterTokens {
                openAfterTokens = nil
                onOpenProject(ref)
            }
        }) {
            NavigationStack {
                TokenUsageView { openAfterTokens = $0 }
            }
        }
        .navigationDestination(item: $logs) { target in
            StreamLogsView(target: target)
        }
        .closeTaskFlow($closing) { closed in
            if selection == TaskRef(desktopId: closed.desktopId, taskId: closed.taskId) { selection = nil }
        }
        #if DEBUG
        .task { await demoClose() }
        .task {
            guard LaunchOptions.current.demoRoute == .tokenUsage else { return }
            try? await Task.sleep(for: .seconds(1))
            showTokens = true
        }
        .task {
            guard LaunchOptions.current.demoRoute == .title else { return }
            try? await Task.sleep(for: .seconds(1))
            titling = TaskRef(desktopId: AppModel.mockOnlineId, taskId: LaunchOptions.current.demoTask ?? "t-auth")
        }
        #endif
        .confirmationDialog(
            snoozing.map { "Snooze “\($0.task.name)”" } ?? "",
            isPresented: Binding(get: { snoozing != nil }, set: { if !$0 { snoozing = nil } }),
            titleVisibility: .visible,
            presenting: snoozing
        ) { entry in
            ForEach(SnoozePreset.presets(now: Date())) { preset in
                Button(preset.menuTitle) { triage(preset.action, entry) }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func list(now: Date) -> some View {
        let (partition, folders) = model.inboxPartition(now: now).filing(into: model.inboxFolders(), now: now)
        let apps = model.inboxApps()
        let moves = model.projectMoves()
        let secrets = model.secretPrompts()
        return List(selection: $selection) {
            DesktopBanners(desktops: model.desktops)
            limitsSection(now: now)
            if partition.isEmpty && folders.isEmpty && apps.isEmpty && moves.isEmpty && secrets.isEmpty {
                emptyState
            }
            secretsSection(secrets)
            movesSection(moves)
            appsSection(apps, now: now)
            if grouped {
                foldersSection(folders, now: now)
                byProject(partition, now: now)
            } else {
                needsYou(partition, now: now)
                foldersSection(folders, now: now)
                ready(partition, now: now)
            }
            drafts(partition, now: now)
            folded(partition, now: now)
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .refreshable {
            await model.refresh(model.desktops.map(\.id))
        }
    }

    @ViewBuilder
    private func needsYou(_ partition: InboxPartition, now: Date) -> some View {
        if !partition.needsYou.isEmpty {
            Section {
                ForEach(nested(partition.needsYou, now: now)) { row($0.entry, group: $0.depth == 0 ? .needsYou : $0.entry.task.inboxGroup(now: now), now: now, depth: $0.depth) }
            } header: {
                GroupHeader(title: "Needs you", count: partition.needsYou.count, tint: .orange)
            }
        }
    }

    /// The folders, each opening in place to its tasks in the order they were
    /// filed, whatever state they are in.
    @ViewBuilder
    private func foldersSection(_ folders: [InboxFolderRows], now: Date) -> some View {
        if !folders.isEmpty {
            Section {
                ForEach(folders) { rows in
                    let open = isOpen(rows)
                    FolderHeaderRow(rows: rows, open: open) {
                        withAnimation { folderOpen[rows.id] = !open }
                        InboxSettings.folderOpen = folderOpen
                    }
                    .opacity(model.isOffline(rows.desktopId) ? 0.5 : 1)
                    .contextMenu {
                        Button("Rename folder…", systemImage: "pencil") { naming = .rename(rows.folder, host: rows.desktopId) }
                            .disabled(model.isOffline(rows.desktopId))
                        Button("Remove folder, keep tasks", systemImage: "folder.badge.minus", role: .destructive) {
                            Task { await model.removeFolder(rows.folder.id, host: rows.desktopId) }
                        }
                        .disabled(model.isOffline(rows.desktopId))
                    }
                    if open {
                        if rows.entries.isEmpty {
                            Text(FolderHeaderRow.emptyText(rows))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .padding(.leading, 32)
                        }
                        ForEach(nested(rows.entries, now: now)) { item in
                            row(item.entry, group: item.depth == 0 && item.entry.bubbledFrom != nil ? .needsYou : item.entry.task.inboxGroup(now: now),
                                now: now, depth: item.depth, inFolder: true)
                        }
                    }
                }
            }
        }
    }

    /// As toggled on this phone, else as the desktop has it.
    private func isOpen(_ rows: InboxFolderRows) -> Bool {
        folderOpen[rows.id] ?? !rows.folder.collapsed
    }

    @ViewBuilder
    private func ready(_ partition: InboxPartition, now: Date) -> some View {
        if !partition.ready.isEmpty {
            Section {
                ForEach(nested(partition.ready, now: now)) { row($0.entry, group: $0.entry.task.inboxGroup(now: now), now: now, depth: $0.depth) }
            } header: {
                GroupHeader(title: "Ready", count: partition.ready.count, tint: .primary)
            }
        }
    }

    /// Drafts an agent proposed (§8.31), newest first: open one to review its prompt and start it.
    @ViewBuilder
    private func drafts(_ partition: InboxPartition, now: Date) -> some View {
        if !partition.drafts.isEmpty {
            Section {
                ForEach(partition.drafts) { row($0, group: .draft, now: now) }
            } header: {
                GroupHeader(title: "Drafts", count: partition.drafts.count, tint: .secondary)
            }
        }
    }

    /// One card per project (per desktop): Needs you and Ready tasks, the stream as a label on each row.
    @ViewBuilder
    private func byProject(_ partition: InboxPartition, now: Date) -> some View {
        let groups = partition.byProject
        ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
            Section {
                ProjectCardHeader(
                    group: group,
                    desktopName: model.desktops.count > 1 ? model.desktop(group.desktopId)?.name : nil,
                    isServer: model.isServer(group.desktopId),
                    now: now
                )
                ForEach(nested(group.entries, now: now)) { item in
                    row(item.entry, group: item.depth == 0 && item.entry.bubbledFrom != nil ? .needsYou : item.entry.task.inboxGroup(now: now), now: now, inProject: true, depth: item.depth)
                }
            } header: {
                if index == 0 {
                    Text(byProjectCaption(partition))
                        .font(.subheadline)
                        .foregroundStyle(Color(.secondaryLabel))
                        .textCase(nil)
                }
            }
        }
    }

    /// Claude and Codex plan limits, one tile per account (§4.4 `limits`, `codexLimits`); nothing
    /// when no desktop sends them.
    @ViewBuilder
    private func limitsSection(now: Date) -> some View {
        let limits = model.planLimits()
        if !limits.isEmpty {
            Section {
                PlanLimitTiles(limits: limits, now: now)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
        }
    }

    /// Secrets (§8.32): open secret prompts of the hosts that take answers
    /// from the phone, oldest first. An approval is answered in its row; a
    /// value opens a masked field.
    @ViewBuilder
    private func secretsSection(_ prompts: [SecretPrompt]) -> some View {
        if !prompts.isEmpty {
            Section {
                ForEach(prompts) { prompt in
                    SecretPromptRow(prompt: prompt) { enteringSecret = $0 }
                        .tag(prompt.taskRef)
                }
            } header: {
                GroupHeader(title: "Secrets", count: prompts.count, tint: .orange)
            }
        }
    }

    /// Moves (§8.30): the project moves the desktops drive, as the desktop
    /// Inbox's Moves group lists them. Status only: Resume, Cancel and
    /// Dismiss are on the desktop.
    @ViewBuilder
    private func movesSection(_ moves: [InboxMove]) -> some View {
        if !moves.isEmpty {
            Section {
                ForEach(moves) { move in
                    InboxMoveRow(move: move, onOpen: onOpenProject)
                }
            } header: {
                GroupHeader(title: "Moves", count: moves.count,
                            tint: moves.contains(where: \.needsLook) ? (moves.contains { $0.state == "failed" } ? .red : .orange) : .primary)
            }
        }
    }

    /// Apps (§8.19): every stream whose app is running or crashed, crashes
    /// first. Tap for its logs; Restart and Stop (Run for a crash) trail.
    @ViewBuilder
    private func appsSection(_ apps: [InboxAppRun], now: Date) -> some View {
        if !apps.isEmpty {
            Section {
                ForEach(apps) { appRow($0, now: now) }
            } header: {
                GroupHeader(title: "Apps", count: apps.count, tint: apps.contains(where: \.run.crashed) ? .red : .primary)
            }
        }
    }

    private func appRow(_ app: InboxAppRun, now: Date) -> some View {
        let commandId = app.commandRun.commandId
        let target = StreamLogsTarget(desktopId: app.desktopId, projectId: app.project.id, streamId: app.stream.id, commandId: commandId)
        let offline = model.isOffline(app.desktopId)
        let idle = !offline && model.pendingRun(streamId: app.stream.id, commandId: commandId, desktopId: app.desktopId) == nil
        let defined = app.stream.runCommand(commandId) != nil
        let canRun = defined && idle
        let running = app.run.isRunning
        func control(_ action: StreamRunParams.Action) {
            // Run again where it ran: a crash in a task's worktree reruns there.
            let taskId = action == .stop ? nil : app.project.runTask(app.run, in: app.stream)?.id
            Task {
                await model.controlRun(action, projectId: app.project.id, streamId: app.stream.id, commandId: commandId,
                                       desktopId: app.desktopId, taskId: taskId)
            }
        }
        return InboxAppRow(
            app: app,
            target: target,
            desktopName: model.desktops.count > 1 ? model.desktop(app.desktopId)?.name : nil,
            isServer: model.isServer(app.desktopId),
            now: now
        ) { logs = target }
        .opacity(offline ? 0.55 : 1)
        .swipeActions(edge: .trailing) {
            if running && idle {
                Button { control(.stop) } label: { Label("Stop", systemImage: "stop.fill") }
                    .tint(.red)
                if defined {
                    Button { control(.restart) } label: { Label("Restart", systemImage: "arrow.clockwise") }
                        .tint(.blue)
                }
            } else if canRun {
                Button { control(.start) } label: { Label("Run", systemImage: "play.fill") }
                    .tint(.green)
            }
        }
        .contextMenu {
            Button("Logs", systemImage: "text.alignleft") { logs = target }
            if running {
                if defined { Button("Restart", systemImage: "arrow.clockwise") { control(.restart) }.disabled(!canRun) }
                Button("Stop", systemImage: "stop.fill") { control(.stop) }.disabled(!idle)
            } else if defined {
                Button("Run", systemImage: "play.fill") { control(.start) }.disabled(!canRun)
            }
            Button {
                onOpenProject(ProjectRef(desktopId: app.desktopId, projectId: app.project.id))
            } label: {
                Label("Open \(app.project.name)", systemImage: "folder")
            }
        }
    }

    /// "By project · 2 need you".
    private func byProjectCaption(_ partition: InboxPartition) -> String {
        let count = partition.needsYou.count
        return count == 0 ? "By project" : "By project · \(count) need\(count == 1 ? "s" : "") you"
    }

    /// Working and Snoozed: a row each with a one-line summary,
    /// opening in place.
    @ViewBuilder
    private func folded(_ partition: InboxPartition, now: Date) -> some View {
        if !partition.working.isEmpty || !partition.snoozed.isEmpty {
            Section {
                if !partition.working.isEmpty {
                    FoldedGroupRow(kind: .working, entries: partition.working, expanded: $showWorking)
                    if showWorking {
                        ForEach(nested(partition.working, now: now)) { row($0.entry, group: $0.depth == 0 ? .working : $0.entry.task.inboxGroup(now: now), now: now, depth: $0.depth) }
                    }
                }
                if !partition.snoozed.isEmpty {
                    FoldedGroupRow(kind: .snoozed, entries: partition.snoozed, expanded: $showSnoozed)
                    if showSnoozed {
                        ForEach(nested(partition.snoozed, now: now)) { row($0.entry, group: $0.depth == 0 ? .snoozed : $0.entry.task.inboxGroup(now: now), now: now, depth: $0.depth) }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        if model.desktops.contains(where: { model.inboxes[$0.id] == nil && !model.isOffline($0.id) }) {
            HStack(spacing: 10) {
                ProgressView()
                Text("Connecting…")
                    .foregroundStyle(.secondary)
            }
        } else {
            ContentUnavailableView("Nothing in the inbox", systemImage: "tray", description: Text("Tasks from your desktops show up here."))
                .listRowBackground(Color.clear)
        }
    }

    /// A task row: selects the task. Swipe right to mark it read or unread,
    /// left to close, snooze or remove it (the desktop Inbox row's ✓, Snooze
    /// and ✕); long-press for the rest.
    /// The rows with each open parent's started tasks after it (§8.26).
    private func nested(_ entries: [InboxEntry], now: Date) -> [NestedInboxRow] {
        var out: [NestedInboxRow] = []
        func add(_ entry: InboxEntry, _ depth: Int) {
            out.append(NestedInboxRow(entry: entry, depth: depth))
            guard isExpanded(entry, now: now) else { return }
            for child in entry.children { add(child, depth + 1) }
        }
        for entry in entries { add(entry, 0) }
        return out
    }

    /// As toggled, else open while a task under it needs you or is the open one.
    private func isExpanded(_ entry: InboxEntry, now: Date) -> Bool {
        guard !entry.children.isEmpty else { return false }
        if let choice = expandedChoice[entry.id] { return choice }
        return entry.descendants.contains {
            $0.task.inboxGroup(now: now) == .needsYou || selection == TaskRef(desktopId: $0.desktopId, taskId: $0.task.id)
        }
    }

    private func row(_ entry: InboxEntry, group: InboxGroup, now: Date, inProject: Bool = false, depth: Int = 0, inFolder: Bool = false) -> some View {
        let ref = TaskRef(desktopId: entry.desktopId, taskId: entry.task.id)
        let offline = model.isOffline(entry.desktopId)
        let canTriage = model.supports(DesktopFeature.taskTriage, on: entry.desktopId) && !offline
        let canClose = model.supports(DesktopFeature.taskClose, on: entry.desktopId) && !offline
        // Remove asks the desktop to discard a worktree, which an older one can't.
        let canRemove = model.supports(DesktopFeature.taskCloseChoice, on: entry.desktopId) && !offline
        let unread = entry.task.unread
        let expanded = isExpanded(entry, now: now)
        return InboxRow(
            entry: entry,
            group: group,
            inProject: inProject || depth > 0,
            depth: depth,
            expanded: expanded,
            onToggleChildren: entry.children.isEmpty ? nil : {
                withAnimation { expandedChoice[entry.id] = !expanded }
            },
            oneLine: oneLine,
            now: now
        )
        .padding(.leading, inFolder ? 14 : 0)
        .tag(ref)
        // The agent has the ball: nothing for you to do yet, so the row recedes.
        .opacity(offline || group == .working ? 0.5 : 1)
        .swipeActions(edge: .leading) {
            if canTriage {
                Button {
                    triage(unread ? .read : .unread, entry)
                } label: {
                    Label(unread ? "Read" : "Unread", systemImage: unread ? "envelope.open" : "envelope.badge")
                }
                .tint(.blue)
            }
        }
        .swipeActions(edge: .trailing) {
            if canClose {
                Button {
                    closing = CloseTaskRequest(desktopId: entry.desktopId, task: entry.task)
                } label: {
                    Label("Close", systemImage: "checkmark")
                }
                .tint(.green)
            }
            if canTriage && group != .draft {
                if group == .snoozed {
                    Button {
                        triage(.unsnooze, entry)
                    } label: {
                        Label("Unsnooze", systemImage: "bell")
                    }
                    .tint(.indigo)
                } else {
                    Button {
                        snoozing = entry
                    } label: {
                        Label("Snooze", systemImage: "clock")
                    }
                    .tint(.indigo)
                }
            }
            if canRemove {
                Button {
                    closing = CloseTaskRequest(desktopId: entry.desktopId, task: entry.task, remove: true)
                } label: {
                    Label("Remove", systemImage: "xmark")
                }
                .tint(.red)
            }
        }
        .contextMenu {
            Button {
                onOpenProject(ProjectRef(desktopId: entry.desktopId, projectId: entry.project.id))
            } label: {
                Label("Open \(entry.project.name)", systemImage: "square.stack")
            }
            if model.supports(DesktopFeature.taskTitles, on: entry.desktopId) {
                Button("New title…", systemImage: "character.cursor.ibeam") { titling = ref }
                    .disabled(offline)
            }
            // A task under the one that started it stays there, whatever folder names it.
            if depth == 0, model.canFile(ref) {
                FolderMenu(ref: ref) { naming = .new(ref) }
            }
            if model.supports(DesktopFeature.taskTriage, on: entry.desktopId) {
                TriageMenuItems(ref: ref, task: entry.task, now: now)
                    .disabled(offline)
            }
            if model.supports(DesktopFeature.taskClose, on: entry.desktopId) {
                Button(role: .destructive) {
                    closing = CloseTaskRequest(desktopId: entry.desktopId, task: entry.task)
                } label: {
                    Label("Close task", systemImage: "checkmark.circle")
                }
                .disabled(offline)
            }
            if model.supports(DesktopFeature.taskCloseChoice, on: entry.desktopId) {
                Button(role: .destructive) {
                    closing = CloseTaskRequest(desktopId: entry.desktopId, task: entry.task, remove: true)
                } label: {
                    Label("Remove task", systemImage: "xmark.circle")
                }
                .disabled(offline)
            }
            if model.supports(DesktopFeature.pin, on: entry.desktopId) {
                let pin = InboxPin.task(entry.task, in: entry.project)
                let pinned = model.inboxes[entry.desktopId]?.isPinned(pin) ?? false
                Button {
                    Task { await model.setPin(pin, pinned: !pinned, desktopId: entry.desktopId) }
                } label: {
                    Label(pinned ? "Unpin task" : "Pin task", systemImage: pinned ? "pin.slash" : "pin")
                }
                .disabled(offline)
            }
        } preview: {
            InboxRowCard(
                entry: entry, group: group,
                desktopName: model.desktops.count > 1 ? model.desktop(entry.desktopId)?.name : nil,
                isServer: model.isServer(entry.desktopId),
                folderName: model.folder(of: ref)?.folder.name,
                now: now
            )
        }
    }

    #if DEBUG
    /// `-demoInboxClose <taskId>`: swipes that row's Close (Remove with `-demoInboxRemove`) once it shows.
    private func demoClose() async {
        guard let taskId = LaunchOptions.current.demoInboxClose else { return }
        for _ in 0..<50 {
            for (desktopId, inbox) in model.inboxes {
                if let task = inbox.projects.flatMap(\.tasks).first(where: { $0.id == taskId }),
                   model.supports(DesktopFeature.taskClose, on: desktopId) {
                    try? await Task.sleep(for: .seconds(1))
                    closing = CloseTaskRequest(desktopId: desktopId, task: task, remove: LaunchOptions.current.demoInboxRemove)
                    return
                }
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
    }
    #endif

    private func triage(_ action: TaskTriageParams.Action, _ entry: InboxEntry) {
        let ref = TaskRef(desktopId: entry.desktopId, taskId: entry.task.id)
        Task { await model.triage(action, task: ref) }
    }
}

/// The inbox actions for one task (§8.11), for a context menu or a toolbar menu.
struct TriageMenuItems: View {
    @Environment(AppModel.self) private var model
    let ref: TaskRef
    let task: InboxTask
    let now: Date

    var body: some View {
        let group = task.inboxGroup(now: now)
        Button(task.unread ? "Mark as read" : "Mark as unread", systemImage: task.unread ? "envelope.open" : "envelope.badge") {
            run(task.unread ? .read : .unread)
        }
        if group == .snoozed {
            Button("Unsnooze", systemImage: "bell") { run(.unsnooze) }
        }
        Menu {
            ForEach(SnoozePreset.presets(now: now)) { preset in
                Button(preset.menuTitle) { run(preset.action) }
            }
        } label: {
            Label("Snooze", systemImage: "clock")
        }
    }

    private func run(_ action: TaskTriageParams.Action) {
        Task { await model.triage(action, task: ref) }
    }
}

/// A row of the Inbox list: a task, `depth` levels under the task that started it.
struct NestedInboxRow: Identifiable {
    let entry: InboxEntry
    let depth: Int
    var id: String { entry.id }
}

/// An Inbox task: its agent's logo, **project** › stream (left out on `main`),
/// and the title under them; nothing else but the lines it changed, a mark for
/// its state, and what it asks while it needs you. The rest is in the
/// long-press card (`InboxRowCard`). In a project's card, and under the task
/// that started it, the project goes. `oneLine` puts the place after the title.
struct InboxRow: View {
    let entry: InboxEntry
    let group: InboxGroup
    var inProject = false
    /// Under the task that started it (§8.26): how many levels in.
    var depth = 0
    /// Its started tasks show under it.
    var expanded = false
    /// Shows or hides its started tasks; nil when none is open.
    var onToggleChildren: (() -> Void)? = nil
    var oneLine = false
    let now: Date

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            AgentIcon(task: entry.task)
                .frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 2) {
                if oneLine {
                    HStack(spacing: 6) {
                        title.layoutPriority(1)
                        place
                        Spacer(minLength: 4)
                        marks
                    }
                } else if hasPlace {
                    HStack(spacing: 6) {
                        place
                        Spacer(minLength: 4)
                        marks
                    }
                    .frame(minHeight: 22)
                    title
                } else {
                    HStack(spacing: 6) {
                        title
                        Spacer(minLength: 4)
                        marks
                    }
                    .frame(minHeight: 22)
                }
                needLine
                childrenLine
            }
        }
        .padding(.vertical, 2)
        .padding(.leading, CGFloat(depth) * 18)
        .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] + 32 + CGFloat(depth) * 18 }
        .accessibilityElement(children: .contain)
    }

    private var title: some View {
        Text(entry.task.name)
            .font(.body.weight(entry.task.unread && group != .working ? .semibold : .regular))
            .lineLimit(1)
    }

    private var hasPlace: Bool { !inProject || entry.streamName != nil }

    /// **project** › stream; only the stream where the project is already said.
    @ViewBuilder
    private var place: some View {
        if hasPlace {
            HStack(spacing: 4) {
                if !inProject {
                    Text(entry.project.name)
                        .fontWeight(oneLine ? .regular : .semibold)
                        .foregroundStyle(oneLine ? AnyShapeStyle(.secondary) : AnyShapeStyle(.primary))
                        .layoutPriority(1)
                }
                if let stream = entry.streamName {
                    if !inProject { Text("›").foregroundStyle(.tertiary) }
                    Text(stream).foregroundStyle(.secondary)
                }
            }
            .font(oneLine ? .footnote : .subheadline)
            .lineLimit(1)
        }
    }

    /// Lines changed, then the task's state.
    private var marks: some View {
        HStack(spacing: 8) {
            if group == .snoozed {
                if let wake = InboxClock.wakes(entry.task, now: now) {
                    Text(wake)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                }
            } else {
                DiffText(diff: entry.task.diff)
            }
            if entry.bubbledFrom == nil {
                FinishedMark(task: entry.task, now: now)
                    .font(.footnote)
            }
            if needsYou {
                StateDot(.needsYou)
            } else if group == .working {
                StateDot(.working)
            } else if entry.task.unread {
                StateDot(.unread)
            }
        }
        .fixedSize()
    }

    /// A stopped landing waits for you like a question does.
    private var needsYou: Bool { group == .needsYou || entry.task.landing?.needsYou == true }

    /// What it asks, only while it needs you.
    @ViewBuilder
    private var needLine: some View {
        if needsYou {
            Text(need)
                .font(.subheadline)
                .foregroundStyle(.orange)
                .lineLimit(2)
        }
    }

    private var need: String {
        if depth == 0, let asking = entry.bubbledFrom { return "Its task “\(asking.name)” needs you" }
        return TaskText.line(entry.task, now: now, naming: false)
    }

    /// "2 of 3 done" under a task that started others; a tap shows or hides them.
    @ViewBuilder
    private var childrenLine: some View {
        if let children = entry.task.children {
            if let onToggleChildren {
                Button(action: onToggleChildren) {
                    HStack(spacing: 4) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold))
                        Text(children.line)
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(expanded ? "Hide started tasks, \(children.line)" : "Show started tasks, \(children.line)")
            } else {
                Text(children.line)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

extension InboxEntry {
    /// The task's stream, unless it is `main`.
    var streamName: String? {
        let stream = project.streams.first { $0.id == task.streamId }
        if stream?.isMain == true { return nil }
        let name = stream?.name ?? task.streamName
        return name.isEmpty ? nil : name
    }
}

/// Lines added (green) and removed (red), as the desktop Inbox shows them.
struct DiffText: View {
    let diff: InboxTaskDiff?

    var body: some View {
        if let diff, !diff.isEmpty {
            HStack(spacing: 3) {
                Text("+\(InboxTaskDiff.format(diff.added))")
                    .foregroundStyle(diff.added > 0 ? AnyShapeStyle(.green) : AnyShapeStyle(.secondary))
                Text("−\(InboxTaskDiff.format(diff.deleted))")
                    .foregroundStyle(diff.deleted > 0 ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
            }
            .font(.footnote.monospaced())
            .fixedSize()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(diff.added) lines added, \(diff.deleted) removed")
        }
    }
}

/// The card a long press lifts off a row: the whole title and what the row
/// leaves out, such as what the task is doing or last did, when, and where.
struct InboxRowCard: View {
    let entry: InboxEntry
    let group: InboxGroup
    /// Set when more than one desktop is paired.
    let desktopName: String?
    var isServer = false
    let folderName: String?
    let now: Date

    var body: some View {
        let task = entry.task
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                ProjectTileView(tile: entry.project.tile, size: 28)
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(entry.project.name).font(.subheadline.weight(.semibold))
                    if let stream = entry.streamName {
                        Text("› \(stream)").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                .lineLimit(1)
                Spacer(minLength: 0)
                AgentIcon(task: task)
            }
            Text(task.name)
                .font(.headline)
                .fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 4) {
                if entry.bubbledFrom == nil { FinishedMark(task: task, now: now) }
                Text(status)
                    .foregroundStyle(group == .needsYou || task.landing?.needsYou == true ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
                    .lineLimit(6)
                if let topic = task.agentTab?.topic, !topic.isEmpty, topic != status {
                    Text("Last prompt: “\(topic)”")
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                }
            }
            .font(.subheadline)
            VStack(alignment: .leading, spacing: 4) {
                if let age { fact("clock", age) }
                if let scheduled = task.scheduled { fact("calendar", "Scheduled run of \(scheduled)") }
                if let folderName { fact("folder", folderName) }
                if let desktopName { fact(isServer ? "server.rack" : "desktopcomputer", desktopName) }
                if let diff = task.diff, !diff.isEmpty { DiffText(diff: diff) }
            }
        }
        .padding(16)
        .frame(width: 320, alignment: .leading)
    }

    private func fact(_ symbol: String, _ text: String) -> some View {
        Label(text, systemImage: symbol)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(1)
    }

    private var status: String {
        if let asking = entry.bubbledFrom { return "Its task “\(asking.name)” needs you" }
        return group == .snoozed ? InboxClock.snoozed(entry.task, now: now) : TaskText.line(entry.task, now: now)
    }

    /// How long it has waited when it needs you, else since anything happened.
    private var age: String? {
        if group == .needsYou, let since = entry.task.since { return "Waiting for \(InboxClock.wait(now.unixMilliseconds - since))" }
        let at = entry.task.lastActivityAt
        guard at > 0 else { return nil }
        let ms = now.unixMilliseconds - at
        return ms < 60_000 ? "Active just now" : "Active \(InboxClock.wait(ms)) ago"
    }
}

/// An Apps row, project first (Design › Rules): tile, **project** stream
/// (left out on `main`); then the run's dot and status ("Running · 25m",
/// "Exited with code 1 · 3m ago"). The row opens the logs; Restart and Stop
/// (Run for a crash) trail it.
struct InboxAppRow: View {
    let app: InboxAppRun
    let target: StreamLogsTarget
    /// Set when more than one desktop is paired.
    let desktopName: String?
    /// The desktop is a DevTool server: its rack goes by `desktopName`.
    var isServer = false
    let now: Date
    let onLogs: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Button(action: onLogs) {
                HStack(alignment: .top, spacing: 12) {
                    ProjectTileView(tile: app.project.tile, size: 36)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(app.project.name)
                                .font(.body.weight(.bold))
                                .layoutPriority(1)
                            if let place {
                                Text(place)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                if isServer && desktopName != nil { ServerGlyph() }
                            }
                        }
                        .lineLimit(1)
                        HStack(spacing: 6) {
                            RunDot(run: app.run)
                            Text("\(app.commandRun.name) · \(app.run.line(now: now, taskName: app.project.runTask(app.run, in: app.stream)?.name))")
                                .foregroundStyle(app.run.color)
                                .monospacedDigit()
                        }
                        .font(.subheadline)
                        .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityHint("Opens the app's logs")
            RunControls(target: target, stream: app.stream)
        }
        .padding(.vertical, 2)
        .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] + 48 }
    }

    /// The stream (unless it is `main`) and the desktop.
    private var place: String? {
        let stream = app.stream.isMain || app.stream.name.isEmpty ? nil : app.stream.name
        let parts = [stream, desktopName].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// A project card's header in the grouped Inbox: tile, name, and a dot when
/// a task needs you (orange) or is unread (blue).
struct ProjectCardHeader: View {
    let group: InboxProjectGroup
    let desktopName: String?
    /// The desktop is a DevTool server: its rack goes by `desktopName`.
    var isServer = false
    let now: Date

    var body: some View {
        HStack(spacing: 10) {
            ProjectTileView(tile: group.project.tile, size: 28)
            Text(group.project.name)
                .font(.headline)
                .lineLimit(1)
            if group.project.missingFolder { MissingFolderMark() }
            ProjectMoveMark(project: group.project)
            if let desktopName {
                Text(desktopName)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                if isServer { ServerGlyph() }
            }
            Spacer(minLength: 0)
            if let dot {
                Circle().fill(dot).frame(width: 8, height: 8)
            }
        }
        .listRowBackground(Color(.secondarySystemGroupedBackground).opacity(0.6))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var dot: Color? {
        if group.entries.contains(where: { $0.task.inboxGroup(now: now) == .needsYou }) { return .orange }
        if group.entries.contains(where: \.task.unread) { return .accentColor }
        return nil
    }
}

/// Working or Snoozed folded to one row: its name, count and a
/// one-line summary ("claude-project · DevTool Streams Redesign, …"). Tap to
/// open the group in place.
struct FoldedGroupRow: View {
    enum Kind {
        case working, snoozed

        var title: String {
            switch self {
            case .working: "Working"
            case .snoozed: "Snoozed"
            }
        }
    }

    let kind: Kind
    let entries: [InboxEntry]
    @Binding var expanded: Bool

    var body: some View {
        Button {
            withAnimation { expanded.toggle() }
        } label: {
            HStack(spacing: 10) {
                // The desktop Inbox tabs' icons.
                icon
                    .frame(width: 18)
                if kind == .working {
                    VStack(alignment: .leading, spacing: 1) {
                        titleLine
                        Text(InboxPartition.summary(entries))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                } else {
                    (Text(kind.title) + Text("  \(entries.count) · \(InboxPartition.summary(entries))").foregroundStyle(.secondary))
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .rotationEffect(.degrees(expanded ? 90 : 0))
            }
            .frame(minHeight: kind == .working ? 44 : 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(kind.title), \(entries.count)")
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    }

    private var titleLine: some View {
        Text(kind.title) + Text("  \(entries.count)").foregroundStyle(.secondary)
    }

    @ViewBuilder
    private var icon: some View {
        switch kind {
        case .working:
            Image(systemName: "waveform.path.ecg").font(.footnote.weight(.medium)).foregroundStyle(.green)
        case .snoozed:
            Image(systemName: "clock").font(.footnote.weight(.medium)).foregroundStyle(.secondary)
        }
    }
}

/// Phone-only Inbox preferences (the phone merges several desktops, so it
/// does not follow any one desktop's setting).
enum InboxSettings {
    /// Cards by project instead of the flat groups.
    static let groupedKey = "inboxGroupedByProject"
    /// One line per task instead of two (project first, title under it).
    static let oneLineKey = "inboxOneLine"

    /// Folders opened (true) or closed on this phone, by `InboxFolderRows.id`;
    /// a folder not in it is as its desktop has it.
    static var folderOpen: [String: Bool] {
        get { UserDefaults.standard.dictionary(forKey: "inboxFolderOpen") as? [String: Bool] ?? [:] }
        set { UserDefaults.standard.set(newValue, forKey: "inboxFolderOpen") }
    }

    /// "Move working tasks to the end": Working is its own folded group now.
    static func dropRetiredKeys() {
        UserDefaults.standard.removeObject(forKey: "inboxWorkingLast")
    }
}

/// A group's section header with its count.
struct GroupHeader: View {
    let title: String
    let count: Int
    var tint: Color?

    var body: some View {
        HStack(spacing: 6) {
            Text(title)
                .foregroundStyle(tint.map { AnyShapeStyle($0) } ?? AnyShapeStyle(.secondary))
            Text("\(count)")
                .foregroundStyle(.secondary)
            Spacer()
        }
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
    }
}

extension SnoozePreset {
    /// "Tomorrow · 09:00": the clock wherever the label doesn't already say when.
    var menuTitle: String {
        guard let wakesAt, id != "hour" else { return label }
        return "\(label) · \(wakesAt.formatted(date: .omitted, time: .shortened))"
    }
}

/// The desktop inbox's clock text (`formatWaitTime`).
enum InboxClock {
    /// "45s", "4m", "2h", "3d".
    static func wait(_ ms: Int64) -> String {
        let seconds = max(0, ms / 1000)
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h" }
        return "\(hours / 24)d"
    }

    /// The right-hand age of a row: "now" under a minute.
    static func age(_ ms: Int64) -> String {
        ms < 60_000 ? "now" : wait(ms)
    }

    /// A snoozed row's line: when it wakes.
    static func snoozed(_ task: InboxTask, now: Date) -> String {
        if task.snoozeUntilAttention { return "Snoozed until it needs you" }
        if let until = task.snoozedUntil { return "Snoozed for \(wait(until - now.unixMilliseconds))" }
        return "Snoozed"
    }

    /// "3h" until a snoozed task wakes; nil when it waits for the task to need you.
    static func wakes(_ task: InboxTask, now: Date) -> String? {
        guard !task.snoozeUntilAttention, let until = task.snoozedUntil else { return nil }
        return "in \(wait(until - now.unixMilliseconds))"
    }

    /// What the task is doing: the desktop picks it from the tab that sets the
    /// task's status, so an extra terminal's activity never stands for the task.
    static func activity(_ task: InboxTask) -> String? {
        guard let activity = task.activity, !activity.isEmpty else { return nil }
        return activity
    }
}
