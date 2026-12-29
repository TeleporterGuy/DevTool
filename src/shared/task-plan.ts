/**
 * Tasks that start after others land (`Task.after`): the rules main's queue
 * runner (`main/queued-task-runner.ts`), the Plan card and the MCP tools share.
 *
 * A task waits, queued, until each task it names has landed, or closed with
 * nothing left behind. One closed without landing (its work dropped or kept on
 * its branch), cancelled before it ran, or deleted holds it: the user starts it
 * anyway, points it at another task, or cancels it.
 */
import type { ArchivedTask, ProjectArchive } from './archive'
import { autopilotActive } from './autopilot'
import type { ReviewSettings } from './review'
import { findStreamOfTask, findTaskInProject, mapTaskInProject, projectTasks } from './streams'
import type { AiTabType, Project, Task, TaskAfter } from './types'

/** A step the user adds on the Plan card: an Autopilot task that starts once `after` landed. */
export interface PlanStepRequest {
  prompt: string
  /** Task ids, at least one. */
  after: string[]
  agent?: AiTabType
  /** Absent: the project's. */
  review?: ReviewSettings
}

/** What the user changes on a step that hasn't started. */
export type PlanStepEdit = Partial<Pick<PlanStepRequest, 'prompt' | 'after' | 'review'>>

export type PlanStepResult = { ok: true; taskId: string } | { ok: false; error: string }

export const PLAN_PROMPT_LIMIT = 100_000
/** Tasks one task can wait for. */
export const PLAN_AFTER_LIMIT = 20

/** Where a task another one waits for stands. */
export type AfterState = 'waiting' | 'landed' | 'closed' | 'removed'

function landings(task: Task): number {
  return task.landedCommits?.length ?? 0
}

/** The link to `task` as it is now: what it landed before doesn't count. */
export function afterTask(task: Task): TaskAfter {
  const before = landings(task)
  return { taskId: task.id, name: task.name, ...(before > 0 ? { landedBefore: before } : {}) }
}

function archivedTask(archive: ProjectArchive | null, taskId: string): ArchivedTask | undefined {
  const find = (entries: readonly ArchivedTask[]): ArchivedTask | undefined => entries.find(entry => entry.task.id === taskId)
  return archive ? find(archive.tasks) ?? find(archive.streams.flatMap(stream => stream.doneTasks)) : undefined
}

/** Where a task's work lands: its parent task's branch (`delegatedFrom.parentBranch`), else its stream. */
export function landsIn(task: Pick<Task, 'delegatedFrom'>, streamId: string): string {
  return task.delegatedFrom?.parentBranch ? `branch:${task.delegatedFrom.parentBranch}` : `stream:${streamId}`
}

/** {@link landsIn} of a task of the project, open or closed; null when it is gone. */
export function taskLandsIn(project: Project, taskId: string, archive: () => ProjectArchive | null): string | null {
  const open = findTaskInProject(project, taskId)
  const stream = open && findStreamOfTask(project, taskId)
  if (open && stream) return landsIn(open, stream.id)
  const closed = archivedTask(archive(), taskId)
  return closed ? landsIn(closed.task, closed.streamId) : null
}

/** Open tasks that wait for `taskId` to land. */
export function tasksAfter(project: Project, taskId: string): Task[] {
  return projectTasks(project).filter(task => task.queued && task.after?.some(after => after.taskId === taskId && after.state !== 'landed'))
}

/** Why `task` can't go elsewhere (another stream or project) while a plan holds it, or null. */
export function planMoveBlocker(project: Project, task: Task): string | null {
  if (task.queued && task.after?.length) return 'It waits for other tasks here to land. Start or cancel it first.'
  const next = tasksAfter(project, task.id)[0]
  return next ? `"${next.name}" starts after it, from its work here.` : null
}

/** `archive` is asked for only once the task is no longer open. */
export function afterState(project: Project, after: TaskAfter, archive: () => ProjectArchive | null): AfterState {
  if (after.state === 'landed') return 'landed'
  const landed = (task: Task): boolean => landings(task) > (after.landedBefore ?? 0)
  const open = findTaskInProject(project, after.taskId)
  // Landed along the way, with Autopilot still at it: more is coming.
  if (open) return landed(open) && !autopilotActive(open) ? 'landed' : 'waiting'
  const closed = archivedTask(archive(), after.taskId)?.task
  if (!closed) return 'removed'
  if (landed(closed)) return 'landed'
  return closed.closedUnlanded || closed.queued || closed.draft ? 'closed' : 'landed'
}

