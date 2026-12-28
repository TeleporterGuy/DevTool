import Foundation

/// The phone ↔ desktop channel above Noise (SPEC.md §4.3, §4.4), a port of
/// `protocol/ts/app-messages.ts`. All of it is UTF-8 JSON. Parsers are
/// tolerant the way the spec asks: unknown fields are dropped, unknown message
/// types come back as nil (ignore them), `null` optional fields are absent,
/// and a newer desktop's extra tab types or statuses don't break the phone.
public enum AppProtocol {
    /// The version this build speaks (N) and the oldest it still accepts.
    /// Version 2 (streams, SPEC.md §9) is a hard cutover: a version 1 desktop
    /// answers `incompatible` and the phone asks to update DevTool there.
    /// Version 3 (task worktrees, §11) only adds, so a version 2 desktop still
    /// talks; it just sends no `branch`, `landing` or `task.land`.
    public static let version = 3
    public static let minVersion = 2
    public static var local: VersionInfo { VersionInfo(v: version, min: minVersion) }
}

public struct VersionInfo: Sendable, Equatable {
    public var v: Int
    public var min: Int

    public init(v: Int, min: Int) {
        self.v = v
        self.min = min
    }

    init(fields f: Fields) throws(ProtocolError) {
        let v = try f.int("v"), min = try f.int("min")
        guard v >= 1, min >= 1, min <= v else { throw ProtocolError("invalid protocol version range") }
        self.init(v: Int(v), min: Int(min))
    }

    /// Just `{ v, min }` from a handshake payload; negotiated before the rest is parsed.
    public static func parse(_ payload: Data) throws(ProtocolError) -> VersionInfo {
        try VersionInfo(fields: Fields(JSONValue.parse(payload), "payload"))
    }
}

public enum VersionNegotiation: Sendable, Equatable {
    case ok(version: Int)
    /// `update` names the side that is too old ("Update DevTool" vs "Update the app").
    case incompatible(update: Side)

    public enum Side: String, Sendable {
        case local
        case remote
    }

    /// §4.3: chosen = min(v); incompatible when chosen < max(min).
    public static func negotiate(local: VersionInfo, remote: VersionInfo) -> VersionNegotiation {
        let version = Swift.min(local.v, remote.v)
        if version >= Swift.max(local.min, remote.min) { return .ok(version: version) }
        return .incompatible(update: local.v < remote.min ? .local : .remote)
    }
}

public enum PairKind: String, Sendable {
    case pair
    case resume
}

public enum HandshakeResult: String, Sendable {
    case ok
    case pending
    case rejected
    case incompatible
    case unknownDevice = "unknown-device"
}

private func featureList(_ f: Fields) throws(ProtocolError) -> [String] {
    guard f.has("features") else { return [] }
    return try f.array("features").compactMap(\.stringValue)
}

private func b64u32(_ f: Fields, _ key: String) throws(ProtocolError) -> String {
    try f.b64u(key, length: 32)
}

/// Noise message 1 payload (phone → desktop).
public struct PhoneHello: Sendable, Equatable {
    public var v: Int
    public var min: Int
    public var app: String
    public var features: [String]
    public var kind: PairKind
    /// b64u pairProof; present exactly when `kind` is `pair`.
    public var proof: String?
    public var deviceName: String
    /// b64u phone Ed25519 public key.
    public var ed: String

    public init(v: Int = AppProtocol.version, min: Int = AppProtocol.minVersion, app: String, features: [String] = [],
                kind: PairKind, proof: String? = nil, deviceName: String, ed: String) {
        self.v = v
        self.min = min
        self.app = app
        self.features = features
        self.kind = kind
        self.proof = proof
        self.deviceName = deviceName
        self.ed = ed
    }

    public static func parse(_ payload: Data) throws(ProtocolError) -> PhoneHello {
        let f = try Fields(JSONValue.parse(payload), "payload")
        let version = try VersionInfo(fields: f)
        var hello = PhoneHello(
            v: version.v, min: version.min,
            app: try f.str("app"),
            features: try featureList(f),
            kind: PairKind(rawValue: try f.oneOf("kind", ["pair", "resume"]))!,
            deviceName: try f.str("deviceName"),
            ed: try b64u32(f, "ed")
        )
        if hello.kind == .pair { hello.proof = try b64u32(f, "proof") }
        return hello
    }

    /// Key order matches the TS encoder, so the bytes match too.
    public var json: JSONValue {
        var o: JSONObject = ["v": .int(Int64(v)), "min": .int(Int64(min)), "app": .string(app),
                             "features": .array(features.map(JSONValue.string)), "kind": .string(kind.rawValue)]
        if let proof { o["proof"] = .string(proof) }
        o["deviceName"] = .string(deviceName)
        o["ed"] = .string(ed)
        return .object(o)
    }
}

