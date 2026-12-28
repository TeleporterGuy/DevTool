import DevToolKit
import Foundation
import Observation
import UIKit

/// App-wide state: paired desktops, their cached inboxes, live connection
/// state, and the pairing flow. All UI reads from here.
@MainActor
@Observable
final class AppModel {
    private(set) var desktops: [DesktopRecord]
    private(set) var inboxes: [String: Inbox] = [:]
    private(set) var states: [String: ConnectionState] = [:]

    /// Non-nil while the pairing sheet is up.
    var pairing: PairingPhase?
    /// The chat on screen, if any (set by `ChatScreen`). Its pushes don't show as banners.
    var visibleChat: ChatRoute?
    /// A chat to navigate to (a tapped notification). `RootView` opens it and clears it.
    var requestedChat: ChatRoute?
    /// The pictures of a New task that was closed unsent; its text is on disk (`UnsentTask`).
    var unsentTaskImages: [PickedImage] = []
    /// A failed Pin / Unpin (§8.10); `RootView` shows it and clears it.
    var pinError: String?
    /// A failed Snooze or Mark read/unread (§8.11); `RootView` shows it and clears it.
    var triageError: String?
    /// A failed folder change (§8.35); `RootView` shows it and clears it.
    var folderError: String?
    /// A failed queue change or Run now (§8.16); `RootView` shows it and clears it.
    var queueError: String?
    /// Queued prompts whose Run now is in flight (`desktopId/itemId`).
    private(set) var startingQueued: Set<String> = []
    /// A failed schedule change or Run now (§8.25); `RootView` shows it and clears it.
    var scheduleError: String?
    /// Schedules whose Run now is in flight (`desktopId/scheduleId`).
    private(set) var startingSchedules: Set<String> = []
    /// A failed `stream.run` (§8.19), for the alert.
    var runError: String?
    /// Streams whose Run, Stop or Restart is in flight (`desktopId/streamId`), and which.
    private(set) var pendingRuns: [String: StreamRunParams.Action] = [:]
    /// `stream.push.status` answers (§8.29), by `desktopId/streamId`; Push shows only with a `remote`.
    private(set) var pushStatuses: [String: StreamPushStatus] = [:]
    /// Streams whose push is in flight (`desktopId/streamId`).
    private(set) var pushingStreams: Set<String> = []
    /// What the last push came to, for the alert: its `message`, as it is.
    var pushOutcome: PushOutcome?

    /// Push registration (SPEC.md §7.4); told about every established session.
    @ObservationIgnored weak var push: PushManager?
    /// "Require Face ID for approvals" (§8.3), which chat answers go through.
    @ObservationIgnored weak var security: SecuritySettings?

    @ObservationIgnored private let factory: any DesktopConnectionFactory
    @ObservationIgnored private let store: any AppPersistence
    /// Last transcripts of opened chats, shown while offline (§8.3).
    @ObservationIgnored let chatCache: any ChatCacheStore
    /// The tab IDs each desktop's cached chats were last pruned against.
    @ObservationIgnored private var prunedTabs: [String: Set<String>] = [:]
    @ObservationIgnored private var connections: [String: any DesktopConnection] = [:]
    @ObservationIgnored private var listeners: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var pairingConnection: (any DesktopConnection)?
    @ObservationIgnored private var pairingListener: Task<Void, Never>?

    init(factory: any DesktopConnectionFactory, store: any AppPersistence, chatCache: any ChatCacheStore) {
        self.factory = factory
        self.store = store
        self.chatCache = chatCache
        desktops = store.loadDesktops()
        for desktop in desktops {
            inboxes[desktop.id] = store.loadInbox(for: desktop.id)
            states[desktop.id] = .idle
        }
    }

    // MARK: - Lookup

    func desktop(_ id: String) -> DesktopRecord? {
        desktops.first { $0.id == id }
    }

    /// Whether the peer is a DevTool server rather than the desktop app (§4.3).
    func isServer(_ id: String) -> Bool {
        desktop(id)?.isServer ?? false
    }

    /// "Server" or "Desktop", as in "Server offline".
    func kindTitle(_ id: String) -> String {
        isServer(id) ? "Server" : "Desktop"
    }

    func usesLegacyEncryption(_ id: String) -> Bool {
        guard state(of: id) == .online, let relay = factory as? RelayDesktopConnectionFactory else { return false }
        return (try? HybridPin.isUpgraded(phone: relay.identity.deviceId, host: id)) == false
    }

    func state(of id: String) -> ConnectionState {
        states[id] ?? .idle
    }

    /// Whether the UI should treat this desktop's inbox as stale.
    func isOffline(_ id: String) -> Bool {
        switch state(of: id) {
        case .online, .connecting, .handshaking, .idle: false
        default: true
        }
    }

    func task(_ ref: TaskRef) -> (project: InboxProject, task: InboxTask)? {
        guard let inbox = inboxes[ref.desktopId] else { return nil }
        for project in inbox.projects {
            if let task = project.tasks.first(where: { $0.id == ref.taskId }) {
                return (project, task)
            }
        }
        return nil
    }

    /// The live connection to a desktop, for chat requests.
    func connection(for desktopId: String) -> (any DesktopConnection)? {
        connections[desktopId]
    }

    /// A tab and the task it belongs to.
    func tab(desktopId: String, tabId: String) -> (task: InboxTask, tab: InboxTab)? {
        guard let inbox = inboxes[desktopId] else { return nil }
        for project in inbox.projects {
            for task in project.tasks {
                if let tab = task.tabs.first(where: { $0.id == tabId }) { return (task, tab) }
            }
        }
        return nil
    }

    /// Every paired desktop's tasks in the desktop inbox's groups (§8.3), in sidebar order.
    func inboxPartition(now: Date) -> InboxPartition {
        InboxPartition(desktops.compactMap { desktop in inboxes[desktop.id].map { (desktop.id, $0) } }, now: now)
    }

