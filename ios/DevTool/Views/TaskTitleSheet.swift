import DevToolKit
import SwiftUI

/// New title (§8.36): three titles the desktop's Claude reads out of the
/// conversation, others on request, or one typed by hand. A tap on a title
/// renames the task and closes the sheet.
struct TaskTitleSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let ref: TaskRef

    private enum Suggestions: Equatable {
        case loading
        case titles([String])
        case failed(String)
    }

    @State private var suggestions = Suggestions.loading
    /// Counts the asks; each new one loads again.
    @State private var ask = 0
    @State private var text = ""
    @State private var edited = false
    /// The title being saved.
    @State private var saving: String?
    @State private var saveError: String?

    var body: some View {
        let current = model.task(ref)?.task.name ?? ""
        let typed = NameLine.clean(text, limit: TaskRenameParams.maxNameLength)
        NavigationStack {
            List {
                Section("Title") {
                    TextField("Title", text: Binding(get: { edited ? text : current }, set: { text = $0; edited = true }), axis: .vertical)
                        .lineLimit(1...4)
                        .submitLabel(.done)
                        .onSubmit { if edited, let typed, typed != current { save(typed) } }
                        .disabled(saving != nil)
                }
                Section {
                    switch suggestions {
                    case .loading:
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Reading the conversation…")
                                .foregroundStyle(.secondary)
                        }
                    case .titles(let titles):
                        ForEach(titles, id: \.self) { title in
                            Button { save(title) } label: {
                                HStack {
                                    Text(title)
                                        .foregroundStyle(Color.primary)
                                        .multilineTextAlignment(.leading)
                                    Spacer(minLength: 8)
                                    if saving == title { ProgressView() }
                                }
                                .contentShape(Rectangle())
                            }
                        }
                        Button("Other titles", systemImage: "arrow.clockwise") { ask += 1 }
                    case .failed(let message):
                        Label(message, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.secondary)
                        Button("Try again", systemImage: "arrow.clockwise") { ask += 1 }
                    }
                } header: {
                    Text("Suggestions")
                } footer: {
                    if case .titles = suggestions { Text("Tap one to use it.") }
                }
                .disabled(saving != nil)
            }
            .navigationTitle("New title")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { if let typed { save(typed) } }
                        .disabled(!edited || typed == nil || typed == current || saving != nil)
                }
            }
            .alert("Couldn't rename the task", isPresented: Binding(get: { saveError != nil }, set: { if !$0 { saveError = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(saveError ?? "")
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: ask) { await load() }
    }

    private func load() async {
        suggestions = .loading
        do {
            let titles = try await model.taskTitles(ref)
            guard !Task.isCancelled else { return }
            suggestions = .titles(titles.reduce(into: []) { if !$0.contains($1) { $0.append($1) } })
        } catch {
            guard !Task.isCancelled else { return }
            suggestions = .failed(error.localizedDescription)
        }
    }

    private func save(_ title: String) {
        guard saving == nil, let name = NameLine.clean(title, limit: TaskRenameParams.maxNameLength) else { return }
        saving = title
        Task {
            do {
                try await model.renameTask(ref, to: name)
                dismiss()
            } catch {
                saveError = error.localizedDescription
            }
            saving = nil
        }
    }
}
