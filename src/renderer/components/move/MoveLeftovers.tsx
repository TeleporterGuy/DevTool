import React, { useCallback, useEffect, useState } from 'react'
import { FolderX } from 'lucide-react'
import type { MoveLeftoverEntry } from '../../../shared/host-move'
import { useProjectMoves } from '../../projectMoves'
import { Group, InlineConfirm } from '../ui'
import { endpointKey } from './moveRules'
import { formatRelativeAge } from '../inbox'

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/u, '')
}

/**
 * Settings › Hosts › Old folders (plan 2026-11-26, decision 5): the folders
 * projects left behind when they moved, on This Mac and each online server,
 * until deleted. Hidden while there are none.
 */
export default function MoveLeftovers(): React.ReactElement | null {
  const [entries, setEntries] = useState<MoveLeftoverEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState<Record<string, string>>({})
  // A move that just finished adds one.
  const doneCount = useProjectMoves().filter(move => move.state === 'done').length

  const load = useCallback(() => {
    window.api.projectMoveLeftovers()
      .then((list) => { setEntries(list); setError(null) })
      .catch((err: unknown) => setError(errorText(err)))
  }, [])
  useEffect(() => { load() }, [load, doneCount])

  if (error) return <Section><div className="text-sm text-danger">{error}</div></Section>
  if (!entries || entries.length === 0) return null

  const remove = (entry: MoveLeftoverEntry): void => {
    const key = `${endpointKey(entry.host)}:${entry.id}`
    window.api.projectMoveLeftoverDelete(entry.host, entry.id)
      .then(() => { setFailed(prev => { const next = { ...prev }; delete next[key]; return next }); load() })
      .catch((err: unknown) => setFailed(prev => ({ ...prev, [key]: errorText(err) })))
  }

  const now = Date.now()
  return (
    <Section>
      <Group>
        {entries.map(entry => {
          const key = `${endpointKey(entry.host)}:${entry.id}`
          const extra = entry.worktrees.length > 0 ? ` + ${entry.worktrees.length} ${entry.worktrees.length === 1 ? 'worktree' : 'worktrees'}` : ''
          return (
            <div key={key} className="px-3 py-2.5 border-t border-hair first:border-t-0 flex flex-col gap-1" data-testid="move-leftover">
              <div className="flex items-center gap-2 min-w-0">
                <span className="truncate text-base text-text font-medium">{entry.projectName}</span>
                <span className="text-sm text-text-muted shrink-0">on {entry.hostName}</span>
                <span className="ml-auto shrink-0">
                  <InlineConfirm trigger="Delete…" prompt="Delete this folder for good?" confirmLabel="Delete" onConfirm={() => remove(entry)} />
                </span>
              </div>
              <div className="pl-0.5 flex flex-col gap-0.5 text-sm text-text-muted min-w-0">
                <div className="font-mono text-xs truncate" title={[entry.dir, ...entry.worktrees].join('\n')}>{entry.dir}{extra}</div>
                <div className="truncate">Moved to {entry.movedTo} · {(() => { const age = formatRelativeAge(now - entry.movedAt); return age === 'now' ? 'just now' : `${age} ago` })()}</div>
                {failed[key] && <div className="text-danger">{failed[key]}</div>}
              </div>
            </div>
          )
        })}
      </Group>
    </Section>
  )
}

function Section({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <section className="flex flex-col gap-2 pt-1" data-testid="hosts-section-leftovers">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 w-7 h-7 rounded-md bg-surface-3 border border-border flex items-center justify-center shrink-0 text-text-muted">
          <FolderX size={15} strokeWidth={1.75} />
        </span>
        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
          <h3 className="m-0 text-base font-semibold text-text">Old folders</h3>
          <p className="m-0 text-sm text-text-muted leading-snug">Where moved projects used to be. They stay on disk until you delete them; the moved project doesn't need them.</p>
        </div>
      </div>
      <div className="flex flex-col gap-2 pl-10">{children}</div>
    </section>
  )
}
