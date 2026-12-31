import Foundation

/// A full snapshot of one desktop's projects, streams, tasks and agent tabs
/// (spec §4.4). Every `inbox` event replaces the previous one.
///
/// Decoding is tolerant: unknown fields are ignored, unknown enum values map
/// to `.unknown`, and a missing array decodes as empty.
public struct Inbox: Codable, Sendable, Equatable {
    public var desktop: InboxDesktop
    /// Unix milliseconds.
    public var generatedAt: Int64
    public var projects: [InboxProject]
    /// The desktop sidebar's Pinned list, in its order (§4.4).
    public var pinned: [InboxPin]
    /// The Inbox's folders, in the desktop's order (§8.35).
    public var folders: [InboxFolder]
    /// Claude plan limits per account, in the desktop's order (§4.4 `limits`);
    /// nil when the desktop knows no account or doesn't send them.
    public var limits: [InboxPlanLimit]?
    /// Codex's ChatGPT plan limits per account (§4.4 `codexLimits`), each
    /// with `isCodex` set; nil when the desktop knows none or doesn't send them.
    public var codexLimits: [InboxPlanLimit]?
    /// The agents New task can start on this desktop, its default first
    /// (§4.4 `agents`, `task.agent`); empty from a desktop that only starts Claude.
    public var agents: [InboxAgent]
    /// Project moves the desktop drives, oldest first (§8.30 `moves`).
    public var moves: [InboxMove]
    /// The host's open secret prompts, oldest first (§8.32 `secrets`).
    public var secrets: [InboxSecretRequest]

    public init(desktop: InboxDesktop, generatedAt: Int64, projects: [InboxProject], pinned: [InboxPin] = [], folders: [InboxFolder] = [],
                limits: [InboxPlanLimit]? = nil, codexLimits: [InboxPlanLimit]? = nil, agents: [InboxAgent] = [], moves: [InboxMove] = [], secrets: [InboxSecretRequest] = []) {
        self.desktop = desktop
        self.generatedAt = generatedAt
        self.projects = projects
        self.pinned = pinned
        self.folders = folders
        self.limits = limits
        self.codexLimits = codexLimits?.map { $0.asCodex() }
        self.agents = agents
        self.moves = moves
        self.secrets = secrets
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        desktop = try c.decode(InboxDesktop.self, forKey: .desktop)
        generatedAt = try c.decodeIfPresent(Int64.self, forKey: .generatedAt) ?? 0
        projects = try c.decodeIfPresent([InboxProject].self, forKey: .projects) ?? []
        pinned = try c.decodeIfPresent([InboxPin].self, forKey: .pinned) ?? []
        folders = (try? c.decodeIfPresent([InboxFolder].self, forKey: .folders)) ?? []
        // A malformed account drops only itself.
        limits = (try? c.decodeIfPresent([LossyPlanLimit].self, forKey: .limits))?.compactMap(\.value)
        codexLimits = (try? c.decodeIfPresent([LossyPlanLimit].self, forKey: .codexLimits))?.compactMap { $0.value?.asCodex() }
        // An agent this build doesn't know is skipped: it couldn't send it.
        agents = ((try? c.decodeIfPresent([InboxAgent].self, forKey: .agents)) ?? []).filter { TaskOp.agentModes[$0.agent] != nil }
        moves = (try? c.decodeIfPresent([InboxMove].self, forKey: .moves)) ?? []
        secrets = (try? c.decodeIfPresent([InboxSecretRequest].self, forKey: .secrets)) ?? []
    }

    public var generatedDate: Date { Date(unixMilliseconds: generatedAt) }

    /// Whether the desktop's Pinned list holds exactly this pin: a project
    /// pin, a stream pin, or a task pin (matched by task, whatever stream it
    /// names). A task of a pinned stream is not pinned by itself.
    public func isPinned(_ pin: InboxPin) -> Bool {
        pinned.contains { $0.key == pin.key }
    }

    /// The pins this inbox can show, in order. A pin whose project, stream or
    /// task isn't here is skipped (§4.4).
    public var resolvedPins: [ResolvedPin] {
        pinned.compactMap { pin in
            guard let project = projects.first(where: { $0.id == pin.projectId }) else { return nil }
            if let taskId = pin.taskId {
                guard let task = project.tasks.first(where: { $0.id == taskId }) else { return nil }
                return .task(task, project: project)
            }
            if let streamId = pin.streamId {
                guard let stream = project.streams.first(where: { $0.id == streamId }) else { return nil }
                return .stream(stream, project: project)
            }
            return .project(project)
        }
    }
}

/// An agent New task can start on a desktop (§4.4 `agents`), with the modes
/// it can start in, in the desktop picker's order.
public struct InboxAgent: Codable, Sendable, Equatable, Identifiable, Hashable {
    public struct Mode: Codable, Sendable, Equatable, Hashable {
        public var value: String
        public var label: String
        public init(value: String, label: String) {
            self.value = value
            self.label = label
        }
    }

    /// `claude`, `codex`, `pi`, `gemini` or `vibe`.
    public var agent: String
    public var modes: [Mode]
    /// The models it can start on (`task.model`), without a "Default" row: the
    /// phone adds that. Empty when the desktop knows none.
    public var models: [ChatModelOption]
    /// The label of the model it starts on when none is picked, where the desktop can tell.
    public var defaultModel: String?
    public var id: String { agent }

