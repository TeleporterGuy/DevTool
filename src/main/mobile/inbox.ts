import { streamRunCommands, type StreamRunState } from '../../shared/stream-run'
import { describeActivity, type AgentActivity } from '../../shared/agent-activity'
import { finishedMark, isSnoozed, isUnread, statusTabs, taskStatus } from '../../shared/inbox-state'
import {
  chatTabAgent,
  isChatTabType,
  isSpentEphemeralProject,
  type Project,
  type GitDiffSummary,
  type ProjectsData,
  type Stream,
  type Tab,
  type TabStatusValue,
  type Task,
  type TaskLanding,
  type TaskWorktreeState
} from '../../shared/types'
import { findStreamOfTask, taskTabs } from '../../shared/streams'
import { childProgress, delegationTree, waitingOnChildren, type DelegationTree } from '../../shared/delegation'
import { promptQueue, promptQueueWatchedTask, queuedPromptStream } from '../../shared/prompt-queue'
import { projectSchedules, scheduleStreamId } from '../../shared/schedules'
import type { PlanAccount } from '../../shared/plan-limits'
import { limitWindow as wireLimitWindow, modelLimitWindows as wireModelLimitWindows } from './chat-view'
import { INBOX_TAB_TYPES, TASK_DRAFT_PROMPT_LIMIT, TaskLandingLimits } from '../../../protocol/ts/index.ts'
import type {
  TaskLanding as WireLanding,
  Inbox as MobileInbox,
  InboxPin as MobileInboxPin,
  InboxFolder as MobileInboxFolder,
  InboxPlanLimit as MobileInboxPlanLimit,
  InboxQueuedPrompt as MobileQueuedPrompt,
  InboxSchedule as MobileSchedule,
  InboxProject as MobileInboxProject,
  InboxStream as MobileInboxStream,
  InboxStreamRun as MobileInboxStreamRun,
  InboxTab as MobileInboxTab,
  InboxTask as MobileInboxTask,
  InboxTaskWorktree as WireWorktree,
  InboxMove as MobileMove,
  InboxSecretRequest as MobileSecretRequest,
  InboxAgent as MobileInboxAgent
} from '../../../protocol/ts/index.ts'
import type { SecretRequest } from '../../shared/secrets'

type MobileTabType = typeof INBOX_TAB_TYPES[number]
const MOBILE_TAB_TYPES: ReadonlySet<string> = new Set<string>(INBOX_TAB_TYPES)

/** A phone row is one line; the sidebar's label can carry a 160-char prompt. */
const ACTIVITY_LIMIT = 100

/** What main knows about each tab's process — `TabActivityRegistry` in production. */
export interface InboxTabLookup {
  statusOf: (tabId: string) => TabStatusValue
  activityOf: (tabId: string) => AgentActivity | null
  sinceOf: (tabId: string) => number | null
}

/**
 * Codex, Pi, Gemini and Vibe chat tabs reach the phone as their terminal kind with `chat: true`:
 * a phone that knows the flag opens them in its chat view, an older one shows
 * their status and says they run on the desktop.
 */
const PHONE_TYPE: Partial<Record<Tab['type'], MobileTabType>> = { 'codex-chat': 'codex', 'pi-chat': 'pi', 'gemini-chat': 'gemini', 'vibe-chat': 'vibe' }

function isMobileTab(tab: Tab): boolean {
  return MOBILE_TAB_TYPES.has(tab.type) || PHONE_TYPE[tab.type] !== undefined
}

function shortLabel(label: string | undefined): string | undefined {
  if (!label) return undefined
  return label.length > ACTIVITY_LIMIT ? `${label.slice(0, ACTIVITY_LIMIT - 1)}…` : label
}

/**
 * The activity line as the phone shows it. A secret is typed on the desktop
 * only (the value never goes to the phone), so its line says where to answer.
 */
export function phoneActivityLabel(activity: AgentActivity | undefined, status: TabStatusValue): string | undefined {
  if (status === 'attention' && activity?.waiting?.kind === 'secret') return `Needs secret ${activity.waiting.label}. Answer on desktop`
  return describeActivity(activity, status)
}

function buildTab(tab: Tab, lookup: InboxTabLookup): MobileInboxTab {
  const status = lookup.statusOf(tab.id)
  const out: MobileInboxTab = {
    id: tab.id,
    type: PHONE_TYPE[tab.type] ?? tab.type,
    title: tab.title,
    status: status ?? 'idle'
  }
  const since = lookup.sinceOf(tab.id)
  if (since !== null) out.since = since
  const activity = lookup.activityOf(tab.id)
  const label = shortLabel(phoneActivityLabel(activity ?? undefined, status))
  if (label) out.activity = label
  const topic = shortLabel(activity?.title ?? activity?.lastPrompt)
  if (topic) out.topic = topic
  if (PHONE_TYPE[tab.type]) out.chat = true
  return out
}

