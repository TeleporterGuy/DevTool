import type { ChatItem } from '../shared/claude-chat'
import type { AgentActivity } from '../shared/agent-activity'
import type { AiTabType, Project, ProjectsData, Tab, Task } from '../shared/types'
import { agentOfTab } from '../shared/types'
import { statusTabs } from '../shared/inbox-state'
import { findTaskInProject, taskDirectory, taskTabs } from '../shared/streams'
import { settleAutoTitle, type TaskTitlesResult } from '../shared/task-name'

/** One side's words in a conversation: what naming a task needs of it. */
export interface Said {
  who: 'user' | 'agent'
  text: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Notes the CLI or DevTool put in as the user (`<task-notification>`, `<system-reminder>`…) say nothing about the task. */
function typedText(text: string): string {
  const trimmed = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  return /^<[a-z][\w-]*>/i.test(trimmed) ? '' : trimmed
}

/** What was said in a Claude transcript (`getSessionMessages` entries, oldest first): no tools, no sub-agents. */
export function saidInTranscript(entries: readonly unknown[]): Said[] {
  const said: Said[] = []
  for (const entry of entries) {
    if (!isRecord(entry) || (entry.type !== 'user' && entry.type !== 'assistant')) continue
    if (entry.isSidechain === true || entry.isMeta === true || (entry.parent_tool_use_id !== undefined && entry.parent_tool_use_id !== null)) continue
    const content = isRecord(entry.message) ? entry.message.content : null
    const parts = typeof content === 'string'
      ? [content]
      : Array.isArray(content) ? content.flatMap(block => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])) : []
    const text = parts.map(part => (entry.type === 'user' ? typedText(part) : part.trim())).filter(Boolean).join('\n')
    if (text) said.push({ who: entry.type === 'user' ? 'user' : 'agent', text })
  }
  return said
}

/** The same from a chat tab's live timeline (any agent's). */
export function saidInChat(items: readonly ChatItem[]): Said[] {
  return items.flatMap((item): Said[] => {
    if (item.kind !== 'user' && item.kind !== 'text') return []
    const text = item.kind === 'user' ? typedText(item.text) : item.text.trim()
    return text ? [{ who: item.kind === 'user' ? 'user' : 'agent', text }] : []
  })
}