    public init(agent: String, modes: [Mode] = [], models: [ChatModelOption] = [], defaultModel: String? = nil) {
        self.agent = agent
        self.modes = modes
        self.models = models
        self.defaultModel = defaultModel
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        agent = try c.decode(String.self, forKey: .agent)
        // Only the modes the phone may send for this agent.
        let known = TaskOp.agentModes[agent] ?? []
        modes = ((try? c.decodeIfPresent([Mode].self, forKey: .modes)) ?? []).filter { known.contains($0.value) }
        models = (try? c.decodeIfPresent([ChatModelOption].self, forKey: .models)) ?? []
        defaultModel = (try? c.decodeIfPresent(String.self, forKey: .defaultModel)) ?? nil
    }

    /// Match desktop Quick Task when supported. Otherwise let the desktop choose.
    public var initialTaskMode: String? {
        guard agent == "codex", modes.contains(where: { $0.value == "ask-review" }) else { return nil }
        return "ask-review"
    }

    /// "Claude", "Codex", "Pi", "Antigravity", "Vibe".
    public var name: String {
        switch agent {
        case "claude": "Claude"
        case "codex": "Codex"
        case "pi": "Pi"
        case "gemini": "Antigravity"
        case "vibe": "Vibe"
        default: agent.capitalized
        }
    }
}

/// One project move a desktop drives (§8.30 `moves`): status only, the phone
/// starts, stops or cancels nothing.
public struct InboxMove: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var projectId: String
    /// The project's name as the move knows it (it may be in no inbox now).
    public var projectName: String
    /// Host names: "This Mac" for the desktop, else the server's name.
    public var from: String
    public var to: String
    /// `waiting`, `packing`, `sending`, `applying`, `switching`, `paused`,
    /// `done`, `failed` or `cancelled`; a newer desktop's state is kept and reads as moving.
    public var state: String
    /// Whole percent of the step it is on (`sending`, `applying`).
    public var percent: Int?
    /// `waiting`: the tasks still working.
    public var working: Int?
    /// `paused`: why; `failed`/`cancelled`: what went wrong.
    public var message: String?
    /// Unix milliseconds.
    public var updatedAt: Int64

    public init(id: String, projectId: String, projectName: String, from: String, to: String, state: String,
                percent: Int? = nil, working: Int? = nil, message: String? = nil, updatedAt: Int64) {
        self.id = id
        self.projectId = projectId
        self.projectName = projectName
        self.from = from
        self.to = to
        self.state = state
        self.percent = percent
        self.working = working
        self.message = message
        self.updatedAt = updatedAt
    }

    /// The move is over: done, failed or cancelled.
    public var isFinished: Bool { ["done", "failed", "cancelled"].contains(state) }
    /// The move is over and the project is on `to`.
    public var isDone: Bool { state == "done" }
    /// Something the user has to look at on the desktop.
    public var needsLook: Bool { state == "paused" || state == "failed" }

    /// One line for the project's tile, row or screen: "Moving to Lab — 45%",
    /// "Move to Lab paused", "Move to Lab failed: …", "Moved to Lab".
    public var statusText: String {
        switch state {
        case "waiting":
            if let working, working > 0 {
                return "Moving to \(to) — waiting for \(working) \(working == 1 ? "task" : "tasks")"
            }
            return "Moving to \(to) — stopping tasks"
        case "packing": return "Moving to \(to) — packing"
        case "sending": return percent.map { "Moving to \(to) — \($0)%" } ?? "Moving to \(to) — sending"
        case "applying": return percent.map { "Moving to \(to) — setting up, \($0)%" } ?? "Moving to \(to) — setting up"
        case "switching": return "Moving to \(to) — finishing"
        case "paused": return message.map { "Move to \(to) paused: \($0)" } ?? "Move to \(to) paused"
        case "failed": return message.map { "Move to \(to) failed: \($0)" } ?? "Move to \(to) failed"
        case "cancelled": return "Move to \(to) cancelled"
        case "done": return "Moved to \(to)"
        default: return "Moving to \(to)"
        }
    }

    /// The move to show for a project from every host's inbox (a project keeps
    /// its id when it moves): a running one first, else the latest finished one.
    public static func current(for projectId: String, in moves: [InboxMove]) -> InboxMove? {
        let mine = moves.filter { $0.projectId == projectId }
        return mine.filter { !$0.isFinished }.max(by: { $0.updatedAt < $1.updatedAt })
            ?? mine.max(by: { $0.updatedAt < $1.updatedAt })
    }
}

/// One Claude account's plan limits (§4.4 `limits`), or one ChatGPT
/// account's for Codex (`codexLimits`, `isCodex`).
public struct InboxPlanLimit: Codable, Sendable, Equatable {
    /// The Claude (or ChatGPT) login email.
    public var account: String
    /// A ChatGPT login (Codex), from `codexLimits`. Not on the wire: the
    /// list it came in says it.
    public var isCodex: Bool = false
    /// Subscription type: "max", "pro", "team"…
    public var plan: String?
    public var fiveHour: ChatLimitWindow?
    public var sevenDay: ChatLimitWindow?
    /// Per-model weekly windows (Fable…), in claude.ai's order.
    public var models: [ChatModelLimitWindow]

