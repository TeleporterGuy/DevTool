import React from 'react'

/** A thin progress bar, 0 to 100. */
export default function ProgressLine({ percent, label }: { percent: number; label: string }): React.ReactElement {
  return (
    <div
      className="h-[3px] rounded-full bg-hair overflow-hidden"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${percent}%` }} />
    </div>
  )
}
