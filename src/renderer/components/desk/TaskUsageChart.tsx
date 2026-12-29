import React, { useEffect, useState } from 'react'
import type { Task } from '../../../shared/types'
import { cpuTone, formatCpu, formatMem, LOCAL_USAGE_HOST, memTone, type HostUsage, type ProcessUsage, type UsageTone } from '../../../shared/task-usage'
import { HISTORY_STEP_MS, taskUsage, taskUsageSeries, useTaskUsageSnapshot } from '../../taskUsage'

export const USAGE_TONE_CLS: Record<UsageTone, string> = {
  quiet: 'text-text-muted bg-border',
  warm: 'text-warn bg-[color-mix(in_srgb,var(--color-warn)_16%,transparent)]',
  hot: 'text-danger bg-[color-mix(in_srgb,var(--color-danger)_18%,transparent)]'
}

const TONE_TEXT: Record<UsageTone, string> = { quiet: 'text-text-muted', warm: 'text-warn', hot: 'text-danger' }

/**
 * A task's CPU and memory over the last two minutes, on its row's hover card.
 * Only once either is worth noticing (half a core, 1 GB): nothing on a quiet task.
 */
export default function TaskUsageChart({ task }: { task: Task }): React.ReactElement | null {
  const found = taskUsage(useTaskUsageSnapshot(), task)
  if (!found || (!cpuTone(found.usage.cpu) && !memTone(found.usage.rss))) return null
  return <UsageChart task={task} usage={found.usage} host={found.host} />
}

/** The clock, stepping with the samples while the chart is open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), HISTORY_STEP_MS)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

function UsageChart({ task, usage, host }: { task: Task; usage: ProcessUsage; host: HostUsage }): React.ReactElement {
  const now = useNow()
  const series = taskUsageSeries(task, now)
  const peakCpu = Math.max(...series.cpu)
  const peakRss = Math.max(...series.rss)
  return (
    <div className="flex flex-col gap-3 pt-2 border-t-[0.5px] border-hair tabular-nums" data-testid="desk-row-usage">
      <div className="flex items-baseline justify-between gap-3 text-text-subtle">
        <span>Last 2 minutes{host.id === LOCAL_USAGE_HOST ? '' : ` · ${host.label}`}</span>
        <span>{usage.procs === 1 ? '1 process' : `${usage.procs} processes`}</span>
      </div>
      <Metric
        label="CPU"
        value={formatCpu(usage.cpu)}
        detail={`${(usage.cpu / 100).toFixed(1)} of ${host.cores} cores · peak ${formatCpu(peakCpu)}`}
        values={series.cpu}
        // One core is the least the scale shows, so a calm task looks calm.
        max={Math.max(100, peakCpu)}
        maxLabel={formatCpu(Math.max(100, peakCpu))}
        tone={cpuTone(usage.cpu) ?? 'quiet'}
      />
      <Metric
        label="Memory"
        value={formatMem(usage.rss)}
        detail={`${host.totalMem > 0 ? `of ${formatMem(host.totalMem)} · ` : ''}peak ${formatMem(peakRss)}`}
        values={series.rss}
        max={Math.max(1024 ** 3, peakRss)}
        maxLabel={formatMem(Math.max(1024 ** 3, peakRss))}
        tone={memTone(usage.rss) ?? 'quiet'}
      />
    </div>
  )
}

const W = 264
const H = 40

function Metric({ label, value, detail, values, max, maxLabel, tone }: {
  label: string
  value: string
  detail: string
  values: number[]
  max: number
  maxLabel: string
  tone: UsageTone
}): React.ReactElement {
  const step = values.length > 1 ? W / (values.length - 1) : W
  const y = (v: number): number => H - 1 - (Math.min(v, max) / max) * (H - 4)
  // A step line: each sample holds until the next, as the samples do.
  let line = `M0 ${y(values[0] ?? 0).toFixed(1)}`
  values.forEach((v, i) => {
    if (i === 0) return
    line += ` H${(i * step).toFixed(1)} V${y(v).toFixed(1)}`
  })
  const lastY = y(values[values.length - 1] ?? 0)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-text">{label} <span className={`font-mono ${TONE_TEXT[tone]}`}>{value}</span></span>
        <span className="text-text-subtle truncate">{detail}</span>
      </div>
      <div className={`relative ${TONE_TEXT[tone]}`}>
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" aria-hidden="true" className="block overflow-visible">
          <line x1="0" y1="3" x2={W} y2="3" stroke="var(--color-hair)" strokeDasharray="2 3" />
          <line x1="0" y1={H - 0.5} x2={W} y2={H - 0.5} stroke="var(--color-hair)" />
          <path d={`${line} V${H} H0 Z`} fill="currentColor" opacity="0.16" />
          <path d={line} fill="none" stroke="currentColor" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
          <circle cx={W} cy={lastY} r="2.5" fill="currentColor" />
        </svg>
        <span className="absolute left-0 -top-0.5 text-[10px] leading-none text-text-subtle bg-surface pr-1">{maxLabel}</span>
      </div>
    </div>
  )
}