    public init(account: String, plan: String? = nil, fiveHour: ChatLimitWindow? = nil, sevenDay: ChatLimitWindow? = nil,
                models: [ChatModelLimitWindow] = []) {
        self.account = account
        self.plan = plan
        self.fiveHour = fiveHour
        self.sevenDay = sevenDay
        self.models = models
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        account = try c.decode(String.self, forKey: .account)
        guard !account.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .account, in: c, debugDescription: "account is empty")
        }
        plan = try c.decodeIfPresent(String.self, forKey: .plan)
        fiveHour = try c.decodeIfPresent(ChatLimitWindow.self, forKey: .fiveHour)
        sevenDay = try c.decodeIfPresent(ChatLimitWindow.self, forKey: .sevenDay)
        models = ((try? c.decodeIfPresent([LossyModelLimit].self, forKey: .models)) ?? []).compactMap(\.value)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(account, forKey: .account)
        try c.encodeIfPresent(plan, forKey: .plan)
        try c.encodeIfPresent(fiveHour, forKey: .fiveHour)
        try c.encodeIfPresent(sevenDay, forKey: .sevenDay)
        if !models.isEmpty { try c.encode(models, forKey: .models) }
    }

    private enum CodingKeys: String, CodingKey { case account, plan, fiveHour, sevenDay, models }

    /// The same limit marked as a ChatGPT login (Codex).
    public func asCodex() -> InboxPlanLimit {
        var limit = self
        limit.isCodex = true
        return limit
    }

    /// Tells a Claude login from a ChatGPT one with the same email.
    public var key: String { isCodex ? "codex:\(account)" : account }

    /// Whose plan it is: "Claude" or "Codex".
    public var agentName: String { isCodex ? "Codex" : "Claude" }

    /// The part of the email before "@", or the whole email when another
    /// account of the same agent in `all` shares that part.
    public func shortName(among all: [InboxPlanLimit]) -> String {
        let short = Self.short(account)
        let clash = all.contains { $0.isCodex == isCodex && $0.account != account && Self.short($0.account) == short }
        return clash ? account : short
    }

    private static func short(_ email: String) -> String {
        guard let at = email.firstIndex(of: "@"), at > email.startIndex else { return email }
        return String(email[..<at])
    }

    /// The reset the tile counts down to: the 5-hour window's, or the weekly
    /// one's when there is no 5-hour window; nil once it has passed.
    public func nextReset(now: Date) -> Int64? {
        guard let resetsAt = (fiveHour ?? sevenDay)?.resetsAt, resetsAt > now.unixMilliseconds else { return nil }
        return resetsAt
    }
}

extension InboxPlanLimit {
    /// Every desktop's accounts in one list: Claude's, then Codex's, each
    /// first seen first, an account two desktops send taken from the newer inbox.
    public static func merged(_ inboxes: [Inbox]) -> [InboxPlanLimit] {
        var order: [String] = []
        var newest: [String: (at: Int64, limit: InboxPlanLimit)] = [:]
        for codex in [false, true] {
            for inbox in inboxes {
                for limit in (codex ? inbox.codexLimits : inbox.limits) ?? [] {
                    if let held = newest[limit.key] {
                        if inbox.generatedAt > held.at { newest[limit.key] = (inbox.generatedAt, limit) }
                    } else {
                        order.append(limit.key)
                        newest[limit.key] = (inbox.generatedAt, limit)
                    }
                }
            }
        }
        return order.compactMap { newest[$0]?.limit }
    }
}

/// Decodes an account this build can't read as nil, so one bad entry drops only itself.
struct LossyModelLimit: Decodable {
    let value: ChatModelLimitWindow?
    init(from decoder: any Decoder) throws {
        let model = try? ChatModelLimitWindow(from: decoder)
        value = model?.name.isEmpty == false ? model : nil
    }
}

struct LossyPlanLimit: Decodable {
    let value: InboxPlanLimit?
    init(from decoder: any Decoder) throws { value = try? InboxPlanLimit(from: decoder) }
}

/// One entry of the desktop's Pinned list: a project, one of its streams
/// (`streamId`), or one of its tasks (`taskId`, with the stream holding it).
public struct InboxPin: Codable, Sendable, Hashable {
    public var projectId: String
    public var streamId: String?
    public var taskId: String?

    public init(projectId: String, streamId: String? = nil, taskId: String? = nil) {
        self.projectId = projectId
        self.streamId = streamId
        self.taskId = taskId
    }

    public static func project(_ project: InboxProject) -> InboxPin { InboxPin(projectId: project.id) }
    public static func stream(_ stream: InboxStream, in project: InboxProject) -> InboxPin {
        InboxPin(projectId: project.id, streamId: stream.id)
    }
    public static func task(_ task: InboxTask, in project: InboxProject) -> InboxPin {
        InboxPin(projectId: project.id, streamId: task.streamId, taskId: task.id)
    }

    /// What the pin names, as the desktop's `pinnedItemKey`: a task pin is the
    /// task's whatever stream it names.
    public var key: String {
        if let taskId { return "task:\(projectId):\(taskId)" }
        if let streamId { return "stream:\(projectId):\(streamId)" }
        return "project:\(projectId)"
    }
}

