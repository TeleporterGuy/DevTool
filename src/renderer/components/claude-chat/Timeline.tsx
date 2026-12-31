import React, { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronRight, CircleSlash, ExternalLink, GitFork, X } from 'lucide-react'
import { isTaskEvent, type ChatBashItem, type ChatImage, type ChatItem, type ChatTask, type ChatTaskEvent, type ChatToolItem } from '../../../shared/claude-chat'
import { taskStateLabel } from '../../../shared/tasks-finished'
import { firstLine } from '../../../shared/agent-activity'
import { buildTimeline, summarizeGroup, type TimelineRow } from './timelineRows'
import { buildConversation, foldedLine, followUpLine, latestTodos, progressSteps, type FollowUp, type Segment, type Turn } from './turns'
import { handleChatLinkClick, renderChatMarkdown } from './markdown'
import { diffLines, diffStats, editPairs } from './diff'
import DiffView from './DiffView'
import type { TimelineReveal } from './useChatFind'

interface Props {
  items: ChatItem[]
  busy: boolean
  compacting: boolean
  /** A prompt is open: the turn is waiting on you, not working. */
  waiting: boolean
  turnStartedAt?: number
  /** Links in messages open as DevTool browser tabs. */
  onOpenLink: (url: string) => void
  /** Tool calls whose task (a backgrounded agent or shell) still runs past its result. */
  taskTools?: ReadonlySet<string>
  /** Scroll to this tool call and flash it; a new `seq` asks again. */
  focus?: TimelineFocus | null
  /** Desk layout: each turn's work folds away, leaving your message and the answer. */
  folded?: boolean
  /** Desk layout: background tasks still running; the last turn's card stays open for them. */
  backgroundTasks?: readonly ChatTask[]
  onStopTask?: (taskId: string) => void
  /** Find in the thread: open whatever hides this item. */
  reveal?: TimelineReveal | null
  /** Fork the conversation after this agent message (its transcript uuid); absent: no Fork button. */
  onFork?: (uuid: string) => void
  /** The message a fork is being made from: its button waits. */
  forking?: string | null
  /** The agent's name, for lines such as "Codex picks it up when it finishes". */
  agentLabel?: string
  /** Opens a task a "tasks you started have finished" row names; undefined when it is not open. */
  openTask?: (taskId: string) => (() => void) | undefined
}

export interface TimelineFocus {
  toolId: string
  seq: number
}

interface TimelineContextValue {
  taskTools: ReadonlySet<string>
  focus: TimelineFocus | null
  /** True the first time a row claims a focus request; rows remounting later don't re-scroll. */
  claim: (focus: TimelineFocus) => boolean
  reveal: TimelineReveal | null
  onFork?: (uuid: string) => void
  forking?: string | null
  agentLabel?: string
  openTask?: (taskId: string) => (() => void) | undefined
}

const NO_TOOLS: ReadonlySet<string> = new Set()
const NO_TASKS: readonly ChatTask[] = []
const TimelineContext = createContext<TimelineContextValue>({ taskTools: NO_TOOLS, focus: null, claim: () => false, reveal: null })

const FLASH_MS = 1400

export default function Timeline({
  items, busy, compacting, waiting, turnStartedAt, onOpenLink, taskTools = NO_TOOLS, focus = null, folded = false,
  backgroundTasks = NO_TASKS, onStopTask, reveal = null, onFork, forking = null, agentLabel = 'Claude', openTask
}: Props): React.ReactElement {
  const rows = useMemo(() => folded ? [] : buildTimeline(items, busy), [items, busy, folded])
  const inBackground = backgroundTasks.length > 0
  const blocks = useMemo(() => folded ? buildConversation(items, busy, inBackground) : [], [items, busy, folded, inBackground])
  const claimed = useRef(-1)
  const context = useMemo<TimelineContextValue>(() => ({
    taskTools,
    focus,
    claim: (request) => {
      if (claimed.current >= request.seq) return false
      claimed.current = request.seq
      return true
    },
    reveal,
    onFork,
    forking,
    agentLabel,
    openTask
  }), [taskTools, focus, reveal, onFork, forking, agentLabel, openTask])
  const activeTool = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]
      if (item.kind === 'tool' && (item.status === 'running' || item.status === 'pending')) return item
      if (item.kind === 'user') break
    }
    return null
  }, [items])

  return (
    <TimelineContext.Provider value={context}>
      <div
        className="flex flex-col gap-1.5"
        onClick={(e) => handleChatLinkClick(e, onOpenLink)}
      >
        {folded
          ? blocks.map((block) => block.type === 'bash'
            ? <BashRow key={block.key} item={block.item} />
            : <TurnBlock key={block.key} turnKey={block.key} turn={block.turn} compacting={compacting} waiting={waiting} since={turnStartedAt} backgroundTasks={backgroundTasks} onStopTask={onStopTask} />)
          : rows.map((row) => <Row key={row.key} row={row} />)}
        {busy && !folded && <WorkingLine compacting={compacting} waiting={waiting} since={turnStartedAt} tool={activeTool} />}
      </div>
    </TimelineContext.Provider>
  )
}

