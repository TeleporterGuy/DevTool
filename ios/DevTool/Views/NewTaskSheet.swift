import DevToolKit
import SwiftUI

/// What a "New task" sheet opens with: the desktops it may pick a project
/// from, and optionally a project already picked.
struct NewTaskTarget: Identifiable, Hashable {
    /// The desktops whose projects the picker lists.
    let desktopIds: [String]
    /// Picked up front by a project's own "New task" button; otherwise the
    /// sheet picks the last project a task went to.
    var project: NewTaskProject?
    /// Picked up front by a stream's own "New task"; otherwise the project's
    /// most recently used stream.
    var streamId: String?

    var id: String { "\(desktopIds.joined(separator: ","))/\(project?.id ?? "")/\(streamId ?? "")" }

    /// One project's (or stream's) own "New task" button.
    init(desktopId: String, projectId: String, streamId: String? = nil) {
        desktopIds = [desktopId]
        project = NewTaskProject(desktopId: desktopId, projectId: projectId)
        self.streamId = streamId
    }

    /// The toolbar's compose button: any project of these desktops.
    init(desktopIds: [String]) {
        self.desktopIds = desktopIds
    }

    static func == (a: NewTaskTarget, b: NewTaskTarget) -> Bool { a.id == b.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// A project on one desktop: the picker's selection.
struct NewTaskProject: Hashable {
    let desktopId: String
    let projectId: String

    var id: String { "\(desktopId)/\(projectId)" }

    init(desktopId: String, projectId: String) {
        self.desktopId = desktopId
        self.projectId = projectId
    }

    /// Back from `id`, for the remembered last project.
    init?(id: String) {
        let parts = id.split(separator: "/", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return nil }
        self.init(desktopId: parts[0], projectId: parts[1])
    }
}

extension AppModel {
    /// The desktops among `desktopIds` that take `task.new` and have sent an
    /// inbox, with their projects: what the New task picker lists.
    func newTaskDesktops(_ desktopIds: [String]) -> [(desktop: DesktopRecord, projects: [InboxProject])] {
        desktops.compactMap { desktop in
            guard desktopIds.contains(desktop.id),
                  supports(DesktopFeature.taskNew, on: desktop.id),
                  let projects = inboxes[desktop.id]?.projects, !projects.isEmpty
            else { return nil }
            return (desktop, projects)
        }
    }
}

/// The toolbar's compose button, for the Inbox and the project lists. Hidden
/// until one of the desktops can start a task.
struct NewTaskToolbarButton: View {
    @Environment(AppModel.self) private var model
    let desktopIds: [String]
    @Binding var newTask: NewTaskTarget?

    var body: some View {
        let desktops = model.newTaskDesktops(desktopIds)
        if !desktops.isEmpty {
            Button("New task", systemImage: "square.and.pencil") {
                newTask = NewTaskTarget(desktopIds: desktopIds)
            }
            .disabled(desktops.allSatisfy { model.isOffline($0.desktop.id) })
        }
    }
}

/// "New task" (§8.3, §8.4), project first: the project, its stream, the
/// agent (a Claude chat, or the desktop's other agents with `task.agent`), its mode, the
/// first prompt and pictures to go with it. The stream defaults to the one the project was last used
/// in. The desktop names the task after the prompt and starts the agent on it in
/// the stream's folder; the chat opens as soon as the task shows up in the inbox.
struct NewTaskSheet: View {
    static let lastProjectKey = "newTask.lastProject"

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let target: NewTaskTarget

    @AppStorage(NewTaskSheet.lastProjectKey) private var lastProject = ""
    /// The agent last picked here (`task.agent`), preferred while the desktop offers it.
    @AppStorage("newTask.lastAgent") private var lastAgent = ""
    /// The picked agent; "" until the desktop's list is known (Claude, without the field).
    @State private var agent = ""
    @State private var selection: NewTaskProject?
    /// nil until a project is picked; then its default stream.
    @State private var streamId: String?
    @State private var prompt = ""
    @State private var images: [PickedImage] = []
    /// "" leaves the agent's own default mode.
    @State private var mode = ""
    @State private var sending = false
    @State private var error: String?
    @State private var focused = false
    /// New project…: the desktop it goes to while its name is asked for, and the name.
    @State private var newProjectDesktopId: String?
    @State private var newProjectName = ""
    @State private var creatingProject = false
    /// The same-folder warning's New stream…, and the stream it made (picked
    /// before the inbox that lists it arrives).
    @State private var newStream: NewStreamTarget?
    @State private var createdStreamId: String?
    /// The same-folder warning's pick (`task.busy`); nil follows its default.
    @State private var pickedChoice: BusyChoice?
    /// The Folder picker (`task.folder`): skip the worktree the stream gives
    /// and work in its folder, for deploys and the like.
    @State private var streamFolder = false

    init(target: NewTaskTarget) {
        self.target = target
        _selection = State(initialValue: target.project)
        _streamId = State(initialValue: target.streamId)
    }

    var body: some View {
        let desktops = model.newTaskDesktops(target.desktopIds)
        NavigationStack {
            ScrollViewReader { scroller in
                Form {
                    Section {
                        projectRow(desktops)
                        newProjectRow(desktops)
                        let streams = selectedProject?.streams ?? []
                        if streams.count > 1 {
                            Picker("Stream", selection: $streamId) {
                                ForEach(streams) { stream in
                                    StreamLabel(stream: stream)
                                        .tag(Optional(stream.id))
                                }
                            }
                            .pickerStyle(.navigationLink)
                            .disabled(sending)
                        } else if let stream = selectedStream ?? streams.first {
                            LabeledContent("Stream") { StreamLabel(stream: stream) }
                        }
                        if offersStreamFolder {
                            Picker("Folder", selection: $streamFolder) {
                                Text("Own worktree").tag(false)
                                Text(streamFolderLabel).tag(true)
                            }
                            .pickerStyle(.menu)
                            .disabled(sending)
                        }
                        sameFolderWarning
                    } footer: {
                        if let selection, model.isOffline(selection.desktopId) {
                            Text("\(model.desktop(selection.desktopId)?.name ?? "This desktop") is offline.")
                        } else if let selection, selectedProject?.missingFolder == true {
                            Text("This project's folder is gone from \(model.desktop(selection.desktopId)?.name ?? "the desktop"). Point the project at its new place in DevTool's Project settings to start tasks in it.")
                                .foregroundStyle(.red)
                        } else if let project = selectedProject, project.moving {
                            Text("\(model.moveLine(project)?.move.map { "\($0.statusText)." } ?? "This project is moving to another host.") Nothing new starts in it until the move ends.")
                                .foregroundStyle(.orange)
                        } else if inStreamFolder {
                            Text("Works in the \(streamFolderPlace), with no worktree of its own and nothing to land.")
                        } else if let stream = selectedStream, let branch = stream.branch {
                            Text("Works in the \(stream.name) worktree, on \(branch).")
                        }
                    }
                    Section {
                        let agents = offeredAgents
                        if agents.isEmpty {
                            // A desktop without `task.agent` starts a Claude chat.
                            LabeledContent("Agent") {
                                HStack(spacing: 6) {
                                    Image(systemName: "bubble.left")
                                    Text("Claude chat")
                                }
                            }
                        } else {
                            Picker("Agent", selection: $agent) {
                                ForEach(agents) { option in
                                    Label(option.name, systemImage: Self.agentSymbol(option.agent)).tag(option.agent)
                                }
                            }
                            .disabled(sending)
                        }
                        let modes = agentModes
                        if !modes.isEmpty {
                            Picker("Mode", selection: $mode) {
                                Text("Default").tag("")
                                ForEach(modes, id: \.value) { option in
                                    Text(option.label).tag(option.value)
                                }
                            }
                            .disabled(sending)
                        }
                    }
                    Section {
                        PromptTextView(text: $prompt, focused: $focused, placeholder: "What should \(agentName) work on?",
                                       disabled: sending, onPasteImages: pasteImages)
                            .id(Self.promptId)
                        if !images.isEmpty {
                            TaskImagesStrip(images: $images, disabled: sending)
                                .id(Self.imagesId)
                        }
                    } header: {
                        Text("What should it do?")
                    } footer: {
                        if let imagesUnsupported, !images.isEmpty {
                            Text(imagesUnsupported)
                        } else {
                            Text("The task is named from this prompt. Paste up to \(SentImage.maxCount) pictures into it to send them along.")
                        }
                    }
                    if let error {
                        Section {
                            Text(error).foregroundStyle(.red)
                        }
                    }
                }
                // The field sits low and grows as it fills: keep its bottom edge,
                // where the caret usually is, above the keyboard.
                .onChange(of: prompt) { revealPrompt(scroller) }
                // A paste lands under the prompt, where the keyboard would hide it.
                .onChange(of: images.count) { old, new in
                    if new > old { withAnimation { scroller.scrollTo(Self.imagesId, anchor: .bottom) } }
                }
                .onChange(of: focused) { if focused { revealPrompt(scroller) } }
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                    if focused { revealPrompt(scroller) }
                }
            }
            .navigationTitle("New task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if sending {
                        ProgressView()
                    } else {
                        Button("Start") { Task { await start() } }
                            .disabled(trimmed.isEmpty || selection == nil || offline || selectedProject?.missingFolder == true
                                      || selectedProject?.moving == true
                                      || creatingProject || (imagesUnsupported != nil && !images.isEmpty))
                    }
                }
            }
            .interactiveDismissDisabled(sending || creatingProject)
            .alert("New project", isPresented: Binding(
                get: { newProjectDesktopId != nil },
                set: { if !$0 { newProjectDesktopId = nil } }
            ), presenting: newProjectDesktopId) { desktopId in
                TextField("Name", text: $newProjectName)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Cancel", role: .cancel) {}
                Button("Create") { Task { await createProject(on: desktopId) } }
                    .disabled(newProjectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            } message: { desktopId in
                Text("\(model.desktop(desktopId)?.name ?? "The desktop") makes a folder with this name in its projects folder and runs git init in it.")
            }
            .onAppear {
                if selection == nil { selection = defaultProject(desktops) }
                if streamId == nil || selectedStream == nil { streamId = selectedProject?.defaultStream?.id }
                pickAgent()
                focused = true
                #if DEBUG
                if let name = LaunchOptions.current.demoNewProject, let desktop = newProjectDesktop(desktops) {
                    newProjectName = name
                    Task { await createProject(on: desktop.id) }
                }
                #endif
            }
            .onChange(of: selection) {
                // Another project: its own most recently used stream.
                streamId = selectedProject?.defaultStream?.id
                pickAgent()
            }
            .onChange(of: offeredAgents) { pickAgent() }
            .onChange(of: agent) { old, new in
                // Each agent has modes of its own.
                if old != new { mode = "" }
            }
            .sheet(item: $newStream) { target in
                NewStreamSheet(target: target, streams: selectedProject?.streams ?? []) { created in
                    createdStreamId = created
                    streamId = created
                }
            }
        }
    }