/// A pin matched to what it names in the inbox.
public enum ResolvedPin: Sendable, Equatable, Identifiable {
    case project(InboxProject)
    case stream(InboxStream, project: InboxProject)
    case task(InboxTask, project: InboxProject)

    public var id: String {
        switch self {
        case .project(let project): "project:\(project.id)"
        case .stream(let stream, let project): "stream:\(project.id):\(stream.id)"
        case .task(let task, let project): "task:\(project.id):\(task.id)"
        }
    }
}

public struct InboxDesktop: Codable, Sendable, Equatable {
    public var id: String
    public var name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct InboxProject: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var emoji: String?
    public var remote: Bool
    /// Open streams in the desktop sidebar's order, `main` first, empty ones included.
    public var streams: [InboxStream]
    /// The stream the project was last used in: New task's default.
    public var lastStreamId: String?
    public var lastUsedAt: Int64?
    /// Open tasks, stream by stream.
    public var tasks: [InboxTask]
    /// Project Home's queued prompts, first to run first (§4.4, §8.16).
    public var queue: [InboxQueuedPrompt]
    /// Prompts the desktop runs again every hour/day/week as a new task (§4.4, §8.25).
    public var schedules: [InboxSchedule]
    /// The project's folder is gone from the desktop (§4.4): New task there would fail.
    public var missingFolder: Bool
    /// The project is moving away from this host (§8.30): nothing new starts in it.
    public var moving: Bool

    public init(id: String, name: String, emoji: String? = nil, remote: Bool = false,
                streams: [InboxStream] = [], lastStreamId: String? = nil, tasks: [InboxTask],
                queue: [InboxQueuedPrompt] = [], schedules: [InboxSchedule] = [], missingFolder: Bool = false,
                moving: Bool = false) {
        self.id = id
        self.name = name
        self.emoji = emoji
        self.remote = remote
        self.streams = streams
        self.lastStreamId = lastStreamId
        self.tasks = tasks
        self.queue = queue
        self.schedules = schedules
        self.missingFolder = missingFolder
        self.moving = moving
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        emoji = try c.decodeIfPresent(String.self, forKey: .emoji)
        remote = try c.decodeIfPresent(Bool.self, forKey: .remote) ?? false
        streams = try c.decodeIfPresent([InboxStream].self, forKey: .streams) ?? []
        lastUsedAt = try c.decodeIfPresent(Int64.self, forKey: .lastUsedAt)
        lastStreamId = try c.decodeIfPresent(String.self, forKey: .lastStreamId)
        tasks = try c.decodeIfPresent([InboxTask].self, forKey: .tasks) ?? []
        queue = try c.decodeIfPresent([InboxQueuedPrompt].self, forKey: .queue) ?? []
        schedules = (try? c.decodeIfPresent([InboxSchedule].self, forKey: .schedules)) ?? []
        missingFolder = (try? c.decodeIfPresent(Bool.self, forKey: .missingFolder)) == true
        moving = (try? c.decodeIfPresent(Bool.self, forKey: .moving)) == true
    }

    /// The queued prompts that run in `stream`, in queue order.
    public func queue(in stream: InboxStream) -> [InboxQueuedPrompt] {
        queue.filter { $0.streamId == stream.id }
    }

    /// The `main` stream (the project folder).
    public var mainStream: InboxStream? {
        streams.first(where: \.isMain) ?? streams.first
    }

    /// New task's default stream: the one last used, else `main` (§8.3).
    public var defaultStream: InboxStream? {
        streams.first(where: { $0.id == lastStreamId }) ?? mainStream
    }

    /// The tasks of one stream, in the desktop's order.
    public func tasks(in stream: InboxStream) -> [InboxTask] {
        tasks.filter { $0.streamId == stream.id }
    }

    /// The task list grouped by stream, in `streams` order. Streams with no
    /// task are left out; a task naming a stream that isn't listed gets a
    /// group of its own at the end (it shouldn't happen).
    public var streamGroups: [(stream: InboxStream, tasks: [InboxTask])] {
        var groups: [(stream: InboxStream, tasks: [InboxTask])] = streams.compactMap { stream in
            let list = self.tasks(in: stream)
            return list.isEmpty ? nil : (stream, list)
        }
        let known = Set(streams.map(\.id))
        for task in tasks where !known.contains(task.streamId) {
            if let i = groups.firstIndex(where: { $0.stream.id == task.streamId }) {
                groups[i].tasks.append(task)
            } else {
                groups.append((InboxStream(id: task.streamId, name: task.streamName), [task]))
            }
        }
        return groups
    }
}

