import type { AiTabType, AppConfig, DeskScope, Project, PromptBoxAgent, Stream, Task } from '../../../shared/types'
import { isChatTabType } from '../../../shared/types'
import { DEFAULT_CODEX_MODE, type ChatImage } from '../../../shared/claude-chat'
import { canHaveMainTaskWorktrees, findMainStream, streamDirectory, streamGivesTaskWorktrees, taskDirectory, taskWorktreesSupported } from '../../../shared/streams'
import { isTaskWorking, type StatusOf } from '../sidebar/closeRules'
import { availablePromptAgents, isCodexAgent, pickPromptAgent } from '../promptBox'
import { codexStartTier } from '../../../shared/codex-options'
import type { ChatModelOption } from '../../../shared/claude-chat'
import type { NewTaskSubmission } from '../newTask'
import { autopilotSupported } from '../../../shared/autopilot'
import { enabledAgents, projectReview, type ReviewSettings } from '../../../shared/review'
import { fuzzyMatch } from '../../palette/fuzzy'
import { composeTarget } from './deskInbox'
import { LOOP_DEFAULT_ROUNDS, LOOP_DEFAULT_TARGET, LOOP_JUDGES, normalizeLoopSettings, type LoopSettings } from '../../../shared/loop'

/** The Autopilot chip: off by default every time (decision 7), "+ Review" or "Loop" inside it. */
export interface DeskAutopilot {
  on: boolean
  review: boolean
  /** Who reviews, when picked here; else the project's ({@link withReview}). */
  reviewWith?: ReviewSettings | null
  /** An Autopilot loop (`shared/loop.ts`) instead of one review: its settings. */
  loop?: LoopSettings | null
}

export const AUTOPILOT_OFF: DeskAutopilot = { on: false, review: false }

/**
 * Whether a task in `stream` can run as a loop: it needs a worktree of its own
 * (checkpoints are commits, resets are hard), from its stream or asked for on `main`.
 */
export function loopAvailable(project: Project | undefined, stream: Stream | undefined): boolean {
  if (!project) return false
  const target = stream ?? findMainStream(project)
  return startsInOwnWorktree(project, target) || canStartInOwnWorktree(project, target)
}

const LOOP_SETTINGS_KEY = 'devtool.desk.loopSettings'

/** The loop settings last fired with: the next loop starts from them. */
export function readLoopSettings(): LoopSettings {
  try {
    const raw = window.localStorage.getItem(LOOP_SETTINGS_KEY)
    const parsed = raw ? normalizeLoopSettings(JSON.parse(raw) as Partial<LoopSettings>) : null
    if (parsed) return parsed
  } catch { /* storage blocked or junk: the defaults */ }
  return { target: LOOP_DEFAULT_TARGET, rounds: LOOP_DEFAULT_ROUNDS, judges: [...LOOP_JUDGES] }
}

export function writeLoopSettings(settings: LoopSettings): void {
  try { window.localStorage.setItem(LOOP_SETTINGS_KEY, JSON.stringify(settings)) } catch { /* storage blocked */ }
}

/** Who reviews a task `agent` does in `project` unless someone else is picked: the project's reviewers, else an agent that didn't write the code. */
export function defaultReview(config: AppConfigAgents | null | undefined, project: Project | undefined, agent: PromptBoxAgent | null): ReviewSettings {
  const author = (agent ?? 'claude').replace(/-chat$/, '') as AiTabType
  const review = projectReview(project, author, enabledAgents(config))
  // "+ Review" on a project that lands unreviewed still means a review.
  return review.reviewers.length > 0 ? review : projectReview(undefined, author, enabledAgents(config))
}

type AppConfigAgents = Partial<Pick<AppConfig, 'enableClaude' | 'enableCodex' | 'enablePi' | 'enableGemini'>>

/** The chip's choice with its reviewers named, as a task is filed with it. */
export function withReview(autopilot: DeskAutopilot, config: AppConfigAgents | null | undefined, project: Project | undefined, agent: PromptBoxAgent | null): DeskAutopilot {
  return autopilot.review && !autopilot.reviewWith ? { ...autopilot, reviewWith: defaultReview(config, project, agent) } : autopilot
}

/** Whether the chip can be offered for this start. */
export function autopilotAvailable(project: Project | undefined, agent: PromptBoxAgent | null): boolean {
  return !!project && !!agent && isChatTabType(agent) && autopilotSupported(project)
}

/**
 * Starting a task from the desk (its compose box and the ⌘K bar): which agent,
 * what gets filed, and the project and stream you last fired into (the default
 * aim when the column shows All, or the project without a stream).
 */
const LAST_PROJECT_KEY = 'devtool.desk.lastProjectId'
const LAST_STREAM_KEY = 'devtool.desk.lastStreamId'

export function readLastWhere(): DeskScope | null {
  try {
    const projectId = window.localStorage.getItem(LAST_PROJECT_KEY)
    if (!projectId) return null
    const streamId = window.localStorage.getItem(LAST_STREAM_KEY)
    return streamId ? { projectId, streamId } : { projectId }
  } catch { return null }
}

