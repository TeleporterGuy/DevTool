import React, { useEffect, useState } from 'react'
import { confirmAction } from '../../confirmAction'
import { Check, ChevronDown, Clock, Pin } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { pinnedItemKey, type PinnedItem, type Project, type Task } from '../../../shared/types'
import { canLandTask, useLandingOp } from '../../taskLanding'
import { useTaskLandingActions } from '../useTaskLandingActions'
import { canPushStream } from '../menus/EntityMenus'
import { landingTargetName, findStreamOfTask } from '../../../shared/streams'
import { StreamPrChip } from './StreamPrStatus'
import { setOpenStreamPr, useAllStreamPrs } from '../../streamPrs'
import { streamPrKey } from '../../../shared/stream-pr'
import { autopilotActive, autopilotLine } from '../../../shared/autopilot'
import { useMenuPosition, type MenuAnchor } from '../../hooks/useMenuPosition'
import { useCloseTask } from '../sidebar/useCloseTask'
import { isSnoozed } from '../inbox'
import { formatShortcutForApp } from '../../../shared/shortcut-label'
import { useDeskDone } from './useDeskDone'
import DeskSnoozeMenu, { type DeskSnoozeRequest } from './DeskSnoozeMenu'
import { ScheduleModal } from './DeskSchedules'
import { useAllTabStatuses } from '../../context/TabStatusContext'
import { childProgress, childProgressLine, delegationTree, statusFrom, waitingLine, waitingOnChildren } from '../../../shared/delegation'

const ghostCls = 'shrink-0 h-[26px] px-2.5 rounded-[7px] border border-border bg-field text-sm font-medium text-text cursor-pointer shadow-(--shadow-raise) hover:border-border-strong hover:bg-row-hover [-webkit-app-region:no-drag] transition-colors duration-(--motion-fast)'

/**
 * Left of the task menu in the desk's task header: the Autopilot pill and
 * Snooze (Wake while snoozed). Lines changed live on the sidebar row only.
 */
