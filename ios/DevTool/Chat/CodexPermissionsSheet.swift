import SwiftUI
import DevToolKit

/// `/permissions` in a Codex chat (§8.33), as the desktop's dialog has it: the
/// mode, who reviews Codex's approval requests, and the workspace sandbox's
/// network access and extra writable folders. Each change applies to the chat's
/// running thread at once.
struct CodexPermissionsSheet: View {
    /// False while the desktop is offline.
    let editable: Bool
    let load: () async throws -> ChatCodexPermissions
    let update: (ChatCodexPermissionsChange) async throws -> ChatCodexPermissions

    @Environment(\.dismiss) private var dismiss
    @State private var perms: ChatCodexPermissions?
    @State private var loadError: String?
    @State private var error: String?
    @State private var status: String?
    @State private var folder = ""
    @State private var busy = false

    /// The desktop's `CODEX_CHAT_MODES`.
    static let modes: [(value: String, label: String, detail: String)] = [
        ("read-only", "Read only", "Read files and answer; ask before any edit or command that changes something."),
        ("ask", "Ask", "Work in the project folder; ask before going outside it or using the network."),
        ("ask-review", "Ask with reviewer", "Codex reviews requests for extra access and sends undecided requests to you."),
        ("auto", "Auto", "Work in the project folder without asking."),
        ("full-access", "Full access", "No sandbox and no questions — everything is allowed."),
    ]

    var body: some View {
        NavigationStack {
            Group {
                if let perms {
                    form(perms)
                } else if let loadError {
                    ContentUnavailableView {
                        Label("Can't show permissions", systemImage: "lock.shield")
                    } description: {
                        Text(loadError)
                    } actions: {
                        Button("Try again") { Task { await fetch() } }
                            .buttonStyle(.bordered)
                            .disabled(!editable)
                    }
                } else {
                    ProgressView("Loading…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationTitle("Permissions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .task { await fetch() }
    }

    private func form(_ perms: ChatCodexPermissions) -> some View {
        let locked = Set(perms.locked)
        let mode = Self.modes.first { $0.value == perms.mode }
        return List {
            Section {
                Picker("Mode", selection: Binding(get: { perms.mode }, set: { change(.mode($0)) })) {
                    ForEach(Self.modes, id: \.value) { mode in
                        Text(mode.label).tag(mode.value)
                    }
                }
                .disabled(!editable || busy)
            } header: {
                Text("Mode")
            } footer: {
                if let mode { Text(mode.detail) }
            }

            Section {
                Picker("Approval requests go to", selection: Binding(get: { perms.reviewer }, set: { change(.reviewer($0)) })) {
                    ForEach(ChatCodexReviewer.allCases, id: \.self) { reviewer in
                        Text(reviewer.label).tag(reviewer)
                    }
                }
                .disabled(!editable || busy || perms.neverAsks || locked.contains(ChatCodexPermissions.Locked.reviewer))
            } footer: {
                Text(perms.neverAsks ? "\(mode?.label ?? "This mode") never asks, so there is nothing to review." : perms.reviewer.detail)
            }

            Section {
                Toggle("Network access", isOn: Binding(get: { perms.networkAccess }, set: { change(.network($0)) }))
                    .disabled(!editable || busy || !perms.sandboxEditable || locked.contains(ChatCodexPermissions.Locked.network))
                LabeledContent("This project") {
                    Text(perms.cwd).font(.caption.monospaced()).lineLimit(1).truncationMode(.head)
                }
                ForEach(perms.writableRoots, id: \.self) { root in
                    Text(root).font(.caption.monospaced()).lineLimit(1).truncationMode(.head)
                        .swipeActions {
                            if editable {
                                Button("Remove", role: .destructive) { change(.removeWritableRoot(root)) }
                            }
                        }
                }
                HStack {
                    TextField("/absolute/path/to/folder", text: $folder)
                        .font(.callout.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit(addFolder)
                    Button("Add", action: addFolder)
                        .disabled(folder.trimmingCharacters(in: .whitespaces).isEmpty || busy || !editable)
                }
                .disabled(locked.contains(ChatCodexPermissions.Locked.writableRoots))
            } header: {
                Text("Sandbox")
            } footer: {
                Text(perms.sandboxEditable ? "Writable folders and network access in Ask and Auto. Swipe a folder to remove it." : "Network access and extra folders apply in Ask and Auto only.")
            }

            if !perms.profiles.isEmpty {
                Section {
                    Picker("Profile", selection: Binding(get: { perms.profile ?? "" }, set: { change(.profile($0.isEmpty ? nil : $0)) })) {
                        Text("None — use the mode").tag("")
                        ForEach(perms.profiles) { profile in
                            Text(profile.id).tag(profile.id)
                        }
                    }
                    .disabled(!editable || busy)
                } header: {
                    Text("Permissions profile")
                } footer: {
                    Text("From your Codex config; replaces the mode's sandbox.")
                }
            }

            Section {
                if let summary = perms.summary {
                    Text("Codex reports for this chat: \(summary)").font(.footnote).foregroundStyle(.secondary)
                }
                Button("Save reviewer, network and folders as my default") {
                    change(.saveDefaults, done: "Saved to \(perms.configPath ?? "your Codex config") for new Codex chats.")
                }
                .disabled(!editable || busy)
            } footer: {
                if let error {
                    Text(error).foregroundStyle(.red)
                } else if let status {
                    Text(status)
                }
            }
        }
    }

    private func addFolder() {
        let path = folder.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return }
        change(.addWritableRoot(path))
    }

    private func change(_ change: ChatCodexPermissionsChange, done: String = "Applied to this chat now.") {
        guard editable, !busy else { return }
        busy = true
        error = nil
        status = nil
        Task {
            defer { busy = false }
            do {
                perms = try await update(change)
                if case .addWritableRoot = change { folder = "" }
                status = done
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func fetch() async {
        loadError = nil
        do {
            perms = try await load()
        } catch is CancellationError {
            return
        } catch {
            loadError = error.localizedDescription
        }
    }
}
