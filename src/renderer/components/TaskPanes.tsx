import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useApp } from '../context/AppContext'
import { X } from 'lucide-react'
import TabBar, { TabStatusIndicator } from './TabBar'
import NewTabMenu from './NewTabMenu'
import { formatShortcutForApp } from '../../shared/shortcut-label'
import TerminalTab from './TerminalTab'
import BrowserTab from './BrowserTab'
import AiToolTab from './AiToolTab'
import DiffTab from './DiffTab'
import EditorTab from './EditorTab'
import NotebookTab from './NotebookTab'
import NoteTab from './NoteTab'
import { AI_TAB_META, AI_TAB_TYPES, chatTabAgent, isChatTabType } from '../../shared/types'
import { isNotebookFile } from '../../shared/notebook'
import { dragDivider, showsTabBars } from '../../shared/panes'
import { findStreamOfTask, needsTaskWorktree, streamTakesLandings, taskWorktreeDue, taskGetsOwnWorktree, tabSpawnDir, taskTabs, taskWorktreesSupported, waitsForTaskWorktree } from '../../shared/streams'
import { isStatusTab } from '../../shared/inbox-state'
import { afterLine } from '../../shared/task-plan'
import { featureAvailable } from '../../shared/project-features'
import ClaudeChatTab from './claude-chat/ClaudeChatTab'
import TaskPromptBox from './TaskPromptBox'
import TaskWorktreePanel from './TaskWorktreePanel'
import ServerOfflineOverlay, { useServerOnline } from './ServerOfflineOverlay'
import { ensureTaskWorktree, useTaskSpawnHeld, useTaskWorktreeState } from '../taskWorktrees'
import { useTaskClosing } from '../taskLanding'
import type { Tab, AiTabType, Project, Task, WorktreeSetupOfferAnswer } from '../../shared/types'
import { paneIndexOfElement, setFocusedPane, useFocusedPane } from './paneFocus'
import type { TabDragState, TabDropTarget } from './tabDrag'
import { benchDividerShown, benchGridColumns, benchPanes, dragBenchDivider, withSideColumn, type BenchView } from './desk/benchLayout'
import { setSideShare, type BrowserSideLayout } from './desk/browserSide'
import BrowserSideBar, { SIDE_BAR_HEIGHT } from './desk/BrowserSideBar'

/**
 * The desk's task view (`DeskTaskBody`): the conversation tab on top, full
 * width, and the other tabs in the Bench drawer under the strip. Grid rows:
 * conversation, strip, the Bench's tab bars, the Bench's bodies. Browser tabs
 * show in the Side, a last column spanning every row, or over the whole grid
 * in Focus, with the conversation folded to its prompt on top.
 */
export interface DeskPanesLayout {
  /** The conversation (`conversationTabId`); none shows the Bench full size. */
  chatTabId: string | null
  open: boolean
  height: number
  view: BenchView
  /**
   * The strip, given what it carries at its right end: the lone Bench tab's
   * "+" and close, when that tab's own bar is folded into the strip.
   */
  strip: (trailing: React.ReactNode) => React.ReactNode
  /** Files, Changes or Notes, shown in place of the panes when `view` is one of them. */
  panel: React.ReactNode
  /** The browser tabs, right of the conversation (the Side), or one of them over the whole task (Focus). */
  side: BrowserSideLayout
  /** The Side's share of the width. */
  sideShare: number
}

interface Props {
  project: Project
  task: Task
  /** The task is the one on screen. */
  visible: boolean
  projectDir: string
  desk?: DeskPanesLayout
}

/**
 * A tab body's React key: its id, plus where its process runs, if it has one:
 * the host (this desktop or a DevTool server) and the directory. A tab mounts
 * again, and spawns there, when either changes (a task moved to another
 * worktree, a project moved to a server). A browser tab follows its host too,
 * since its network session does.
 */
export function bodyKey(tab: Tab, projectDir: string, host: string | undefined): string {
  const dir = tabSpawnDir(tab, projectDir)
  const where = host ?? 'local'
  if (dir !== null) return `${tab.id}@${where}:${dir}`
  return tab.type === 'browser' ? `${tab.id}@${where}` : tab.id
}

