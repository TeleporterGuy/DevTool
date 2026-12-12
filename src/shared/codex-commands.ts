/**
 * The Codex chat's own `/` commands, after Codex's terminal UI. Main runs the
 * ones that are text (`/compact`, `/goal …`, `/auto`, `/fork`, `/review …`) when
 * the message is sent, so a phone gets them through a plain `chat.send`; the
 * desktop composer opens its own dialogs for `/skills` and `/import`.
 */
import type { ChatCommand } from './claude-chat'

export const CODEX_CHAT_COMMANDS: readonly ChatCommand[] = [
  { name: 'compact', description: 'Summarize the conversation to free up context' },
  { name: 'fork', description: 'Fork this conversation into a new task' },
  { name: 'goal', description: 'Set, show or clear the goal Codex works toward', argumentHint: '[objective|clear|pause|resume]' },
  { name: 'auto', description: 'Turn auto-review on or off: a reviewer agent answers approvals for you' },
  { name: 'review', description: 'Review the uncommitted changes, or what you describe', argumentHint: '[instructions]' },
  { name: 'skills', description: 'Pick a skill to mention, or turn skills on and off' },
  { name: 'import', description: 'Import Claude Code settings, skills, plugins and sessions into Codex' }
]

/** Commands that open a desktop dialog: a phone lists them disabled. */
export const CODEX_DESKTOP_ONLY_COMMANDS = new Set(['skills', 'import'])

export type CodexCommand =
  | { name: 'compact' }
  | { name: 'fork' }
  | { name: 'goal'; action: 'show' | 'clear' | 'pause' | 'resume' }
  | { name: 'goal'; action: 'set'; objective: string }
  | { name: 'auto' }
  | { name: 'review'; instructions?: string }
  | { name: 'skills' }
  | { name: 'import' }

/** The command `text` is (`/name args`), or null for an ordinary message. */
export function parseCodexCommand(text: string): CodexCommand | null {
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return null
  const name = match[1].toLowerCase()
  const rest = (match[2] ?? '').trim()
  switch (name) {
    case 'compact':
    case 'fork':
    case 'auto':
    case 'skills':
    case 'import':
      return { name }
    case 'review':
      return rest ? { name, instructions: rest } : { name }
    case 'goal': {
      if (!rest) return { name, action: 'show' }
      const word = rest.toLowerCase()
      if (word === 'clear' || word === 'pause' || word === 'resume') return { name, action: word }
      return { name, action: 'set', objective: rest }
    }
    default:
      return null
  }
}

/**
 * The command sets Codex working (a turn starts), so sending it may leave the
 * chat like a message does; the others answer in the chat itself.
 */
export function codexCommandStartsWork(command: CodexCommand): boolean {
  if (command.name === 'compact' || command.name === 'review') return true
  return command.name === 'goal' && (command.action === 'set' || command.action === 'resume')
}

export type CodexGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete'

/** A thread's goal (`ThreadGoal`), as the chat shows it. */
export interface ChatGoal {
  objective: string
  status: CodexGoalStatus
  tokenBudget?: number
  tokensUsed: number
  timeUsedSeconds: number
}

const GOAL_STATUSES: readonly CodexGoalStatus[] = ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']

/** Codex's `ThreadGoal`, or undefined when it isn't one. */
export function codexGoal(raw: unknown): ChatGoal | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const g = raw as Record<string, unknown>
  if (typeof g.objective !== 'string') return undefined
  const status = GOAL_STATUSES.includes(g.status as CodexGoalStatus) ? g.status as CodexGoalStatus : 'active'
  return {
    objective: g.objective,
    status,
    ...(typeof g.tokenBudget === 'number' ? { tokenBudget: g.tokenBudget } : {}),
    tokensUsed: typeof g.tokensUsed === 'number' ? g.tokensUsed : 0,
    timeUsedSeconds: typeof g.timeUsedSeconds === 'number' ? g.timeUsedSeconds : 0
  }
}

