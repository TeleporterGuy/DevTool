import Foundation
import Testing
@testable import DevToolKit

/// The phone's Inbox (§8.3): the desktop inbox's groups, triage applied ahead
/// of the desktop's answer (§8.11), and the Snooze presets.
@Suite struct InboxTriageTests {
    static let now = Date(unixMilliseconds: 1_790_000_000_000)
    static let nowMs = now.unixMilliseconds

    func tab(_ id: String, _ status: TabStatus, since: Int64? = nil) -> InboxTab {
        InboxTab(id: id, type: .claudeChat, title: "Claude", status: status, since: since)
    }

    func inbox(_ id: String, _ tasks: [InboxTask]) -> Inbox {
        Inbox(desktop: InboxDesktop(id: id, name: id), generatedAt: 1, projects: [InboxProject(id: "p-\(id)", name: "p", tasks: tasks)])
    }

    @Test func groupsAndOrdersAcrossDesktops() {
        let a = inbox("a", [
            InboxTask(id: "waiting-short", name: "", status: .attention, since: Self.nowMs - 1_000, tabs: [tab("1", .attention, since: Self.nowMs - 1_000)]),
            InboxTask(id: "recent", name: "", eventAt: Self.nowMs - 10, tabs: []),
            InboxTask(id: "snoozed-attention", name: "", status: .attention, snoozeUntilAttention: true, tabs: [tab("2", .attention)]),
        ])
        let b = inbox("b", [
            InboxTask(id: "waiting-long", name: "", status: .attention, since: Self.nowMs - 9_000, tabs: [tab("3", .working, since: 1), tab("4", .attention, since: Self.nowMs - 9_000)]),
            InboxTask(id: "older", name: "", lastInteractedAt: Self.nowMs - 500, tabs: []),
            InboxTask(id: "snoozed-soon", name: "", snoozedUntil: Self.nowMs + 60_000, tabs: []),
            InboxTask(id: "woke", name: "", snoozedUntil: Self.nowMs - 1, tabs: []),
            InboxTask(id: "snoozed-busy", name: "", status: .working, snoozedUntil: Self.nowMs + 60_000, tabs: [tab("5", .working)]),
            InboxTask(id: "snoozed-quiet", name: "", snoozeUntilAttention: true, tabs: []),
        ])
        let partition = InboxPartition([("a", a), ("b", b)], now: Self.now)
        // A live agent wins over snooze.
        #expect(partition.needsYou.map(\.task.id) == ["waiting-long", "waiting-short", "snoozed-attention"])
        // Ready: "recent" had an event and no word since, so it leads; "older"
        // and "woke" had nothing happen after you.
        #expect(partition.ready.map(\.task.id) == ["recent", "older", "woke"])
        #expect(partition.working.map(\.task.id) == ["snoozed-busy"])
        // "Until it needs me" sorts last.
        #expect(partition.snoozed.map(\.task.id) == ["snoozed-soon", "snoozed-quiet"])
        #expect(partition.needsYou.first?.desktopId == "b")
        #expect(!partition.isEmpty && InboxPartition([], now: Self.now).isEmpty)
        let unread = InboxPartition([("a", inbox("a", [
            InboxTask(id: "u", name: "", unread: true, tabs: []),
            InboxTask(id: "z", name: "", unread: true, snoozeUntilAttention: true, tabs: []),
            InboxTask(id: "r", name: "", tabs: []),
        ]))], now: Self.now)
        #expect(unread.unreadCount == 1)
    }

    @Test func splitsReadyAndWorkingAsTheDesktop() {
        let a = inbox("a", [
            InboxTask(id: "busy", name: "", status: .working, since: Self.nowMs - 1_000, eventAt: Self.nowMs, tabs: [tab("1", .working, since: Self.nowMs - 1_000)]),
            InboxTask(id: "finished", name: "", lastInteractedAt: Self.nowMs - 100, eventAt: Self.nowMs - 10, tabs: []),
            InboxTask(id: "answered", name: "", lastInteractedAt: Self.nowMs - 5, eventAt: Self.nowMs - 50, tabs: []),
            InboxTask(id: "tie", name: "", lastInteractedAt: Self.nowMs - 7, eventAt: Self.nowMs - 7, tabs: []),
            InboxTask(id: "exited", name: "", status: .exited, lastInteractedAt: Self.nowMs - 900, eventAt: Self.nowMs - 800, tabs: []),
            InboxTask(id: "fresh", name: "", tabs: []),
            InboxTask(id: "busy-older", name: "", status: .working, lastInteractedAt: Self.nowMs - 400, tabs: []),
        ])
        let partition = InboxPartition([("a", a)], now: Self.now)
        #expect(partition.working.map(\.task.id) == ["busy", "busy-older"])
        // Your turn first, then Quiet, each by recency.
        #expect(partition.ready.map(\.task.id) == ["finished", "exited", "answered", "tie", "fresh"])
        #expect(partition.ready.map { $0.task.inboxGroup(now: Self.now) } == [.yourTurn, .yourTurn, .quiet, .quiet, .quiet])
        #expect(InboxTask(id: "x", name: "", status: .attention, tabs: []).isYourTurn)
        #expect(!InboxTask(id: "x", name: "", status: .working, eventAt: 9, tabs: []).isYourTurn)
        #expect(InboxGroup.allCases.filter(\.isOpen) == [.needsYou, .yourTurn, .working, .quiet])
    }