/** Grid column of pane `index`: panes sit on odd columns, the dividers between them on even ones. */
function paneColumn(index: number): number {
  return index * 2 + 1
}

/**
 * One task's row of panes, laid out as a CSS grid: a tab bar per pane on the
 * first row (only once the task has two tabs), the tab bodies on the second.
 *
 * Every tab body is a direct child of the grid, keyed by tab id and kept in a
 * fixed (id) order; which column it shows in is just its `grid-column`. Moving a
 * tab to another pane therefore neither remounts its component nor moves its DOM
 * node, so terminals keep their session and browser webviews don't reload.
 */
export default function TaskPanes({ project, task, visible, projectDir, desk }: Props): React.ReactElement {
  const { effectiveTheme, setPaneWidths, convertClaudeTab, removeTab } = useApp()
  const focusedPane = useFocusedPane(task.id)
  const gridRef = useRef<HTMLDivElement | null>(null)
  const [dragWidths, setDragWidths] = useState<number[] | null>(null)
  const [sideResizing, setSideResizing] = useState(false)
  /** Where the shown artifact tab puts its controls, so the page has one bar above it. */
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null)
  const [tabDragState, setTabDragState] = useState<TabDragState | null>(null)
  const [tabDropTarget, setTabDropTarget] = useState<TabDropTarget | null>(null)

  const projectId = project.id
  const worktree = useTaskWorktreeGate(project, task, visible)
  const chatTabId = desk?.chatTabId ?? null
  const side = desk && chatTabId ? desk.side : null
  const focusTabId = side?.focusTabId ?? null
  // The Side's column, right of the Bench's: its divider sits on the column before it.
  const sideShown = !!side?.open && !focusTabId
  const sideColumn = task.panes.length * 2 + 1
  // What spans the conversation's width: every column but the Side's.
  const leftSpan = sideShown ? `1 / ${sideColumn - 1}` : '1 / -1'
  const bench = desk ? benchPanes(task, chatTabId) : null
  // Without a conversation the Bench is the whole task, always open.
  const benchOpen = !!desk && (!chatTabId || desk.open)
  const benchShowsPanes = benchOpen && desk?.view === 'panes'
  // One Bench tab in one pane: its bar would only repeat the strip, so the strip carries its "+" and ×.
  const shownBench = bench ? bench.filter(pane => !pane.hidden) : []
  const soloTab = shownBench.length === 1 && shownBench[0].tabs.length === 1 ? shownBench[0].tabs[0] : null
  const soloPane = soloTab ? task.panes.findIndex(pane => pane.tabs.some(tab => tab.id === soloTab.id)) : -1
  const showBars = desk ? benchShowsPanes && !soloTab : showsTabBars(task)
  const barRow = desk ? 3 : 1
  const bodyRow = desk ? 4 : showBars ? 2 : 1
  const widths = dragWidths && dragWidths.length === task.panes.length ? dragWidths : task.panes.map(pane => pane.width)
  const gridTemplateColumns = bench
    ? sideShown && desk ? withSideColumn(widths, bench, desk.sideShare) : benchGridColumns(widths, bench)
    : widths.length === 0
      ? 'minmax(0, 1fr)'
      : widths.map(width => `minmax(0, ${width}fr)`).join(' 3px ')
  const gridTemplateRows = desk
    ? [
        chatTabId ? 'minmax(0, 1fr)' : '0px',
        'auto',
        'auto',
        // The drawer's height covers its tab bars too, so switching to a panel doesn't move the strip.
        !chatTabId ? 'minmax(0, 1fr)' : benchOpen ? `minmax(0, min(${desk.height}px - ${showBars ? 'var(--ctl-h-lg)' : '0px'}, 75%))` : '0px'
      ].join(' ')
    : showBars ? 'auto minmax(0, 1fr)' : 'minmax(0, 1fr)'
  const benchEmpty = !!bench && bench.every(pane => pane.hidden)

  const handleDividerMouseDown = useCallback((divider: number) => (e: React.MouseEvent) => {
    e.preventDefault()
    const grid = gridRef.current
    if (!grid) return
    const start = task.panes.map(pane => pane.width)
    let latest = start
    const widthsAt = (clientX: number): number[] => {
      const rect = grid.getBoundingClientRect()
      // With the Side open the Bench has only its share of the width.
      const benchWidth = sideShown && desk ? rect.width * (1 - desk.sideShare) : rect.width
      const x = (clientX - rect.left) / benchWidth
      return bench ? dragBenchDivider(start, bench, divider, x) : dragDivider(start, divider, x)
    }
    const onMouseMove = (ev: MouseEvent): void => {
      latest = widthsAt(ev.clientX)
      setDragWidths(latest)
    }
    const onMouseUp = (ev: MouseEvent): void => {
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
      document.body.style.cursor = ''
      latest = widthsAt(ev.clientX)
      setDragWidths(null)
      setPaneWidths(projectId, task.id, latest)
    }
    document.body.style.cursor = 'col-resize'
    setDragWidths(start)
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }, [projectId, task.id, task.panes, setPaneWidths, bench, sideShown, desk])

  const handleSideDividerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const grid = gridRef.current
    if (!grid) return
    const shareAt = (clientX: number): number => {
      const rect = grid.getBoundingClientRect()
      return (rect.right - clientX) / rect.width
    }
    const onMouseMove = (ev: MouseEvent): void => setSideShare(shareAt(ev.clientX))
    const onMouseUp = (ev: MouseEvent): void => {
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
      document.body.style.cursor = ''
      setSideShare(shareAt(ev.clientX))
      setSideResizing(false)
    }
    document.body.style.cursor = 'col-resize'
    setSideResizing(true)
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }, [])

  const rememberFocus = useCallback((e: React.SyntheticEvent) => {
    const pane = paneIndexOfElement(e.target as Element)
    if (pane !== null) setFocusedPane(task.id, pane)
  }, [task.id])

  const renderTab = (tab: Tab, tabVisible: boolean): React.ReactNode => {
    if (tab.type === 'terminal') {
      return <TerminalTab tabId={tab.id} visible={tabVisible} projectId={projectId} taskId={task.id} projectDir={projectDir} sshConfig={project.ssh} serverId={project.host} shellCommand={project.shellCommand} cwd={tab.cwd} isMainTab={isStatusTab(task, tab.id)} />
    }
    if (tab.type === 'browser') {
      return <BrowserTab tabId={tab.id} visible={tabVisible} initialUrl={tab.url} artifact={tab.artifact} barSlot={side ? (tab.id === side.tabId ? barSlot : null) : undefined} projectId={projectId} taskId={task.id} sshConfig={project.ssh} serverId={project.host} />
    }
    if ((AI_TAB_TYPES as readonly string[]).includes(tab.type)) {
      return (
        <AiToolTab
          tabId={tab.id}
          toolType={tab.type as AiTabType}
          visible={tabVisible}
          sessionId={tab.sessionId}
          projectId={projectId}
          taskId={task.id}
          projectDir={projectDir}
          sshConfig={project.ssh}
          serverId={project.host}
          extraArgs={project.aiToolArgs?.[tab.type as AiTabType]}
        />
      )
    }
    if (isChatTabType(tab.type)) {
      const agent = chatTabAgent(tab.type)
      if (!featureAvailable(project, 'chat')) {
        return <ChatUnavailable agent={agent} visible={tabVisible} onSwitch={() => convertClaudeTab(projectId, task.id, tab.id, agent)} />
      }
      return <ClaudeChatTab agent={agent} tabId={tab.id} visible={tabVisible} compact={tab.id === chatTabId && !!focusTabId} sessionId={tab.sessionId} projectId={projectId} taskId={task.id} projectDir={projectDir} sshConfig={project.ssh} serverId={project.host} extraArgs={project.aiToolArgs?.[agent]} />
    }
    if (tab.type === 'diff' && tab.filePath) {
      return <DiffTab tabId={tab.id} visible={tabVisible} filePath={tab.filePath} projectDir={projectDir} projectId={projectId} effectiveTheme={effectiveTheme} />
    }
    if (tab.filePath && (tab.type === 'notebook' || (tab.type === 'editor' && isNotebookFile(tab.filePath)))) {
      return <NotebookTab tabId={tab.id} visible={tabVisible} filePath={tab.filePath} projectDir={projectDir} projectId={projectId} taskId={task.id} effectiveTheme={effectiveTheme} />
    }
    if (tab.type === 'editor' && tab.filePath) {
      return <EditorTab tabId={tab.id} visible={tabVisible} filePath={tab.filePath} projectDir={projectDir} projectId={projectId} taskId={task.id} effectiveTheme={effectiveTheme} />
    }
    if (tab.type === 'note' && tab.noteId) {
      return <NoteTab noteId={tab.noteId} projectId={projectId} taskId={task.id} visible={tabVisible} effectiveTheme={effectiveTheme} />
    }
    return null
  }

  // Fixed order, independent of the layout: see the component comment.
  const bodies = task.panes
    .flatMap((pane, paneIndex) => pane.tabs.map(tab => ({
      tab,
      paneIndex,
      active: side && tab.type === 'browser'
        ? (focusTabId ?? (sideShown ? side.tabId : null)) === tab.id
        : bench ? tab.id === chatTabId || (benchShowsPanes && tab.id === bench[paneIndex].activeTabId) : tab.id === pane.activeTabId
    })))
    .sort((a, b) => (a.tab.id < b.tab.id ? -1 : a.tab.id > b.tab.id ? 1 : 0))

  const dropOverlay = tabDragState && tabDropTarget?.inBody ? tabDropTarget : null
  const isResizing = dragWidths !== null || sideResizing

  /** Where a tab body sits: the conversation on top, a browser tab in the Side or in Focus, the rest on the Bench. */
  const bodyStyle = (tab: Tab, paneIndex: number, active: boolean): React.CSSProperties => {
    if (tab.id === chatTabId) {
      // In Focus the conversation folds to its prompt, floating over the page: only it takes clicks.
      return focusTabId
        ? { gridColumn: '1 / -1', gridRow: '1 / -1', display: 'block', zIndex: 3, pointerEvents: 'none' }
        : { gridColumn: leftSpan, gridRow: 1, display: 'block' }
    }
    if (side && tab.type === 'browser') {
      if (tab.id === focusTabId) return { gridColumn: '1 / -1', gridRow: '1 / -1', marginTop: SIDE_BAR_HEIGHT, display: 'block', zIndex: 2 }
      return { gridColumn: sideColumn, gridRow: '1 / -1', marginTop: SIDE_BAR_HEIGHT, display: active ? 'block' : 'none' }
    }
    return { gridColumn: paneColumn(paneIndex), gridRow: bodyRow, display: active ? 'block' : 'none' }
  }

  return (
    <div
      ref={gridRef}
      className="flex-1 min-h-0 min-w-0 grid relative overflow-hidden"
      style={{ gridTemplateColumns, gridTemplateRows }}
      data-project-id={projectId}
      data-task-id={task.id}
      onMouseDownCapture={rememberFocus}
      onFocusCapture={rememberFocus}
    >
      {showBars && task.panes.map((pane, paneIndex) => !bench?.[paneIndex].hidden && (
        <TabBar
          key={`bar-${paneIndex}`}
          style={{ gridColumn: paneColumn(paneIndex), gridRow: barRow }}
          tabs={bench ? bench[paneIndex].tabs : pane.tabs}
          activeTabId={bench ? bench[paneIndex].activeTabId ?? '' : pane.activeTabId}
          paneIndex={paneIndex}
          projectId={projectId}
          taskId={task.id}
          mainTabId={task.mainTabId}
          focused={task.panes.length === 1 || paneIndex === focusedPane}
          tabDragState={tabDragState}
          tabDropTarget={tabDropTarget}
          onTabDragStateChange={setTabDragState}
          onTabDropTargetChange={setTabDropTarget}
        />
      ))}
      {task.panes.slice(1).map((_, i) => (!bench || (benchShowsPanes && benchDividerShown(bench, i))) && (
        <div
          key={`divider-${i}`}
          className="bg-border cursor-col-resize hover:bg-accent active:bg-accent transition-colors duration-(--motion-fast)"
          style={{ gridColumn: paneColumn(i) + 1, gridRow: bench ? `${barRow} / -1` : '1 / -1' }}
          onMouseDown={handleDividerMouseDown(i)}
        />
      ))}
      {desk && task.panes.length > 0 && (
        <div className="min-w-0" style={{ gridColumn: leftSpan, gridRow: 2 }}>
          {desk.strip(benchShowsPanes && soloTab ? (
            <span className="flex items-center gap-0.5" data-testid="bench-solo-tab">
              <span className="px-1.5 flex items-center"><TabStatusIndicator tabId={soloTab.id} /></span>
              {soloTab.id !== task.mainTabId && (
                <button
                  type="button"
                  className="size-6 inline-flex items-center justify-center rounded-md bg-transparent border-0 text-text-muted cursor-pointer hover:text-text hover:bg-sel transition-colors duration-(--motion-fast)"
                  title={`Close ${soloTab.title} (${formatShortcutForApp('CmdOrCtrl+W')})`}
                  aria-label={`Close ${soloTab.title}`}
                  onClick={() => { void removeTab(projectId, task.id, soloTab.id) }}
                >
                  <X size={14} />
                </button>
              )}
              <NewTabMenu projectId={projectId} taskId={task.id} pane={soloPane} />
            </span>
          ) : null)}
        </div>
      )}
      {desk && benchOpen && desk.view !== 'panes' && (
        <div className="min-w-0 min-h-0 flex flex-col overflow-hidden bg-surface" style={{ gridColumn: leftSpan, gridRow: `${barRow} / -1` }}>
          {desk.panel}
        </div>
      )}
      {benchShowsPanes && benchEmpty && task.panes.length > 0 && (
        <div className="min-w-0 min-h-0 flex items-center justify-center text-sm text-text-muted bg-surface" style={{ gridColumn: leftSpan, gridRow: `${barRow} / -1` }}>
          Nothing on the Bench yet. Open a terminal or a browser from the strip above.
        </div>
      )}
      {task.panes.length === 0 && (
        <div className="relative min-w-0 min-h-0 overflow-hidden" style={{ gridColumn: 1, gridRow: desk ? '1 / -1' : 1 }} data-pane-index={0}>
          <TaskPromptBox
            project={project}
            taskId={task.id}
            taskName={task.name}
            projectDir={projectDir}
            visible={visible}
          />
        </div>
      )}
      {task.panes.map((pane, paneIndex) => (!bench || (benchShowsPanes && !bench[paneIndex].hidden)) && (
        <div
          key={`slot-${paneIndex}`}
          className="pane-slot min-w-0 min-h-0"
          style={{ gridColumn: paneColumn(paneIndex), gridRow: bodyRow }}
          data-project-id={projectId}
          data-task-id={task.id}
          data-pane-index={paneIndex}
          data-tab-count={pane.tabs.length}
        />
      ))}
      {worktree.waiting && (
        // Over every pane: the task's tabs start once its worktree is there.
        <div className="relative min-w-0 min-h-0 overflow-hidden z-(--z-sticky)" style={{ gridColumn: '1 / -1', gridRow: desk ? '1 / -1' : bodyRow }}>
          <TaskWorktreePanel
            state={worktree.state}
            closing={worktree.closing}
            after={worktree.after}
            serverId={project.host}
            onDecide={(decision) => window.api.taskWorktreeDecide(task.id, decision)}
            onRetry={worktree.retry}
            onCancel={() => window.api.taskWorktreeCancel(task.id)}
          />
          {project.host && <ServerOfflineOverlay serverId={project.host} />}
        </div>
      )}
      {worktree.state?.phase === 'setup-failed' && (
        <div
          role="alert"
          className="absolute left-2 right-2 bottom-2 z-(--z-sticky) flex items-start gap-3 rounded-md border-[0.5px] border-border bg-surface-2 shadow-pop px-3 py-2 text-sm"
        >
          <div className="flex-1 min-w-0">
            <div className="text-danger">The worktree setup failed. The task works in the worktree anyway.</div>
            <pre className="m-0 mt-1 max-h-32 overflow-auto text-xs font-mono text-text-muted whitespace-pre-wrap break-words">{worktree.state.error}</pre>
          </div>
          <button
            type="button"
            className="bg-transparent border-0 p-0 text-sm text-accent cursor-pointer hover:underline shrink-0"
            onClick={() => { void window.api.taskWorktreeDismiss(task.id) }}
          >
            Dismiss
          </button>
        </div>
      )}
      {worktree.state?.phase === 'setup-offer' && (
        <WorktreeSetupOffer
          taskId={task.id}
          commands={worktree.state.commands}
          adding={worktree.state.adding === true}
          streamBranch={task.workspace?.baseBranch}
        />
      )}
      {bodies.map(({ tab, paneIndex, active }) => (
        <div
          // A session tab mounts again (and spawns in the new folder) when the
          // task moves to another worktree; see `useTasks.moveTask`.
          key={bodyKey(tab, projectDir, project.host)}
          className="relative min-w-0 min-h-0 overflow-hidden"
          style={bodyStyle(tab, paneIndex, active)}
          data-tab-body={tab.id}
          data-project-id={projectId}
          data-task-id={task.id}
          data-pane-index={paneIndex}
        >
          {worktree.waiting && waitsForTaskWorktree(tab) ? null : renderTab(tab, visible && active)}
        </div>
      ))}
      {side && chatTabId && side.tabId && (sideShown || focusTabId) && (
        <BrowserSideBar
          projectId={projectId}
          taskId={task.id}
          chatTabId={chatTabId}
          tabs={side.tabs}
          activeTabId={side.tabId}
          slotRef={setBarSlot}
          focused={!!focusTabId}
          style={focusTabId ? { gridColumn: '1 / -1', gridRow: '1 / -1', zIndex: 2 } : { gridColumn: sideColumn, gridRow: '1 / -1' }}
        />
      )}
      {sideShown && (
        <div
          className="bg-border cursor-col-resize hover:bg-accent active:bg-accent transition-colors duration-(--motion-fast)"
          style={{ gridColumn: sideColumn - 1, gridRow: '1 / -1' }}
          onMouseDown={handleSideDividerMouseDown}
          data-testid="browser-side-divider"
        />
      )}
      {dropOverlay && (
        <div
          className="relative pointer-events-none z-(--z-sticky)"
          style={{ gridColumn: paneColumn(dropOverlay.pane), gridRow: bodyRow }}
        >
          <div
            className={[
              'absolute inset-y-0 bg-accent/10 shadow-[inset_0_0_0_2px_var(--color-accent)] rounded-sm',
              dropOverlay.kind === 'tab' ? 'inset-x-0' : dropOverlay.side === 'left' ? 'left-0 w-1/2' : 'right-0 w-1/2'
            ].join(' ')}
          />
        </div>
      )}
      {/* Webviews and iframes swallow mouse events; a shield keeps a drag's moves coming. */}
      {(isResizing || tabDragState) && (
        <div className={`absolute inset-0 z-(--z-sticky) ${isResizing ? 'cursor-col-resize' : 'cursor-grabbing'}`} />
      )}
    </div>
  )
}

