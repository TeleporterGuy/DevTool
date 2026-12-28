import DevToolKit
import SwiftUI

/// A task whose worktree is still being made (§8.37), in place of its chat:
/// how far git is, and Cancel. The next inbox replaces it with the chat, or
/// with the draft when it was cancelled or failed.
struct WorktreePreparingView: View {
    @Environment(AppModel.self) private var model
    let ref: TaskRef
    let project: InboxProject
    let task: InboxTask
    let worktree: InboxTaskWorktree
    let onInfo: () -> Void
    var onProject: (() -> Void)?

    /// Tapped here; the desktop's `cancelling` follows.
    @State private var asked = false
    @State private var error: String?

    var body: some View {
        let cancelling = asked || worktree.cancelling
        VStack(spacing: 16) {
            if worktree.state == .creating, let percent = worktree.percent {
                ProgressView(value: Double(percent), total: 100)
                    .frame(maxWidth: 240)
                    .accessibilityLabel("Files written")
            } else {
                ProgressView()
            }
            VStack(spacing: 6) {
                Text(cancelling ? "Cancelling…" : worktree.progressLine ?? "")
                    .font(.headline)
                    .monospacedDigit()
                Text(worktree.state == .setup
                     ? "The project’s setup is running. Your prompt is sent when it is done."
                     : "Git is writing the project’s files. Your prompt is sent when the worktree is ready.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
            }
            Button(worktree.state == .setup ? "Skip the setup" : "Cancel", action: cancel)
                .buttonStyle(.bordered)
                .disabled(cancelling || model.isOffline(ref.desktopId))
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .navigationTitle(task.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { TaskNavigationHeader(project: project, task: task, onInfo: onInfo, onProject: onProject) }
        // Cancelled too late: git was done, and now the setup runs.
        .onChange(of: worktree.state) { asked = false }
    }

    private func cancel() {
        asked = true
        error = nil
        Task {
            do {
                try await model.cancelWorktree(ref)
            } catch {
                asked = false
                self.error = "Couldn’t cancel: \(error.localizedDescription)"
            }
        }
    }
}
