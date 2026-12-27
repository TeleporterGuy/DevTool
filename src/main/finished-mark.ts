import { isHarnessPrompt } from '../shared/agent-activity'
import { mapTaskInProject, projectTasks, taskTabs } from '../shared/streams'
import type { Project, ProjectsData, Tab, Task } from '../shared/types'

/**
 * Takes a task's Finished mark (`Task.finished`, MCP `mark_done`) back once its
 * agent gets more to do: the agent marks it again when that is done too.
 * Three signals, because no single one covers every agent: a message sent in a
 * chat (mid-turn too), Claude Code's prompt hook in a terminal, and for a Codex
 * terminal, which has no hooks, a new stretch of work.
 */
export class FinishedMarks {
  constructor(private readonly deps: {
    peek(): ProjectsData
    commit(data: ProjectsData): void
    /** When the tab's current status began, and that status. */
    statusOf(tabId: string): string | null
    sinceOf(tabId: string): number | null
  }) {}

  /** A message went to the chat in `tabId`. */
  sent(tabId: string): void {
    this.clear(tabId)
  }

  /** A hook from `tabId`. A prompt DevTool or the agent's own harness wrote (a background task ended) is no new work from you. */
  hook(tabId: string, body: Record<string, unknown>): void {
    if (body.hook_event_name !== 'UserPromptSubmit' || typeof body.prompt !== 'string' || isHarnessPrompt(body.prompt)) return
    this.clear(tabId, tab => tab.type === 'claude')
  }

  /** `tabId`'s status changed. Work that began after the mark is a new turn. */
  statusChanged(tabId: string): void {
    if (this.deps.statusOf(tabId) !== 'working') return
    const since = this.deps.sinceOf(tabId)
    if (since === null) return
    this.clear(tabId, (tab, task) => tab.type === 'codex' && since > task.finished!.at)
  }

  private clear(tabId: string, when: (tab: Tab, task: Task) => boolean = () => true): void {
    const data = this.deps.peek()
    for (const project of data.projects) {
      for (const task of projectTasks(project)) {
        if (!task.finished) continue
        const tab = taskTabs(task).find(t => t.id === tabId)
        if (!tab) continue
        if (when(tab, task)) this.deps.commit({ ...data, projects: data.projects.map(p => (p === project ? withoutFinished(p, task.id) : p)) })
        return
      }
    }
  }
}

function withoutFinished(project: Project, taskId: string): Project {
  return mapTaskInProject(project, taskId, ({ finished: _finished, ...task }) => task)
}