    private static let promptId = "prompt"
    private static let imagesId = "images"

    private func revealPrompt(_ scroller: ScrollViewProxy) {
        withAnimation { scroller.scrollTo(Self.promptId, anchor: .bottom) }
    }

    /// The project, first and bold with its tile: fixed when the sheet came
    /// from a project or stream, else a picker.
    @ViewBuilder
    private func projectRow(_ desktops: [(desktop: DesktopRecord, projects: [InboxProject])]) -> some View {
        if target.project != nil, let project = selectedProject {
            LabeledContent("Project") { ProjectNameLabel(project: project) }
        } else {
            Picker("Project", selection: $selection) {
                if desktops.count > 1 {
                    ForEach(desktops, id: \.desktop.id) { entry in
                        Section(entry.desktop.name) {
                            projectRows(entry.projects, desktopId: entry.desktop.id)
                        }
                    }
                } else if let entry = desktops.first {
                    projectRows(entry.projects, desktopId: entry.desktop.id)
                }
            }
            .pickerStyle(.navigationLink)
            .disabled(sending)
        }
    }

    /// "New project…" under the picker, for a desktop that answers `project.new`
    /// (§8.18): the picked project's desktop, else the first online one.
    @ViewBuilder
    private func newProjectRow(_ desktops: [(desktop: DesktopRecord, projects: [InboxProject])]) -> some View {
        if target.project == nil, let desktop = newProjectDesktop(desktops) {
            Button {
                newProjectName = ""
                newProjectDesktopId = desktop.id
            } label: {
                HStack {
                    Label(desktops.count > 1 ? "New project on \(desktop.name)…" : "New project…", systemImage: "folder.badge.plus")
                    if creatingProject {
                        Spacer()
                        ProgressView()
                    }
                }
            }
            .disabled(sending || creatingProject || model.isOffline(desktop.id))
        }
    }

