import { landingTargetName } from '../../../shared/streams'
import React, { useLayoutEffect, useRef } from 'react'
import { Check, ChevronDown, ChevronRight, MoreHorizontal, Pin, PinOff, RefreshCw } from 'lucide-react'
import { agentOfTab, type GitDiffSummary, type Project, type Task } from '../../../shared/types'
import { formatLineCount } from '../../hooks/useTaskDiffSummaries'
import { formatShortcutForApp } from '../../../shared/shortcut-label'
import { backgroundLine, type AgentActivity } from '../../../shared/agent-activity'
import ProjectTileBadge from '../ProjectTileBadge'
import {
  inboxState,
  landingStatusLabel,
  type InboxEntry,
  type TaskActivitySummary
} from '../inbox'
import { finishedMark } from '../../../shared/inbox-state'
import type { InboxRename } from './deskInbox'
import { autopilotNeedsYou } from '../../../shared/autopilot'
import { prNeedsYou } from '../../../shared/stream-pr'
import { wakeHint } from './deskSnooze'
import type { TaskBackground } from './deskInbox'
import { YOUR_REVIEW_REASON } from '../../../shared/review'
import { afterBroken } from '../../../shared/task-plan'
import type { HoverAnchorProps } from './GraphHoverCard'
import AgentIcon from '../AgentIcon'
import { taskAgentLabel, taskAgentTab } from '../taskHeaderState'
import { taskSecretRequest, useSecretRequests } from '../../secretRequests'
import SecretPrompt from '../SecretPrompt'
import { playFinished, stampLeavingRow } from './whimsy'

/** Which list a row sits in; it decides the preview line and the hover actions. */
export type DeskRowKind = 'needsYou' | 'answered' | 'waiting' | 'working' | 'snoozed' | 'draft'

/** The newest activity among the task's status tabs, for the preview. */
export function bestActivity(entry: InboxEntry, activities: Record<string, AgentActivity>): AgentActivity | undefined {
  let best: AgentActivity | undefined
  for (const pane of entry.task.panes) {
    for (const tab of pane.tabs) {
      const activity = activities[tab.id]
      if (activity && (!best || activity.updatedAt > best.updatedAt)) best = activity
    }
  }
  return best
}

/**
 * The line under a row that needs you: what the agent asks, with an amber
 * lead-in. Other rows say nothing more here; the rest is on the hover card.
 */
function needLine(kind: DeskRowKind, entry: InboxEntry, agent: TaskActivitySummary, activity: AgentActivity | undefined, bubbled?: InboxEntry): {
  lead: string
  text: string | null
} | null {
  if (kind !== 'needsYou') return null
  // In Needs you only for a task it started: name that task.
  if (bubbled) return { lead: 'Needs you:', text: `its task “${bubbled.task.name}”` }
  const landing = landingStatusLabel(entry.task.landing, landingTargetName(entry.task, entry.stream.name))
  if (landing) return { lead: 'Couldn’t land:', text: landing }
  const waiting = activity?.waiting
  if (waiting?.kind === 'permission') return { lead: 'Wants to:', text: waiting.label.replace(/^Permission:\s*/, '') }
  if (waiting?.kind === 'question' || waiting?.kind === 'plan') return { lead: 'Asks:', text: activity?.lastAnswer ?? waiting.label }
  if (waiting?.kind === 'error') return { lead: 'Stopped:', text: waiting.label }
  if (waiting?.kind === 'secret') return { lead: 'Needs secret:', text: waiting.label }
  if (autopilotNeedsYou(entry.task) && entry.task.autopilot?.reason === YOUR_REVIEW_REASON) return { lead: 'Autopilot:', text: YOUR_REVIEW_REASON }
  if (autopilotNeedsYou(entry.task)) return { lead: 'Autopilot stopped:', text: entry.task.autopilot?.reason ?? null }
  // Behind the agent's own question, which holds it up now.
  if (prNeedsYou(entry.task) && entry.status !== 'attention') return { lead: 'CI failed:', text: entry.task.prAlert?.text ?? null }
  return { lead: 'Needs you:', text: agent.line ?? activity?.lastAnswer ?? null }
}

/** When a put-away task comes back, for the end of its row. */
function wakeLine(task: Task): string {
  if (task.queued) return afterBroken(task).length > 0 ? 'on hold' : 'queued'
  const inbox = inboxState(task)
  if (inbox.snoozeUntilAttention) return 'until it needs you'
  return typeof inbox.snoozedUntil === 'number' ? wakeHint(inbox.snoozedUntil, true) : ''
}

