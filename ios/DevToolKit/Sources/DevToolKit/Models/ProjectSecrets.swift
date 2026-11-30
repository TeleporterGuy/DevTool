import Foundation

/// Project secrets (§8.32): the named values and files a project's host gives
/// every task of the project. The phone edits them write-only: names, kinds,
/// targets and flags come back, never a value.
public enum ProjectSecretOp {
    public static let list = "project.secrets.list"
    public static let setValue = "project.secrets.setValue"
    public static let setFile = "project.secrets.setFile"
    public static let delete = "project.secrets.delete"
    public static let setConfirm = "project.secrets.setConfirm"
    public static let importCandidates = "project.secrets.importCandidates"
    public static let `import` = "project.secrets.import"
    /// `secret.answer`: Allow or Deny an approval, or the value an agent asked for.
    public static let answer = "secret.answer"
}

public enum ProjectSecretLimits {
    /// A value's characters.
    public static let value = 64 * 1024
    /// A file's bytes.
    public static let file = 1024 * 1024
    /// A file secret's name.
    public static let fileName = 64
    /// A value secret's name.
    public static let valueName = 128
}

/// One secret as the phone sees it: everything but the value.
public struct ProjectSecret: Sendable, Equatable, Identifiable {
    public enum Kind: String, Sendable { case value, file }

    public var name: String
    public var kind: Kind
    /// A file's target: `~/.aws/credentials` or `config/master.key`.
    public var target: String?
    /// Confirm each use.
    public var confirm: Bool
    /// Bytes.
    public var size: Int64
    /// Unix milliseconds.
    public var savedAt: Int64
    public var savedBy: String?

    public var id: String { name }

    public init(name: String, kind: Kind, target: String? = nil, confirm: Bool, size: Int64, savedAt: Int64, savedBy: String? = nil) {
        self.name = name
        self.kind = kind
        self.target = target
        self.confirm = confirm
        self.size = size
        self.savedAt = savedAt
        self.savedBy = savedBy
    }

    public static func parse(_ value: JSONValue) throws(ProtocolError) -> ProjectSecret {
        let o = try Fields(value, "secret")
        return ProjectSecret(
            name: try o.str("name"),
            kind: try o.str("kind") == "file" ? .file : .value,
            target: try o.optStr("target"),
            confirm: o.flag("confirm"),
            size: try o.int("size"),
            savedAt: try o.int("savedAt"),
            savedBy: try o.optStr("savedBy")
        )
    }

    /// `project.secrets.setValue` / `.setFile` result: `{ secret }`.
    public static func parseSetResult(_ value: JSONValue) throws(ProtocolError) -> ProjectSecret {
        let o = try Fields(value, "result")
        return try parse(o["secret"] ?? .null)
    }

    public var json: JSONValue {
        var o: JSONObject = [
            "name": .string(name), "kind": .string(kind.rawValue), "confirm": .bool(confirm),
            "size": .int(size), "savedAt": .int(savedAt),
        ]
        if let target { o["target"] = .string(target) }
        if let savedBy { o["savedBy"] = .string(savedBy) }
        return .object(o)
    }

    public var savedDate: Date { Date(unixMilliseconds: savedAt) }
}

/// `project.secrets.list` result.
public struct ProjectSecretsList: Sendable, Equatable {
    public var secrets: [ProjectSecret]
    /// The host can encrypt secrets now; adding fails while it can't.
    public var canSave: Bool
    /// Give tasks their project's secrets (the host's switch, read-only here).
    public var deliver: Bool
    /// New secrets start flagged Confirm each use (the host's switch, read-only here).
    public var confirmNew: Bool

    public init(secrets: [ProjectSecret], canSave: Bool = true, deliver: Bool = true, confirmNew: Bool = false) {
        self.secrets = secrets
        self.canSave = canSave
        self.deliver = deliver
        self.confirmNew = confirmNew
    }

    public static func parse(_ value: JSONValue) throws(ProtocolError) -> ProjectSecretsList {
        let o = try Fields(value, "result")
        var secrets: [ProjectSecret] = []
        for item in try o.array("secrets") { secrets.append(try ProjectSecret.parse(item)) }
        let settings = o.isUnset("settings") ? nil : try Fields(o["settings"], "settings")
        return ProjectSecretsList(
            secrets: secrets,
            canSave: o.isUnset("canSave") ? true : try o.bool("canSave"),
            deliver: (try settings.map { (s) throws(ProtocolError) in s.isUnset("deliver") ? true : try s.bool("deliver") }) ?? true,
            confirmNew: settings?.flag("confirmNew") ?? false
        )
    }

