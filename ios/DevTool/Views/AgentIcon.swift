import DevToolKit
import SwiftUI
import UIKit

/// Which agent a task runs: its own logo in its colour, as the desktop's rows
/// show it, or a terminal for a task without an agent. The logos are the
/// desktop's `AgentIcon.tsx` paths (custom OpenAI knot for Codex,
/// other logos from lobehub/lobe-icons, MIT).
struct AgentIcon: View {
    let name: String?
    var size: CGFloat = 18

    init(task: InboxTask, size: CGFloat = 18) {
        name = task.draft?.agent ?? Self.name(task.agentTab?.type)
        self.size = size
    }

    /// An agent by its name on the wire (`claude`, `codex`, `pi`, `gemini`, `vibe`).
    init(agent: String, size: CGFloat = 18) {
        name = agent
        self.size = size
    }

    var body: some View {
        if let logo = name.flatMap({ Self.logos[$0] }) {
            Image(logo.asset)
                .resizable()
                .scaledToFit()
                .frame(width: size, height: size)
                .foregroundStyle(logo.color)
                .accessibilityLabel(logo.title)
        } else {
            Image(systemName: "terminal")
                .resizable()
                .scaledToFit()
                .frame(width: size, height: size * 0.85)
                .frame(height: size)
                .foregroundStyle(.secondary)
                .accessibilityLabel("Terminal")
        }
    }

    private static func name(_ type: TabType?) -> String? {
        switch type {
        case .claudeChat, .claude: "claude"
        case .codex: "codex"
        case .pi: "pi"
        case .gemini: "gemini"
        case .vibe: "vibe"
        case .terminal, .unknown, nil: nil
        }
    }

    private struct Logo {
        let asset: String
        let title: String
        let color: Color
    }

    /// The desktop theme's agent colours, light and dark.
    private static let logos: [String: Logo] = [
        "claude": Logo(asset: "Agent-claude", title: "Claude", color: .init(light: 0xb4522c, dark: 0xe08a68)),
        "codex": Logo(asset: "Agent-codex", title: "Codex", color: .init(light: 0x6450c4, dark: 0xb3a4f5)),
        "pi": Logo(asset: "Agent-pi", title: "Pi", color: .init(light: 0x12746d, dark: 0x62c4bd)),
        "gemini": Logo(asset: "Agent-gemini", title: "Antigravity", color: .init(light: 0x2563b5, dark: 0x7fb0f2)),
        "vibe": Logo(asset: "Agent-vibe", title: "Vibe", color: .init(light: 0xb84a00, dark: 0xff8a3d)),
    ]
}

private extension Color {
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(hex >> 16 & 0xff) / 255, green: CGFloat(hex >> 8 & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
        })
    }
}
