import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, RefreshCw } from 'lucide-react'
import { mostUrgentOfYours, openPrsFor, streamPrKey, streamPrShort, streamPrVerdict, type ProjectPrs, type StreamPr } from '../../../shared/stream-pr'
import { refreshStreamPrs } from '../../streamPrs'
import { formatRelativeAge } from '../inbox'
import { prTone, StreamPrDetails } from './StreamPrStatus'

/** One PR: its CI's dot, number, title, stream, author, result and age. It opens its details below. */
function PrRow({ projectId, pr, stream, open, now, onToggle }: {
  projectId: string
  pr: StreamPr
  stream: string | undefined
  open: boolean
  now: number
  onToggle: () => void
}): React.ReactElement {
  const row = useRef<HTMLLIElement>(null)
  useEffect(() => { if (open) row.current?.scrollIntoView?.({ block: 'nearest' }) }, [open])
  const tone = prTone(pr)
  return (
    <li ref={row} className="border-t border-hair first:border-t-0">
      <button
        type="button"
        className="w-full h-8 px-3 flex items-center gap-2.5 min-w-0 bg-transparent border-0 text-left text-xs cursor-pointer hover:bg-sel transition-colors duration-(--motion-fast)"
        title={`${pr.title}\n${pr.head} → ${pr.repo} ${pr.baseBranch}\n${streamPrVerdict(pr)}`}
        aria-expanded={open}
        onClick={onToggle}
        data-testid="open-pr-row"
        data-ci={pr.ci}
      >
        <span className={`size-[7px] shrink-0 rounded-full ${tone.dot}`} />
        <span className="shrink-0 min-w-[42px] tabular-nums text-text-muted">PR {pr.number}</span>
        <span className="flex-1 min-w-0 truncate text-sm text-text">{pr.title}</span>
        {pr.isDraft && <span className="shrink-0 text-text-subtle">draft</span>}
        {stream && <span className="shrink-0 max-w-[120px] truncate h-[18px] px-1.5 rounded-sm border border-border-strong font-mono text-2xs leading-4 text-text-muted" title={`Shown on the stream ${stream} too`}>{stream}</span>}
        {pr.author && <span className="shrink-0 max-w-[130px] truncate text-text-subtle hidden @[620px]:inline">{pr.mine ? 'you' : pr.author}</span>}
        <span className={`shrink-0 tabular-nums ${tone.text}`}>{streamPrShort(pr)}</span>
        <span className="shrink-0 w-9 text-right tabular-nums text-text-subtle hidden @[520px]:inline" title={pr.updatedAt ? `Updated ${new Date(pr.updatedAt).toLocaleString()}` : undefined}>
          {pr.updatedAt ? formatRelativeAge(now - pr.updatedAt) : ''}
        </span>
        {open ? <ChevronUp size={12} className="shrink-0 text-text-subtle" /> : <ChevronDown size={12} className="shrink-0 text-text-subtle" />}
      </button>
      {open && <div className="px-3 pb-3 pt-1"><StreamPrDetails projectId={projectId} pr={pr} /></div>}
    </li>
  )
}

/** Past about ten rows it scrolls in its own box, so what is below stays in reach. */
function PrBox({ projectId, prs, streams, openKey, now, onToggle, testId }: {
  projectId: string
  prs: readonly StreamPr[]
  streams?: ReadonlyMap<string, string | undefined>
  openKey: string | null
  now: number
  onToggle: (key: string) => void
  testId: string
}): React.ReactElement {
  return (
    <ul className="m-0 p-0 list-none max-h-[min(340px,45vh)] overflow-y-auto rounded-[10px] border border-border bg-field" data-testid={testId}>
      {prs.map(pr => {
        const key = streamPrKey(pr)
        return <PrRow key={key} projectId={projectId} pr={pr} stream={streams?.get(key)} open={openKey === key} now={now} onToggle={() => onToggle(key)} />
      })}
    </ul>
  )
}

/**
 * The open PRs of the project's own repository with their CI, also those no
 * stream here belongs to. Other repositories with open PRs (the one it was
 * forked from, the other projects') each get a chip that opens theirs below.
 */
