import Foundation

/// A folder of the Inbox (§8.35): made by hand, holding tasks of any project.
/// The desktop keeps it; its `taskIds` may name tasks of the desktop's
/// servers, which this phone finds in the server's own inbox if it is paired
/// with it. An id no inbox has is skipped quietly.
public struct InboxFolder: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    /// In the order they were filed. A task is in one folder at most.
    public var taskIds: [String]
    /// Folded on the desktop: how it starts here. Folding here stays here.
    public var collapsed: Bool

    public init(id: String, name: String, taskIds: [String] = [], collapsed: Bool = false) {
        self.id = id
        self.name = name
        self.taskIds = taskIds
        self.collapsed = collapsed
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        taskIds = try c.decodeIfPresent([String].self, forKey: .taskIds) ?? []
        collapsed = (try? c.decodeIfPresent(Bool.self, forKey: .collapsed)) ?? false
    }
}

/// `folder.update` (§8.35) params: one edit to the Inbox's folders.
public struct FolderUpdateParams: Sendable, Equatable {
    public enum Action: Sendable, Equatable {
        /// A new folder at the end of the list, with `taskIds` moved into it.
        case add(name: String, taskIds: [String] = [])
        case rename(folderId: String, name: String)
        /// The folder goes; its tasks stay, back in the Inbox's groups.
        case remove(folderId: String)
        /// Moves a task into `folderId`, out of the one it was in; nil: out of any.
        case file(taskId: String, folderId: String?)
    }

    /// Longest folder name, in UTF-16 code units.
    public static let maxNameLength = 60
    /// Most tasks one `add` files.
    public static let maxAddTasks = 100

    public var action: Action

    public init(_ action: Action) { self.action = action }
}

/// `task.rename` (§8.36) params.
public struct TaskRenameParams: Sendable, Equatable {
    /// Longest task name, in UTF-16 code units.
    public static let maxNameLength = 200

    public var taskId: String
    public var name: String

    public init(taskId: String, name: String) {
        self.taskId = taskId
        self.name = name
    }
}

/// A name on one line, as the desktop cleans it: trimmed, each run of
/// whitespace one space.
public enum NameLine {
    public static func collapse(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// What was typed, ready to send: cut to `limit` UTF-16 units; nil when blank.
    public static func clean(_ text: String, limit: Int) -> String? {
        var name = collapse(text)
        while name.utf16.count > limit { name.removeLast() }
        name = collapse(name)
        return name.isEmpty ? nil : name
    }
}

extension Fields {
    /// `name` as the desktop takes it: collapsed, not blank, at most `limit` UTF-16 units.
    func nameLine(limit: Int) throws(ProtocolError) -> String {
        let name = NameLine.collapse(try str("name"))
        guard !name.isEmpty else { throw ProtocolError("name is empty") }
        guard name.utf16.count <= limit else { throw ProtocolError("name over \(limit) characters") }
        return name
    }

    fileprivate func id(_ key: String) throws(ProtocolError) -> String {
        let id = try str(key)
        guard !id.isEmpty else { throw ProtocolError("\(key) is empty") }
        return id
    }
}

extension FolderUpdateParams {
    /// The desktop's side: an unknown `action`, a missing id, or a blank or
    /// overlong `name` throws (`bad-request`). Other actions' fields are dropped.
    public static func parse(_ value: JSONValue?) throws(ProtocolError) -> FolderUpdateParams {
        let o = try Fields(value, "params")
        let action = try o.str("action")
        switch action {
        case "add":
            var taskIds: [String] = []
            if !o.isUnset("taskIds") {
                for value in try o.array("taskIds") {
                    guard let id = value.stringValue, !id.isEmpty else { throw ProtocolError("taskIds must be task ids") }
                    if !taskIds.contains(id) { taskIds.append(id) }
                }
                guard taskIds.count <= maxAddTasks else { throw ProtocolError("more than \(maxAddTasks) taskIds") }
            }
            return FolderUpdateParams(.add(name: try o.nameLine(limit: maxNameLength), taskIds: taskIds))
        case "rename":
            return FolderUpdateParams(.rename(folderId: try o.id("folderId"), name: try o.nameLine(limit: maxNameLength)))
        case "remove":
            return FolderUpdateParams(.remove(folderId: try o.id("folderId")))
        case "file":
            let folderId: String? = o.isUnset("folderId") ? nil : try o.id("folderId")
            return FolderUpdateParams(.file(taskId: try o.id("taskId"), folderId: folderId))
        default:
            throw ProtocolError("unknown action \(action)")
        }
    }

    public var json: JSONValue {
        switch action {
        case .add(let name, let taskIds):
            var o: JSONObject = ["action": "add", "name": .string(name)]
            if !taskIds.isEmpty { o["taskIds"] = .array(taskIds.map(JSONValue.string)) }
            return .object(o)
        case .rename(let folderId, let name):
            return .object(["action": "rename", "folderId": .string(folderId), "name": .string(name)])
        case .remove(let folderId):
            return .object(["action": "remove", "folderId": .string(folderId)])
        case .file(let taskId, let folderId):
            var o: JSONObject = ["action": "file", "taskId": .string(taskId)]
            if let folderId { o["folderId"] = .string(folderId) }
            return .object(o)
        }
    }