/// Noise message 2 payload (desktop → phone).
public struct DesktopHello: Sendable, Equatable {
    public var v: Int
    public var min: Int
    public var app: String
    public var features: [String]
    public var desktopName: String
    public var result: HandshakeResult

    public init(v: Int = AppProtocol.version, min: Int = AppProtocol.minVersion, app: String, features: [String] = [],
                desktopName: String, result: HandshakeResult) {
        self.v = v
        self.min = min
        self.app = app
        self.features = features
        self.desktopName = desktopName
        self.result = result
    }

    public var version: VersionInfo { VersionInfo(v: v, min: min) }

    /// A desktop or a DevTool server, from `app` (§4.3).
    public var hostKind: HostKind { HostKind(app: app) }

    /// An unknown `result` throws: the phone can only treat it as a failed handshake.
    public static func parse(_ payload: Data) throws(ProtocolError) -> DesktopHello {
        let f = try Fields(JSONValue.parse(payload), "payload")
        let version = try VersionInfo(fields: f)
        return DesktopHello(
            v: version.v, min: version.min,
            app: try f.str("app"),
            features: try featureList(f),
            desktopName: try f.str("desktopName"),
            result: HandshakeResult(rawValue: try f.oneOf("result", ["ok", "pending", "rejected", "incompatible", "unknown-device"]))!
        )
    }

    public var json: JSONValue {
        .object(["v": .int(Int64(v)), "min": .int(Int64(min)), "app": .string(app),
                 "features": .array(features.map(JSONValue.string)), "desktopName": .string(desktopName),
                 "result": .string(result.rawValue)])
    }
}

/// What answered the handshake (§4.3): the DevTool desktop app or a headless
/// DevTool server. Phones pair with both the same way; a server says so in
/// message 2's `app` (`devtool-server/0.3.2`), a desktop sends `devtool/0.3.2`.
public enum HostKind: String, Codable, Sendable, Equatable {
    case desktop
    case server

    /// The `app` a DevTool server sends, alone or before `/<version>`.
    public static let serverApp = "devtool-server"

    /// `devtool-server` or `devtool-server/…` is a server; anything else is a desktop.
    public init(app: String) {
        self = app == Self.serverApp || app.hasPrefix(Self.serverApp + "/") ? .server : .desktop
    }

    /// A value this build doesn't know (a newer app wrote it) reads as a desktop.
    public init(from decoder: any Decoder) throws {
        self = HostKind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .desktop
    }
}

public enum AppOp {
    public static let inboxGet = "inbox.get"
}

