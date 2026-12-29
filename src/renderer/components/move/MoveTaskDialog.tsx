import React, { useEffect, useMemo, useState } from 'react'
import { Check } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { useAllTabStatuses } from '../../context/TabStatusContext'
import { isAgentTabType, type Project, type Task, type TaskLandingPreview } from '../../../shared/types'
import { findStreamOfTask, needsTaskWorktree, runsInTaskDir, taskTabs } from '../../../shared/streams'
import { closesOnProjectMove, taskForOtherProject, taskMoveTargets, taskProjectMoveBlocker } from '../../../shared/task-project-move'
import { moveFreezeText, useProjectMoves } from '../../projectMoves'
import { useMissingProjectDirs } from '../../hooks/useMissingProjectDirs'
import { showToast } from '../../toasts'
import ProjectTileBadge from '../ProjectTileBadge'
import { Field, LinkBtn, Modal, PrimaryButton, Select, SetBlock } from '../ui'

function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`
}

/** Work in the task's own worktree belongs to the old project's repository, so it can't come along. */
function workText(project: Project, preview: TaskLandingPreview | 'unknown'): string | null {
  if (preview === 'unknown') return 'Couldn\'t check whether its worktree has work in it, so it can\'t move now.'
  const parts = [
    preview.commits > 0 ? count(preview.commits, 'commit') : '',
    preview.uncommitted > 0 ? count(preview.uncommitted, 'uncommitted change') : ''
  ].filter(Boolean)
  return parts.length > 0 ? `Its worktree has work that belongs to ${project.name} (${parts.join(' and ')}). Land it first, then move the task.` : null
}

/**
 * Move to project…: pick the project (and its stream, when it has several) the
 * task goes to. Says beforehand what the move does, or why the task can't
 * leave yet; the move itself is `moveTaskToProject`.
 */
export default function MoveTaskDialog({ project, task, onClose }: {
  project: Project
  task: Task
  onClose: () => void
}): React.ReactElement {
  const { projects, projectOrder, effectiveTheme, moveTaskToProject } = useApp()
  const statuses = useAllTabStatuses()
  const moves = useProjectMoves()
  const [query, setQuery] = useState('')
  const [targetId, setTargetId] = useState<string | null>(null)
  const [streamId, setStreamId] = useState<string | null>(null)
  const [preview, setPreview] = useState<TaskLandingPreview | 'unknown' | null>(null)

  const targets = useMemo(() => {
    const place = new Map(projectOrder.map((id, i) => [id, i]))
    return taskMoveTargets(project, projects)
      .sort((a, b) => (place.get(a.id) ?? projectOrder.length) - (place.get(b.id) ?? projectOrder.length))
  }, [project, projects, projectOrder])
  const missing = useMissingProjectDirs(targets)
  const needle = query.trim().toLowerCase()
  const shown = needle ? targets.filter(p => p.name.toLowerCase().includes(needle)) : targets
  const unavailable = (p: Project): string | null => moveFreezeText(p.id, moves) ?? (missing.has(p.id) ? 'Folder not found' : null)

  const ownWorktree = !!task.workspace
  useEffect(() => {
    if (!ownWorktree) return
    let alive = true
    window.api.taskLandingPreview(project.id, task.id)
      .then(answer => { if (alive) setPreview(answer ?? 'unknown') })
      .catch(() => { if (alive) setPreview('unknown') })
    return () => { alive = false }
  }, [ownWorktree, project.id, task.id])

  const checking = ownWorktree && preview === null
  const blocker = taskProjectMoveBlocker(project, task)
    ?? moveFreezeText(project.id, moves)
    ?? (ownWorktree && preview ? workText(project, preview) : null)

  // Only a project the list still shows: what Move does is always in view.
  const target = shown.find(p => p.id === targetId && !unavailable(p))
  const stream = target && (target.streams.find(s => s.id === streamId) ?? target.streams.find(s => s.isMain) ?? target.streams[0])
  const canMove = !!stream && !blocker && !checking

  const move = (): void => {
    if (!canMove || !target || !stream) return
    onClose()
    void moveTaskToProject(project.id, task.id, target.id, stream.id).then(moved => {
      if (moved) showToast(`Moved "${task.name}" to ${target.name}`)
    })
  }

  const notes: string[] = []
  if (target && stream) {
    const tabs = taskTabs(task)
    const agent = tabs.some(tab => isAgentTabType(tab.type))
    const where = needsTaskWorktree(target, stream, taskForOtherProject(task))
      ? `a new worktree of ${target.name}`
      : stream.workspace ? `the ${stream.workspace.branchName} worktree` : `${target.name}'s folder`
    notes.push(`It will work in ${where}.${agent ? ' The conversation goes along.' : ''}`)
    if (tabs.some(tab => statuses[tab.id] === 'working' && isAgentTabType(tab.type))) notes.push('Its agent is working now. Moving stops that turn.')
    else if (tabs.some(runsInTaskDir)) notes.push(agent ? 'Its agent and terminals restart there.' : 'Its terminals restart there.')
    if (!ownWorktree && findStreamOfTask(project, task.id)) notes.push(`Files it changed in ${project.name} stay there.`)
    const closing = tabs.filter(tab => closesOnProjectMove(tab.type)).length
    if (closing > 0) notes.push(`${count(closing, 'open file or note tab')} from ${project.name} ${closing === 1 ? 'closes' : 'close'}.`)
  }

  return (
    <Modal
      title={`Move "${task.name}" to another project`}
      onClose={onClose}
      footer={
        <>
          <LinkBtn onClick={onClose}>Cancel</LinkBtn>
          <PrimaryButton onClick={move} disabled={!canMove}>Move</PrimaryButton>
        </>
      }
    >
      {blocker ? (
        <div className="text-sm text-danger" role="alert" data-testid="move-task-blocker">{blocker}</div>
      ) : (
        <>
          <Field
            autoFocus
            aria-label="Find a project"
            placeholder="Find a project"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              // One match left is the one meant.
              const text = e.target.value.trim().toLowerCase()
              const matches = text ? targets.filter(p => p.name.toLowerCase().includes(text) && !unavailable(p)) : []
              if (matches.length === 1) { setTargetId(matches[0].id); setStreamId(null) }
            }}
            onKeyDown={(e) => { if (e.key === 'Enter') move() }}
          />
          <div className="flex flex-col max-h-[40vh] overflow-y-auto" role="listbox" aria-label="Projects">
            {shown.map(p => {
              const off = unavailable(p)
              return (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected={p.id === target?.id}
                  disabled={!!off}
                  className={`flex w-full shrink-0 items-center gap-2 px-2.5 py-1.5 rounded-md border-0 text-base text-text text-left cursor-pointer disabled:opacity-50 disabled:cursor-default ${p.id === target?.id ? 'bg-sel' : 'bg-transparent hover:bg-sel'}`}
                  onClick={() => { setTargetId(p.id); setStreamId(null) }}
                  data-testid={`move-task-to-${p.id}`}
                >
                  <ProjectTileBadge project={p} theme={effectiveTheme} size={16} />
                  <span className="flex-1 truncate">{p.name}</span>
                  {off && <span className="text-xs text-text-subtle">{off}</span>}
                  {p.id === target?.id && <Check size={13} className="text-text-muted" />}
                </button>
              )
            })}
            {shown.length === 0 && <div className="px-2.5 py-1.5 text-sm text-text-muted">{targets.length === 0 ? 'No other project on this machine can take it.' : 'No project by that name.'}</div>}
          </div>
          {target && stream && target.streams.length > 1 && (
            <SetBlock label="Stream">
              <Select value={stream.id} onChange={(e) => setStreamId(e.target.value)}>
                {target.streams.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </SetBlock>
          )}
          {notes.length > 0 && (
            <div className="text-sm text-text-muted flex flex-col gap-1" data-testid="move-task-notes">
              {notes.map(line => <div key={line}>{line}</div>)}
            </div>
          )}
          {checking && <div className="text-sm text-text-muted" role="status">Checking its worktree…</div>}
        </>
      )}
    </Modal>
  )
}