export function writeLastWhere(project: Project, stream: Stream | undefined): void {
  try {
    window.localStorage.setItem(LAST_PROJECT_KEY, project.id)
    if (stream && !stream.isMain) window.localStorage.setItem(LAST_STREAM_KEY, stream.id)
    else window.localStorage.removeItem(LAST_STREAM_KEY)
  } catch { /* storage blocked: the default just falls back */ }
}

/**
 * The agents a project offers and the one a task starts with: a chip's pick,
 * else Settings' quick-task agent (Claude chat unless changed), else the saved one.
 * `isDefault`: it is the Settings one, so the compose box needn't name it.
 */
export function deskAgents(
  config: AppConfig,
  project: Project | undefined,
  override: PromptBoxAgent | null
): { agents: PromptBoxAgent[]; agent: PromptBoxAgent | null; isDefault: boolean } {
  const agents = project ? availablePromptAgents(config, project) : []
  const preferred = config.deskAgent ?? 'claude-chat'
  const agent = (override && agents.includes(override) ? override : null)
    ?? (agents.includes(preferred) ? preferred : pickPromptAgent(config.promptBoxAgent, agents))
  return { agents, agent, isDefault: agent === preferred }
}

/** Interactive Codex tasks use the default reviewer. Autopilot runs unattended. Only chats take images and Autopilot. */
export function deskSubmission(
  project: Project,
  stream: Stream | undefined,
  agent: PromptBoxAgent | null,
  prompt: string,
  autopilot?: DeskAutopilot | null,
  images?: readonly ChatImage[]
): NewTaskSubmission {
  const anyChat = !!agent && agent.endsWith('-chat')
  const onAutopilot = !!autopilot?.on && anyChat && autopilotSupported(project)
  const loop = onAutopilot && autopilot?.loop && loopAvailable(project, stream) ? normalizeLoopSettings(autopilot.loop) : null
  return {
    target: { kind: 'project', projectId: project.id },
    ...(agent && isCodexAgent(agent) ? { preserveModePreference: true } : {}),
    ...(stream ? { streamId: stream.id } : {}),
    ...(onAutopilot ? { autopilot: { review: !loop && autopilot!.review, ...(!loop && autopilot!.review && autopilot!.reviewWith ? { reviewWith: autopilot!.reviewWith } : {}), ...(loop ? { loop } : {}) } } : {}),
    ...(loop && !startsInOwnWorktree(project, stream ?? findMainStream(project)) ? { ownWorktree: true } : {}),
    ...(agent
      ? { start: { agent, prompt: {
          text: prompt,
          ...(isCodexAgent(agent) ? { mode: onAutopilot ? 'auto' : DEFAULT_CODEX_MODE }
            : agent === 'claude-chat' || agent === 'claude' ? { mode: 'auto' } : {}),
          ...(anyChat && images?.length ? { images: [...images] } : {})
        } } }
      : { terminal: { command: prompt } })
  }
}

/**
 * Quick tasks share only the Fast switch with the full form. Resolve it
 * against Codex's default model, leaving model and effort unspecified.
 */
export function withCodexFast(
  submission: NewTaskSubmission,
  config: Partial<Pick<AppConfig, 'promptBoxCodexFast'>>,
  models: readonly ChatModelOption[]
): NewTaskSubmission {
  const start = submission.start
  if (!start || !isCodexAgent(start.agent)) return submission
  const serviceTier = codexStartTier(models, '', config.promptBoxCodexFast)
  if (!serviceTier) return submission
  return { ...submission, start: { ...start, prompt: { ...start.prompt, serviceTier } } }
}

/** Whether a new task in `stream` gets a worktree of its own (a task-worktree stream in a project that has them). */
export function startsInOwnWorktree(project: Project, stream: Stream | undefined): boolean {
  return streamGivesTaskWorktrees(stream) && taskWorktreesSupported(project)
}

/**
 * The tasks whose agent is working in the folder a new task in `stream` (none:
 * `main`) would start in: the project folder, or a stream worktree its tasks
 * share. Empty when the new task gets a worktree of its own. Two agents in one
 * folder edit the same files, so starting there warns. `inStreamFolder`: the
 * task skips the worktree its stream gives (`Task.sharesStreamWorktree`).
 */
export function busyInSameFolder(project: Project, stream: Stream | undefined, statusOf: StatusOf, inStreamFolder = false): Task[] {
  const target = stream ?? findMainStream(project)
  if (startsInOwnWorktree(project, target) && !inStreamFolder) return []
  const dir = streamDirectory(project, target)
  return project.streams.flatMap(candidate => candidate.tasks)
    .filter(task => isTaskWorking(task, statusOf) && taskDirectory(project, task) === dir)
}

/**
 * Whether a start can be queued behind the agents in its folder instead: main
 * sends a chat its first prompt by itself, so a chat can wait; a terminal can't,
 * and pictures don't wait in the queue.
 */
export function canQueueStart(agent: PromptBoxAgent | null, images = 0): boolean {
  return !!agent && isChatTabType(agent) && images === 0
}