/// A line of work in a project (§4.4), e.g. `main`, `0.5.0`, `bugfixes`.
public struct InboxStream: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    /// The project's default stream (its folder); it can't be closed.
    public var isMain: Bool
    /// Set on a worktree stream: its branch.
    public var branch: String?
    /// `main` only: its new tasks get worktrees of their own (§4.4 `taskWorktrees`).
    public var taskWorktrees: Bool
    /// The stream starts its next queued prompt by itself (§8.16).
    public var queueAutoRun: Bool
    /// The task its queue started last, while that task holds the queue up.
    public var queueTaskId: String?
    /// The command its app run starts (§8.19); nil when it has none.
    public var runCommand: String?
    /// Its app run since the desktop started (§8.19); nil when it hasn't run.
    public var run: InboxStreamRun?
    /// Every command it can run, in order (`stream.run.commands`); empty from an older desktop.
    public var commands: [InboxRunCommand]
    /// Each command's run since the desktop started (`stream.run.commands`), in the order they first ran.
    public var runs: [InboxCommandRun]

    public init(id: String, name: String, isMain: Bool = false, branch: String? = nil,
                taskWorktrees: Bool = false, queueAutoRun: Bool = false, queueTaskId: String? = nil,
                runCommand: String? = nil, run: InboxStreamRun? = nil,
                commands: [InboxRunCommand] = [], runs: [InboxCommandRun] = []) {
        self.id = id
        self.name = name
        self.isMain = isMain
        self.branch = branch
        self.taskWorktrees = taskWorktrees
        self.queueAutoRun = queueAutoRun
        self.queueTaskId = queueTaskId
        self.runCommand = runCommand
        self.run = run
        self.commands = commands
        self.runs = runs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        isMain = (try? c.decodeIfPresent(Bool.self, forKey: .isMain)) == true
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        taskWorktrees = (try? c.decodeIfPresent(Bool.self, forKey: .taskWorktrees)) == true
        queueAutoRun = (try? c.decodeIfPresent(Bool.self, forKey: .queueAutoRun)) == true
        queueTaskId = try c.decodeIfPresent(String.self, forKey: .queueTaskId)
        runCommand = try? c.decodeIfPresent(String.self, forKey: .runCommand)
        // A status this build doesn't know drops the run, not the stream.
        run = (try? c.decodeIfPresent(InboxStreamRun.self, forKey: .run)) ?? nil
        commands = (try? c.decodeIfPresent([InboxRunCommand].self, forKey: .commands)) ?? []
        runs = ((try? c.decodeIfPresent([LossyCommandRun].self, forKey: .runs)) ?? []).compactMap(\.value)
    }
}

/// A prompt waiting in Project Home's queue to become a task in stream `streamId` (§4.4).
public struct InboxQueuedPrompt: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var text: String
    public var streamId: String

    public init(id: String, text: String, streamId: String) {
        self.id = id
        self.text = text
        self.streamId = streamId
    }
}

/// A prompt the desktop runs again every `every` `unit`s as a new task (§4.4 `schedules`, §8.25).
public struct InboxSchedule: Codable, Sendable, Equatable, Hashable, Identifiable {
    public enum Unit: String, Codable, Sendable, CaseIterable {
        case hour, day, week
    }

    /// The latest run.
    public struct Run: Codable, Sendable, Equatable, Hashable {
        public enum Outcome: String, Codable, Sendable {
            case running, reported, quiet, failed, skipped
        }

        /// Unix milliseconds.
        public var at: Int64
        public var outcome: Outcome
        public var taskId: String?
        /// `quiet`: the agent's one line; `failed`: why.
        public var note: String?

        public init(at: Int64, outcome: Outcome, taskId: String? = nil, note: String? = nil) {
            self.at = at
            self.outcome = outcome
            self.taskId = taskId
            self.note = note
        }
    }

    public var id: String
    public var name: String
    public var prompt: String
    /// The stream its runs go to; nil: `main`.
    public var streamId: String?
    public var every: Int
    public var unit: Unit
    /// Unix milliseconds of the next run (stale while paused).
    public var nextRunAt: Int64
    public var paused: Bool
    public var lastRun: Run?

    public init(id: String, name: String, prompt: String, streamId: String? = nil, every: Int, unit: Unit,
                nextRunAt: Int64, paused: Bool = false, lastRun: Run? = nil) {
        self.id = id
        self.name = name
        self.prompt = prompt
        self.streamId = streamId
        self.every = every
        self.unit = unit
        self.nextRunAt = nextRunAt
        self.paused = paused
        self.lastRun = lastRun
    }

    /// "every week", "every 2 days".
    public var cadence: String {
        every == 1 ? "every \(unit.rawValue)" : "every \(every) \(unit.rawValue)s"
    }

    /// The latest run, in a few words: "Nothing new · Issue still open".
    public var lastRunLine: String? {
        guard let lastRun else { return nil }
        switch lastRun.outcome {
        case .running: return "Running now"
        case .reported: return "Reported"
        case .quiet: return lastRun.note.map { "Nothing new · \($0)" } ?? "Nothing new"
        case .failed: return "Failed" + (lastRun.note.map { ": \($0)" } ?? "")
        case .skipped: return "Skipped (the previous run was still working)"
        }
    }

    /// Longest name and prompt, in UTF-16 code units (§8.25).
    public static let nameLimit = 120
    public static let promptLimit = 32000

    /// Most of a unit between runs (§8.25).
    public static func maxEvery(_ unit: Unit) -> Int {
        switch unit {
        case .hour: 720
        case .day: 365
        case .week: 52
        }
    }
}

extension InboxProject {
    /// The stream a schedule's runs go to: its own while open, else `main`.
    public func stream(of schedule: InboxSchedule) -> InboxStream? {
        streams.first(where: { $0.id == schedule.streamId }) ?? mainStream
    }
}

/// A task's lines added and removed, as the desktop Inbox shows them (§4.4 `diff`).
public struct InboxTaskDiff: Codable, Sendable, Equatable, Hashable {
    public var added: Int
    public var deleted: Int