/// Optional ops a side names in its hello's `features` (§8.1). Unknown
/// strings are ignored.
public enum DesktopFeature {
    /// The desktop answers `task.new` (§8.4).
    public static let taskNew = "task.new"
    /// The desktop answers `chat.settings` (§8.5).
    public static let chatSettings = "chat.settings"
    /// `chat.settings` takes `fast`, and the chat view's `settings` carries it (§8.5).
    public static let chatFast = "chat.fast"
    /// The desktop answers `task.close` (§8.7).
    public static let taskClose = "task.close"
    /// `task.close` takes `ask` and `mode`: the desktop's close question, with
    /// its Keep branch and Discard (§8.7).
    public static let taskCloseChoice = "task.close.choice"
    /// The desktop answers `tab.close` (§8.8).
    public static let tabClose = "tab.close"
    /// The host serves DevTool HTML artifacts (§8.34).
    public static let chatArtifact = "chat.artifact"
    /// The desktop answers `chat.image` and counts tool items' `images` (§8.9).
    public static let chatImage = "chat.image"
    /// `chat.image` also serves a user item's own attached images.
    public static let chatImageUser = "chat.image.user"
    /// The desktop answers `pin.set` (§8.10).
    public static let pin = "pin"
    /// The desktop's inbox carries `folders`, and it answers `folder.update` (§8.35).
    public static let folders = "folders"
    /// The desktop answers `task.titles` and `task.rename` (§8.36).
    public static let taskTitles = "task.titles"
    /// The desktop answers `task.triage` and sends the triage fields (§8.11, §4.4).
    public static let taskTriage = "task.triage"
    /// The desktop answers `stream.new` (§8.12).
    public static let streamNew = "stream.new"
    /// The desktop answers `branches.list` (§8.13).
    public static let branchesList = "branches.list"
    /// The desktop answers `chat.commands`, `chat.btw`, `chat.permissions` and
    /// `chat.permissions.update` (§8.14).
    public static let chatCommands = "chat.commands"
    /// The desktop answers `task.land` and sends tasks' `branch` and `landing`
    /// (§8.15, §4.4).
    public static let taskLand = "task.land"
    /// The desktop's `chat.send` and `task.new` take `images` (§6.3, §8.4).
    public static let sendImages = "send.images"
    /// The desktop's `task.new` takes `start`: queue it, or a worktree of its own (§8.4).
    public static let taskBusy = "task.busy"
    /// The desktop's `task.new` takes `streamFolder`: no worktree of its own (§8.4).
    public static let taskFolder = "task.folder"
    /// The desktop's `task.new` takes `agent`, and its inbox lists `agents` (§8.4, §4.4).
    public static let taskAgent = "task.agent"
    /// The desktop's `task.new` takes `model`, and its `agents` list `models` (§8.4, §4.4).
    public static let taskModel = "task.model"
    /// The desktop answers `queue.update` and `queue.run`, and sends `queue` (§8.16, §4.4).
    public static let queue = "queue"
    /// The desktop answers `schedule.update` and `schedule.run`, and sends `schedules` (§8.25, §4.4).
    public static let schedules = "schedules"
    /// The desktop answers `chat.bash` (§8.17).
    public static let chatBash = "chat.bash"
    /// The desktop answers `chat.fork` and marks `forkable` text items (§8.27).
    public static let chatFork = "chat.fork"
    /// The desktop answers `chat.plugins` and `chat.plugins.change` (§8.28).
    public static let chatPlugins = "chat.plugins"
    /// `chat.plugins` and `chat.plugins.change` also answer for Codex chats (§8.33).
    public static let chatPluginsCodex = "chat.plugins.codex"
    /// The desktop answers `chat.codex.permissions` and `.update` (§8.33).
    public static let chatCodexPermissions = "chat.codex.permissions"
    /// The desktop answers `chat.search` (§8.23).
    public static let chatSearch = "chat.search"
    /// The desktop's `chat.send` takes `mode`, its chats carry `queue`, and it
    /// answers `chat.queue` (§8.24).
    public static let chatQueue = "chat.queue"
    /// The desktop sends the chat's `tasks` and answers `chat.task.stop` (§8.20).
    public static let chatTasks = "chat.tasks"
    /// The desktop answers `project.new` (§8.18).
    public static let projectNew = "project.new"
    /// The desktop answers `stream.run` and `stream.logs`, and sends streams'
    /// `runCommand` and `run` (§8.19, §4.4).
    public static let streamRun = "stream.run"
    /// `stream.run` takes `taskId`, and a `run` names the task it runs in (§8.19).
    public static let streamRunTask = "stream.run.task"
    /// Streams carry `commands` and `runs`, and `stream.run` and `stream.logs` take `commandId` (§8.19).
    public static let streamRunCommands = "stream.run.commands"
    /// The desktop answers `stream.commands.get`, `.set` and `.suggest` (§8.21).
    public static let streamCommands = "stream.commands"
    /// The desktop answers `stream.push.status` and `stream.push` (§8.29).
    public static let streamPush = "stream.push"
    /// The desktop answers `tokens.usage` (§8.22).
    public static let tokensUsage = "tokens.usage"
    /// The host's inbox carries `moving` on a project moving away and, on a
    /// desktop, the `moves` it drives (§8.30). Status only.
    public static let projectMove = "project.move"
    /// Tasks carry `parentTaskId`, `children` and `waiting`, and `task.close`
    /// takes `children` (§8.26).
    public static let taskChildren = "task.children"
    /// Tasks carry `draft`, and the desktop answers `task.draft.start` (§8.31).
    public static let taskDraft = "task.draft"
    /// Tasks carry `worktree`, and the desktop answers `task.worktree.cancel` (§8.37).
    public static let taskWorktree = "task.worktree"
    /// The host answers `project.secrets.*`: a project's secrets, write-only (§8.32).
    public static let projectSecrets = "project.secrets"
    /// The inbox carries `secrets` (open secret prompts) and the host answers
    /// `secret.answer` (§8.32).
    public static let secretAnswer = "secret.answer"
}

/// `res.error.code` values. Receivers treat the code as an open string.
public enum AppErrorCode {
    public static let unsupported = "unsupported"
    public static let badRequest = "bad-request"
    public static let notAuthorized = "not-authorized"
    public static let `internal` = "internal"
    /// §6.3: unknown tab or item, a hidden project, or a tab that isn't claude-chat.
    public static let notFound = "not-found"
    /// §6.3: the prompt was already answered.
    public static let gone = "gone"
}

public enum PairingEventStatus: String, Sendable {
    case accepted
    case rejected
    case revoked
}

/// One decrypted transport message (§4.4).
public enum AppMessage: Sendable, Equatable {
    /// `op` stays a string: an unknown op must still be answered `unsupported`.
    /// `params` is the op's raw parameters (§6.3), nil when absent or `null`.
    case req(id: Int64, op: String, params: JSONValue? = nil)
    /// Op-specific result, kept raw; for `inbox.get` run it through `Inbox.parse`.
    case resOk(id: Int64, result: JSONValue)
    case resError(id: Int64, code: String, message: String)
    case inbox(seq: Int64, inbox: Inbox)
    case pairing(PairingEventStatus)
    /// `evt chat` (§6.4).
    case chat(ChatEvent)