    public var json: JSONValue {
        .object([
            "secrets": .array(secrets.map(\.json)),
            "canSave": .bool(canSave),
            "settings": .object(["deliver": .bool(deliver), "confirmNew": .bool(confirmNew)]),
        ])
    }
}

/// A file on the project's host that Import offers.
public struct ProjectSecretImportCandidate: Sendable, Equatable, Identifiable {
    public var path: String
    public var target: String
    public var name: String
    public var size: Int64
    /// Over the file limit: listed, but import refuses it.
    public var tooBig: Bool

    public var id: String { target }

    public init(path: String, target: String, name: String, size: Int64, tooBig: Bool = false) {
        self.path = path
        self.target = target
        self.name = name
        self.size = size
        self.tooBig = tooBig
    }

    public static func parse(_ value: JSONValue) throws(ProtocolError) -> ProjectSecretImportCandidate {
        let o = try Fields(value, "candidate")
        return ProjectSecretImportCandidate(path: try o.str("path"), target: try o.str("target"), name: try o.str("name"),
                                            size: try o.int("size"), tooBig: o.flag("tooBig"))
    }

    /// `project.secrets.importCandidates` result.
    public static func parseList(_ value: JSONValue) throws(ProtocolError) -> [ProjectSecretImportCandidate] {
        let o = try Fields(value, "result")
        var out: [ProjectSecretImportCandidate] = []
        for item in try o.array("candidates") { out.append(try parse(item)) }
        return out
    }
}

/// `project.secrets.import` result: what was saved, and what failed with why.
public struct ProjectSecretsImportResult: Sendable, Equatable {
    public var imported: [ProjectSecret]
    public var errors: [(target: String, error: String)]

    public init(imported: [ProjectSecret], errors: [(target: String, error: String)] = []) {
        self.imported = imported
        self.errors = errors
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.imported == rhs.imported && lhs.errors.map(\.target) == rhs.errors.map(\.target) && lhs.errors.map(\.error) == rhs.errors.map(\.error)
    }

    public static func parse(_ value: JSONValue) throws(ProtocolError) -> ProjectSecretsImportResult {
        let o = try Fields(value, "result")
        var imported: [ProjectSecret] = []
        for item in try o.array("imported") { imported.append(try ProjectSecret.parse(item)) }
        var errors: [(target: String, error: String)] = []
        if !o.isUnset("errors") {
            for item in try o.array("errors") {
                let e = try Fields(item, "error")
                errors.append((target: try e.str("target"), error: try e.str("error")))
            }
        }
        return ProjectSecretsImportResult(imported: imported, errors: errors)
    }
}

/// The params of the `project.secrets.*` ops, as the phone sends them.
public enum ProjectSecretParams {
    public static func project(_ projectId: String) -> JSONValue {
        .object(["projectId": .string(projectId)])
    }

    public static func setValue(projectId: String, name: String, value: String, confirm: Bool? = nil) -> JSONValue {
        var o: JSONObject = ["projectId": .string(projectId), "name": .string(name), "value": .string(value)]
        if let confirm { o["confirm"] = .bool(confirm) }
        return .object(o)
    }

    /// `content` goes base64 (standard alphabet, padded).
    public static func setFile(projectId: String, name: String, target: String, content: Data, confirm: Bool? = nil) -> JSONValue {
        var o: JSONObject = [
            "projectId": .string(projectId), "name": .string(name), "target": .string(target),
            "content": .string(content.base64EncodedString()),
        ]
        if let confirm { o["confirm"] = .bool(confirm) }
        return .object(o)
    }

    public static func delete(projectId: String, name: String) -> JSONValue {
        .object(["projectId": .string(projectId), "name": .string(name)])
    }

    public static func setConfirm(projectId: String, name: String, confirm: Bool) -> JSONValue {
        .object(["projectId": .string(projectId), "name": .string(name), "confirm": .bool(confirm)])
    }

    public static func `import`(projectId: String, picks: [(target: String, name: String?)]) -> JSONValue {
        .object([
            "projectId": .string(projectId),
            "picks": .array(picks.map { pick in
                var p: JSONObject = ["target": .string(pick.target)]
                if let name = pick.name { p["name"] = .string(name) }
                return .object(p)
            }),
        ])
    }
}

