import DevToolKit
import SwiftUI

/// New task's "who does it": the agent, the model it starts on and its mode.
struct TaskAgentPicker: View {
    @Environment(\.dismiss) private var dismiss
    let agents: [InboxAgent]
    @Binding var agent: String
    /// The picked agent's models (`task.model`); empty hides the choice.
    let models: [ChatModelOption]
    let defaultModel: String?
    /// "" is the agent's default.
    @Binding var model: String
    let modes: [InboxAgent.Mode]
    /// "" leaves it to the desktop.
    @Binding var mode: String

    var body: some View {
        List {
            Section {
                ForEach(agents) { option in
                    PickRow(selected: option.agent == agent) {
                        agent = option.agent
                    } label: {
                        HStack(spacing: 12) {
                            AgentIcon(agent: option.agent, size: 20)
                                .accessibilityHidden(true)
                            Text(option.name)
                        }
                    }
                }
            }
            if !models.isEmpty {
                Section {
                    NavigationLink {
                        TaskModelPicker(models: models, defaultLabel: defaultLabel, model: $model)
                    } label: {
                        LabeledContent("Model", value: models.first { $0.value == model }?.label ?? defaultLabel)
                    }
                }
            }
            if !modes.isEmpty {
                Section("Mode") {
                    PickRow(selected: mode.isEmpty) { mode = "" } label: { Text("Default") }
                    ForEach(modes, id: \.value) { option in
                        PickRow(selected: option.value == mode) { mode = option.value } label: { Text(option.label) }
                    }
                }
            }
        }
        .listSectionSpacing(16)
        .contentMargins(.top, 8, for: .scrollContent)
        .navigationTitle("Agent")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { DoneItem { dismiss() } }
    }

    private var defaultLabel: String { defaultModel.map { "Default (\($0))" } ?? "Default" }
}

/// The picked agent's models, as its desktop lists them. A pick goes back.
private struct TaskModelPicker: View {
    @Environment(\.dismiss) private var dismiss
    let models: [ChatModelOption]
    let defaultLabel: String
    @Binding var model: String

    var body: some View {
        List {
            PickRow(selected: !models.contains { $0.value == model }) { pick("") } label: { Text(defaultLabel) }
            ForEach(models, id: \.value) { option in
                PickRow(selected: option.value == model) {
                    pick(option.value)
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(option.label)
                        if let description = option.description, !description.isEmpty {
                            Text(description)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .contentMargins(.top, 8, for: .scrollContent)
        .navigationTitle("Model")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func pick(_ value: String) {
        model = value
        dismiss()
    }
}

/// New task's "where it works": the stream, and its folder instead of a worktree
/// of the task's own (`task.folder`).
struct TaskPlacePicker: View {
    @Environment(\.dismiss) private var dismiss
    let project: InboxProject
    @Binding var streamId: String?
    @Binding var streamFolder: Bool
    /// The stream's own folder by name, where the task may skip its worktree; nil hides the choice.
    let folderLabel: String?
    let footer: String?
    /// New stream…, for a desktop that takes `stream.new`.
    let newStream: NewStreamTarget?
    let onCreated: (String) -> Void
    @State private var creating: NewStreamTarget?

    var body: some View {
        List {
            Section {
                ForEach(project.streams) { stream in
                    PickRow(selected: stream.id == streamId) { streamId = stream.id } label: { StreamLabel(stream: stream) }
                }
                if let newStream {
                    Button("New stream…") { creating = newStream }
                }
            } header: {
                Text("Stream")
            } footer: {
                if folderLabel == nil, let footer { Text(footer) }
            }
            if let folderLabel {
                Section {
                    PickRow(selected: !streamFolder) { streamFolder = false } label: { Text("Own worktree") }
                    PickRow(selected: streamFolder) { streamFolder = true } label: { Text(folderLabel) }
                } header: {
                    Text("Folder")
                } footer: {
                    if let footer { Text(footer) }
                }
            }
        }
        .contentMargins(.top, 8, for: .scrollContent)
        .navigationTitle("Where it works")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { DoneItem { dismiss() } }
        .sheet(item: $creating) { target in
            NewStreamSheet(target: target, streams: project.streams) { created in
                onCreated(created)
                streamId = created
            }
        }
    }
}

/// A row that picks itself, with a check while it is the pick.
private struct PickRow<Label: View>: View {
    let selected: Bool
    let action: () -> Void
    @ViewBuilder let label: Label

    var body: some View {
        Button(action: action) {
            HStack {
                label
                Spacer(minLength: 8)
                if selected {
                    Image(systemName: "checkmark")
                        .fontWeight(.semibold)
                        .foregroundStyle(Color.accentColor)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct DoneItem: ToolbarContent {
    let action: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) {
            Button("Done", action: action)
        }
    }
}