    /// The Inbox's Apps group (§8.19): running or crashed app runs of the
    /// desktops that list `stream.run`, in sidebar order.
    func inboxApps() -> [InboxAppRun] {
        InboxAppRun.list(desktops.compactMap { desktop in
            guard supports(DesktopFeature.streamRun, on: desktop.id) else { return nil }
            return inboxes[desktop.id].map { (desktop.id, $0) }
        })
    }

    /// Project moves (§8.30): every move the desktops that list `project.move`
    /// drive, oldest first. A move both a desktop and another of its hosts
    /// report shows once.
    func projectMoves() -> [InboxMove] {
        var seen = Set<String>()
        return desktops
            .filter { supports(DesktopFeature.projectMove, on: $0.id) }
            .flatMap { inboxes[$0.id]?.moves ?? [] }
            .filter { seen.insert($0.id).inserted }
            .sorted { $0.updatedAt < $1.updatedAt }
    }

    /// The move to show on a project (§8.30), found by its id on any host: a
    /// project keeps its id when it moves, so a server's project shows the move
    /// its desktop drives.
    func move(forProject projectId: String) -> InboxMove? {
        InboxMove.current(for: projectId, in: projectMoves())
    }

    /// One line on a project while it moves (tiles, rows, pickers): the move's
    /// detail when a desktop sends it, else "Moving…" for a project its host
    /// froze (§8.30 `moving`, which only a `project.move` host sends); nil when
    /// it isn't moving.
    func moveLine(_ project: InboxProject) -> (text: String, move: InboxMove?)? {
        let move = self.move(forProject: project.id)
        if let move, !move.isFinished { return (move.statusText, move) }
        return project.moving ? ("Moving…", nil) : nil
    }

    /// Where a moved project is now: the first host whose inbox has it, one
    /// that isn't moving it away first.
    func projectRef(forProject projectId: String) -> ProjectRef? {
        var fallback: ProjectRef?
        for desktop in desktops {
            guard let project = inboxes[desktop.id]?.projects.first(where: { $0.id == projectId }) else { continue }
            let ref = ProjectRef(desktopId: desktop.id, projectId: projectId)
            if !project.moving { return ref }
            fallback = fallback ?? ref
        }
        return fallback
    }

    /// The project as some host's inbox has it (for its tile), or nil.
    func anyProject(_ projectId: String) -> InboxProject? {
        projectRef(forProject: projectId).flatMap { inboxes[$0.desktopId]?.projects.first(where: { $0.id == projectId }) }
    }

    /// Claude plan limits per account, then Codex's per ChatGPT account,
    /// across the desktops (§4.4 `limits`, `codexLimits`).
    func planLimits() -> [InboxPlanLimit] {
        InboxPlanLimit.merged(desktops.compactMap { inboxes[$0.id] })
    }

        func attentionCount(for desktopId: String) -> Int {
        inboxes[desktopId]?.projects.reduce(0) { sum, project in
            sum + project.tasks.filter { $0.status == .attention }.count
        } ?? 0
    }

    // MARK: - Connections

    func connectAll() {
        for desktop in desktops where connections[desktop.id] == nil {
            attach(factory.connection(for: desktop), desktopId: desktop.id)
        }
    }

    func refresh(_ desktopIds: [String]) async {
        for id in desktopIds {
            try? await connections[id]?.refresh()
        }
    }

    /// The app came to the foreground (§8.3): skip any relay backoff and
    /// refresh the inboxes of desktops that are still connected. The others
    /// ask for an inbox as soon as their session is back.
    func reconnectNow() async {
        for (id, connection) in connections {
            await connection.reconnectNow()
            if state(of: id) == .online { try? await connection.refresh() }
        }
    }

    /// Whether the desktop's last hello listed `feature` (§8.1).
    func supports(_ feature: String, on desktopId: String) -> Bool {
        desktop(desktopId)?.supports(feature) ?? false
    }

    /// `task.new` (§8.4): a new task in the project's stream `streamId` (nil:
    /// the one last used) whose Claude chat starts on `prompt`, and the route
    /// to that chat. The task shows up with the next inbox.
    /// `start` (`task.busy`): queue it behind the agents in its folder, or give it a worktree of its own.
    /// `streamFolder` (`task.folder`): no worktree of its own; it works in the stream's folder.
    func newTask(desktopId: String, projectId: String, streamId: String?, prompt: String, agent: String? = nil, mode: String?, model: String? = nil, images: [SentImage] = [], start: TaskNewParams.Start? = nil, streamFolder: Bool = false) async throws -> ChatRoute {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        let result = try await connection.newTask(projectId: projectId, streamId: streamId, prompt: prompt, agent: agent, mode: mode, model: model, images: images, start: start, streamFolder: streamFolder)
        return ChatRoute(desktopId: desktopId, tabId: result.tabId)
    }

    /// `project.new` (§8.18): a folder `name` in the desktop's projects folder,
    /// `git init` in it, and a project for it. Returns its ID; it shows up with the next inbox.
    func newProject(desktopId: String, name: String) async throws -> String {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.newProject(name: name)
    }

    /// `stream.new` (§8.12): a new stream in the project, on a new worktree
    /// or in the project folder. Returns its ID; it shows up with the next inbox.
    func newStream(desktopId: String, projectId: String, name: String, worktree: Bool, branch: String?, baseBranch: String?) async throws -> String {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.newStream(projectId: projectId, name: name, worktree: worktree, branch: branch, baseBranch: baseBranch)
    }

    /// `branches.list` (§8.13): the From picker's branches. `unsupported`
    /// means the project can't have worktrees.
    func listBranches(desktopId: String, projectId: String) async throws -> BranchesListResult {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.listBranches(projectId: projectId)
    }

    /// `tokens.usage` (§8.22): the agents' tokens per project, for one
    /// project or (nil) every project the desktop shows this phone.
    func tokensUsage(desktopId: String, projectId: String? = nil) async throws -> TokensUsageResult {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.tokensUsage(projectId: projectId)
    }

    /// `task.close` (§8.7): archives the task. It leaves with the next inbox.
    func closeTask(desktopId: String, _ params: TaskCloseParams) async throws -> TaskCloseResult {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.closeTask(params)
    }