/** A Claude chat tab of a DevTool server's project: chat runs on servers in a later version. */
function ChatUnavailable({ agent, visible, onSwitch }: { agent: AiTabType; visible: boolean; onSwitch: () => void }): React.ReactElement {
  const label = AI_TAB_META[agent].label
  return (
    <div className="w-full h-full flex-col items-center justify-center gap-3 text-sm text-text-muted" style={{ display: visible ? 'flex' : 'none' }}>
      <div>{label} chat doesn't run on DevTool servers yet.</div>
      <button
        type="button"
        onClick={onSwitch}
        className="px-3 py-1 rounded-md border border-border bg-surface-2 text-text cursor-pointer hover:bg-surface-3"
      >
        Open in {label} (terminal)
      </button>
    </div>
  )
}

/**
 * A task in a worktree stream gets a worktree of its own just before its
 * first tab spawns. Until then (and while its setup runs or awaits approval,
 * or a move holds it back) the tabs that work in its folder wait. Asked for
 * while the task is on screen, so restoring a session doesn't make a
 * worktree for every task at once. A task being closed never asks: its
 * worktree went because it is closing. A reopened task whose recorded
 * worktree couldn't be restored waits on its error and Retry, so nothing
 * spawns in a folder that isn't there. A DevTool server's task gets its
 * worktree there, asked for once the server is online.
 */
