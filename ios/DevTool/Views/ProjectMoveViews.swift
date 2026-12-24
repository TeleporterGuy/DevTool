import DevToolKit
import SwiftUI

/// Project moves on the phone (SPEC.md §8.30): status only. The desktop moves
/// a project between itself and its DevTool servers; the phone shows where it
/// is ("Moving to Lab — 45%") and starts nothing in a moving project.

extension InboxMove {
    /// Blue while it runs, orange while paused, red once it failed, green when done.
    var tint: Color {
        switch state {
        case "paused": .orange
        case "failed": .red
        case "done": .green
        case "cancelled": .secondary
        default: .blue
        }
    }

    var symbol: String {
        switch state {
        case "paused": "pause.circle.fill"
        case "failed": "exclamationmark.circle.fill"
        case "done": "checkmark.circle.fill"
        case "cancelled": "xmark.circle.fill"
        default: "shippingbox.fill"
        }
    }
}

/// Beside a project's name while it moves: a box in the move's colour, read
/// out as the move's line.
struct ProjectMoveMark: View {
    @Environment(AppModel.self) private var model
    let project: InboxProject

    var body: some View {
        if let line = model.moveLine(project) {
            Image(systemName: line.move?.symbol ?? "shippingbox.fill")
                .font(.caption)
                .foregroundStyle(line.move?.tint ?? .blue)
                .accessibilityLabel(line.text)
        }
    }
}

/// The project screen's banner: the move under way, or how the last one ended
/// (the desktop keeps a finished move until it is dismissed there).
struct ProjectMoveBanner: View {
    @Environment(AppModel.self) private var model
    let project: InboxProject

    var body: some View {
        let move = model.move(forProject: project.id)
        if move != nil || project.moving {
            Section {
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(move?.statusText ?? "Moving…")
                            .font(.subheadline.weight(.semibold))
                            .monospacedDigit()
                        Text(detail(move))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: move?.symbol ?? "shippingbox.fill")
                        .foregroundStyle(move?.tint ?? .blue)
                }
            }
        }
    }

    private func detail(_ move: InboxMove?) -> String {
        guard let move else {
            return "This project is moving to another host. Nothing new starts in it until the move ends."
        }
        switch move.state {
        case "done":
            return "It lives on \(move.to) now. Dismiss the notice in DevTool."
        case "failed", "cancelled":
            return "It stays on \(move.from). Look at the move in DevTool's Inbox."
        case "paused":
            return "Resume or cancel it in DevTool's Inbox. Nothing new starts here meanwhile."
        default:
            return "From \(move.from). Nothing new starts here until the move ends."
        }
    }
}

/// An Inbox Moves row, project first: tile, **project** and the hosts, then the
/// move's line in its colour. Tapping opens the project where it is now.
struct InboxMoveRow: View {
    @Environment(AppModel.self) private var model
    let move: InboxMove
    let onOpen: (ProjectRef) -> Void

    var body: some View {
        let ref = model.projectRef(forProject: move.projectId)
        let project = model.anyProject(move.projectId)
        Button {
            if let ref { onOpen(ref) }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                ProjectTileView(tile: project?.tile ?? ProjectTile(id: move.projectId, name: move.projectName), size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(project?.name ?? move.projectName)
                            .font(.body.weight(.bold))
                            .layoutPriority(1)
                        Text("\(move.from) → \(move.to)")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .lineLimit(1)
                    HStack(spacing: 6) {
                        Image(systemName: move.symbol)
                            .foregroundStyle(move.tint)
                        Text(move.statusText)
                            .foregroundStyle(move.state == "failed" ? .red : move.state == "paused" ? .orange : .secondary)
                            .monospacedDigit()
                            .lineLimit(2)
                    }
                    .font(.subheadline)
                }
                Spacer(minLength: 4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .padding(.vertical, 2)
        .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] + 48 }
    }
}
