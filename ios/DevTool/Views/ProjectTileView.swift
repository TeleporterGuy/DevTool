import DevToolKit
import SwiftUI

extension Color {
    /// From `0xRRGGBB`.
    init(rgb: UInt32) {
        self.init(
            red: Double((rgb >> 16) & 0xff) / 255,
            green: Double((rgb >> 8) & 0xff) / 255,
            blue: Double(rgb & 0xff) / 255
        )
    }
}

/// A project's tile (§10): its emoji, else its initials, on the project's
/// colour in the current theme.
struct ProjectTileView: View {
    @Environment(\.colorScheme) private var colorScheme
    let tile: ProjectTile
    var size: CGFloat = 30

    var body: some View {
        let swatch = tile.swatch
        let dark = colorScheme == .dark
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
                .fill(Color(rgb: dark ? swatch.darkBg : swatch.lightBg))
            if let emoji = tile.emoji {
                Text(emoji)
                    .font(.system(size: size * 0.52))
            } else {
                Text(tile.text)
                    .font(.system(size: size * (tile.text.count > 2 ? 0.32 : 0.4), weight: .bold))
                    .foregroundStyle(Color(rgb: dark ? swatch.darkFg : swatch.lightFg))
                    .minimumScaleFactor(0.6)
                    .lineLimit(1)
                    .padding(.horizontal, 2)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The project-first title of a task (Design › Rules): tile, **project** ›
/// stream (left out on `main`), and the task's name under it.
struct TaskTitleHeader: View {
    let project: InboxProject
    let task: InboxTask
    var tileSize: CGFloat = 32
    var projectFont: Font = .headline
    /// Appended to the task line, e.g. the chat's permission mode.
    var detail: String?
    /// In a task screen's bar: the tile and project line open the project
    /// (its queue lives there), the task line calls `onTask`.
    var onProject: (() -> Void)?
    var onTask: (() -> Void)?

    var body: some View {
        if let onProject, let onTask {
            HStack(spacing: 10) {
                Button(action: onProject) { tile }
                    .buttonStyle(.plain)
                    // The project line's button says the same.
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Button(action: onProject) {
                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            projectLine
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(project.place(of: task))
                    .accessibilityHint("Opens the project")
                    Button(action: onTask) {
                        taskLine
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Shows the task's details")
                }
            }
        } else {
            HStack(spacing: 10) {
                tile
                VStack(alignment: .leading, spacing: 1) {
                    projectLine
                    taskLine
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(project.place(of: task)), \(task.name)")
        }
    }

    private var tile: some View {
        ProjectTileView(tile: project.tile, size: tileSize)
    }

    private var projectLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(project.name)
                .font(projectFont)
                .layoutPriority(1)
            if let stream = streamName {
                Text(stream)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .lineLimit(1)
    }

    private var taskLine: some View {
        Text(detail.map { "\(task.name) · \($0)" } ?? task.name)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(1)
    }

    /// The stream, unless it is `main` (`InboxProject.place(of:)`).
    private var streamName: String? {
        let stream = project.streams.first { $0.id == task.streamId }
        if stream?.isMain == true { return nil }
        let name = stream?.name ?? task.streamName
        return name.isEmpty ? nil : name
    }
}

/// "Needs you · 4m", "Working · 12m", "Idle": a task's status with how long
/// it has been so.
struct StatusChip: View {
    let status: TabStatus
    let since: Int64?

    var body: some View {
        TimelineView(.everyMinute) { context in
            Text(text(now: context.date))
                .font(.footnote.weight(.semibold))
                .foregroundStyle(status.chipForeground)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(status.chipForeground.opacity(0.14), in: Capsule())
        }
    }

    private func text(now: Date) -> String {
        guard let since else { return status.label }
        return "\(status.label) · \(InboxClock.wait(now.unixMilliseconds - since))"
    }
}

extension TabStatus {
    var chipForeground: Color {
        switch self {
        case .attention: .orange
        case .working: .blue
        default: .secondary
        }
    }
}

/// What a task row says under its name: its agent when that isn't the Claude
/// chat, then what it needs or is doing.
enum TaskText {
    /// `naming`: starts with the agent when it isn't the Claude chat (a row without its logo).
    static func line(_ task: InboxTask, now: Date, naming: Bool = true) -> String {
        var parts: [String] = []
        if naming, let agent = task.agentTab, agent.type != .claudeChat { parts.append(agent.type.displayName) }
        // A landing says where it is, as the desktop's row does (§4.4).
        if let landing = task.landing, task.status != .attention {
            parts.append(landing.label(streamName: task.streamName))
            return parts.joined(separator: " · ")
        }
        // Its worktree is still being made (§8.37).
        if task.draft == nil, let line = task.worktree?.progressLine {
            parts.append(line)
            return parts.joined(separator: " · ")
        }
        // The check beside the line says Finished; the line is what it finished.
        if task.finishedMark(now: now) != nil, let summary = task.finished?.summary, !summary.isEmpty { return summary }
        switch task.inboxGroup(now: now) {
        case .snoozed:
            parts.append("Snoozed")
        case .draft:
            parts.append(task.draft?.proposedBy.map { "Draft from “\($0)”" } ?? "Draft")
            if let prompt = task.draft?.prompt { parts.append(prompt) }
        case .working where task.waiting && task.status != .working:
            // Quiet itself, waiting for tasks it started (§8.26).
            let count = task.children?.working ?? 0
            parts.append(count > 0 ? "Waiting on \(count) \(count == 1 ? "task" : "tasks")" : "Waiting on its tasks")
        case .needsYou, .yourTurn, .working, .quiet:
            if let activity = InboxClock.activity(task) {
                parts.append(activity)
            } else if task.status == .attention || task.status == .working || task.status == .exited {
                parts.append(task.status.label)
            } else if let topic = task.agentTab?.topic, !topic.isEmpty {
                parts.append(topic)
            } else if parts.isEmpty, task.finishedMark(now: now) == nil {
                parts.append("Idle")
            }
        }
        return parts.joined(separator: " · ")
    }

    /// The colour of that line: the attention colour when it needs you.
    static func color(_ task: InboxTask, now: Date) -> Color {
        if let landing = task.landing, task.status != .attention {
            return landing.needsYou ? .orange : .blue
        }
        return switch task.inboxGroup(now: now) {
        case .needsYou: .orange
        case .working: .blue
        default: .secondary
        }
    }
}

/// The agent marked its task finished (§4.4 `finished`): a green check and the
/// word, before the row's line. Not "Done", which closes a task.
struct FinishedMark: View {
    let task: InboxTask
    let now: Date

    var body: some View {
        if task.finishedMark(now: now) != nil {
            HStack(spacing: 3) {
                Image(systemName: "checkmark")
                    .imageScale(.small)
                    .fontWeight(.bold)
                    .accessibilityHidden(true)
                Text("Finished")
                    .fontWeight(.medium)
            }
            .foregroundStyle(.green)
            .fixedSize()
        }
    }
}

/// A project whose folder is gone from its desktop (§4.4 `missingFolder`):
/// a red warning sign beside its name. New task there would fail.
struct MissingFolderMark: View {
    var body: some View {
        Image(systemName: "exclamationmark.triangle.fill")
            .font(.caption)
            .foregroundStyle(.red)
            .accessibilityLabel("Folder missing")
    }
}