function useTaskWorktreeGate(project: Project, task: Task, visible: boolean): {
  waiting: boolean
  state: ReturnType<typeof useTaskWorktreeState>
  closing: boolean
  retry: () => void
  /** Queued behind tasks still to land (`afterLine`): no worktree yet. */
  after: string | null
} {
  const stream = findStreamOfTask(project, task.id)
  const possible = (taskGetsOwnWorktree(stream, task) || (!!task.workspace && streamTakesLandings(stream))) && taskWorktreesSupported(project) && !task.sharesStreamWorktree
  const state = useTaskWorktreeState(task.id, possible)
  // A DevTool server's task is made there: asked once the server can answer.
  const hostOnline = useServerOnline(project.host)
  const held = useTaskSpawnHeld(task.id)
  // Being closed: its worktree just went (landed or discarded) and the task goes next.
  const closing = useTaskClosing(task.id)
  const needed = !!stream && needsTaskWorktree(project, stream, task)
  // Queued behind tasks still to land: its worktree comes once they have, from their work.
  const due = !!stream && taskWorktreeDue(project, stream, task)
  const hasWaitingTabs = taskTabs(task).some(waitsForTaskWorktree)
  const busy = state?.phase === 'creating' || state?.phase === 'needs-approval' || state?.phase === 'setup' || state?.phase === 'failed'
  const waiting = hasWaitingTabs && (held || (possible && (needed || busy)))

  const projectId = project.id
  const streamId = stream?.id
  const ask = useCallback(() => {
    // The name as this window has it: a prompt box renames the task as it adds the first tab.
    void ensureTaskWorktree(projectId, task.id, { name: task.name, streamId })
  }, [projectId, task.id, task.name, streamId])

  useEffect(() => {
    // An existing state is main at work, or a failure waiting for Retry.
    if (!visible || !due || !hasWaitingTabs || state || closing || !hostOnline) return
    ask()
  }, [visible, due, hasWaitingTabs, state, closing, hostOnline, ask])

  return { waiting, state, closing, retry: ask, after: needed && !due && !state ? afterLine(task) : null }
}

