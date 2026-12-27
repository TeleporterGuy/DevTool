import type { Project, ProjectsData, Task } from '../../shared/types'
import type { TaskTitlesResult as TitleChoices } from '../../shared/task-name'
import { findTaskInProject, mapTaskInProject } from '../../shared/streams'
import { AppErrorCode, type TaskRenameParams, type TaskTitlesParams, type TaskTitlesResult } from '../../../protocol/ts/index.ts'
import { isVisibleOnMobile } from './inbox'

/** `task.titles` and `task.rename` (SPEC.md §8.36): the phone's New title. */

type Refusal = { ok: false; code: string; message: string }

function visibleTask(data: ProjectsData, taskId: string): { project: Project; task: Task } | null {
  for (const project of data.projects) {
    const task = findTaskInProject(project, taskId)
    if (task) return isVisibleOnMobile(project) ? { project, task } : null
  }
  return null
}

const NO_TASK: Refusal = { ok: false, code: AppErrorCode.NotFound, message: 'No such task' }

export interface MobileTaskTitlesDeps {
  peek: () => ProjectsData
  /** Claude is turned off here, so nothing can name the task. */
  claudeOff: () => boolean
  choices: (projectId: string, taskId: string) => Promise<TitleChoices>
}

export async function mobileTaskTitles(deps: MobileTaskTitlesDeps, { taskId }: TaskTitlesParams): Promise<{ ok: true; result: TaskTitlesResult } | Refusal> {
  const found = visibleTask(deps.peek(), taskId)
  if (!found) return NO_TASK
  if (deps.claudeOff()) return { ok: false, code: AppErrorCode.Unsupported, message: 'Claude is turned off on this desktop, so it can\'t suggest titles.' }
  const choices = await deps.choices(found.project.id, taskId)
  return choices.ok ? { ok: true, result: { titles: choices.titles } } : { ok: false, code: AppErrorCode.Internal, message: `${choices.error}.` }
}

export function renameTaskInData(data: ProjectsData, { taskId, name }: TaskRenameParams): { ok: true; data: ProjectsData; changed: boolean } | Refusal {
  const found = visibleTask(data, taskId)
  if (!found) return NO_TASK
  if (found.task.name === name) return { ok: true, data, changed: false }
  return {
    ok: true,
    data: { ...data, projects: data.projects.map((p) => (p === found.project ? mapTaskInProject(p, taskId, (task) => ({ ...task, name })) : p)) },
    changed: true
  }
}
