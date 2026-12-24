import { useCallback } from 'react'
import { confirmAction } from '../confirmAction'
import { useApp } from '../context/AppContext'
import { NEW_TASK_NAME } from '../../shared/types'
import {
  currentStreamId, findTaskInProject, movesOwnWorktree, needsTaskWorktree, runsInTaskDir, streamDirectory, taskDirectory,
  taskMoveBlocker, taskTabs
} from '../../shared/streams'

/**
 * An empty task in `streamId`, or in the project's current stream (the one this
 * window is in, else the one last worked in, else `main`). No inline rename:
 * the task opens on its prompt box, and the first prompt names it.
 */
export function useAddEmptyTask(): (projectId: string, streamId?: string) => void {
  const { projects, selectedTaskId, addTask } = useApp()
  return useCallback((projectId: string, streamId?: string) => {
    const project = projects.find(p => p.id === projectId)
    if (!project) return
    const target = streamId ?? currentStreamId(project, selectedTaskId)
    addTask(projectId, NEW_TASK_NAME, [], target)
  }, [projects, selectedTaskId, addTask])
}

/**
 * Move a task to a place in another (or its own) stream: the menus' "Move to
 * stream". Into a stream with another folder it asks first: the task's agent
 * and terminals start again over there. A task with its own worktree may leave
 * its stream only when that worktree holds no work (no commits, nothing
 * uncommitted); it then gets a new one from the other stream, and otherwise
 * says why it stays.
 */
export function useMoveTask(): (projectId: string, taskId: string, toStreamId: string, toIndex?: number) => void {
  const { projects, moveTask } = useApp()
  return useCallback((projectId: string, taskId: string, toStreamId: string, toIndex?: number) => {
    const project = projects.find(p => p.id === projectId)
    const from = project?.streams.find(stream => stream.tasks.some(task => task.id === taskId))
    const to = project?.streams.find(stream => stream.id === toStreamId)
    const task = findTaskInProject(project, taskId)
    if (!project || !from || !to || !task) return
    const blocked = taskMoveBlocker(task, from, to)
    if (blocked) {
      window.alert(blocked)
      return
    }
    const ask = async (): Promise<void> => {
      const ownWorktree = movesOwnWorktree(task, from, to) ? task.workspace : undefined
      if (ownWorktree) {
        const work = await window.api.taskLandingPreview(projectId, taskId).catch(() => null)
        if (!work) {
          window.alert(`Couldn't tell whether "${task.name}" has work in its worktree (branch ${ownWorktree.branchName}), so it stays in ${from.name}.`)
          return
        }
        if (work.commits > 0 || work.uncommitted > 0) {
          window.alert(hasWorkText(task.name, from.name, work))
          return
        }
      }
      const restart = !!ownWorktree || (from !== to && taskDirectory(project, task) !== streamDirectory(project, to))
      if (!restart) {
        void moveTask(projectId, taskId, toStreamId, toIndex ?? to.tasks.length, { restart })
        return
      }
      const cleared = { ...task, workspace: undefined }
      const where = needsTaskWorktree(project, to, cleared)
        ? `a worktree of its own, branched from ${to.workspace?.branchName ?? `${to.name}'s branch`}`
        : to.workspace ? `the ${to.workspace.branchName} worktree` : 'the project folder'
      const lines = [`Move "${task.name}" to ${to.name}?`]
      if (ownWorktree) lines.push(`Its worktree (branch ${ownWorktree.branchName}) has no work in it and is removed.`)
      lines.push(`It will work in ${where}.`)
      if (taskTabs(task).some(runsInTaskDir)) lines.push('Its agent and terminals restart there.')
      if (await confirmAction(lines.join('\n\n'), { confirmLabel: 'Move' })) {
        void moveTask(projectId, taskId, toStreamId, toIndex ?? to.tasks.length, { restart })
      }
    }
    void ask()
  }, [projects, moveTask])
}

function hasWorkText(taskName: string, streamName: string, work: { commits: number; uncommitted: number }): string {
  const parts = [
    work.commits > 0 ? `${work.commits} commit${work.commits === 1 ? '' : 's'}` : '',
    work.uncommitted > 0 ? `${work.uncommitted} uncommitted change${work.uncommitted === 1 ? '' : 's'}` : ''
  ].filter(Boolean)
  return `"${taskName}" has work in its worktree (${parts.join(' and ')}) that lands into ${streamName}, so it can't move to another stream. Land or close it first.`
}