/**
 * A task worktree made without dependencies, because the repo has no
 * `.devtool/worktree.json`: offers the config DevTool suggests. The tabs run meanwhile.
 */
function WorktreeSetupOffer({ taskId, commands, adding, streamBranch }: {
  taskId: string
  commands: string[]
  adding: boolean
  streamBranch?: string
}): React.ReactElement {
  const answer = (value: WorktreeSetupOfferAnswer): void => {
    window.api.taskWorktreeSetupOffer(taskId, value)
      .catch((err: unknown) => window.alert(`Couldn't add the worktree setup: ${err instanceof Error ? err.message : String(err)}`))
  }
  const action = 'bg-transparent border-0 p-0 text-sm text-accent cursor-pointer hover:underline shrink-0 disabled:opacity-50 disabled:cursor-default'
  return (
    <div
      role="status"
      data-testid="worktree-setup-offer"
      className="absolute left-2 right-2 bottom-2 z-(--z-sticky) flex flex-col gap-1.5 rounded-md border-[0.5px] border-border bg-surface-2 shadow-pop px-3 py-2 text-sm"
    >
      <div className="text-text">
        {adding
          ? 'Adding the worktree setup…'
          : <>This repository has no <span className="font-mono">.devtool/worktree.json</span>, so this worktree has no <span className="font-mono">node_modules</span>.</>}
      </div>
      <div className="text-text-muted">
        Add setup commits one{streamBranch ? <> to <span className="font-mono">{streamBranch}</span></> : null} that links <span className="font-mono">node_modules</span> into
        every task worktree, and runs this when there is none to link:
      </div>
      <pre className="m-0 text-xs font-mono text-text whitespace-pre-wrap break-all">{commands.join('\n')}</pre>
      <div className="flex items-center justify-end gap-4">
        <button type="button" className={action} disabled={adding} onClick={() => answer('decline')}>Not for this repo</button>
        <button type="button" className={action} disabled={adding} onClick={() => { void window.api.taskWorktreeDismiss(taskId) }}>Dismiss</button>
        <button type="button" className={action} disabled={adding} onClick={() => answer('add')}>Add setup</button>
      </div>
    </div>
  )
}