/**
 * The task's triage state as the desktop inbox reads it (SPEC.md §4.4), through the
 * same predicates, so the phone groups it the way the window does.
 */
function addTriage(out: Omit<MobileInboxTask, 'tabs'>, task: Task, now: number): void {
  const inbox = task.inbox
  if (!inbox) return
  if (inbox.eventAt !== undefined) out.eventAt = inbox.eventAt
  if (isUnread(task)) out.unread = true
  if (isSnoozed(task, now)) {
    if (inbox.snoozeUntilAttention) out.snoozeUntilAttention = true
    else if (inbox.snoozedUntil !== undefined) out.snoozedUntil = inbox.snoozedUntil
  }
}

/**
 * The task's one status (SPEC.md §4.4), from its status tabs only (main tab and
 * agent tabs, `statusTabs`), as the desktop Inbox and sidebar read it: an extra
 * terminal's bell lights only its own tab. `since` is the oldest change into that
 * status, `activity` the label of the first tab in it that has one.
 */
function taskStatusFields(task: Task, lookup: InboxTabLookup): Pick<MobileInboxTask, 'status' | 'since' | 'activity'> {
  const tabs = statusTabs(task)
  const statuses: Record<string, TabStatusValue> = {}
  for (const tab of tabs) statuses[tab.id] = lookup.statusOf(tab.id)
  const status = taskStatus(task, statuses)
  const out: Pick<MobileInboxTask, 'status' | 'since' | 'activity'> = { status: status ?? 'idle' }
  if (!status) return out
  const inStatus = tabs.filter((tab) => statuses[tab.id] === status)
  const sinces = inStatus.map((tab) => lookup.sinceOf(tab.id)).filter((since): since is number => since !== null)
  if (sinces.length > 0) out.since = Math.min(...sinces)
  for (const tab of inStatus) {
    const label = shortLabel(phoneActivityLabel(lookup.activityOf(tab.id) ?? undefined, status))
    if (label) {
      out.activity = label
      break
    }
  }
  return out
}

/**
 * A task's landing as the phone gets it (SPEC.md §4.4 `landing`): the first
 * files with their count, and git's message cut to fit a row.
 */
export function wireLanding(landing: TaskLanding): WireLanding {
  const out: WireLanding = { state: landing.state }
  if (landing.intent) out.intent = landing.intent
  const files = landing.files ?? []
  if (files.length > 0) {
    out.files = files.slice(0, TaskLandingLimits.files)
    out.fileCount = files.length
  }
  const message = landing.message?.trim()
  if (message) out.message = message.length > TaskLandingLimits.message ? `${message.slice(0, TaskLandingLimits.message - 1)}…` : message
  if (landing.state === 'blocked' && landing.untracked && landing.untracked > 0) out.untracked = landing.untracked
  return out
}

/** Coarse on purpose: every change is an inbox sent to every phone. */
const WORKTREE_PERCENT_STEP = 5
const WORKTREE_ERROR_LIMIT = 1000

/** Where making a task's worktree is, as the phone gets it (SPEC.md §8.37); nothing once it can start or was cancelled. */
export function wireWorktree(state: TaskWorktreeState | undefined): WireWorktree | undefined {
  if (state?.phase === 'creating' || state?.phase === 'setup') {
    const out: WireWorktree = { state: state.phase }
    if (state.phase === 'creating' && state.percent !== undefined) out.percent = Math.floor(state.percent / WORKTREE_PERCENT_STEP) * WORKTREE_PERCENT_STEP
    if (state.cancelling) out.cancelling = true
    return out
  }
  if (state?.phase === 'failed' && !state.cancelled) return { state: 'failed', error: state.error.slice(0, WORKTREE_ERROR_LIMIT) }
  return undefined
}

/** What making each task's worktree is at (§8.37), by task id. */
export type TaskWorktreeLookup = (taskId: string) => TaskWorktreeState | undefined

/** Each task's lines added and removed (§4.4 `diff`), by task id. */
export type TaskDiffLookup = (taskId: string) => GitDiffSummary | undefined

