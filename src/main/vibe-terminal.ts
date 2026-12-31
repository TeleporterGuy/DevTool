import fs from 'fs'
import os from 'os'
import path from 'path'
import { MCP_SERVER_NAME } from './devtool-mcp'

/**
 * What a Mistral Vibe terminal tab needs from main: which session it opens, the
 * settings it starts with, and the status it reports. Vibe takes no hooks per
 * launch (only `hooks.toml` files), but it can write its state into its own
 * output, which main sees whether or not a window shows the tab.
 */

/** Where Vibe keeps a saved session (`session_logging` at its default place). */
export function vibeSessionDir(sessionId: string, env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  return path.join(env.VIBE_HOME || path.join(homeDir, '.vibe'), 'logs', 'session', 'unified', sessionId)
}

/** Splits `--session-id <id>`, DevTool's "open this one, or start it", from the rest. */
function takeSessionId(args: readonly string[]): { id: string | null; rest: string[] } {
  const at = args.indexOf('--session-id')
  const id = at >= 0 ? args[at + 1] : undefined
  if (!id) return { id: null, rest: [...args] }
  return { id, rest: [...args.slice(0, at), ...args.slice(at + 2)] }
}

/** Vibe refuses `--session-id` for a session it has saved, and `--resume` for one it hasn't. */
export function vibeSessionArgs(args: readonly string[], exists: (sessionId: string) => boolean = (id) => fs.existsSync(vibeSessionDir(id))): string[] {
  const { id, rest } = takeSessionId(args)
  if (!id) return rest
  return [exists(id) ? '--resume' : '--session-id', id, ...rest]
}

const REMOTE_SCRIPT = 'id=$1; shift; if [ -d "${VIBE_HOME:-$HOME/.vibe}/logs/session/unified/$id" ]; then exec vibe --resume "$id" "$@"; else exec vibe --session-id "$id" "$@"; fi'

/** The same on an SSH host, which has to look for itself. */
export function vibeRemoteCommand(args: readonly string[]): { command: string; args: string[] } {
  const { id, rest } = takeSessionId(args)
  if (!id) return { command: 'vibe', args: rest }
  return { command: 'sh', args: ['-c', REMOTE_SCRIPT, 'vibe', id, ...rest] }
}

/** Folders from `cwd` up to its filesystem root, the home folder and what is above it left out. */
function projectFolders(cwd: string, homeDir: string): string[] {
  const folders: string[] = []
  for (let dir = path.resolve(cwd); dir !== homeDir && dir !== path.dirname(dir); dir = path.dirname(dir)) folders.push(dir)
  return folders
}

/**
 * Whether a terminal may start with `--trust` (this launch only), so Vibe reads
 * the project's AGENTS.md without its trust question: the chat's rule
 * (`acpAutoTrustDecision`). Not with a `.vibe/` or `.agents/` anywhere above,
 * which can run commands, and not in a folder the user declined.
 */
export function vibeTrustsAlone(cwd: string, env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): boolean {
  const folders = projectFolders(cwd, homeDir)
  if (!folders.some((dir) => fs.existsSync(path.join(dir, 'AGENTS.md')))) return false
  if (folders.some((dir) => fs.existsSync(path.join(dir, '.vibe')) || fs.existsSync(path.join(dir, '.agents')))) return false
  try {
    const saved = fs.readFileSync(path.join(env.VIBE_HOME || path.join(homeDir, '.vibe'), 'trusted_folders.toml'), 'utf8')
    const declined = /^untrusted\s*=\s*\[([^\]]*)\]/m.exec(saved)?.[1] ?? ''
    // Vibe saves real paths (macOS: /private/tmp for /tmp).
    const real = projectFolders(fs.realpathSync(cwd), homeDir)
    return ![...folders, ...real].some((dir) => declined.includes(JSON.stringify(dir)) || declined.includes(`'${dir}'`))
  } catch {
    // No trust file yet: nothing was declined.
    return true
  }
}

/** Makes Vibe write its state as OSC 7501 (its `experimental_enable_tab_status` setting). */
export const VIBE_STATUS_ENV: Readonly<Record<string, string>> = { VIBE_EXPERIMENTAL_ENABLE_TAB_STATUS: 'true' }

