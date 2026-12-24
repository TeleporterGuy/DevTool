import React, { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, RefreshCw } from 'lucide-react'
import { streamPrKey, streamPrShort, streamPrVerdict, type ProjectPrs, type StreamPr } from '../../../shared/stream-pr'
import { refreshStreamPrs } from '../../streamPrs'
import { formatRelativeAge } from '../inbox'
import { prTone, StreamPrDetails } from './StreamPrStatus'

/** One PR: its CI's dot, number, title, stream, author, result and age. It opens its details below. */
function PrRow({ projectId, pr, stream, showRepo, open, now, onToggle }: {
  projectId: string
  pr: StreamPr
  stream: string | undefined
  showRepo: boolean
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
        <span className="shrink-0 min-w-[42px] tabular-nums text-text-muted">{showRepo && <span className="font-mono">{pr.repo} </span>}PR {pr.number}</span>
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

/**
 * Every open PR of the project's repositories with its CI, also those no
 * stream here belongs to. Past about ten rows it scrolls in its own box, so the
 * graph below stays in reach.
 */
export default function OpenPrList({ projectId, prs, streamName, headCls, now }: {
  projectId: string
  prs: ProjectPrs
  streamName: (streamId: string) => string | undefined
  headCls: string
  now: number
}): React.ReactElement | null {
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  useEffect(() => { setOpenKey(null) }, [projectId])
  const all = prs.all
  if (!all) return null
  const streams = new Map(Object.entries(prs.prs).map(([streamId, pr]) => [streamPrKey(pr), streamName(streamId)]))
  const showRepo = new Set(all.map(pr => pr.repo)).size > 1
  const refresh = (): void => {
    setChecking(true)
    void refreshStreamPrs(projectId).finally(() => setChecking(false))
  }
  return (
    <div className="px-7 pt-2 pb-4 border-b border-hair" data-testid="open-prs">
      <div className="flex items-center gap-2 pb-1.5">
        <span className={headCls} data-testid="open-prs-title">{all.length > 0 ? `Open pull requests · ${all.length}${prs.more ? '+' : ''}` : 'No open pull requests'}</span>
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
      </div>
      {all.length > 0 && (
        <ul className="m-0 p-0 list-none max-h-[min(340px,45vh)] overflow-y-auto rounded-[10px] border border-border bg-field" data-testid="open-prs-list">
          {all.map(pr => {
            const key = streamPrKey(pr)
            return (
              <PrRow key={key} projectId={projectId} pr={pr} stream={streams.get(key)} showRepo={showRepo} open={openKey === key} now={now} onToggle={() => setOpenKey(openKey === key ? null : key)} />
            )
          })}
        </ul>
      )}
    </div>
  )
}
