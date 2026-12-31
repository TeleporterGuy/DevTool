import DevToolKit
import SwiftUI

/// A claude-chat tab: live transcript, prompt cards and composer (SPEC.md §6).
struct ChatScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @State private var model: ChatModel
    @State private var draft = ""
    @State private var choices: [ArtifactChoice] = []
    @State private var viewer: ArtifactDocument?
    /// Pictures pasted into the composer, sent with the next message.
    @State private var pictures: [PickedImage] = []
    @State private var following = true
    @State private var expandedActivities: Set<String> = []
    @State private var detailItem: ChatItem?
    @State private var viewerImage: ChatImageRef?
    @State private var sideQuestion: SideQuestion?
    @State private var showingPermissions = false
    @State private var showingPlugins = false
    @State private var showingCodexPermissions = false
    @State private var showingTasks = false
    /// A workflow the task sheet opens on (demo launches only).
    @State private var tasksWorkflow: String?
    @State private var composerFocused = false
    /// What Send does while the agent works (§8.24); the chip beside Send swaps it.
    @AppStorage(ChatSendModeSettings.key) private var busyMode: ChatSendMode = .queue
    @State private var editingQueued: ChatQueued?
    /// The chat's height above the keyboard, bottom bar included; caps the prompt card.
    @State private var viewportHeight: CGFloat = 0
    /// Find in the thread (§8.23): the bar is open, and what it searches for.
    @State private var findOpen = false
    @State private var findQuery = ""
    @FocusState private var findFocused: Bool

    /// Opens the task info sheet (the header and ⓘ).
    private let onInfo: (() -> Void)?
    /// Opens the task's project from the header.
    private let onProject: (() -> Void)?
    /// New title… from the header's long-press menu (§8.36).
    private let onTitle: (() -> Void)?

    private static let bottomID = "chat-bottom"
    /// Keep the newest content in view: the user hasn't scrolled away from it,
    /// and isn't looking at a match of the find bar.
    private var pinned: Bool { following && !(findOpen && model.searchFocus != nil) }

    init(route: ChatRoute, app: AppModel, onInfo: (() -> Void)? = nil, onProject: (() -> Void)? = nil, onTitle: (() -> Void)? = nil) {
        self.onInfo = onInfo
        self.onProject = onProject
        self.onTitle = onTitle
        _model = State(initialValue: ChatModel(route: route, dependencies: .init(
            connection: { [weak app] in app?.connection(for: route.desktopId) },
            loadCache: { [weak app] in await app?.cachedChat(route) },
            saveCache: { [weak app] view in app?.cacheChat(view, desktopId: route.desktopId) },
            authorizeAnswer: { [weak app] in await app?.security?.authorizeAnswer() ?? .success }
        )))
    }

    private var route: ChatRoute { model.route }
    private var offline: Bool { app.isOffline(route.desktopId) }
    /// Offline, or showing the cached transcript (§8.3): nothing can be sent or answered.
    private var readOnly: Bool { offline || model.showingCache }
    private var found: (task: InboxTask, tab: InboxTab)? { app.tab(desktopId: route.desktopId, tabId: route.tabId) }
    /// Who the chat talks to: the view's `agent`, else the tab's (a Codex/Pi chat is `codex`/`pi` + `chat`).
    private var agentName: String {
        switch model.view?.agent {
        case "codex": return "Codex"
        case "pi": return "Pi"
        case "gemini": return "Antigravity"
        case "vibe": return "Vibe"
        case .some: return "Claude"
        case nil:
            guard let tab = found?.tab, tab.chat else { return "Claude" }
            return tab.type.displayName
        }
    }
    /// /btw and /permissions are Claude's; a Codex or Pi chat sends them as text.
    private var isClaude: Bool { agentName == "Claude" }
    /// A Codex chat has its own /permissions and /plugins on a desktop with §8.33.
    private var isCodex: Bool { agentName == "Codex" }

    var body: some View {
        chat
            .accessibilityHidden(viewer != nil)
            .overlay {
                if let viewer {
                    ArtifactViewer(document: viewer, choices: $choices) {
                        self.viewer = nil
                    }
                    .task(id: latestArtifacts[viewer.artifact.id]) {
                        await viewer.load(itemID: latestArtifacts[viewer.artifact.id], route: route, app: app)
                    }
                }
            }
            .toolbar(viewer == nil ? .automatic : .hidden, for: .navigationBar)
    }

    private var latestArtifacts: [String: String] {
        guard model.phase == .ready, !readOnly, app.supports(DesktopFeature.chatArtifact, on: route.desktopId) else { return [:] }
        var latest: [String: String] = [:]
        for item in model.view?.items ?? [] {
            if case .tool(let tool) = item.content, let artifact = tool.artifact {
                latest[artifact.id] = item.id
            }
        }
        return latest
    }

    private var chat: some View {
        content
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let context, let onInfo {
                    TaskNavigationHeader(project: context.project, task: context.task, detail: modeLabel, onInfo: onInfo, onProject: onProject,
                                         onTitle: app.supports(DesktopFeature.taskTitles, on: route.desktopId) && !offline ? onTitle : nil)
                } else {
                    ToolbarItem(placement: .principal) { titleView }
                }
            }
            .toolbar {
                if supportsSearch && !model.showingCache {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            if findOpen { closeFind() } else { openFind() }
                        } label: {
                            Image(systemName: "magnifyingglass")
                        }
                        .accessibilityLabel(findOpen ? "Close search" : "Search this conversation")
                    }
                }
            }
            .sheet(item: $detailItem) { item in
                ItemDetailSheet(item: item) { try await model.detail(for: item.id) }
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
            .sheet(item: $editingQueued) { message in
                QueuedMessageEditor(message: message) { text in
                    Task { await model.queue(.edit, message.id, text: text) }
                }
            }
            .sheet(item: $sideQuestion) { side in
                SideQuestionSheet(question: side.question) { [model] in try await model.askSideQuestion(side.question) }
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: $showingTasks) {
                ChatTasksSheet(model: model, readOnly: readOnly, workflow: tasksWorkflow)
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: $showingPermissions) {
                PermissionsSheet(
                    mode: model.view?.status.permissionMode,
                    editable: !readOnly,
                    load: { [model] in try await model.permissionSources() },
                    update: { [model] kind, behavior, rule, action in try await model.updatePermission(kind, behavior, rule: rule, action) }
                )
                .presentationDetents([.large])
            }
            .sheet(isPresented: $showingPlugins) {
                PluginsSheet(
                    editable: !readOnly,
                    load: { [model] query in try await model.plugins(query: query) },
                    change: { [model] action, pluginId, scope in try await model.changePlugin(action, pluginId, scope: scope) },
                    scoped: !isCodex
                )
                .presentationDetents([.large])
            }
            .sheet(isPresented: $showingCodexPermissions) {
                CodexPermissionsSheet(
                    editable: !readOnly,
                    load: { [model] in try await model.codexPermissions() },
                    update: { [model] change in try await model.updateCodexPermissions(change) }
                )
                .presentationDetents([.large])
            }
            .onChange(of: commandQuery != nil) { _, typing in
                if typing { Task { await model.loadCommands() } }
            }
            .fullScreenCover(item: $viewerImage) { ref in
                ChatImageViewer(start: ref) { [model] ref, side in try await model.image(ref, maxSide: side) }
            }
            .task { await model.run() }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active { model.saveNow() }
            }
            // Pushes for the chat on screen aren't shown as banners.
            .onAppear { app.visibleChat = route }
            .onDisappear { if app.visibleChat == route { app.visibleChat = nil } }
            #if DEBUG
            .task {
                await DemoChatScript.run(model: model, openDetail: { detailItem = $0 }, setDraft: {
                    draft = $0
                    composerFocused = true
                }, openSheet: { sheet in
                    switch sheet {
                    case .permissions: showingPermissions = true
                    case .plugins: showingPlugins = true
                    case .btw(let question): sideQuestion = SideQuestion(question: question)
                    case .tasks(let workflow):
                        tasksWorkflow = workflow
                        showingTasks = true
                    }
                }, find: { query in
                    findQuery = query
                    openFind()
                    // Keyboard down, so a screenshot shows the match.
                    findFocused = false
                })
            }
            #endif
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .loading where model.state == nil:
            ProgressView("Opening chat…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .waiting where model.state == nil:
            VStack(spacing: 16) {
                OfflineBanner(title: app.kindTitle(route.desktopId), lastSeen: lastSeen)
                let server = app.isServer(route.desktopId)
                ContentUnavailableView(server ? "Waiting for the server" : "Waiting for the desktop",
                                       systemImage: server ? "server.rack" : "desktopcomputer",
                                       description: Text("The chat opens when \(app.desktop(route.desktopId)?.name ?? (server ? "the server" : "the desktop")) is back online."))
            }
            .padding()
        case .failed(let message):
            ContentUnavailableView("Can't open this chat", systemImage: "bubble.left.and.exclamationmark.bubble.right",
                                   description: Text(message))
        default:
            transcript
        }
    }

    private var titleView: some View {
        VStack(spacing: 0) {
            Text(found?.tab.title.nonEmpty ?? model.view?.title.nonEmpty ?? agentName)
                .font(.headline)
                .lineLimit(1)
            if let subtitle {
                Text(subtitle)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String? {
        var parts: [String] = []
        if let task = found?.task.name { parts.append(task) }
        if let modeLabel { parts.append(modeLabel) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// The project and task the chat belongs to, for the project-first header.
    private var context: (project: InboxProject, task: InboxTask)? {
        guard let task = found?.task else { return nil }
        return app.task(TaskRef(desktopId: route.desktopId, taskId: task.id))
    }

    /// The permission mode, when the controls bar doesn't show it (no pickers from the desktop).
    private var modeLabel: String? {
        guard let status = model.view?.status, status.settings == nil, let mode = status.permissionMode, isClaude else { return nil }
        return Self.permissionModeLabel(mode)
    }

    static func permissionModeLabel(_ mode: String) -> String? {
        switch mode {
        case "default": nil
        case "plan": "Plan mode"
        case "acceptEdits": "Accept edits"
        case "auto": "Auto mode"
        case "bypassPermissions": "Bypass permissions"
        default: mode
        }
    }

    // MARK: Transcript

    private var timeline: [ChatTimelineRow] {
        ChatTimelineRow.build(model.view?.items ?? [], expanded: expandedActivities)
    }

    @ViewBuilder
    private func transcriptStack<Rows: View>(@ViewBuilder rows: () -> Rows) -> some View {
        if #available(iOS 18, *) {
            // Measure the loaded messages before anchoring to the bottom. With
            // mixed-height Markdown, lazy estimates can put the viewport past the last row.
            VStack(alignment: .leading, spacing: 14, content: rows)
        } else {
            // iOS 17 relies on the bottom marker disappearing as it scrolls offscreen.
            LazyVStack(alignment: .leading, spacing: 14, content: rows)
        }
    }

    private var transcript: some View {
        let latest = latestArtifacts
        return ScrollViewReader { proxy in
            ScrollView {
                transcriptStack {
                    if model.view?.hasEarlier == true {
                        loadEarlierButton(proxy)
                    }
                    ForEach(timeline) { row in
                        switch row {
                        case .activity(let group):
                            ChatActivityButton(group: group, live: !model.showingCache) {
                                if group.isExpanded {
                                    expandedActivities.remove(group.id)
                                } else {
                                    expandedActivities.insert(group.id)
                                }
                            }
                            .id(row.id)
                        case .item(let item):
                            VStack(alignment: .leading, spacing: 8) {
                                ChatItemRow(item: item, images: imageActions, userImages: userImageActions,
                                            onFork: supportsFork ? { forked in Task { await model.fork(forked.id) } } : nil) { detailItem = $0 }
                                if case .tool(let tool) = item.content, let artifact = tool.artifact {
                                    let document = model.document(for: artifact)
                                    ArtifactCard(document: document, route: route, itemID: latest[artifact.id]) {
                                        composerFocused = false
                                        viewer = document
                                    }
                                }
                            }
                            .background { findMark(item.id) }
                            .id(row.id)
                        }
                    }
                    // A saved transcript's status is stale: don't show it as running.
                    if let view = model.view, !model.showingCache {
                        processStatus(view.status)
                    }
                    Color.clear
                        .frame(height: 1)
                        .id(Self.bottomID)
                        .onAppear {
                            if #unavailable(iOS 18) { following = true }
                        }
                        .onDisappear {
                            if #unavailable(iOS 18) { following = false }
                        }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 8)
                .frame(maxWidth: 780)
                .frame(maxWidth: .infinity)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { _ in
                    if #unavailable(iOS 18), pinned { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
                }
            }
            .modifier(TranscriptScroll(following: $following, pinned: pinned) {
                proxy.scrollTo(Self.bottomID, anchor: .bottom)
            })
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: model.searchJump) { _, jump in
                guard let id = model.searchFocus else { return }
                if case .activity(let group) = timeline.first(where: { $0.contains(id) }) {
                    expandedActivities.insert(group.id)
                }
                // Looking back up the conversation: stop following the bottom.
                following = false
                // After the rows an earlier page just added are laid out; again once
                // the scroll position has settled, so the match ends up centred.
                Task { @MainActor in
                    for delay in [50, 350] {
                        guard (try? await Task.sleep(for: .milliseconds(delay))) != nil, model.searchJump == jump, model.searchFocus == id else { return }
                        withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo(ChatTimelineRow.ID.item(id), anchor: .center) }
                    }
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if findOpen { findBar }
            }
            .onChange(of: model.view?.prompts.first?.id) { _, id in
                // A card needs the room the keyboard takes, and its buttons, not the composer.
                if id != nil { composerFocused = false }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                bottomBar(proxy)
            }
            // Top right, as on the desktop: floating, so the bottom bar keeps its height.
            .overlay(alignment: .topTrailing) {
                // The find bar takes the top while it is open.
                if !model.showingCache, !findOpen, supportsTasks, let tasks = model.view?.status.tasks, !tasks.isEmpty {
                    ChatTasksPill(tasks: tasks) { showingTasks = true }
                        .padding(.top, 8)
                        .padding(.trailing, 16)
                }
            }
        }
        // Measured outside the bottom bar's inset: the card's height feeds the bar, so
        // measuring inside it would loop (card grows → viewport shrinks → cap shrinks → …).
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { if abs(viewportHeight - $0) > 1 { viewportHeight = $0 } }
    }

    private func loadEarlierButton(_ proxy: ScrollViewProxy) -> some View {
        Button {
            let anchor = model.view?.items.first?.id
            Task {
                await model.loadEarlier()
                // Stay on the message that was at the top.
                if let anchor, let row = timeline.first(where: { $0.contains(anchor) }) {
                    proxy.scrollTo(row.id, anchor: .top)
                }
            }
        } label: {
            HStack(spacing: 6) {
                if model.loadingEarlier {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.up.circle")
                }
                Text("Load earlier messages")
            }
            .font(.footnote.weight(.medium))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
        }
        .buttonStyle(.borderless)
        .disabled(model.loadingEarlier || readOnly)
    }

    @ViewBuilder
    private func processStatus(_ status: ChatStatus) -> some View {
        if status.busy {
            WorkingRow(since: status.turnStartedAt.map { Date(unixMilliseconds: $0) })
        } else if status.process == .starting {
            NoticeRow(text: "Starting \(agentName)…", tone: .muted, symbol: "hourglass")
        } else if status.process == .exited {
            NoticeRow(text: status.processError.map { "\(agentName) stopped: \($0). Sending a message restarts it." }
                      ?? "\(agentName) isn't running. Sending a message starts it.",
                      tone: status.processError == nil ? .muted : .error)
        }
    }

    // MARK: Bottom bar

    private func bottomBar(_ proxy: ScrollViewProxy) -> some View {
        VStack(spacing: 8) {
            if let toast = model.toast {
                Text(toast)
                    .font(.footnote.weight(.medium))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(.thinMaterial, in: Capsule())
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            if !model.showingCache, let prompts = model.view?.prompts, let prompt = prompts.first {
                PromptCard(
                    prompt: prompt,
                    moreCount: prompts.count - 1,
                    answering: model.answering.contains(prompt.id),
                    error: model.answerErrors[prompt.id],
                    enabled: !readOnly,
                    // The / menu needs part of that room while it's up.
                    maxHeight: viewportHeight > 0 ? max(suggestions == nil ? 200 : 120, viewportHeight * (suggestions == nil ? 0.55 : 0.3)) : .infinity
                ) { answer in
                    Task { await model.answer(prompt, answer) }
                }
                .id(prompt.id)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            if offline {
                OfflineBanner(title: app.kindTitle(route.desktopId), lastSeen: lastSeen)
            }
            if model.showingCache {
                cachedNote
            } else if let status = model.view?.status, status.settings != nil || status.usage != nil {
                ChatControlsBar(status: status, editable: canChangeSettings, fastEditable: canChangeFast) { mode, model, effort in
                    Task { await self.model.updateSettings(mode: mode, model: model, effort: effort) }
                } setFast: { fast in
                    Task { await self.model.updateSettings(fast: fast) }
                }
            }
            if let suggestions {
                CommandSuggestions(commands: suggestions, maxHeight: viewportHeight > 0 ? viewportHeight * 0.3 : 270, pick: pick)
                    .transition(.opacity)
            }
            if !pictures.isEmpty {
                pastedPictures
            }
            if !model.showingCache, supportsQueue, let queue = model.view?.status.queue, !queue.isEmpty {
                QueuedMessagesView(queue: queue, busy: model.busy, agentName: agentName, disabled: readOnly) { action, message in
                    if action == .edit {
                        editingQueued = message
                    } else {
                        Task { await model.queue(action, message.id) }
                    }
                }
                .transition(.opacity)
            }
            if !choices.isEmpty {
                ArtifactChips(choices: $choices)
            }
            if !draftKeywords.isEmpty {
                keywordLabels
            }
            composer
        }
        // The transcript's margin, so the cards and the composer line up with the messages.
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .frame(maxWidth: 780)
        .frame(maxWidth: .infinity)
        .background(.bar)
        .animation(.snappy, value: model.view?.prompts.first?.id)
        .animation(.snappy, value: model.toast)
        .animation(.snappy, value: suggestions?.map(\.name))
        .animation(.snappy, value: model.view?.status.queue.map(\.id))
        // Above the bar, not over it: over the composer it would cover Stop and Send.
        .overlay(alignment: .topTrailing) {
            if !pinned {
                Button {
                    if findOpen { closeFind() }
                    following = true
                    if #unavailable(iOS 18) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
                } label: {
                    Image(systemName: "arrow.down")
                        .font(.footnote.weight(.bold))
                        .frame(width: 34, height: 34)
                        .background(.regularMaterial, in: Circle())
                        .shadow(color: .black.opacity(0.12), radius: 4, y: 1)
                }
                .buttonStyle(.plain)
                .padding(.trailing, 16)
                .offset(y: -42)
                .accessibilityLabel("Scroll to latest")
                .transition(.opacity)
            }
        }
    }

    private var cachedNote: some View {
        HStack(spacing: 4) {
            Image(systemName: "clock.arrow.circlepath")
            Text("Saved transcript, read-only")
            if let saved = model.cachedAt {
                Text("·")
                RelativeTime(date: saved)
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var lastSeen: Date? {
        if case .offline(let seen?) = app.state(of: route.desktopId) { return seen }
        return app.desktop(route.desktopId)?.lastSeen
    }

    /// Tool-result images (§8.9), for a reachable desktop that lists `chat.image`.
    private var imageActions: ChatImageActions? {
        guard !readOnly, app.supports(DesktopFeature.chatImage, on: route.desktopId) else { return nil }
        return ChatImageActions(
            load: { [model] ref, side in try await model.image(ref, maxSide: side) },
            open: { viewerImage = $0 }
        )
    }

    /// Your own attached images, for a desktop that also lists `chat.image.user`.
    private var userImageActions: ChatImageActions? {
        guard app.supports(DesktopFeature.chatImageUser, on: route.desktopId) else { return nil }
        return imageActions
    }

    /// The desktop answers `chat.settings` and is reachable.
    private var canChangeSettings: Bool {
        !readOnly && app.supports(DesktopFeature.chatSettings, on: route.desktopId)
    }

    /// The desktop's `chat.settings` also takes `fast` (`chat.fast`).
    private var canChangeFast: Bool {
        canChangeSettings && app.supports(DesktopFeature.chatFast, on: route.desktopId)
    }

    private var promptText: String {
        (choices.map(\.prompt) + [draft]).joined(separator: "\n")
    }

    private var canSend: Bool {
        !readOnly && !model.sending && !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && promptText.utf16.count <= ChatOp.maxSendLength && (pictures.isEmpty || picturesSupported || bashMode)
    }

    /// The desktop sends the chat's tasks (§8.20).
    private var supportsTasks: Bool {
        app.supports(DesktopFeature.chatTasks, on: route.desktopId)
    }

    /// The desktop forks a chat at a reply (§8.27). Not while only a saved copy shows.
    private var supportsFork: Bool {
        app.supports(DesktopFeature.chatFork, on: route.desktopId) && !readOnly
    }

    /// The desktop runs `!command`s (§8.17).
    private var supportsBash: Bool {
        app.supports(DesktopFeature.chatBash, on: route.desktopId)
    }

    /// The desktop queues or steers mid-turn messages as asked (§8.24).
    private var supportsQueue: Bool {
        app.supports(DesktopFeature.chatQueue, on: route.desktopId)
    }

    /// The Queue / Steer choice is on screen: the agent works and Send would send a message.
    private var choosingMode: Bool {
        supportsQueue && model.busy && !bashMode && !readOnly
    }

    private var busyPlaceholder: String {
        guard supportsQueue else { return "Queue a message" }
        return busyMode == .queue ? "Queue a message" : "Steer \(agentName)"
    }

    /// The draft is a shell command, as the desktop composer's bash mode.
    private var bashMode: Bool {
        choices.isEmpty && supportsBash && !readOnly && ChatBashMode.isOn(draft)
    }

    /// Words in the draft that Claude Code reacts to (`ultrathink`, `ultracode`), as the desktop composer shows them.
    private var draftKeywords: [ChatPromptKeyword] {
        isClaude && !bashMode ? ChatPromptKeyword.found(in: draft) : []
    }

    private var keywordLabels: some View {
        HStack(spacing: 10) {
            ForEach(draftKeywords, id: \.word) { keyword in
                Label(keyword.label, systemImage: "sparkles")
                    .font(.caption)
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHint(keyword.description)
            }
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The desktop takes pictures with `chat.send`.
    private var picturesSupported: Bool {
        app.supports(DesktopFeature.sendImages, on: route.desktopId)
    }

    private var pastedPictures: some View {
        VStack(alignment: .leading, spacing: 4) {
            TaskImagesStrip(images: $pictures, disabled: model.sending, side: 64)
            if !picturesSupported {
                Text("\(app.desktop(route.desktopId)?.name ?? "This desktop") can't take pictures yet. Update DevTool there, or remove them.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            PromptTextView(text: $draft, focused: $composerFocused,
                           placeholder: offline ? "\(app.kindTitle(route.desktopId)) offline" : model.showingCache ? "Connecting…" : (model.busy ? busyPlaceholder : "Message \(agentName)"),
                           disabled: readOnly, minLines: 1, maxLines: 6) { pasted in
                let room = SentImage.maxCount - pictures.count
                pictures += pasted.prefix(max(room, 0)).map { PickedImage(pasted: $0) }
            }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay {
                    if bashMode {
                        RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.accentColor, lineWidth: 1)
                    }
                }
                .disabled(readOnly)
            if !model.showingCache && model.busy && promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button {
                    Task { await model.interrupt() }
                } label: {
                    Image(systemName: "stop.circle.fill")
                        .font(.system(size: 32))
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(readOnly ? Color.secondary : Color.red)
                }
                .disabled(readOnly || model.interrupting)
                .accessibilityLabel("Stop")
            } else {
                if choosingMode {
                    ChatSendModeChip(mode: $busyMode, agentName: agentName)
                        .padding(.bottom, 6)
                }
                Button { send() } label: {
                    Group {
                        if model.sending {
                            ProgressView().frame(width: 32, height: 32)
                        } else {
                            Image(systemName: "arrow.up.circle.fill")
                                .font(.system(size: 32))
                                .foregroundStyle(canSend ? Color.accentColor : Color.secondary.opacity(0.5))
                        }
                    }
                }
                .disabled(!canSend)
                .accessibilityLabel(bashMode ? "Run shell command" : choosingMode ? busyMode.label : "Send")
                .contextMenu {
                    if choosingMode && canSend {
                        ForEach(ChatSendMode.allCases, id: \.self) { mode in
                            Button { send(mode: mode) } label: {
                                Label(mode == .queue ? "Queue" : "Steer now", systemImage: mode.symbol)
                                Text(ChatSendModeChip.help(mode, agentName: agentName))
                            }
                        }
                    }
                }
            }
        }
    }

    /// `mode`: the long-press pick; else the chip's while the agent works.
    private func send(mode picked: ChatSendMode? = nil) {
        guard canSend else { return }
        let mode: ChatSendMode? = choosingMode ? (picked ?? busyMode) : nil
        if choices.isEmpty, supportsBash, let command = ChatBashMode.command(in: draft) {
            runBash(command)
            return
        }
        if choices.isEmpty, pictures.isEmpty, supportsCommands, runCommand(draft) { return }
        let text = promptText
        let original = draft
        let sentChoices = choices
        choices = []
        let sent = pictures
        draft = ""
        pictures = []
        following = true
        // Hand the screen back to the transcript: the reply and any card land there.
        composerFocused = false
        Task {
            let picked = sent.map(\.image)
            let images = await Task.detached(priority: .userInitiated) { PickedImage.encode(picked) }.value
            if await model.send(text, images: images, mode: mode) {
                if let project = context?.project {
                    NewTaskProject(desktopId: route.desktopId, projectId: project.id).recordUse()
                }
            } else {
                let current = Set(choices.map(\.id))
                choices = sentChoices.filter { !current.contains($0.id) } + choices
                if draft.isEmpty { draft = original }
                if pictures.isEmpty { pictures = sent }
            }
        }
    }
}

extension ChatScreen {
    /// `!command`: the desktop runs it in the chat's shell and hands it to
    /// Claude with the next message. Attached pictures stay for that message.
    private func runBash(_ command: String) {
        // A bare `!` does nothing, as on the desktop.
        guard !command.isEmpty else { return }
        let text = draft
        draft = ""
        following = true
        Task {
            if await !model.runBash(command), draft.isEmpty { draft = text }
        }
    }
}

// MARK: - The / menu (§8.14)

/// A `/btw` question on screen.
struct SideQuestion: Identifiable {
    let id = UUID()
    let question: String
}

extension ChatScreen {
    /// The desktop lists the `/` menu ops.
    private var supportsCommands: Bool {
        app.supports(DesktopFeature.chatCommands, on: route.desktopId)
    }

    /// What follows the `/` while the composer holds `/` and one word.
    private var commandQuery: String? {
        guard choices.isEmpty, supportsCommands, !readOnly else { return nil }
        return ChatCommandMenu.query(draft)
    }

    private var suggestions: [ChatCommand]? {
        guard let query = commandQuery, let commands = model.commands else { return nil }
        // The desktop marks /plugins terminal-only for phones without the sheet.
        let runnable = commands.map { command in
            var command = command
            if runsPlugins, ChatCommandMenu.isPlugins(command.name) { command.terminalOnly = false }
            if runsCodexPermissions, command.name == ChatCommandMenu.permissions { command.terminalOnly = false }
            return command
        }
        let matches = ChatCommandMenu.matches(runnable, query: query)
        return matches.isEmpty ? nil : matches
    }

    /// The desktop lists `chat.plugins` (§8.28), and this is a Claude chat, or a Codex one it answers for (§8.33).
    private var runsPlugins: Bool {
        (isClaude || (isCodex && app.supports(DesktopFeature.chatPluginsCodex, on: route.desktopId)))
            && app.supports(DesktopFeature.chatPlugins, on: route.desktopId)
    }

    /// A Codex chat on a desktop with `chat.codex.permissions` (§8.33).
    private var runsCodexPermissions: Bool {
        isCodex && app.supports(DesktopFeature.chatCodexPermissions, on: route.desktopId)
    }

    private func pick(_ command: ChatCommand) {
        if runsPlugins, ChatCommandMenu.isPlugins(command.name) {
            draft = ""
            composerFocused = false
            showingPlugins = true
            return
        }
        if runsCodexPermissions, command.name == ChatCommandMenu.permissions {
            draft = ""
            composerFocused = false
            showingCodexPermissions = true
            return
        }
        guard !command.terminalOnly else { return }
        if isClaude, command.name == ChatCommandMenu.permissions {
            draft = ""
            composerFocused = false
            showingPermissions = true
            return
        }
        draft = "/\(command.name) "
    }

    /// `/permissions`, `/plugins`, `/btw <question>` and terminal-only commands, which the
    /// composer handles itself rather than sending. True when `text` was one.
    private func runCommand(_ text: String) -> Bool {
        let command = ChatCommandMenu.command(in: text)
        if runsCodexPermissions, command == ChatCommandMenu.permissions {
            draft = ""
            composerFocused = false
            showingCodexPermissions = true
            return true
        }
        if isClaude, command == ChatCommandMenu.permissions {
            draft = ""
            composerFocused = false
            showingPermissions = true
            return true
        }
        if runsPlugins, ChatCommandMenu.isPlugins(command) {
            draft = ""
            composerFocused = false
            showingPlugins = true
            return true
        }
        if let command, model.isTerminalOnly(command) {
            model.flash(model.isDesktopOnly(command) ? "/\(command) works in DevTool on your computer." : "/\(command) only works in a terminal on the desktop.")
            return true
        }
        guard isClaude, let question = ChatCommandMenu.sideQuestion(in: text) else { return false }
        // A bare /btw does nothing, as on the desktop.
        guard !question.isEmpty else { return true }
        draft = ""
        composerFocused = false
        sideQuestion = SideQuestion(question: question)
        return true
    }
}

extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

/// Follow layout changes once, without restarting an animation on every token.
/// Only a user scroll can detach the transcript. Row measurements and
/// programmatic jumps also produce idle phases, so ignore those for intent.
private struct TranscriptScroll: ViewModifier {
    @Binding var following: Bool
    let pinned: Bool
    let repin: () -> Void
    @State private var dragging = false
    @State private var moving = false

    @available(iOS 18, *)
    nonisolated private static func gap(_ geometry: ScrollGeometry) -> CGFloat {
        geometry.contentSize.height + geometry.contentInsets.bottom
            - geometry.contentOffset.y - geometry.containerSize.height
    }

    private struct Layout: Equatable {
        let height: CGFloat
        let available: CGFloat
        let pastEnd: Bool
    }

    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(.bottom, for: .alignment)
                .onScrollPhaseChange { _, phase, context in
                    moving = phase != .idle
                    if phase == .interacting || phase == .decelerating {
                        dragging = true
                    } else if phase == .idle {
                        let gap = Self.gap(context.geometry)
                        if dragging {
                            dragging = false
                            // Include the eight points below the bottom marker.
                            following = gap <= 12
                        } else if pinned && gap > 12 {
                            // Content grew while a tap or programmatic scroll was in flight.
                            repin()
                        }
                        if gap < -1 { repin() }
                    }
                }
                .onScrollGeometryChange(for: Layout.self) { geometry in
                    Layout(height: geometry.contentSize.height,
                           available: geometry.containerSize.height - geometry.contentInsets.bottom,
                           pastEnd: geometry.contentSize.height > geometry.containerSize.height && Self.gap(geometry) < -1)
                } action: { old, new in
                    guard !moving else { return }
                    if new.pastEnd || (pinned && (old.height != new.height || old.available != new.available)) {
                        repin()
                    }
                }
                .onChange(of: pinned) { _, value in
                    if value && !moving { repin() }
                }
        } else {
            content.defaultScrollAnchor(.bottom)
        }
    }
}

// MARK: - Find in the thread (§8.23)

extension ChatScreen {
    /// The desktop searches whole chats (`chat.search`).
    private var supportsSearch: Bool {
        app.supports(DesktopFeature.chatSearch, on: route.desktopId)
    }

    private func openFind() {
        findOpen = true
        findFocused = true
        if !findQuery.isEmpty { model.search(findQuery) }
    }

    private func closeFind() {
        findOpen = false
        findFocused = false
        model.endSearch()
    }

    /// Under the navigation bar: the field, where you are, up (older) and down (newer).
    private var findBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
            TextField("Find in conversation", text: $findQuery)
                .focused($findFocused)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                // Return goes to the next match up, as you came from the newest.
                .onSubmit {
                    findFocused = true
                    model.stepSearch(-1)
                }
                .onChange(of: findQuery) { _, query in model.search(query) }
            if model.searching {
                ProgressView().controlSize(.small)
            } else if model.searchedQuery != nil, !findQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                Text(model.searchMatches.label(at: model.searchIndex))
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(model.searchMatches.total == 0 ? .red : .secondary)
                    .lineLimit(1)
            }
            Button { model.stepSearch(-1) } label: { Image(systemName: "chevron.up") }
                .disabled(model.searchMatches.count == 0)
                .accessibilityLabel("Previous match")
            Button { model.stepSearch(1) } label: { Image(systemName: "chevron.down") }
                .disabled(model.searchMatches.count == 0)
                .accessibilityLabel("Next match")
            Button("Done") { closeFind() }
                .fontWeight(.semibold)
        }
        .font(.subheadline)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.bar)
        .overlay(alignment: .bottom) { Divider() }
    }

    /// Behind a matching row: a tint, stronger on the one you are on.
    @ViewBuilder
    private func findMark(_ itemId: String) -> some View {
        if findOpen, model.searchMatches.count > 0, model.searchMatches.itemIds.contains(itemId) {
            let current = model.searchFocus == itemId
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.yellow.opacity(current ? 0.28 : 0.1))
                .overlay {
                    if current {
                        RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.yellow.opacity(0.8), lineWidth: 1.5)
                    }
                }
                .padding(-6)
                .allowsHitTesting(false)
        }
    }
}
