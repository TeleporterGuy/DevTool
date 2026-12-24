import DevToolKit
import SwiftUI

/// Whose secrets the Secrets sheet edits: a project, on the host that owns it.
struct SecretsTarget: Identifiable, Hashable {
    let desktopId: String
    let projectId: String

    var id: String { "\(desktopId)/\(projectId)" }
}

/// Secrets… (§8.32): the project's secrets on its host, as the desktop's
/// Project settings › Secrets edits them. Write-only: names, kinds, targets,
/// sizes and flags show; a value never comes back. The host's two switches
/// show read-only (they are set on the desktop).
struct SecretsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let target: SecretsTarget

    @State private var list: ProjectSecretsList?
    @State private var loadError: String?
    @State private var actionError: String?
    /// Names with a change on its way (a Confirm switch, a delete).
    @State private var busy: Set<String> = []
    @State private var editor: SecretEditorMode?
    @State private var deleting: ProjectSecret?
    @State private var importing = false

    var body: some View {
        NavigationStack {
            Form {
                placeSection
                if let list {
                    secretsSection(list)
                    addSection(list)
                    settingsSection(list)
                } else {
                    Section {
                        if let loadError {
                            Text(loadError).foregroundStyle(.red)
                            Button("Try again", systemImage: "arrow.clockwise") { Task { await load() } }
                                .disabled(offline)
                        } else {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Loading secrets…").foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Secrets")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await load() }
            .refreshable { await load() }
            .sheet(item: $editor, onDismiss: { Task { await load() } }) { mode in
                SecretEditorSheet(target: target, mode: mode, confirmNew: list?.confirmNew ?? false,
                                  existing: Set(list?.secrets.map(\.name) ?? []))
            }
            .sheet(isPresented: $importing, onDismiss: { Task { await load() } }) {
                ImportSecretsSheet(target: target, existing: list?.secrets ?? [])
            }
            .confirmationDialog(
                deleting.map { "Delete \($0.name)?" } ?? "",
                isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                titleVisibility: .visible,
                presenting: deleting
            ) { secret in
                Button("Delete", role: .destructive) { Task { await delete(secret) } }
                Button("Cancel", role: .cancel) {}
            } message: { secret in
                Text(secret.kind == .file
                     ? "New tasks won’t get \(secret.target ?? "the file") any more. This can’t be undone."
                     : "New tasks won’t get \(secret.name) any more. This can’t be undone.")
            }
        }
    }

    // MARK: Sections

    private var placeSection: some View {
        Section {
            if let project {
                LabeledContent("Project") { ProjectNameLabel(project: project) }
            }
        } footer: {
            if offline {
                Text("\(model.desktop(target.desktopId)?.name ?? "This desktop") is offline.")
            } else {
                Text("Every task of the project gets these: values as environment variables, files where their target says. Values are never shown here.")
            }
        }
    }

    private func secretsSection(_ list: ProjectSecretsList) -> some View {
        Section {
            if list.secrets.isEmpty {
                Text("No secrets yet.").foregroundStyle(.secondary)
            }
            ForEach(list.secrets) { secret in
                SecretRow(secret: secret, busy: busy.contains(secret.name), locked: offline) { confirm in
                    Task { await setConfirm(secret, confirm) }
                }
                .swipeActions {
                    Button("Delete", systemImage: "trash", role: .destructive) { deleting = secret }
                        .disabled(offline)
                    Button("Replace", systemImage: "arrow.triangle.2.circlepath") { editor = .replace(secret) }
                        .disabled(offline || !list.canSave)
                }
                .contextMenu {
                    Button("Replace…", systemImage: "arrow.triangle.2.circlepath") { editor = .replace(secret) }
                        .disabled(offline || !list.canSave)
                    Button("Delete…", systemImage: "trash", role: .destructive) { deleting = secret }
                        .disabled(offline)
                }
            }
        } header: {
            Text("Secrets")
        } footer: {
            if let actionError {
                Text(actionError).foregroundStyle(.red)
            } else if !list.secrets.isEmpty {
                Text("Swipe or long-press one to replace or delete it. Changes reach new processes; running ones keep what they started with.")
            }
        }
    }

    private func addSection(_ list: ProjectSecretsList) -> some View {
        Section {
            Group {
                Button("Add value", systemImage: "key") { editor = .addValue }
                Button("Add file", systemImage: "doc.badge.plus") { editor = .addFile }
                Button("Import from this host…", systemImage: "square.and.arrow.down") { importing = true }
            }
            .disabled(offline || !list.canSave)
        } footer: {
            if !list.canSave {
                Text("\(model.desktop(target.desktopId)?.name ?? "This host") can’t encrypt secrets right now (its keychain refused), so nothing can be added.")
                    .foregroundStyle(.red)
            }
        }
    }

    private func settingsSection(_ list: ProjectSecretsList) -> some View {
        Section {
            LabeledContent("Give tasks their project’s secrets", value: list.deliver ? "On" : "Off")
            LabeledContent("Confirm each use for new secrets", value: list.confirmNew ? "On" : "Off")
        } header: {
            Text("On \(model.desktop(target.desktopId)?.name ?? "this host")")
        } footer: {
            Text("Change these on the desktop, in Settings › Secrets.")
        }
    }

    // MARK: State

    private var project: InboxProject? {
        model.inboxes[target.desktopId]?.projects.first { $0.id == target.projectId }
    }

    private var offline: Bool { model.isOffline(target.desktopId) }

    private func load() async {
        loadError = nil
        do {
            list = try await model.projectSecrets(projectId: target.projectId, desktopId: target.desktopId)
        } catch {
            if list == nil { loadError = error.localizedDescription } else { actionError = error.localizedDescription }
        }
    }

    private func setConfirm(_ secret: ProjectSecret, _ confirm: Bool) async {
        busy.insert(secret.name)
        defer { busy.remove(secret.name) }
        actionError = nil
        do {
            try await model.setSecretConfirm(projectId: target.projectId, name: secret.name, confirm: confirm, desktopId: target.desktopId)
            if let index = list?.secrets.firstIndex(where: { $0.name == secret.name }) { list?.secrets[index].confirm = confirm }
        } catch {
            actionError = error.localizedDescription
        }
    }

    private func delete(_ secret: ProjectSecret) async {
        busy.insert(secret.name)
        defer { busy.remove(secret.name) }
        actionError = nil
        do {
            try await model.deleteSecret(projectId: target.projectId, name: secret.name, desktopId: target.desktopId)
            list?.secrets.removeAll { $0.name == secret.name }
        } catch {
            actionError = error.localizedDescription
        }
    }
}

/// One secret: its name, Value or File → target, size and when it changed,
/// with Confirm each use on the right.
private struct SecretRow: View {
    let secret: ProjectSecret
    let busy: Bool
    let locked: Bool
    let setConfirm: (Bool) -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(secret.name)
                    .font(.subheadline.weight(.semibold).monospaced())
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(kindLine)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(metaLine)
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            if busy {
                ProgressView()
            } else {
                VStack(spacing: 2) {
                    Toggle("Confirm each use", isOn: Binding(get: { secret.confirm }, set: { setConfirm($0) }))
                        .labelsHidden()
                        .disabled(locked)
                    Text("Confirm")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Confirm each use")
            }
        }
        .padding(.vertical, 2)
    }

    private var kindLine: String {
        secret.kind == .file ? "File → \(secret.target ?? "?")" : "Value"
    }

    private var metaLine: String {
        let size = ByteCountFormatter.string(fromByteCount: secret.size, countStyle: .file)
        var line = "\(size) · changed \(secret.savedDate.formatted(.relative(presentation: .named)))"
        if let by = secret.savedBy, !by.isEmpty { line += " by \(by)" }
        return line
    }
}

