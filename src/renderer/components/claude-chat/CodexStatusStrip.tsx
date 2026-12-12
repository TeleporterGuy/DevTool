import React from 'react'
import { Pause, Play, ShieldCheck, Target, X } from 'lucide-react'
import { GOAL_STATUS_LABEL, goalProgress, type ChatGoal } from '../../../shared/codex-commands'

interface Props {
  goal?: ChatGoal | null
  autoReview?: boolean
  /** Runs a `/` command, as if typed (`/goal pause`, `/auto`…). */
  onCommand: (text: string) => void
}

const chipBtn = 'w-5 h-5 shrink-0 inline-flex items-center justify-center rounded-sm border-0 bg-transparent text-text-subtle cursor-pointer hover:text-text hover:bg-surface-3'

/**
 * Above a Codex chat's composer: the thread's goal (`/goal`) with its progress,
 * and whether auto-review answers approvals (`/auto`). Nothing when neither is on.
 */
export default function CodexStatusStrip({ goal, autoReview, onCommand }: Props): React.ReactElement | null {
  if (!goal && !autoReview) return null
  const progress = goal ? goalProgress(goal) : ''
  const working = goal?.status === 'active'
  const stopped = goal && goal.status !== 'active' && goal.status !== 'paused' && goal.status !== 'complete'
  return (
    <div className="flex items-center gap-1.5 min-w-0 text-xs" data-find-skip data-testid="codex-status-strip">
      {goal && (
        <div
          className={`flex-1 min-w-0 flex items-center gap-1.5 h-7 pl-2 pr-1 rounded-md border-[0.5px] bg-surface-2 ${stopped ? 'border-warn' : 'border-border'}`}
          title={`Goal: ${goal.objective}`}
          data-testid="codex-goal"
        >
          <Target size={13} className={`shrink-0 ${working ? 'text-accent animate-pulse' : goal.status === 'complete' ? 'text-success' : 'text-text-subtle'}`} />
          <span className="min-w-0 truncate text-text">{goal.objective}</span>
          <span className={`shrink-0 ${stopped ? 'text-warn' : 'text-text-subtle'}`}>
            {GOAL_STATUS_LABEL[goal.status]}{progress ? ` · ${progress}` : ''}
          </span>
          {goal.status === 'active' && (
            <button type="button" className={chipBtn} title="Pause the goal" aria-label="Pause the goal" onClick={() => onCommand('/goal pause')}>
              <Pause size={11} />
            </button>
          )}
          {goal.status === 'paused' && (
            <button type="button" className={chipBtn} title="Resume the goal" aria-label="Resume the goal" onClick={() => onCommand('/goal resume')}>
              <Play size={11} />
            </button>
          )}
          <button type="button" className={chipBtn} title="Clear the goal" aria-label="Clear the goal" onClick={() => onCommand('/goal clear')}>
            <X size={12} />
          </button>
        </div>
      )}
      {!goal && <div className="flex-1" />}
      {autoReview && (
        <button
          type="button"
          className="shrink-0 h-7 px-2 inline-flex items-center gap-1 rounded-md border-[0.5px] border-border bg-surface-2 text-text-muted cursor-pointer hover:text-text"
          title="Auto-review is on: Codex's reviewer agent approves or denies requests instead of asking you. Click to turn it off (/auto)."
          onClick={() => onCommand('/auto')}
          data-testid="codex-auto-review"
        >
          <ShieldCheck size={13} className="text-accent" />
          Auto-review
        </button>
      )}
    </div>
  )
}