/// `secret.answer` `answer`.
public enum SecretAnswer: Sendable, Equatable {
    /// An approval: give the project secret to this task.
    case allow
    case decline
    /// The value the project already has under that name.
    case saved
    /// A typed value; `remember` keeps it as a project secret on the host.
    case value(String, remember: Bool)

    public var json: JSONValue {
        switch self {
        case .allow: .object(["kind": .string("allow")])
        case .decline: .object(["kind": .string("decline")])
        case .saved: .object(["kind": .string("saved")])
        case .value(let value, let remember): .object(["kind": .string("value"), "value": .string(value), "remember": .bool(remember)])
        }
    }

    public static func params(requestId: String, answer: SecretAnswer) -> JSONValue {
        .object(["requestId": .string(requestId), "answer": answer.json])
    }
}

/// An open secret prompt in the inbox (§8.32 `secrets`).
public struct InboxSecretRequest: Codable, Sendable, Equatable, Identifiable {
    public enum Kind: String, Codable, Sendable {
        /// An agent's `request_secret`, answered with a value.
        case value
        /// A Confirm each use secret waiting for Allow or Deny.
        case approve
    }

    public var id: String
    public var kind: Kind
    public var projectId: String
    public var taskId: String
    public var name: String
    public var reason: String
    /// `value`: where the value is written, relative to the task's folder.
    public var file: String?
    /// `approve`: a file secret's target.
    public var target: String?
    /// `value`: the project has a value saved under `name`.
    public var saved: Bool
    /// `value`: the host can keep it (Remember).
    public var canRemember: Bool
    /// Unix milliseconds.
    public var createdAt: Int64

    public init(id: String, kind: Kind, projectId: String, taskId: String, name: String, reason: String = "",
                file: String? = nil, target: String? = nil, saved: Bool = false, canRemember: Bool = true, createdAt: Int64) {
        self.id = id
        self.kind = kind
        self.projectId = projectId
        self.taskId = taskId
        self.name = name
        self.reason = reason
        self.file = file
        self.target = target
        self.saved = saved
        self.canRemember = canRemember
        self.createdAt = createdAt
    }

    public var json: JSONValue {
        var o: JSONObject = [
            "id": .string(id), "kind": .string(kind.rawValue), "projectId": .string(projectId), "taskId": .string(taskId),
            "name": .string(name), "reason": .string(reason), "createdAt": .int(createdAt),
        ]
        if let file { o["file"] = .string(file) }
        if let target { o["target"] = .string(target) }
        if saved { o["saved"] = .bool(true) }
        if !canRemember { o["canRemember"] = .bool(false) }
        return .object(o)
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, projectId, taskId, name, reason, file, target, saved, canRemember, createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        // A kind this build doesn't know is answered as a value prompt would be: not at all.
        kind = Kind(rawValue: try c.decodeIfPresent(String.self, forKey: .kind) ?? "value") ?? .value
        projectId = try c.decode(String.self, forKey: .projectId)
        taskId = try c.decode(String.self, forKey: .taskId)
        name = try c.decode(String.self, forKey: .name)
        reason = try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
        file = try c.decodeIfPresent(String.self, forKey: .file)
        target = try c.decodeIfPresent(String.self, forKey: .target)
        saved = try c.decodeIfPresent(Bool.self, forKey: .saved) ?? false
        canRemember = try c.decodeIfPresent(Bool.self, forKey: .canRemember) ?? true
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(kind, forKey: .kind)
        try c.encode(projectId, forKey: .projectId)
        try c.encode(taskId, forKey: .taskId)
        try c.encode(name, forKey: .name)
        try c.encode(reason, forKey: .reason)
        try c.encodeIfPresent(file, forKey: .file)
        try c.encodeIfPresent(target, forKey: .target)
        if saved { try c.encode(true, forKey: .saved) }
        if !canRemember { try c.encode(false, forKey: .canRemember) }
        try c.encode(createdAt, forKey: .createdAt)
    }
}

/// What the Secrets sheet's forms do to names and targets, as the desktop's editor does.
public enum ProjectSecretNames {
    /// A value's name as typed: upper case, anything outside `A-Z0-9_` becomes `_`.
    public static func valueName(_ typed: String) -> String {
        String(typed.uppercased().map { c in
            (c.isASCII && (c.isLetter || c.isNumber)) || c == "_" ? c : "_"
        })
    }

