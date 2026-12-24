import Foundation
import Testing
@testable import DevToolKit

@Suite struct ProjectPickerTests {
    private func choice(_ name: String, on desktop: String, local: Int64 = 0, remote: Int64? = nil,
                        offline: Bool = false, missing: Bool = false) -> ProjectChoice {
        var project = InboxProject(id: name, name: name, tasks: [], missingFolder: missing)
        project.lastUsedAt = remote
        return ProjectChoice(desktopId: desktop, desktopName: desktop, project: project, offline: offline, localUse: local)
    }

    @Test func combinedHistoryAndOfflinePlacement() {
        let rows = [choice("Alpha", on: "Office", remote: 90, offline: true),
                    choice("Zeta", on: "Studio", local: 50, remote: 10),
                    choice("Alpha", on: "Laptop", local: 20, remote: 40),
                    choice("Beta", on: "Office", local: 100, offline: true)]
        #expect(ProjectChoice.listed(rows, by: .recent).map(\.id) == ["Studio/Zeta", "Laptop/Alpha", "Office/Beta", "Office/Alpha"])
        #expect(ProjectChoice.listed(rows, by: .alphabetical).map(\.id) == ["Laptop/Alpha", "Studio/Zeta", "Office/Alpha", "Office/Beta"])
        #expect(ProjectChoice.preferred(rows)?.id == "Studio/Zeta")
        #expect(ProjectChoice.preferred(rows.filter(\.offline)) == nil)
    }

    @Test func searchAndTies() {
        let rows = [choice("Notes 10", on: "Mac"), choice("Notes 2", on: "Mini"), choice("Notes 2", on: "Mac")]
        #expect(ProjectChoice.listed(rows, by: .recent, search: " notes ").map(\.id) == ["Mac/Notes 2", "Mini/Notes 2", "Mac/Notes 10"])
        #expect(ProjectChoice.listed(rows, by: .alphabetical, search: "MAC").map(\.id) == ["Mac/Notes 2", "Mac/Notes 10"])
        #expect(ProjectChoice.listed(rows, by: .recent, search: "unknown").isEmpty)
    }

    @Test func desktopTimestampDecodesAndUnavailableFolderIsSkipped() throws {
        let json = #"{"id":"a","name":"API","tasks":[],"lastUsedAt":1790000000000}"#
        let project = try JSONDecoder().decode(InboxProject.self, from: Data(json.utf8))
        #expect(project.lastUsedAt == 1_790_000_000_000)
        let rows = [choice("API", on: "Mac", remote: 99, missing: true), choice("Web", on: "Mac", remote: 60)]
        #expect(ProjectChoice.preferred(rows)?.id == "Mac/Web")
    }
}