    /// `task.land` (§8.15): a stopped landing's Ask agent to fix, Abort or
    /// Retry. The task's new landing (or its leaving) comes with the next inbox.
    func landTask(desktopId: String, _ params: TaskLandParams) async throws -> TaskLandResult {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.landTask(params)
    }

    /// `task.draft.start` (§8.31). The task's chat comes with the next inbox.
    func startDraft(_ ref: TaskRef, prompt: String) async throws {
        guard let connection = connections[ref.desktopId] else { throw DesktopConnectionError.notConnected }
        try await connection.startDraft(taskId: ref.taskId, prompt: prompt)
    }

    /// `task.worktree.cancel` (§8.37). The task's chat, or its draft, comes with the next inbox.
    func cancelWorktree(_ ref: TaskRef) async throws {
        guard let connection = connections[ref.desktopId] else { throw DesktopConnectionError.notConnected }
        try await connection.cancelWorktree(taskId: ref.taskId)
    }

    /// `tab.close` (§8.8). The tab leaves with the next inbox.
    func closeTab(desktopId: String, tabId: String) async throws {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        try await connection.closeTab(tabId: tabId)
    }

    /// `pin.set` (§8.10). The list changes at once and the next inbox
    /// confirms it; a failure puts it back and sets `pinError`.
    func setPin(_ pin: InboxPin, pinned: Bool, desktopId: String) async {
        guard let connection = connections[desktopId] else {
            pinError = DesktopConnectionError.notConnected.localizedDescription
            return
        }
        applyPin(pin, pinned: pinned, desktopId: desktopId)
        do {
            try await connection.setPin(pin, pinned: pinned)
        } catch {
            applyPin(pin, pinned: !pinned, desktopId: desktopId)
            pinError = error.localizedDescription
        }
    }

    private func applyPin(_ pin: InboxPin, pinned: Bool, desktopId: String) {
        guard var inbox = inboxes[desktopId], inbox.isPinned(pin) != pinned else { return }
        if pinned { inbox.pinned.append(pin) } else { inbox.pinned.removeAll { $0.key == pin.key } }
        inboxes[desktopId] = inbox
    }

    // MARK: - Inbox folders (§8.35)

    /// The hosts that keep folders, desktops before servers.
    private var folderHosts: [DesktopRecord] {
        let able = desktops.filter { supports(DesktopFeature.folders, on: $0.id) }
        return able.filter { !$0.isServer } + able.filter(\.isServer)
    }

    /// Every host's folders, in the order the Inbox shows them.
    func inboxFolders() -> [(desktopId: String, folder: InboxFolder)] {
        folderHosts.flatMap { host in (inboxes[host.id]?.folders ?? []).map { (host.id, $0) } }
    }

    /// The hosts whose folders can hold a task: a desktop's task goes in that
    /// desktop's. A server's goes in a desktop's too, where its row shows on
    /// the desktop; in the server's own only while no paired desktop keeps
    /// folders, or when it already has some.
    private func folderHosts(for taskHost: String) -> [String] {
        guard isServer(taskHost) else {
            return supports(DesktopFeature.folders, on: taskHost) ? [taskHost] : []
        }
        let desktops = folderHosts.filter { !$0.isServer }.map(\.id)
        let own = supports(DesktopFeature.folders, on: taskHost)
            && (desktops.isEmpty || inboxes[taskHost]?.folders.isEmpty == false)
        return desktops + (own ? [taskHost] : [])
    }

    /// Whether some host could file the task: Move to folder shows.
    func canFile(_ ref: TaskRef) -> Bool { !folderHosts(for: ref.desktopId).isEmpty }

    /// Whether one of them is reachable: Move to folder is enabled.
    func canFileNow(_ ref: TaskRef) -> Bool { folderHosts(for: ref.desktopId).contains { !isOffline($0) } }

    /// The folders the task can go in.
    func foldersFor(_ ref: TaskRef) -> [(desktopId: String, folder: InboxFolder)] {
        let hosts = folderHosts(for: ref.desktopId)
        return inboxFolders().filter { hosts.contains($0.desktopId) }
    }

    /// The folder the task is in, as the Inbox shows it: the first one naming it.
    func folder(of ref: TaskRef) -> (desktopId: String, folder: InboxFolder)? {
        inboxFolders().first { $0.folder.taskIds.contains(ref.taskId) }
    }

    /// Move to folder: files the task in `folderId` of `host`, out of any other.
    func fileTask(_ ref: TaskRef, in folderId: String, host: String) async {
        do {
            try await updateFolder(.file(taskId: ref.taskId, folderId: folderId), on: host)
            try await takeOut(ref.taskId, except: host)
        } catch {
            folderError = message(for: error, desktopId: host)
        }
    }

    /// Takes the task out of whatever folder it is in.
    func unfileTask(_ ref: TaskRef) async {
        do {
            try await takeOut(ref.taskId, except: nil)
        } catch {
            folderError = message(for: error, desktopId: ref.desktopId)
        }
    }

    /// New folder with the task in it. A desktop that doesn't know a server's
    /// task (it isn't linked to that server) passes it on to the next host.
    func addFolder(named name: String, task ref: TaskRef) async {
        var hosts = folderHosts(for: ref.desktopId).filter { !isOffline($0) }
        if !hosts.contains(ref.desktopId), supports(DesktopFeature.folders, on: ref.desktopId), !hosts.isEmpty { hosts.append(ref.desktopId) }
        guard !hosts.isEmpty else {
            folderError = DesktopConnectionError.desktopOffline.localizedDescription
            return
        }
        for host in hosts {
            do {
                try await updateFolder(.add(name: name, taskIds: [ref.taskId]), on: host)
                try await takeOut(ref.taskId, except: host)
                return
            } catch let error as DesktopConnectionError where error.remoteCode == AppErrorCode.notFound && host != hosts.last {
                continue
            } catch {
                folderError = message(for: error, desktopId: host)
                return
            }
        }
    }

    func renameFolder(_ folderId: String, to name: String, host: String) async {
        do {
            try await updateFolder(.rename(folderId: folderId, name: name), on: host)
        } catch {
            folderError = message(for: error, desktopId: host)
        }
    }

