import Foundation
import Testing
@testable import DevToolKit

/// Project secrets and secret prompts (§8.32): what the phone sends, what it
/// reads back, and the inbox's `secrets`.
@Suite struct ProjectSecretsTests {
    @Test func listParsesWithoutValuesAndRoundTrips() throws {
        let json = """
        { "secrets": [
            { "name": "API_KEY", "kind": "value", "confirm": false, "size": 17, "savedAt": 5, "savedBy": "Mac" },
            { "name": "aws-credentials", "kind": "file", "target": "~/.aws/credentials", "confirm": true, "size": 120, "savedAt": 6 }
          ],
          "canSave": true, "settings": { "deliver": false, "confirmNew": true } }
        """
        let list = try ProjectSecretsList.parse(try JSONValue.parse(json))
        #expect(list.secrets == [
            ProjectSecret(name: "API_KEY", kind: .value, confirm: false, size: 17, savedAt: 5, savedBy: "Mac"),
            ProjectSecret(name: "aws-credentials", kind: .file, target: "~/.aws/credentials", confirm: true, size: 120, savedAt: 6),
        ])
        #expect(list.canSave && !list.deliver && list.confirmNew)
        #expect(try ProjectSecretsList.parse(list.json) == list)
        // An older or slimmer answer: defaults.
        let bare = try ProjectSecretsList.parse(try JSONValue.parse(#"{ "secrets": [] }"#))
        #expect(bare.canSave && bare.deliver && !bare.confirmNew)
        #expect(throws: (any Error).self) { _ = try ProjectSecretsList.parse(try JSONValue.parse(#"{ "secrets": [{ "name": "X" }] }"#)) }
    }

    @Test func paramsEncodeAsTheSpecSays() throws {
        #expect(ProjectSecretParams.setValue(projectId: "p", name: "API_KEY", value: "v", confirm: true)
            == .object(["projectId": .string("p"), "name": .string("API_KEY"), "value": .string("v"), "confirm": .bool(true)]))
        #expect(ProjectSecretParams.setValue(projectId: "p", name: "API_KEY", value: "v")
            == .object(["projectId": .string("p"), "name": .string("API_KEY"), "value": .string("v")]))
        #expect(ProjectSecretParams.setFile(projectId: "p", name: "npmrc", target: "~/.npmrc", content: Data("abcd".utf8))
            == .object(["projectId": .string("p"), "name": .string("npmrc"), "target": .string("~/.npmrc"), "content": .string("YWJjZA==")]))
        #expect(ProjectSecretParams.import(projectId: "p", picks: [(target: "~/.npmrc", name: nil), (target: ".env", name: "env")])
            == .object(["projectId": .string("p"), "picks": .array([
                .object(["target": .string("~/.npmrc")]),
                .object(["target": .string(".env"), "name": .string("env")]),
            ])]))
        #expect(SecretAnswer.params(requestId: "r", answer: .value("sk", remember: false))
            == .object(["requestId": .string("r"), "answer": .object(["kind": .string("value"), "value": .string("sk"), "remember": .bool(false)])]))
        #expect(SecretAnswer.allow.json == .object(["kind": .string("allow")]))
        #expect(SecretAnswer.decline.json == .object(["kind": .string("decline")]))
    }

    @Test func importAnswersParse() throws {
        let candidates = try ProjectSecretImportCandidate.parseList(try JSONValue.parse("""
        { "candidates": [{ "path": "/home/u/.aws/config", "target": "~/.aws/config", "name": "aws-config", "size": 40, "tooBig": false },
                         { "path": "/home/u/.kube/config", "target": "~/.kube/config", "name": "kube-config", "size": 2000000, "tooBig": true }] }
        """))
        #expect(candidates.map(\.name) == ["aws-config", "kube-config"])
        #expect(candidates[1].tooBig && !candidates[0].tooBig)
        let result = try ProjectSecretsImportResult.parse(try JSONValue.parse("""
        { "imported": [{ "name": "aws-config", "kind": "file", "target": "~/.aws/config", "confirm": false, "size": 40, "savedAt": 1 }],
          "errors": [{ "target": "~/.kube/config", "error": "too big" }] }
        """))
        #expect(result.imported.map(\.name) == ["aws-config"])
        #expect(result.errors.map(\.target) == ["~/.kube/config"])
    }

    @Test func inboxCarriesSecretPromptsInBothDecoders() throws {
        let json = """
        { "desktop": { "id": "d", "name": "Mac" }, "generatedAt": 1, "projects": [],
          "secrets": [
            { "id": "r1", "kind": "approve", "projectId": "p", "taskId": "t", "name": "aws-credentials", "reason": "Confirm each use", "target": "~/.aws/credentials", "createdAt": 2 },
            { "id": "r2", "kind": "value", "projectId": "p", "taskId": "t", "name": "OPENAI_API_KEY", "reason": "call the API", "file": ".env", "saved": true, "canRemember": false, "createdAt": 3 }
          ] }
        """
        let expected = [
            InboxSecretRequest(id: "r1", kind: .approve, projectId: "p", taskId: "t", name: "aws-credentials", reason: "Confirm each use",
                               target: "~/.aws/credentials", createdAt: 2),
            InboxSecretRequest(id: "r2", kind: .value, projectId: "p", taskId: "t", name: "OPENAI_API_KEY", reason: "call the API",
                               file: ".env", saved: true, canRemember: false, createdAt: 3),
        ]
        let wire = try Inbox.parse(try JSONValue.parse(json))
        #expect(wire.secrets == expected)
        #expect(try Inbox.parse(wire.json).secrets == expected)
        let decoded = try JSONDecoder().decode(Inbox.self, from: Data(json.utf8))
        #expect(decoded.secrets == expected)
        // The cache's round trip keeps them.
        let cached = try JSONDecoder().decode(Inbox.self, from: try JSONEncoder().encode(decoded))
        #expect(cached.secrets == expected)
        let none = try Inbox.parse(try JSONValue.parse(#"{ "desktop": { "id": "d", "name": "n" }, "generatedAt": 1, "projects": [] }"#))
        #expect(none.secrets.isEmpty)
    }

    @Test func namesAndTargetsAsTheDesktopEditorMakesThem() {
        #expect(ProjectSecretNames.valueName("openai api-key") == "OPENAI_API_KEY")
        #expect(ProjectSecretNames.isValidValueName("OPENAI_API_KEY"))
        #expect(!ProjectSecretNames.isValidValueName("1KEY"))
        #expect(!ProjectSecretNames.isValidValueName(""))
        #expect(ProjectSecretNames.fileName(for: "~/.aws/credentials") == "aws-credentials")
        #expect(ProjectSecretNames.fileName(for: "~/.docker/config.json") == "docker-config.json")
        #expect(ProjectSecretNames.fileName(for: ".env.local") == "env.local")
        #expect(ProjectSecretNames.fileName(for: "config/master key") == "config-master-key")
        #expect(ProjectSecretNames.isValidFileName("aws-credentials"))
        #expect(!ProjectSecretNames.isValidFileName("-x"))
        #expect(ProjectSecretNames.normalizedTarget(" ~/.aws//credentials ") == "~/.aws/credentials")
        #expect(ProjectSecretNames.normalizedTarget("./config/master.key") == "config/master.key")
        #expect(ProjectSecretNames.normalizedTarget("/etc/passwd") == nil)
        #expect(ProjectSecretNames.normalizedTarget("../x") == nil)
        #expect(ProjectSecretNames.normalizedTarget(".git/config") == nil)
        #expect(ProjectSecretNames.normalizedTarget("~root/x") == nil)
        #expect(ProjectSecretNames.normalizedTarget("C:/x") == nil)
    }

    @Test func phoneAnsweringDropsTheDesktopHint() throws {
        let json = """
        { "desktop": { "id": "d", "name": "Mac" }, "generatedAt": 1, "projects": [{ "id": "p", "name": "P", "remote": false, "streams": [],
          "tasks": [{ "id": "t", "name": "T", "streamId": "s", "streamName": "main", "status": "attention", "activity": "Needs secret API_KEY. Answer on desktop",
                      "tabs": [{ "id": "a", "type": "claude", "title": "C", "status": "attention", "activity": "Needs secret API_KEY. Answer on desktop" }] }] }] }
        """
        let inbox = try Inbox.parse(try JSONValue.parse(json)).answeringSecretsOnPhone()
        #expect(inbox.projects[0].tasks[0].activity == "Needs secret API_KEY")
        #expect(inbox.projects[0].tasks[0].tabs[0].activity == "Needs secret API_KEY")
    }
}
