import DevToolKit
import SwiftUI

/// What a "New task" sheet opens with: the desktops it may pick a project
/// from, and optionally a project already picked.
struct NewTaskTarget: Identifiable, Hashable {
    /// The desktops whose projects the picker lists.
    let desktopIds: [String]
    /// Picked up front by a project's own "New task" button; otherwise the
    /// sheet picks the most recently used available project.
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

/// The prompt of a New task closed before it started, shown again the next time
/// one opens. On disk, so it outlives the app; its pictures are in `AppModel`.
enum UnsentTask {
    private static let promptKey = "newTask.unsentPrompt"
    private static let projectKey = "newTask.unsentProject"

    static var prompt: String { UserDefaults.standard.string(forKey: promptKey) ?? "" }
    /// `NewTaskProject.id` of the project it was written for.
    static var project: String? { UserDefaults.standard.string(forKey: projectKey) }

    static func keep(prompt: String, project: NewTaskProject?) {
        UserDefaults.standard.set(prompt.isEmpty ? nil : prompt, forKey: promptKey)
        UserDefaults.standard.set(prompt.isEmpty ? nil : project?.id, forKey: projectKey)
    }
}

/// "New task" (§8.3, §8.4), prompt first: the project on top, the prompt in all
/// the room there is, and over the keyboard who does it (agent, model and mode),
/// where (stream and folder) and Start. The stream defaults to the one the
/// project was last used in. The desktop names the task after the prompt and
/// starts the agent on it; the chat opens as soon as the task shows up in the inbox.
/// Closed unsent, the prompt and its pictures are kept for the next New task.
struct NewTaskSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let target: NewTaskTarget

    /// The agent last picked here (`task.agent`), preferred while the desktop offers it.
    @AppStorage("newTask.lastAgent") private var lastAgent = ""
    /// The picked agent; "" until the desktop's list is known (Claude, without the field).
    @State private var agent = ""
    @State private var selection: NewTaskProject?
    /// nil until a project is picked; then its default stream.
    @State private var streamId: String?
    @State private var prompt: String
    @State private var images: [PickedImage] = []
    /// The prompt is the last sheet's, untouched so far.
    @State private var restored: Bool
    /// nil uses the initial pick. An explicit "" delegates to the desktop.
    @State private var modeOverride: String?
    /// Models picked in this sheet, by agent; "" is the agent's default.
    @State private var modelPicks: [String: String] = [:]

    @State private var sending = false
    @State private var error: String?
    @State private var focused = false
    @State private var picking: Picking?
    /// New project…: the desktop it goes to while its name is asked for, and the name.
    @State private var newProjectDesktopId: String?
    /// The same, until the project list has closed: an alert can't come up under it.
    @State private var pendingNewProject: String?
    @State private var newProjectName = ""
    @State private var creatingProject = false
    /// The stream New stream… made (picked before the inbox that lists it arrives).
    @State private var createdStreamId: String?
    /// The same-folder warning's pick (`task.busy`); nil follows its default.
    @State private var pickedChoice: BusyChoice?
    /// The Folder picker (`task.folder`): skip the worktree the stream gives
    /// and work in its folder, for deploys and the like.
    @State private var streamFolder = false

    /// The picker sheets.
    private enum Picking: String, Identifiable {
        case project, agent, place
        var id: String { rawValue }
    }

    init(target: NewTaskTarget) {
        self.target = target
        _selection = State(initialValue: target.project)
        _streamId = State(initialValue: target.streamId)
        let unsent = UnsentTask.prompt
        _prompt = State(initialValue: unsent)
        _restored = State(initialValue: !unsent.isEmpty)
    }