const Row = memo(function Row({ row }: { row: TimelineRow }): React.ReactElement | null {
  if (row.type === 'group') return <ToolGroup tools={row.tools} />
  const { item } = row
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} />
    case 'text':
      return <AssistantText id={item.id} text={item.text} streaming={item.streaming} uuid={item.uuid} />
    case 'thinking':
      return <Thinking id={item.id} text={item.text} streaming={item.streaming} />
    case 'tool':
      return <ToolRow tool={item} />
    case 'notice':
      return isTaskEvent(item) ? <TaskEventRow item={item} /> : <Notice id={item.id} text={item.text} tone={item.tone} />
    case 'bash':
      return <BashRow item={item} />
  }
})

/**
 * Opens a fold when find in the thread lands on something inside it: once per
 * request, so you can close it again.
 */
function useReveal(contains: (reveal: TimelineReveal) => boolean, open: () => void): void {
  const { reveal } = useContext(TimelineContext)
  const handled = useRef(-1)
  const latest = useRef({ contains, open })
  latest.current = { contains, open }
  useEffect(() => {
    if (!reveal || handled.current >= reveal.seq || !latest.current.contains(reveal)) return
    handled.current = reveal.seq
    latest.current.open()
  }, [reveal])
}

/** A `!command` you ran: output open by default, since you asked to see it. */
function BashRow({ item }: { item: ChatBashItem }): React.ReactElement {
  const [open, setOpen] = useState(true)
  useReveal((reveal) => reveal.item === item.id && reveal.detail, () => setOpen(true))
  const failed = !item.running && item.exitCode !== undefined && item.exitCode !== 0
  const status: ChatToolItem['status'] = item.running ? 'running' : failed ? 'error' : 'done'
  const meta = [
    failed ? (item.exitCode === null ? 'killed' : `exit ${item.exitCode}`) : undefined,
    item.pendingContext ? 'Claude sees this with your next message' : undefined
  ].filter(Boolean).join(' · ')
  const hasOutput = Boolean(item.stdout || item.stderr)
  return (
    <div className="text-sm" data-chat-item={item.id}>
      <button type="button" className="chat-row-btn w-full" onClick={() => setOpen(!open)}>
        <StatusIcon status={status} />
        <span className="truncate font-mono text-text"><span className="text-accent">!</span> {firstLine(item.command, 200) ?? ''}</span>
        {meta && <span className="ml-auto pl-3 shrink-0 text-xs text-text-subtle" data-find-skip>{meta}</span>}
      </button>
      {open && (item.command.includes('\n') || hasOutput) && (
        <div className="ml-5 mt-1 mb-1.5 flex flex-col gap-1">
          {item.command.includes('\n') && <Pre>{`$ ${item.command}`}</Pre>}
          {item.stdout && <Pre>{item.stdout}</Pre>}
          {item.stderr && <Pre tone={failed ? 'error' : undefined}>{item.stderr}</Pre>}
        </div>
      )}
      {open && !item.running && !hasOutput && <div className="ml-5 text-xs text-text-subtle" data-find-skip>No output</div>}
    </div>
  )
}