export default function OpenPrList({ projectId, projects, states, streamName, headCls, now }: {
  projectId: string
  projects: readonly { id: string; name: string }[]
  states: Readonly<Record<string, ProjectPrs>>
  streamName: (streamId: string) => string | undefined
  headCls: string
  now: number
}): React.ReactElement | null {
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [openRepo, setOpenRepo] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  useEffect(() => { setOpenKey(null); setOpenRepo(null) }, [projectId])
  const { own, ownMore, others } = useMemo(() => openPrsFor(projectId, projects, states), [projectId, projects, states])
  const here = states[projectId]
  if (!here?.all) return null
  const streams = new Map(Object.entries(here.prs).map(([streamId, pr]) => [streamPrKey(pr), streamName(streamId)]))
  const shown = others.find(group => group.repo === openRepo)
  const toggle = (key: string): void => setOpenKey(openKey === key ? null : key)
  const refresh = (): void => {
    setChecking(true)
    const ids = new Set([projectId, ...(shown ? [shown.projectId] : [])])
    void Promise.all([...ids].map(refreshStreamPrs)).finally(() => setChecking(false))
  }
  return (
    <div className="px-7 pt-2 pb-4 border-b border-hair" data-testid="open-prs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pb-1.5">
        <span className={headCls} title={here.repo} data-testid="open-prs-title">{own.length > 0 ? `Open pull requests · ${own.length}${ownMore ? '+' : ''}` : 'No open pull requests'}</span>
        <button
          type="button"
          className="shrink-0 flex items-center justify-center size-6 rounded-md bg-transparent border-0 text-text-subtle cursor-pointer hover:text-text hover:bg-sel disabled:opacity-50 disabled:cursor-default"
          title="Check again now"
          aria-label="Check pull requests again now"
          disabled={checking}
          onClick={refresh}
          data-testid="open-prs-refresh"
        >
          <RefreshCw size={12} className={checking ? 'animate-spin' : ''} />
        </button>
        <span className="flex-1" />
        {others.length > 0 && <span className="shrink-0 text-xs text-text-subtle">Elsewhere</span>}
        {others.map(group => {
          const yours = mostUrgentOfYours(group.prs)
          const open = group === shown
          return (
            <button
              key={group.repo}
              type="button"
              className={`shrink-0 max-w-[260px] inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-border-strong text-xs text-text-muted cursor-pointer hover:text-text hover:bg-sel transition-colors duration-(--motion-fast) ${open ? 'bg-sel' : 'bg-transparent'}`}
              title={`${group.prs.length}${group.more ? '+' : ''} open in ${group.repo}${yours ? `\nYours: PR ${yours.number}, ${streamPrShort(yours)}` : ''}`}
              aria-expanded={open}
              onClick={() => { setOpenRepo(open ? null : group.repo); setOpenKey(null) }}
              data-testid="other-prs-chip"
            >
              {yours && <span className={`size-[7px] shrink-0 rounded-full ${prTone(yours).dot}`} />}
              <span className="min-w-0 truncate">{group.projectName ?? group.repo}</span>
              <span className="shrink-0 tabular-nums">{group.prs.length}{group.more ? '+' : ''}</span>
              {open ? <ChevronUp size={12} className="shrink-0" /> : <ChevronDown size={12} className="shrink-0" />}
            </button>
          )
        })}
      </div>
      {own.length > 0 && <PrBox projectId={projectId} prs={own} streams={streams} openKey={openKey} now={now} onToggle={toggle} testId="open-prs-list" />}
      {shown && (
        <div className={own.length > 0 ? 'pt-3' : ''}>
          <div className="pb-1.5 text-xs text-text-muted">Open in <span className="font-mono">{shown.repo}</span></div>
          <PrBox projectId={shown.projectId} prs={shown.prs} streams={shown.projectId === projectId ? streams : undefined} openKey={openKey} now={now} onToggle={toggle} testId="other-prs-list" />
        </div>
      )}
    </div>
  )
}