    /// The folder goes; its tasks go back to the Inbox's groups.
    func removeFolder(_ folderId: String, host: String) async {
        do {
            try await updateFolder(.remove(folderId: folderId), on: host)
        } catch {
            folderError = message(for: error, desktopId: host)
        }
    }

    /// Takes the task out of every folder that names it, but `host`'s.
    private func takeOut(_ taskId: String, except host: String?) async throws {
        for other in folderHosts where other.id != host && inboxes[other.id]?.folders.folder(of: taskId) != nil {
            try await updateFolder(.file(taskId: taskId, folderId: nil), on: other.id)
        }
    }

    /// `folder.update` (§8.35). The Inbox changes at once and the next inbox
    /// confirms it; a failure puts it back, unless an inbox has replaced it meanwhile.
    private func updateFolder(_ action: FolderUpdateParams.Action, on host: String) async throws {
        guard let connection = connections[host] else { throw DesktopConnectionError.notConnected }
        let before = inboxes[host]?.folders ?? []
        let applied = before.applying(action, newId: "new-\(UUID().uuidString)")
        inboxes[host]?.folders = applied
        do {
            try await connection.updateFolder(action)
        } catch {
            if inboxes[host]?.folders == applied { inboxes[host]?.folders = before }
            throw error
        }
    }

    /// What to tell the user: the host's own words, or to update a host too old for this.
    private func message(for error: any Error, desktopId: String) -> String {
        if case DesktopConnectionError.remote(AppErrorCode.unsupported, let text) = error, text.isEmpty || text.hasPrefix("Unknown op") {
            return "Update DevTool on \(desktop(desktopId)?.name ?? "the desktop") to do this from the phone."
        }
        return error.localizedDescription
    }

    // MARK: - Task titles (§8.36)

    /// `task.titles`: titles Claude suggests from the conversation. Throws a message to show.
    func taskTitles(_ ref: TaskRef) async throws -> [String] {
        guard let connection = connections[ref.desktopId] else { throw DesktopConnectionError.notConnected }
        do {
            return try await connection.taskTitles(taskId: ref.taskId)
        } catch {
            throw TitleError(message: message(for: error, desktopId: ref.desktopId))
        }
    }

    /// `task.rename`: the new title shows at once and the next inbox confirms it.
    func renameTask(_ ref: TaskRef, to name: String) async throws {
        guard let connection = connections[ref.desktopId] else { throw DesktopConnectionError.notConnected }
        do {
            try await connection.renameTask(taskId: ref.taskId, name: name)
        } catch {
            throw TitleError(message: message(for: error, desktopId: ref.desktopId))
        }
        updateTask(ref) { task in
            var task = task
            task.name = name
            return task
        }
    }

    /// `task.triage` (§8.11). The row moves at once and the next inbox
    /// confirms it. A failure puts it back, unless an inbox has replaced it
    /// meanwhile, and sets `triageError`; a failed `read` is left to the next inbox.
    func triage(_ action: TaskTriageParams.Action, task ref: TaskRef) async {
        guard let connection = connections[ref.desktopId] else {
            if action != .read { triageError = DesktopConnectionError.notConnected.localizedDescription }
            return
        }
        let before = task(ref)?.task
        let applied = updateTask(ref) { $0.applying(action, now: Date()) }
        do {
            try await connection.triage(taskId: ref.taskId, action)
        } catch {
            guard action != .read else { return }
            if let before, let applied, task(ref)?.task == applied { updateTask(ref) { _ in before } }
            triageError = error.localizedDescription
        }
    }

    /// `queue.update` (§8.16), answered by the desktop: the Queue sheet's Add
    /// and Save, which show their own error. Returns the new prompt's id for `add`.
    @discardableResult
    func updateQueue(_ action: QueueUpdateParams.Action, projectId: String, desktopId: String) async throws -> String? {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.updateQueue(projectId: projectId, action)
    }

    /// `queue.update` from a row or a switch: the queue changes at once and the
    /// next inbox confirms it. A failure puts it back, unless an inbox has
    /// replaced it meanwhile, and sets `queueError`.
    func changeQueue(_ action: QueueUpdateParams.Action, projectId: String, desktopId: String) async {
        guard let connection = connections[desktopId] else {
            queueError = DesktopConnectionError.notConnected.localizedDescription
            return
        }
        let before = project(projectId, desktopId: desktopId)
        let applied = updateProject(projectId, desktopId: desktopId) { $0.applying(action) }
        do {
            try await connection.updateQueue(projectId: projectId, action)
        } catch {
            if let before, let applied, project(projectId, desktopId: desktopId) == applied {
                updateProject(projectId, desktopId: desktopId) { _ in before }
            }
            queueError = error.localizedDescription
        }
    }

    /// `queue.run` (§8.16): Run now. The task and the shorter queue come with
    /// the next inbox; a failure sets `queueError`.
    func runQueued(_ itemId: String, projectId: String, desktopId: String) async {
        guard let connection = connections[desktopId] else {
            queueError = DesktopConnectionError.notConnected.localizedDescription
            return
        }
        let key = "\(desktopId)/\(itemId)"
        guard !startingQueued.contains(key) else { return }
        startingQueued.insert(key)
        defer { startingQueued.remove(key) }
        do {
            try await connection.runQueued(projectId: projectId, itemId: itemId)
        } catch {
            queueError = error.localizedDescription
        }
    }

    func isStartingQueued(_ itemId: String, desktopId: String) -> Bool {
        startingQueued.contains("\(desktopId)/\(itemId)")
    }

    // MARK: - Schedules (§8.25)

    /// `schedule.update`, answered by the desktop: the schedule sheet's Save,
    /// which shows its own error. Returns the schedule's id.
    @discardableResult
    func updateSchedule(_ action: ScheduleUpdateParams.Action, projectId: String, desktopId: String) async throws -> String {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.updateSchedule(projectId: projectId, action)
    }

