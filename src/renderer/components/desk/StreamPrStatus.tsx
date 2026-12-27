import React, { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, ExternalLink, GitPullRequest, RefreshCw } from 'lucide-react'
import { streamPrJobLine, streamPrKey, streamPrShort, streamPrVerdict, type StreamPr, type StreamPrCi, type StreamPrJob, type StreamPrProblem } from '../../../shared/stream-pr'
import { formatRelativeAge, formatWaitTime } from '../inbox'
import { compareStreamPr, refreshStreamPrs } from '../../streamPrs'

/** Green passed, amber red before this PR too, red new or undecided, grey under way. */
export const PR_TONE: Record<StreamPrCi, { dot: string; text: string; border: string }> = {
  none: { dot: 'bg-border-strong', text: 'text-text-muted', border: 'border-border-strong' },
  running: { dot: 'bg-status-working desk-pulse', text: 'text-text-muted', border: 'border-border-strong' },
  passed: { dot: 'bg-running', text: 'text-running', border: 'border-[color-mix(in_srgb,var(--color-running)_45%,transparent)]' },
  known: { dot: 'bg-needs', text: 'text-needs', border: 'border-[color-mix(in_srgb,var(--color-needs)_45%,transparent)]' },
  new: { dot: 'bg-crashed', text: 'text-crashed', border: 'border-[color-mix(in_srgb,var(--color-crashed)_45%,transparent)]' },
  unknown: { dot: 'bg-crashed', text: 'text-crashed', border: 'border-[color-mix(in_srgb,var(--color-crashed)_45%,transparent)]' }
}

/** A PR's colours; grey while its checks aren't loaded. */
export const prTone = (pr: StreamPr): (typeof PR_TONE)[StreamPrCi] => PR_TONE[pr.uncompared && pr.jobs.length === 0 ? 'none' : pr.ci]

const PROBLEM: Record<StreamPrProblem, { label: string; title: string }> = {
  'no-gh': { label: 'PR status needs gh', title: 'Install the GitHub CLI (gh) and sign in with "gh auth login" to see pull requests and CI here' },
  'signed-out': { label: 'PR status: signed out', title: 'Run "gh auth login" in a terminal to see pull requests and CI here' }
}

/** Why no PR shows, on the main stream's row only. */
export function StreamPrProblemNote({ problem }: { problem: StreamPrProblem }): React.ReactElement {
  return <span className="shrink-0 text-xs text-text-subtle" title={PROBLEM[problem].title} data-testid="stream-pr-problem">{PROBLEM[problem].label}</span>
}

