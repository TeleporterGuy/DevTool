import type { IpcRegistrar } from './registrar'
import type { ChatModelOption } from '../../shared/claude-chat'

export interface ClaudeModelsIpcDeps {
  list: () => ChatModelOption[]
  /** Gemini's (Gemini CLI or Antigravity), the same way. */
  geminiList: () => ChatModelOption[]
  /** Mistral Vibe's, the same way. */
  vibeList: () => ChatModelOption[]
  /** Codex's: its models cache, else what a Codex chat last listed. */
  codexList: () => ChatModelOption[]
}

/** The models Claude Code last offered (the New task box); changes come as `claude-models-changed` (`gemini-models-changed`, `vibe-models-changed`). */
export function registerClaudeModelsHandlers(ipc: IpcRegistrar, deps: ClaudeModelsIpcDeps): void {
  ipc.handle('claude-models-get', [], () => deps.list())
  ipc.handle('gemini-models-get', [], () => deps.geminiList())
  ipc.handle('vibe-models-get', [], () => deps.vibeList())
  ipc.handle('codex-models-get', [], () => deps.codexList())
}