    private func newProjectDesktop(_ desktops: [(desktop: DesktopRecord, projects: [InboxProject])]) -> DesktopRecord? {
        let able = desktops.map(\.desktop).filter { model.supports(DesktopFeature.projectNew, on: $0.id) }
        if let selection, let picked = able.first(where: { $0.id == selection.desktopId }) { return picked }
        return able.first { !model.isOffline($0.id) } ?? able.first
    }

    /// Makes the project, waits for the inbox that lists it, and picks it.
    private func createProject(on desktopId: String) async {
        let name = newProjectName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !creatingProject else { return }
        creatingProject = true
        error = nil
        defer { creatingProject = false }
        do {
            let projectId = try await model.newProject(desktopId: desktopId, name: name)
            // The inbox with it follows the answer; give it a moment so the picker can show it.
            var waited = 0
            while waited < 50, model.inboxes[desktopId]?.projects.contains(where: { $0.id == projectId }) != true {
                try? await Task.sleep(for: .milliseconds(100))
                waited += 1
            }
            selection = NewTaskProject(desktopId: desktopId, projectId: projectId)
            focused = true
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func projectRows(_ projects: [InboxProject], desktopId: String) -> some View {
        ForEach(projects) { project in
            ProjectNameLabel(project: project)
                .tag(Optional(NewTaskProject(desktopId: desktopId, projectId: project.id)))
        }
    }

    /// The last project a task went to, if this sheet lists it; else the
    /// first project of an online desktop; else the first one.
    private func defaultProject(_ desktops: [(desktop: DesktopRecord, projects: [InboxProject])]) -> NewTaskProject? {
        let listed = desktops.flatMap { entry in
            entry.projects.map { NewTaskProject(desktopId: entry.desktop.id, projectId: $0.id) }
        }
        if let last = NewTaskProject(id: lastProject), listed.contains(last) { return last }
        return listed.first { !model.isOffline($0.desktopId) } ?? listed.first
    }

    private var selectedProject: InboxProject? {
        guard let selection else { return nil }
        return model.inboxes[selection.desktopId]?.projects.first { $0.id == selection.projectId }
    }

    private var selectedStream: InboxStream? {
        selectedProject?.streams.first { $0.id == streamId }
    }

    /// The stream `task.new` names: the picked one, or one New stream… just
    /// made that the inbox doesn't list yet.
    private var targetStreamId: String? {
        selectedStream?.id ?? (streamId != nil && streamId == createdStreamId ? streamId : nil)
    }

    /// Another agent already working in the folder this task would start in
    /// (the desktop's same-folder warning), with New stream… when the desktop takes `stream.new`.
    @ViewBuilder
    private var sameFolderWarning: some View {
        if !trimmed.isEmpty, let project = selectedProject, let selection, targetStreamId == selectedStream?.id {
            let busy = project.busyInSameFolder(selectedStream, streamFolder: inStreamFolder)
            if !busy.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Label {
                        Text(project.sameFolderWarning(selectedStream, busy: busy))
                            .font(.footnote)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                    }
                    let choices = busyChoices(project, busy: busy, desktopId: selection.desktopId)
                    if choices.count > 1 {
                        Picker("Start it", selection: Binding(
                            get: { effectiveBusyChoice(busy: busy, choices: choices, picked: pickedChoice) ?? .here },
                            set: { pickedChoice = $0 }
                        )) {
                            ForEach(choices, id: \.self) { Text($0.label).tag($0) }
                        }
                        .pickerStyle(.segmented)
                        .disabled(sending || offline)
                    }
                    if model.supports(DesktopFeature.streamNew, on: selection.desktopId) {
                        Button("New stream…") {
                            newStream = NewStreamTarget(desktopId: selection.desktopId, projectId: project.id)
                        }
                        .font(.footnote.weight(.semibold))
                        .disabled(sending || offline)
                    }
                }
                .padding(.vertical, 2)
            }
        }
    }
    /// What a start can do about the busy folder, for a desktop that lists
    /// `task.busy`: just Start here for one that doesn't.
    private func busyChoices(_ project: InboxProject, busy: [InboxTask], desktopId: String) -> [BusyChoice] {
        guard !busy.isEmpty, model.supports(DesktopFeature.taskBusy, on: desktopId) else { return [.here] }
        return project.busyChoices(selectedStream, canQueue: images.isEmpty || !imagesSupported)
    }