    /// Returns nil for a message this build doesn't know (unknown `t`, or
    /// `evt` with an unknown `e`). Throws when a known message is malformed.
    public static func parse(_ payload: Data) throws(ProtocolError) -> AppMessage? {
        let f = try Fields(JSONValue.parse(payload), "payload")
        switch f["t"]?.stringValue ?? "" {
        case "req":
            return .req(id: try f.int("id"), op: try f.str("op"), params: f.isUnset("params") ? nil : f["params"])
        case "res":
            let id = try f.int("id")
            switch f["ok"] {
            case .bool(true)?:
                return .resOk(id: id, result: f["result"] ?? .null)
            case .bool(false)?:
                let error = try Fields(f["error"], "error")
                let message: String = error.isUnset("message") ? "" : try error.str("message")
                return .resError(id: id, code: try error.str("code"), message: message)
            default:
                throw ProtocolError("ok must be a boolean")
            }
        case "evt":
            switch f["e"]?.stringValue ?? "" {
            case "inbox":
                return .inbox(seq: try f.int("seq"), inbox: try Inbox.parse(f["inbox"]))
            case "pairing":
                return .pairing(PairingEventStatus(rawValue: try f.oneOf("status", ["accepted", "rejected", "revoked"]))!)
            case "chat":
                return .chat(try ChatEvent.parse(fields: f))
            default:
                return nil
            }
        default:
            return nil
        }
    }

    public var json: JSONValue {
        switch self {
        case .req(let id, let op, let params):
            var o: JSONObject = ["t": "req", "id": .int(id), "op": .string(op)]
            if let params { o["params"] = params }
            return .object(o)
        case .resOk(let id, let result):
            return .object(["t": "res", "id": .int(id), "ok": true, "result": result])
        case .resError(let id, let code, let message):
            return .object(["t": "res", "id": .int(id), "ok": false,
                            "error": .object(["code": .string(code), "message": .string(message)])])
        case .inbox(let seq, let inbox):
            return .object(["t": "evt", "e": "inbox", "seq": .int(seq), "inbox": inbox.json])
        case .pairing(let status):
            return .object(["t": "evt", "e": "pairing", "status": .string(status.rawValue)])
        case .chat(let event):
            return event.json
        }
    }

    /// Compact UTF-8 JSON, what goes into a transport message.
    public var encoded: Data { json.jsonData }
}

// MARK: - Inbox

extension Inbox {
    /// Validates an `Inbox` value (already-parsed JSON, e.g. `res.result` or
    /// `evt.inbox`) exactly like `parseInbox` in TS: an unknown tab `type` is
    /// kept, an unknown `status` becomes `idle`, `null` optionals are absent.
    public static func parse(_ value: JSONValue?) throws(ProtocolError) -> Inbox {
        let o = try Fields(value, "inbox")
        let desktop = try Fields(o["desktop"], "desktop")
        return Inbox(
            desktop: InboxDesktop(id: try desktop.str("id"), name: try desktop.str("name")),
            generatedAt: try o.int("generatedAt"),
            projects: try o.array("projects").map { (v) throws(ProtocolError) in try parseProject(v) },
            pinned: o.isUnset("pinned") ? [] : try o.array("pinned").map { (v) throws(ProtocolError) in try parsePin(v) },
            folders: o.isUnset("folders") ? [] : try o.array("folders").map { (v) throws(ProtocolError) in try parseFolder(v) },
            // A malformed account is dropped, not the inbox.
            limits: o.isUnset("limits") ? nil : (try? o.array("limits"))?.compactMap { try? parsePlanLimit($0) },
            codexLimits: o.isUnset("codexLimits") ? nil : (try? o.array("codexLimits"))?.compactMap { try? parsePlanLimit($0) },
            // An agent this build can't send, or a malformed one, is skipped.
            agents: o.isUnset("agents") ? [] : ((try? o.array("agents")) ?? []).compactMap { try? parseAgent($0) },
            moves: o.isUnset("moves") ? [] : try o.array("moves").map { (v) throws(ProtocolError) in try parseMove(v) },
            secrets: o.isUnset("secrets") ? [] : try o.array("secrets").map { (v) throws(ProtocolError) in try parseSecretRequest(v) }
        )
    }

    /// A folder of the Inbox (§8.35).
    private static func parseFolder(_ value: JSONValue) throws(ProtocolError) -> InboxFolder {
        let o = try Fields(value, "folder")
        var taskIds: [String] = []
        for id in try o.array("taskIds") {
            guard let id = id.stringValue else { throw ProtocolError("taskIds must be strings") }
            taskIds.append(id)
        }
        return InboxFolder(id: try o.str("id"), name: try o.str("name"), taskIds: taskIds, collapsed: o.flag("collapsed"))
    }

