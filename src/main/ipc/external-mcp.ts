import { EXTERNAL_MCP_MODES, EXTERNAL_MCP_TOOL_CHANNEL, MAX_EXTERNAL_MCP_PORT, MIN_EXTERNAL_MCP_PORT, type ExternalMcpMode, type ExternalMcpState } from '../../shared/external-mcp'
import type { IpcRegistrar } from './registrar'
import { v } from './validate'

/** The part of ExternalMcpService Settings → MCP access drives. */
export interface ExternalMcpControl {
  getState(): ExternalMcpState
  setEnabled(enabled: boolean): Promise<void>
  setPort(port: number): Promise<void>
  setMode(mode: ExternalMcpMode): void
  newToken(): void
}

/**
 * Settings → MCP access. Every change answers with the new state as well as
 * broadcasting it (`external-mcp-state-changed`).
 */
export function registerExternalMcpHandlers(ipc: IpcRegistrar, deps: { externalMcp: () => ExternalMcpControl }): void {
  ipc.handle('external-mcp-get-state', [], () => deps.externalMcp().getState())
  ipc.handle('external-mcp-set-enabled', [v.boolean()], async (_event, enabled) => {
    await deps.externalMcp().setEnabled(enabled)
    return deps.externalMcp().getState()
  })
  ipc.handle('external-mcp-set-port', [v.number({ int: true, min: MIN_EXTERNAL_MCP_PORT, max: MAX_EXTERNAL_MCP_PORT })], async (_event, port) => {
    await deps.externalMcp().setPort(port)
    return deps.externalMcp().getState()
  })
  ipc.handle('external-mcp-set-mode', [v.literal(...EXTERNAL_MCP_MODES)], (_event, mode) => {
    deps.externalMcp().setMode(mode)
    return deps.externalMcp().getState()
  })
  ipc.handle('external-mcp-new-token', [], () => {
    deps.externalMcp().newToken()
    return deps.externalMcp().getState()
  })
}

/**
 * A server's side of a desktop's MCP access (`EXTERNAL_MCP_TOOL_CHANNEL`): one
 * tool on this server's own projects, in the mode the desktop's Settings give.
 */
export function registerForwardedMcpHandler(
  ipc: IpcRegistrar,
  deps: { answer(tool: string, args: Record<string, unknown>, mode: ExternalMcpMode): Promise<unknown> }
): void {
  ipc.handle(
    EXTERNAL_MCP_TOOL_CHANNEL,
    [v.string({ nonEmpty: true, max: 64 }), v.record(v.unknown), v.literal(...EXTERNAL_MCP_MODES)],
    (_event, tool, args, mode) => deps.answer(tool, args, mode)
  )
}
