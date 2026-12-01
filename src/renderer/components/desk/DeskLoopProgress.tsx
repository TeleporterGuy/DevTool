import React, { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Eye } from 'lucide-react'
import type { LoopJudge, Project, Task, TaskLoop } from '../../../shared/types'
import {
  evidenceByLabel,
  evidenceRounds,
  formatScore,
  JUDGE_LABEL,
  loopReport,
  metricRows,
  metricTrend,
  roundShots,
  type MetricRow
} from '../../../shared/loop'
import { findTaskInProject } from '../../../shared/streams'
import { loopResumable } from '../../../shared/autopilot'
import MarkdownPreview from '../MarkdownPreview'
import { useApp } from '../../context/AppContext'
import { loopProgress, type LoopSegment } from './statusBar'

/**
 * A loop's progress over its task: always a strip (each round's score, what
 * happens now, the judge to watch), and opened, everything the loop has shown:
 * the scores against the target, before/after screenshots, the numbers per
 * round, the latest findings and the rubric.
 */
export default function DeskLoopProgress({ project, task }: { project: Project; task: Task }): React.ReactElement | null {
  const { switchToTask } = useApp()
  const [open, setOpen] = useState(false)
  const loop = task.autopilot?.loop
  const progress = loop ? loopProgress(task) : null
  const now = useNow(loop?.judging ? 30_000 : null)
  if (!loop || !progress || !task.autopilot) return null
  const stopped = task.autopilot.phase === 'stopped'
  const judging = loop.judging
  const judge = judging ? findTaskInProject(project, judging.taskId) : undefined
  const since = judging ? elapsed(now - judging.startedAt) : null
  const resume = loopResumable(task.autopilot) ? ' · write to the task to go on' : ''
  const line = stopped ? `Stopped · ${progress.line.split(' · ').slice(0, 2).join(' · ')}${resume}` : progress.line + (since ? ` · ${since}` : '')
  const shown = (loop.evidence ?? []).some(e => e.shots.length > 0 || e.metrics.length > 0)

  return (
    <div className="shrink-0 border-b-[0.5px] border-border bg-surface" data-testid="desk-loop-progress">
      <div className="flex items-center gap-3 h-[40px] px-3 text-sm select-none">
        <button
          type="button"
          className="flex items-center gap-1.5 shrink-0 bg-transparent border-0 p-0 cursor-pointer text-text font-medium"
          aria-expanded={open}
          title={open ? 'Hide the loop' : 'Show the loop: scores, screenshots, numbers, findings'}
          onClick={() => setOpen(!open)}
          data-testid="desk-loop-toggle"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span className={`size-[7px] rounded-full ${stopped ? 'bg-text-subtle' : 'bg-accent desk-pulse'}`} />
          Loop
        </button>
        <Segments segments={progress.segments} target={loop.target} />
        <span className="min-w-0 truncate text-text-muted" title={stopped ? task.autopilot.reason : undefined}>{line}</span>
        {shown && !open && <span className="shrink-0 text-xs text-text-subtle">screenshots &amp; numbers inside</span>}
        <span className="flex-1" />
        {judge && judging && (
          <button
            type="button"
            className="shrink-0 h-[24px] px-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-transparent text-xs text-text-muted cursor-pointer hover:text-text hover:bg-sel"
            title={`Open the ${JUDGE_LABEL[judging.agent]} judge's task to see what it is checking`}
            onClick={() => switchToTask(project.id, judge.id)}
            data-testid="desk-loop-watch-judge"
          >
            <Eye size={12} /> Watch {JUDGE_LABEL[judging.agent]}
          </button>
        )}
      </div>
      {open && <LoopDetails task={task} loop={loop} />}
    </div>
  )
}

const SEGMENT_CLASS: Record<LoopSegment['state'], string> = {
  pass: 'bg-running text-[#0e1a11]',
  short: 'bg-warn text-[#231806]',
  reverted: 'bg-crashed/60 text-[#1d0d09]',
  current: 'bg-accent/25 text-text desk-pulse',
  todo: 'bg-hair text-transparent'
}