export function DeskTaskTools({ project, task }: { project: Project; task: Task }): React.ReactElement {
  const { snoozeTask, unsnoozeTask, endAutopilot, switchToTask, selectProjectHome, pinnedItems, togglePinnedItem } = useApp()
  const stream = findStreamOfTask(project, task.id)
  const pin: PinnedItem | null = stream ? { type: 'task', projectId: project.id, streamId: stream.id, taskId: task.id } : null
  const pinned = !!pin && (pinnedItems ?? []).some(item => pinnedItemKey(item) === pinnedItemKey(pin))
  const [snoozeAt, setSnoozeAt] = useState<DeskSnoozeRequest | null>(null)
  const [editSchedule, setEditSchedule] = useState(false)
  const snoozed = isSnoozed(task, Date.now())
  const schedule = task.scheduledFrom ? project.schedules?.find(s => s.id === task.scheduledFrom!.scheduleId) : undefined
  const statuses = useAllTabStatuses()
  // Tasks this one started, and the open task that started it.
  const tree = delegationTree([project])
  const statusOf = statusFrom(statuses)
  const waitingOn = waitingOnChildren(tree, task, statusOf)
  const progress = childProgress(tree, task, statusOf)
  // The PR whose CI failure this task was called back for.
  const prs = useAllStreamPrs(task.prAlert ? [project.id] : [])
  const pr = task.prAlert && stream ? prs[project.id]?.prs[stream.id] : undefined
  const parentId = tree.parentOf.get(task.id)
  const parent = parentId ? tree.tasks.get(parentId) : undefined

  return (
    <>
      {pr && stream && streamPrKey(pr) === task.prAlert?.pr && (
        <span className="shrink-0 mr-1.5 flex">
          <StreamPrChip pr={pr} onClick={() => { setOpenStreamPr(stream.id); selectProjectHome(project.id) }} />
        </span>
      )}
      {task.scheduledFrom && (
        <button
          type="button"
          className="shrink-0 mr-1.5 flex items-center gap-1 h-[22px] px-2 rounded-full border border-border bg-transparent text-xs text-text-muted cursor-pointer hover:text-text hover:bg-sel disabled:cursor-default disabled:hover:bg-transparent [-webkit-app-region:no-drag]"
          title={schedule ? `A run of the schedule "${schedule.name}". Edit, pause or delete the schedule` : 'A run of a schedule that has since been deleted'}
          disabled={!schedule}
          onClick={() => setEditSchedule(true)}
          data-testid="desk-task-schedule"
        >
          <Clock size={12} /> {task.scheduledFrom.name}
        </button>
      )}
      {editSchedule && schedule && <ScheduleModal project={project} schedule={schedule} onClose={() => setEditSchedule(false)} />}
      {parent && (
        <button
          type="button"
          className="shrink-0 mr-1.5 max-w-[180px] truncate h-[22px] px-2 rounded-full border border-border bg-transparent text-xs text-text-muted cursor-pointer hover:text-text [-webkit-app-region:no-drag]"
          title={`Started by “${parent.name}”. Open it`}
          onClick={() => switchToTask(project.id, parent.id)}
          data-testid="desk-task-parent"
        >↑ {parent.name}</button>
      )}
      {progress && (
        <span
          className="shrink-0 mr-1.5 flex items-center h-[22px] px-2 rounded-full border border-border text-xs text-text-muted"
          title="Tasks its agent started"
          data-testid="desk-task-children"
        >{waitingOn > 0 ? `${waitingLine(waitingOn)} · ${childProgressLine(progress)}` : childProgressLine(progress)}</span>
      )}
      {autopilotActive(task) && (
        <span
          className="shrink-0 mr-1.5 flex items-center gap-1 h-[22px] pl-2 pr-1 rounded-full border border-border text-xs text-text-muted"
          title={autopilotLine(task.autopilot) ?? 'Autopilot: lands the task and moves it to Done when the agent is finished'}
          data-testid="desk-task-autopilot"
        >
          {autopilotLine(task.autopilot) ?? 'Autopilot'}
          <button
            type="button"
            className="w-[16px] h-[16px] flex items-center justify-center rounded-full border-0 bg-transparent text-text-muted cursor-pointer hover:bg-border hover:text-text [-webkit-app-region:no-drag]"
            aria-label="Turn Autopilot off"
            title="Turn Autopilot off: the task stays as it is, and is yours"
            onClick={() => endAutopilot(project.id, task.id)}
            data-testid="desk-task-autopilot-off"
          >×</button>
        </span>
      )}
      {pin && (
        <button
          type="button"
          className={`shrink-0 mr-1 size-[26px] hidden @[440px]/hdr:flex items-center justify-center rounded-[7px] border-0 cursor-pointer hover:bg-sel [-webkit-app-region:no-drag] transition-colors duration-(--motion-fast) ${pinned ? 'bg-sel text-text' : 'bg-transparent text-text-muted hover:text-text'}`}
          title={pinned ? 'Unpin: the task leaves the Inbox while its agent works' : 'Pin: the task stays in the Inbox while its agent works'}
          aria-label={pinned ? 'Unpin from Inbox' : 'Pin to Inbox'}
          aria-pressed={pinned}
          onClick={() => togglePinnedItem(pin)}
          data-testid="desk-task-pin"
        >
          <Pin size={13} className={pinned ? 'fill-current' : ''} />
        </button>
      )}
      {snoozed ? (
        <button type="button" className={ghostCls} onClick={() => unsnoozeTask(project.id, task.id)} title={`Back to the Inbox now (${formatShortcutForApp('CmdOrCtrl+Shift+W')})`}>Wake</button>
      ) : (
        <button
          type="button"
          // In a narrow header the task name wins; Snooze stays on the row, its menu and ⌘⇧S.
          className={`${ghostCls} hidden @[400px]/hdr:inline-block`}
          aria-haspopup="menu"
          aria-expanded={snoozeAt !== null}
          title={`Snooze (${formatShortcutForApp('CmdOrCtrl+Shift+S')})`}
          data-testid="desk-task-snooze"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            setSnoozeAt({ x: rect.left, y: rect.bottom + 4, projectId: project.id, taskId: task.id })
          }}
        >
          Snooze
        </button>
      )}
      <DeskSnoozeMenu
        request={snoozeAt}
        onSnooze={(projectId, taskId, options) => snoozeTask(projectId, taskId, options)}
        onClose={() => setSnoozeAt(null)}
      />
    </>
  )
}

/**
 * The header's ✓ Done, the one light button on the screen: lands the task and
 * closes it, like Done on its inbox row (`useDeskDone`). A task with a worktree
 * of its own also gets Done's ▾ (decision 4 of the redesign): Done and push ·
 * Land and keep working · Land and push · Update from stream · Close and keep branch · Discard.
 */