    /// One of New task's agents (§4.4 `agents`); nil for one this build doesn't know.
    private static func parseAgent(_ value: JSONValue) throws(ProtocolError) -> InboxAgent? {
        let o = try Fields(value, "agent")
        let agent = try o.str("agent")
        guard let known = TaskOp.agentModes[agent] else { return nil }
        var modes: [InboxAgent.Mode] = []
        for v in try o.array("modes") {
            let m = try Fields(v, "mode")
            let mode = InboxAgent.Mode(value: try m.str("value"), label: try m.str("label"))
            if known.contains(mode.value) { modes.append(mode) }
        }
        // A model list this build can't read leaves the agent without one.
        let models = o.isUnset("models") ? [] : ((try? o.array("models")) ?? []).compactMap { try? ChatModelOption.parse($0) }
        return InboxAgent(agent: agent, modes: modes, models: models, defaultModel: (try? o.optStr("defaultModel")) ?? nil)
    }

    /// An open secret prompt (§8.32); an unknown `kind` reads as a value prompt.
    private static func parseSecretRequest(_ value: JSONValue) throws(ProtocolError) -> InboxSecretRequest {
        let o = try Fields(value, "secret")
        let file = try optStr(o, "file")
        let target = try optStr(o, "target")
        return InboxSecretRequest(
            id: try o.str("id"), kind: try o.str("kind") == "approve" ? .approve : .value,
            projectId: try o.str("projectId"), taskId: try o.str("taskId"), name: try o.str("name"),
            reason: try optStr(o, "reason") ?? "",
            file: file?.isEmpty == false ? file : nil, target: target?.isEmpty == false ? target : nil,
            saved: o.flag("saved"), canRemember: o["canRemember"] != .bool(false),
            createdAt: try o.int("createdAt")
        )
    }

    /// A move's state is kept as it is (§8.30): a newer desktop's reads as moving.
    private static func parseMove(_ value: JSONValue) throws(ProtocolError) -> InboxMove {
        let o = try Fields(value, "move")
        let working = try optInt(o, "working")
        let message = try optStr(o, "message")
        return InboxMove(
            id: try o.str("id"), projectId: try o.str("projectId"), projectName: try o.str("projectName"),
            from: try o.str("from"), to: try o.str("to"), state: try o.str("state"),
            percent: try optInt(o, "percent").map { Int(min($0, 100)) },
            working: working.flatMap { $0 > 0 ? Int($0) : nil },
            message: message?.isEmpty == false ? message : nil,
            updatedAt: try o.int("updatedAt")
        )
    }

    private static func parsePlanLimit(_ value: JSONValue) throws(ProtocolError) -> InboxPlanLimit {
        let o = try Fields(value, "limit")
        guard let account = try o.optNonEmpty("account") else { throw ProtocolError("account must be a string") }
        return InboxPlanLimit(account: account, plan: try optStr(o, "plan"),
                              fiveHour: o.isUnset("fiveHour") ? nil : try ChatLimitWindow.parse(o["fiveHour"]),
                              sevenDay: o.isUnset("sevenDay") ? nil : try ChatLimitWindow.parse(o["sevenDay"]),
                              models: ChatModelLimitWindow.parseList(o, "models"))
    }

    private static func parsePin(_ value: JSONValue) throws(ProtocolError) -> InboxPin {
        let o = try Fields(value, "pin")
        return InboxPin(projectId: try o.str("projectId"), streamId: try optStr(o, "streamId"), taskId: try optStr(o, "taskId"))
    }

    /// A status this build doesn't know is shown as idle rather than dropping the row.
    private static func parseStatus(_ o: Fields) throws(ProtocolError) -> TabStatus {
        let status = try o.str("status")
        let known: [String] = ["working", "attention", "exited", "idle"]
        return known.contains(status) ? TabStatus(rawValue: status) : .idle
    }

    private static func parseStream(_ value: JSONValue) throws(ProtocolError) -> InboxStream {
        let o = try Fields(value, "stream")
        return InboxStream(id: try o.str("id"), name: try o.str("name"), isMain: o["main"] == .bool(true), branch: try optStr(o, "branch"),
                           taskWorktrees: o["taskWorktrees"] == .bool(true),
                           queueAutoRun: o["queueAutoRun"] == .bool(true), queueTaskId: try optStr(o, "queueTaskId"),
                           runCommand: try optStr(o, "runCommand"),
                           // A run this build can't read (an unknown status) is dropped, not the inbox.
                           run: o.isUnset("run") ? nil : (try? InboxStreamRun.parse(o["run"])),
                           commands: o.isUnset("commands") ? [] : try o.array("commands").map { (v) throws(ProtocolError) in try InboxRunCommand.parse(v) },
                           // A run this build can't read is dropped, as `run` is.
                           runs: o.isUnset("runs") ? [] : try o.array("runs").compactMap { try? InboxCommandRun.parse($0) })
    }