/** "PR 9 · 1 new failure", in its state's colour. `open` is set where the chip opens the details below it. */
export function StreamPrChip({ pr, open, onClick }: { pr: StreamPr; open?: boolean; onClick: () => void }): React.ReactElement {
  const tone = PR_TONE[pr.ci]
  return (
    <button
      type="button"
      className={`shrink-0 inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border bg-transparent text-xs cursor-pointer whitespace-nowrap hover:bg-sel transition-colors duration-(--motion-fast) [-webkit-app-region:no-drag] ${tone.border} ${tone.text}`}
      title={`${pr.title}\n${pr.head} → ${pr.repo} ${pr.baseBranch}\n${streamPrVerdict(pr)}`}
      aria-expanded={open}
      onClick={onClick}
      data-testid="stream-pr-chip"
      data-ci={pr.ci}
    >
      <GitPullRequest size={12} className={pr.ci === 'running' ? 'desk-pulse' : ''} />
      <span className="tabular-nums">PR {pr.number}{pr.isDraft ? ' (draft)' : ''} · {streamPrShort(pr)}</span>
      {open !== undefined && (open ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
    </button>
  )
}

function jobDot(job: StreamPrJob): string {
  switch (job.state) {
    case 'running': return PR_TONE.running.dot
    case 'passed': return PR_TONE.passed.dot
    case 'failed': return job.known ? PR_TONE.known.dot : PR_TONE.new.dot
    default: return PR_TONE.none.dot
  }
}

function JobRow({ job, now }: { job: StreamPrJob; now: number }): React.ReactElement {
  const line = job.state === 'running' && job.startedAt ? `Running · ${formatWaitTime(now - job.startedAt)}` : streamPrJobLine(job)
  const url = job.url
  return (
    <div className="flex flex-col gap-1 py-1.5 border-t border-hair" data-testid="stream-pr-job">
      <div className="flex items-center gap-2 min-w-0">
        <span className={`size-[7px] shrink-0 rounded-full ${jobDot(job)}`} />
        {url
          ? <button type="button" className="w-[190px] shrink-0 truncate p-0 bg-transparent border-0 text-left text-xs text-text cursor-pointer hover:underline" title={`${job.name}\nOpen its page`} onClick={() => void window.api.openExternal(url)}>{job.name}</button>
          : <span className="w-[190px] shrink-0 truncate" title={job.name}>{job.name}</span>}
        <span className="min-w-0 truncate text-text-muted" title={line}>{line}</span>
      </div>
      {job.newFailures && job.newFailures.length > 0 && (
        <ul className="m-0 pl-[15px] list-none flex flex-col gap-0.5">
          {job.newFailures.map(name => <li key={name} className="font-mono text-2xs text-crashed truncate" title={name}>{name}</li>)}
          {(job.newCount ?? 0) > job.newFailures.length && <li className="text-2xs text-text-subtle">and {(job.newCount ?? 0) - job.newFailures.length} more</li>}
        </ul>
      )}
    </div>
  )
}

/**
 * A PR's details under its row: from where to where, the verdict, and each job
 * against the base commit. Opening them compares failures nobody compared yet.
 */
export function StreamPrDetails({ projectId, pr }: { projectId: string; pr: StreamPr }): React.ReactElement {
  const [now, setNow] = useState(() => Date.now())
  const [checking, setChecking] = useState(false)
  useEffect(() => {
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 10_000)
    return () => window.clearInterval(id)
  }, [pr])
  const refresh = (): void => {
    setChecking(true)
    void refreshStreamPrs(projectId).finally(() => setChecking(false))
  }
  const [comparing, setComparing] = useState(false)
  const latest = useRef(pr)
  latest.current = pr
  const wanted = pr.uncompared ? `${streamPrKey(pr)}@${pr.headSha}` : null
  useEffect(() => {
    if (!wanted) return
    let gone = false
    setComparing(true)
    void compareStreamPr(projectId, latest.current).finally(() => { if (!gone) setComparing(false) })
    return () => { gone = true }
  }, [projectId, wanted])
  const verdict = comparing && pr.uncompared
    ? pr.jobs.length === 0 ? 'Loading its checks…' : `CI failed; comparing with ${pr.baseBranch}…`
    : streamPrVerdict(pr)
  const age = formatRelativeAge(now - pr.checkedAt)
  const foot = [
    pr.compareNote ?? (pr.baseSha && `Compared with ${pr.baseSha.slice(0, 7)}`),
    `checked ${age === 'now' ? 'just now' : `${age} ago`}`
  ].filter(Boolean).join(' · ')
  return (
    <div className="w-full max-w-[760px] rounded-[10px] border border-border bg-field px-4 py-3 text-xs" data-testid="stream-pr-details" data-ci={pr.ci}>
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
          <span className="text-sm font-medium text-text truncate" title={pr.title}>{pr.title}</span>
          <span className="text-text-muted truncate">
            PR {pr.number}{pr.isDraft ? ' (draft)' : ''} · <span className="font-mono">{pr.head}</span> → <span className="font-mono">{pr.repo}</span> {pr.baseBranch}
          </span>
        </div>
        <button
          type="button"
          className="shrink-0 flex items-center justify-center size-6 rounded-md bg-transparent border-0 text-text-muted cursor-pointer hover:text-text hover:bg-sel disabled:opacity-50 disabled:cursor-default"
          title="Check again now"
          aria-label="Check again now"
          disabled={checking}
          onClick={refresh}
          data-testid="stream-pr-refresh"
        >
          <RefreshCw size={13} className={checking ? 'animate-spin' : ''} />
        </button>
      </div>
      <div className={`py-2 font-medium ${prTone(pr).text}`} data-testid="stream-pr-verdict">{verdict}</div>
      {pr.jobs.map((job, i) => <JobRow key={`${job.name}:${i}`} job={job} now={now} />)}
      <div className="flex items-center gap-3 pt-2 border-t border-hair">
        <span className="flex-1 min-w-0 truncate text-text-subtle" title={foot}>{foot}</span>
        <button
          type="button"
          className="shrink-0 inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border-strong bg-transparent text-xs text-text cursor-pointer hover:bg-sel"
          onClick={() => void window.api.openExternal(pr.url)}
          data-testid="stream-pr-open"
        >
          <ExternalLink size={12} /> Open on GitHub
        </button>
      </div>
    </div>
  )
}
