import Foundation

/// What the app knows about a paired desktop. Persisted by the app; handed to
/// a `DesktopConnectionFactory` to resume a session.
public struct DesktopRecord: Codable, Sendable, Equatable, Identifiable {
    /// Desktop device ID (spec §1).
    public var id: String
    public var name: String
    public var relayURL: URL
    /// b64u raw X25519 public key of the desktop (Noise static, needed for IK).
    public var desktopX25519PublicKey: String
    /// b64u raw Ed25519 public key of the desktop.
    public var desktopEd25519PublicKey: String
    /// Keychain label (see `KeychainStore`) of this phone's identity used for
    /// the pairing. M1 uses one identity per phone, so this is usually
    /// `KeychainStore.deviceIdentityLabel`.
    public var keysReference: String
    public var pairedAt: Date
    public var lastSeen: Date?
    /// The `features` of the desktop's last hello (§8.1), kept so an offline
    /// desktop still shows what it can do. nil until the first session.
    public var features: [String]?
    /// Desktop or DevTool server, from the last hello's `app` (§4.3), kept so
    /// an offline server still shows as one. nil (a record from before servers,
    /// or no session yet) reads as a desktop.
    public var hostKind: HostKind?

    public init(
        id: String,
        name: String,
        relayURL: URL,
        desktopX25519PublicKey: String,
        desktopEd25519PublicKey: String,
        keysReference: String,
        pairedAt: Date = Date(),
        lastSeen: Date? = nil,
        features: [String]? = nil,
        hostKind: HostKind? = nil
    ) {
        self.id = id
        self.name = name
        self.relayURL = relayURL
        self.desktopX25519PublicKey = desktopX25519PublicKey
        self.desktopEd25519PublicKey = desktopEd25519PublicKey
        self.keysReference = keysReference
        self.pairedAt = pairedAt
        self.lastSeen = lastSeen
        self.features = features
        self.hostKind = hostKind
    }

    /// The peer is a headless DevTool server rather than the desktop app.
    public var isServer: Bool { hostKind == .server }

    /// Whether the desktop's last hello listed `feature` (`DesktopFeature`).
    public func supports(_ feature: String) -> Bool {
        features?.contains(feature) ?? false
    }

    public init(invite: PairingInvite, keysReference: String, name: String? = nil) {
        self.init(
            id: invite.desktopId,
            name: name ?? invite.desktopName,
            relayURL: invite.relayURL,
            desktopX25519PublicKey: invite.desktopX25519PublicKey.base64URLEncodedString,
            desktopEd25519PublicKey: invite.desktopEd25519PublicKey.base64URLEncodedString,
            keysReference: keysReference
        )
    }
}

/// Connection state of one desktop as the phone sees it.
public enum ConnectionState: Sendable, Equatable {
    /// Not started, or stopped by the app.
    case idle
    /// Opening the relay socket / authenticating.
    case connecting
    /// Relay is up, Noise handshake in flight.
    case handshaking
    /// Pairing handshake answered `pending`: the user has to Accept on the desktop.
    case awaitingApproval
    /// Session established; inbox events flow.
    case online
    /// Relay reports the desktop offline (or the relay is unreachable).
    case offline(lastSeen: Date?)
    /// The desktop revoked this phone, or rejected the pairing.
    case revoked
    /// Version mismatch (`incompatible`); `updateDesktop` says which side is older.
    case incompatible(updateDesktop: Bool)
    /// The desktop doesn't know this phone any more (`unknown-device`).
    case unknownDevice
    case failed(String)

    public var isOnline: Bool { self == .online }
}

/// Outcome of a pairing attempt, from the handshake result and the `pairing` app event.
public enum PairingStatus: Sendable, Equatable {
    case pending
    case accepted(desktopName: String)
    case rejected
    case revoked
}

/// Everything a connection reports. One consumer (the app model) reads `events`.
public enum DesktopConnectionEvent: Sendable, Equatable {
    case state(ConnectionState)
    /// A full inbox replacement (from `inbox.get` or an `inbox` event).
    case inbox(Inbox)
    case pairing(PairingStatus)
    /// Relay presence update for the desktop (`peer` with `lastSeen`).
    case lastSeen(Date)
    /// The `features` of the desktop's hello (§8.1), sent just before each
    /// `.online`.
    case features(Set<String>)
    /// Desktop or DevTool server, from the hello's `app` (§4.3), sent with
    /// `.features` just before each `.online`.
    case hostKind(HostKind)
}