    /// The result's `folderId`: the folder the edit was about; nil for a task taken out of any.
    static func parseResult(_ value: JSONValue) throws(ProtocolError) -> String? {
        try Fields(value, "result").optStr("folderId")
    }
}

extension TaskRenameParams {
    public static func parse(_ value: JSONValue?) throws(ProtocolError) -> TaskRenameParams {
        let o = try Fields(value, "params")
        return TaskRenameParams(taskId: try o.str("taskId"), name: try o.nameLine(limit: maxNameLength))
    }

    public var json: JSONValue { .object(["taskId": .string(taskId), "name": .string(name)]) }
}

/// `task.titles` (§8.36) result: titles to pick from, best first, at least one.
public enum TaskTitlesResult {
    static func parse(_ value: JSONValue) throws(ProtocolError) -> [String] {
        var titles: [String] = []
        for title in try Fields(value, "result").array("titles") {
            guard let title = title.stringValue else { throw ProtocolError("titles must be strings") }
            titles.append(title)
        }
        guard !titles.isEmpty else { throw ProtocolError("titles is empty") }
        return titles
    }
}

extension [InboxFolder] {
    /// The folder a task is in; the first one wins, as on the desktop.
    public func folder(of taskId: String) -> InboxFolder? {
        first { $0.taskIds.contains(taskId) }
    }

    /// The list after `action`, as the desktop applies it, for showing the
    /// change before the next inbox confirms it. `newId` is the id an added
    /// folder gets here until then.
    public func applying(_ action: FolderUpdateParams.Action, newId: String = "") -> [InboxFolder] {
        var next = self
        func move(_ taskIds: [String], to folderId: String?) {
            for i in next.indices {
                if next[i].id == folderId {
                    next[i].taskIds += taskIds.filter { !next[i].taskIds.contains($0) }
                } else {
                    next[i].taskIds.removeAll { taskIds.contains($0) }
                }
            }
        }
        switch action {
        case .add(let name, let taskIds):
            next.append(InboxFolder(id: newId, name: name))
            move(taskIds, to: newId)
        case .rename(let folderId, let name):
            if let i = next.firstIndex(where: { $0.id == folderId }) { next[i].name = name }
        case .remove(let folderId):
            next.removeAll { $0.id == folderId }
        case .file(let taskId, let folderId):
            // The folder went meanwhile: the task stays where it is.
            guard folderId == nil || next.contains(where: { $0.id == folderId }) else { break }
            move([taskId], to: folderId)
        }
        return next
    }
}

/// One folder of one host as the Inbox shows it.
public struct InboxFolderRows: Sendable, Equatable, Identifiable {
    /// What its header's dot says: the most urgent state among its tasks.
    public enum State: Sendable, Equatable {
        case needsYou, unread, working
    }

    /// The host that keeps the folder.
    public var desktopId: String
    public var folder: InboxFolder
    /// Its tasks, in the order they were filed, whatever state they are in.
    public var entries: [InboxEntry]
    /// How many of its tasks are away until they wake.
    public var snoozed: Int
    public var state: State?

    public var id: String { "\(desktopId):\(folder.id)" }
}

extension InboxPartition {
    /// Splits the Inbox between the folders and the groups. A filed task stays
    /// in its folder while its agent works, answers or needs you, so its row
    /// never jumps; only Snoozed keeps its own, until they wake. A task started
    /// by another (§8.26) stays under it, wherever that one is.
    /// `folders` in the order they show; a task two of them name is in the first.
    public func filing(into folders: [(desktopId: String, folder: InboxFolder)], now: Date) -> (loose: InboxPartition, folders: [InboxFolderRows]) {
        var open: [String: [InboxEntry]] = [:]
        for entry in needsYou + ready + working + drafts { open[entry.task.id, default: []].append(entry) }
        let away = Set(snoozed.map(\.task.id))
        var filed = Set<String>()
        let rows = folders.map { desktopId, folder in
            var entries: [InboxEntry] = []
            var snoozed = 0
            for id in folder.taskIds where filed.insert(id).inserted {
                entries += open[id] ?? []
                if away.contains(id) { snoozed += 1 }
            }
            return InboxFolderRows(desktopId: desktopId, folder: folder, entries: entries, snoozed: snoozed,
                                   state: Self.state(of: entries, now: now))
        }
        var loose = self
        let isLoose: (InboxEntry) -> Bool = { !filed.contains($0.task.id) }
        loose.needsYou = needsYou.filter(isLoose)
        loose.ready = ready.filter(isLoose)
        loose.working = working.filter(isLoose)
        loose.drafts = drafts.filter(isLoose)
        return (loose, rows)
    }

    /// The most urgent state among the tasks and those they started.
    private static func state(of entries: [InboxEntry], now: Date) -> InboxFolderRows.State? {
        let tasks = entries.flatMap { [$0] + $0.descendants }.map(\.task).filter { $0.draft == nil }
        let groups = tasks.map { $0.inboxGroup(now: now) }
        if groups.contains(.needsYou) || tasks.contains(where: { $0.landing?.needsYou == true }) { return .needsYou }
        if zip(tasks, groups).contains(where: { $0.unread && $1.isOpen && $1 != .working }) { return .unread }
        return groups.contains(.working) ? .working : nil
    }
}