const FIRST_MAX = 2000
const EACH_MAX = 700
const TOTAL_MAX = 9000

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`)

/**
 * The conversation cut to what names it: the first request in full-ish, then as
 * many of the newest messages as fit, each cut short. Empty when nothing was said.
 */
export function conversationDigest(said: readonly Said[]): string {
  if (said.length === 0) return ''
  const line = (message: Said, max: number): string => `${message.who === 'user' ? 'User' : 'Agent'}: ${cut(message.text, max)}`
  const first = line(said[0], FIRST_MAX)
  const newest: string[] = []
  let left = TOTAL_MAX - first.length
  let i = said.length - 1
  for (; i > 0; i--) {
    const next = line(said[i], EACH_MAX)
    if (next.length > left) break
    left -= next.length
    newest.unshift(next)
  }
  return [first, ...(i > 0 ? ['[…]'] : []), ...newest].join('\n\n')
}

export interface TaskTitlesDeps {
  peek: () => ProjectsData
  commit: (data: ProjectsData) => void
  /** A chat tab's live timeline; null when it has no runtime. */
  chatItems: (tabId: string) => readonly ChatItem[] | null
  /** A Claude session's transcript entries, read where the session ran. */
  transcript: (sessionId: string, dir: string) => Promise<unknown[]>
  activityOf: (tabId: string) => AgentActivity | null | undefined
  /** Secrets the agent repeated never leave for the namer. */
  redact: (text: string) => string
  suggest: (current: string, conversation: string, agent: AiTabType | null) => Promise<string[]>
  improve: (current: string, conversation: string, agent: AiTabType | null) => Promise<string | null>
  log: (message: string) => void
}

/**
 * Task titles from what the task turned out to be about: the "New title" choices,
 * and one quiet retitle after the agent's first answer, only while the task
 * still has the title DevTool gave it (`Task.autoTitle`).
 */
export class TaskTitles {
  private readonly improving = new Set<string>()

  constructor(private readonly deps: TaskTitlesDeps) {}

  async choices(projectId: string, taskId: string): Promise<TaskTitlesResult> {
    const project = this.deps.peek().projects.find(p => p.id === projectId)
    const task = findTaskInProject(project, taskId)
    if (!project || !task) return { ok: false, error: 'The task is gone' }
    const conversation = await this.conversation(project, task)
    if (!conversation) return { ok: false, error: 'Nothing was said in this task yet' }
    const titles = await this.deps.suggest(task.name, conversation.text, conversation.agent)
    return titles.length > 0 ? { ok: true, titles } : { ok: false, error: 'Could not generate a different title' }
  }

  /** An agent's turn ended in `tabId`. Failing leaves the mark, so the next answer tries again. */
  async turnEnded(tabId: string): Promise<void> {
    const found = this.findAutoTitled(tabId)
    if (!found || this.improving.has(found.task.id)) return
    const { project, task } = found
    this.improving.add(task.id)
    try {
      // A turn that failed or was stopped said nothing to go by: the next one tries.
      const conversation = await this.conversation(project, task, true)
      if (!conversation) return
      const title = await this.deps.improve(task.name, conversation.text, conversation.agent)
      if (!title) return
      const data = this.deps.peek()
      const next = settleAutoTitle(data, task.id, title)
      if (next !== data) this.deps.commit(next)
    } catch (err) {
      this.deps.log(`taskTitle failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.improving.delete(task.id)
    }
  }

  private findAutoTitled(tabId: string): { project: Project; task: Task } | null {
    for (const project of this.deps.peek().projects) {
      for (const stream of project.streams ?? []) {
        for (const task of stream.tasks) {
          if (task.autoTitle !== undefined && task.autoTitle === task.name && statusTabs(task).some(tab => tab.id === tabId)) return { project, task }
        }
      }
    }
    return null
  }

  private async conversation(project: Project, task: Task, answered = false): Promise<{ text: string; agent: AiTabType | null } | null> {
    const tabs = taskTabs(task).filter(tab => agentOfTab(tab.type) !== null)
    // The task's main agent first; a second one only when that said nothing.
    const ordered = [...tabs.filter(tab => tab.id === task.mainTabId), ...tabs.filter(tab => tab.id !== task.mainTabId)]
    for (const tab of ordered) {
      const said = await this.said(project, task, tab)
      if (answered ? said.some(message => message.who === 'agent') : said.length > 0) return { text: this.digest(said), agent: agentOfTab(tab.type) }
    }
    // A task whose agent isn't running and whose session can't be read here: its last answer beats nothing.
    const preview = task.inbox?.preview
    return preview ? { text: this.digest([{ who: 'agent', text: preview }]), agent: null } : null
  }

  /** Masked before it is cut: half a secret at a cut would no longer be recognised. */
  private digest(said: readonly Said[]): string {
    return conversationDigest(said.map(message => ({ ...message, text: this.deps.redact(message.text) })))
  }

  private async said(project: Project, task: Task, tab: Tab): Promise<Said[]> {
    const live = saidInChat(this.deps.chatItems(tab.id) ?? [])
    if (live.length > 0) return live
    if (agentOfTab(tab.type) === 'claude' && tab.sessionId && !project.ssh) {
      const read = saidInTranscript(await this.deps.transcript(tab.sessionId, taskDirectory(project, task)).catch(() => []))
      if (read.length > 0) return read
    }
    const activity = this.deps.activityOf(tab.id)
    const answer = activity?.lastAnswer ?? activity?.lastMessage
    return [
      ...(activity?.lastPrompt ? [{ who: 'user' as const, text: activity.lastPrompt }] : []),
      ...(answer ? [{ who: 'agent' as const, text: answer }] : [])
    ]
  }
}
