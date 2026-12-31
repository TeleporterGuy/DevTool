import Testing
@testable import DevToolKit

struct ChatTimelineTests {
    private func call(_ id: String, _ status: ChatToolStatus = .done, images: Int? = nil, artifact: ChatArtifact? = nil) -> ChatItem {
        ChatItem(id: id, .tool(ChatTool(name: "Bash", summary: "ls", status: status, hasDetail: true,
                                       images: images, artifact: artifact)))
    }

    @Test func activityFoldsAcrossReviewsAndBrowserEvents() throws {
        let items = [
            call("1"), ChatItem(id: "2", .notice(text: "Auto-review approved: ls", tone: .muted)),
            call("3", .error), ChatItem(id: "4", .text(markdown: #"::browser-complete{title="Hotovo"}"#, streaming: false)),
            ChatItem(id: "empty", .thinking(preview: "", streaming: false)), call("5", .running),
            ChatItem(id: "6", .text(markdown: "Výsledok", streaming: false), forkable: true),
            call("7", .denied)
        ]
        let rows = ChatTimelineRow.build(items, expanded: [])
        #expect(rows.map(\.id) == [.activity("1"), .item("6"), .activity("7")])
        guard case .activity(let group) = rows[0] else { Issue.record("Missing activity"); return }
        #expect(group.count == 3 && group.failed == 1 && group.running)
        #expect(rows[0].contains("3"))
        let open = ChatTimelineRow.build(items, expanded: [group.id])
        #expect(open.map(\.id) == [.activity("1"), .item("1"), .item("2"), .item("3"), .item("4"), .item("5"), .item("6"), .activity("7")])
        guard case .item(let event) = open[4] else { Issue.record("Missing browser title"); return }
        #expect(event.content == .notice(text: "Hotovo", tone: .muted))
    }

    @Test func importantItemsStayVisible() {
        let items = [
            call("waiting", .waiting), call("image", images: 1),
            call("artifact", artifact: ChatArtifact(id: "a", title: "Preview")),
            ChatItem(id: "warning", .notice(text: "Auto-review denied: ls", tone: .warning)),
            ChatItem(id: "user", .user(text: "Hello", images: nil, queued: false, failed: false)),
            ChatItem(id: "text", .text(markdown: #"Example ::browser-complete{title="Test"}"#, streaming: false))
        ]
        #expect(ChatTimelineRow.build(items, expanded: []).map(\.id) == items.map { .item($0.id) })
    }

    @Test func partialDirectiveDoesNotFlashDuringStreaming() {
        let partial = ChatItem(id: "partial", .text(markdown: "::browser-complete{tit", streaming: true))
        #expect(ChatTimelineRow.build([call("a"), partial, call("b")], expanded: []).map(\.id) == [.activity("a")])
    }
}