function buildTask(stream: Stream, task: Task, lookup: InboxTabLookup, now: number, diffs: TaskDiffLookup, worktrees: TaskWorktreeLookup, tree: DelegationTree): MobileInboxTask {
  const out: Omit<MobileInboxTask, 'tabs'> = {
    id: task.id,
    name: task.name,
    streamId: stream.id,
    streamName: stream.name,
    ...taskStatusFields(task, lookup)
  }
  if (task.lastInteractedAt !== undefined) out.lastInteractedAt = task.lastInteractedAt
  if (task.inbox?.attentionAt !== undefined) out.attentionAt = task.inbox.attentionAt
  addTriage(out, task, now)
  // A task with a worktree of its own (version 3): its branch, and where its landing is.
  if (task.workspace) out.branch = task.workspace.branchName
  if (task.landing) out.landing = wireLanding(task.landing)
  const diff = diffs(task.id)
  if (diff && (diff.added > 0 || diff.deleted > 0)) out.diff = { added: diff.added, deleted: diff.deleted }
  if (task.scheduledFrom) out.scheduled = task.scheduledFrom.name
  // Only while it shows on the desktop, so a phone needs no rules of its own.
  const finished = finishedMark(task, out.status === 'idle' ? null : out.status)
  if (finished) out.finished = { at: finished.at, ...(finished.summary ? { summary: finished.summary } : {}) }
  // Tasks started by another task (§8.26): nested under it while it is open.
  const parentTaskId = tree.parentOf.get(task.id)
  if (parentTaskId) out.parentTaskId = parentTaskId
  const children = childProgress(tree, task, lookup.statusOf)
  if (children) out.children = children
  if (waitingOnChildren(tree, task, lookup.statusOf) > 0) out.waiting = true
  // A draft an agent proposed (§8.31): its prompt, waiting for the user to start it.
  if (task.draft) {
    const chat = taskTabs(task).find(tab => isChatTabType(tab.type))
    out.draft = {
      prompt: task.draft.prompt.slice(0, TASK_DRAFT_PROMPT_LIMIT),
      agent: chat && isChatTabType(chat.type) ? chatTabAgent(chat.type) : 'claude',
      at: task.draft.at
    }
    if (task.draft.model) out.draft.model = task.draft.model
    if (task.draft.autopilot) out.draft.autopilot = true
    if (task.proposedBy) out.draft.proposedBy = task.proposedBy.name
  }
  const worktree = wireWorktree(worktrees(task.id))
  if (worktree) out.worktree = worktree
  const tabs = taskTabs(task)
    .filter(isMobileTab)
    .map((tab) => buildTab(tab, lookup))
  return { ...out, tabs }
}

/** A stream's command runs as this host has them (`StreamRuns.statesOfStream`). */
export type StreamRunLookup = (streamId: string) => StreamRunState[]

function buildStream(project: Project, stream: Stream, runs: StreamRunLookup): MobileInboxStream {
  const out: MobileInboxStream = { id: stream.id, name: stream.name }
  if (stream.isMain) out.main = true
  if (stream.workspace) out.branch = stream.workspace.branchName
  else if (stream.isMain && stream.taskWorktrees) out.taskWorktrees = true
  if (stream.promptQueueAutoRun) out.queueAutoRun = true
  const watched = promptQueueWatchedTask(stream)
  if (watched) out.queueTaskId = watched.taskId
  const commands = streamRunCommands(project, stream)
  const states = runs(stream.id)
  if (commands.length > 0) {
    out.runCommand = commands[0].command
    out.commands = commands.map(({ id, name, command }) => ({ id, name, command }))
  }
  // Phones from before named commands see the first command's run (or, with
  // every command removed, the run left over).
  const firstId = commands[0]?.id
  const first = firstId ? states.find(run => run.commandId === firstId) : states[0]
  if (first) out.run = wireRun(first)
  if (states.length > 0) {
    out.runs = states.map(run => ({ commandId: run.commandId, name: run.name, command: run.command, ...wireRun(run) }))
  }
  return out
}

