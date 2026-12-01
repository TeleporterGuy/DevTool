import {
  isGroupChosen, MOVE_FILE_CAP_BYTES,
  type MoveChoices, type MoveFileGroup, type MoveProbe, type MoveRollback, type MoveScan, type MoveSessionKind, type ProjectMoveView
} from '../../../shared/host-move'

/**
 * The words of Move to… (plan 2026-11-26): the dialog's preview line, the
 * skipped groups, and how a move reads over its project in the Inbox and on
 * the Project map. Pure, so tests read them without a window.
 */

/** "1.2 MB", "480 MB", "12 KB", "0 B". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  const shown = unit === 0 ? String(Math.round(value)) : value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value))
  return `${shown} ${units[unit]}`
}

/** Ends with a full stop unless it already ends a sentence. */
function sentence(text: string): string {
  const t = text.trim()
  return /[.!?…]$/.test(t) ? t : `${t}.`
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** Every file group of the scan, main folder first. */
export function scanGroups(scan: MoveScan): MoveFileGroup[] {
  return scan.repos.flatMap(repo => repo.groups)
}

/** Uncommitted files over the main folder and its worktrees. */
export function uncommittedCount(scan: MoveScan): number {
  return scan.repos.reduce((n, repo) => n + new Set([...repo.staged, ...repo.unstaged].map(c => c.path)).size, 0)
}

export function unpushedCount(scan: MoveScan): number {
  return scan.unpushedCommits ?? scan.branches.reduce((n, branch) => n + branch.unpushed, 0)
}

/**
 * About how much travels with these choices: the scan's estimate (default
 * ticks, delta bundle) with the ticked-back and unticked groups swapped, and
 * the whole repository on top when it is sent.
 */
export function estimatedBytes(scan: MoveScan, choices: MoveChoices): number {
  let bytes = scan.deltaBytes
  for (const group of scanGroups(scan)) {
    const byDefault = !group.skipped
    const chosen = isGroupChosen(group, choices)
    if (byDefault && !chosen) bytes -= group.bytes
    if (!byDefault && chosen) bytes += group.bytes
  }
  // Without a remote the estimate holds the whole repository already.
  if (choices.fullBundle && scan.cloneRemote) bytes += scan.fullBundleBytes
  return Math.max(0, bytes)
}

/** A group's name as the preview lists it: its path, with `/` after a folder of many files. */
export function groupLabel(group: MoveFileGroup): string {
  if (group.skipped === 'denylist' && group.places) {
    // A pattern every match shares: `node_modules/ ×14`, `*.log ×135`.
    const folder = !group.path.startsWith('*') && group.path !== '.DS_Store' && !group.path.endsWith('/')
    return `${group.path}${folder ? '/' : ''}${group.places > 1 ? ` ×${group.places}` : ''}`
  }
  return group.files > 1 && !group.path.endsWith('/') ? `${group.path}/` : group.path
}

/** "Carrying over: 3 uncommitted files, 2 unpushed commits, .env — 1.2 MB". */
export function carryingSummary(scan: MoveScan, choices: MoveChoices): string {
  const parts: string[] = []
  const uncommitted = uncommittedCount(scan)
  if (uncommitted > 0) parts.push(plural(uncommitted, 'uncommitted file'))
  const unpushed = unpushedCount(scan)
  if (choices.fullBundle) parts.push('the whole repository')
  else if (unpushed > 0) parts.push(plural(unpushed, 'unpushed commit'))
  const chosen = scanGroups(scan).filter(group => isGroupChosen(group, choices))
  const named = chosen.slice(0, 3).map(groupLabel)
  if (chosen.length > 3) named.push(`${chosen.length - 3} more`)
  parts.push(...named)
  if (scan.sessions.length > 0) parts.push(plural(scan.sessions.length, 'agent chat'))
  const size = formatBytes(estimatedBytes(scan, choices))
  if (parts.length === 0) return `Carrying over: the project as its git remote has it — ${size}`
  return `Carrying over: ${parts.join(', ')} — ${size}`
}

/**
 * One line for everything left behind: "Skipped node_modules/ ×14, *.log ×135
 * and 2 more (1.2 GB) — rebuild on Lab". Null when nothing is.
 */
export function skippedText(groups: MoveFileGroup[], targetName: string): string | null {
  if (groups.length === 0) return null
  const sorted = [...groups].sort((a, b) => b.bytes - a.bytes)
  const named = sorted.slice(0, 3).map(groupLabel)
  const what = `${named.join(', ')}${sorted.length > 3 ? ` and ${sorted.length - 3} more` : ''}`
  const bytes = formatBytes(groups.reduce((n, g) => n + g.bytes, 0))
  if (groups.every(g => g.skipped === 'too-large')) return `Skipped ${what} (${bytes}) — bigger than ${formatBytes(MOVE_FILE_CAP_BYTES)}`
  return `Skipped ${what} (${bytes}) — rebuild on ${targetName}`
}

const AGENT_NAMES: Record<MoveSessionKind, string> = { claude: 'Claude', codex: 'Codex', pi: 'Pi' }

/** Agents the project's chats use that the target doesn't have: their chats wait there until installed. */
export function missingAgentsNote(scan: MoveScan, probe: MoveProbe, targetName: string): string | null {
  const used = [...new Set(scan.sessions.map(session => session.kind))]
  const missing = used.filter(kind => probe.agents[kind] === false).map(kind => AGENT_NAMES[kind])
  if (missing.length === 0) return null
  const names = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`
  return `${targetName} has no ${names} yet. Those chats come along and continue once it is installed there.`
}

/** What a failed or cancelled move left behind, in words. */
export function rollbackText(rollback: MoveRollback, view: Pick<ProjectMoveView, 'fromName' | 'toName'>, rollbackError?: string): string | null {
  switch (rollback) {
    case 'none': return null
    case 'done': return `Nothing changed: the project stays on ${view.fromName}.`
    case 'pending': return `The half-made copy on ${view.toName} goes once it is back online. The project stays on ${view.fromName}.`
    case 'failed': return `Undoing it did not finish${rollbackError ? `: ${rollbackError}` : '.'}`
  }
}

export type MoveTone = 'busy' | 'paused' | 'failed' | 'done'

/** One move as a line over its project: what it does now, and the tone of its dot. */
export interface MoveStatus {
  title: string
  /** A second, quieter line. */
  detail?: string
  tone: MoveTone
  /** 0–1 while sending or setting up. */
  fraction?: number
}

export function moveStatus(view: ProjectMoveView): MoveStatus {
  const to = view.toName
  const fraction = view.progress && view.progress.total > 0 ? Math.min(1, view.progress.done / view.progress.total) : undefined
  switch (view.state) {
    case 'waiting': {
      const n = view.working.length
      if (view.forced || n === 0) return { title: `Moving to ${to} — stopping its tabs…`, tone: 'busy' }
      return {
        title: `Moving to ${to} — waiting for ${plural(n, 'task')}`,
        detail: `${view.working.map(task => task.name).join(', ')} ${n === 1 ? 'finishes its' : 'finish their'} turn first.`,
        tone: 'busy'
      }
    }
    case 'packing': return { title: `Moving to ${to} — packing it up…`, tone: 'busy' }
    case 'sending': {
      const pct = fraction !== undefined ? `${Math.floor(fraction * 100)}%` : '…'
      return {
        title: `Moving to ${to} — sending ${pct}`,
        ...(view.progress ? { detail: `${formatBytes(view.progress.done)} of ${formatBytes(view.progress.total)}` } : {}),
        tone: 'busy',
        ...(fraction !== undefined ? { fraction } : {})
      }
    }
    case 'applying': return {
      title: `Setting up on ${to}…`,
      detail: 'This runs on its own: this Mac can sleep now.',
      tone: 'busy',
      ...(fraction !== undefined ? { fraction } : {})
    }
    case 'switching': return { title: `Moving to ${to} — switching over…`, tone: 'busy' }
    case 'paused': return {
      title: `Move to ${to} paused`,
      detail: [view.pausedReason && sentence(view.pausedReason), 'Its tabs stay stopped until you resume or cancel.'].filter(Boolean).join(' '),
      tone: 'paused'
    }
    case 'failed': {
      const undo = view.error ? rollbackText(view.error.rollback, view, view.error.rollbackError) : null
      return { title: `Move to ${to} failed`, detail: [view.error?.message && sentence(view.error.message), undo].filter(Boolean).join(' '), tone: 'failed' }
    }
    case 'cancelled': {
      const undo = view.error ? rollbackText(view.error.rollback, view, view.error.rollbackError) : null
      return { title: `Move to ${to} cancelled`, ...(undo ? { detail: undo } : {}), tone: 'failed' }
    }
    case 'done': return {
      title: `Moved to ${to}`,
      detail: view.ssh ? 'Its terminals and agents restart there.' : `Its tabs restart there; agents pick up their chats.${view.leftover ? ` The old folder stays on ${view.fromName} until you delete it.` : ''}`,
      tone: 'done'
    }
  }
}

/** Running tasks the dialog warns about: "2 tasks are working — the move waits for them to finish their turn". */
export function workingNote(n: number): string | null {
  if (n <= 0) return null
  return `${plural(n, 'task')} ${n === 1 ? 'is' : 'are'} working — the move waits for ${n === 1 ? 'it' : 'them'} to finish ${n === 1 ? 'its' : 'their'} turn.`
}