/// A live link to one desktop through the relay.
///
/// The app creates one per paired desktop (or one for an in-flight pairing)
/// via a `DesktopConnectionFactory`, calls `start()`, and reads `events` until
/// the stream finishes. `stop()` closes the link and finishes the stream.
///
/// The relay/Noise implementation lands in `DevToolKit/Relay`; the app only
/// depends on this protocol, so swapping `MockDesktopConnection` for the real
/// one is a factory change.
public protocol DesktopConnection: AnyObject, Sendable {
    /// Desktop device ID this connection talks to.
    var desktopId: String { get }
    /// Connection state, inbox and pairing updates. Single consumer.
    var events: AsyncStream<DesktopConnectionEvent> { get }
    /// Connects (and, for a pairing connection, runs the pair handshake).
    func start() async
    /// Disconnects and finishes `events`.
    func stop() async
    /// Asks the desktop for a fresh inbox (`inbox.get`). The result also
    /// arrives on `events`. Throws when the desktop is not reachable.
    func refresh() async throws
    /// The app came to the foreground: reconnect now instead of waiting out
    /// the relay backoff (§8.3), and retry a handshake that is backing off.
    func reconnectNow() async

    /// Sends `{ t:"req", id, op, params }` and waits for the matching `res`.
    /// Returns `result` on `ok:true`; throws `DesktopConnectionError.remote`
    /// for `ok:false`, `.timeout` when no answer comes within `timeout`,
    /// `.connectionLost` when the session drops first, and `.notConnected` /
    /// `.desktopOffline` when there is no session to send on.
    func request(_ op: String, params: JSONValue?, timeout: Duration) async throws -> JSONValue

    /// A new stream of chat events and session changes. Any number of
    /// subscribers; each gets every event from the moment it subscribes, and
    /// the stream ends with `stop()`.
    func chatEvents() async -> AsyncStream<ChatStreamEvent>
}

/// What a chat subscriber sees (`DesktopConnection.chatEvents()`).
public enum ChatStreamEvent: Sendable, Equatable {
    /// An `evt chat` from the desktop (for any tab; filter by `tabId`).
    case chat(ChatEvent)
    /// A session with the desktop was (re)established. Subscriptions made on
    /// an earlier session are gone, so an open chat must `chat.open` again.
    case sessionStarted
    /// The session ended (desktop offline, relay reconnecting, …).
    case sessionLost
}

extension DesktopConnection {
    /// Default request timeout (§6.3 ops).
    public static var defaultRequestTimeout: Duration { .seconds(15) }

    public func request(_ op: String, params: JSONValue? = nil) async throws -> JSONValue {
        try await request(op, params: params, timeout: Self.defaultRequestTimeout)
    }

    private func decode<T>(_ value: JSONValue, _ parse: (JSONValue) throws(ProtocolError) -> T) throws -> T {
        do {
            return try parse(value)
        } catch {
            throw DesktopConnectionError.badResponse(error.message)
        }
    }

    // MARK: Chat (§6.3)

    /// `chat.open`: subscribes this phone to the tab's chat events (one open
    /// chat per phone) and returns the windowed view with its `seq`.
    public func openChat(tabId: String) async throws -> ChatOpenResult {
        let result = try await request(ChatOp.open, params: .object(["tabId": .string(tabId)]))
        return try decode(result, ChatOpenResult.parse)
    }

    public func closeChat(tabId: String) async throws {
        _ = try await request(ChatOp.close, params: .object(["tabId": .string(tabId)]))
    }

    /// `chat.earlier`: up to `limit` (≤ 100) items before `before`.
    public func earlierChatItems(tabId: String, before itemId: String, limit: Int? = nil) async throws -> ChatEarlierResult {
        var params: JSONObject = ["tabId": .string(tabId), "before": .string(itemId)]
        if let limit { params["limit"] = .int(Int64(max(1, min(limit, ChatOp.maxEarlierLimit)))) }
        let result = try await request(ChatOp.earlier, params: .object(params))
        return try decode(result, ChatEarlierResult.parse)
    }

    /// `chat.send`: `text` is at most 32000 chars. `images` go only to a
    /// desktop that lists `send.images`, `mode` only to one that lists `chat.queue`.
    public func sendChat(tabId: String, text: String, images: [SentImage] = [], mode: ChatSendMode? = nil) async throws {
        guard text.count <= ChatOp.maxSendLength else {
            throw DesktopConnectionError.remote(code: AppErrorCode.badRequest, message: "Messages are limited to \(ChatOp.maxSendLength) characters.")
        }
        let params = ChatParams.send(tabId: tabId, text: text, images: images, mode: mode)
        // Pictures take a while to go through the relay.
        _ = try await request(ChatOp.send, params: params.json, timeout: images.isEmpty ? Self.defaultRequestTimeout : .seconds(60))
    }