    /// `schedule.update` from a row (Pause, Resume, Delete): the next inbox
    /// shows it; a failure sets `scheduleError`.
    func changeSchedule(_ action: ScheduleUpdateParams.Action, projectId: String, desktopId: String) async {
        do {
            try await updateSchedule(action, projectId: projectId, desktopId: desktopId)
        } catch {
            scheduleError = error.localizedDescription
        }
    }

    /// `schedule.run`: Run now. The task comes with the next inbox; a failure sets `scheduleError`.
    func runSchedule(_ scheduleId: String, projectId: String, desktopId: String) async {
        guard let connection = connections[desktopId] else {
            scheduleError = DesktopConnectionError.notConnected.localizedDescription
            return
        }
        let key = "\(desktopId)/\(scheduleId)"
        guard !startingSchedules.contains(key) else { return }
        startingSchedules.insert(key)
        defer { startingSchedules.remove(key) }
        do {
            try await connection.runSchedule(projectId: projectId, scheduleId: scheduleId)
        } catch {
            scheduleError = error.localizedDescription
        }
    }

    func isStartingSchedule(_ scheduleId: String, desktopId: String) -> Bool {
        startingSchedules.contains("\(desktopId)/\(scheduleId)")
    }

    // MARK: - App runs (§8.19)

    /// `stream.run`: start, stop or restart the stream's app run. The new
    /// `run` comes with the next inbox; a failure (the desktop's message, e.g.
    /// a spawn error) sets `runError`. One action per stream at a time.
    /// `commandId` picks one of the stream's commands (empty: an older
    /// desktop's single one); `taskId` runs it in that task's own worktree
    /// (`stream.run.task`). One action per command at a time.
    func controlRun(_ action: StreamRunParams.Action, projectId: String, streamId: String, commandId: String, desktopId: String, taskId: String? = nil) async {
        guard let connection = connections[desktopId] else {
            runError = DesktopConnectionError.notConnected.localizedDescription
            return
        }
        let key = "\(desktopId)/\(streamId)/\(commandId)"
        guard pendingRuns[key] == nil else { return }
        pendingRuns[key] = action
        defer { pendingRuns[key] = nil }
        do {
            try await connection.controlRun(projectId: projectId, streamId: streamId, action: action, commandId: commandId, taskId: taskId)
        } catch {
            runError = error.localizedDescription
        }
    }

    /// The Run, Stop or Restart in flight for the command, if any.
    func pendingRun(streamId: String, commandId: String, desktopId: String) -> StreamRunParams.Action? {
        pendingRuns["\(desktopId)/\(streamId)/\(commandId)"]
    }

    /// `stream.logs`: the end of a command's run output.
    func runLogs(projectId: String, streamId: String, commandId: String, desktopId: String) async throws -> StreamLogsResult {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.runLogs(projectId: projectId, streamId: streamId, commandId: commandId)
    }

    // MARK: - Push (§8.29)

    /// `stream.push.status` for each stream, all at once. A stream that fails
    /// (`unsupported`: a shell-command project, a detached folder) loses its
    /// Push rather than showing an error nobody asked for.
    func loadPushStatuses(projectId: String, streamIds: [String], desktopId: String) async {
        guard supports(DesktopFeature.streamPush, on: desktopId), let connection = connections[desktopId] else { return }
        await withTaskGroup(of: (String, StreamPushStatus?).self) { group in
            for streamId in streamIds {
                group.addTask { (streamId, try? await connection.streamPushStatus(projectId: projectId, streamId: streamId)) }
            }
            for await (streamId, status) in group {
                pushStatuses["\(desktopId)/\(streamId)"] = status
            }
        }
    }

    func pushStatus(streamId: String, desktopId: String) -> StreamPushStatus? {
        pushStatuses["\(desktopId)/\(streamId)"]
    }

    func isPushing(streamId: String, desktopId: String) -> Bool {
        pushingStreams.contains("\(desktopId)/\(streamId)")
    }

    /// `stream.push`: the result's `message` goes to `pushOutcome` whatever it
    /// says (a failed push is still a result); then the status is asked again
    /// for the new `ahead`. One push per stream at a time.
    func pushStream(projectId: String, streamId: String, desktopId: String) async {
        let key = "\(desktopId)/\(streamId)"
        guard let connection = connections[desktopId] else {
            pushOutcome = PushOutcome(failed: true, message: DesktopConnectionError.notConnected.localizedDescription)
            return
        }
        guard !pushingStreams.contains(key) else { return }
        pushingStreams.insert(key)
        defer { pushingStreams.remove(key) }
        do {
            let result = try await connection.streamPush(projectId: projectId, streamId: streamId)
            pushOutcome = PushOutcome(failed: result.isFailure, message: result.message)
        } catch {
            pushOutcome = PushOutcome(failed: true, message: error.localizedDescription)
        }
        pushStatuses[key] = try? await connection.streamPushStatus(projectId: projectId, streamId: streamId)
    }

    // MARK: - Commands (§8.21)

    /// `stream.commands.get`: the project's own commands (`streamId` nil) or a stream's own.
    func streamCommands(projectId: String, streamId: String?, desktopId: String) async throws -> StreamCommandsResult {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.streamCommands(projectId: projectId, streamId: streamId)
    }

    /// `stream.commands.set`: saves the Commands sheet. The merged commands come with the next inbox.
    func setStreamCommands(_ commands: [StreamCommandEntry], projectId: String, streamId: String?, desktopId: String) async throws {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        try await connection.setStreamCommands(projectId: projectId, streamId: streamId, commands: commands)
    }

    /// `stream.commands.suggest`: what Claude suggests; nothing is saved.
    func suggestStreamCommands(projectId: String, streamId: String?, desktopId: String) async throws -> [SuggestedCommand] {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return try await connection.suggestStreamCommands(projectId: projectId, streamId: streamId)
    }

    // MARK: - Project secrets (§8.32)

    private func secretsConnection(_ desktopId: String) throws -> any DesktopConnection {
        guard let connection = connections[desktopId] else { throw DesktopConnectionError.notConnected }
        return connection
    }

    /// `project.secrets.list`: names, kinds and flags; never a value.
    func projectSecrets(projectId: String, desktopId: String) async throws -> ProjectSecretsList {
        try await secretsConnection(desktopId).projectSecrets(projectId: projectId)
    }