const actionCls = 'h-6 px-2 inline-flex items-center gap-1 rounded-md border-0 bg-transparent text-sm text-text cursor-pointer hover:bg-sel whitespace-nowrap transition-colors duration-(--motion-fast)'

export default function DeskRow({
  entry, kind, agent, activity, background = null, diff, selected, jumpNumber, checked = false, checking = false, pinned = false, offline = false, showTile = true, theme, onSelect, onCheck, onScopeProject, onContextMenu, onDone, onSnooze, onWake, onStopBackground, onTogglePin, onHover, rename, oneLine = false, dragging = false, onDragStart, onDragEnd, card, onNewTitle,
  depth = 0, childLine, bubbled, hideProject = false
}: {
  entry: InboxEntry
  kind: DeskRowKind
  agent: TaskActivitySummary
  activity: AgentActivity | undefined
  /** Working rows: the Background state, when the turn ended but its work still runs. */
  background?: TaskBackground | null
  /** Lines the task added and removed. */
  diff?: GitDiffSummary
  selected: boolean
  /** 1–9: ⌘ and this digit open the row; while ⌘ is held the number covers the row's meta. */
  jumpNumber?: number
  /** Ticked for a bulk action. */
  checked?: boolean
  /** Some row is ticked: the tile gives way to a checkbox. */
  checking?: boolean
  /** A pinned task: a pin beside its title. */
  pinned?: boolean
  /** Its project's DevTool server isn't online: the row is greyed. */
  offline?: boolean
  /** Settings → Show project icons: off leaves the project name to lead on its own. */
  showTile?: boolean
  theme: 'dark' | 'light'
  /** A click on the row; ⌘ and ⇧ held tick rows instead of opening (the column decides). */
  onSelect: (e: React.MouseEvent) => void
  /** The checkbox that stands in for the tile while some row is ticked. */
  onCheck: () => void
  /** The tile: narrow the column to this project. */
  onScopeProject: (project: Project) => void
  onContextMenu: (e: React.MouseEvent) => void
  onDone: () => void
  onSnooze: (e: React.MouseEvent) => void
  onWake: () => void
  /** ■ Stop on a Background row: ends the work still running. */
  onStopBackground?: () => void
  onHover: (taskId: string | null) => void
  /** The hover pin: a pinned task stays in the Inbox while its agent works. */
  onTogglePin?: () => void
  rename?: InboxRename
  /** A task started by the task above it: how many levels in. Nested rows drop the tile and the project. */
  depth?: number
  /** A task that started others: "2 of 3 done", and whether they show under it. */
  childLine?: { text: string; expanded: boolean; onToggle: () => void }
  /** In Needs you only because this task under it needs you. */
  bubbled?: InboxEntry
  /** Settings → Inbox → Rows: agent, title and project on one line. */
  oneLine?: boolean
  /** Being dragged into a folder. */
  dragging?: boolean
  onDragStart?: (e: React.DragEvent) => void
  onDragEnd?: () => void
  /** The hover card's handlers (`useHoverCard`). */
  card?: HoverAnchorProps<HTMLElement>
  /** ↻ beside the name while renaming: pick a title read from the conversation. */
  onNewTitle?: (at: { x: number; y: number }) => void
  /** Under its project's group head, or with the column scoped to it: the name would only repeat. */
  hideProject?: boolean
}): React.ReactElement {
  const { task, project, stream } = entry
  const nested = depth > 0
  const rowRef = useRef<HTMLDivElement>(null)
  // Layout cleanup runs while the row is still in the list: a closing one leaves its stamp there.
  useLayoutEffect(() => {
    const row = rowRef.current
    return () => stampLeavingRow(task.id, row)
  }, [task.id])
  // A landing being fixed reads as the landing, not as the work around it.
  const inBackground = kind === 'working' && background !== null && !entry.task.landing
  // An agent's request_secret: answered right here, whatever list the row is in.
  const secret = taskSecretRequest(useSecretRequests(), task.id)
  const need = secret
    ? secret.kind === 'approve'
      ? { lead: 'Allow secret:', text: secret.name }
      : { lead: 'Needs secret:', text: secret.reason ? `${secret.name} · ${secret.reason}` : secret.name }
    : needLine(kind, entry, agent, activity, bubbled)
  const agentTab = taskAgentTab(task)
  const agentIcon = <AgentIcon agent={agentTab ? agentOfTab(agentTab.type) : null} />
  const unread = entry.unread && kind !== 'working'
  // Its agent marked everything finished; a question or a landing of its own says more.
  const finished = secret || (kind !== 'answered' && kind !== 'waiting' && kind !== 'snoozed') ? null : finishedMark(task, entry.status)
  // Nothing to say above the title (project shown elsewhere, main stream): no meta line; the marks end the title line.
  const noPlace = (nested || hideProject) && !!stream.isMain
  const bareMeta = oneLine || noPlace
  const wake = kind === 'snoozed' ? wakeLine(task) : ''
  // State dots and lines changed: on the meta line, or at the end of the title line when there is none.
  const marks = (
    <span className={`${bareMeta ? `${oneLine && !noPlace ? '' : 'ml-auto'} self-center pl-1 text-xs text-text-muted` : ''} shrink-0 tabular-nums flex items-center gap-1.5 ${checking ? '' : 'group-hover:invisible group-has-[:focus-visible]:invisible'} ${jumpNumber !== undefined ? '[body.meta-held_&]:invisible' : ''}`}>
      {diff && (diff.added > 0 || diff.deleted > 0) && (
        <span className="font-mono" data-testid="desk-row-diff">
          <span className="text-running">+{formatLineCount(diff.added)}</span> <span className="text-crashed">−{formatLineCount(diff.deleted)}</span>
        </span>
      )}
      {wake && <span data-testid="desk-row-wake">{wake}</span>}
      {finished && <FinishedMark taskId={task.id} at={finished.at} short={oneLine} />}
      {kind === 'needsYou' && <Dot className="bg-needs" label="needs you" />}
      {/* Background work: a steady dot, since the agent itself is idle. */}
      {kind === 'working' && (inBackground
        ? <Dot className="bg-running" label="background" testId="desk-row-background" />
        : <Dot className="bg-running desk-pulse" label="working" />)}
      {unread && kind !== 'needsYou' && <Dot className="bg-answered" label="unread" />}
    </span>
  )
  const place = (
    <span className={`overflow-hidden text-ellipsis whitespace-nowrap min-w-0 ${oneLine ? 'text-xs text-text-muted' : ''}`} data-testid="desk-row-place">
      {nested || hideProject
        ? !stream.isMain && <span className="font-mono">{stream.name}</span>
        : <>
          <span className="font-medium text-text-muted">{project.name}</span>
          {!stream.isMain && <> › <span className="font-mono">{stream.name}</span></>}
        </>}
    </span>
  )
  // The project tile sits at the right end of the top line, not in a column of its own.
  const tile = showTile && !nested && !checking && (
    <button
      type="button"
      className={`shrink-0 flex p-0 border-0 bg-transparent cursor-pointer rounded-[5px] ${bareMeta ? 'self-center' : ''} group-hover:invisible group-has-[:focus-visible]:invisible ${jumpNumber !== undefined ? '[body.meta-held_&]:invisible' : ''}`}
      title={`Show only ${project.name}`}
      onClick={(e) => { e.stopPropagation(); onScopeProject(project) }}
      data-testid="desk-row-tile"
    >
      <ProjectTileBadge project={project} theme={theme} size={16} />
    </button>
  )
  return (
    <div
      ref={rowRef}
      className={[
        `group relative flex gap-3 mx-2 px-3 ${oneLine || nested ? '' : 'py-2.5'} rounded-[10px] items-start cursor-pointer`,
        'transition-colors duration-(--motion-fast)',
        checked ? 'bg-sel' : selected ? 'bg-row-sel shadow-[inset_0_0_0_0.5px_var(--color-border)]' : 'hover:bg-row-hover',
        offline ? 'opacity-55' : '',
        oneLine ? 'py-1.5' : nested ? 'py-2' : '',
        dragging ? 'opacity-40' : ''
      ].join(' ')}
      style={nested ? { marginLeft: 8 + depth * 22 } : undefined}
      onClick={rename ? undefined : onSelect}
      onContextMenu={onContextMenu}
      onMouseEnter={(e) => { onHover(task.id); if (!rename) card?.onMouseEnter(e) }}
      onMouseLeave={() => { onHover(null); card?.onMouseLeave() }}
      onMouseDown={card?.onMouseDown}
      draggable={!rename && !!onDragStart}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      data-testid="desk-row"
      data-task-id={task.id}
      data-kind={kind}
      data-checked={checked || undefined}
      data-depth={nested ? depth : undefined}
    >
      {/* The row's own action: a real button under the content, so Tab, Enter and Space and screen
          readers get "open this task" while the tile and hover actions stay buttons of their own.
          Its click bubbles to the row's onClick, which also takes ⌘/⇧ for ticking. */}
      {!rename && (
        <button
          type="button"
          className="absolute inset-0 w-full h-full p-0 m-0 rounded-[10px] border-0 bg-transparent cursor-pointer outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--color-border-focus)]"
          aria-label={`${task.name}, ${project.name}${agentTab ? `, ${taskAgentLabel(task)}` : ''}${kind === 'needsYou' ? ', needs you' : ''}${finished ? ', finished' : ''}${kind === 'needsYou' ? '' : unread ? ', unread' : kind === 'working' ? ', working' : kind === 'snoozed' ? ', snoozed' : ''}`}
          aria-current={selected ? 'true' : undefined}
          onKeyDown={(e) => {
            if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
              e.preventDefault()
              const r = e.currentTarget.getBoundingClientRect()
              onContextMenu({ ...e, clientX: r.left + 24, clientY: r.top + 24, preventDefault: () => {}, stopPropagation: () => {} } as unknown as React.MouseEvent)
            }
          }}
          data-testid="desk-row-open"
        />
      )}
      {jumpNumber !== undefined && (
        <span
          className="absolute right-3 top-2 z-10 min-w-6 h-5 px-1 flex items-center justify-center rounded-md border border-border-strong bg-surface-3 text-2xs font-semibold text-text tabular-nums pointer-events-none invisible [body.meta-held_&]:visible"
          aria-hidden="true"
          data-testid="desk-row-jump"
        >{formatShortcutForApp(`CmdOrCtrl+${jumpNumber}`)}</span>
      )}
      {checking ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={`Select ${task.name}`}
          className={[
            'relative z-[1] shrink-0 w-6 h-6 flex items-center justify-center p-0 rounded-md cursor-pointer border',
            checked ? 'bg-accent border-accent text-accent-ink' : 'bg-transparent border-border-strong text-transparent hover:border-text-muted'
          ].join(' ')}
          onClick={(e) => { e.stopPropagation(); onCheck() }}
          data-testid="desk-row-check"
        >
          <Check size={14} strokeWidth={3} />
        </button>
      ) : null}
      {/* Clicks fall through the text to the row's button; the controls inside stay clickable. */}
      <div className={`relative z-[1] flex-1 min-w-0 flex flex-col gap-[3px] ${rename ? '' : 'pointer-events-none [&_button]:pointer-events-auto [&_input]:pointer-events-auto [&_a]:pointer-events-auto [&_[data-usage]]:pointer-events-auto'}`}>
        {!bareMeta && <div className="flex justify-between gap-2 text-xs text-text-muted">
          <span className="flex items-center gap-1.5 min-w-0">{agentIcon}{place}</span>
          <span className="shrink-0 flex items-center gap-1.5">{marks}{tile}</span>
        </div>}
        {rename ? (
          <span className="flex items-center gap-1 min-w-0">
          <input
            autoFocus
            aria-label="Task name"
            className="bg-field border border-border-focus text-text text-base px-1 py-px rounded-sm outline-none w-full"
            value={rename.value}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => rename.onChange(e.target.value)}
            onBlur={rename.onSubmit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') rename.onSubmit()
              if (e.key === 'Escape') rename.onCancel()
            }}
          />
          {onNewTitle && (
            <button
              type="button"
              className="shrink-0 size-6 flex items-center justify-center rounded-md border-0 bg-transparent text-text-muted cursor-pointer hover:text-text hover:bg-sel"
              title="New title: pick one read from the conversation"
              aria-label="New title"
              // Keeps the field's focus, whose blur would submit it first.
              onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
              onClick={(e) => {
                e.stopPropagation()
                const r = e.currentTarget.getBoundingClientRect()
                rename.onCancel()
                onNewTitle({ x: r.left, y: r.bottom + 4 })
              }}
              data-testid="desk-row-new-title"
            ><RefreshCw size={12} aria-hidden="true" /></button>
          )}
          </span>
        ) : (
          <span className="flex items-center gap-1.5 min-w-0">
            {bareMeta && agentIcon}
            <span className={`text-base text-text overflow-hidden text-ellipsis whitespace-nowrap ${unread || kind === 'needsYou' ? 'font-semibold' : 'font-medium'}`} data-testid="desk-row-title">
              {task.name}
            </span>
            {pinned && <Pin size={11} className="shrink-0 text-text-subtle" role="img" aria-label="pinned" />}
            {oneLine && !noPlace && <span className="ml-auto shrink-0 max-w-[42%] flex">{place}</span>}
            {bareMeta && marks}
            {bareMeta && tile}
          </span>
        )}
        {need?.text && (
          <span className="text-sm leading-[1.45] text-text-muted line-clamp-2" data-testid="desk-row-preview">
            <span className="text-needs">{need.lead} </span>
            {need.text}
          </span>
        )}
        {secret && !rename && <SecretPrompt key={secret.id} request={secret} compact />}
        {childLine && (
          <button
            type="button"
            className="self-start flex items-center gap-1 p-0 bg-transparent border-0 text-xs text-text-muted cursor-pointer hover:text-text"
            title={childLine.expanded ? 'Hide the tasks it started' : 'Show the tasks it started'}
            aria-expanded={childLine.expanded}
            onClick={(e) => { e.stopPropagation(); childLine.onToggle() }}
            onMouseDown={(e) => e.stopPropagation()}
            data-testid="desk-row-children"
          >
            {childLine.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {childLine.text}
          </button>
        )}
      </div>
      <div
        className={`ui-pop-in absolute z-[2] right-2 top-1.5 hidden ${checking ? '' : 'group-hover:flex group-has-[:focus-visible]:flex'} items-center gap-px p-0.5 rounded-lg bg-field border-[0.5px] border-border-strong shadow-pop`}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button type="button" className={actionCls} title="Done: land the work and close (E)" onClick={onDone} data-testid="desk-row-done"><Check size={13} strokeWidth={2.5} />Done</button>
        {kind === 'draft' ? null : kind === 'snoozed'
          ? entry.task.queued
            ? <button type="button" className={actionCls} title="Start it now, alongside the other agents (W)" onClick={onWake} data-testid="desk-row-start-queued">Start now</button>
            : <button type="button" className={actionCls} title="Wake now (W)" onClick={onWake}>Wake</button>
          : <button type="button" className={actionCls} title="Snooze (S)" onClick={onSnooze} data-testid="desk-row-snooze">Snooze</button>}
        {inBackground && onStopBackground && (
          <button type="button" className={actionCls} title={`Stop the work running in the background: ${backgroundLine(background)}`} onClick={onStopBackground} data-testid="desk-row-stop">■ Stop</button>
        )}
        {onTogglePin && (
          <button
            type="button"
            className={actionCls}
            title={pinned ? 'Unpin' : 'Pin: stays in the Inbox while the agent works'}
            aria-label={pinned ? 'Unpin from Inbox' : 'Pin to Inbox'}
            aria-pressed={pinned}
            onClick={onTogglePin}
            data-testid="desk-row-pin"
          >
            {pinned ? <PinOff size={13} /> : <Pin size={13} />}
          </button>
        )}
        <button type="button" className={actionCls} aria-label="More" onClick={(e) => onContextMenu(e)}><MoreHorizontal size={13} /></button>
      </div>
    </div>
  )
}