    /// The choice Send follows: the warning's pick while it shows, else none.
    private var busyChoice: BusyChoice? {
        guard let project = selectedProject, let selection, targetStreamId == selectedStream?.id else { return nil }
        let busy = project.busyInSameFolder(selectedStream, streamFolder: inStreamFolder)
        return effectiveBusyChoice(busy: busy, choices: busyChoices(project, busy: busy, desktopId: selection.desktopId), picked: pickedChoice)
    }

    /// The Folder picker shows where the task would get a worktree of its own,
    /// for a desktop that takes `streamFolder`.
    private var offersStreamFolder: Bool {
        guard let project = selectedProject, let selection, targetStreamId == selectedStream?.id else { return false }
        return project.startsInOwnWorktree(selectedStream) && model.supports(DesktopFeature.taskFolder, on: selection.desktopId)
    }

    /// The task skips its own worktree: picked, and still offered.
    private var inStreamFolder: Bool { streamFolder && offersStreamFolder }

    private var streamFolderLabel: String {
        if let stream = selectedStream, stream.branch != nil { return "\(stream.name) worktree" }
        return "Project folder"
    }

    /// The same place, in a sentence.
    private var streamFolderPlace: String {
        if let stream = selectedStream, stream.branch != nil { return "\(stream.name) worktree" }
        return "project folder"
    }