    /// `chat.answer`. An already-answered prompt throws `.remote(code: "gone")`.
    public func answerChat(tabId: String, promptId: String, answer: ChatAnswer, timeout: Duration? = nil) async throws {
        _ = try await request(ChatOp.answer, params: .object([
            "tabId": .string(tabId), "promptId": .string(promptId), "answer": answer.json,
        ]), timeout: timeout ?? Self.defaultRequestTimeout)
    }

    public func interruptChat(tabId: String) async throws {
        _ = try await request(ChatOp.interrupt, params: .object(["tabId": .string(tabId)]))
    }

    /// `task.new` (§8.4): a new task in the project's stream `streamId` (nil:
    /// the stream the project was last used in), named after `prompt`, whose
    /// Claude chat starts on it. The desktop answers once the prompt is sent,
    /// which includes starting Claude, so this waits longer than other ops; a
    /// retry after a timeout could make a second task.
    /// `images` go only to a desktop that lists `task.images`, `start` only
    /// to one that lists `task.busy`, `streamFolder` only to one that lists
    /// `task.folder`, `agent` only to one that lists `task.agent`,
    /// `model` only to one that lists `task.model`; a queued
    /// task answers once it is added.
    public func newTask(projectId: String, streamId: String? = nil, prompt: String, agent: String? = nil, mode: String? = nil, model: String? = nil, images: [SentImage] = [], start: TaskNewParams.Start? = nil, streamFolder: Bool = false) async throws -> TaskNewResult {
        guard prompt.utf16.count <= ChatOp.maxSendLength else {
            throw DesktopConnectionError.remote(code: AppErrorCode.badRequest, message: "Prompts are limited to \(ChatOp.maxSendLength) characters.")
        }
        let params = TaskNewParams(projectId: projectId, streamId: streamId, prompt: prompt, agent: agent, mode: mode, model: model, images: images, start: start, streamFolder: streamFolder)
        let result = try await request(TaskOp.new, params: params.json, timeout: .seconds(60))
        return try decode(result, TaskNewResult.parse)
    }

    /// `task.close` (§8.7): archive the task. A working agent or unsaved edits
    /// come back as `.blocked` until the phone confirms with the matching flag.
    /// A task with a worktree of its own lands first; one that doesn't land
    /// comes back as `.landing` and stays open.
    /// Stopping the task's tabs can take a moment, so this waits longer than
    /// other ops.
    public func closeTask(_ params: TaskCloseParams) async throws -> TaskCloseResult {
        let result = try await request(TaskOp.close, params: params.json, timeout: .seconds(60))
        return try decode(result, TaskCloseResult.parse)
    }

    /// `task.land` (§8.15): Ask agent to fix, Abort or Retry on a task whose
    /// landing stopped. A retry can land (and so close) the task, which takes
    /// git a while, so this waits as long as `closeTask`.
    public func landTask(_ params: TaskLandParams) async throws -> TaskLandResult {
        let result = try await request(TaskOp.land, params: params.json, timeout: .seconds(60))
        return try decode(result, TaskLandResult.parse)
    }

    /// `task.draft.start` (§8.31): start a draft task with `prompt`. Making its
    /// worktree can take git a while, so this waits as long as `closeTask`.
    public func startDraft(taskId: String, prompt: String) async throws {
        _ = try await request(TaskOp.startDraft, params: .object(["taskId": .string(taskId), "prompt": .string(prompt)]), timeout: .seconds(60))
    }

    /// `task.worktree.cancel` (§8.37). What became of the task comes with the next inbox.
    public func cancelWorktree(taskId: String) async throws {
        _ = try await request(TaskOp.cancelWorktree, params: .object(["taskId": .string(taskId)]))
    }

    /// `tab.close` (§8.8): close one agent or terminal tab; the task stays.
    public func closeTab(tabId: String) async throws {
        _ = try await request(TaskOp.closeTab, params: .object(["tabId": .string(tabId)]))
    }

    /// `pin.set` (§8.10): pin or unpin a project, a stream or a task. The new
    /// list comes back in the next inbox.
    public func setPin(_ pin: InboxPin, pinned: Bool) async throws {
        _ = try await request(TaskOp.setPin, params: PinSetParams(pin: pin, pinned: pinned).json)
    }

