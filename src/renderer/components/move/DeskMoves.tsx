import React from 'react'
import type { Project } from '../../../shared/types'
import { useProjectMoves } from '../../projectMoves'
import ProjectMoveCard from './ProjectMoveCard'

/**
 * The Inbox's Moves group: every project move under way, paused, failed or
 * done and not yet dismissed, at the top of the list where the user lives.
 * Scoped to one project, only its move.
 */
export default function DeskMoves({ projects, scopeProjectId, theme }: {
  projects: readonly Project[]
  scopeProjectId?: string
  theme: 'dark' | 'light'
}): React.ReactElement | null {
  const moves = useProjectMoves()
  const shown = scopeProjectId ? moves.filter(move => move.projectId === scopeProjectId) : moves
  if (shown.length === 0) return null
  return (
    <section aria-label="Moves" data-testid="desk-moves">
      <div className="flex items-center px-[18px] pt-4 pb-1.5 text-2xs font-semibold uppercase tracking-[0.08em] text-text-muted" role="heading" aria-level={2}>
        Moves
        <span className="ml-1.5 min-w-[18px] h-4 px-1 inline-flex items-center justify-center rounded-full bg-sel text-text-muted font-semibold tracking-normal tabular-nums">{shown.length}</span>
      </div>
      <div className="flex flex-col gap-1.5 px-3">
        {shown.map(move => (
          <ProjectMoveCard key={move.moveId} move={move} project={projects.find(p => p.id === move.projectId)} theme={theme} />
        ))}
      </div>
    </section>
  )
}