    public init(added: Int, deleted: Int) {
        self.added = added
        self.deleted = deleted
    }

    /// Something changed: the row shows the counts.
    public var isEmpty: Bool { added == 0 && deleted == 0 }

    /// `1240` → `1.2k`, the way the desktop shows line counts.
    public static func format(_ n: Int) -> String {
        guard n >= 1000 else { return String(n) }
        let tenths = (Double(n) / 100).rounded() / 10
        return tenths == tenths.rounded() ? "\(Int(tenths))k" : "\(tenths)k"
    }
}

/// Where making a task's worktree is (§8.37).
public struct InboxTaskWorktree: Codable, Sendable, Equatable {
    public enum State: Sendable, Equatable {
        case creating, setup, failed
        case unknown(String)
    }

    /// The wire's `state`; a newer desktop's is kept.
    public var rawState: String
    /// How much of the files git has written, once it says.
    public var percent: Int?
    /// A cancel is on its way.
    public var cancelling: Bool
    /// Git's reason, when it couldn't.
    public var error: String?

    enum CodingKeys: String, CodingKey { case rawState = "state", percent, cancelling, error }

    public init(state: String, percent: Int? = nil, cancelling: Bool = false, error: String? = nil) {
        rawState = state
        self.percent = percent
        self.cancelling = cancelling
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        rawState = try c.decode(String.self, forKey: .rawState)
        percent = (try? c.decodeIfPresent(Int.self, forKey: .percent)) ?? nil
        cancelling = (try? c.decodeIfPresent(Bool.self, forKey: .cancelling)) == true
        error = (try? c.decodeIfPresent(String.self, forKey: .error)) ?? nil
    }

    public var state: State {
        switch rawState {
        case "creating": .creating
        case "setup": .setup
        case "failed": .failed
        default: .unknown(rawState)
        }
    }

    /// The task's chat waits for it: the phone shows the progress instead.
    public var isPreparing: Bool { state == .creating || state == .setup }

    /// "Creating worktree · 40%": the row's line and the screen's title; nil when it isn't being made.
    public var progressLine: String? {
        guard isPreparing else { return nil }
        if cancelling { return "Cancelling…" }
        if state == .setup { return "Setting up worktree" }
        return percent.map { "Creating worktree · \($0)%" } ?? "Creating worktree"
    }
}