export const GOAL_STATUS_LABEL: Record<CodexGoalStatus, string> = {
  active: 'Working on it',
  paused: 'Paused',
  blocked: 'Blocked',
  usageLimited: 'Stopped: usage limit',
  budgetLimited: 'Stopped: token budget used',
  complete: 'Done'
}

function compactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** "12k tokens · 3m", or "12k / 50k tokens · 3m" with a budget; '' before any work. */
export function goalProgress(goal: ChatGoal): string {
  const parts: string[] = []
  if (goal.tokenBudget) parts.push(`${compactNumber(goal.tokensUsed)} / ${compactNumber(goal.tokenBudget)} tokens`)
  else if (goal.tokensUsed > 0) parts.push(`${compactNumber(goal.tokensUsed)} tokens`)
  if (goal.timeUsedSeconds > 0) parts.push(duration(goal.timeUsedSeconds))
  return parts.join(' · ')
}

/** The goal as one line of the timeline (what `/goal` shows, and the phone sees). */
export function goalNotice(goal: ChatGoal | null | undefined): string {
  if (!goal) return 'No goal set. /goal <objective> sets one.'
  const progress = goalProgress(goal)
  return `Goal (${GOAL_STATUS_LABEL[goal.status].toLowerCase()}${progress ? `, ${progress}` : ''}): ${goal.objective}`
}

/** A Codex skill, as `skills/list` reports it. */
export interface CodexSkill {
  name: string
  description: string
  /** The interface's display name, when it has one. */
  displayName?: string
  path: string
  scope: string
  enabled: boolean
}

/** `skills/list`'s entries, deduplicated by name, enabled first then by name. */
export function codexSkills(data: unknown): CodexSkill[] {
  const seen = new Map<string, CodexSkill>()
  for (const entry of Array.isArray(data) ? data : []) {
    const skills = (entry as { skills?: unknown })?.skills
    for (const raw of Array.isArray(skills) ? skills : []) {
      const s = raw as Record<string, unknown>
      if (typeof s?.name !== 'string' || typeof s.path !== 'string' || seen.has(s.name)) continue
      const ui = s.interface as Record<string, unknown> | undefined
      const short = typeof ui?.shortDescription === 'string' ? ui.shortDescription : typeof s.shortDescription === 'string' ? s.shortDescription : undefined
      seen.set(s.name, {
        name: s.name,
        description: short ?? (typeof s.description === 'string' ? s.description : ''),
        ...(typeof ui?.displayName === 'string' ? { displayName: ui.displayName } : {}),
        path: s.path,
        scope: typeof s.scope === 'string' ? s.scope : 'user',
        enabled: s.enabled !== false
      })
    }
  }
  return [...seen.values()].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))
}

/** How a message mentions a skill, as Codex's own composer writes it. */
export function skillMention(name: string): string {
  return `$${name}`
}