    private static func parseQueuedPrompt(_ value: JSONValue) throws(ProtocolError) -> InboxQueuedPrompt {
        let o = try Fields(value, "queued prompt")
        return InboxQueuedPrompt(id: try o.str("id"), text: try o.str("text"), streamId: try o.str("streamId"))
    }

    private static func parseSchedules(_ values: [JSONValue]) throws(ProtocolError) -> [InboxSchedule] {
        var out: [InboxSchedule] = []
        for value in values {
            if let schedule = try parseSchedule(value) { out.append(schedule) }
        }
        return out
    }

    /// A unit this build doesn't know drops the schedule; an outcome it doesn't know drops the run (§4.4).
    private static func parseSchedule(_ value: JSONValue) throws(ProtocolError) -> InboxSchedule? {
        let o = try Fields(value, "schedule")
        let unitName = try o.str("unit")
        guard let unit = InboxSchedule.Unit(rawValue: unitName) else { return nil }
        let every = try o.int("every")
        if every < 1 { throw ProtocolError("every must be at least 1") }
        var lastRun: InboxSchedule.Run?
        if !o.isUnset("lastRun") {
            let r = try Fields(o["lastRun"], "lastRun")
            if let outcome = InboxSchedule.Run.Outcome(rawValue: try r.str("outcome")) {
                lastRun = InboxSchedule.Run(at: try r.int("at"), outcome: outcome, taskId: try optStr(r, "taskId"), note: try optStr(r, "note"))
            }
        }
        return InboxSchedule(
            id: try o.str("id"), name: try o.str("name"), prompt: try o.str("prompt"),
            streamId: try optStr(o, "streamId"), every: Int(every), unit: unit,
            nextRunAt: try o.int("nextRunAt"), paused: o["paused"] == .bool(true), lastRun: lastRun
        )
    }

    private static func optInt(_ f: Fields, _ key: String) throws(ProtocolError) -> Int64? {
        f.isUnset(key) ? nil : try f.int(key)
    }

    private static func optStr(_ f: Fields, _ key: String) throws(ProtocolError) -> String? {
        f.isUnset(key) ? nil : try f.str(key)
    }

    private static func parseProject(_ value: JSONValue) throws(ProtocolError) -> InboxProject {
        let o = try Fields(value, "project")
        return InboxProject(
            id: try o.str("id"),
            name: try o.str("name"),
            emoji: try optStr(o, "emoji"),
            remote: o["remote"] == .bool(true),
            streams: try o.array("streams").map { (v) throws(ProtocolError) in try parseStream(v) },
            lastStreamId: try optStr(o, "lastStreamId"),
            tasks: try o.array("tasks").map { (v) throws(ProtocolError) in try parseTask(v) },
            queue: o.isUnset("queue") ? [] : try o.array("queue").map { (v) throws(ProtocolError) in try parseQueuedPrompt(v) },
            schedules: o.isUnset("schedules") ? [] : try parseSchedules(o.array("schedules")),
            missingFolder: o["missingFolder"] == .bool(true),
            moving: o["moving"] == .bool(true)
        )
    }

    private static func parseTask(_ value: JSONValue) throws(ProtocolError) -> InboxTask {
        let o = try Fields(value, "task")
        let id = try o.str("id"), name = try o.str("name")
        let streamId = try o.str("streamId"), streamName = try o.str("streamName")
        let status = try parseStatus(o)
        let tabs = try o.array("tabs").map { (v) throws(ProtocolError) in try parseTab(v) }
        return InboxTask(
            id: id, name: name, streamId: streamId, streamName: streamName,
            status: status, since: try optInt(o, "since"), activity: try optStr(o, "activity"),
            lastInteractedAt: try optInt(o, "lastInteractedAt"),
            attentionAt: try optInt(o, "attentionAt"),
            eventAt: try optInt(o, "eventAt"),
            unread: o["unread"] == .bool(true),
            snoozedUntil: try optInt(o, "snoozedUntil"),
            snoozeUntilAttention: o["snoozeUntilAttention"] == .bool(true),
            branch: try optStr(o, "branch"),
            landing: o.isUnset("landing") ? nil : try TaskLanding.parse(o["landing"]),
            // Malformed counts drop the counts, not the task.
            diff: o.isUnset("diff") ? nil : try? parseDiff(o["diff"]),
            scheduled: try optStr(o, "scheduled"),
            draft: o.isUnset("draft") ? nil : try parseDraft(o["draft"]),
            finished: o.isUnset("finished") ? nil : try parseFinished(o["finished"]),
            worktree: o.isUnset("worktree") ? nil : try parseWorktree(o["worktree"]),
            tabs: tabs
        )
    }