    /// `folder.update` (§8.35), behind `DesktopFeature.folders`. Returns the
    /// folder's id (a new one's for `add`); nil for a task taken out of any.
    @discardableResult
    public func updateFolder(_ action: FolderUpdateParams.Action) async throws -> String? {
        let result = try await request(TaskOp.updateFolder, params: FolderUpdateParams(action).json)
        return try decode(result, FolderUpdateParams.parseResult)
    }

    /// `task.titles` (§8.36), behind `DesktopFeature.taskTitles`: the desktop
    /// asks Claude, which reads the conversation for a while. Its refusals
    /// (Claude turned off, nothing said yet) come with a message to show.
    public func taskTitles(taskId: String) async throws -> [String] {
        let result = try await request(TaskOp.titles, params: .object(["taskId": .string(taskId)]), timeout: .seconds(45))
        return try decode(result, TaskTitlesResult.parse)
    }

    /// `task.rename` (§8.36), behind `DesktopFeature.taskTitles`.
    public func renameTask(taskId: String, name: String) async throws {
        _ = try await request(TaskOp.rename, params: TaskRenameParams(taskId: taskId, name: name).json)
    }

    /// `task.triage` (§8.11): mark a task read or unread, snooze or unsnooze
    /// it. The new state comes back in the next inbox.
    public func triage(taskId: String, _ action: TaskTriageParams.Action) async throws {
        _ = try await request(TaskOp.triage, params: TaskTriageParams(taskId: taskId, action: action).json)
    }

    /// `queue.update` (§8.16): one edit to the project's queue. Returns the new
    /// prompt's id for `add`; the queue comes back in the next inbox.
    @discardableResult
    public func updateQueue(projectId: String, _ action: QueueUpdateParams.Action) async throws -> String? {
        let result = try await request(TaskOp.updateQueue, params: QueueUpdateParams(projectId: projectId, action: action).json)
        return try decode(result, QueueUpdateResult.parse).itemId
    }

    /// `queue.run` (§8.16): start a queued prompt now as a new task in its
    /// stream. Returns the task's ID. A worktree stream makes the task's
    /// worktree first, so this waits as long as `newTask`.
    @discardableResult
    public func runQueued(projectId: String, itemId: String) async throws -> String {
        let result = try await request(TaskOp.runQueued, params: QueueRunParams(projectId: projectId, itemId: itemId).json, timeout: .seconds(60))
        return try decode(result, QueueRunResult.parse).taskId
    }

    /// `schedule.update` (§8.25): one edit to the project's schedules. Returns
    /// the schedule's id; the schedules come back in the next inbox.
    @discardableResult
    public func updateSchedule(projectId: String, _ action: ScheduleUpdateParams.Action) async throws -> String {
        let result = try await request(TaskOp.updateSchedule, params: ScheduleUpdateParams(projectId: projectId, action: action).json)
        return try decode(result) { (v) throws(ProtocolError) in try Fields(v, "result").str("scheduleId") }
    }

    /// `schedule.run` (§8.25): start a run of the schedule now. Returns the task's ID.
    @discardableResult
    public func runSchedule(projectId: String, scheduleId: String) async throws -> String {
        let result = try await request(TaskOp.runSchedule, params: ScheduleRunParams(projectId: projectId, scheduleId: scheduleId).json, timeout: .seconds(60))
        return try decode(result, QueueRunResult.parse).taskId
    }

    /// `stream.new` (§8.12): a new stream at the end of the project's list,
    /// on a new worktree (`branch` nil: made from the name; `baseBranch` nil:
    /// the desktop's default base) or in the project folder. Returns its ID;
    /// the stream shows up in the next inbox. A worktree means git (over SSH
    /// for a remote project), so this waits longer than other ops.
    public func newStream(projectId: String, name: String, worktree: Bool, branch: String? = nil, baseBranch: String? = nil) async throws -> String {
        let params = StreamNewParams(projectId: projectId, name: name, worktree: worktree, branch: branch, baseBranch: baseBranch)
        let result = try await request(TaskOp.newStream, params: params.json, timeout: .seconds(60))
        return try decode(result, StreamNewResult.parse).streamId
    }

    /// `stream.run` (§8.19): start, stop or restart the stream's app run.
    /// Answers once the process started (or ended, for `stop`); the new `run`
    /// arrives in the next inbox. Stop waits up to the desktop's grace period
    /// and a remote project may have to connect over SSH first, so this waits
    /// longer than other ops.
    /// `commandId` picks one of the stream's commands (`stream.run.commands`;
    /// nil or empty means its first); `taskId` runs it in that task's own
    /// worktree (`stream.run.task`).
    public func controlRun(projectId: String, streamId: String, action: StreamRunParams.Action, commandId: String? = nil, taskId: String? = nil) async throws {
        let params = StreamRunParams(projectId: projectId, streamId: streamId, action: action,
                                     commandId: commandId?.isEmpty == false ? commandId : nil, taskId: taskId)
        _ = try await request(TaskOp.streamRun, params: params.json, timeout: .seconds(60))
    }

