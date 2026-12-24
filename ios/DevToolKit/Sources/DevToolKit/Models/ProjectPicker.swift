import Foundation

public enum ProjectOrder: String {
    case recent, alphabetical
}

public struct ProjectChoice: Identifiable {
    public let desktopId: String
    public let desktopName: String
    public let project: InboxProject
    public let offline: Bool
    public let lastUsedAt: Int64
    public var id: String { "\(desktopId)/\(project.id)" }

    public init(desktopId: String, desktopName: String, project: InboxProject, offline: Bool, localUse: Int64) {
        self.desktopId = desktopId
        self.desktopName = desktopName
        self.project = project
        self.offline = offline
        lastUsedAt = max(localUse, project.lastUsedAt ?? 0)
    }

    public static func listed(_ choices: [Self], by order: ProjectOrder, search: String = "") -> [Self] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return choices.filter {
            query.isEmpty || $0.project.name.localizedStandardContains(query) || $0.desktopName.localizedStandardContains(query)
        }.sorted { a, b in
            if a.offline != b.offline { return !a.offline }
            if order == .recent, a.lastUsedAt != b.lastUsedAt { return a.lastUsedAt > b.lastUsedAt }
            let name = a.project.name.localizedStandardCompare(b.project.name)
            if name != .orderedSame { return name == .orderedAscending }
            let desktop = a.desktopName.localizedStandardCompare(b.desktopName)
            return desktop == .orderedSame ? a.id < b.id : desktop == .orderedAscending
        }
    }

    public static func preferred(_ choices: [Self]) -> Self? {
        let online = listed(choices, by: .recent).filter { !$0.offline }
        return online.first { !$0.project.missingFolder && !$0.project.moving } ?? online.first
    }
}