    private static func parseFinished(_ value: JSONValue?) throws(ProtocolError) -> InboxTaskFinished {
        let o = try Fields(value, "finished")
        return InboxTaskFinished(at: try o.int("at"), summary: try optStr(o, "summary"))
    }

    /// §8.37: an unknown state is kept as it is.
    private static func parseWorktree(_ value: JSONValue?) throws(ProtocolError) -> InboxTaskWorktree {
        let o = try Fields(value, "worktree")
        return InboxTaskWorktree(
            state: try o.str("state"), percent: try optInt(o, "percent").map { Int($0) },
            cancelling: o["cancelling"] == .bool(true), error: try optStr(o, "error")
        )
    }

    /// §8.31: an unknown agent is kept as it is.
    private static func parseDraft(_ value: JSONValue?) throws(ProtocolError) -> InboxTaskDraft {
        let o = try Fields(value, "draft")
        return InboxTaskDraft(
            prompt: try o.str("prompt"), agent: try o.str("agent"), model: try optStr(o, "model"),
            autopilot: o["autopilot"] == .bool(true), proposedBy: try optStr(o, "proposedBy"), at: try o.int("at")
        )
    }

    private static func parseDiff(_ value: JSONValue?) throws(ProtocolError) -> InboxTaskDiff {
        let o = try Fields(value, "diff")
        return InboxTaskDiff(added: Int(try o.int("added")), deleted: Int(try o.int("deleted")))
    }

    private static func parseTab(_ value: JSONValue) throws(ProtocolError) -> InboxTab {
        let o = try Fields(value, "tab")
        return InboxTab(
            id: try o.str("id"),
            type: TabType(rawValue: try o.str("type")),
            title: try o.str("title"),
            status: try parseStatus(o),
            since: try optInt(o, "since"),
            activity: try optStr(o, "activity"),
            topic: try optStr(o, "topic"),
            chat: o["chat"] == .bool(true)
        )
    }

    /// Wire JSON, in the TS key order.
    public var json: JSONValue {
        var o: JSONObject = [
            "desktop": .object(["id": .string(desktop.id), "name": .string(desktop.name)]),
            "generatedAt": .int(generatedAt),
            "projects": .array(projects.map(\.json)),
        ]
        if !pinned.isEmpty { o["pinned"] = .array(pinned.map(\.json)) }
        if !folders.isEmpty { o["folders"] = .array(folders.map(\.json)) }
        if let limits, !limits.isEmpty { o["limits"] = .array(limits.map(\.json)) }
        if let codexLimits, !codexLimits.isEmpty { o["codexLimits"] = .array(codexLimits.map(\.json)) }
        if !agents.isEmpty {
            o["agents"] = .array(agents.map { agent in
                var fields: JSONObject = ["agent": .string(agent.agent), "modes": .array(agent.modes.map { .object(["value": .string($0.value), "label": .string($0.label)]) })]
                if !agent.models.isEmpty { fields["models"] = .array(agent.models.map(\.json)) }
                if let defaultModel = agent.defaultModel { fields["defaultModel"] = .string(defaultModel) }
                return .object(fields)
            })
        }
        if !moves.isEmpty { o["moves"] = .array(moves.map(\.json)) }
        if !secrets.isEmpty { o["secrets"] = .array(secrets.map(\.json)) }
        return .object(o)
    }
}

extension InboxFolder {
    var json: JSONValue {
        var o: JSONObject = ["id": .string(id), "name": .string(name), "taskIds": .array(taskIds.map(JSONValue.string))]
        if collapsed { o["collapsed"] = true }
        return .object(o)
    }
}

extension InboxPlanLimit {
    var json: JSONValue {
        var o: JSONObject = ["account": .string(account)]
        if let plan { o["plan"] = .string(plan) }
        if let fiveHour { o["fiveHour"] = fiveHour.json }
        if let sevenDay { o["sevenDay"] = sevenDay.json }
        if !models.isEmpty { o["models"] = .array(models.map(\.json)) }
        return .object(o)
    }
}

extension InboxMove {
    var json: JSONValue {
        var o: JSONObject = ["id": .string(id), "projectId": .string(projectId), "projectName": .string(projectName),
                             "from": .string(from), "to": .string(to), "state": .string(state)]
        if let percent { o["percent"] = .int(Int64(percent)) }
        if let working { o["working"] = .int(Int64(working)) }
        if let message { o["message"] = .string(message) }
        o["updatedAt"] = .int(updatedAt)
        return .object(o)
    }
}

extension InboxPin {
    var json: JSONValue {
        var o: JSONObject = ["projectId": .string(projectId)]
        if let streamId { o["streamId"] = .string(streamId) }
        if let taskId { o["taskId"] = .string(taskId) }
        return .object(o)
    }
}

