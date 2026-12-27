import React, { useLayoutEffect, useRef } from 'react'
import { playPlantGrow, playPlantSway } from './whimsy'

export const MAX_LEAVES = 8
const STEP = 7

/** Inbox zero's plant: a leaf for each task done today, one at least. A click makes it sway. */
export default function DeskPlant({ done }: { done: number }): React.ReactElement {
  const ref = useRef<SVGSVGElement>(null)
  const grown = useRef(0)
  const leaves = Math.min(MAX_LEAVES, Math.max(1, done))
  // Only the leaves that are new: the count comes in after the archives load.
  useLayoutEffect(() => {
    const all = [...(ref.current?.querySelectorAll('[data-leaf]') ?? [])]
    playPlantGrow(all.slice(grown.current))
    grown.current = leaves
  }, [leaves])
  return (
    <button
      type="button"
      className="p-2 border-0 bg-transparent rounded-xl cursor-pointer"
      aria-label="Water the plant"
      onClick={() => playPlantSway(ref.current?.querySelectorAll('[data-leaf]') ?? [])}
      data-testid="desk-plant"
    >
      <svg ref={ref} width="100" height="100" viewBox="0 0 100 100" className="block overflow-visible" aria-hidden="true">
        <path d={`M50 70V${58 - (leaves - 1) * STEP}`} fill="none" strokeWidth="2.5" strokeLinecap="round" className="stroke-running" />
        {Array.from({ length: leaves }, (_, i) => {
          const y = 60 - i * STEP
          const side = i % 2 ? 1 : -1
          return (
            <path
              key={i}
              data-leaf
              style={{ transformOrigin: `50px ${y}px` }}
              d={`M50 ${y}q${side * 8} -13 ${side * 24} -9q${-side * 6} 13 ${-side * 24} 9z`}
              className="fill-running"
            />
          )
        })}
        <path d="M31 68h38l-5 26H36z" className="fill-agent-claude" />
        <path d="M28 68h44" strokeWidth="6" strokeLinecap="round" className="stroke-agent-claude" />
      </svg>
    </button>
  )
}