    var body: some View {
        let desktops = model.newTaskDesktops(target.desktopIds)
        VStack(spacing: 0) {
            // Around the prompt, text grows less: the keyboard leaves about half the screen.
            Group {
                header
                if restored { restoredRow }
            }
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            PromptTextView(text: $prompt, focused: $focused, placeholder: "What should \(agentName) work on?",
                           disabled: sending, fills: true, textStyle: .title3, onPasteImages: { addPasted($0) })
                .frame(maxWidth: .infinity, minHeight: 60, maxHeight: .infinity)
                .padding(.horizontal, 18)
                .padding(.top, 8)
            if !images.isEmpty {
                TaskImagesStrip(images: $images, disabled: sending, side: 64)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 4)
            }
            // Large text sizes: the notices scroll rather than push Start away.
            ViewThatFits(in: .vertical) {
                notices
                ScrollView { notices }
            }
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .layoutPriority(1)
            actionBar
        }
        .background(Color(.systemBackground))
        .interactiveDismissDisabled(sending || creatingProject)
        .sheet(item: $picking, onDismiss: pickerClosed) { picker($0, desktops) }
        .alert("New project", isPresented: Binding(
            get: { newProjectDesktopId != nil },
            set: { if !$0 { newProjectDesktopId = nil } }
        ), presenting: newProjectDesktopId) { desktopId in
            TextField("Name", text: $newProjectName)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Cancel", role: .cancel) { focused = true }
            Button("Create") { Task { await createProject(on: desktopId) } }
                .disabled(newProjectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        } message: { desktopId in
            Text("\(model.desktop(desktopId)?.name ?? "The desktop") makes a folder with this name in its projects folder and runs git init in it.")
        }
        .onAppear { appeared(desktops) }
        .onChange(of: selection) {
            // Another project: its own most recently used stream, and its own folder rule.
            streamId = selectedProject?.defaultStream?.id
            streamFolder = false
            pickedChoice = nil
            pickAgent()
            keepUnsent()
        }
        .onChange(of: offeredAgents) { pickAgent() }
        .onChange(of: agent) { old, new in
            // Each agent has modes of its own.
            if old != new { modeOverride = nil }
        }
        .onChange(of: prompt) {
            restored = false
            keepUnsent()
        }
        .onChange(of: images.map(\.id)) { model.unsentTaskImages = images }
    }

    private func appeared(_ desktops: [(desktop: DesktopRecord, projects: [InboxProject])]) {
        if images.isEmpty, !model.unsentTaskImages.isEmpty {
            images = model.unsentTaskImages
            restored = true
        }
        if selection == nil {
            let choices = model.projectChoices(target.desktopIds)
            // A kept prompt goes back to the project it was written for.
            let written = restored ? choices.first { $0.id == UnsentTask.project && !$0.offline } : nil
            selection = (written ?? ProjectChoice.preferred(choices))?.selection
        }
        if streamId == nil || selectedStream == nil { streamId = selectedProject?.defaultStream?.id }
        pickAgent()
        focused = true
        #if DEBUG
        if let name = LaunchOptions.current.demoNewProject, let desktop = newProjectDesktop(desktops) {
            newProjectName = name
            Task { await createProject(on: desktop.id) }
        }
        if let demo = LaunchOptions.current.demoNewTaskSheet.flatMap(Picking.init(rawValue:)) {
            Task {
                try? await Task.sleep(for: .seconds(1))
                picking = demo
            }
        } else if LaunchOptions.current.demoNewTaskSheet == "start" {
            Task {
                try? await Task.sleep(for: .seconds(1))
                await start()
            }
        }
        #endif
    }

    private func keepUnsent() {
        UnsentTask.keep(prompt: trimmed.isEmpty ? "" : prompt, project: selection)
    }