/** One block per round with its score in it; the current round pulses. */
function Segments({ segments, target }: { segments: LoopSegment[]; target: number }): React.ReactElement {
  return (
    <span className="flex gap-[3px] shrink-0" role="img" aria-label={`Rounds, target ${target}`}>
      {segments.map(segment => (
        <span
          key={segment.round}
          className={`h-[18px] min-w-[18px] px-[3px] rounded-[4px] flex items-center justify-center font-mono text-[10px] font-semibold ${SEGMENT_CLASS[segment.state]}`}
          title={`Round ${segment.round}${segment.score !== undefined ? ` · ${formatScore(segment.score)}/10` : ''}${segment.state === 'reverted' ? ' · reset to the best round' : ''}`}
        >
          {segment.score !== undefined ? formatScore(segment.score) : segment.state === 'current' ? '…' : ''}
        </span>
      ))}
    </span>
  )
}

function LoopDetails({ task, loop }: { task: Task; loop: TaskLoop }): React.ReactElement {
  const { effectiveTheme } = useApp()
  const [report, setReport] = useState(false)
  const latest = latestFindings(loop)
  return (
    <div className="max-h-[60vh] overflow-y-auto px-4 pb-4 flex flex-col gap-5 text-sm" data-testid="desk-loop-details">
      <ScoreChart loop={loop} />
      <ShotCompare task={task} loop={loop} />
      <MetricTable loop={loop} />
      {latest && (
        <section>
          <h3 className="m-0 mb-1.5 text-xs font-semibold uppercase tracking-wide text-text-subtle">
            Latest findings · round {latest.round} · {JUDGE_LABEL[latest.judge]} {formatScore(latest.score)}/10
          </h3>
          <MarkdownPreview content={latest.findings} effectiveTheme={effectiveTheme} variant="flow" fontSize={13} />
        </section>
      )}
      <section>
        <button
          type="button"
          className="flex items-center gap-1 bg-transparent border-0 p-0 cursor-pointer text-xs font-semibold uppercase tracking-wide text-text-subtle hover:text-text"
          aria-expanded={report}
          onClick={() => setReport(!report)}
        >
          {report ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Rubric and every round&apos;s findings
        </button>
        {report && <div className="mt-2"><MarkdownPreview content={loopReport(task)} effectiveTheme={effectiveTheme} variant="flow" fontSize={13} /></div>}
      </section>
    </div>
  )
}

function latestFindings(loop: TaskLoop): { round: number; judge: LoopJudge; score: number; findings: string } | null {
  for (const round of [...loop.history].reverse()) {
    const score = [...round.scores].reverse().find(s => s.findings)
    if (score) return { round: round.round, judge: score.judge, score: score.score, findings: score.findings }
  }
  return null
}

// ---- score chart ---------------------------------------------------------------------

const JUDGE_COLOR: Record<LoopJudge, string> = { codex: 'var(--color-accent)', claude: '#8fa8d8' }

/** Each judge's score per round against the target line. */
function ScoreChart({ loop }: { loop: TaskLoop }): React.ReactElement | null {
  if (loop.history.length === 0) return null
  const W = 560, H = 132, left = 26, right = 12, top = 10, bottom = 22
  const x = (round: number): number => left + (round / Math.max(1, loop.rounds)) * (W - left - right)
  const y = (score: number): number => top + (1 - score / 10) * (H - top - bottom)
  const series = loop.judges.map(judge => ({
    judge,
    points: loop.history.flatMap(r => {
      const s = r.scores.find(sc => sc.judge === judge)
      return s ? [{ round: r.round, score: s.score, reverted: !!r.reverted }] : []
    })
  })).filter(s => s.points.length > 0)
  return (
    <section>
      <h3 className="m-0 mt-1 mb-1.5 text-xs font-semibold uppercase tracking-wide text-text-subtle">
        Scores · target {loop.target}{loop.best ? ` · best ${formatScore(loop.best.score)} (${loop.best.round === 0 ? 'original' : `round ${loop.best.round}`})` : ''}
      </h3>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full max-w-[640px] h-auto block" role="img" aria-label="Score per round">
        {[0, 5, 10].map(v => (
          <g key={v}>
            <line x1={left} x2={W - right} y1={y(v)} y2={y(v)} stroke="var(--color-hair)" />
            <text x={left - 6} y={y(v) + 3} textAnchor="end" fontSize="9" fill="var(--color-text-subtle)">{v}</text>
          </g>
        ))}
        <line x1={left} x2={W - right} y1={y(loop.target)} y2={y(loop.target)} stroke="var(--color-running)" strokeDasharray="4 3" />
        <text x={W - right} y={y(loop.target) - 4} textAnchor="end" fontSize="9" fill="var(--color-running)">target {loop.target}</text>
        {Array.from({ length: loop.rounds + 1 }, (_, round) => (
          <text key={round} x={x(round)} y={H - 6} textAnchor="middle" fontSize="9" fill={round === loop.round ? 'var(--color-text)' : 'var(--color-text-subtle)'}>
            {round === 0 ? 'orig' : round}
          </text>
        ))}
        {series.map(({ judge, points }) => (
          <g key={judge}>
            <polyline
              fill="none"
              stroke={JUDGE_COLOR[judge]}
              strokeWidth="1.5"
              points={points.map(p => `${x(p.round)},${y(p.score)}`).join(' ')}
            />
            {points.map(p => (
              <g key={p.round}>
                <circle cx={x(p.round)} cy={y(p.score)} r="3.5" fill={p.reverted ? 'var(--color-surface)' : JUDGE_COLOR[judge]} stroke={JUDGE_COLOR[judge]} strokeWidth="1.5">
                  <title>{`Round ${p.round} · ${JUDGE_LABEL[judge]} ${formatScore(p.score)}/10${p.reverted ? ' · reset' : ''}`}</title>
                </circle>
                <text x={x(p.round)} y={Math.abs(p.score - loop.target) < 1 && p.score < loop.target ? y(p.score) + 14 : y(p.score) - 7} textAnchor="middle" fontSize="9" fill="var(--color-text-muted)">{formatScore(p.score)}</text>
              </g>
            ))}
          </g>
        ))}
      </svg>
      {series.length > 1 && (
        <div className="flex gap-3 mt-1 text-xs text-text-subtle">
          {series.map(s => <span key={s.judge} className="flex items-center gap-1"><span className="size-2 rounded-full" style={{ background: JUDGE_COLOR[s.judge] }} />{JUDGE_LABEL[s.judge]}</span>)}
        </div>
      )}
    </section>
  )
}

// ---- screenshots ---------------------------------------------------------------------

/** Before (the original state) next to a round the user picks, matched by caption. */
function ShotCompare({ task, loop }: { task: Task; loop: TaskLoop }): React.ReactElement {
  const rounds = useMemo(() => evidenceRounds(loop).filter(r => roundShots(loop, r).length > 0), [loop])
  const later = rounds.filter(r => r > 0)
  const [picked, setPicked] = useState<number | null>(null)
  const after = picked !== null && rounds.includes(picked) ? picked : later.at(-1) ?? null
  const before = rounds.includes(0) ? 0 : null
  if (rounds.length === 0) {
    return (
      <section>
        <h3 className="m-0 mb-1 text-xs font-semibold uppercase tracking-wide text-text-subtle">Screenshots</h3>
        <p className="m-0 text-xs text-text-subtle">None yet. The agent and the judges are asked to attach screenshots of the screens they work on (and the numbers they measure) each round; they show here.</p>
      </section>
    )
  }
  const beforeShots = before !== null ? roundShots(loop, before) : []
  const afterShots = after !== null ? roundShots(loop, after) : []
  const captions = [...new Set([...afterShots, ...beforeShots].map(s => s.caption.toLowerCase()))]
  const find = (shots: typeof afterShots, key: string): (typeof afterShots)[number] | undefined => shots.find(s => s.caption.toLowerCase() === key)
  return (
    <section>
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <h3 className="m-0 text-xs font-semibold uppercase tracking-wide text-text-subtle">Screenshots</h3>
        {later.length > 1 && (
          <span className="flex gap-1">
            {later.map(r => (
              <button
                key={r}
                type="button"
                className={`h-[20px] px-1.5 rounded-[4px] border-0 cursor-pointer text-xs ${r === after ? 'bg-sel text-text' : 'bg-transparent text-text-muted hover:text-text'}`}
                onClick={() => setPicked(r)}
              >round {r}</button>
            ))}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-4">
        {captions.map(key => {
          const a = find(beforeShots, key)
          const b = find(afterShots, key)
          const caption = (b ?? a)!.caption
          return (
            <figure key={key} className="m-0">
              <figcaption className="mb-1 text-xs text-text-muted">{caption}</figcaption>
              <div className={`grid gap-2 ${before !== null && after !== null ? 'grid-cols-2' : 'grid-cols-1'}`}>
                {before !== null && <Shot taskId={task.id} shot={a} label="Before" by={a ? evidenceByLabel(a.by) : undefined} />}
                {after !== null && <Shot taskId={task.id} shot={b} label={`Round ${after}`} by={b ? evidenceByLabel(b.by) : undefined} />}
              </div>
            </figure>
          )
        })}
      </div>
    </section>
  )
}

const shotCache = new Map<string, Promise<string | null>>()

function useShot(taskId: string, file: string | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!file) { setUrl(null); return }
    const key = `${taskId}/${file}`
    let promise = shotCache.get(key)
    if (!promise) {
      promise = window.api.loopShotRead(taskId, file).catch(() => null)
      shotCache.set(key, promise)
    }
    let live = true
    void promise.then(value => { if (live) setUrl(value) })
    return () => { live = false }
  }, [taskId, file])
  return url
}