/**
 * The links for `ids`, for a task about to be queued (or, with `taskId`, one
 * queued already): each must be a task of the project that can still land, and
 * land where the new one starts from and lands itself (`target`, {@link landsIn}),
 * or its work wouldn't be there. None may wait for `taskId` itself.
 */
export function resolveAfter(project: Project, ids: readonly string[], archive: () => ProjectArchive | null, target: string, taskId?: string): { ok: true; after: TaskAfter[] } | { ok: false; error: string } {
  const after: TaskAfter[] = []
  for (const id of new Set(ids)) {
    const open = findTaskInProject(project, id)
    if (open?.judgeOf) return { ok: false, error: 'A judge task lands nothing, so nothing can start after it.' }
    if (taskId !== undefined && afterCycle(project, taskId, id)) return { ok: false, error: `"${open?.name ?? id}" itself waits for this task.` }
    const lands = taskLandsIn(project, id, archive)
    if (lands !== null && lands !== target) {
      return { ok: false, error: `"${open?.name ?? archivedTask(archive(), id)?.task.name ?? id}" lands into another branch than this task, which would start without its work.` }
    }
    if (open) {
      after.push(afterTask(open))
      continue
    }
    const closed = archivedTask(archive(), id)?.task
    if (!closed) return { ok: false, error: `No such task in the project: ${id}` }
    const state = afterState(project, { taskId: id, name: closed.name }, archive)
    if (state !== 'landed') return { ok: false, error: `"${closed.name}" was closed without landing.` }
    after.push({ taskId: id, name: closed.name, state })
  }
  if (after.length > PLAN_AFTER_LIMIT) return { ok: false, error: `A task can start after at most ${PLAN_AFTER_LIMIT} others.` }
  return { ok: true, after }
}

/**
 * The commits `task`'s links landed since it was linked to them (their
 * `landedCommits`, open or closed): what its worktree must hold when it starts.
 */
export function afterLandedCommits(project: Project, task: Pick<Task, 'after'>, archive: () => ProjectArchive | null): string[] {
  return (task.after ?? []).flatMap(after => {
    const linked = findTaskInProject(project, after.taskId) ?? archivedTask(archive(), after.taskId)?.task
    return linked?.landedCommits?.slice(after.landedBefore ?? 0) ?? []
  })
}

/** Its links as recorded: free to start once every one landed. */
export function afterReady(task: Pick<Task, 'after'>): boolean {
  return (task.after ?? []).every(after => after.state === 'landed')
}

/** The links that never will land by themselves. */
export function afterBroken(task: Pick<Task, 'after'>): TaskAfter[] {
  return (task.after ?? []).filter(after => after.state === 'closed' || after.state === 'removed')
}

/**
 * The project with every queued task's links marked as they stand now, or
 * `project` itself when nothing changed. Landed is final (archives are pruned);
 * closed is not: a reopened task can still land.
 */
export function markAfters(project: Project, archive: () => ProjectArchive | null): Project {
  let next = project
  for (const task of projectTasks(project)) {
    if (!task.queued || !task.after?.length) continue
    const after = task.after.map((link): TaskAfter => {
      const state = afterState(project, link, archive)
      // A task is often renamed just after it is made.
      const name = findTaskInProject(project, link.taskId)?.name ?? link.name
      if ((link.state ?? 'waiting') === state && name === link.name) return link
      const { state: _state, ...rest } = link
      return { ...rest, name, ...(state === 'waiting' ? {} : { state }) }
    })
    if (after.some((link, i) => link !== task.after![i])) next = mapTaskInProject(next, task.id, t => ({ ...t, after }))
  }
  return next
}

/** "after Settings UI", or why it can't go on. */
export function afterLine(task: Pick<Task, 'after'>): string | null {
  const broken = afterBroken(task)
  if (broken.length > 0) return `“${broken[0].name}” ${broken[0].state === 'removed' ? 'was deleted' : 'closed without landing'}`
  const waiting = (task.after ?? []).filter(after => after.state !== 'landed')
  return waiting.length > 0 ? `after ${waiting.map(after => after.name).join(' and ')}` : null
}

