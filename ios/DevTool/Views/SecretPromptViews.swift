import DevToolKit
import SwiftUI

/// One open secret prompt in the Inbox (§8.32), leading with its project:
/// an approval with Allow / Deny, a value prompt with Enter… (and Use saved).
struct SecretPromptRow: View {
    @Environment(AppModel.self) private var model
    let prompt: SecretPrompt
    /// Enter…: the value sheet is the Inbox's.
    let onEnter: (SecretPrompt) -> Void
    @State private var sending: SecretAnswer?
    @State private var error: String?

    var body: some View {
        let request = prompt.request
        let offline = model.isOffline(prompt.desktopId)
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                ProjectTileView(tile: prompt.project?.tile ?? ProjectTile(id: request.projectId, name: prompt.project?.name ?? "?"), size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(prompt.project?.name ?? "Project")
                            .font(.body.weight(.bold))
                            .layoutPriority(1)
                        if let task = prompt.task {
                            Text(task.name)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .lineLimit(1)
                    Text(headline)
                        .font(.subheadline)
                        .foregroundStyle(.orange)
                        .lineLimit(2)
                    if let detail {
                        Text(detail)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                    }
                }
                Spacer(minLength: 0)
            }
            HStack(spacing: 8) {
                Spacer(minLength: 48)
                if request.kind == .approve {
                    button("Deny", .decline, prominent: false)
                    button("Allow", .allow, prominent: true)
                } else {
                    button("Deny", .decline, prominent: false)
                    if request.saved { button("Use saved", .saved, prominent: false) }
                    Button("Enter…") { onEnter(prompt) }
                        .buttonStyle(.borderedProminent)
                        .disabled(offline || sending != nil)
                }
            }
            .controlSize(.small)
            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
        }
        .padding(.vertical, 2)
        .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] + 48 }
    }

    private var headline: String {
        let request = prompt.request
        return request.kind == .approve ? "Allow secret \(request.name) for this task?" : "Needs secret \(request.name)"
    }

    private var detail: String? {
        let request = prompt.request
        if request.kind == .approve { return request.target.map { "Written to \($0)" } }
        let reason = request.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        return reason.isEmpty ? nil : reason
    }

    private func button(_ title: String, _ answer: SecretAnswer, prominent: Bool) -> some View {
        Button {
            Task { await send(answer) }
        } label: {
            if sending == answer { ProgressView() } else { Text(title) }
        }
        .modifier(SecretButtonStyle(prominent: prominent))
        .disabled(model.isOffline(prompt.desktopId) || sending != nil)
    }

    private func send(_ answer: SecretAnswer) async {
        sending = answer
        error = nil
        defer { sending = nil }
        do {
            try await model.answerSecret(prompt, answer)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct SecretButtonStyle: ViewModifier {
    let prominent: Bool

    func body(content: Content) -> some View {
        if prominent {
            content.buttonStyle(.borderedProminent)
        } else {
            content.buttonStyle(.bordered)
        }
    }
}

/// Enter…: the value an agent asked for (`request_secret`), in a masked field.
/// Remember (on by default) keeps it as a project secret on the host, so every
/// task of the project gets it from then on.
struct SecretValueSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let prompt: SecretPrompt

    @State private var value = ""
    @State private var remember = true
    @State private var sending = false
    @State private var error: String?
    @FocusState private var focused: Bool

    var body: some View {
        let request = prompt.request
        NavigationStack {
            Form {
                Section {
                    if let project = prompt.project {
                        LabeledContent("Project") { ProjectNameLabel(project: project) }
                    }
                    if let task = prompt.task {
                        LabeledContent("Task", value: task.name)
                    }
                    if !request.reason.isEmpty {
                        Text(request.reason)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                Section {
                    SecureField(request.name, text: $value)
                        .font(.body.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focused)
                        .submitLabel(.send)
                        .onSubmit { Task { await send() } }
                } header: {
                    Text(request.name)
                } footer: {
                    Text("Written to \(request.file ?? ".env") in the task’s folder. It never shows in the chat.")
                }
                Section {
                    Toggle("Remember for this project", isOn: $remember)
                        .disabled(!request.canRemember)
                } footer: {
                    Text(request.canRemember
                         ? "Every task of the project gets it from now on, without asking."
                         : "\(model.desktop(prompt.desktopId)?.name ?? "This host") can’t keep secrets right now; this task gets it only.")
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .navigationTitle("Secret")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if sending {
                        ProgressView()
                    } else {
                        Button("Send") { Task { await send() } }
                            .disabled(value.isEmpty || value.utf16.count > ProjectSecretLimits.value || model.isOffline(prompt.desktopId))
                    }
                }
            }
            .interactiveDismissDisabled(sending || !value.isEmpty)
            .onAppear {
                remember = request.canRemember
                focused = true
            }
        }
    }

    private func send() async {
        guard !sending, !value.isEmpty else { return }
        sending = true
        error = nil
        do {
            try await model.answerSecret(prompt, .value(value, remember: remember && prompt.request.canRemember))
            value = ""
            dismiss()
        } catch {
            self.error = error.localizedDescription
            sending = false
        }
    }
}