export function DeskDoneButton({ project, task }: { project: Project; task: Task }): React.ReactElement {
  const closeTaskFlow = useCloseTask()
  const done = useDeskDone(closeTaskFlow.closeTask)
  const landingActions = useTaskLandingActions()
  const landingOp = useLandingOp(task.id)
  const landing = !!landingOp || task.landing?.state === 'landing' || task.landing?.state === 'fixing'
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const lands = canLandTask(project, task)
  const stream = findStreamOfTask(project, task.id)
  const fill = 'h-[26px] inline-flex items-center gap-1 border-0 bg-accent text-accent-ink text-sm font-semibold cursor-pointer shadow-(--shadow-raise) transition-[filter] duration-(--motion-fast) hover:brightness-110 disabled:opacity-50 disabled:cursor-default [-webkit-app-region:no-drag]'

  return (
    <>
      <span className="shrink-0 ml-1 flex">
        <button
          type="button"
          className={`${fill} px-3 ${lands ? 'rounded-l-[7px]' : 'rounded-[7px]'}`}
          disabled={landing}
          title={`Land the task into ${landingTargetName(task, stream?.name ?? 'its stream')} and close it (${formatShortcutForApp('CmdOrCtrl+E')})`}
          onClick={() => { void done(project.id, task.id) }}
          data-testid="desk-task-done"
        >
          {landing ? (landingOp === 'update' || task.landing?.intent === 'update' ? 'Updating…' : 'Landing…') : <><Check size={13} strokeWidth={2.75} />Done</>}
        </button>
        {lands && (
          <button
            type="button"
            className={`${fill} px-1.5 rounded-r-[7px] border-l border-l-[rgba(0,0,0,0.18)]`}
            disabled={landing}
            aria-label="More ways to finish"
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              setMenu({ x: rect.right - 240, y: rect.bottom + 4 })
            }}
            data-testid="desk-task-done-more"
          >
            <ChevronDown size={13} />
          </button>
        )}
      </span>
      <DoneMenu
        anchor={menu}
        streamName={landingTargetName(task, stream?.name ?? 'the stream')}
        child={!!task.delegatedFrom?.parentBranch}
        canPush={!task.delegatedFrom?.parentBranch && canPushStream(project)}
        onClose={() => setMenu(null)}
        onPick={(choice) => {
          setMenu(null)
          if (choice === 'land') void landingActions.land(project, task)
          else if (choice === 'done-push') void done(project.id, task.id, 'land-push')
          else if (choice === 'land-push') void landingActions.landAndPush(project, task)
          else if (choice === 'update') void landingActions.update(project, task)
          else if (choice === 'keep') void done(project.id, task.id, 'keep')
          else {
            void confirmAction(`Discard "${task.name}"?\n\nIts worktree and branch go, with every change not landed.`, { confirmLabel: 'Discard', danger: true })
              .then(ok => { if (ok) void done(project.id, task.id, 'discard') })
          }
        }}
      />
      {closeTaskFlow.dialog}
    </>
  )
}

type DoneChoice = 'done-push' | 'land' | 'land-push' | 'update' | 'keep' | 'discard'

function DoneMenu({ anchor, streamName, child, canPush, onPick, onClose }: {
  anchor: MenuAnchor | null
  streamName: string
  child: boolean
  /** Offer Done and push, and Land and push: the project's streams can be pushed (`canPushStream`). */
  canPush: boolean
  onPick: (choice: DoneChoice) => void
  onClose: () => void
}): React.ReactElement | null {
  const pos = useMenuPosition<HTMLDivElement>(anchor)
  useEffect(() => {
    if (!anchor) return
    const dismiss = (): void => onClose()
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    window.addEventListener('mousedown', dismiss)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', dismiss)
      window.removeEventListener('keydown', onKey)
    }
  }, [anchor, onClose])
  if (!anchor) return null
  const items: { id: DoneChoice; label: string; hint: string; danger?: boolean }[] = [
    ...(canPush ? [{ id: 'done-push' as const, label: 'Done and push', hint: `Into ${streamName}, then push ${streamName}; the task closes` }] : []),
    { id: 'land', label: 'Land and keep working', hint: `Into ${streamName}; the task stays open` },
    ...(canPush ? [{ id: 'land-push' as const, label: 'Land and push', hint: `Into ${streamName}, then push ${streamName}; the task stays open` }] : []),
    { id: 'update', label: child ? 'Update from parent' : 'Update from stream', hint: `Take in what ${streamName} gained` },
    { id: 'keep', label: 'Close and keep branch', hint: 'Nothing lands; the branch stays' },
    { id: 'discard', label: 'Discard…', hint: 'Worktree and branch go', danger: true }
  ]
  return (
    <div
      ref={pos.ref}
      role="menu"
      aria-label="Done"
      className="fixed z-(--z-menu) w-[240px] bg-surface-3 border border-border-strong rounded-[10px] p-1 shadow-pop ui-pop-in"
      style={pos.style}
      onMouseDown={(e) => e.stopPropagation()}
      data-testid="desk-done-menu"
    >
      {items.map(item => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          className="flex w-full flex-col gap-px px-2.5 py-1.5 rounded-md bg-transparent border-0 cursor-pointer hover:bg-sel text-left"
          onClick={() => onPick(item.id)}
        >
          <span className={`text-base ${item.danger ? 'text-crashed' : 'text-text'}`}>{item.label}</span>
          <span className="text-xs text-text-muted">{item.hint}</span>
        </button>
      ))}
    </div>
  )
}