    @Test func listsDraftsOnTheirOwnNewestFirst() {
        let partition = InboxPartition([("a", inbox("a", [
            InboxTask(id: "old", name: "", status: .attention, unread: true, draft: InboxTaskDraft(prompt: "a", at: 1), tabs: []),
            InboxTask(id: "new", name: "", draft: InboxTaskDraft(prompt: "b", agent: "codex", proposedBy: "audit", at: 2), tabs: []),
            InboxTask(id: "plain", name: "", tabs: []),
        ]))], now: Self.now)
        #expect(partition.drafts.map(\.task.id) == ["new", "old"])
        #expect(partition.needsYou.isEmpty)
        #expect(partition.ready.map(\.task.id) == ["plain"])
        // A draft is never counted unread.
        #expect(partition.unreadCount == 0)
        #expect(InboxTaskDraft(prompt: "x", agent: "codex", at: 0).agentLabel == "Codex")
    }

    @Test func filesTasksIntoFoldersWhateverTheirState() {
        let a = inbox("a", [
            InboxTask(id: "asks", name: "", status: .attention, since: Self.nowMs - 1_000, tabs: []),
            InboxTask(id: "loose", name: "", status: .attention, since: Self.nowMs - 2_000, tabs: []),
            InboxTask(id: "busy", name: "", status: .working, unread: true, tabs: []),
            InboxTask(id: "unread", name: "", unread: true, tabs: []),
            InboxTask(id: "away", name: "", snoozeUntilAttention: true, tabs: []),
            InboxTask(id: "draft", name: "", unread: true, draft: InboxTaskDraft(prompt: "a", at: 1), tabs: []),
        ])
        var child = InboxTask(id: "kid", name: "", status: .working, tabs: [])
        child.parentTaskId = "server"
        let b = inbox("b", [InboxTask(id: "server", name: "", tabs: []), child])
        let folders: [(String, InboxFolder)] = [
            ("a", InboxFolder(id: "1", name: "Mixed", taskIds: ["server", "gone", "asks", "busy"])),
            ("a", InboxFolder(id: "2", name: "Unread", taskIds: ["busy", "unread", "draft"])),
            ("a", InboxFolder(id: "3", name: "Away", taskIds: ["away"])),
            // A started task stays under its parent, wherever that is.
            ("b", InboxFolder(id: "1", name: "Kid", taskIds: ["kid"])),
        ]
        let split = InboxPartition([("a", a), ("b", b)], now: Self.now).filing(into: folders, now: Self.now)
        #expect(split.folders.map { $0.entries.map(\.task.id) } == [["server", "asks", "busy"], ["unread", "draft"], [], []])
        #expect(split.folders.map(\.state) == [.needsYou, .unread, nil, nil])
        #expect(split.folders.map(\.snoozed) == [0, 0, 1, 0])
        #expect(split.folders.map(\.id) == ["a:1", "a:2", "a:3", "b:1"])
        #expect(split.loose.needsYou.map(\.task.id) == ["loose"])
        #expect(split.loose.ready.isEmpty && split.loose.working.isEmpty && split.loose.drafts.isEmpty)
        // Snoozed tasks are away until they wake, so they stay in Snoozed.
        #expect(split.loose.snoozed.map(\.task.id) == ["away"])
        let working = InboxPartition([("b", b)], now: Self.now).filing(into: [("b", InboxFolder(id: "x", name: "", taskIds: ["server"]))], now: Self.now)
        #expect(working.folders.first?.state == .working)
    }

