import DevToolKit
import SwiftUI

/// A draft task (§8.31): the prompt another task's agent proposed, in an
/// editable box, with the agent, model and Autopilot it asked for. Start sends
/// it as it stands (`task.draft.start`); Discard closes it unstarted. Once the
/// desktop has started it, the next inbox drops `draft` and the task screen
/// shows its chat instead.
struct DraftScreen: View {
    @Environment(AppModel.self) private var model
    let ref: TaskRef
    let project: InboxProject
    let task: InboxTask
    let draft: InboxTaskDraft
    var onProject: (() -> Void)?

    @State private var text: String
    @State private var starting = false
    @State private var error: String?
    @State private var closing: CloseTaskRequest?
    @FocusState private var focused: Bool

    init(ref: TaskRef, project: InboxProject, task: InboxTask, draft: InboxTaskDraft, onProject: (() -> Void)? = nil) {
        self.ref = ref
        self.project = project
        self.task = task
        self.draft = draft
        self.onProject = onProject
        _text = State(initialValue: draft.prompt)
    }

    var body: some View {
        let offline = model.isOffline(ref.desktopId)
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        Form {
            Section {
                TextEditor(text: $text)
                    .frame(minHeight: 220)
                    .focused($focused)
                    .disabled(starting)
                    .accessibilityLabel("Draft prompt")
            } header: {
                Text(draft.proposedBy.map { "Proposed by “\($0)”" } ?? "Draft")
                    .textCase(nil)
            } footer: {
                Text("Nothing has run yet. Edit the prompt if you like, then start it.")
            }
            Section {
                LabeledContent("Agent", value: draft.agentLabel)
                if let model = draft.model {
                    LabeledContent("Model", value: model)
                }
                if draft.autopilot {
                    LabeledContent("Autopilot", value: "Lands its work and closes")
                }
                if let onProject {
                    Button {
                        onProject()
                    } label: {
                        LabeledContent("Project", value: project.name)
                    }
                    .tint(.primary)
                }
            }
            if let error = error ?? worktreeError {
                Section {
                    Text(error)
                        .foregroundStyle(.red)
                }
            }
            Section {
                Button(role: .destructive) {
                    closing = CloseTaskRequest(desktopId: ref.desktopId, task: task)
                } label: {
                    Text("Discard draft")
                }
                .disabled(starting || offline || !model.supports(DesktopFeature.taskClose, on: ref.desktopId))
            }
        }
        .navigationTitle(task.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                if starting {
                    ProgressView()
                } else {
                    Button("Start") { start(trimmed) }
                        .bold()
                        .disabled(trimmed.isEmpty || offline)
                }
            }
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { focused = false }
            }
        }
        .closeTaskFlow($closing)
        // The proposer (or the desktop) rewrote it: show what it says now, unless you have edited it.
        .onChange(of: draft.prompt) { old, new in
            if text == old { text = new }
        }
    }

    /// Why the last start came back as a draft (§8.37).
    private var worktreeError: String? {
        guard !starting, let worktree = task.worktree, worktree.state == .failed else { return nil }
        return "Couldn’t create the task’s worktree: \(worktree.error ?? "git gave no reason")"
    }

    private func start(_ prompt: String) {
        guard !prompt.isEmpty else { return }
        starting = true
        error = nil
        focused = false
        Task {
            do {
                try await model.startDraft(ref, prompt: text)
            } catch {
                self.error = "Couldn’t start it: \(error.localizedDescription)"
            }
            starting = false
        }
    }
}
