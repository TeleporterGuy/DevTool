import CryptoKit
import Foundation

/// A DevTool HTML document. Revisions share a key within a tab.
public struct ChatArtifact: Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String

    static func parse(_ value: JSONValue?) throws(ProtocolError) -> Self {
        let f = try Fields(value, "artifact")
        let key = try f.str("key")
        let title = try f.str("title")
        guard key.utf8.count == 54, key.hasPrefix("local-"),
              key.dropFirst(6).allSatisfy({ $0.isASCII && $0.isHexDigit }),
              !title.isEmpty, title.utf16.count <= 120 else { throw ProtocolError("Invalid artifact") }
        return Self(id: key, title: title)
    }

    var json: JSONValue { .object(["key": .string(id), "title": .string(title)]) }

    public static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func payload(_ value: JSONValue, known: String?) throws(ProtocolError) -> Data? {
        let f = try Fields(value, "artifact response")
        let hash = try f.str("digest")
        if f.isUnset("data"), known == hash { return nil }
        guard let data = Data(base64Encoded: try f.str("data")), !data.isEmpty,
              data.count <= 512 * 1024, digest(data) == hash, String(data: data, encoding: .utf8) != nil
        else { throw ProtocolError("Invalid artifact content") }
        return data
    }
}

public struct ArtifactChoice: Equatable, Sendable, Identifiable {
    public let artifact: ChatArtifact
    public let group: String
    public let label: String
    public var id: String { artifact.id + group }

    public init?(artifact: ChatArtifact, group: String, label: String) {
        guard group.utf16.count <= 60, label.utf16.count <= 160,
              !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              (group + label).rangeOfCharacter(from: .newlines) == nil else { return nil }
        self.artifact = artifact
        self.group = group
        self.label = label
    }

    public var prompt: String {
        let title = String(decoding: (try? JSONEncoder().encode(artifact.title)) ?? Data(), as: UTF8.self)
        return "[Artifact \(title)\(group.isEmpty ? "" : " · " + group)] \(label)"
    }
}