/**
 * What a start does when its folder is busy (the same-folder warning's choice):
 * wait for the agents there (`queue`), take a worktree of its own (`worktree`),
 * or start in the folder alongside them (`here`).
 */
export type BusyChoice = 'queue' | 'worktree' | 'here'

/**
 * Whether a new task in `stream` can take a worktree of its own although the
 * stream doesn't give them: `main` with its task worktrees off, in a project
 * that supports them (`Task.ownWorktree`).
 */
export function canStartInOwnWorktree(project: Project, stream: Stream | undefined): boolean {
  const target = stream ?? findMainStream(project)
  return !!target?.isMain && !streamGivesTaskWorktrees(target) && canHaveMainTaskWorktrees(project)
}

/** The warning's choices, the default first: Queue when the start can wait, then Own worktree, and always Start here. */
export function busyChoices(project: Project, stream: Stream | undefined, canQueue: boolean): BusyChoice[] {
  return [
    ...(canQueue ? ['queue' as const] : []),
    ...(canStartInOwnWorktree(project, stream) ? ['worktree' as const] : []),
    'here'
  ]
}

/** The choice a start follows: none while the folder is free, else the picked one while it is offered, else the default. */
export function effectiveBusyChoice(busy: readonly Task[], choices: readonly BusyChoice[], picked: BusyChoice | null): BusyChoice | null {
  if (busy.length === 0) return null
  return picked && choices.includes(picked) ? picked : choices[0]
}

/** The warning's one line: who works where. */
export function sameFolderWarning(project: Project, stream: Stream | undefined, busy: readonly Task[]): string {
  const target = stream ?? findMainStream(project)
  const where = target?.workspace ? `the ${target.name} worktree` : 'the project folder'
  const who = busy.length === 1 ? `"${busy[0].name}" is` : `${busy.length} agents are`
  return `${who} already working in ${where}. Two agents there edit the same files.`
}

/** When you last worked in a stream: its most recently touched task. */
function streamRecency(stream: Stream): number {
  return stream.tasks.reduce((latest, task) => Math.max(latest, task.lastInteractedAt ?? 0), 0)
}

/** When you last worked in a project, across its streams. */
export function projectRecency(project: Project): number {
  return project.streams.reduce((latest, stream) => Math.max(latest, streamRecency(stream)), 0)
}

/**
 * The `@project` being typed at the caret: an `@` at the start or after
 * whitespace, with no whitespace between it and the caret. Null when there is none.
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]))) return null
  const query = before.slice(at + 1)
  return /\s/.test(query) ? null : { start: at, query }
}

/** A row of the compose box's where picker: a project, or one of its non-main streams. */
export interface WhereOption {
  key: string
  project: Project
  stream?: Stream
}

/**
 * The stream a where row aims at: a stream row its stream, a project row the
 * project's last stream (the one last fired into there, else the one it was
 * last left in), else `main`. The row shows it, so ↵ goes where it says.
 */
export function whereStream(option: WhereOption, last: DeskScope | null): Stream | undefined {
  return option.stream ?? composeTarget([option.project], { projectId: option.project.id }, last)?.stream ?? findMainStream(option.project)
}

/** Where a picked row aims the compose box: always a stream, so no later fallback moves it. */
export function whereScope(option: WhereOption, last: DeskScope | null): DeskScope {
  const stream = whereStream(option, last)
  return stream ? { projectId: option.project.id, streamId: stream.id } : { projectId: option.project.id }
}

/**
 * The where picker's rows, most recently worked in first: each project row
 * (aimed at its last stream, see `whereStream`) followed by its other
 * streams, main first. The stream the project row aims at gets no row of its
 * own, so ↵ on `@project` lands in the last stream and ↓ reaches the rest.
 * Typed text narrows them (a project row matches on "project <its stream>",
 * a stream row on "project stream"), best first.
 */
export function whereOptions(projects: readonly Project[], filter: string, last: DeskScope | null = null): WhereOption[] {
  const byRecency = <T>(items: readonly T[], at: (item: T) => number): T[] =>
    items.map((item, index) => ({ item, index, at: at(item) }))
      .sort((x, y) => y.at - x.at || x.index - y.index)
      .map(entry => entry.item)
  const all: { option: WhereOption; texts: string[] }[] = byRecency(projects, projectRecency).flatMap(project => {
    const row: WhereOption = { key: project.id, project }
    const aimed = whereStream(row, last)
    const main = findMainStream(project)
    const others = byRecency(project.streams.filter(stream => !stream.isMain), streamRecency)
    const rest = (main ? [main, ...others] : others).filter(stream => stream.id !== aimed?.id)
    return [
      { option: row, texts: aimed ? [project.name, `${project.name} ${aimed.name}`] : [project.name] },
      ...rest.map(stream => ({ option: { key: `${project.id}:${stream.id}`, project, stream }, texts: [`${project.name} ${stream.name}`] }))
    ]
  })
  const query = filter.trim()
  if (!query) return all.map(entry => entry.option)
  return all
    .map(entry => ({ option: entry.option, score: Math.max(...entry.texts.map(text => fuzzyMatch(query, text)?.score ?? -1)) }))
    .filter(scored => scored.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map(scored => scored.option)
}