    /// An env var name the host takes: `^[A-Z_][A-Z0-9_]{0,127}$`.
    public static func isValidValueName(_ name: String) -> Bool {
        guard let first = name.first, name.count <= ProjectSecretLimits.valueName else { return false }
        guard first == "_" || (first.isASCII && first.isUppercase) else { return false }
        return name.allSatisfy { $0 == "_" || ($0.isASCII && ($0.isUppercase || $0.isNumber)) }
    }

    /// A file secret's name the host takes: `^[a-z0-9][a-z0-9._-]{0,63}$`.
    public static func isValidFileName(_ name: String) -> Bool {
        guard let first = name.first, name.count <= ProjectSecretLimits.fileName else { return false }
        let ok: (Character) -> Bool = { $0.isASCII && ($0.isLowercase || $0.isNumber) }
        guard ok(first) else { return false }
        return name.allSatisfy { ok($0) || $0 == "." || $0 == "_" || $0 == "-" }
    }

    /// The name a file secret gets from its target (`~/.aws/credentials` → `aws-credentials`),
    /// as `fileSecretNameFor` on the desktop.
    public static func fileName(for target: String) -> String {
        let rel = target.hasPrefix("~/") ? String(target.dropFirst(2)) : target
        let parts = rel.split(separator: "/").map { part in
            String(part.drop { $0 == "." })
        }.filter { !$0.isEmpty }
        var slug = ""
        var lastDash = false
        for c in parts.joined(separator: "-").lowercased() {
            let keep = c.isASCII && (c.isLetter || c.isNumber || c == "." || c == "_" || c == "-")
            if keep && c != "-" {
                slug.append(c)
                lastDash = false
            } else if !lastDash {
                slug.append("-")
                lastDash = true
            }
        }
        while let first = slug.first, !(first.isASCII && (first.isLetter || first.isNumber)) { slug.removeFirst() }
        return slug.isEmpty ? "file" : String(slug.prefix(ProjectSecretLimits.fileName))
    }

    /// Where a file secret can go: `~/…` or a path inside the project; never
    /// another absolute path, `..` or `.git`. Nil when it can't.
    public static func normalizedTarget(_ typed: String) -> String? {
        let raw = typed.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\", with: "/")
        let home = raw.hasPrefix("~/")
        if raw.hasPrefix("~") && !home { return nil }
        let rest = home ? String(raw.dropFirst(2)) : raw
        if rest.isEmpty || rest.hasPrefix("/") || rest.contains("\0") { return nil }
        if rest.count >= 2, rest.dropFirst().first == ":" { return nil }
        var parts: [String] = []
        for part in rest.split(separator: "/", omittingEmptySubsequences: true) where part != "." {
            if part == ".." || part.lowercased() == ".git" { return nil }
            parts.append(String(part))
        }
        guard !parts.isEmpty else { return nil }
        let joined = parts.joined(separator: "/")
        return home ? "~/\(joined)" : joined
    }

    /// Targets the Add file form offers.
    public static let presets = [
        "~/.aws/credentials", "~/.aws/config", "~/.kube/config", "~/.docker/config.json",
        "~/.npmrc", "~/.netrc", ".env.local",
    ]
}

extension Inbox {
    /// The host's line for a task waiting on `request_secret`.
    static let answerOnDesktop = ". Answer on desktop"

    /// For a host that lists `secret.answer` (§8.32): its "Needs secret X.
    /// Answer on desktop" lines lose the second sentence, since the phone's
    /// Inbox answers it now. An older host's lines are left as they are.
    public func answeringSecretsOnPhone() -> Inbox {
        func strip(_ text: String?) -> String? {
            guard let text, text.hasPrefix("Needs secret "), text.hasSuffix(Self.answerOnDesktop) else { return text }
            return String(text.dropLast(Self.answerOnDesktop.count))
        }
        var out = self
        for p in out.projects.indices {
            for t in out.projects[p].tasks.indices {
                out.projects[p].tasks[t].activity = strip(out.projects[p].tasks[t].activity)
                for b in out.projects[p].tasks[t].tabs.indices {
                    out.projects[p].tasks[t].tabs[b].activity = strip(out.projects[p].tasks[t].tabs[b].activity)
                }
            }
        }
        return out
    }
}