/** The enabled skills `text` mentions (`$name` as a whole word), in list order. */
export function mentionedSkills(text: string, skills: readonly CodexSkill[]): CodexSkill[] {
  if (!text.includes('$')) return []
  return skills.filter((skill) => {
    if (!skill.enabled) return false
    const escaped = skill.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^\\w$])\\$${escaped}(?![\\w:-])`).test(text)
  })
}

/** One thing `externalAgentConfig/detect` found to import, as the dialog lists it. */
export interface CodexImportItem {
  /** Its index in the detect result: what the import names it by. */
  index: number
  itemType: string
  description: string
  /** Repo-scoped: the folder; home-scoped otherwise. */
  cwd?: string
  /** What's in it ("7 skills"), when the details say. */
  detail?: string
}

const IMPORT_TYPE_LABEL: Record<string, string> = {
  AGENTS_MD: 'Instructions (CLAUDE.md)',
  CONFIG: 'Settings',
  SKILLS: 'Skills',
  PLUGINS: 'Plugins',
  MCP_SERVER_CONFIG: 'MCP servers',
  SUBAGENTS: 'Subagents',
  HOOKS: 'Hooks',
  COMMANDS: 'Commands',
  MEMORY: 'Memory',
  SESSIONS: 'Sessions'
}

export function importTypeLabel(itemType: string): string {
  return IMPORT_TYPE_LABEL[itemType] ?? itemType
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** What a detected item holds, from its details' lists. */
function importDetail(details: unknown): string | undefined {
  if (!details || typeof details !== 'object') return undefined
  const d = details as Record<string, unknown>
  const len = (key: string): number => (Array.isArray(d[key]) ? (d[key] as unknown[]).length : 0)
  const plugins = Array.isArray(d.plugins)
    ? (d.plugins as Record<string, unknown>[]).reduce((sum, p) => sum + (Array.isArray(p?.pluginNames) ? p.pluginNames.length : 0), 0)
    : 0
  const parts = [
    plugins ? plural(plugins, 'plugin') : '',
    len('skills') ? plural(len('skills'), 'skill') : '',
    len('sessions') ? plural(len('sessions'), 'session') : '',
    len('mcpServers') ? plural(len('mcpServers'), 'MCP server') : '',
    len('hooks') ? plural(len('hooks'), 'hook') : '',
    len('subagents') ? plural(len('subagents'), 'subagent') : '',
    len('commands') ? plural(len('commands'), 'command') : '',
    len('memory') ? plural(len('memory'), 'memory file') : ''
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : undefined
}

/** `externalAgentConfig/detect`'s items, for the dialog. */
export function codexImportItems(items: unknown): CodexImportItem[] {
  if (!Array.isArray(items)) return []
  return items.flatMap((raw, index): CodexImportItem[] => {
    const item = raw as Record<string, unknown>
    if (typeof item?.itemType !== 'string') return []
    const detail = importDetail(item.details)
    return [{
      index,
      itemType: item.itemType,
      description: typeof item.description === 'string' ? item.description : importTypeLabel(item.itemType),
      ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
      ...(detail ? { detail } : {})
    }]
  })
}

export interface CodexImportOutcome {
  /** Per item type: how many went in, and the failures' messages. */
  types: { itemType: string; imported: number; failures: string[] }[]
}

/** `externalAgentConfig/import/completed`'s results. */
export function codexImportOutcome(itemTypeResults: unknown): CodexImportOutcome {
  const types = (Array.isArray(itemTypeResults) ? itemTypeResults : []).flatMap((raw) => {
    const r = raw as Record<string, unknown>
    if (typeof r?.itemType !== 'string') return []
    const failures = (Array.isArray(r.failures) ? r.failures : [])
      .map((f) => (f as Record<string, unknown>)?.message)
      .filter((m): m is string => typeof m === 'string')
    return [{ itemType: r.itemType, imported: Array.isArray(r.successes) ? r.successes.length : 0, failures }]
  })
  return { types }
}

/** One line for the timeline: "Imported into Codex: Skills (7), Plugins (6). Failed: …". */
export function importSummary(outcome: CodexImportOutcome): string {
  const ok = outcome.types.filter((t) => t.imported > 0).map((t) => `${importTypeLabel(t.itemType)} (${t.imported})`)
  const failed = outcome.types.flatMap((t) => t.failures.map((f) => `${importTypeLabel(t.itemType)}: ${f}`))
  const head = ok.length > 0 ? `Imported into Codex: ${ok.join(', ')}.` : 'Nothing was imported into Codex.'
  return failed.length > 0 ? `${head} Failed: ${failed.slice(0, 5).join('; ')}${failed.length > 5 ? ` (+${failed.length - 5} more)` : ''}` : head
}

/** What the desktop asks of a running Codex chat outside a message (`chat-codex`). */
export type CodexChatOp =
  | { op: 'skills' }
  | { op: 'skill-enable'; path: string; enabled: boolean }
  | { op: 'import-detect' }
  | { op: 'import'; indexes: number[] }

export type CodexChatOpResult =
  | { op: 'skills'; skills: CodexSkill[] }
  | { op: 'skill-enable' }
  | { op: 'import-detect'; items: CodexImportItem[] }
  | { op: 'import'; outcome: CodexImportOutcome; summary: string }
