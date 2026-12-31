import Foundation

/// A display-only projection. Keep the original item IDs for search, details and paging.
public enum ChatTimelineRow: Identifiable {
    case item(ChatItem)
    case activity(ChatActivity)

    public enum ID: Hashable {
        case item(String)
        case activity(String)
    }

    public var id: ID {
        switch self {
        case .item(let item): .item(item.id)
        case .activity(let group): .activity(group.id)
        }
    }

    public func contains(_ itemID: String) -> Bool {
        switch self {
        case .item(let item): item.id == itemID
        case .activity(let group): group.items.contains { $0.id == itemID }
        }
    }

    public static func build(_ items: [ChatItem], expanded: Set<String>) -> [Self] {
        var rows: [Self] = []
        var group = ChatActivity()
        func flush() {
            guard !group.items.isEmpty else { return }
            group.isExpanded = expanded.contains(group.id)
            rows.append(.activity(group))
            if group.isExpanded { rows.append(contentsOf: group.items.map(Self.item)) }
            group = ChatActivity()
        }

        for item in items {
            switch item.content {
            case .tool(let tool) where tool.status != .waiting && tool.artifact == nil && (tool.images ?? 0) == 0:
                group.count += 1
                if tool.status.isActive { group.running = true }
                if tool.status == .error || tool.status == .denied { group.failed += 1 }
                group.items.append(item)
            case .notice(let text, .muted) where text.hasPrefix("Auto-review approved:"):
                group.items.append(item)
            case .text(let markdown, let streaming):
                let text = markdown.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty { continue }
                // Don't flash partial directives as the assistant streams them.
                if streaming && text.hasPrefix("::") && (browserPrefix.hasPrefix(text) || text.hasPrefix(browserPrefix)) {
                    continue
                }
                if let title = browserTitle(text) {
                    group.items.append(ChatItem(id: item.id, .notice(text: title, tone: .muted)))
                } else {
                    flush()
                    rows.append(.item(item))
                }
            case .thinking(let preview, _) where preview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty:
                continue
            default:
                flush()
                rows.append(.item(item))
            }
        }
        flush()
        return rows
    }

    private static let browserPrefix = "::browser-complete{title="

    /// Only interpret a standalone directive, never an example in a Markdown reply.
    private static func browserTitle(_ text: String) -> String? {
        guard text.hasPrefix(browserPrefix), text.hasSuffix("}") else { return nil }
        let quoted = text.dropFirst(browserPrefix.count).dropLast()
        return try? JSONDecoder().decode(String.self, from: Data(quoted.utf8))
    }
}

public struct ChatActivity {
    public fileprivate(set) var items: [ChatItem] = []
    public var id: String { items[0].id }
    public fileprivate(set) var count = 0
    public fileprivate(set) var failed = 0
    public fileprivate(set) var running = false
    public fileprivate(set) var isExpanded = false
}
