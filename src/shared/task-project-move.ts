/**
 * Moving a task to another project ("Move to project…"): which projects can
 * take it, what holds it back, and the task as it arrives. Its conversation
 * goes along; what belonged to the old project's folder (its worktree, its
 * open files, its landings) does not. The windows carry it out
 * (`useTasks.moveTaskToProject`).
 */
import { autopilotActive } from './autopilot'
import { retireSpentProject } from './archive'
import { planMoveBlocker } from './task-plan'
import { isEphemeralProject } from './types'
import type { Project, ProjectsData, TabType, Task } from './types'
import { addTaskToStream, findStreamOfTask, findTaskInProject, mapTaskTabs, projectTasks, removeTaskFromProject } from './streams'

/**
 * Whether `to` can take a task of `from`: a listed project on the same machine
 * (this one, the same DevTool server, or the same SSH login), where the agent's
 * saved session can be found again. A custom-shell project has no folder to work in.
 */
export function canTakeTaskOf(from: Project, to: Project): boolean {
  if (from.id === to.id || isEphemeralProject(to) || from.shellCommand || to.shellCommand) return false
  if (from.host !== to.host || !from.ssh !== !to.ssh) return false
  return !from.ssh || !to.ssh
    || (from.ssh.host === to.ssh.host && from.ssh.port === to.ssh.port && from.ssh.username === to.ssh.username)
}

/** The projects a task of `from` can move to, in the given order. */
export function taskMoveTargets(from: Project, projects: readonly Project[]): Project[] {
  return projects.filter(project => canTakeTaskOf(from, project))
}

/**
 * Why `task` can't leave `project` now, or null. Work in its own worktree holds
 * it back too, but only git knows about that (`taskLandingPreview`).
 */
export function taskProjectMoveBlocker(project: Project, task: Task): string | null {
  const others = projectTasks(project).filter(other => other.id !== task.id)
  if (task.judgeOf) return 'It scores another task\'s loop, so it stays with that task.'
  const parent = others.find(other => other.id === task.delegatedFrom?.taskId)
  if (parent) return `It is a subtask of "${parent.name}", so it stays with that task.`
  if (others.some(other => other.delegatedFrom?.taskId === task.id || other.judgeOf?.taskId === task.id)) {
    return 'Finish or close its subtasks first.'
  }
  const planned = planMoveBlocker(project, task)
  if (planned) return planned
  if (task.landing) return 'It is landing. Finish or abort that first.'
  if (autopilotActive(task)) return 'It is on Autopilot. End Autopilot first.'
  return null
}

/** Tabs that show the old project's files and notes: they close with the move. */
const PROJECT_FILE_TABS: ReadonlySet<TabType> = new Set(['editor', 'diff', 'notebook', 'note'])

export function closesOnProjectMove(type: TabType): boolean {
  return PROJECT_FILE_TABS.has(type)
}

/** The task as it arrives: without what only meant something in its old project. */
export function taskForOtherProject(task: Task): Task {
  const {
    workspace: _workspace, landing: _landing, landedCommits: _landed, sharesStreamWorktree: _shares, prAlert: _pr,
    after: _after, closedUnlanded: _unlanded, autopilot: _autopilot, delegatedFrom: _parent, startedTaskIds: _children, scheduledFrom: _schedule, quietRun: _quiet,
    ...rest
  } = task
  return mapTaskTabs(rest, tabs => {
    const kept = tabs.filter(tab => !closesOnProjectMove(tab.type))
    return kept.length === tabs.length ? tabs : kept
  })
}

/**
 * The task at the end of stream `toStreamId` of `toProjectId` (`main` when that
 * stream is gone), in one step: it is never in both projects or in neither. Its
 * pin follows; its Inbox folder keeps it by id. A hidden ad-hoc project left
 * empty goes. Unchanged when the task or either project is gone.
 */
export function moveTaskToProjectInData(data: ProjectsData, fromProjectId: string, taskId: string, toProjectId: string, toStreamId: string): ProjectsData {
  const from = data.projects.find(project => project.id === fromProjectId)
  const to = data.projects.find(project => project.id === toProjectId)
  const task = findTaskInProject(from, taskId)
  if (!from || !to || !task || from === to) return data
  const source = removeTaskFromProject(from, taskId)
  const target = addTaskToStream(to, toStreamId, taskForOtherProject(task))
  const streamId = findStreamOfTask(target, taskId)?.id
  if (!streamId) return data
  return retireSpentProject({
    ...data,
    projects: data.projects.map(project => (project === from ? source : project === to ? target : project)),
    pinnedItems: (data.pinnedItems ?? []).map(item => (
      item.type === 'task' && item.projectId === fromProjectId && item.taskId === taskId
        ? { ...item, projectId: toProjectId, streamId }
        : item
    ))
  }, fromProjectId)
}