/** Tinted, with a solid edge, so your own messages stand out when scrolling a long chat. */
function UserMessage({ item }: { item: Extract<ChatItem, { kind: 'user' }> }): React.ReactElement {
  return (
    <div className={`mt-3 first:mt-0 flex gap-2 ${item.queued ? 'opacity-60' : ''}`} data-chat-item={item.id}>
      <div className="flex-1 min-w-0 rounded-lg bg-user-msg border border-user-msg-line border-l-4 border-l-info px-3 py-2 text-base text-text whitespace-pre-wrap break-words">
        {item.text || (item.images > 0 ? '' : ' ')}
        {item.pictures && item.pictures.length > 0 && (
          <ToolImages images={item.pictures} className={item.text ? 'mt-2' : ''} />
        )}
        {item.images > (item.pictures?.length ?? 0) && (
          <span className="inline-block mt-0.5 mr-1 text-xs text-text-muted" data-find-skip>
            {item.pictures?.length
              ? `+${item.images - item.pictures.length} more`
              : item.images === 1 ? '1 image' : `${item.images} images`}
          </span>
        )}
        {(item.queued || item.failed) && (
          <div className={`mt-1 text-xs ${item.failed ? 'text-danger' : 'text-text-muted'}`} data-find-skip>
            {item.failed ? 'Not delivered — the agent stopped before reading it' : 'Sent — the agent reads it at its next step'}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * DevTool told the agent that tasks it started have finished: one line per task
 * ("↳ Step E · needs you · No files changed"), its name opening the task while it
 * is open, and the message as the agent got it folded underneath.
 */
function TaskEventRow({ item }: { item: ChatTaskEvent }): React.ReactElement {
  const [open, setOpen] = useState(false)
  const { openTask, agentLabel } = useContext(TimelineContext)
  return (
    <div className="mt-3 first:mt-0 text-sm text-text-muted" data-chat-item={item.id} data-testid="chat-task-event">
      {item.tasks.map((task) => {
        const onOpen = openTask?.(task.taskId)
        return (
          <div key={task.taskId} className="group flex items-baseline gap-1.5 min-w-0">
            <span className="shrink-0 text-text-subtle" data-find-skip>↳</span>
            <span className="truncate min-w-0">
              {onOpen
                ? <button type="button" className="text-text hover:underline" title="Open this task" onClick={onOpen}>{task.name}</button>
                : <span className="text-text">{task.name}</span>}
              {` · ${taskStateLabel(task.state)}`}
              {task.detail ? ` · ${task.detail}` : ''}
            </span>
          </div>
        )
      })}
      {item.raw && (
        <button type="button" className="chat-row-btn mt-0.5 text-xs text-text-subtle" onClick={() => setOpen(!open)} aria-expanded={open} data-find-skip>
          <ChevronRight size={11} className={`shrink-0 transition-transform duration-(--motion-fast) ${open ? 'rotate-90' : ''}`} />
          <span>Message sent to {agentLabel ?? 'the agent'}</span>
        </button>
      )}
      {open && item.raw && <div data-find-skip><Pre>{item.raw}</Pre></div>}
    </div>
  )
}

const AssistantText = memo(function AssistantText({ id, text, streaming, uuid }: { id: string; text: string; streaming?: boolean; uuid?: string }): React.ReactElement {
  const html = useMemo(() => renderChatMarkdown(text), [text])
  const { onFork, forking } = useContext(TimelineContext)
  const body = (
    <div className={`note-preview chat-md text-base text-text break-words${streaming ? ' chat-streaming' : ''}`}
      data-chat-item={id}
      // Sanitized by DOMPurify in renderChatMarkdown.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
  // A finished message from the transcript is where a fork can cut the conversation.
  if (!onFork || !uuid || streaming) return body
  const busy = forking === uuid
  return (
    <div className="group/fork relative">
      {body}
      <button
        type="button"
        className={`absolute -top-1 -right-1 size-6 inline-flex items-center justify-center rounded-md border-[0.5px] border-border bg-surface-2 text-text-subtle shadow-pop cursor-pointer hover:text-text disabled:cursor-default transition-opacity ${busy ? 'opacity-100 animate-pulse' : 'opacity-0 group-hover/fork:opacity-100 focus-visible:opacity-100'}`}
        title={busy ? 'Forking…' : 'Fork from here'}
        aria-label="Fork from here"
        disabled={forking !== null && forking !== undefined}
        onClick={() => onFork(uuid)}
        data-find-skip
        data-testid="chat-fork"
      >
        <GitFork size={13} />
      </button>
    </div>
  )
})

/** Past this, a note is full summarized thinking rather than a progress update, and starts clamped. */
const LONG_THINKING = 280

/** Thinking with text: usually a one-line progress update between calls, shown as is. */
const Thinking = memo(function Thinking({ id, text, streaming }: { id: string; text: string; streaming?: boolean }): React.ReactElement {
  const [open, setOpen] = useState(false)
  useReveal((reveal) => reveal.item === id, () => setOpen(true))
  const html = useMemo(() => renderChatMarkdown(text), [text])
  const long = text.length > LONG_THINKING
  return (
    <div
      data-chat-item={id}
      className={`note-preview chat-md text-sm text-text-muted break-words${streaming ? ' chat-streaming' : ''}${long && !open ? ' line-clamp-3 cursor-pointer' : ''}`}
      title={long && !open ? 'Show all' : undefined}
      onClick={long && !open ? () => setOpen(true) : undefined}
      // Sanitized by DOMPurify in renderChatMarkdown.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})

function Notice({ id, text, tone }: { id: string; text: string; tone: 'muted' | 'warning' | 'error' }): React.ReactElement {
  const color = tone === 'error'
    ? 'text-danger border-[color-mix(in_srgb,var(--color-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)]'
    : tone === 'warning'
      ? 'text-warn border-[color-mix(in_srgb,var(--color-warn)_35%,transparent)] bg-[color-mix(in_srgb,var(--color-warn)_8%,transparent)]'
      : 'text-text-muted border-transparent'
  return (
    <div className={`text-sm whitespace-pre-wrap break-words rounded-md border px-2 py-1 ${color}`} data-chat-item={id}>{text}</div>
  )
}

function StatusIcon({ status }: { status: ChatToolItem['status'] }): React.ReactElement {
  switch (status) {
    case 'pending':
    case 'running':
      return <span className="w-3 h-3 flex items-center justify-center shrink-0"><span className="w-1.5 h-1.5 rounded-full bg-accent status-pulse" /></span>
    case 'waiting':
      return <span className="w-3 h-3 flex items-center justify-center shrink-0"><span className="w-1.5 h-1.5 rounded-full bg-status-attention" /></span>
    case 'done':
      return <Check size={12} className="shrink-0 text-text-subtle" />
    case 'error':
      return <X size={12} className="shrink-0 text-danger" />
    case 'denied':
      return <CircleSlash size={12} className="shrink-0 text-text-subtle" />
  }
}

function toolMeta(tool: ChatToolItem): string | undefined {
  const pairs = editPairs(tool.name, tool.input)
  if (pairs) {
    const stats = pairs.map((pair) => diffStats(diffLines(pair.before, pair.after)))
    const added = stats.reduce((sum, s) => sum + s.added, 0)
    const removed = stats.reduce((sum, s) => sum + s.removed, 0)
    return tool.name === 'Write' ? `${added} lines` : `+${added} −${removed}`
  }
  if ((tool.name === 'Agent' || tool.name === 'Task') && tool.childCount) {
    return tool.status === 'running' && tool.lastChild
      ? `${tool.lastChild} · ${tool.childCount} calls`
      : `${tool.childCount} calls`
  }
  if (tool.status === 'denied') return 'denied'
  return undefined
}

/**
 * A backgrounded agent or shell got its "running in the background" result
 * straight away; while its task runs, the row says so instead of showing done.
 */
function inBackground(tool: ChatToolItem, taskTools: ReadonlySet<string>): boolean {
  return tool.status === 'done' && taskTools.has(tool.id)
}

/** Scroll a row into view and flash it when the timeline is asked to focus its tool call. */
function useFocusFlash(toolId: string): { ref: React.RefObject<HTMLDivElement | null>; flash: boolean } {
  const { focus, claim } = useContext(TimelineContext)
  const ref = useRef<HTMLDivElement>(null)
  const [flash, setFlash] = useState(false)
  useEffect(() => {
    if (!focus || focus.toolId !== toolId || !claim(focus)) return
    ref.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    setFlash(true)
    const timer = window.setTimeout(() => setFlash(false), FLASH_MS)
    return () => window.clearTimeout(timer)
  }, [focus, toolId, claim])
  return { ref, flash }
}

/** `inGroup`: the group row already shows the images. */
const ToolRow = memo(function ToolRow({ tool, inGroup }: { tool: ChatToolItem; inGroup?: boolean }): React.ReactElement {
  const isTodo = tool.name === 'TodoWrite'
  const [open, setOpen] = useState(false)
  const { taskTools } = useContext(TimelineContext)
  const { ref, flash } = useFocusFlash(tool.id)
  useReveal((reveal) => reveal.item === tool.id && reveal.detail, () => setOpen(true))
  const background = inBackground(tool, taskTools)
  const meta = useMemo(() => toolMeta(tool), [tool])
  if (isTodo) return <TodoList tool={tool} anchor={tool.id} />
  return (
    <div
      ref={ref}
      data-tool-id={tool.id}
      data-chat-item={tool.id}
      className={`text-sm rounded-sm transition-colors duration-(--motion-med) ${flash ? 'bg-sel' : ''}`}
    >
      <button type="button" className="chat-row-btn w-full" onClick={() => setOpen(!open)}>
        <StatusIcon status={background ? 'running' : tool.status} />
        <span className={`truncate ${tool.status === 'denied' ? 'text-text-subtle line-through decoration-text-subtle/50' : 'text-text-muted'}`}>{tool.label}</span>
        {(meta || background) && (
          <span className="ml-auto pl-3 shrink-0 text-xs text-text-subtle tabular-nums" data-find-skip>
            {[background ? 'in background' : undefined, meta].filter(Boolean).join(' · ')}
          </span>
        )}
      </button>
      {open && <ToolDetail tool={tool} />}
      {!inGroup && tool.images && tool.images.length > 0 && <ToolImages images={tool.images} />}
    </div>
  )
})

/** Images in one row of thumbnails; click one to see it full width below. */
function ToolImages({ images, className = 'ml-5 mt-1 mb-1.5' }: { images: ChatImage[]; className?: string }): React.ReactElement {
  const [expanded, setExpanded] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const urls = useMemo(() => images.map((image) => `data:${image.mediaType};base64,${image.data}`), [images])
  const shown = expanded !== null ? urls[expanded] : undefined
  return (
    <div className={`${className} flex flex-col gap-1.5 whitespace-normal`}>
      <div className="flex flex-wrap gap-1.5">
        {urls.map((url, index) => (
          <button
            key={index}
            type="button"
            className={`block rounded-md cursor-zoom-in ${index === expanded ? 'ring-1 ring-accent' : ''}`}
            title={index === expanded ? 'Hide preview' : 'Show preview'}
            onClick={() => { setFailed(false); setExpanded(index === expanded ? null : index) }}
          >
            <img src={url} alt="" className="h-24 w-auto max-w-60 rounded-md border-[0.5px] border-border object-contain" />
          </button>
        ))}
      </div>
      {shown && (
        <>
          <button
            type="button"
            className="block self-start max-w-full cursor-zoom-in"
            title="Open at 100% in a new window"
            onClick={() => {
              setFailed(false)
              void window.api.openImage(shown).catch(() => setFailed(true))
            }}
          >
            <span className="flex items-center gap-1 mb-1 text-xs text-text-muted hover:text-text" data-find-skip>
              <ExternalLink size={12} /> Open at 100%
            </span>
            <img src={shown} alt="" className="max-w-full rounded-md border-[0.5px] border-border" />
          </button>
          {failed && <span role="alert" className="text-xs text-text-muted">Couldn’t open the image window.</span>}
        </>
      )}
    </div>
  )
}

/** Generated images are part of the answer even when the work is folded. */
function GeneratedImages({ work }: { work: ChatItem[] }): React.ReactElement | null {
  const images = useMemo(() => work.flatMap((item) =>
    item.kind === 'tool' && item.name === 'ImageGeneration' ? item.images ?? [] : []
  ), [work])
  return images.length ? <ToolImages images={images} className="my-1" /> : null
}

function ToolGroup({ tools }: { tools: ChatToolItem[] }): React.ReactElement {
  const [open, setOpen] = useState(false)
  const { taskTools, focus } = useContext(TimelineContext)
  const openedFor = useRef(-1)
  // Jumping to a call folded in here opens the group (once per request); the row
  // itself then scrolls and flashes.
  useEffect(() => {
    if (!focus || openedFor.current >= focus.seq || !tools.some((tool) => tool.id === focus.toolId)) return
    openedFor.current = focus.seq
    setOpen(true)
  }, [focus, tools])
  useReveal((reveal) => tools.some((tool) => tool.id === reveal.item), () => setOpen(true))
  const running = tools.some((tool) => tool.status === 'running' || tool.status === 'pending' || inBackground(tool, taskTools))
  const failed = tools.some((tool) => tool.status === 'error')
  const images = useMemo(() => tools.flatMap((tool) => tool.images ?? []), [tools])
  return (
    <div className="text-sm">
      <button type="button" className="chat-row-btn w-full" onClick={() => setOpen(!open)}>
        <StatusIcon status={running ? 'running' : failed ? 'error' : 'done'} />
        <span className="text-text-muted truncate">{summarizeGroup(tools)}</span>
        <ChevronRight size={12} className={`ml-auto shrink-0 text-text-subtle transition-transform duration-(--motion-fast) ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && (
        <div className="ml-5 mt-0.5 flex flex-col gap-0.5 border-l border-border pl-2">
          {tools.map((tool) => <ToolRow key={tool.id} tool={tool} inGroup />)}
        </div>
      )}
      {images.length > 0 && <ToolImages images={images} />}
    </div>
  )
}

/** `anchor`: find in the thread marks matches in it (not on the live card, which is one anchor). */
function TodoList({ tool, anchor }: { tool: ChatToolItem; anchor?: string }): React.ReactElement {
  const todos = Array.isArray(tool.input.todos) ? tool.input.todos as Record<string, unknown>[] : []
  return (
    <div className="text-sm rounded-md border-[0.5px] border-border bg-surface px-2.5 py-1.5 my-0.5" data-chat-item={anchor}>
      {todos.map((todo, index) => {
        const status = todo.status
        const text = String((status === 'in_progress' ? todo.activeForm : null) ?? todo.content ?? '')
        return (
          <div key={index} className="flex items-baseline gap-2 py-px">
            <span data-find-skip className={`w-3 shrink-0 text-center ${status === 'completed' ? 'text-success' : status === 'in_progress' ? 'text-accent' : 'text-text-subtle'}`}>
              {status === 'completed' ? '✓' : status === 'in_progress' ? '▸' : '○'}
            </span>
            <span className={status === 'completed' ? 'text-text-subtle line-through' : status === 'in_progress' ? 'text-text' : 'text-text-muted'}>{text}</span>
          </div>
        )
      })}
    </div>
  )
}

function Pre({ children, tone }: { children: React.ReactNode; tone?: 'error' }): React.ReactElement {
  return (
    <pre className={`chat-pre ${tone === 'error' ? 'text-danger' : 'text-text-muted'}`}>{children}</pre>
  )
}

function ToolDetail({ tool }: { tool: ChatToolItem }): React.ReactElement {
  const input = tool.input
  const pairs = editPairs(tool.name, input)
  const showResult = tool.result && !(pairs && tool.status === 'done')
  let body: React.ReactNode
  if (pairs) {
    body = (
      <>
        {typeof input.file_path === 'string' && <div className="text-xs text-text-subtle font-mono truncate">{input.file_path}</div>}
        {pairs.map((pair, index) => <DiffView key={index} lines={diffLines(pair.before, pair.after)} />)}
      </>
    )
  } else if ((tool.name === 'Bash' || tool.name === 'PowerShell') && typeof input.command === 'string') {
    body = <Pre>{`$ ${input.command}`}</Pre>
  } else if (typeof input.file_path === 'string' && Object.keys(input).length <= 3) {
    body = <div className="text-xs text-text-subtle font-mono truncate">{input.file_path}</div>
  } else if ((tool.name === 'Agent' || tool.name === 'Task') && typeof input.prompt === 'string') {
    body = <Pre>{input.prompt}</Pre>
  } else if (Object.keys(input).length > 0) {
    body = <Pre>{JSON.stringify(input, null, 2)}</Pre>
  }
  return (
    <div className="ml-5 mt-1 mb-1.5 flex flex-col gap-1">
      {body}
      {showResult && <Pre tone={tool.status === 'error' ? 'error' : undefined}>{tool.result}</Pre>}
    </div>
  )
}

function WorkingLine({ compacting, waiting, since, tool }: { compacting: boolean; waiting: boolean; since?: number; tool: ChatToolItem | null }): React.ReactElement {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const seconds = since ? Math.max(0, Math.floor((now - since) / 1000)) : null
  const elapsed = seconds === null ? '' : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  const label = waiting ? 'Waiting for you' : compacting ? 'Compacting context' : tool ? tool.label : 'Working'
  return (
    <div className="flex items-center gap-2 text-sm text-text-muted py-0.5">
      <span className="w-3 h-3 flex items-center justify-center shrink-0">
        <span className={`w-1.5 h-1.5 rounded-full ${waiting ? 'bg-status-attention' : 'bg-accent status-pulse'}`} />
      </span>
      <span className="truncate">{label}</span>
      {elapsed && <span className="text-xs text-text-subtle tabular-nums">{elapsed}</span>}
      {!waiting && <span className="text-xs text-text-subtle">· esc to stop</span>}
    </div>
  )
}

/**
 * Desk layout: your message, the work (a live card, or one folded line), then the
 * answer. Follow-ups a hook woke Claude for come after it, each folded to a line,
 * so the answer to your message stays the one you read.
 */
const TurnBlock = memo(function TurnBlock({ turnKey, turn, compacting, waiting, since, backgroundTasks, onStopTask }: {
  turnKey: string
  turn: Turn
  compacting: boolean
  waiting: boolean
  since?: number
  backgroundTasks: readonly ChatTask[]
  onStopTask?: (taskId: string) => void
}): React.ReactElement {
  const card = (key: string, segment: Segment & { background?: boolean }): React.ReactElement => (
    <>
      <ProgressCard
        turnKey={key}
        turn={segment}
        compacting={compacting}
        waiting={waiting}
        since={segment.background ? segment.startedAt : since ?? segment.startedAt}
        backgroundTasks={segment.background ? backgroundTasks : NO_TASKS}
        onStopTask={onStopTask}
      />
      <GeneratedImages work={segment.work} />
    </>
  )
  return (
    <>
      {turn.user && <UserMessage item={turn.user} />}
      {turn.event && <TaskEventRow item={turn.event} />}
      {turn.live ? card(turnKey, turn) : turn.work.length > 0 && <FoldedWork turnKey={turnKey} turn={turn} />}
      {turn.answer.map((item) => <AssistantText key={item.id} id={item.id} text={item.text} streaming={item.streaming} uuid={item.uuid} />)}
      {turn.tail.map((item) => <Notice key={item.id} id={item.id} text={item.text} tone={item.tone} />)}
      {turn.followUps.map((followUp) => <FollowUpBlock key={followUp.key} followUp={followUp} card={card} />)}
    </>
  )
})

/**
 * A follow-up in flight is a live card whose steps include its text so far; done,
 * it is one line, and its answer opens with its work. Notices it ended on stay out.
 */
function FollowUpBlock({ followUp, card }: {
  followUp: FollowUp
  card: (key: string, segment: Segment & { background?: boolean }) => React.ReactElement
}): React.ReactElement {
  const inFlight = useMemo(() => ({ ...followUp, work: [...followUp.work, ...followUp.answer], answer: [] }), [followUp])
  return (
    <>
      {followUp.live ? card(followUp.key, inFlight) : <FoldedWork turnKey={followUp.key} turn={followUp} line={followUpLine(followUp)} withAnswer />}
      {followUp.tail.map((item) => <Notice key={item.id} id={item.id} text={item.text} tone={item.tone} />)}
    </>
  )
}

/** A finished turn's work as one line; open, it is the classic timeline of that turn. */
function FoldedWork({ turnKey, turn, line, withAnswer = false }: {
  turnKey: string
  turn: Segment
  /** The line to show instead of "Worked …". */
  line?: string
  /** Open, the answer shows after the work (a follow-up's, which stays folded). */
  withAnswer?: boolean
}): React.ReactElement {
  const [open, setOpen] = useState(false)
  const { focus } = useContext(TimelineContext)
  const openedFor = useRef(-1)
  const inside = useMemo(() => withAnswer ? [...turn.work, ...turn.answer] : turn.work, [withAnswer, turn.work, turn.answer])
  // Jumping to a call in here opens the fold; the row then scrolls and flashes.
  useEffect(() => {
    if (!focus || openedFor.current >= focus.seq || !inside.some((item) => item.id === focus.toolId)) return
    openedFor.current = focus.seq
    setOpen(true)
  }, [focus, inside])
  useReveal((reveal) => inside.some((item) => item.id === reveal.item), () => setOpen(true))
  const rows = useMemo(() => open ? buildTimeline(turn.work) : [], [open, turn.work])
  const failed = turn.work.some((item) => item.kind === 'tool' && item.status === 'error')
  return (
    <div className="text-sm">
      <button type="button" className="chat-row-btn w-full" onClick={() => setOpen(!open)} data-chat-item={`fold:${turnKey}`}>
        <ChevronRight size={12} className={`shrink-0 text-text-subtle transition-transform duration-(--motion-fast) ${open ? 'rotate-90' : ''}`} />
        <span className="truncate text-text-muted" title={line}>{line ?? foldedLine(turn)}</span>
        {failed && <span className="ml-auto pl-3 shrink-0 text-xs text-text-subtle" data-find-skip>some calls failed</span>}
      </button>
      {!open && <GeneratedImages work={turn.work} />}
      {open && (
        <div className="ml-1.5 mt-1 mb-1 flex flex-col gap-1.5 border-l border-border pl-3">
          {rows.map((row) => <Row key={row.key} row={row} />)}
          {withAnswer && turn.answer.map((item) => <AssistantText key={item.id} id={item.id} text={item.text} uuid={item.uuid} />)}
        </div>
      )}
    </div>
  )
}

function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** Steps kept on the live card; older ones fold into "N earlier steps". */
const CARD_STEPS = 8

/**
 * The turn in flight: what Claude is doing, in plain words, until it folds into the
 * answer. With `backgroundTasks` the turn has ended but work it started still runs:
 * a steady dot (Claude is idle), what runs and for how long, each with a Stop.
 */
function ProgressCard({ turnKey, turn, compacting, waiting, since, backgroundTasks, onStopTask }: {
  turnKey: string
  turn: Segment
  compacting: boolean
  waiting: boolean
  since?: number
  backgroundTasks: readonly ChatTask[]
  onStopTask?: (taskId: string) => void
}): React.ReactElement {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const steps = useMemo(() => progressSteps(turn.work), [turn.work])
  const todos = useMemo(() => latestTodos(turn.work), [turn.work])
  const [showAll, setShowAll] = useState(false)
  const hidden = showAll ? 0 : Math.max(0, steps.length - CARD_STEPS)
  const shown = steps.slice(hidden)
  const background = backgroundTasks.length > 0
  // In the background the header times the work still running, not the turn.
  const starts = backgroundTasks.map((task) => task.startedAt).filter((at): at is number => at !== undefined)
  const headSince = background && starts.length > 0 ? Math.min(...starts) : since
  const elapsed = headSince !== undefined ? clock(now - headSince) : undefined
  // Only hooks left (a Stop hook's security review, say): the answer is in, but the agent isn't done.
  const onlyHooks = background && backgroundTasks.every((task) => task.kind === 'hook')
  const label = waiting ? 'Waiting for you' : compacting ? 'Compacting context' : onlyHooks ? 'Waiting for hooks' : background ? 'Background' : 'Working'
  const agent = useContext(TimelineContext).agentLabel ?? 'Claude'
  const hint = waiting
    ? 'Answer below'
    : onlyHooks ? `${agent} picks up anything they find`
    : background ? `${agent} picks it up when it finishes` : "Folds into the answer when it's done · esc to stop"
  return (
    <div className="mt-1.5 rounded-lg border-[0.5px] border-border bg-surface-2 px-3 py-2.5 text-sm" data-testid="progress-card" data-background={background || undefined} data-chat-item={`card:${turnKey}`}>
      <div className="flex items-center gap-2" data-find-skip>
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${waiting ? 'bg-status-attention' : background ? 'bg-text-muted' : 'bg-text-muted desk-pulse'}`} />
        <span className="text-text">{label}</span>
        {elapsed && <span className="text-text-subtle tabular-nums">· {elapsed}</span>}
        <span className="ml-auto pl-3 text-xs text-text-subtle truncate">{hint}</span>
      </div>
      {(shown.length > 0 || hidden > 0) && (
        <div className="mt-2 flex flex-col gap-1">
          {hidden > 0 && (
            <button type="button" className="self-start text-xs text-text-subtle hover:text-text-muted cursor-pointer" onClick={() => setShowAll(true)} data-find-skip>
              {hidden === 1 ? '1 earlier step' : `${hidden} earlier steps`}
            </button>
          )}
          {shown.map((step, index) => {
            const last = index === shown.length - 1
            return (
              <div key={step.key} className="flex items-baseline gap-3 min-w-0">
                <span className="w-9 shrink-0 text-right font-mono text-xs text-text-subtle tabular-nums" data-find-skip>
                  {step.at !== undefined && since !== undefined ? clock(step.at - since) : ''}
                </span>
                <span className={`min-w-0 break-words ${last && !waiting ? 'text-text' : step.calls ? 'text-text-subtle' : 'text-text-muted'}`}>{step.text}</span>
              </div>
            )
          })}
        </div>
      )}
      {todos && <div className="mt-2"><TodoList tool={todos} /></div>}
      {background && (
        <div className="mt-2 pt-2 border-t-[0.5px] border-border flex flex-col gap-1" data-find-skip>
          {backgroundTasks.map((task) => (
            <div key={task.id} className="flex items-center gap-3 min-w-0" title={task.command ?? task.description}>
              <span className="w-9 shrink-0 text-right font-mono text-xs text-text-subtle tabular-nums">
                {task.startedAt !== undefined ? clock(now - task.startedAt) : ''}
              </span>
              <span className="min-w-0 truncate text-text-muted">{task.description}</span>
              {onStopTask && task.kind !== 'hook' && (
                <button
                  type="button"
                  className="ml-auto shrink-0 px-1.5 py-px rounded-md border-0 bg-transparent text-xs text-text-subtle hover:text-text hover:bg-surface-3 cursor-pointer"
                  onClick={() => onStopTask(task.id)}
                  data-testid="progress-card-stop"
                >
                  ■ Stop
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
