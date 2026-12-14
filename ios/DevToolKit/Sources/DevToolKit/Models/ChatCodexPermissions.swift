import Foundation

// `/permissions` in a Codex chat (§8.33): `chat.codex.permissions` and `.update`,
// behind `DesktopFeature.chatCodexPermissions`. Codex has no allow/ask/deny rules:
// the chat's mode, who reviews approval requests, and the workspace sandbox's
// network access and extra writable folders.

/// Who answers Codex's approval requests: you (cards), or Codex's own review agent.
public enum ChatCodexReviewer: String, Sendable, Equatable, CaseIterable {
    case user
    case autoReview = "auto_review"

    public var label: String {
        switch self {
        case .user: "You"
        case .autoReview: "Auto-review"
        }
    }

    public var detail: String {
        switch self {
        case .user: "Approval requests come to you as cards."
        case .autoReview: "Codex's review agent approves or denies requests by risk; only what it can't decide reaches you."
        }
    }
}

public struct ChatCodexProfile: Sendable, Equatable, Identifiable {
    public var id: String
    public var description: String?
    public var allowed: Bool

    public init(id: String, description: String? = nil, allowed: Bool = true) {
        self.id = id
        self.description = description
        self.allowed = allowed
    }
}

/// `chat.codex.permissions` result.
public struct ChatCodexPermissions: Sendable, Equatable {
    /// One of the Codex modes `chat.settings` takes (`read-only`, `ask`, `ask-review`, `auto`, `full-access`).
    public var mode: String
    public var reviewer: ChatCodexReviewer
    public var networkAccess: Bool
    /// Writable besides `cwd`, absolute.
    public var writableRoots: [String]
    public var cwd: String
    /// A named profile used instead of the mode's sandbox.
    public var profile: String?
    public var profiles: [ChatCodexProfile]
    /// Settings an admin fixes (see `ChatCodexPermissions.Locked`).
    public var locked: [String]
    /// What Codex reports the thread runs with, as one line.
    public var summary: String?
    public var configPath: String?

    public enum Locked {
        public static let reviewer = "approvals_reviewer"
        public static let network = "sandbox_workspace_write.network_access"
        public static let writableRoots = "sandbox_workspace_write.writable_roots"
    }

    /// Network access and extra folders count only in the workspace sandbox (Ask and Auto), without a profile.
    public var sandboxEditable: Bool { (mode == "ask" || mode == "ask-review" || mode == "auto") && profile == nil }
    /// A mode that never asks has nothing to review.
    public var neverAsks: Bool { mode == "auto" || mode == "full-access" }

    public init(mode: String, reviewer: ChatCodexReviewer, networkAccess: Bool, writableRoots: [String], cwd: String,
                profile: String? = nil, profiles: [ChatCodexProfile] = [], locked: [String] = [], summary: String? = nil, configPath: String? = nil) {
        self.mode = mode
        self.reviewer = reviewer
        self.networkAccess = networkAccess
        self.writableRoots = writableRoots
        self.cwd = cwd
        self.profile = profile
        self.profiles = profiles
        self.locked = locked
        self.summary = summary
        self.configPath = configPath
    }
}

/// One change to a Codex chat's permissions.
public enum ChatCodexPermissionsChange: Sendable, Equatable {
    case mode(String)
    case reviewer(ChatCodexReviewer)
    case network(Bool)
    case addWritableRoot(String)
    case removeWritableRoot(String)
    case profile(String?)
    /// Write the reviewer, network access and folders to the user's Codex config.
    case saveDefaults
}

/// `chat.codex.permissions.update` params.
public struct ChatCodexPermissionsUpdateParams: Sendable, Equatable {
    public var tabId: String
    public var change: ChatCodexPermissionsChange

    public init(tabId: String, change: ChatCodexPermissionsChange) {
        self.tabId = tabId
        self.change = change
    }
}

// MARK: - Wire

extension ChatCodexPermissions {
    /// An unknown `reviewer` reads as `user`; a missing `locked` as none.
    public static func parse(_ value: JSONValue?) throws(ProtocolError) -> ChatCodexPermissions {
        let o = try Fields(value, "result")
        let profiles = try o.array("profiles").map { (raw: JSONValue) throws(ProtocolError) -> ChatCodexProfile in
            let p = try Fields(raw, "profile")
            return ChatCodexProfile(id: try p.str("id"), description: try p.optStr("description"), allowed: try p.bool("allowed"))
        }
        return ChatCodexPermissions(
            mode: try o.str("mode"),
            reviewer: ChatCodexReviewer(rawValue: try o.str("reviewer")) ?? .user,
            networkAccess: try o.bool("networkAccess"),
            writableRoots: try o.strings("writableRoots"),
            cwd: try o.str("cwd"),
            profile: try o.optStr("profile"),
            profiles: profiles,
            locked: o.isUnset("locked") ? [] : try o.strings("locked"),
            summary: try o.optStr("summary"),
            configPath: try o.optStr("configPath"))
    }

    public var json: JSONValue {
        var o: JSONObject = [
            "mode": .string(mode), "reviewer": .string(reviewer.rawValue), "networkAccess": .bool(networkAccess),
            "writableRoots": .array(writableRoots.map(JSONValue.string)), "cwd": .string(cwd),
            "profiles": .array(profiles.map { profile in
                var p: JSONObject = ["id": .string(profile.id), "allowed": .bool(profile.allowed)]
                if let description = profile.description { p["description"] = .string(description) }
                return .object(p)
            }),
            "locked": .array(locked.map(JSONValue.string)),
        ]
        if let profile { o["profile"] = .string(profile) }
        if let summary { o["summary"] = .string(summary) }
        if let configPath { o["configPath"] = .string(configPath) }
        return .object(o)
    }
}

extension ChatCodexPermissionsChange {
    public var json: JSONValue {
        switch self {
        case .mode(let mode): .object(["kind": "mode", "mode": .string(mode)])
        case .reviewer(let reviewer): .object(["kind": "reviewer", "reviewer": .string(reviewer.rawValue)])
        case .network(let enabled): .object(["kind": "network", "enabled": .bool(enabled)])
        case .addWritableRoot(let path): .object(["kind": "writable-root", "path": .string(path), "action": "add"])
        case .removeWritableRoot(let path): .object(["kind": "writable-root", "path": .string(path), "action": "remove"])
        case .profile(let profile): .object(["kind": "profile", "profile": profile.map(JSONValue.string) ?? .null])
        case .saveDefaults: .object(["kind": "save-defaults"])
        }
    }
}

extension ChatCodexPermissionsUpdateParams {
    public var json: JSONValue { .object(["tabId": .string(tabId), "change": change.json]) }
}
