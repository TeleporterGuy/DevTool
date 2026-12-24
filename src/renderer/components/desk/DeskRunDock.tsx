import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, ExternalLink, Play, RotateCw, ScrollText, Square, X } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { findStreamRunCommand, streamRunKey, type StreamRunAction } from '../../../shared/stream-run'
import {
  controlStreamRun, dismissStreamRunCrash, openStreamRunLogs, useAllStreamRuns, useDismissedStreamRunCrashes
} from '../../streamRuns'
import ProjectTileBadge from '../ProjectTileBadge'
import { formatRelativeAge, inboxApps, type InboxApp } from '../inbox'
import { dismissStreamPrResult, setOpenStreamPr, useAllStreamPrs, useDismissedPrResults } from '../../streamPrs'
import { streamPrVerdict } from '../../../shared/stream-pr'
import { PR_TONE } from './StreamPrStatus'
import { openBenchRun } from './benchState'
import { dockPrLine, dockPrs, loopProgress, runDockFolds, runLogTaskId, runningLoops, statusRunLabel, type DockLoop, type DockPr, type LoopSegment } from './statusBar'

/**
 * A run's log: in the Bench of its task, or of the task this window shows when
 * it is of the same project; else the logs window. The run dock and ⌘K.
 */
export function openRunLog(app: InboxApp, here: {
  selectedProjectId: string | null
  selectedTaskId: string | null
  switchToTask: (projectId: string, taskId: string) => void
}): void {
  const target = { projectId: app.project.id, streamId: app.stream.id, commandId: app.run.commandId }
  const taskId = runLogTaskId(app, { projectId: here.selectedProjectId, taskId: here.selectedTaskId })
  if (!taskId) {
    openStreamRunLogs(target)
    return
  }
  if (taskId !== here.selectedTaskId) here.switchToTask(app.project.id, taskId)
  openBenchRun(taskId, target)
}

/** The clock, every 30s: enough for "4m", "1h". */
function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

/**
 * The stream commands that run or crashed, the CI of streams' PRs and the Autopilot loops under way,
 * docked over the bottom of the Inbox column (they used to sit in the status
 * bar). Absent while nothing runs. A loop's row shows its rounds as a bar and
 * opens its task. A command's row opens its log; Restart and Stop while it runs, Run again and dismiss once
 * it crashed. More than three fold into a header that opens them.
 * `onHeight` lets the list leave room below its last row.
 */