    private func clearUnsent() {
        prompt = ""
        images = []
        restored = false
        focused = true
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 8) {
            if target.project != nil {
                projectTitle(changeable: false)
            } else {
                Button { picking = .project } label: { projectTitle(changeable: true) }
                    .buttonStyle(.plain)
                    .disabled(sending || creatingProject)
                    .accessibilityHint("Changes the project")
            }
            Spacer(minLength: 0)
            Button { dismiss() } label: {
                Image(systemName: "xmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 36, height: 36)
                    .background(Color(.secondarySystemFill), in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
            .disabled(sending || creatingProject)
            .accessibilityLabel("Close")
            .accessibilityHint("Keeps the prompt for the next New task")
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.top, 14)
        .padding(.bottom, 4)
    }

    /// The project leads: its tile and name, and the desktop it is on.
    private func projectTitle(changeable: Bool) -> some View {
        HStack(spacing: 10) {
            if let project = selectedProject { ProjectTileView(tile: project.tile, size: 36) }
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(selectedProject?.name ?? "Choose project")
                        .font(.headline)
                    if let project = selectedProject {
                        if project.remote {
                            Image(systemName: "network")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .accessibilityLabel("Remote")
                        }
                        if project.missingFolder { MissingFolderMark() }
                        ProjectMoveMark(project: project)
                    }
                }
                if let name = selection.flatMap({ model.desktop($0.desktopId)?.name }) {
                    Text(name)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .lineLimit(1)
            if creatingProject {
                ProgressView()
            } else if changeable {
                Image(systemName: "chevron.down")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var restoredRow: some View {
        HStack(spacing: 6) {
            Text("Kept from last time")
                .foregroundStyle(.secondary)
            Button("Clear", action: clearUnsent)
                .fontWeight(.semibold)
                .disabled(sending)
        }
        .font(.footnote)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 18)
        .padding(.top, 6)
    }

    // MARK: Notices

    /// What stands in the way, only when something does.
    private var notices: some View {
        VStack(spacing: 8) {
            if let selection, model.isOffline(selection.desktopId) {
                notice("\(model.desktop(selection.desktopId)?.name ?? "This desktop") is offline.", tint: .secondary)
            } else if let selection, selectedProject?.missingFolder == true {
                notice("This project's folder is gone from \(model.desktop(selection.desktopId)?.name ?? "the desktop"). Point the project at its new place in DevTool's Project settings to start tasks in it.", tint: .red)
            } else if let project = selectedProject, project.moving {
                notice("\(model.moveLine(project)?.move.map { "\($0.statusText)." } ?? "This project is moving to another host.") Nothing new starts in it until the move ends.", tint: .orange)
            } else {
                sameFolderWarning
            }
            if let imagesUnsupported, !images.isEmpty { notice(imagesUnsupported, tint: .orange) }
            if let error { notice(error, tint: .red) }
        }
        .padding(.horizontal, 12)
    }

    private func notice(_ text: String, tint: Color) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(tint)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    // MARK: Who, where, Start

    private var actionBar: some View {
        HStack(spacing: 8) {
            agentChip
            placeChip
                .layoutPriority(1)
            Spacer(minLength: 0)
            Button { Task { await start() } } label: {
                Group {
                    if sending {
                        ProgressView()
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.body.weight(.bold))
                            .foregroundStyle(canStart ? AnyShapeStyle(.white) : AnyShapeStyle(.tertiary))
                    }
                }
                .frame(width: 40, height: 40)
                .background(canStart && !sending ? Color.accentColor : Color(.secondarySystemFill), in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canStart || sending)
            .keyboardShortcut(.return, modifiers: .command)
            .accessibilityLabel(busyChoice == .queue ? "Queue task" : "Start task")
        }
        .padding(.leading, 12)
        .padding(.trailing, 10)
        .padding(.vertical, 8)
        // One row beside the keyboard: past this the buttons would show only their icons.
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }

    private var canStart: Bool {
        !trimmed.isEmpty && selection != nil && !offline && selectedProject?.missingFolder != true
            && selectedProject?.moving != true && !creatingProject && (imagesUnsupported == nil || images.isEmpty)
    }

    /// The agent's logo, the picked model (else the agent's name) and the mode.
    private var agentChip: some View {
        let name = pickedModel?.label ?? agentName
        let modeLabel = agentModes.first { $0.value == mode }?.label
        return Button { picking = .agent } label: {
            HStack(spacing: 6) {
                AgentIcon(agent: pickedAgent?.agent ?? "claude", size: 17)
                (Text(name) + Text(modeLabel.map { " \($0)" } ?? "").foregroundStyle(.secondary))
                    .lineLimit(1)
            }
            .modifier(NewTaskChip())
        }
        .buttonStyle(.plain)
        .disabled(sending)
        .accessibilityLabel(["Agent: \(agentName)", pickedModel.map { "model \($0.label)" }, modeLabel.map { "mode \($0)" }].compactMap { $0 }.joined(separator: ", "))
    }

    /// The stream, named unless it is `main`; a folder when the task gets no worktree of its own there.
    private var placeChip: some View {
        let stream = selectedStream
        let name = stream?.isMain == false ? stream?.name : nil
        let label = name ?? (inStreamFolder ? "Folder" : nil)
        return Button { picking = .place } label: {
            HStack(spacing: 6) {
                Image(systemName: inStreamFolder ? "folder" : "arrow.triangle.branch")
                if let label {
                    Text(label.count > 14 ? "\(label.prefix(13))…" : label)
                        .lineLimit(1)
                }
            }
            .modifier(NewTaskChip())
        }
        .buttonStyle(.plain)
        .disabled(sending || selectedProject == nil)
        .accessibilityLabel("Works in: \(stream?.name ?? "main")\(inStreamFolder ? ", \(streamFolderPlace)" : "")")
    }

    // MARK: Pickers

    @ViewBuilder
    private func picker(_ picking: Picking, _ desktops: [(desktop: DesktopRecord, projects: [InboxProject])]) -> some View {
        NavigationStack {
            switch picking {
            case .project:
                TaskProjectPicker(desktopIds: target.desktopIds, selection: $selection, newProject: newProjectAction(desktops))
            case .agent:
                TaskAgentPicker(agents: offeredAgents.isEmpty ? [InboxAgent(agent: "claude", modes: agentModes)] : offeredAgents,
                                agent: Binding(get: { pickedAgent?.agent ?? "claude" }, set: { if pickedAgent != nil { agent = $0 } }),
                                models: agentModels,
                                defaultModel: pickedAgent?.defaultModel,
                                model: Binding(get: { pickedModel?.value ?? "" }, set: { modelPicks[pickedAgent?.agent ?? "claude"] = $0 }),
                                modes: agentModes,
                                mode: Binding(get: { mode }, set: { modeOverride = $0 }))
            case .place:
                if let project = selectedProject, let selection {
                    TaskPlacePicker(project: project, streamId: $streamId, streamFolder: $streamFolder,
                                    folderLabel: offersStreamFolder ? streamFolderLabel : nil,
                                    footer: placeFooter,
                                    newStream: model.supports(DesktopFeature.streamNew, on: selection.desktopId) && !offline
                                        ? NewStreamTarget(desktopId: selection.desktopId, projectId: project.id) : nil,
                                    onCreated: { createdStreamId = $0 })
                }
            }
        }
        .presentationDetents(picking == .project ? [.large] : picking == .agent ? [.fraction(0.8), .large] : [.medium, .large])
    }

    private var placeFooter: String? {
        if inStreamFolder { return "Works in the \(streamFolderPlace), with no worktree of its own and nothing to land." }
        if offersStreamFolder { return "Works in a worktree of its own, which lands when you close the task." }
        if let stream = selectedStream, let branch = stream.branch { return "Works in the \(stream.name) worktree, on \(branch)." }
        return nil
    }

    private func pickerClosed() {
        if let desktopId = pendingNewProject {
            pendingNewProject = nil
            newProjectName = ""
            newProjectDesktopId = desktopId
        } else {
            focused = true
        }
    }

    /// "New project…" in the project list, for a desktop that answers `project.new`
    /// (§8.18): the picked project's desktop, else the first online one.
    private func newProjectAction(_ desktops: [(desktop: DesktopRecord, projects: [InboxProject])]) -> (title: String, action: () -> Void)? {
        guard let desktop = newProjectDesktop(desktops), !model.isOffline(desktop.id) else { return nil }
        return (desktops.count > 1 ? "New project on \(desktop.name)" : "New project", { pendingNewProject = desktop.id })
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
    /// (the desktop's same-folder warning), with what to do about it.
    @ViewBuilder
    private var sameFolderWarning: some View {
        if !trimmed.isEmpty, let project = selectedProject, let selection, targetStreamId == selectedStream?.id {
            let busy = project.busyInSameFolder(selectedStream, streamFolder: inStreamFolder)
            if !busy.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Label {
                        Text(project.sameFolderWarning(selectedStream, busy: busy))
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                    }
                    .font(.footnote)
                    let choices = busyChoices(project, busy: busy, desktopId: selection.desktopId)
                    if choices.count > 1 {
                        Picker("Start it", selection: Binding(
                            get: { effectiveBusyChoice(busy: busy, choices: choices, picked: pickedChoice) ?? .here },
                            set: { pickedChoice = $0 }
                        )) {
                            ForEach(choices, id: \.self) { Text($0.label).tag($0) }
                        }
                        .pickerStyle(.segmented)
                        .disabled(sending)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(Color.orange.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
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

    private var mode: String {
        if let modeOverride, modeOverride.isEmpty || agentModes.contains(where: { $0.value == modeOverride }) {
            return modeOverride
        }
        return pickedAgent?.initialTaskMode ?? ""
    }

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

    /// The models the picked agent offers here; empty for a desktop without `task.model`.
    private var agentModels: [ChatModelOption] {
        guard let selection, model.supports(DesktopFeature.taskModel, on: selection.desktopId) else { return [] }
        return pickedAgent?.models ?? []
    }

    /// The picked model, else the one last started with this agent, while the
    /// desktop offers it; nil starts the agent on its default.
    private var pickedModel: ChatModelOption? {
        guard let agent = pickedAgent?.agent else { return nil }
        let value = modelPicks[agent] ?? UserDefaults.standard.string(forKey: Self.lastModelKey(agent))
        return agentModels.first { $0.value == value }
    }

    private static func lastModelKey(_ agent: String) -> String { "newTask.lastModel.\(agent)" }

    private var trimmed: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var offline: Bool { selection.map { model.isOffline($0.desktopId) } ?? true }
    /// The picked desktop takes pictures with `task.new`.
    private var imagesSupported: Bool {
        selection.map { model.supports(DesktopFeature.sendImages, on: $0.desktopId) } ?? false
    }
    /// Pasted pictures, past the first `SentImage.maxCount` dropped.
    private func addPasted(_ pasted: [UIImage]) {
        let room = SentImage.maxCount - images.count
        images += pasted.prefix(max(room, 0)).map { PickedImage(pasted: $0) }
        restored = false
    }

    /// Pictures pasted for a desktop that can't take them, after switching project.
    private var imagesUnsupported: String? {
        guard let selection, !imagesSupported else { return nil }
        let name = model.desktop(selection.desktopId)?.name ?? "This desktop"
        return "\(name) can't take pictures yet. Update DevTool there, or remove them."
    }

    private func start() async {
        guard !sending, canStart, let selection else { return }
        sending = true
        error = nil
        let pickedModel = pickedModel
        do {
            let start = busyChoice?.start
            // A queued task's prompt waits on the desktop, and pictures don't wait with it.
            let picked = imagesSupported && start != .queue ? images.map(\.image) : []
            let encoded = await Task.detached(priority: .userInitiated) { PickedImage.encode(picked) }.value
            // A stream that has gone since the picker was filled: let the desktop pick.
            let route = try await model.newTask(
                desktopId: selection.desktopId, projectId: selection.projectId, streamId: targetStreamId,
                prompt: trimmed, agent: pickedAgent?.agent, mode: mode.isEmpty ? nil : mode, model: pickedModel?.value, images: encoded, start: start,
                streamFolder: inStreamFolder && start != .worktree
            )
            selection.recordUse()
            if let pickedAgent {
                lastAgent = pickedAgent.agent
                // Only a pick made here: a desktop without this model must not forget it.
                if let value = modelPicks[pickedAgent.agent] {
                    UserDefaults.standard.set(value.isEmpty ? nil : value, forKey: Self.lastModelKey(pickedAgent.agent))
                }
            }
            UnsentTask.keep(prompt: "", project: nil)
            model.unsentTaskImages = []
            dismiss()
            // RootView waits for the task to appear in the inbox, then pushes the chat.
            // A queued one waits in Snoozed instead: there is nothing to watch yet.
            if start != .queue { model.requestedChat = route }
        } catch {
            self.error = error.localizedDescription
            sending = false
            focused = true
        }
    }
}

/// The New task bar's buttons.
private struct NewTaskChip: ViewModifier {
    func body(content: Content) -> some View {
        content
            .font(.subheadline)
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .background(Color(.secondarySystemFill), in: Capsule())
            .contentShape(Capsule())
    }
}

/// A project's tile and bold name, as the forms lead with it.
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
