import DevToolKit
import SwiftUI

extension NewTaskProject {
    private var usageKey: String { "newTask.used.\(id)" }

    func recordUse() {
        UserDefaults.standard.set(Int64(Date.now.timeIntervalSince1970 * 1000), forKey: usageKey)
    }

    var localUse: Int64 {
        // Keep the previous picker default until we have dated interactions.
        let defaults = UserDefaults.standard
        return (defaults.object(forKey: usageKey) as? NSNumber)?.int64Value
            ?? (defaults.string(forKey: "newTask.lastProject") == id ? 1 : 0)
    }
}

extension AppModel {
    func projectChoices(_ desktopIds: [String]) -> [ProjectChoice] {
        newTaskDesktops(desktopIds).flatMap { desktop, projects in
            let offline = isOffline(desktop.id)
            return projects.map { project in
                let key = NewTaskProject(desktopId: desktop.id, projectId: project.id)
                return ProjectChoice(desktopId: desktop.id, desktopName: desktop.name,
                                     project: project, offline: offline, localUse: key.localUse)
            }
        }
    }
}

extension ProjectChoice {
    var selection: NewTaskProject { NewTaskProject(desktopId: desktopId, projectId: project.id) }
}

struct TaskProjectPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @AppStorage("newTask.projectOrder") private var order = ProjectOrder.recent
    @State private var search = ""
    let desktopIds: [String]
    @Binding var selection: NewTaskProject?
    /// New project…, where a desktop can make one (§8.18); called once the list is closed.
    var newProject: (title: String, action: () -> Void)?

    var body: some View {
        let choices = model.projectChoices(desktopIds)
        let multiple = Set(choices.map(\.desktopId)).count > 1
        let rows = ProjectChoice.listed(choices, by: order, search: search)
        List {
            Section {
                Picker("Sort projects", selection: $order) {
                    Text("Recent").tag(ProjectOrder.recent)
                    Text("A–Z").tag(ProjectOrder.alphabetical)
                }
                .pickerStyle(.segmented)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            }
            Section {
                if rows.isEmpty {
                    ContentUnavailableView.search(text: search)
                }
                ForEach(rows) { row in
                    Button {
                        selection = row.selection
                        dismiss()
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                ProjectNameLabel(project: row.project)
                                if multiple {
                                    Text(row.desktopName)
                                        .font(.subheadline)
                                        .foregroundStyle(.secondary)
                                        .padding(.leading, 30)
                                }
                            }
                            Spacer()
                            if row.offline {
                                Text("Offline").font(.subheadline)
                            }
                            if selection == row.selection {
                                Image(systemName: "checkmark").foregroundStyle(Color.accentColor)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(row.offline)
                    .opacity(row.offline ? 0.55 : 1)
                    .accessibilityAddTraits(selection == row.selection ? .isSelected : [])
                }
            }
        }
        .contentMargins(.top, 14, for: .scrollContent)
        .listSectionSpacing(14)
        .navigationTitle("Project")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search projects or desktops")
        .autocorrectionDisabled()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { dismiss() }
            }
            if let newProject {
                ToolbarItem(placement: .primaryAction) {
                    Button(newProject.title, systemImage: "folder.badge.plus") {
                        newProject.action()
                        dismiss()
                    }
                }
            }
        }
    }
}