    func setSecretValue(projectId: String, name: String, value: String, confirm: Bool?, desktopId: String) async throws {
        try await secretsConnection(desktopId).setSecretValue(projectId: projectId, name: name, value: value, confirm: confirm)
    }

    func setSecretFile(projectId: String, name: String, target: String, content: Data, confirm: Bool?, desktopId: String) async throws {
        try await secretsConnection(desktopId).setSecretFile(projectId: projectId, name: name, target: target, content: content, confirm: confirm)
    }

    func deleteSecret(projectId: String, name: String, desktopId: String) async throws {
        try await secretsConnection(desktopId).deleteSecret(projectId: projectId, name: name)
    }

    func setSecretConfirm(projectId: String, name: String, confirm: Bool, desktopId: String) async throws {
        try await secretsConnection(desktopId).setSecretConfirm(projectId: projectId, name: name, confirm: confirm)
    }

    func secretImportCandidates(projectId: String, desktopId: String) async throws -> [ProjectSecretImportCandidate] {
        try await secretsConnection(desktopId).secretImportCandidates(projectId: projectId)
    }

    func importSecrets(projectId: String, picks: [(target: String, name: String?)], desktopId: String) async throws -> ProjectSecretsImportResult {
        try await secretsConnection(desktopId).importSecrets(projectId: projectId, picks: picks)
    }

    /// Open secret prompts (§8.32 `secrets`) of every host that answers them
    /// from the phone, oldest first, each with its project and task when the
    /// inbox has them.
    func secretPrompts() -> [SecretPrompt] {
        desktops
            .filter { supports(DesktopFeature.secretAnswer, on: $0.id) }
            .flatMap { desktop -> [SecretPrompt] in
                guard let inbox = inboxes[desktop.id] else { return [] }
                return inbox.secrets.map { request in
                    let project = inbox.projects.first { $0.id == request.projectId }
                    return SecretPrompt(desktopId: desktop.id, request: request, project: project,
                                        task: project?.tasks.first { $0.id == request.taskId })
                }
            }
            .sorted { $0.request.createdAt < $1.request.createdAt }
    }

    /// `secret.answer`. Throws the host's refusal (the prompt stays open);
    /// the prompt leaves with the next inbox.
    func answerSecret(_ prompt: SecretPrompt, _ answer: SecretAnswer) async throws {
        try await secretsConnection(prompt.desktopId).answerSecret(requestId: prompt.request.id, answer: answer)
    }

    private func project(_ projectId: String, desktopId: String) -> InboxProject? {
        inboxes[desktopId]?.projects.first { $0.id == projectId }
    }

    @discardableResult
    private func updateProject(_ projectId: String, desktopId: String, _ change: (InboxProject) -> InboxProject) -> InboxProject? {
        guard var inbox = inboxes[desktopId], let p = inbox.projects.firstIndex(where: { $0.id == projectId }) else { return nil }
        let next = change(inbox.projects[p])
        inbox.projects[p] = next
        inboxes[desktopId] = inbox
        return next
    }

    /// Opening an unread task reads it on the desktop too (§8.3).
    func markRead(_ ref: TaskRef) {
        guard supports(DesktopFeature.taskTriage, on: ref.desktopId), !isOffline(ref.desktopId),
              task(ref)?.task.unread == true else { return }
        Task { await triage(.read, task: ref) }
    }

    @discardableResult
    private func updateTask(_ ref: TaskRef, _ change: (InboxTask) -> InboxTask) -> InboxTask? {
        guard var inbox = inboxes[ref.desktopId] else { return nil }
        for p in inbox.projects.indices {
            guard let t = inbox.projects[p].tasks.firstIndex(where: { $0.id == ref.taskId }) else { continue }
            let next = change(inbox.projects[p].tasks[t])
            inbox.projects[p].tasks[t] = next
            inboxes[ref.desktopId] = inbox
            return next
        }
        return nil
    }

    // MARK: - Chat cache

    func cachedChat(_ route: ChatRoute) async -> CachedChat? {
        await Task.detached(priority: .userInitiated) { [chatCache, desktopId = route.desktopId, tabId = route.tabId] in
            chatCache.load(desktopId: desktopId, tabId: tabId)
        }.value
    }

    /// Keeps `view` as the chat's offline transcript, unless the desktop was forgotten meanwhile.
    func cacheChat(_ view: ChatView, desktopId: String) {
        guard desktop(desktopId) != nil else { return }
        chatCache.save(CachedChat(desktopId: desktopId, view: view))
    }

    func forget(_ desktopId: String) {
        push?.forget(desktopId)
        if let connection = connections.removeValue(forKey: desktopId) {
            Task { await connection.stop() }
        }
        listeners.removeValue(forKey: desktopId)?.cancel()
        desktops.removeAll { $0.id == desktopId }
        inboxes.removeValue(forKey: desktopId)
        states.removeValue(forKey: desktopId)
        store.saveDesktops(desktops)
        store.deleteInbox(for: desktopId)
        chatCache.deleteAll(desktopId: desktopId)
        prunedTabs[desktopId] = nil
    }

    private func attach(_ connection: any DesktopConnection, desktopId: String) {
        connections[desktopId] = connection
        listeners[desktopId]?.cancel()
        listeners[desktopId] = Task { [weak self] in
            for await event in connection.events {
                guard let self else { return }
                self.handle(event, from: desktopId)
            }
        }
        Task { await connection.start() }
    }

