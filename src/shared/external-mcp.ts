/**
 * Settings → MCP access: DevTool's MCP server for other apps on this computer
 * (Stem, Claude Desktop, any MCP client), as opposed to the one its own agents
 * get on the hook server. Its caller is the user, through that app: it lists
 * and starts tasks in every project on this machine, not one task's project.
 * Off by default; on, it listens on 127.0.0.1 only and takes one bearer token.
 */

/** The permission mode tasks it starts run in (Claude's terms; Codex gets its closest preset). */
export type ExternalMcpMode = 'default' | 'acceptEdits' | 'auto'

export const EXTERNAL_MCP_MODES: readonly ExternalMcpMode[] = ['default', 'acceptEdits', 'auto']

export const DEFAULT_EXTERNAL_MCP_PORT = 47821
export const DEFAULT_EXTERNAL_MCP_MODE: ExternalMcpMode = 'auto'

/** Ports a user may pick: unprivileged ones. */
export const MIN_EXTERNAL_MCP_PORT = 1024
export const MAX_EXTERNAL_MCP_PORT = 65535

export const EXTERNAL_MCP_PATH = '/mcp'

export interface ExternalMcpState {
  enabled: boolean
  port: number
  mode: ExternalMcpMode
  /** Where a client connects: `http://127.0.0.1:<port>/mcp`. */
  url: string
  /** The bearer token clients send; null until it is first turned on. */
  token: string | null
  /** `listening` while it serves; `error` when the port couldn't be opened (`error` says why). */
  status: 'off' | 'listening' | 'error'
  error?: string
}

export function externalMcpUrl(port: number): string {
  return `http://127.0.0.1:${port}${EXTERNAL_MCP_PATH}`
}

export function validExternalMcpPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= MIN_EXTERNAL_MCP_PORT && port <= MAX_EXTERNAL_MCP_PORT
}

/**
 * A desktop's MCP access reaches its DevTool servers' projects too: it runs the
 * tool on the server that owns the project or task, over the host link, on this
 * channel (`[tool, args, mode]`, answered `{ ok, result }` or `{ ok: false, error }`).
 * A server lists `EXTERNAL_MCP_HOST_FEATURE` in its hello when it answers it.
 */
export const EXTERNAL_MCP_TOOL_CHANNEL = 'external-mcp-tool'
export const EXTERNAL_MCP_HOST_FEATURE = 'mcp.tasks'
