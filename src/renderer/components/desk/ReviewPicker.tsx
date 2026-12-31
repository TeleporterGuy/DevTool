import React from 'react'
import { normalizeReview, REVIEW_MAX_ROUNDS, reviewerLabel, type Reviewer, type ReviewSettings } from '../../../shared/review'
import type { AiTabType } from '../../../shared/types'

const chipCls = 'border rounded-full px-2.5 py-[3px] text-sm cursor-pointer whitespace-nowrap bg-surface-3'
const offCls = `${chipCls} border-border text-text-muted hover:border-border-strong hover:text-body`
const onCls = `${chipCls} border-text-muted text-text`
const numCls = 'w-[2.4em] bg-transparent border-0 border-b border-border text-text text-sm text-center outline-none focus:border-text-muted [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none'

/**
 * Who reviews a task before it lands (`shared/review.ts`): the agents turned on
 * in Settings and the user, asked in the order they were picked, and how many
 * reviews. One picked earlier and turned off since still shows, so it can go.
 */
export default function ReviewPicker({ value, agents, onChange }: {
  value: ReviewSettings
  agents: readonly AiTabType[]
  onChange: (next: ReviewSettings) => void
}): React.ReactElement {
  const shown: Reviewer[] = [...new Set<Reviewer>([...agents, ...value.reviewers.filter(r => r !== 'you'), 'you'])]
  const keep = (e: React.MouseEvent): void => e.preventDefault()
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-sm text-text-muted" data-testid="review-picker">
      {shown.map(reviewer => {
        const at = value.reviewers.indexOf(reviewer)
        const on = at >= 0
        const gone = reviewer !== 'you' && !agents.includes(reviewer)
        return (
          <button
            key={reviewer}
            type="button"
            className={on ? onCls : offCls}
            aria-pressed={on}
            title={gone ? `${reviewerLabel(reviewer)} is turned off in Settings: its reviews will stop the task`
              : reviewer === 'you' ? 'The task waits for you, after the agents: Done lands it'
              : `${reviewerLabel(reviewer)} reviews the changes; its findings go back to the task's agent to fix, and the review runs again`}
            onMouseDown={keep}
            onClick={() => onChange(normalizeReview({ reviewers: on ? value.reviewers.filter(r => r !== reviewer) : [...value.reviewers, reviewer], rounds: value.rounds }))}
            data-testid={`review-by-${reviewer}`}
          >
            {on && value.reviewers.length > 1 ? `${at + 1} · ` : ''}{reviewerLabel(reviewer)}{gone ? ' (off)' : ''}
          </button>
        )
      })}
      {value.reviewers.some(r => r !== 'you') && (
        <label className="flex items-center gap-0.5 whitespace-nowrap" title="Reviews before the task is handed to you with findings left">
          up to
          <input
            type="number"
            min={1}
            max={REVIEW_MAX_ROUNDS}
            className={numCls}
            value={value.rounds}
            onChange={(e) => onChange(normalizeReview({ reviewers: value.reviewers, rounds: e.target.value }))}
            aria-label="Reviews"
            data-testid="review-rounds"
          />
          {value.rounds === 1 ? 'review' : 'reviews'}
        </label>
      )}
    </span>
  )
}
