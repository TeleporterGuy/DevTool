import React from 'react'
import { Pause, Play, Target, X } from 'lucide-react'
import { GOAL_STATUS_LABEL, goalProgress, type ChatGoal } from '../../../shared/codex-commands'

interface Props {
  goal?: ChatGoal | null
  /** Runs a `/` command, as if typed (`/goal pause`…). */
  onCommand: (text: string) => void
}

const chipBtn = 'w-5 h-5 shrink-0 inline-flex items-center justify-center rounded-sm border-0 bg-transparent text-text-subtle cursor-pointer hover:text-text hover:bg-surface-3'

export default function CodexStatusStrip({ goal, onCommand }: Props): React.ReactElement | null {
  if (!goal) return null
  const progress = goalProgress(goal)
  const working = goal.status === 'active'
  const stopped = goal.status !== 'active' && goal.status !== 'paused' && goal.status !== 'complete'
  return (
    <div className="flex items-center gap-1.5 min-w-0 text-xs" data-find-skip data-testid="codex-status-strip">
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
    </div>
  )
}
