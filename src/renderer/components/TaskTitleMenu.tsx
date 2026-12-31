import React, { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { TaskTitlesResult } from '../../shared/task-name'
import { findTaskInProject } from '../../shared/streams'
import { useApp } from '../context/AppContext'
import { useMenuPosition } from '../hooks/useMenuPosition'
import { closeTaskTitles, useTaskTitleRequest, type TaskTitleRequest } from '../taskTitles'
import { showToast } from '../toasts'
import { menuCls, menuItemCls } from './ui'

export default function TaskTitleMenu(): React.ReactElement | null {
  const request = useTaskTitleRequest()
  return request && <Menu key={`${request.taskId}:${request.x}:${request.y}`} request={request} />
}

/** Three titles read from the task's conversation, to pick one. */
function Menu({ request }: { request: TaskTitleRequest }): React.ReactElement | null {
  const { projects, renameTask } = useApp()
  const { projectId, taskId } = request
  const task = findTaskInProject(projects.find(p => p.id === projectId), taskId)
  const pos = useMenuPosition<HTMLDivElement>(request)
  const [result, setResult] = useState<TaskTitlesResult | null>(null)
  const run = useRef(0)

  const load = useCallback(() => {
    const mine = ++run.current
    setResult(null)
    window.api.taskTitleChoices(projectId, taskId).then(
      (next) => { if (run.current === mine) setResult(next) },
      // A server from before this: it has no such call.
      () => { if (run.current === mine) setResult({ ok: false, error: 'Couldn’t get titles for this task' }) }
    )
  }, [projectId, taskId])
  useEffect(() => {
    load()
    return () => { run.current++ }
  }, [load])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      closeTaskTitles()
    }
    window.addEventListener('mousedown', closeTaskTitles)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', closeTaskTitles)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [])

  const listRef = useRef<HTMLDivElement>(null)
  // The first title takes focus once they are there: ↵ picks it, ↑ ↓ move.
  useEffect(() => { listRef.current?.querySelector('button')?.focus() }, [result])
  const onArrow = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    e.stopPropagation()
    const buttons = [...(listRef.current?.querySelectorAll('button') ?? [])]
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons[(at + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
  }

  if (!task) return null
  const pick = (title: string): void => {
    const before = task.name
    renameTask(projectId, taskId, title)
    closeTaskTitles()
    showToast(`Renamed to “${title}”`, { action: { label: 'Undo', run: () => renameTask(projectId, taskId, before) } })
  }

  return (
    <div
      ref={pos.ref}
      role="menu"
      aria-label="New title"
      aria-busy={result === null}
      className={`fixed z-(--z-menu) w-[300px] ${menuCls}`}
      style={pos.style}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onArrow}
      data-testid="task-title-menu"
    >
      <div ref={listRef}>
        {result === null && (
          <div className="flex items-center gap-2 px-2.5 py-2 text-sm text-text-muted" role="status">
            <RefreshCw size={12} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            Reading the conversation…
          </div>
        )}
        {result?.ok && result.titles.map(title => (
          <button key={title} type="button" role="menuitem" className={`${menuItemCls} focus:bg-sel outline-none`} onClick={() => pick(title)} data-testid="task-title-choice">{title}</button>
        ))}
        {result && !result.ok && <div className="px-2.5 py-2 text-sm text-text-muted" role="alert">{result.error}</div>}
        {result && (
          <div className="border-t border-hair pt-1 mt-1">
            <button type="button" role="menuitem" className={`${menuItemCls} focus:bg-sel outline-none`} onClick={load}>{result.ok ? 'Other titles' : 'Try again'}</button>
          </div>
        )}
      </div>
    </div>
  )
}