extension InboxProject {
    var json: JSONValue {
        var o: JSONObject = ["id": .string(id), "name": .string(name)]
        if let emoji { o["emoji"] = .string(emoji) }
        o["remote"] = .bool(remote)
        o["streams"] = .array(streams.map(\.json))
        if let lastStreamId { o["lastStreamId"] = .string(lastStreamId) }
        o["tasks"] = .array(tasks.map(\.json))
        if !queue.isEmpty { o["queue"] = .array(queue.map(\.json)) }
        if !schedules.isEmpty { o["schedules"] = .array(schedules.map(\.json)) }
        if missingFolder { o["missingFolder"] = .bool(true) }
        if moving { o["moving"] = .bool(true) }
        return .object(o)
    }
}

extension InboxStream {
    var json: JSONValue {
        var o: JSONObject = ["id": .string(id), "name": .string(name)]
        if isMain { o["main"] = .bool(true) }
        if let branch { o["branch"] = .string(branch) }
        if taskWorktrees { o["taskWorktrees"] = .bool(true) }
        if queueAutoRun { o["queueAutoRun"] = .bool(true) }
        if let queueTaskId { o["queueTaskId"] = .string(queueTaskId) }
        if let runCommand { o["runCommand"] = .string(runCommand) }
        if let run { o["run"] = run.json }
        if !commands.isEmpty { o["commands"] = .array(commands.map(\.json)) }
        if !runs.isEmpty { o["runs"] = .array(runs.map(\.json)) }
        return .object(o)
    }
}

extension InboxSchedule {
    var json: JSONValue {
        var o: JSONObject = ["id": .string(id), "name": .string(name), "prompt": .string(prompt),
                             "every": .int(Int64(every)), "unit": .string(unit.rawValue), "nextRunAt": .int(nextRunAt)]
        if let streamId { o["streamId"] = .string(streamId) }
        if paused { o["paused"] = .bool(true) }
        if let lastRun {
            var r: JSONObject = ["at": .int(lastRun.at), "outcome": .string(lastRun.outcome.rawValue)]
            if let taskId = lastRun.taskId { r["taskId"] = .string(taskId) }
            if let note = lastRun.note { r["note"] = .string(note) }
            o["lastRun"] = .object(r)
        }
        return .object(o)
    }
}

extension InboxQueuedPrompt {
    var json: JSONValue {
        .object(["id": .string(id), "text": .string(text), "streamId": .string(streamId)])
    }
}

extension InboxTask {
    var json: JSONValue {
        var o: JSONObject = ["id": .string(id), "name": .string(name), "streamId": .string(streamId),
                             "streamName": .string(streamName), "status": .string(status.rawValue)]
        if let since { o["since"] = .int(since) }
        if let activity { o["activity"] = .string(activity) }
        if let lastInteractedAt { o["lastInteractedAt"] = .int(lastInteractedAt) }
        if let attentionAt { o["attentionAt"] = .int(attentionAt) }
        if let eventAt { o["eventAt"] = .int(eventAt) }
        if unread { o["unread"] = .bool(true) }
        if let snoozedUntil { o["snoozedUntil"] = .int(snoozedUntil) }
        if snoozeUntilAttention { o["snoozeUntilAttention"] = .bool(true) }
        if let branch { o["branch"] = .string(branch) }
        if let landing { o["landing"] = landing.json }
        if let diff { o["diff"] = .object(["added": .int(Int64(diff.added)), "deleted": .int(Int64(diff.deleted))]) }
        if let scheduled { o["scheduled"] = .string(scheduled) }
        if let finished {
            var f: JSONObject = ["at": .int(finished.at)]
            if let summary = finished.summary { f["summary"] = .string(summary) }
            o["finished"] = .object(f)
        }
        if let draft {
            var d: JSONObject = ["prompt": .string(draft.prompt), "agent": .string(draft.agent)]
            if let model = draft.model { d["model"] = .string(model) }
            if draft.autopilot { d["autopilot"] = .bool(true) }
            if let proposedBy = draft.proposedBy { d["proposedBy"] = .string(proposedBy) }
            d["at"] = .int(draft.at)
            o["draft"] = .object(d)
        }
        if let worktree {
            var w: JSONObject = ["state": .string(worktree.rawState)]
            if let percent = worktree.percent { w["percent"] = .int(Int64(percent)) }
            if worktree.cancelling { w["cancelling"] = .bool(true) }
            if let error = worktree.error { w["error"] = .string(error) }
            o["worktree"] = .object(w)
        }
        o["tabs"] = .array(tabs.map(\.json))
        return .object(o)
    }
}

extension InboxTab {
    var json: JSONValue {
        var o: JSONObject = ["id": .string(id), "type": .string(type.rawValue), "title": .string(title),
                             "status": .string(status.rawValue)]
        if let since { o["since"] = .int(since) }
        if let activity { o["activity"] = .string(activity) }
        if let topic { o["topic"] = .string(topic) }
        if chat { o["chat"] = .bool(true) }
        return .object(o)
    }
}