function Shot({ taskId, shot, label, by }: { taskId: string; shot?: { file: string; caption: string }; label: string; by?: string }): React.ReactElement {
  const url = useShot(taskId, shot?.file)
  const [zoom, setZoom] = useState(false)
  useEffect(() => {
    if (!zoom) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setZoom(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoom])
  return (
    <div className="min-w-0">
      <div className="mb-0.5 text-[11px] text-text-subtle">{label}{by ? ` · by ${by}` : ''}</div>
      {!shot ? (
        <div className="h-[80px] rounded-md border border-dashed border-border flex items-center justify-center text-xs text-text-subtle">not captured</div>
      ) : url ? (
        <img
          src={url}
          alt={`${shot.caption}, ${label}`}
          className="block w-full h-auto max-h-[320px] object-contain object-left-top rounded-md border border-border cursor-zoom-in bg-surface-2"
          onClick={() => setZoom(true)}
        />
      ) : (
        <div className="h-[80px] rounded-md border border-border bg-surface-2" />
      )}
      {zoom && url && shot && (
        <div className="fixed inset-0 z-50 bg-black/80 flex flex-col items-center justify-center p-6 cursor-zoom-out" onClick={() => setZoom(false)}>
          <img src={url} alt={shot.caption} className="max-w-full max-h-[calc(100%-28px)] object-contain" />
          <div className="mt-2 text-sm text-white/80">{shot.caption} · {label}</div>
        </div>
      )}
    </div>
  )
}

// ---- numbers -------------------------------------------------------------------------

/** Each measured number per round, and its change from the first round it was measured in. */
function MetricTable({ loop }: { loop: TaskLoop }): React.ReactElement | null {
  const rows = metricRows(loop)
  if (rows.length === 0) return null
  const rounds = [...new Set(rows.flatMap(r => Object.keys(r.values).map(Number)))].sort((a, b) => a - b)
  return (
    <section>
      <h3 className="m-0 mb-1.5 text-xs font-semibold uppercase tracking-wide text-text-subtle">Numbers</h3>
      <div className="overflow-x-auto">
        <table className="text-xs border-collapse">
          <thead>
            <tr className="text-text-subtle">
              <th className="text-left font-medium pr-4 py-1">Metric</th>
              {rounds.map(r => <th key={r} className="text-right font-medium px-2 py-1">{r === 0 ? 'Before' : `R${r}`}</th>)}
              <th className="text-right font-medium pl-3 py-1">Change</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => <MetricLine key={row.name} row={row} rounds={rounds} />)}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function MetricLine({ row, rounds }: { row: MetricRow; rounds: number[] }): React.ReactElement {
  const measured = rounds.filter(r => row.values[r] !== undefined)
  const first = measured.length > 0 ? row.values[measured[0]] : undefined
  const last = measured.length > 1 ? row.values[measured.at(-1)!] : undefined
  const trend = first !== undefined && last !== undefined ? metricTrend(row, first, last) : 0
  const change = first !== undefined && last !== undefined
    ? first !== 0 ? `${last > first ? '+' : ''}${(((last - first) / Math.abs(first)) * 100).toFixed(0)}%` : `${last > first ? '+' : ''}${fmt(last - first)}`
    : ''
  return (
    <tr className="border-t-[0.5px] border-hair">
      <td className="pr-4 py-1 text-text">{row.name}{row.unit ? <span className="text-text-subtle"> ({row.unit})</span> : null}</td>
      {rounds.map(r => <td key={r} className="text-right px-2 py-1 font-mono text-text-muted">{row.values[r] !== undefined ? fmt(row.values[r]) : '–'}</td>)}
      <td className={`text-right pl-3 py-1 font-mono ${trend > 0 ? 'text-running' : trend < 0 ? 'text-crashed' : 'text-text-subtle'}`}>{change}</td>
    </tr>
  )
}

function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

// ---- time ----------------------------------------------------------------------------

function useNow(every: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (every === null) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), every)
    return () => clearInterval(id)
  }, [every])
  return now
}

function elapsed(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return 'just started'
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}
