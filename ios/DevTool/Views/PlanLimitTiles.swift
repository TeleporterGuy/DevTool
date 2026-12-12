import DevToolKit
import SwiftUI

/// The Inbox's top row (§4.4 `limits`, `codexLimits`): one tile per Claude
/// account, then per ChatGPT account Codex runs on, with its 5-hour and weekly
/// windows (per-model weekly ones such as Fable's in the details). Two tiles
/// share the width; more scroll sideways. Once both agents have tiles, each
/// tile names its agent.
struct PlanLimitTiles: View {
    let limits: [InboxPlanLimit]
    let now: Date

    var body: some View {
        if limits.count <= 2 {
            HStack(spacing: 10) {
                ForEach(limits, id: \.key) { tile($0).frame(maxWidth: .infinity) }
            }
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(limits, id: \.key) { tile($0).frame(width: 150) }
                }
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
    }

    private func tile(_ limit: InboxPlanLimit) -> some View {
        PlanLimitTile(limit: limit, name: limit.shortName(among: limits),
                      showsAgent: limits.contains { $0.isCodex } , now: now)
    }
}

/// One account: name and 5-hour percent, the 5-hour bar over the weekly one,
/// the countdown to the next reset. Tap for the details.
private struct PlanLimitTile: View {
    let limit: InboxPlanLimit
    let name: String
    /// Name the agent above the account: there are tiles of both.
    let showsAgent: Bool
    let now: Date

    @State private var showingDetails = false

    var body: some View {
        // A window whose reset has passed is empty until the desktop reads it again.
        let five = limit.fiveHour?.current(now: now)
        let week = limit.sevenDay?.current(now: now)
        let reset = limit.nextReset(now: now)
        Button { showingDetails = true } label: {
            VStack(alignment: .leading, spacing: 6) {
                if showsAgent {
                    Text(limit.agentName)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.bottom, -4)
                }
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(name)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                    if let five {
                        Text("\(five.used)%")
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(UsageTone.limit(five.used))
                    }
                }
                VStack(spacing: 3) {
                    LimitBar(window: five)
                    LimitBar(window: week)
                }
                Text(reset.map { "↺ \(UsageFormat.resetIn($0, now: now))" } ?? " ")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText(five: five, week: week, reset: reset))
        .accessibilityHint("Shows the plan limits")
        .popover(isPresented: $showingDetails, arrowEdge: .top) {
            PlanLimitDetails(limit: limit)
                .presentationCompactAdaptation(.popover)
        }
    }

    private func accessibilityText(five: ChatLimitWindow?, week: ChatLimitWindow?, reset: Int64?) -> String {
        var parts = ["\(limit.agentName) limits for \(limit.account)"]
        if let five { parts.append("5-hour \(five.used)% used") }
        if let week { parts.append("weekly \(week.used)% used") }
        for model in limit.models { parts.append("\(model.name) weekly \(model.window.current(now: now).used)% used") }
        if let reset { parts.append("resets in \(UsageFormat.resetIn(reset, now: now))") }
        return parts.joined(separator: ", ")
    }
}

/// What tapping a tile shows: the account and plan, then each window's use and reset.
private struct PlanLimitDetails: View {
    let limit: InboxPlanLimit

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(limit.account)
                        .font(.subheadline.weight(.semibold))
                    if let plan = limit.plan, !plan.isEmpty {
                        Text(limit.isCodex ? "ChatGPT \(plan.capitalized) plan · Codex" : "\(plan.capitalized) plan")
                            .foregroundStyle(.secondary)
                    } else if limit.isCodex {
                        Text("ChatGPT · Codex")
                            .foregroundStyle(.secondary)
                    }
                }
                if let five = limit.fiveHour {
                    LimitRow(title: "5-hour limit", window: five.current(now: context.date), now: context.date)
                }
                if let week = limit.sevenDay {
                    LimitRow(title: "Weekly limit", window: week.current(now: context.date), now: context.date)
                }
                ForEach(limit.models) { model in
                    LimitRow(title: "Weekly · \(model.name)", window: model.window.current(now: context.date), now: context.date)
                }
                if limit.fiveHour == nil && limit.sevenDay == nil && limit.models.isEmpty {
                    Text("No limits read yet.")
                        .foregroundStyle(.secondary)
                }
            }
            .font(.footnote)
            .monospacedDigit()
            .padding(16)
            .frame(minWidth: 260)
        }
    }
}