    /// `stream.logs` (§8.19): the end of the stream's app run output, as plain text.
    public func runLogs(projectId: String, streamId: String, commandId: String? = nil) async throws -> StreamLogsResult {
        let params = StreamLogsParams(projectId: projectId, streamId: streamId, commandId: commandId?.isEmpty == false ? commandId : nil)
        let result = try await request(TaskOp.streamLogs, params: params.json, timeout: .seconds(20))
        return try decode(result, StreamLogsResult.parse)
    }

    /// `stream.push.status` (§8.29): where the stream's branch stands against
    /// its remote, as last fetched. Nothing is fetched, so it is quick.
    public func streamPushStatus(projectId: String, streamId: String) async throws -> StreamPushStatus {
        let result = try await request(TaskOp.streamPushStatus, params: StreamPushParams(projectId: projectId, streamId: streamId).json)
        return try decode(result, StreamPushStatus.parse)
    }

    /// `stream.push` (§8.29): push the stream's branch. The desktop answers once
    /// git has finished, at most two minutes; a failed push is still a result.
    public func streamPush(projectId: String, streamId: String) async throws -> StreamPushResult {
        let result = try await request(TaskOp.streamPush, params: StreamPushParams(projectId: projectId, streamId: streamId).json,
                                       timeout: .seconds(150))
        return try decode(result, StreamPushResult.parse)
    }

    /// `stream.commands.get` (§8.21): the project's own commands (`streamId`
    /// nil) or a stream's own, with the project's as `inherited`.
    public func streamCommands(projectId: String, streamId: String? = nil) async throws -> StreamCommandsResult {
        let result = try await request(TaskOp.streamCommandsGet, params: StreamCommandsParams(projectId: projectId, streamId: streamId).json)
        return try decode(result, StreamCommandsResult.parse)
    }

    /// `stream.commands.set` (§8.21): replace that list. The streams' merged
    /// `commands` come back in the next inbox.
    public func setStreamCommands(projectId: String, streamId: String? = nil, commands: [StreamCommandEntry]) async throws {
        let params = StreamCommandsSetParams(projectId: projectId, streamId: streamId, commands: commands)
        _ = try await request(TaskOp.streamCommandsSet, params: params.json)
    }

    // MARK: Project secrets (§8.32)

    /// `project.secrets.list`: the project's secrets on its host, without values.
    public func projectSecrets(projectId: String) async throws -> ProjectSecretsList {
        let result = try await request(ProjectSecretOp.list, params: ProjectSecretParams.project(projectId))
        return try decode(result, ProjectSecretsList.parse)
    }

    /// `project.secrets.setValue`: add or replace a value. `confirm` nil keeps
    /// a replaced one's flag (a new one takes the host's default).
    @discardableResult
    public func setSecretValue(projectId: String, name: String, value: String, confirm: Bool? = nil) async throws -> ProjectSecret {
        let result = try await request(ProjectSecretOp.setValue,
                                       params: ProjectSecretParams.setValue(projectId: projectId, name: name, value: value, confirm: confirm))
        return try decode(result, ProjectSecret.parseSetResult)
    }

    /// `project.secrets.setFile`: add or replace a file secret. A file of up
    /// to 1 MiB goes base64, so this waits longer than other ops.
    @discardableResult
    public func setSecretFile(projectId: String, name: String, target: String, content: Data, confirm: Bool? = nil) async throws -> ProjectSecret {
        let params = ProjectSecretParams.setFile(projectId: projectId, name: name, target: target, content: content, confirm: confirm)
        let result = try await request(ProjectSecretOp.setFile, params: params, timeout: .seconds(60))
        return try decode(result, ProjectSecret.parseSetResult)
    }

    public func deleteSecret(projectId: String, name: String) async throws {
        _ = try await request(ProjectSecretOp.delete, params: ProjectSecretParams.delete(projectId: projectId, name: name))
    }

    public func setSecretConfirm(projectId: String, name: String, confirm: Bool) async throws {
        _ = try await request(ProjectSecretOp.setConfirm, params: ProjectSecretParams.setConfirm(projectId: projectId, name: name, confirm: confirm))
    }

