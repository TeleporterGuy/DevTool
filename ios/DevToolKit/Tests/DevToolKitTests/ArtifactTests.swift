import Foundation
import Testing
@testable import DevToolKit

@Suite struct ArtifactTests {
    let artifact = ChatArtifact(id: "local-" + String(repeating: "a", count: 48), title: "Menu")

    @Test func transcriptRoundTrip() throws {
        let tool = ChatTool(name: "mcp__devtool__create_artifact", summary: "Preview", status: .done,
                            hasDetail: true, artifact: artifact)
        let item = ChatItem(id: "i", .tool(tool))
        #expect(try ChatItem.parse(item.json) == item)
        #expect(throws: ProtocolError.self) {
            try ChatArtifact.parse(.object(["key": .string("../unsafe"), "title": .string("Menu")]))
        }
    }

    @Test func conditionalResponse() throws {
        let data = Data("hello".utf8)
        let hash = ChatArtifact.digest(data)
        #expect(hash == "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
        let same: JSONValue = .object(["digest": .string(hash)])
        #expect(try ChatArtifact.payload(same, known: hash) == nil)
        #expect(throws: ProtocolError.self) { try ChatArtifact.payload(same, known: nil) }
        let result: JSONValue = .object(["digest": .string(hash), "data": .string(data.base64EncodedString())])
        #expect(try ChatArtifact.payload(result, known: nil) == data)
        #expect(throws: ProtocolError.self) {
            try ChatArtifact.payload(.object(["digest": .string(hash), "data": .string("YWJj")]), known: nil)
        }
    }

    @Test func draftChoices() throws {
        let blue = try #require(ArtifactChoice(artifact: artifact, group: "Theme", label: "Blue"))
        #expect(blue.prompt == "[Artifact \"Menu\" · Theme] Blue")
        #expect(blue.id == ArtifactChoice(artifact: artifact, group: "Theme", label: "Red")?.id)
        #expect(blue.id != ArtifactChoice(artifact: artifact, group: "Font", label: "Blue")?.id)
        #expect(ArtifactChoice(artifact: artifact, group: "", label: "A\nB") == nil)
        #expect(ArtifactChoice(artifact: artifact, group: "", label: " ") == nil)
        #expect(ArtifactChoice(artifact: artifact, group: "", label: String(repeating: "🌍", count: 81)) == nil)
    }

    @Test func cleanup() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let cache = FileChatCacheStore(directory: root)
        let page = CachedArtifact(html: Data("page".utf8), image: Data([1, 2]))
        cache.saveArtifact(page, for: artifact, desktopId: "desktop", tabId: "tab")
        cache.prune(desktopId: "desktop", keeping: ["tab"])
        #expect(cache.loadArtifact(artifact, desktopId: "desktop", tabId: "tab") == page)
        #expect(cache.loadArtifact(artifact, desktopId: "other", tabId: "tab") == nil)
        #expect(cache.loadArtifact(artifact, desktopId: "desktop", tabId: "other") == nil)
        let revision = CachedArtifact(html: Data("revised".utf8), image: nil)
        cache.saveArtifact(revision, for: artifact, desktopId: "desktop", tabId: "tab")
        #expect(cache.loadArtifact(artifact, desktopId: "desktop", tabId: "tab") == revision)
        cache.prune(desktopId: "desktop", keeping: [])
        #expect(cache.loadArtifact(artifact, desktopId: "desktop", tabId: "tab") == nil)
        cache.saveArtifact(page, for: artifact, desktopId: "desktop", tabId: "tab")
        cache.deleteAll(desktopId: "desktop")
        #expect(cache.loadArtifact(artifact, desktopId: "desktop", tabId: "tab") == nil)
    }
}
