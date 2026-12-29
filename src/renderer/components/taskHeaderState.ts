import { AI_TAB_META, CHAT_TAB_LABEL, isAgentTabType, isChatTabType } from '../../shared/types'
import type { AiTabType, Tab, TabStatusValue, Task } from '../../shared/types'
import { resolveMainTabId, taskTabs } from '../../shared/streams'
import { finishedMark } from '../../shared/inbox-state'
import { waitingLine } from '../../shared/delegation'
import { formatWaitTime, isSnoozed, isYourTurn, taskStatus, taskStatusSince } from './inbox'

/** The task's agent tab: its main tab when that is an agent, else the first agent tab. */
export function taskAgentTab(task: Task): Tab | undefined {
  const tabs = taskTabs(task)
  const mainTabId = resolveMainTabId(tabs, task.mainTabId)
  return tabs.find(tab => tab.id === mainTabId && isAgentTabType(tab.type)) ?? tabs.find(tab => isAgentTabType(tab.type))
}

/** What the header calls the task's agent: Claude (chat), Claude Code, Codex, Pi; Terminal for a terminal task. */
export function taskAgentLabel(task: Task): string | null {
  const agent = taskAgentTab(task)
  if (agent) return isChatTabType(agent.type) ? CHAT_TAB_LABEL[agent.type] : AI_TAB_META[agent.type as AiTabType]?.label ?? null
  const tabs = taskTabs(task)
  const main = tabs.find(tab => tab.id === resolveMainTabId(tabs, task.mainTabId))
  return main?.type === 'terminal' ? 'Terminal' : null
}

export type TaskChipTone = 'attention' | 'working' | 'turn' | 'finished' | 'quiet'

export interface TaskChip {
  label: string
  tone: TaskChipTone
}

/**
 * The header's status chip, in the Inbox's order: Needs you (with how long it has
 * waited), a stopped landing (Conflicts / Blocked), Working (Fixing conflicts
 * while the agent resolves a landing's), a running landing, then Snoozed,
 * then Finished (its agent said so), then Your turn; nothing for a quiet task.
 */
export function taskStatusChip(
  task: Task,
  allStatuses: Record<string, TabStatusValue>,
  statusSince: Record<string, number>,
  now: number,
  /** Tasks it started that still work while its own agent is quiet (`waitingOnChildren`). */
  waitingOn = 0
): TaskChip | null {
  const status = taskStatus(task, allStatuses)
  if (status === 'attention') {
    const since = taskStatusSince(task, allStatuses, statusSince)
    return { label: since === null ? 'Needs you' : `Needs you · ${formatWaitTime(now - since)}`, tone: 'attention' }
  }
  const landing = task.landing?.state
  if (landing === 'conflict') return { label: 'Conflicts', tone: 'attention' }
  if (landing === 'blocked') return { label: 'Blocked', tone: 'attention' }
  if (landing === 'fixing') return { label: task.landing?.cause === 'blocked' ? 'Clearing the way' : 'Fixing conflicts', tone: 'working' }
  if (status === 'working') return { label: 'Working', tone: 'working' }
  if (landing === 'landing') return { label: task.landing?.intent === 'update' ? 'Updating…' : 'Landing…', tone: 'working' }
  if (waitingOn > 0) return { label: waitingLine(waitingOn), tone: 'working' }
  if (task.draft) return { label: 'Draft', tone: 'quiet' }
  if (task.queued) return { label: 'Queued', tone: 'quiet' }
  if (isSnoozed(task, now)) return { label: 'Snoozed', tone: 'quiet' }
  if (finishedMark(task, status)) return { label: 'Finished', tone: 'finished' }
  if (isYourTurn(task, status)) return { label: 'Your turn', tone: 'turn' }
  return null
}