function Dot({ className, label, testId }: { className: string; label: string; testId?: string }): React.ReactElement {
  return <span className={`relative w-[7px] h-[7px] rounded-full ${className}`} data-whimsy-dot role="img" aria-label={label} data-testid={testId} />
}

/** The agent marked its task finished (MCP `mark_done`). Not Done: that is the user's, and lands and closes it. */
function FinishedMark({ taskId, at, short }: { taskId: string; at: number; short: boolean }): React.ReactElement {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => playFinished(taskId, at, ref.current), [taskId, at])
  return (
    <span ref={ref} className="flex items-center gap-1 font-medium text-running whitespace-nowrap" title="Its agent says everything you asked for is finished. Done lands the work and closes the task" data-testid="desk-row-finished">
      <Check size={12} strokeWidth={2.75} aria-hidden="true" />{short ? <span className="sr-only">Finished</span> : 'Finished'}
    </span>
  )
}

/** The quiet "autopilot" mark: on a run still going, and on the Done row of a task Autopilot landed. */
export function AutopilotMark(): React.ReactElement {
  return (
    <span className="shrink-0 font-mono text-[10.5px] text-text-muted border border-border rounded px-1 leading-[15px]" title="Autopilot takes this task to Done by itself" data-testid="desk-autopilot-mark">
      autopilot
    </span>
  )
}