    private func handle(_ event: DesktopConnectionEvent, from desktopId: String) {
        switch event {
        case .state(let state):
            states[desktopId] = state
            if case .offline(let lastSeen?) = state { updateLastSeen(lastSeen, for: desktopId) }
            if state == .online {
                updateLastSeen(Date(), for: desktopId)
                // Each `.online` is a fresh handshake that ended `ok` (§7.4).
                push?.sessionEstablished(desktopId)
            }
        case .inbox(let received):
            // The Inbox's Secrets group answers a host that lists secret.answer (§8.32).
            let inbox = supports(DesktopFeature.secretAnswer, on: desktopId) ? received.answeringSecretsOnPhone() : received
            inboxes[desktopId] = inbox
            store.saveInbox(inbox, for: desktopId)
            // Cached chats go with their tabs.
            let tabs = Set(inbox.projects.flatMap(\.tasks).flatMap(\.tabs).map(\.id))
            if prunedTabs[desktopId] != tabs {
                prunedTabs[desktopId] = tabs
                chatCache.prune(desktopId: desktopId, keeping: tabs)
            }
            if let index = desktops.firstIndex(where: { $0.id == desktopId }),
               desktops[index].name != inbox.desktop.name, !inbox.desktop.name.isEmpty {
                desktops[index].name = inbox.desktop.name
                store.saveDesktops(desktops)
            }
        case .lastSeen(let date):
            updateLastSeen(date, for: desktopId)
        case .features(let features):
            let sorted = features.sorted()
            if let index = desktops.firstIndex(where: { $0.id == desktopId }), desktops[index].features != sorted {
                desktops[index].features = sorted
                store.saveDesktops(desktops)
            }
        case .hostKind(let kind):
            if let index = desktops.firstIndex(where: { $0.id == desktopId }), desktops[index].hostKind != kind {
                desktops[index].hostKind = kind
                store.saveDesktops(desktops)
            }
        case .pairing(.revoked):
            states[desktopId] = .revoked
        case .pairing:
            break
        }
    }

    private func updateLastSeen(_ date: Date, for desktopId: String) {
        guard let index = desktops.firstIndex(where: { $0.id == desktopId }) else { return }
        // Avoid rewriting the file for sub-minute changes.
        if let old = desktops[index].lastSeen, abs(old.timeIntervalSince(date)) < 60 { return }
        desktops[index].lastSeen = date
        store.saveDesktops(desktops)
    }

    // MARK: - Notification actions

    /// Answers a permission prompt from a notification action (§7.7): connects
    /// to the desktop if needed, waits for a session and sends `chat.answer`.
    /// `gone` (already answered) counts as done. Gives up at `deadline`.
    func answerFromNotification(desktopId: String, tabId: String, promptId: String, allow: Bool, deadline: ContinuousClock.Instant) async -> Bool {
        guard desktop(desktopId) != nil else { return false }
        connectAll()
        let answer: ChatAnswer = allow ? .allow(always: false) : .deny(message: nil)
        let clock = ContinuousClock()
        while clock.now < deadline {
            if let connection = connections[desktopId], state(of: desktopId) == .online {
                let remaining = deadline - clock.now
                do {
                    try await connection.answerChat(tabId: tabId, promptId: promptId, answer: answer, timeout: min(remaining, .seconds(15)))
                    return true
                } catch let error as DesktopConnectionError {
                    switch error {
                    case .remote(AppErrorCode.gone, _):
                        return true
                    case .notConnected, .desktopOffline, .connectionLost:
                        break // wait for the next session
                    default:
                        return false
                    }
                } catch {
                    return false
                }
            }
            switch state(of: desktopId) {
            case .revoked, .unknownDevice, .incompatible: return false
            default: break
            }
            try? await Task.sleep(for: .milliseconds(250))
        }
        return false
    }

    // MARK: - Pairing

    func presentPairing() {
        cancelPairingConnection()
        pairing = .scanning(error: nil)
    }

    /// Handles a scanned, pasted or opened `devtool://pair` link.
    func handlePairingLink(_ string: String) {
        do {
            let invite = try PairingInvite.parse(string, now: Date())
            cancelPairingConnection()
            pairing = .confirm(invite)
        } catch {
            pairing = .scanning(error: error.localizedDescription)
        }
    }

    func confirmPairing(_ invite: PairingInvite) {
        guard !invite.isExpired() else {
            pairing = .scanning(error: PairingInviteError.expired.localizedDescription)
            return
        }
        cancelPairingConnection()
        pairing = .waiting(invite)
        let connection = factory.pairingConnection(for: invite, deviceName: UIDevice.current.name)
        pairingConnection = connection
        // One consumer for the whole life of the connection: pairing events
        // first, then (once accepted) the normal desktop session.
        pairingListener = Task { [weak self] in
            var adopted = false
            for await event in connection.events {
                guard let self else { return }
                if adopted {
                    self.handle(event, from: invite.desktopId)
                    continue
                }
                switch self.handlePairingEvent(event, invite: invite, connection: connection) {
                case .pending: continue
                case .adopted: adopted = true
                case .finished: return
                }
            }
        }
        Task { await connection.start() }
    }

    private enum PairingEventOutcome { case pending, adopted, finished }

    private func handlePairingEvent(_ event: DesktopConnectionEvent, invite: PairingInvite, connection: any DesktopConnection) -> PairingEventOutcome {
        switch event {
        case .pairing(.accepted(let name)):
            let record = DesktopRecord(invite: invite, keysReference: KeychainStore.deviceIdentityLabel, name: name)
            desktops.removeAll { $0.id == record.id }
            desktops.append(record)
            store.saveDesktops(desktops)
            states[record.id] = .handshaking
            if let old = connections.removeValue(forKey: record.id) {
                Task { await old.stop() }
            }
            listeners.removeValue(forKey: record.id)?.cancel()
            // The accepted pairing connection keeps running as the desktop's session.
            connections[record.id] = connection
            listeners[record.id] = pairingListener
            pairingListener = nil
            pairingConnection = nil
            pairing = .paired(name: name)
            return .adopted
        case .pairing(.rejected), .pairing(.revoked), .state(.revoked):
            pairing = .failed("\(invite.desktopName) declined the pairing request.")
            cancelPairingConnection()
            return .finished
        case .state(.incompatible(let updateDesktop)):
            pairing = .failed(updateDesktop ? "Update DevTool on \(invite.desktopName) to pair." : "Update this app to pair with \(invite.desktopName).")
            cancelPairingConnection()
            return .finished
        case .state(.unknownDevice):
            pairing = .failed("\(invite.desktopName) didn't recognise this phone. Show a new pairing code.")
            cancelPairingConnection()
            return .finished
        case .state(.failed(let message)):
            pairing = .failed(message)
            cancelPairingConnection()
            return .finished
        case .state(.offline):
            pairing = .failed("\(invite.desktopName) isn't reachable through the relay.")
            cancelPairingConnection()
            return .finished
        default:
            return .pending
        }
    }