/// What the editor sheet adds or replaces.
enum SecretEditorMode: Identifiable, Hashable {
    case addValue
    case addFile
    case replace(ProjectSecret)

    var id: String {
        switch self {
        case .addValue: "add-value"
        case .addFile: "add-file"
        case .replace(let secret): "replace-\(secret.name)"
        }
    }

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// Add value / Add file / Replace: a masked value, or a file's target and
/// pasted content. Nothing typed here ever comes back from the host.
private struct SecretEditorSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let target: SecretsTarget
    let mode: SecretEditorMode
    let confirmNew: Bool
    let existing: Set<String>

    @State private var name = ""
    /// The file's name follows its target until the user edits it.
    @State private var nameEdited = false
    @State private var value = ""
    @State private var fileTarget = ""
    @State private var content = ""
    @State private var confirm = false
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                if isFile { fileFields } else { valueFields }
                if replacing == nil {
                    Section {
                        Toggle("Confirm each use", isOn: $confirm)
                    } footer: {
                        Text("A task gets it only after you allow it, on the desktop or here in the Inbox.")
                    }
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save") { Task { await save() } }
                            .disabled(problem != nil || model.isOffline(target.desktopId))
                    }
                }
            }
            .interactiveDismissDisabled(saving || !value.isEmpty || !content.isEmpty)
            .onAppear(perform: prefill)
        }
    }

    // MARK: Fields

    private var valueFields: some View {
        Section {
            TextField("Name, e.g. OPENAI_API_KEY", text: $name)
                .font(.body.monospaced())
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .disabled(replacing != nil)
                .onChange(of: name) { _, typed in
                    let normalized = ProjectSecretNames.valueName(typed)
                    if replacing == nil, normalized != typed { name = normalized }
                }
            SecureField(replacing == nil ? "Value" : "New value", text: $value)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        } footer: {
            if let problem, !name.isEmpty || !value.isEmpty {
                Text(problem).foregroundStyle(.red)
            } else {
                Text("Every task of the project gets it as \(name.isEmpty ? "this" : name) in its environment.")
            }
        }
    }

    @ViewBuilder
    private var fileFields: some View {
        Section {
            HStack {
                TextField("Target, e.g. ~/.aws/credentials", text: $fileTarget)
                    .font(.body.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .disabled(replacing != nil)
                    .onChange(of: fileTarget) { _, typed in
                        if replacing == nil, !nameEdited {
                            name = ProjectSecretNames.fileName(for: ProjectSecretNames.normalizedTarget(typed) ?? typed)
                        }
                    }
                if replacing == nil {
                    Menu {
                        ForEach(ProjectSecretNames.presets, id: \.self) { preset in
                            Button(preset) { fileTarget = preset }
                        }
                    } label: {
                        Image(systemName: "list.bullet")
                    }
                    .accessibilityLabel("Presets")
                }
            }
            TextField("Name", text: Binding(get: { name }, set: { name = $0.lowercased(); nameEdited = true }))
                .font(.body.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(replacing != nil)
        } header: {
            Text("File")
        } footer: {
            Text("`~/…` goes to the task’s own copy of that home file (tools like aws and kubectl are pointed at it); any other path is inside the project folder.")
        }
        Section {
            TextEditor(text: $content)
                .font(.footnote.monospaced())
                .frame(minHeight: 160)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        } header: {
            Text("Content")
        } footer: {
            if let problem, !content.isEmpty || !fileTarget.isEmpty {
                Text(problem).foregroundStyle(.red)
            } else {
                Text("Paste the whole file. It goes to the host encrypted and is never shown again.")
            }
        }
    }

    // MARK: State

    private var replacing: ProjectSecret? {
        if case .replace(let secret) = mode { return secret }
        return nil
    }

    private var isFile: Bool {
        switch mode {
        case .addFile: true
        case .addValue: false
        case .replace(let secret): secret.kind == .file
        }
    }

    private var title: String {
        if let replacing { return "Replace \(replacing.name)" }
        return isFile ? "Add file" : "Add value"
    }

    private var problem: String? {
        if isFile {
            guard ProjectSecretNames.normalizedTarget(fileTarget) != nil else { return "Enter a path in home (~/…) or inside the project." }
            if replacing == nil {
                guard ProjectSecretNames.isValidFileName(name) else { return "Name: lower-case letters, digits, dots, dashes and underscores." }
                if existing.contains(name) { return "\(name) exists. Replace it from the list instead." }
            }
            guard !content.isEmpty else { return "Paste the file’s content." }
            guard content.utf8.count <= ProjectSecretLimits.file else { return "That file is over 1 MB." }
            return nil
        }
        if replacing == nil {
            guard ProjectSecretNames.isValidValueName(name) else { return "Name: letters, digits and _, not starting with a digit." }
            if existing.contains(name) { return "\(name) exists. Replace it from the list instead." }
        }
        guard !value.isEmpty else { return "Enter the value." }
        guard value.utf16.count <= ProjectSecretLimits.value else { return "That value is too long." }
        return nil
    }

    private func prefill() {
        if let replacing {
            name = replacing.name
            fileTarget = replacing.target ?? ""
        } else {
            confirm = confirmNew
        }
    }

    private func save() async {
        guard !saving, problem == nil else { return }
        saving = true
        error = nil
        // A replaced secret keeps its flag (nil); a new one takes the switch.
        let flag: Bool? = replacing == nil ? confirm : nil
        do {
            if isFile {
                let path = ProjectSecretNames.normalizedTarget(fileTarget) ?? fileTarget
                try await model.setSecretFile(projectId: target.projectId, name: name, target: path, content: Data(content.utf8),
                                              confirm: flag, desktopId: target.desktopId)
            } else {
                try await model.setSecretValue(projectId: target.projectId, name: name, value: value, confirm: flag, desktopId: target.desktopId)
            }
            value = ""
            content = ""
            dismiss()
        } catch {
            self.error = error.localizedDescription
            saving = false
        }
    }
}

/// Import from this host: files on the project's host worth keeping as
/// secrets (`~/.aws/*`, `~/.kube/config`, the project's ignored `.env*`…).
/// The host reads them itself; nothing passes through the phone.
private struct ImportSecretsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let target: SecretsTarget
    let existing: [ProjectSecret]

    @State private var candidates: [ProjectSecretImportCandidate]?
    @State private var picked: Set<String> = []
    @State private var loadError: String?
    @State private var importing = false
    @State private var errors: [String: String] = [:]
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                if let candidates {
                    if candidates.isEmpty {
                        Section {
                            Text("Nothing to import on \(hostName).").foregroundStyle(.secondary)
                        }
                    } else {
                        Section {
                            ForEach(candidates) { candidate in
                                row(candidate)
                            }
                        } footer: {
                            Text("Each becomes a file secret with the same target. \(hostName) reads them itself.")
                        }
                    }
                    if let error {
                        Section { Text(error).foregroundStyle(.red) }
                    }
                } else if let loadError {
                    Section {
                        Text(loadError).foregroundStyle(.red)
                        Button("Try again", systemImage: "arrow.clockwise") { Task { await load() } }
                    }
                } else {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Looking on \(hostName)…").foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .navigationTitle("Import")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(importing)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if importing {
                        ProgressView()
                    } else {
                        Button("Import") { Task { await runImport() } }
                            .disabled(picked.isEmpty || model.isOffline(target.desktopId))
                    }
                }
            }
            .task { await load() }
        }
    }

    private func row(_ candidate: ProjectSecretImportCandidate) -> some View {
        Toggle(isOn: Binding(
            get: { picked.contains(candidate.target) },
            set: { on in if on { picked.insert(candidate.target) } else { picked.remove(candidate.target) } }
        )) {
            VStack(alignment: .leading, spacing: 2) {
                Text(candidate.target)
                    .font(.subheadline.monospaced())
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(detail(candidate))
                    .font(.caption)
                    .foregroundStyle(errors[candidate.target] != nil || candidate.tooBig ? .red : .secondary)
                    .lineLimit(2)
            }
        }
        .disabled(candidate.tooBig || importing)
    }

    private var hostName: String { model.desktop(target.desktopId)?.name ?? "this host" }

    private func detail(_ candidate: ProjectSecretImportCandidate) -> String {
        if let error = errors[candidate.target] { return error }
        let size = ByteCountFormatter.string(fromByteCount: candidate.size, countStyle: .file)
        if candidate.tooBig { return "\(size) — over the 1 MB limit" }
        if let same = existing.first(where: { $0.name == candidate.name || ($0.kind == .file && $0.target == candidate.target) }) {
            return "\(size) · as \(candidate.name), replaces \(same.name)"
        }
        return "\(size) · as \(candidate.name)"
    }

    private func load() async {
        loadError = nil
        do {
            candidates = try await model.secretImportCandidates(projectId: target.projectId, desktopId: target.desktopId)
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func runImport() async {
        guard !importing else { return }
        importing = true
        defer { importing = false }
        error = nil
        errors = [:]
        let picks = (candidates ?? []).filter { picked.contains($0.target) }.map { (target: $0.target, name: String?.none) }
        do {
            let result = try await model.importSecrets(projectId: target.projectId, picks: picks, desktopId: target.desktopId)
            if result.errors.isEmpty {
                dismiss()
                return
            }
            // The failed ones stay picked, with their reason; the rest are saved.
            for failure in result.errors { errors[failure.target] = failure.error }
            picked = Set(result.errors.map(\.target))
        } catch {
            self.error = error.localizedDescription
        }
    }
}