    @Test func appliesFolderEditsAsTheDesktop() {
        let folders = [InboxFolder(id: "1", name: "A", taskIds: ["x", "y"]), InboxFolder(id: "2", name: "B", taskIds: ["z"], collapsed: true)]
        #expect(folders.folder(of: "z")?.id == "2" && folders.folder(of: "q") == nil)
        #expect(folders.applying(.file(taskId: "x", folderId: "2")).map(\.taskIds) == [["y"], ["z", "x"]])
        #expect(folders.applying(.file(taskId: "x", folderId: nil)).map(\.taskIds) == [["y"], ["z"]])
        #expect(folders.applying(.file(taskId: "x", folderId: "gone")) == folders)
        #expect(folders.applying(.add(name: "C", taskIds: ["y", "z"]), newId: "3").map(\.taskIds) == [["x"], [], ["y", "z"]])
        #expect(folders.applying(.rename(folderId: "2", name: "D")).map(\.name) == ["A", "D"])
        #expect(folders.applying(.remove(folderId: "1")).map(\.id) == ["2"])
    }

    @Test func groupsByProjectInFlatOrder() {
        let a = Inbox(desktop: InboxDesktop(id: "a", name: "a"), generatedAt: 1, projects: [
            InboxProject(id: "p1", name: "claude-project", tasks: [
                InboxTask(id: "quiet1", name: "Q", lastInteractedAt: Self.nowMs - 20, tabs: []),
                InboxTask(id: "turn1", name: "T", eventAt: Self.nowMs - 50, tabs: []),
                InboxTask(id: "work1", name: "DevTool Streams Redesign", status: .working, eventAt: Self.nowMs - 1, tabs: []),
            ]),
            InboxProject(id: "p2", name: "thumb", tasks: [
                InboxTask(id: "need2", name: "N", status: .attention, since: Self.nowMs - 5, tabs: []),
                InboxTask(id: "work2", name: "IOS application", status: .working, eventAt: Self.nowMs - 2, tabs: []),
            ]),
        ])
        // The same project id on another desktop is a different card.
        let b = Inbox(desktop: InboxDesktop(id: "b", name: "b"), generatedAt: 1, projects: [
            InboxProject(id: "p1", name: "claude-project", tasks: [
                InboxTask(id: "quiet-b", name: "", lastInteractedAt: Self.nowMs - 30, tabs: []),
            ]),
        ])
        let partition = InboxPartition([("a", a), ("b", b)], now: Self.now)
        let groups = partition.byProject
        #expect(groups.map(\.id) == ["a:p2", "a:p1", "b:p1"])
        #expect(groups.map { $0.entries.map(\.task.id) } == [["need2"], ["turn1", "quiet1"], ["quiet-b"]])
        #expect(InboxPartition.summary(partition.working) == "claude-project · DevTool Streams Redesign, thumb · IOS application")
        #expect(InboxPartition.summary([]) == "")
    }

    @Test func appliesActionsAsTheDesktopWould() {
        let task = InboxTask(id: "t", name: "", unread: true, tabs: [])
        #expect(!task.applying(.read, now: Self.now).unread)
        let snoozed = task.applying(.snooze(until: 42), now: Self.now)
        #expect(snoozed.snoozedUntil == 42 && !snoozed.unread)
        let untilAttention = snoozed.applying(.snoozeUntilAttention, now: Self.now)
        #expect(untilAttention.snoozeUntilAttention && untilAttention.snoozedUntil == nil)
        #expect(!untilAttention.applying(.unsnooze, now: Self.now).isSnoozed(now: Self.now))
        #expect(InboxTask(id: "t", name: "", tabs: []).applying(.unread, now: Self.now).unread)
    }

    @Test func snoozePresetsFollowTheDesktop() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Europe/Bratislava"))
        func date(_ day: Int, _ hour: Int, _ minute: Int = 0) -> Date {
            calendar.date(from: DateComponents(year: 2026, month: 10, day: day, hour: hour, minute: minute))!
        }
        // Wednesday 7 Oct 2026, 14:30.
        let afternoon = SnoozePreset.presets(now: date(7, 14, 30), calendar: calendar)
        #expect(afternoon.map(\.id) == ["attention", "hour", "evening", "tomorrow", "monday"])
        #expect(afternoon[0].action == .snoozeUntilAttention && afternoon[0].wakesAt == nil)
        #expect(afternoon.map(\.wakesAt).dropFirst() == [date(7, 15, 30), date(7, 18), date(8, 9), date(12, 9)])
        #expect(afternoon[2].action == .snooze(until: date(7, 18).unixMilliseconds))
        // After 18:00 there is no "This evening"; on a Monday, Monday is a week out.
        let mondayNight = SnoozePreset.presets(now: date(12, 19), calendar: calendar)
        #expect(mondayNight.map(\.id) == ["attention", "hour", "tomorrow", "monday"])
        #expect(mondayNight.last?.wakesAt == date(19, 9))
        // Sunday: Monday is tomorrow.
        #expect(SnoozePreset.presets(now: date(11, 10), calendar: calendar).last?.wakesAt == date(12, 9))
    }
}
