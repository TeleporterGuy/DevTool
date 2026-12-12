import Foundation
import Testing
@testable import DevToolKit

/// `/permissions` in a Codex chat (§8.33): `chat.codex.permissions` and `.update`.
@Suite struct ChatCodexPermissionsTests {
    /// What the desktop's `codexPermissionsView` sends (tests/codex-chat-extras.test.ts).
    static let desktopJSON = """
    {"mode":"ask","reviewer":"auto_review","networkAccess":true,"writableRoots":["/x"],"cwd":"/p","profiles":[{"id":"ci","allowed":true}],"locked":["approvals_reviewer"],"summary":"Project folder, with network · Asks when it needs to leave the sandbox","configPath":"/u/config.toml"}
    """

    @Test func parsesTheDesktopsResultAndRoundTrips() throws {
        let perms = try ChatCodexPermissions.parse(try JSONValue.parse(Self.desktopJSON))
        #expect(perms.mode == "ask")
        #expect(perms.reviewer == .autoReview)
        #expect(perms.networkAccess)
        #expect(perms.writableRoots == ["/x"])
        #expect(perms.profiles == [ChatCodexProfile(id: "ci", allowed: true)])
        #expect(perms.locked == [ChatCodexPermissions.Locked.reviewer])
        #expect(perms.sandboxEditable)
        #expect(!perms.neverAsks)
        #expect(try ChatCodexPermissions.parse(perms.json) == perms)
    }

    @Test func readsUnknownReviewerAsYouAndMissingLockedAsNone() throws {
        let json = #"{"mode":"auto","reviewer":"robot","networkAccess":false,"writableRoots":[],"cwd":"/p","profiles":[],"profile":"ci"}"#
        let perms = try ChatCodexPermissions.parse(try JSONValue.parse(json))
        #expect(perms.reviewer == .user)
        #expect(perms.locked.isEmpty)
        #expect(perms.neverAsks)
        #expect(!perms.sandboxEditable)
        #expect(throws: (any Error).self) { _ = try ChatCodexPermissions.parse(try JSONValue.parse(#"{"mode":"ask"}"#)) }
    }

    @Test func sendsChangesAsTheDesktopParsesThem() {
        let params = ChatCodexPermissionsUpdateParams(tabId: "t", change: .addWritableRoot("/data"))
        #expect(params.json == .object(["tabId": "t", "change": .object(["kind": "writable-root", "path": "/data", "action": "add"])]))
        #expect(ChatCodexPermissionsChange.reviewer(.autoReview).json == .object(["kind": "reviewer", "reviewer": "auto_review"]))
        #expect(ChatCodexPermissionsChange.profile(nil).json == .object(["kind": "profile", "profile": .null]))
        #expect(ChatCodexPermissionsChange.saveDefaults.json == .object(["kind": "save-defaults"]))
        #expect(ChatCodexPermissionsChange.network(true).json == .object(["kind": "network", "enabled": true]))
    }
}