    /// `project.secrets.importCandidates`: files on the project's host worth importing.
    public func secretImportCandidates(projectId: String) async throws -> [ProjectSecretImportCandidate] {
        let result = try await request(ProjectSecretOp.importCandidates, params: ProjectSecretParams.project(projectId), timeout: .seconds(30))
        return try decode(result, ProjectSecretImportCandidate.parseList)
    }

    /// `project.secrets.import`: the host reads the picked files itself.
    public func importSecrets(projectId: String, picks: [(target: String, name: String?)]) async throws -> ProjectSecretsImportResult {
        let result = try await request(ProjectSecretOp.import, params: ProjectSecretParams.import(projectId: projectId, picks: picks), timeout: .seconds(60))
        return try decode(result, ProjectSecretsImportResult.parse)
    }

    /// `secret.answer`: Allow or Deny an approval, or give the value an agent
    /// asked for. The prompt leaves with the next inbox.
    public func answerSecret(requestId: String, answer: SecretAnswer) async throws {
        _ = try await request(ProjectSecretOp.answer, params: SecretAnswer.params(requestId: requestId, answer: answer), timeout: .seconds(30))
    }

    /// How long Suggest with Claude may take: the desktop gives Claude 3
    /// minutes, plus the relay round trip.
    public static var suggestCommandsTimeout: Duration { .seconds(210) }

    /// `stream.commands.suggest` (§8.21): what Claude suggests for that list,
    /// told what is saved there now. Nothing is saved. Claude reads the
    /// project first, so this waits up to `suggestCommandsTimeout`.
    public func suggestStreamCommands(projectId: String, streamId: String? = nil) async throws -> [SuggestedCommand] {
        let result = try await request(TaskOp.streamCommandsSuggest, params: StreamCommandsParams(projectId: projectId, streamId: streamId).json,
                                       timeout: Self.suggestCommandsTimeout)
        return try decode(result, StreamCommandsSuggestResult.parse).commands
    }

    /// `project.new` (§8.18): a folder `name` in the desktop's projects folder,
    /// `git init` in it, and a project for it. Returns its ID; the project
    /// shows up in the next inbox. Throws `.remote(code: "unsupported")` when
    /// the desktop has no projects folder set, `bad-request` for a name that
    /// can't be a new folder there (the message says why).
    public func newProject(name: String) async throws -> String {
        let result = try await request(TaskOp.newProject, params: ProjectNewParams(name: name).json, timeout: .seconds(30))
        return try decode(result, ProjectNewResult.parse).projectId
    }

    /// `tokens.usage` (§8.22): the agents' tokens by day, agent and model,
    /// for one project or (nil) every project the desktop shows this phone.
    /// The desktop may read new session files first, so this waits longer
    /// than other ops.
    public func tokensUsage(projectId: String? = nil) async throws -> TokensUsageResult {
        let result = try await request(TaskOp.tokensUsage, params: TokensUsageParams(projectId: projectId).json, timeout: .seconds(60))
        return try decode(result, TokensUsageResult.parse)
    }

    /// `branches.list` (§8.13): the project's local branches for the From
    /// picker, and the one to pick first. Throws `.remote(code: "unsupported")`
    /// for a project that can't have worktrees (a shell-command project).
    public func listBranches(projectId: String) async throws -> BranchesListResult {
        let result = try await request(TaskOp.listBranches, params: .object(["projectId": .string(projectId)]), timeout: .seconds(30))
        return try decode(result, BranchesListResult.parse)
    }

    /// `chat.settings` (§8.5): change the chat's permission mode, model,
    /// effort or Fast tier as the desktop's pickers do. Nil leaves a field as
    /// it is; "" for `model` or `effort` goes back to the default. `fast` only
    /// for a desktop that lists `chat.fast`. The new values come back in the
    /// next `evt chat`.
    public func updateChatSettings(tabId: String, mode: String? = nil, model: String? = nil, effort: String? = nil,
                                   fast: Bool? = nil) async throws {
        let params = ChatSettingsParams(tabId: tabId, mode: mode, model: model, effort: effort, fast: fast)
        _ = try await request(ChatOp.settings, params: params.json)
    }

    /// Returns nil when the cached bytes are current.
    public func chatArtifact(tabId: String, itemId: String, known: String?) async throws -> Data? {
        var params: JSONObject = ["tabId": .string(tabId), "itemId": .string(itemId)]
        if let known { params["known"] = .string(known) }
        let result = try await request(DesktopFeature.chatArtifact, params: .object(params), timeout: .seconds(60))
        return try decode(result) { (value) throws(ProtocolError) in
            try ChatArtifact.payload(value, known: known)
        }
    }