/** Whether `task` waiting for `onId` would make a circle (or it waits for itself). */
export function afterCycle(project: Project, taskId: string, onId: string): boolean {
  const seen = new Set<string>()
  const reaches = (id: string): boolean => {
    if (id === taskId) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (findTaskInProject(project, id)?.after ?? []).some(after => after.state !== 'landed' && reaches(after.taskId))
  }
  return reaches(onId)
}

// ---- the Plan card ---------------------------------------------------------------------

export interface PlanStep {
  task: Task
  /** Closed: its archive entry. */
  done?: ArchivedTask
}

export interface TaskPlan {
  /** Its parent task's id, or its first step's. */
  id: string
  name: string
  /** The open task whose agent made the plan. */
  parent?: Task
  /** In an order each step comes after those it waits for. */
  steps: PlanStep[]
}

/**
 * The project's plans that still have an open step: tasks linked by
 * `Task.after`, together with the other tasks the same parent started.
 */
export function taskPlans(project: Project, archive: ProjectArchive | null): TaskPlan[] {
  const open = projectTasks(project).filter(task => !task.judgeOf)
  const closed = archive ? [...archive.tasks, ...archive.streams.flatMap(stream => stream.doneTasks)] : []
  const steps = new Map<string, PlanStep>()
  for (const entry of closed) if (!entry.task.judgeOf) steps.set(entry.task.id, { task: entry.task, done: entry })
  for (const task of open) steps.set(task.id, { task })

  // Union-find over the links, and over the children of a parent that has any.
  const group = new Map<string, string>()
  const root = (id: string): string => {
    let at = id
    while ((group.get(at) ?? at) !== at) at = group.get(at)!
    return at
  }
  const join = (a: string, b: string): void => { group.set(root(a), root(b)) }
  const linked = new Set<string>()
  for (const { task } of steps.values()) {
    for (const after of task.after ?? []) {
      linked.add(task.id)
      if (!steps.has(after.taskId)) continue
      linked.add(after.taskId)
      join(task.id, after.taskId)
    }
  }
  const byParent = new Map<string, string[]>()
  for (const { task } of steps.values()) {
    const parent = task.delegatedFrom?.taskId
    if (parent) byParent.set(parent, [...(byParent.get(parent) ?? []), task.id])
  }
  for (const ids of byParent.values()) {
    if (!ids.some(id => linked.has(id))) continue
    for (const id of ids) {
      linked.add(id)
      join(id, ids[0])
    }
  }

  const groups = new Map<string, PlanStep[]>()
  for (const id of linked) {
    const at = root(id)
    groups.set(at, [...(groups.get(at) ?? []), steps.get(id)!])
  }
  const plans: TaskPlan[] = []
  for (const members of groups.values()) {
    if (members.every(step => step.done)) continue
    const ordered = inOrder(members)
    const from = ordered.find(step => step.task.delegatedFrom)?.task.delegatedFrom
    const parent = from ? open.find(task => task.id === from.taskId) : undefined
    plans.push({
      id: from?.taskId ?? ordered[0].task.id,
      name: parent?.name ?? from?.name ?? ordered[0].task.name,
      ...(parent ? { parent } : {}),
      steps: ordered
    })
  }
  return plans
}

/** Closed ones first (oldest first), then as they are listed, each after what it waits for. */
function inOrder(members: readonly PlanStep[]): PlanStep[] {
  const byId = new Map(members.map(step => [step.task.id, step]))
  const listed = [
    ...members.filter(step => step.done).sort((a, b) => a.done!.archivedAt - b.done!.archivedAt),
    ...members.filter(step => !step.done).sort((a, b) => Number(!!a.task.queued) - Number(!!b.task.queued) || (a.task.queued?.at ?? 0) - (b.task.queued?.at ?? 0))
  ]
  const out: PlanStep[] = []
  const seen = new Set<string>()
  const add = (step: PlanStep): void => {
    if (seen.has(step.task.id)) return
    seen.add(step.task.id)
    for (const after of step.task.after ?? []) {
      const before = byId.get(after.taskId)
      if (before) add(before)
    }
    out.push(step)
  }
  for (const step of listed) add(step)
  return out
}
