import type { ProjectsData, Task } from './types'
import { mapTaskInProject } from './streams'

/** How long a task name taken from a prompt may be: about what the sidebar shows. */
export const TASK_NAME_FROM_PROMPT_MAX = 50

/**
 * A task name from a prompt's first non-empty line, whitespace collapsed, cut with
 * an ellipsis to fit. Shared by the desktop's prompt box and the phone's `task.new`.
 */
export function taskNameFromPrompt(text: string, max = TASK_NAME_FROM_PROMPT_MAX): string {
  const line = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l.length > 0) ?? ''
  if (line.length <= max) return line
  return line.slice(0, max - 1).trimEnd() + '…'
}

/** Keep the first line chosen by the task that delegated the work or proposed the draft. */
export function shouldSuggestTaskName(task: Pick<Task, 'delegatedFrom' | 'proposedBy'>): boolean {
  return !task.delegatedFrom && !task.proposedBy
}

/** Past this a model's title is no better than the prompt's first line, which is cut to the same length. */
export const TASK_TITLE_MAX = TASK_NAME_FROM_PROMPT_MAX

/**
 * A model's reply as a task name: its first line, unquoted, without a "Title:"
 * label or a closing period. Null when nothing usable is left or it runs too long.
 */
export function cleanTaskTitle(raw: string): string | null {
  const line = raw.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l.length > 0) ?? ''
  const title = line
    .replace(/^(?:title|task|name)\s*:\s*/i, '')
    .replace(/^[*_#`"'“”‘’«»\s]+|[*_`"'“”‘’«»\s]+$/g, '')
    .replace(/[.。]+$/, '')
    .trim()
  if (!title || title.length > TASK_TITLE_MAX) return null
  return title
}

/**
 * Rename a task to `name` only while it still has the name it was born with
 * (`from`), so a rename made in the meantime wins. Unchanged data when it doesn't apply.
 */
export function renameTaskIfStill(data: ProjectsData, taskId: string, from: string, name: string): ProjectsData {
  let changed = false
  const projects = data.projects.map((project) =>
    mapTaskInProject(project, taskId, (task) => {
      if (task.name !== from || task.name === name) return task
      changed = true
      // Still DevTool's own title: it may be improved once more after the first answer.
      return { ...task, name, ...(task.autoTitle === from ? { autoTitle: name } : {}) }
    })
  )
  return changed ? { ...data, projects } : data
}

/** Remember that `name` is DevTool's own title for the task, not one a person or an agent chose. */
export function markAutoTitle(data: ProjectsData, taskId: string, name: string): ProjectsData {
  return mapNamedTask(data, taskId, (task) => (task.name === name && task.autoTitle !== name ? { ...task, autoTitle: name } : task))
}

/** The one retitle after the first answer: `title` replaces DevTool's own, and the task is left alone from then on. */
export function settleAutoTitle(data: ProjectsData, taskId: string, title: string): ProjectsData {
  return mapNamedTask(data, taskId, (task) => {
    if (task.autoTitle === undefined) return task
    const { autoTitle, ...rest } = task
    return autoTitle === task.name ? { ...rest, name: title } : rest
  })
}

function mapNamedTask(data: ProjectsData, taskId: string, map: (task: Task) => Task): ProjectsData {
  let changed = false
  const projects = data.projects.map((project) =>
    mapTaskInProject(project, taskId, (task) => {
      const next = map(task)
      if (next !== task) changed = true
      return next
    })
  )
  return changed ? { ...data, projects } : data
}

/** How many titles "New title" offers. */
export const TASK_TITLE_CHOICES = 3

/** A model's reply as titles to pick from: one a line, numbering dropped, no repeats and not the name it has. */
export function parseTaskTitles(raw: string, current: string): string[] {
  const seen = new Set([current.trim().toLowerCase()])
  const titles: string[] = []
  for (const line of raw.split('\n')) {
    const title = cleanTaskTitle(line.replace(/^\s*(?:\d+[.)]|[-•*])\s+/, ''))
    if (!title || seen.has(title.toLowerCase())) continue
    seen.add(title.toLowerCase())
    titles.push(title)
  }
  return titles.slice(0, TASK_TITLE_CHOICES)
}

/** What "New title" answers. */
export type TaskTitlesResult = { ok: true; titles: string[] } | { ok: false; error: string }