    /// `chat.image` (§8.9): one image a tool result carried, its longest side
    /// at most `maxSide` pixels. Full-size images can take a while to encode
    /// and arrive in several fragments, so this waits longer than other ops.
    public func chatImage(tabId: String, itemId: String, index: Int, maxSide: Int) async throws -> ChatImageResult {
        let params = ChatImageParams(tabId: tabId, itemId: itemId, index: index, maxSide: maxSide)
        let result = try await request(ChatOp.image, params: params.json, timeout: .seconds(60))
        return try decode(result, ChatImageResult.parse)
    }

    /// `chat.commands` (§8.14): the composer's `/` menu. Empty until Claude has
    /// reported its commands.
    public func chatCommands(tabId: String) async throws -> [ChatCommand] {
        let result = try await request(ChatOp.commands, params: ChatTabParams(tabId: tabId).json)
        return try decode(result, ChatCommandsResult.parse).commands
    }

    /// `chat.btw` (§8.14): a side question, answered from the conversation
    /// without joining it. Claude may have to start first, so this waits long.
    public func askSideQuestion(tabId: String, question: String) async throws -> ChatBtwResult {
        guard question.utf16.count <= ChatOp.maxBtwLength else {
            throw DesktopConnectionError.remote(code: AppErrorCode.badRequest, message: "Questions are limited to \(ChatOp.maxBtwLength) characters.")
        }
        let params = ChatBtwParams(tabId: tabId, question: question)
        let result = try await request(ChatOp.btw, params: params.json, timeout: .seconds(180))
        return try decode(result, ChatBtwResult.parse)
    }

    /// `chat.bash` (§8.17): runs `command` in the chat's shell. Answers once it
    /// started; the command and its output arrive as a chat item.
    public func runBash(tabId: String, command: String) async throws {
        guard command.utf16.count <= ChatOp.maxBashLength else {
            throw DesktopConnectionError.remote(code: AppErrorCode.badRequest, message: "Commands are limited to \(ChatOp.maxBashLength) characters.")
        }
        _ = try await request(ChatOp.bash, params: ChatBashParams(tabId: tabId, command: command).json)
    }

    /// `chat.fork` (§8.27): a sibling task whose conversation stops after the
    /// agent reply `itemId`, idle. Making its worktree takes git a while.
    public func forkChat(tabId: String, itemId: String) async throws -> ChatForkResult {
        let result = try await request(ChatOp.fork, params: ChatForkParams(tabId: tabId, itemId: itemId).json, timeout: .seconds(120))
        return try decode(result, ChatForkResult.parse)
    }

    /// `chat.queue` (§8.24): edits, removes or sends now one queued message. One
    /// that already went out (or was removed) throws `.remote(code: "gone")`.
    public func queueChat(tabId: String, id: String, action: ChatQueueParams.Action, text: String? = nil) async throws {
        if let text, text.utf16.count > ChatOp.maxSendLength {
            throw DesktopConnectionError.remote(code: AppErrorCode.badRequest, message: "Messages are limited to \(ChatOp.maxSendLength) characters.")
        }
        _ = try await request(ChatOp.queue, params: ChatQueueParams(tabId: tabId, id: id, action: action, text: text).json)
    }

    /// `chat.task.stop` (§8.20): stops one of the chat's tasks. Its new status
    /// arrives with a later chat event.
    public func stopChatTask(tabId: String, taskId: String) async throws {
        _ = try await request(ChatOp.stopTask, params: ChatTaskStopParams(tabId: tabId, taskId: taskId).json)
    }

    /// `chat.search` (§8.23): which items of the whole chat match `query`, and how often.
    public func searchChat(tabId: String, query: String) async throws -> ChatSearchResult {
        let result = try await request(ChatOp.search, params: ChatSearchParams(tabId: tabId, query: String(query.prefix(ChatOp.maxSearchLength))).json)
        return try decode(result, ChatSearchResult.parse)
    }

    /// `chat.permissions` (§8.14): the allow, ask and deny rules of the chat's
    /// settings files. A remote project answers `.remote(code: "unsupported")`.
    public func chatPermissions(tabId: String) async throws -> [ChatPermissionSource] {
        let result = try await request(ChatOp.permissions, params: ChatTabParams(tabId: tabId).json)
        return try decode(result, ChatPermissionsResult.parse).sources
    }