    func dismissPairing() {
        cancelPairingConnection()
        pairing = nil
    }

    private func cancelPairingConnection() {
        pairingListener?.cancel()
        pairingListener = nil
        if let connection = pairingConnection {
            pairingConnection = nil
            Task { await connection.stop() }
        }
    }
}

struct TaskRef: Hashable, Sendable, Identifiable {
    var desktopId: String
    var taskId: String
    var id: String { "\(desktopId)/\(taskId)" }
}

/// Why a title couldn't be had or set, in words for the user.
struct TitleError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// An open secret prompt (§8.32) with where it comes from, for the Inbox's Secrets group.
struct SecretPrompt: Identifiable, Equatable {
    let desktopId: String
    let request: InboxSecretRequest
    let project: InboxProject?
    let task: InboxTask?

    var id: String { "\(desktopId)/\(request.id)" }
    var taskRef: TaskRef { TaskRef(desktopId: desktopId, taskId: request.taskId) }
}

/// A claude-chat tab: the conversation a task opens on.
struct ChatRoute: Hashable, Sendable {
    var desktopId: String
    var tabId: String
}

enum PairingPhase: Equatable {
    case scanning(error: String?)
    case confirm(PairingInvite)
    case waiting(PairingInvite)
    case paired(name: String)
    case failed(String)
}

// MARK: - Mock data

extension AppModel {
    static let mockOnlineId = "4f1c2b9e7d6a53108e2f9c4b1a7d3e60"
    static let mockOfflineId = "9a8b7c6d5e4f30211203f4e5d6c7b8a9"

    /// Two paired desktops: one live (mock connection), one offline with a
    /// cached inbox. `offlineIsServer` (`-mockServer`) makes the offline one a
    /// DevTool server, as its last hello would have.
    static func mock(offlineIsServer: Bool = false) -> AppModel {
        let now = Date()
        let lastSeen = now.addingTimeInterval(-47 * 60)
        let relay = URL(string: "wss://relay.devtool.awantech.sk")!
        let online = DesktopRecord(
            id: mockOnlineId, name: "join3r-mbp", relayURL: relay,
            desktopX25519PublicKey: Data(repeating: 1, count: 32).base64URLEncodedString,
            desktopEd25519PublicKey: Data(repeating: 2, count: 32).base64URLEncodedString,
            keysReference: KeychainStore.deviceIdentityLabel,
            pairedAt: now.addingTimeInterval(-86_400 * 3), lastSeen: now
        )
        let offline = DesktopRecord(
            id: mockOfflineId, name: "studio-mini", relayURL: relay,
            desktopX25519PublicKey: Data(repeating: 3, count: 32).base64URLEncodedString,
            desktopEd25519PublicKey: Data(repeating: 4, count: 32).base64URLEncodedString,
            keysReference: KeychainStore.deviceIdentityLabel,
            pairedAt: now.addingTimeInterval(-86_400 * 10), lastSeen: lastSeen,
            hostKind: offlineIsServer ? .server : nil
        )
        var cached = MockInbox.sample(desktopId: mockOfflineId, desktopName: "studio-mini", now: lastSeen)
        cached.projects = [
            InboxProject(id: "p-ml", name: "model-eval", emoji: "🧪", tasks: [
                InboxTask(id: "t-bench", name: "benchmark-suite", lastInteractedAt: lastSeen.unixMilliseconds - 300_000, tabs: [
                    InboxTab(id: "o-1", type: .claude, title: "Claude Code", status: .working, since: lastSeen.unixMilliseconds - 600_000, activity: "Running pytest", topic: "Speed up the benchmark suite"),
                    InboxTab(id: "o-2", type: .terminal, title: "zsh", status: .idle, since: lastSeen.unixMilliseconds - 900_000),
                    InboxTab(id: "o-3", type: .claudeChat, title: "Claude", status: .attention, since: lastSeen.unixMilliseconds - 120_000,
                             activity: "Wants to run pytest", topic: "Why is eval-42 flaky?"),
                ]),
            ]),
        ]
        cached.folders = []
        let store = InMemoryAppStore(desktops: [online, offline], inboxes: [mockOfflineId: cached])
        let factory = MockDesktopConnectionFactory(acceptAfter: .seconds(2), offline: [mockOfflineId: lastSeen])
        // The offline desktop's chat was opened before: its transcript shows read-only.
        let transcript = ChatView(
            tabId: "o-3", title: "Claude",
            status: ChatStatus(busy: true, turnStartedAt: lastSeen.unixMilliseconds - 180_000, process: .running),
            items: [
                ChatItem(id: "o3-u1", .user(text: "Run the benchmark suite against the new tokenizer and compare with last week.", images: nil, queued: false, failed: false)),
                ChatItem(id: "o3-a1", .text(markdown: "I'll run `pytest benchmarks/ -k tokenizer` and diff the results against `results/2026-09-23.json`.", streaming: false)),
                ChatItem(id: "o3-t1", .tool(ChatTool(name: "Bash", summary: "pytest benchmarks/ -k tokenizer", status: .waiting, hasDetail: true))),
            ],
            prompts: [ChatPrompt(id: "o3-p1", .permission(ChatPermission(
                toolName: "Bash", title: "Run a shell command", summary: "pytest benchmarks/ -k tokenizer",
                detail: "pytest benchmarks/ -k tokenizer\n\ncwd: ~/code/model-eval", canAlwaysAllow: true)))]
        )
        let chatCache = InMemoryChatCacheStore([CachedChat(desktopId: mockOfflineId, view: transcript, savedAt: lastSeen)])
        return AppModel(factory: factory, store: store, chatCache: chatCache)
    }
}

/// A push's outcome for the alert (§8.29).
struct PushOutcome: Equatable {
    /// Not `pushed` or `nothing`, or no answer at all.
    var failed: Bool
    var message: String
}