public struct InboxTask: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    /// The stream holding the task, and its name (the `Project · Stream` line).
    public var streamId: String
    public var streamName: String
    /// The task's one status: the strongest of its main tab and agent tabs
    /// (§4.4). An extra terminal's bell doesn't count.
    public var status: TabStatus
    /// Unix milliseconds when `status` began.
    public var since: Int64?
    /// What the agent is doing, e.g. "Running Bash".
    public var activity: String?
    /// Unix milliseconds.
    public var lastInteractedAt: Int64?
    /// Unix milliseconds. Set while a tab needs the user.
    public var attentionAt: Int64?
    /// Unix milliseconds. The task's last event: a hook notification or
    /// stop, a terminal bell, a process exit (§4.4).
    public var eventAt: Int64?
    /// The desktop counts the task unread (§4.4).
    public var unread: Bool
    /// Unix milliseconds. A timed snooze; it ends on the phone's clock.
    public var snoozedUntil: Int64?
    /// Snoozed until the task next needs the user.
    public var snoozeUntilAttention: Bool
    /// The task's own worktree branch (version 3, §4.4); nil for a task that
    /// works in its stream's folder. Closing such a task lands it.
    public var branch: String?
    /// Present while the task lands into its stream or has stopped doing so (§4.4).
    public var landing: TaskLanding?
    /// Lines added and removed in the task's directory (§4.4); nil when
    /// nothing changed or the desktop doesn't count them.
    public var diff: InboxTaskDiff?
    /// The schedule this task is a run of (§4.4 `scheduled`): its name.
    public var scheduled: String?
    /// Its agent says everything asked of it is finished (§4.4). The desktop
    /// sends it only while the mark shows there.
    public var finished: InboxTaskFinished?
    /// The open task of this project that started this one (§8.26): the
    /// phone lists this task under it.
    public var parentTaskId: String?
    /// How the tasks this one started stand (§8.26).
    public var children: InboxTaskChildren?
    /// Its own agent is quiet but tasks it started still work (§8.26): it
    /// counts as working, not idle.
    public var waiting: Bool
    /// A draft an agent proposed (§8.31): its prompt isn't sent yet. The
    /// phone lists it under Drafts and opens it on the draft screen.
    public var draft: InboxTaskDraft?
    /// Its worktree is being made, or couldn't be (§8.37).
    public var worktree: InboxTaskWorktree?
    public var tabs: [InboxTab]

    public init(
        id: String, name: String, streamId: String = "", streamName: String = "",
        status: TabStatus = .idle, since: Int64? = nil, activity: String? = nil,
        lastInteractedAt: Int64? = nil, attentionAt: Int64? = nil,
        eventAt: Int64? = nil, unread: Bool = false,
        snoozedUntil: Int64? = nil, snoozeUntilAttention: Bool = false,
        branch: String? = nil, landing: TaskLanding? = nil,
        diff: InboxTaskDiff? = nil,
        scheduled: String? = nil,
        parentTaskId: String? = nil, children: InboxTaskChildren? = nil, waiting: Bool = false,
        draft: InboxTaskDraft? = nil,
        finished: InboxTaskFinished? = nil,
        worktree: InboxTaskWorktree? = nil,
        tabs: [InboxTab]
    ) {
        self.worktree = worktree
        self.finished = finished
        self.draft = draft
        self.parentTaskId = parentTaskId
        self.children = children
        self.waiting = waiting
        self.id = id
        self.name = name
        self.streamId = streamId
        self.streamName = streamName
        self.status = status
        self.since = since
        self.activity = activity
        self.lastInteractedAt = lastInteractedAt
        self.attentionAt = attentionAt
        self.eventAt = eventAt
        self.unread = unread
        self.snoozedUntil = snoozedUntil
        self.snoozeUntilAttention = snoozeUntilAttention
        self.branch = branch
        self.landing = landing
        self.diff = diff
        self.scheduled = scheduled
        self.tabs = tabs
    }

    /// Also reads an inbox cached by a version 1 build (no streams, status per
    /// tab only) until the desktop sends a fresh one.
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        streamId = try c.decodeIfPresent(String.self, forKey: .streamId) ?? ""
        streamName = try c.decodeIfPresent(String.self, forKey: .streamName) ?? ""
        since = try c.decodeIfPresent(Int64.self, forKey: .since)
        activity = try c.decodeIfPresent(String.self, forKey: .activity)
        lastInteractedAt = try c.decodeIfPresent(Int64.self, forKey: .lastInteractedAt)
        attentionAt = try c.decodeIfPresent(Int64.self, forKey: .attentionAt)
        eventAt = try c.decodeIfPresent(Int64.self, forKey: .eventAt)
        unread = (try? c.decodeIfPresent(Bool.self, forKey: .unread)) == true
        snoozedUntil = try c.decodeIfPresent(Int64.self, forKey: .snoozedUntil)
        snoozeUntilAttention = (try? c.decodeIfPresent(Bool.self, forKey: .snoozeUntilAttention)) == true
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        landing = (try? c.decodeIfPresent(TaskLanding.self, forKey: .landing)) ?? nil
        diff = (try? c.decodeIfPresent(InboxTaskDiff.self, forKey: .diff)) ?? nil
        scheduled = try? c.decodeIfPresent(String.self, forKey: .scheduled)
        finished = (try? c.decodeIfPresent(InboxTaskFinished.self, forKey: .finished)) ?? nil
        parentTaskId = (try? c.decodeIfPresent(String.self, forKey: .parentTaskId)) ?? nil
        children = (try? c.decodeIfPresent(InboxTaskChildren.self, forKey: .children)) ?? nil
        waiting = (try? c.decodeIfPresent(Bool.self, forKey: .waiting)) == true
        draft = (try? c.decodeIfPresent(InboxTaskDraft.self, forKey: .draft)) ?? nil
        worktree = (try? c.decodeIfPresent(InboxTaskWorktree.self, forKey: .worktree)) ?? nil
        tabs = try c.decodeIfPresent([InboxTab].self, forKey: .tabs) ?? []
        status = try c.decodeIfPresent(TabStatus.self, forKey: .status)
            ?? tabs.map(\.status).max(by: { $0.priority < $1.priority }) ?? .idle
    }

    /// Sort key for task lists: attention first by recency, then last interaction.
    public var sortTimestamp: Int64 {
        max(attentionAt ?? 0, lastInteractedAt ?? 0)
    }

    /// Last time anything happened in the task, ours or the agent's (the
    /// desktop's `lastActivityAt`).
    public var lastActivityAt: Int64 {
        max(eventAt ?? 0, lastInteractedAt ?? 0)
    }

    /// Snoozed at `now`: until it needs you, or until `snoozedUntil` on the phone's clock.
    public func isSnoozed(now: Date) -> Bool {
        if snoozeUntilAttention { return true }
        guard let snoozedUntil else { return false }
        return now.unixMilliseconds < snoozedUntil
    }

}

/// The agent's Finished mark (§4.4): when, and its one line on what is finished.
public struct InboxTaskFinished: Codable, Sendable, Equatable {
    /// Unix milliseconds.
    public var at: Int64
    public var summary: String?

    public init(at: Int64, summary: String? = nil) {
        self.at = at
        self.summary = summary
    }
}

/// A draft task's first prompt and how it will start (§8.31).
public struct InboxTaskDraft: Codable, Sendable, Equatable {
    public var prompt: String
    /// `claude`, `codex` or `pi`; a newer desktop's agent is kept as it is.
    public var agent: String
    /// The model it starts on; nil: the agent's default.
    public var model: String?
    /// It starts on Autopilot.
    public var autopilot: Bool
    /// The task whose agent proposed it, as it was named then.
    public var proposedBy: String?
    /// Unix milliseconds: when it was proposed.
    public var at: Int64