/**
 * DevTool's MCP server for a Vibe terminal. It has no flag for one; servers from
 * the environment are added to the user's own (Vibe merges them by name).
 */
export function vibeMcpEnv(endpoint: { url: string; headers: Record<string, string> }, toolTimeoutSec: number, inherited: string | undefined): Record<string, string> {
  let others: unknown[] = []
  try {
    const parsed: unknown = inherited ? JSON.parse(inherited) : []
    if (Array.isArray(parsed)) others = parsed.filter((s) => (s as { name?: unknown } | null)?.name !== MCP_SERVER_NAME)
  } catch { /* Vibe would ignore it too */ }
  const ours = { name: MCP_SERVER_NAME, transport: 'streamable-http', url: endpoint.url, headers: endpoint.headers, tool_timeout_sec: toolTimeoutSec }
  return { VIBE_MCP_SERVERS: JSON.stringify([...others, ours]) }
}

/** A state change as the hook event it stands for. */
export interface VibeReport {
  endpoint: 'working' | 'stopped' | 'notification' | 'activity'
  body: Record<string, unknown>
}

// `ESC ] 7501 ; state=<name>[:kind=<kind>]:app=vibe[:msg=<base64>] ST`
const REPORT_START = '\x1b]7501;'
// eslint-disable-next-line no-control-regex
const REPORT_RE = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g
/** A report's message is capped at 2 KB; anything longer without an end is not one. */
const CARRY_MAX = 8192

/** Reads Vibe's state out of a tab's output. One per process. */
export class VibeStatusReader {
  private carry = ''
  private state = 'idle'

  push(chunk: string): VibeReport[] {
    const text = this.carry + chunk
    const reports: VibeReport[] = []
    let end = 0
    for (const match of text.matchAll(REPORT_RE)) {
      end = match.index + match[0].length
      const report = this.read(match[1])
      if (report) reports.push(report)
    }
    this.carry = unfinished(text.slice(end))
    return reports
  }

  private read(payload: string): VibeReport | null {
    const fields = new Map(payload.split(':').map((part) => {
      const eq = part.indexOf('=')
      return eq < 0 ? [part, ''] as const : [part.slice(0, eq), part.slice(eq + 1)] as const
    }))
    const next = fields.get('state')
    if (!next) return null
    const before = this.state
    this.state = next
    const message = fields.get('msg') ? Buffer.from(fields.get('msg') ?? '', 'base64').toString('utf8').trim() : ''
    const wasBusy = before === 'working' || before === 'blocked'
    switch (next) {
      case 'working':
        // The same state again only carries a new title.
        if (before === 'working') return null
        // Answered: `working` lifts the attention, the event the wait behind it.
        if (before === 'blocked') return { endpoint: 'working', body: { hook_event_name: 'PostToolUse' } }
        return { endpoint: 'working', body: { hook_event_name: 'UserPromptSubmit' } }
      case 'blocked':
        if (fields.get('kind') === 'question') {
          return { endpoint: 'notification', body: { hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: message || 'Vibe has a question' } }
        }
        return { endpoint: 'activity', body: { hook_event_name: 'PermissionRequest', tool_name: message || 'Vibe', tool_input: {} } }
      case 'error':
        if (before === 'error') return null
        return { endpoint: 'activity', body: { hook_event_name: 'StopFailure', error: 'unknown', error_message: message || 'Vibe stopped on an error' } }
      case 'done':
      case 'idle':
        return wasBusy ? { endpoint: 'stopped', body: { hook_event_name: 'Stop' } } : null
      default:
        return null
    }
  }
}

/** The start of a report whose end is still to come. */
function unfinished(tail: string): string {
  const start = tail.lastIndexOf(REPORT_START)
  if (start >= 0) return tail.length - start > CARRY_MAX || /[\x07]/.test(tail.slice(start)) ? '' : tail.slice(start)
  for (let n = Math.min(REPORT_START.length - 1, tail.length); n > 0; n--) {
    if (REPORT_START.startsWith(tail.slice(-n))) return tail.slice(-n)
  }
  return ''
}
