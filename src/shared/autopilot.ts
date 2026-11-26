import { loopLine } from './loop'
import { taskTabs } from './streams'
import { isChatTabType, type Project, type Tab, type Task, type TaskAutopilot } from './types'

/**
 * Autopilot (desk redesign decision 7), the parts both processes read: where a
 * task's run puts it in the inbox, and the one line a row says about it. Main's
 * `AutopilotRunner` (src/main/autopilot.ts) moves the run on.
 */

/** Autopilot handed the task back and you haven't written to it since: it sits in Needs you. */
export function autopilotNeedsYou(task: Task): boolean {
  const autopilot = task.autopilot
  if (autopilot?.phase !== 'stopped') return false
  return (autopilot.stoppedAt ?? 0) > (task.lastInteractedAt ?? 0)
}

/** Main is at work on the task with no agent turn to show it (Codex reviewing, landing): it sits in Working. */
export function autopilotBusy(task: Task): boolean {
  const phase = task.autopilot?.phase
  return phase === 'reviewing' || phase === 'judging' || phase === 'landing'
}

/** The tab Autopilot follows: the task's main chat (Claude, Codex or Pi), else its first. */
export function autopilotTab(task: Task): Tab | undefined {
  const chats = taskTabs(task).filter(tab => isChatTabType(tab.type))
  return chats.find(tab => tab.id === task.mainTabId) ?? chats[0]
}

/** Still running: not handed back. */
export function autopilotActive(task: Task): boolean {
  return !!task.autopilot && task.autopilot.phase !== 'stopped'
}

/** The row's line for a run still going, or null (`working` reads as the agent's own line). */
export function autopilotLine(autopilot: TaskAutopilot | undefined): string | null {
  if (autopilot?.loop && autopilot.phase !== 'stopped') return loopLine(autopilot)
  switch (autopilot?.phase) {
    case 'reviewing': return 'Autopilot · Codex reviewing'
    case 'fixing': return 'Autopilot · fixing Codex’s findings'
    case 'landing': return 'Autopilot · landing'
    default: return null
  }
}

/** An archived task Autopilot landed: the Done tab's "autopilot" mark. */
export function autopilotLanded(task: Task): boolean {
  return task.autopilot?.phase === 'landing'
}

/**
 * Where Autopilot runs: a project on this machine. Over SSH and on a DevTool
 * server the agent and the git live elsewhere, and a shell project runs no Claude.
 */
export function autopilotSupported(project: Pick<Project, 'ssh' | 'host' | 'shellCommand'>): boolean {
  return !project.ssh && !project.host && !project.shellCommand
}

/** The task handed back with `reason`. */
export function stoppedAutopilot(autopilot: TaskAutopilot, reason: string, now: number): TaskAutopilot {
  const { base: _base, ...rest } = autopilot
  const stoppedFrom = autopilot.phase === 'stopped' ? autopilot.stoppedFrom : autopilot.phase
  return { ...rest, phase: 'stopped', reason, stoppedAt: now, ...(stoppedFrom ? { stoppedFrom } : {}) }
}

/**
 * A loop handed back while its worker had the turn (the turn failed, an API
 * error, a question, Stop, a restart, a round with no changes): writing to the
 * worker again starts a turn, and the loop goes on from that round. One stopped
 * while judging, or out of rounds, stays yours.
 */
export function loopResumable(autopilot: TaskAutopilot | undefined): boolean {
  const loop = autopilot?.loop
  if (!loop || autopilot.phase !== 'stopped') return false
  if (loop.judging || loop.round < 1 || loop.round > loop.rounds) return false
  // Stopped before DevTool kept the phase: resumable while the round has no score yet.
  if (autopilot.stoppedFrom === undefined) return !loop.history.some(r => r.round === loop.round && r.scores.length > 0)
  return autopilot.stoppedFrom === 'working' || autopilot.stoppedFrom === 'fixing'
}

/** The stopped loop going again, its worker at work. */
export function resumedAutopilot(autopilot: TaskAutopilot): TaskAutopilot {
  const { reason: _reason, stoppedAt: _stoppedAt, stoppedFrom: _stoppedFrom, ...rest } = autopilot
  return { ...rest, phase: 'working' }
}