    public init(prompt: String, agent: String = "claude", model: String? = nil, autopilot: Bool = false, proposedBy: String? = nil, at: Int64) {
        self.prompt = prompt
        self.agent = agent
        self.model = model
        self.autopilot = autopilot
        self.proposedBy = proposedBy
        self.at = at
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        prompt = try c.decode(String.self, forKey: .prompt)
        agent = try c.decodeIfPresent(String.self, forKey: .agent) ?? "claude"
        model = try? c.decodeIfPresent(String.self, forKey: .model)
        autopilot = (try? c.decodeIfPresent(Bool.self, forKey: .autopilot)) == true
        proposedBy = try? c.decodeIfPresent(String.self, forKey: .proposedBy)
        at = try c.decodeIfPresent(Int64.self, forKey: .at) ?? 0
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(prompt, forKey: .prompt)
        try c.encode(agent, forKey: .agent)
        try c.encodeIfPresent(model, forKey: .model)
        if autopilot { try c.encode(true, forKey: .autopilot) }
        try c.encodeIfPresent(proposedBy, forKey: .proposedBy)
        try c.encode(at, forKey: .at)
    }

    private enum CodingKeys: String, CodingKey { case prompt, agent, model, autopilot, proposedBy, at }

    /// "Codex", "Claude", "Pi": the agent's name as the phone shows it.
    public var agentLabel: String {
        switch agent {
        case "claude": "Claude"
        case "codex": "Codex"
        case "pi": "Pi"
        case "gemini": "Antigravity"
        case "vibe": "Vibe"
        default: agent.capitalized
        }
    }
}

/// How the tasks a task started stand (§8.26): every one, closed ones
/// included; those done (closed or finished), still working, and waiting on you.
public struct InboxTaskChildren: Codable, Sendable, Equatable {
    public var total: Int
    public var done: Int
    public var working: Int
    public var needsYou: Int

    public init(total: Int, done: Int, working: Int = 0, needsYou: Int = 0) {
        self.total = total
        self.done = done
        self.working = working
        self.needsYou = needsYou
    }

    /// "2 of 3 done", "2 of 3 done · 1 needs you".
    public var line: String {
        var text = "\(done) of \(total) done"
        if needsYou > 0 { text += " · \(needsYou) \(needsYou == 1 ? "needs" : "need") you" }
        return text
    }
}

public struct InboxTab: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var type: TabType
    public var title: String
    public var status: TabStatus
    /// Unix milliseconds when `status` last changed.
    public var since: Int64?
    /// Short label derived from the agent's current activity, e.g. "Running Bash".
    public var activity: String?
    /// What an agent tab's conversation is about: Claude's session title, else the last prompt.
    public var topic: String?
    /// A Codex or Pi chat: its `type` is the terminal agent's (older phones show
    /// it as one), but it answers `chat.*` and opens in the chat view (spec §4.4).
    public var chat: Bool

    public init(id: String, type: TabType, title: String, status: TabStatus, since: Int64? = nil, activity: String? = nil, topic: String? = nil, chat: Bool = false) {
        self.id = id
        self.type = type
        self.title = title
        self.status = status
        self.since = since
        self.activity = activity
        self.topic = topic
        self.chat = chat
    }

    /// Opens in the chat view: a Claude chat, or a Codex/Pi chat flagged `chat`.
    public var isChat: Bool { type == .claudeChat || chat }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        type = try c.decodeIfPresent(TabType.self, forKey: .type) ?? .unknown("")
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        // `null` means idle on the desktop side (spec §4.4).
        status = try c.decodeIfPresent(TabStatus.self, forKey: .status) ?? .idle
        since = try c.decodeIfPresent(Int64.self, forKey: .since)
        activity = try c.decodeIfPresent(String.self, forKey: .activity)
        topic = try c.decodeIfPresent(String.self, forKey: .topic)
        chat = try c.decodeIfPresent(Bool.self, forKey: .chat) ?? false
    }
}

public enum TabStatus: Sendable, Hashable, Codable {
    case working
    case attention
    case exited
    case idle
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "working": self = .working
        case "attention": self = .attention
        case "exited": self = .exited
        case "idle": self = .idle
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .working: "working"
        case .attention: "attention"
        case .exited: "exited"
        case .idle: "idle"
        case .unknown(let raw): raw
        }
    }

    /// Higher wins when summarising a task: attention > working > exited > idle.
    public var priority: Int {
        switch self {
        case .attention: 4
        case .working: 3
        case .exited: 2
        case .unknown: 1
        case .idle: 0
        }
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        self = c.decodeNil() ? .idle : TabStatus(rawValue: try c.decode(String.self))
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

public enum TabType: Sendable, Hashable, Codable {
    case claudeChat
    case claude
    case codex
    case pi
    case gemini
    case vibe
    case terminal
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "claude-chat": self = .claudeChat
        case "claude": self = .claude
        case "codex": self = .codex
        case "pi": self = .pi
        case "gemini": self = .gemini
        case "vibe": self = .vibe
        case "terminal": self = .terminal
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .claudeChat: "claude-chat"
        case .claude: "claude"
        case .codex: "codex"
        case .pi: "pi"
        case .gemini: "gemini"
        case .vibe: "vibe"
        case .terminal: "terminal"
        case .unknown(let raw): raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        self = c.decodeNil() ? .unknown("") : TabType(rawValue: try c.decode(String.self))
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

extension Date {
    public init(unixMilliseconds ms: Int64) {
        self.init(timeIntervalSince1970: TimeInterval(ms) / 1000)
    }

    public var unixMilliseconds: Int64 {
        Int64((timeIntervalSince1970 * 1000).rounded())
    }
}