    /// The agents the picked desktop can start (`task.agent`), its default first;
    /// empty for one that only starts Claude.
    private var offeredAgents: [InboxAgent] {
        guard let selection, model.supports(DesktopFeature.taskAgent, on: selection.desktopId) else { return [] }
        return model.inboxes[selection.desktopId]?.agents ?? []
    }

    /// The picked agent while the desktop offers it.
    private var pickedAgent: InboxAgent? { offeredAgents.first { $0.agent == agent } }

    private var agentName: String { pickedAgent?.name ?? "Claude" }

    /// The modes the Mode picker offers: the picked agent's, else Claude's.
    private var agentModes: [InboxAgent.Mode] {
        if let pickedAgent { return pickedAgent.modes }
        return TaskOp.modes.map { InboxAgent.Mode(value: $0, label: PermissionModes.labels[$0] ?? $0) }
    }

    /// Keep the pick while the desktop offers it; else the last one picked here, else its default.
    private func pickAgent() {
        let agents = offeredAgents
        guard !agents.isEmpty else { agent = ""; return }
        if agents.contains(where: { $0.agent == agent }) { return }
        agent = agents.first { $0.agent == lastAgent }?.agent ?? agents[0].agent
    }

    static func agentSymbol(_ agent: String) -> String {
        switch agent {
        case "codex": TabType.codex.symbol
        case "pi": TabType.pi.symbol
        case "gemini": TabType.gemini.symbol
        default: "bubble.left"
        }
    }

    private var trimmed: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var offline: Bool { selection.map { model.isOffline($0.desktopId) } ?? true }
    /// The picked desktop takes pictures with `task.new`.
    private var imagesSupported: Bool {
        selection.map { model.supports(DesktopFeature.sendImages, on: $0.desktopId) } ?? false
    }
    /// The prompt's Paste for pictures. A desktop that can't take them gets
    /// the footer's note rather than a Paste that does nothing.
    private var pasteImages: (([UIImage]) -> Void)? {
        { addPasted($0) }
    }

    /// Pasted pictures, past the first `SentImage.maxCount` dropped.
    private func addPasted(_ pasted: [UIImage]) {
        let room = SentImage.maxCount - images.count
        images += pasted.prefix(max(room, 0)).map { PickedImage(pasted: $0) }
    }

    /// Pictures pasted for a desktop that can't take them, after switching project.
    private var imagesUnsupported: String? {
        guard let selection, !imagesSupported else { return nil }
        let name = model.desktop(selection.desktopId)?.name ?? "This desktop"
        return "\(name) can't take pictures yet. Update DevTool there, or remove them."
    }

    private func start() async {
        guard !sending, !trimmed.isEmpty, let selection else { return }
        sending = true
        error = nil
        do {
            let start = busyChoice?.start
            // A queued task's prompt waits on the desktop, and pictures don't wait with it.
            let picked = imagesSupported && start != .queue ? images.map(\.image) : []
            let encoded = await Task.detached(priority: .userInitiated) { PickedImage.encode(picked) }.value
            // A stream that has gone since the picker was filled: let the desktop pick.
            let route = try await model.newTask(
                desktopId: selection.desktopId, projectId: selection.projectId, streamId: targetStreamId,
                prompt: trimmed, agent: pickedAgent?.agent, mode: mode.isEmpty ? nil : mode, images: encoded, start: start,
                streamFolder: inStreamFolder && start != .worktree
            )
            lastProject = selection.id
            if let pickedAgent { lastAgent = pickedAgent.agent }
            dismiss()
            // RootView waits for the task to appear in the inbox, then pushes the chat.
            // A queued one waits in Snoozed instead: there is nothing to watch yet.
            if start != .queue { model.requestedChat = route }
        } catch {
            self.error = error.localizedDescription
            sending = false
        }
    }
}

/// A project's tile and bold name, as the New task sheet leads with it.
struct ProjectNameLabel: View {
    let project: InboxProject

    var body: some View {
        HStack(spacing: 8) {
            ProjectTileView(tile: project.tile, size: 22)
            Text(project.name)
                .fontWeight(.semibold)
                .foregroundStyle(.primary)
            if project.remote {
                Image(systemName: "network")
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Remote")
            }
            if project.missingFolder { MissingFolderMark() }
            ProjectMoveMark(project: project)
        }
        .lineLimit(1)
    }
}
