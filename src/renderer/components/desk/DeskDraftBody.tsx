import React, { useEffect, useRef, useState } from 'react'
import { ArrowUp } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { isChatTabType, type Project, type Task } from '../../../shared/types'
import { taskTabs } from '../../../shared/streams'
import { formatShortcutForApp } from '../../../shared/shortcut-label'
import { PROMPT_BOX_AGENT_LABEL } from '../promptBox'
import { showToast } from '../../toasts'

const chipCls = 'inline-flex items-center h-6 bg-sel rounded-md px-2 text-sm text-body whitespace-nowrap'

/**
 * A draft task's body (`Task.draft`): the prompt another task's agent proposed,
 * in an editable box, with the agent, model and Autopilot it asked for. ⌘↵ (or
 * the arrow) starts it with the prompt as it stands: main makes its worktree
 * and sends it (`startDraftTask`). Discard closes it unstarted; the Done list
 * keeps it. Nothing spawns while it is a draft, so opening one costs nothing.
 */
export default function DeskDraftBody({ project, task }: {
  project: Project
  task: Task
}): React.ReactElement | null {
  const { archiveTask } = useApp()
  const draft = task.draft
  const [text, setText] = useState(draft?.prompt ?? '')
  const [starting, setStarting] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Another draft in this view, or the proposer rewrote it: show what it says now.
  useEffect(() => { setText(draft?.prompt ?? '') }, [task.id, draft?.prompt])
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [task.id])

  if (!draft) return null
  const chat = taskTabs(task).find(tab => isChatTabType(tab.type))
  const agent = chat && isChatTabType(chat.type) ? PROMPT_BOX_AGENT_LABEL[chat.type] : 'Claude'

  const start = async (): Promise<void> => {
    if (!text.trim() || starting) return
    setStarting(true)
    try {
      const result = await window.api.taskDraftStart(project.id, task.id, text)
      if (!result.ok) showToast(`Couldn't start "${task.name}": ${result.error}`)
    } catch (err) {
      showToast(`Couldn't start "${task.name}": ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto" data-testid="draft-body">
      <div className="max-w-[760px] mx-auto px-4 py-6 flex flex-col gap-3">
        <div className="text-sm text-text-muted">
          {task.proposedBy ? <>Proposed by <span className="text-text">“{task.proposedBy.name}”</span>. </> : null}
          Nothing has run yet. Edit the prompt if you like, then start it.
        </div>
        <div className="border border-border bg-field rounded-xl px-3 pt-2.5 pb-2 flex flex-col gap-2 shadow-(--shadow-raise) focus-within:border-border-focus/60">
          <textarea
            ref={inputRef}
            aria-label="Draft prompt"
            className="bg-transparent border-0 outline-none text-text text-md resize-none leading-snug min-h-[240px] field-sizing-content"
            value={text}
            disabled={starting}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void start() }
            }}
            data-testid="draft-prompt"
          />
          <div className="flex gap-1.5 items-center min-w-0 flex-wrap">
            <span className={chipCls} title="The agent that does the task">{agent}</span>
            {draft.model && <span className={`${chipCls} font-mono`} title="The model it starts on">{draft.model}</span>}
            {draft.autopilot && <span className={chipCls} title="It works without asking, then lands its work and closes">Autopilot{draft.review ? ' · Codex review' : ''}</span>}
            <span className="flex-1" />
            <button
              type="button"
              className="shrink-0 px-2 h-6 rounded-md border-0 bg-transparent text-sm text-text-muted cursor-pointer hover:text-text hover:bg-surface-3"
              disabled={starting}
              title="Close it without starting it"
              onClick={() => { void archiveTask(project.id, task.id) }}
              data-testid="draft-discard"
            >Discard</button>
            <span className="font-mono text-xs text-text-subtle whitespace-nowrap">{formatShortcutForApp('CmdOrCtrl+Enter')} start</span>
            <button
              type="button"
              className="shrink-0 size-6 inline-flex items-center justify-center rounded-md border-0 bg-accent text-accent-ink cursor-pointer hover:brightness-110 active:scale-95 disabled:opacity-25 disabled:cursor-default"
              disabled={!text.trim() || starting}
              title={`Start the task (${formatShortcutForApp('CmdOrCtrl+Enter')})`}
              aria-label="Start the task"
              onClick={() => { void start() }}
              data-testid="draft-start"
            >
              <ArrowUp size={14} strokeWidth={2.5} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