function wireRun(run: StreamRunState): MobileInboxStreamRun {
  return {
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    ...(run.status === 'exited' && run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
    ...(run.taskId ? { taskId: run.taskId } : {})
  }
}

/** Project Home's queue, each prompt with the stream it runs in (a closed one's go to `main`). */
function buildQueue(project: Project): MobileQueuedPrompt[] {
  const out: MobileQueuedPrompt[] = []
  for (const item of promptQueue(project)) {
    const stream = queuedPromptStream(project, item)
    if (stream) out.push({ id: item.id, text: item.text, streamId: stream.id })
  }
  return out
}

/** The project's schedules (§4.4 `schedules`), each with the stream its runs go to. */
function buildSchedules(project: Project): MobileSchedule[] {
  return projectSchedules(project).map((schedule) => {
    const streamId = scheduleStreamId(project, schedule)
    const main = project.streams.find((stream) => stream.isMain)?.id
    const out: MobileSchedule = {
      id: schedule.id,
      name: schedule.name,
      prompt: schedule.prompt,
      every: schedule.every,
      unit: schedule.unit,
      nextRunAt: schedule.nextRunAt
    }
    if (streamId && streamId !== main) out.streamId = streamId
    if (schedule.paused) out.paused = true
    if (schedule.lastRun) {
      const { at, outcome, taskId, note } = schedule.lastRun
      out.lastRun = { at, outcome, ...(taskId ? { taskId } : {}), ...(note ? { note } : {}) }
    }
    return out
  })
}

/** Hidden (`hideFromMobile`) and spent ephemeral projects never reach a phone. */
export function isVisibleOnMobile(project: Project): boolean {
  return !project.hideFromMobile && !isSpentEphemeralProject(project)
}

/**
 * Archived streams and tasks live outside `project.streams` (`archive/<id>.json`),
 * so only open ones are ever sent.
 */
function buildProject(project: Project, lookup: InboxTabLookup, now: number, missingFolder: boolean, runs: StreamRunLookup, diffs: TaskDiffLookup, worktrees: TaskWorktreeLookup, moving: boolean): MobileInboxProject {
  const lastStream = project.streams.find((stream) => stream.id === project.lastStreamId)
  const queue = buildQueue(project)
  const schedules = buildSchedules(project)
  const tree = delegationTree([project])
  return {
    id: project.id,
    name: project.name,
    ...(project.emoji ? { emoji: project.emoji } : {}),
    remote: !!project.ssh,
    streams: project.streams.map((stream) => buildStream(project, stream, runs)),
    ...(project.lastUsedAt !== undefined ? { lastUsedAt: project.lastUsedAt } : {}),
    ...(lastStream ? { lastStreamId: lastStream.id } : {}),
    tasks: project.streams.flatMap((stream) => stream.tasks.map((task) => buildTask(stream, task, lookup, now, diffs, worktrees, tree))),
    ...(queue.length > 0 ? { queue } : {}),
    ...(schedules.length > 0 ? { schedules } : {}),
    ...(missingFolder ? { missingFolder: true as const } : {}),
    ...(moving ? { moving: true as const } : {})
  }
}

/** Projects in `projectOrder`, then any the order does not mention (it should mention all). */
function orderedProjects(data: ProjectsData): Project[] {
  const byId = new Map(data.projects.map((project) => [project.id, project]))
  const ordered: Project[] = []
  const seen = new Set<string>()
  for (const id of data.projectOrder ?? []) {
    const project = byId.get(id)
    if (!project || seen.has(id)) continue
    seen.add(id)
    ordered.push(project)
  }
  for (const project of data.projects) {
    if (!seen.has(project.id)) ordered.push(project)
  }
  return ordered
}

/**
 * The sidebar's Pinned list, in its order, cut to what the phone sees: a pin whose
 * project is hidden or spent, or whose stream or task is gone (archived too), is
 * left out. A task pin names the stream that holds the task now.
 */
function buildPinned(data: ProjectsData, visible: readonly Project[]): MobileInboxPin[] {
  const byId = new Map(visible.map((project) => [project.id, project]))
  const seen = new Set<string>()
  const out: MobileInboxPin[] = []
  for (const item of data.pinnedItems ?? []) {
    const project = byId.get(item.projectId)
    if (!project) continue
    let pin: MobileInboxPin
    let key: string
    if (item.type === 'project') {
      pin = { projectId: project.id }
      key = `project:${project.id}`
    } else if (item.type === 'stream') {
      if (!project.streams.some((stream) => stream.id === item.streamId)) continue
      pin = { projectId: project.id, streamId: item.streamId }
      key = `stream:${project.id}:${item.streamId}`
    } else {
      const stream = findStreamOfTask(project, item.taskId)
      if (!stream) continue
      pin = { projectId: project.id, streamId: stream.id, taskId: item.taskId }
      key = `task:${project.id}:${item.taskId}`
    }
    if (seen.has(key)) continue
    seen.add(key)
    out.push(pin)
  }
  return out
}

/**
 * The phone's read-only picture of this desktop (SPEC.md §4.4). Pure: hidden and
 * spent projects are filtered here, before anything is encrypted, and only agent
 * and terminal tabs make it out.
 */
export function buildInbox(
  data: ProjectsData,
  lookup: InboxTabLookup,
  desktop: { id: string; name: string },
  now: number,
  /** Local projects whose folder is gone (§4.4 `missingFolder`). */
  missingFolders: ReadonlySet<string> = new Set(),
  /** Streams' app runs (§8.19). */
  runs: StreamRunLookup = () => [],
  /** Tasks' lines added and removed (§4.4 `diff`). */
  diffs: TaskDiffLookup = () => undefined,
  /** Plan windows per claude.ai login (§4.4 `limits`) and per ChatGPT login (`codexLimits`). */
  planAccounts: readonly PlanAccount[] = [],
  /** Project moves (§8.30): this host's projects moving away, and the moves a desktop drives. */
  moves: { moving: ReadonlySet<string>; list: readonly MobileMove[] } = { moving: new Set(), list: [] },
  /** Open secret prompts of this host's tasks (§8.32 `secrets`). */
  secretRequests: readonly SecretRequest[] = [],
  /** The agents `task.new` can start (§4.4 `agents`). */
  agents: readonly MobileInboxAgent[] = [],
  /** The Inbox's folders (§8.35), already cut to what the phone may see (`mobileFolders`). */
  folders: readonly MobileInboxFolder[] = [],
  /** Tasks' worktrees being made (§8.37 `worktree`). */
  worktrees: TaskWorktreeLookup = () => undefined
): MobileInbox {
  const visible = orderedProjects(data).filter(isVisibleOnMobile)
  const inbox: MobileInbox = {
    desktop: { id: desktop.id, name: desktop.name },
    generatedAt: now,
    projects: visible.map((project) => buildProject(project, lookup, now, missingFolders.has(project.id), runs, diffs, worktrees, moves.moving.has(project.id)))
  }
  const pinned = buildPinned(data, visible)
  if (pinned.length > 0) inbox.pinned = pinned
  if (folders.length > 0) inbox.folders = [...folders]
  // ChatGPT logins (Codex) go in a field of their own: an older phone would take them for claude.ai ones.
  const limits = planAccounts.filter((account) => !account.agent).map(wirePlanLimit)
  if (limits.length > 0) inbox.limits = limits
  const codexLimits = planAccounts.filter((account) => account.agent === 'codex').map(wirePlanLimit)
  if (codexLimits.length > 0) inbox.codexLimits = codexLimits
  if (agents.length > 0) inbox.agents = agents.map((agent) => ({
    agent: agent.agent,
    modes: agent.modes.map(({ value, label }) => ({ value, label })),
    ...(agent.models?.length ? { models: agent.models } : {}),
    ...(agent.defaultModel ? { defaultModel: agent.defaultModel } : {})
  }))
  if (moves.list.length > 0) inbox.moves = [...moves.list]
  const visibleIds = new Set(visible.map((project) => project.id))
  const secrets = secretRequests.filter((request) => visibleIds.has(request.projectId)).map(wireSecretRequest)
  if (secrets.length > 0) inbox.secrets = secrets
  return inbox
}

/** An open secret prompt as the phone gets it (§8.32 `secrets`): never a value, only what is asked. */
export function wireSecretRequest(request: SecretRequest): MobileSecretRequest {
  const out: MobileSecretRequest = {
    id: request.id,
    kind: request.kind === 'approve' ? 'approve' : 'value',
    projectId: request.projectId,
    taskId: request.taskId,
    name: request.name,
    reason: request.reason,
    createdAt: request.createdAt
  }
  if (out.kind === 'approve') {
    if (request.file) out.target = request.file
  } else {
    out.file = request.file
    if (request.saved) out.saved = true
    if (request.canRemember === false) out.canRemember = false
  }
  return out
}

/** A login's windows as the inbox carries them (§4.4 `limits`): whole percents, Unix ms. */
export function wirePlanLimit(account: PlanAccount): MobileInboxPlanLimit {
  const out: MobileInboxPlanLimit = { account: account.email }
  if (account.plan) out.plan = account.plan
  const fiveHour = wireLimitWindow(account.fiveHour)
  if (fiveHour) out.fiveHour = fiveHour
  const sevenDay = wireLimitWindow(account.sevenDay)
  if (sevenDay) out.sevenDay = sevenDay
  const models = wireModelLimitWindows(account.models)
  if (models) out.models = models
  return out
}

/** Everything but `generatedAt`: equal keys mean the phone would see nothing new. */
export function inboxContentKey(inbox: MobileInbox): string {
  return JSON.stringify({ desktop: inbox.desktop, projects: inbox.projects, pinned: inbox.pinned, folders: inbox.folders, limits: inbox.limits, codexLimits: inbox.codexLimits, agents: inbox.agents, secrets: inbox.secrets })
}