    /// `chat.permissions.update` (§8.14): add or remove one rule; returns the
    /// sources read again.
    public func updateChatPermission(_ params: ChatPermissionsUpdateParams) async throws -> [ChatPermissionSource] {
        let result = try await request(ChatOp.permissionsUpdate, params: params.json)
        return try decode(result, ChatPermissionsResult.parse).sources
    }

    /// `chat.plugins` (§8.28): the plugins installed for the chat's folder and the
    /// marketplace plugins matching `query`. A remote project answers `.remote(code: "unsupported")`.
    public func chatPlugins(tabId: String, query: String? = nil) async throws -> ChatPluginsResult {
        let trimmed = query?.trimmingCharacters(in: .whitespacesAndNewlines)
        let search = trimmed.flatMap { $0.isEmpty ? nil : String($0.prefix(ChatOp.maxPluginQueryLength)) }
        let result = try await request(ChatOp.plugins, params: ChatPluginsParams(tabId: tabId, query: search).json, timeout: .seconds(60))
        return try decode(result, ChatPluginsResult.parse)
    }

    /// `chat.plugins.change` (§8.28): install, remove, enable or disable one plugin,
    /// then the desktop reloads the chat's plugins. An install can clone a repository.
    public func changeChatPlugin(_ params: ChatPluginsChangeParams) async throws -> ChatPluginsChangeResult {
        let result = try await request(ChatOp.pluginsChange, params: params.json, timeout: .seconds(200))
        return try decode(result, ChatPluginsChangeResult.parse)
    }

    /// `chat.codex.permissions` (§8.33): a Codex chat's mode, reviewer and sandbox.
    public func chatCodexPermissions(tabId: String) async throws -> ChatCodexPermissions {
        let result = try await request(ChatOp.codexPermissions, params: ChatTabParams(tabId: tabId).json, timeout: .seconds(60))
        return try decode(result, ChatCodexPermissions.parse)
    }

    /// `chat.codex.permissions.update` (§8.33): one change, applied to the running thread; returns them read again.
    public func updateChatCodexPermissions(_ params: ChatCodexPermissionsUpdateParams) async throws -> ChatCodexPermissions {
        let result = try await request(ChatOp.codexPermissionsUpdate, params: params.json, timeout: .seconds(60))
        return try decode(result, ChatCodexPermissions.parse)
    }

    /// `chat.detail`: a tool's full input/result, or a truncated item's full text.
    public func chatDetail(tabId: String, itemId: String) async throws -> ChatDetail {
        let result = try await request(ChatOp.detail, params: .object(["tabId": .string(tabId), "itemId": .string(itemId)]))
        return try decode(result, ChatDetail.parse)
    }
}

/// Creates connections. The app picks an implementation at launch.
public protocol DesktopConnectionFactory: Sendable {
    /// A connection that resumes an existing pairing (`kind: "resume"`).
    func connection(for desktop: DesktopRecord) -> any DesktopConnection
    /// A connection that pairs using a scanned invite (`kind: "pair"`).
    /// It reports `.pairing(.pending)` and later `.pairing(.accepted)` or
    /// `.pairing(.rejected)`; once accepted it stays open as a normal session.
    func pairingConnection(for invite: PairingInvite, deviceName: String) -> any DesktopConnection
}

public enum DesktopConnectionError: Error, Sendable, Equatable, LocalizedError {
    case notConnected
    case desktopOffline
    /// `res` with `ok:false`. `code` is an open string (`AppErrorCode`).
    case remote(code: String, message: String)
    /// No `res` within the request timeout.
    case timeout
    /// The session dropped before the `res` arrived.
    case connectionLost
    /// The `res` result didn't have the op's shape.
    case badResponse(String)

    /// The `error.code` of a remote failure.
    public var remoteCode: String? {
        if case .remote(let code, _) = self { return code }
        return nil
    }

    public var errorDescription: String? {
        switch self {
        case .notConnected: "Not connected to the desktop."
        case .desktopOffline: "The desktop is offline."
        case .remote(let code, let message):
            if !message.isEmpty { message } else {
                switch code {
                case AppErrorCode.notFound: "Not found on the desktop."
                case AppErrorCode.gone: "Already answered."
                case AppErrorCode.unsupported: "The desktop doesn't support this. Update DevTool."
                case AppErrorCode.notAuthorized: "The desktop hasn't accepted this phone yet."
                default: "The desktop reported an error (\(code))."
                }
            }
        case .timeout: "The desktop didn't answer in time."
        case .connectionLost: "The connection to the desktop dropped."
        case .badResponse: "Unexpected answer from the desktop."
        }
    }
}