export default function DeskRunDock({ onHeight }: { onHeight: (px: number) => void }): React.ReactElement | null {
  const { projects, selectedProjectId, selectedTaskId, switchToTask, selectProjectHome, effectiveTheme } = useApp()
  const projectIds = useMemo(() => projects.map(project => project.id), [projects])
  const runs = useAllStreamRuns(projectIds)
  const dismissed = useDismissedStreamRunCrashes()
  const apps = useMemo(() => inboxApps(projects, runs, dismissed), [projects, runs, dismissed])
  const loops = useMemo(() => runningLoops(projects), [projects])
  const prs = useAllStreamPrs(projectIds)
  const dismissedPrs = useDismissedPrResults()
  // A result leaves on its own after a while, so the clock runs while any PR is known.
  const now = useMinuteClock(apps.length > 0 || Object.values(prs).some(state => Object.keys(state.prs).length > 0))
  const ci = useMemo(() => dockPrs(projects, prs, dismissedPrs, now), [projects, prs, dismissedPrs, now])
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const rows = apps.length + loops.length + ci.length
  const visible = rows > 0
  const folds = runDockFolds(rows)
  const showRows = !folds || open

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) { onHeight(0); return }
    const report = (): void => onHeight(el.offsetHeight + 16)
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible, onHeight])

  if (!visible) return null
  const crashed = apps.filter(app => app.crashed).length
  const running = apps.length - crashed
  const ciNew = ci.filter(({ pr }) => pr.ci === 'new' || pr.ci === 'unknown').length
  const here = { selectedProjectId, selectedTaskId, switchToTask }

  return (
    <div
      ref={ref}
      role="region"
      aria-label="Running commands"
      className="absolute left-2 right-2 bottom-2 z-10 max-h-[50%] flex flex-col rounded-[10px] border border-hair bg-surface-2 shadow-[0_-10px_28px_rgba(0,0,0,0.35)] overflow-hidden text-xs"
      onClick={(e) => e.stopPropagation()}
      data-testid="desk-run-dock"
    >
      {folds && (
        <button
          type="button"
          className="shrink-0 flex items-center gap-2 px-2.5 py-2 bg-transparent border-0 text-left text-text-muted cursor-pointer hover:text-text"
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          data-testid="desk-run-dock-toggle"
        >
          <span className={`size-[7px] shrink-0 rounded-full ${crashed + ciNew > 0 ? 'bg-crashed' : 'bg-running'}`} />
          <span>
            {[
              loops.length > 0 && <span key="loops">{loops.length} {loops.length === 1 ? 'loop' : 'loops'}</span>,
              running > 0 && <span key="running">{running} running</span>,
              crashed > 0 && <span key="crashed" className="text-danger">{crashed} crashed</span>,
              ci.length > 0 && <span key="ci" className={ciNew > 0 ? 'text-danger' : ''}>{ci.length} CI</span>
            ].filter(Boolean).flatMap((part, i) => (i > 0 ? [' · ', part] : [part]))}
          </span>
          <span className="ml-auto text-text-subtle">{open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}</span>
        </button>
      )}
      {showRows && (
        <div className="min-h-0 overflow-y-auto">
          {loops.map((loop, index) => (
            <LoopRow
              key={loop.task.id}
              loop={loop}
              theme={effectiveTheme}
              divided={folds || index > 0}
              onOpen={() => switchToTask(loop.project.id, loop.task.id)}
            />
          ))}
          {ci.map((item, index) => (
            <PrRow
              key={`pr:${item.stream.id}`}
              item={item}
              now={now}
              theme={effectiveTheme}
              divided={folds || loops.length > 0 || index > 0}
              onOpen={() => { setOpenStreamPr(item.stream.id); selectProjectHome(item.project.id) }}
            />
          ))}
          {apps.map((app, index) => (
            <DockRow
              key={streamRunKey(app.stream.id, app.run.commandId)}
              app={app}
              now={now}
              theme={effectiveTheme}
              divided={folds || loops.length + ci.length > 0 || index > 0}
              onLog={() => openRunLog(app, here)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

const SEGMENT_CLASS: Record<LoopSegment['state'], string> = {
  pass: 'bg-running',
  short: 'bg-warn',
  reverted: 'bg-crashed opacity-60',
  current: 'bg-accent desk-pulse',
  todo: 'bg-hair'
}

const SEGMENT_WORDS: Record<LoopSegment['state'], string> = {
  pass: 'reached the target',
  short: 'short of the target',
  reverted: 'worse, reset to the best round',
  current: 'under way',
  todo: 'to come'
}

/** An Autopilot loop under way: its task, a bar of its rounds and what it does now. Opens the task. */
function LoopRow({ loop, theme, divided, onOpen }: {
  loop: DockLoop
  theme: 'dark' | 'light'
  divided: boolean
  onOpen: () => void
}): React.ReactElement | null {
  const { project, stream, task } = loop
  const progress = loopProgress(task)
  if (!progress) return null
  const where = stream.isMain ? project.name : `${project.name} › ${stream.name}`
  return (
    <div
      className={`flex items-center gap-2 px-2.5 py-1.5 cursor-pointer hover:bg-sel ${divided ? 'border-t-[0.5px] border-hair' : ''}`}
      title={`${where} · ${task.name}\n${progress.line}\nClick to open the task`}
      onClick={onOpen}
      data-testid="desk-status-loop"
    >
      <span className="size-[7px] shrink-0 rounded-full bg-accent desk-pulse" />
      <ProjectTileBadge project={project} theme={theme} size={20} />
      <span className="flex-1 min-w-0 flex flex-col gap-[3px]">
        <span className="text-text truncate">{task.name}</span>
        <span className="flex gap-[2px] h-[4px]" role="img" aria-label={progress.line}>
          {progress.segments.map(segment => (
            <span
              key={segment.round}
              className={`flex-1 min-w-[3px] rounded-full ${SEGMENT_CLASS[segment.state]}`}
              title={`Round ${segment.round}${segment.score !== undefined ? ` · ${segment.score}/10` : ''} · ${SEGMENT_WORDS[segment.state]}`}
            />
          ))}
        </span>
        <span className="truncate text-[11px] text-text-subtle">{progress.line}</span>
      </span>
    </div>
  )
}

/** A stream's PR and its CI. Opens the PR's details on the project page; a finished one can be dismissed. */
function PrRow({ item, now, theme, divided, onOpen }: {
  item: DockPr
  now: number
  theme: 'dark' | 'light'
  divided: boolean
  onOpen: () => void
}): React.ReactElement {
  const { project, stream, pr } = item
  const tone = PR_TONE[pr.ci]
  const where = stream.isMain ? project.name : `${project.name} › ${stream.name}`
  const line = dockPrLine(pr, now)
  return (
    <div
      className={`group flex items-center gap-2 px-2.5 py-1.5 cursor-pointer hover:bg-sel ${divided ? 'border-t-[0.5px] border-hair' : ''}`}
      title={`${where} · ${pr.title}\n${streamPrVerdict(pr)}\nClick for its checks`}
      onClick={onOpen}
      data-testid="desk-status-pr"
      data-ci={pr.ci}
    >
      <span className={`size-[7px] shrink-0 rounded-full ${tone.dot}`} />
      <ProjectTileBadge project={project} theme={theme} size={20} />
      <span className="flex-1 min-w-0 flex flex-col">
        <span className="text-text truncate">CI · PR {pr.number}</span>
        <span className={`truncate text-[11px] ${pr.ci === 'new' || pr.ci === 'unknown' ? 'text-danger' : 'text-text-subtle'}`}>{line}</span>
      </span>
      <span className="flex items-center gap-0.5 shrink-0 opacity-60 group-hover:opacity-100" onClick={(e) => e.stopPropagation()}>
        <DockButton title="Open on GitHub" onClick={() => void window.api.openExternal(pr.url)}><ExternalLink size={12} /></DockButton>
        {pr.ci !== 'running' && <DockButton title="Dismiss this result" onClick={() => dismissStreamPrResult(pr)}><X size={12} /></DockButton>}
      </span>
    </div>
  )
}

function DockRow({ app, now, theme, divided, onLog }: {
  app: InboxApp
  now: number
  theme: 'dark' | 'light'
  divided: boolean
  onLog: () => void
}): React.ReactElement {
  const { project, stream, run, crashed } = app
  const canRun = !!findStreamRunCommand(project, stream, run.commandId)
  const act = (action: StreamRunAction): void => { void controlStreamRun(project.id, stream.id, run.commandId, action, run.taskId) }
  const where = stream.isMain ? project.name : `${project.name} › ${stream.name}`
  const age = formatRelativeAge(now - (crashed ? run.endedAt ?? run.startedAt : run.startedAt))
  const when = crashed ? `Exited ${run.exitCode ?? '?'} · ${age === 'now' ? 'just now' : `${age} ago`}` : age === 'now' ? 'just started' : age
  return (
    <div
      className={`group flex items-center gap-2 px-2.5 py-1.5 cursor-pointer hover:bg-sel ${divided ? 'border-t-[0.5px] border-hair' : ''}`}
      title={`${statusRunLabel(app)}\n${run.command}\nClick for its log`}
      onClick={onLog}
      data-testid="desk-status-run"
      data-app-state={crashed ? 'crashed' : 'running'}
    >
      <span className={`size-[7px] shrink-0 rounded-full ${crashed ? 'bg-crashed' : 'bg-running'}`} />
      <ProjectTileBadge project={project} theme={theme} size={20} />
      <span className="flex-1 min-w-0 flex flex-col">
        <span className="font-mono text-text truncate">{run.name}</span>
        <span className={`truncate text-[11px] ${crashed ? 'text-danger' : 'text-text-subtle'}`}>{where} · {when}</span>
      </span>
      <span className="flex items-center gap-0.5 shrink-0 opacity-60 group-hover:opacity-100" onClick={(e) => e.stopPropagation()}>
        <DockButton title="Show its log" onClick={onLog}><ScrollText size={12} /></DockButton>
        {crashed ? (
          <>
            <DockButton title={canRun ? `Run ${run.name} again` : 'This command is no longer set'} disabled={!canRun} onClick={() => act('start')}><Play size={12} /></DockButton>
            <DockButton title="Dismiss until it runs again" onClick={() => dismissStreamRunCrash(stream.id, run)}><X size={12} /></DockButton>
          </>
        ) : (
          <>
            {canRun && <DockButton title={`Restart ${run.name}`} onClick={() => act('restart')}><RotateCw size={12} /></DockButton>}
            <DockButton title={`Stop ${run.name}`} onClick={() => act('stop')}><Square size={12} /></DockButton>
          </>
        )}
      </span>
    </div>
  )
}

function DockButton({ title, disabled, onClick, children }: {
  title: string
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}): React.ReactElement {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className="flex items-center justify-center size-6 rounded-md bg-transparent border-0 text-text-muted cursor-pointer hover:text-text hover:bg-sel disabled:opacity-40 disabled:cursor-default"
    >
      {children}
    </button>
  )
}
