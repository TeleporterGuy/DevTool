import { createHash } from 'crypto'
import { shellsRunning, type AgentActivity } from '../shared/agent-activity'
import { autopilotActive, autopilotSupported, autopilotTab, loopResumable, resumedAutopilot, stoppedAutopilot } from '../shared/autopilot'

export { autopilotTab }
import { findTaskInProject, landingTargetName, mapTaskInProject, needsTaskWorktree, streamTakesLandings, taskDirectory, taskWorktreesSupported } from '../shared/streams'
import type { AiTabType, Project, ProjectsData, Stream, Tab, TabStatusValue, Task, TaskAutopilot, TaskLandingIntent, TaskLandingResult } from '../shared/types'
import { canReviewAgain, reviewerLabel, reviewOf, YOUR_REVIEW_REASON } from '../shared/review'
import { findingsPrompt, type AgentReview, type ReviewAsk } from './agent-review'
import type { GitRunner } from './git-runner'
import { LoopDriver, type LoopDeps } from './autopilot-loop'
import type { TaskLandingManager } from './task-landing'

/**
 * Autopilot (desk redesign decision 7): a task fired with the chip goes from
 * its first turn to the Done tab with nobody looking. Claude works in auto
 * mode; when its turn ends the task needs files changed, then its reviewers
 * (`shared/review.ts`) look at the diff one after the other, each headless. The
 * first findings go back to the agent, and its next turn is reviewed again from
 * the first reviewer on, up to the run's number of reviews; then it lands as
 * ✓ Done does, a conflict going to the agent first
 * (`TaskLandingManager.fixWithAgent`). With the user among the reviewers it
 * waits for their Done instead.
 *
 * Anything that wants a person hands the task back (`phase: 'stopped'`, which
 * the inbox shows as Needs you): a question or a permission, a turn that
 * failed, the agent gone, you pressing Stop, no files changed, findings left
 * after the last review, a reviewer failing, a landing that won't go through.
 * A stopped run is never picked up again: you take it from there. Two
 * exceptions: a loop stopped while its worker had the turn (an API error, say)
 * resumes when you write to the worker (`loopResumable`), and a run out of
 * reviews goes on when you ask for more (`reviewAgain`).
 *
 * A turn is over when the tab leaves `working`, which waits for what the turn
 * left running: background agents and shells (see `statusOf`), and hooks still going after its
 * Stop. One of those is an `asyncRewake` review (the security-guidance plugin)
 * that can wake Claude with findings to fix; Autopilot acts after that turn.
 *
 * Main is the one place this can live: it outlasts the windows, and every
 * window sees the same projects (a window-side runner would act once per window).
 * State is on `Task.autopilot`, so the inbox shows where a run is; a restart
 * ends the agent's turn, so a run still going at startup is handed back.
 */

/** How long a finished turn must stay finished before Autopilot acts (a resumed turn, a Done clicked meanwhile). */
const SETTLE_MS = 1500
/** DevTool's hooks file is never the task's work. */
const HOOK_FILE = '.claude/settings.local.json'
const REASON_MAX = 240

export interface AutopilotDeps {
  peek(): ProjectsData
  commit(next: ProjectsData): void
  subscribeProjects(listener: () => void): () => void
  /** Main's tab statuses and activity (`TabActivityRegistry`), and their change feed. */
  statusOf(tabId: string): TabStatusValue
  activityOf(tabId: string): AgentActivity | null
  subscribe(listener: (tabId: string) => void): () => void
  runner: GitRunner
  /** One headless review by `agent` in `cwd` (`runAgentReview`). */
  review(agent: AiTabType, cwd: string, ask: ReviewAsk): Promise<AgentReview>
  /** Types `text` into the agent tab and submits it. Throws when it can't. */
  sendToAgent(project: Project, task: Task, tab: Tab, text: string): Promise<void>
  landing: Pick<TaskLandingManager, 'landTask' | 'fixWithAgent' | 'isBusy'>
  /** Ends a task's tabs and archives it: Done for a task with no worktree of its own. */
  archiveTask(project: Project, task: Task): Promise<void>
  /**
   * Tasks it started (MCP `start_task`) still work. Its turn's end then waits:
   * their finishing wakes it with a message (`delegation-delivery.ts`), and
   * Autopilot moves on when that turn ends with none left working.
   */
  waitingOnChildren?(taskId: string): boolean
  /** What an Autopilot loop (`TaskAutopilot.loop`) needs besides the above; absent, a loop stops. */
  loop?: Omit<LoopDeps, 'peek' | 'statusOf' | 'activityOf' | 'subscribe' | 'subscribeProjects' | 'runner' | 'sendToAgent' | 'log' | 'now' | 'settleMs'>
  log(message: string): void
  now?(): number
  settleMs?: number
}

interface Found {
  project: Project
  stream: Stream
  task: Task
  autopilot: TaskAutopilot
  tab: Tab
}

/** What the task changed, measured from `base`, in `root` (the git checkout it works in). */
export interface AutopilotDiff {
  root: string
  base: string
  /** Where the work goes, in words for a reviewer. */
  target: string
  files: number
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 1)}…` : line
}

/** Why a turn that ended waiting on you stops the run. */
export function attentionReason(activity: AgentActivity | null): string {
  const waiting = activity?.waiting
  if (waiting?.kind === 'error') return `The turn failed: ${waiting.label}`
  if (waiting?.kind === 'permission') return `Wants a permission: ${waiting.label.replace(/^Permission:\s*/, '')}`
  return 'The agent asked you something'
}

/** A landing's result as the reason a run stops, or null when it went through (or goes on). */
export function landingStopReason(result: TaskLandingResult, streamName: string): string | null {
  switch (result.status) {
    case 'landed':
    case 'nothing':
    case 'removed':
    case 'fixing':
      return null
    case 'conflict':
      return `Conflicts with ${streamName} the agent couldn't resolve`
    case 'blocked':
      return `${streamName} has local changes in the way`
    case 'working':
      return 'The agent was still working'
    case 'failed':
      return `Couldn't land: ${result.error}`
    default:
      return `Couldn't land (${result.status})`
  }
}

export class AutopilotRunner {
  private readonly lastStatus = new Map<string, TabStatusValue>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Tasks Autopilot is acting on right now (a review, a landing call). */
  private readonly acting = new Set<string>()
  /** Tasks whose `base` is being read. */
  private readonly basing = new Set<string>()
  private unsubscribe: (() => void)[] = []
  private readonly loop: LoopDriver | null

  constructor(private readonly deps: AutopilotDeps) {
    this.loop = deps.loop
      ? new LoopDriver({
        ...deps.loop,
        peek: deps.peek,
        statusOf: deps.statusOf,
        activityOf: deps.activityOf,
        subscribe: deps.subscribe,
        subscribeProjects: deps.subscribeProjects,
        runner: deps.runner,
        sendToAgent: deps.sendToAgent,
        log: deps.log,
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.settleMs !== undefined ? { settleMs: deps.settleMs } : {})
      }, {
        find: taskId => this.find(taskId),
        update: (taskId, fn) => this.update(taskId, fn),
        stop: (taskId, reason) => this.stop(taskId, reason),
        land: (taskId, projectId) => this.land(taskId, projectId)
      })
      : null
  }

  start(): void {
    if (this.unsubscribe.length > 0) return
    // The agent's turn didn't survive the restart, nor did a review or the
    // agent fixing a conflict (the landing's own reconcile makes that a conflict).
    this.forEachRun(found => this.stop(found.task.id, 'DevTool restarted before Autopilot finished'))
    this.unsubscribe = [
      this.deps.subscribe(tabId => this.tabChanged(tabId)),
      this.deps.subscribeProjects(() => this.projectsChanged())
    ]
    this.projectsChanged()
    this.loop?.start()
  }

  dispose(): void {
    this.loop?.dispose()
    for (const stop of this.unsubscribe) stop()
    this.unsubscribe = []
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  /** You pressed Stop in the task's chat: the run is yours now. */
  interrupted(tabId: string): void {
    const found = this.findByTab(tabId)
    if (!found || (found.autopilot.phase !== 'working' && found.autopilot.phase !== 'fixing')) return
    this.stop(found.task.id, 'You stopped it')
  }

  /**
   * The user gives a run stopped with findings another set of reviews: the
   * findings go to the agent once more, and its turn is reviewed like the first.
   */
  async reviewAgain(taskId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const located = this.locate(taskId)
    const autopilot = located?.task.autopilot
    const tab = located ? autopilotTab(located.task) : undefined
    if (!located || !autopilot || !tab) return { ok: false, error: 'The task is gone.' }
    if (!canReviewAgain(autopilot)) return { ok: false, error: 'It has no findings left to fix.' }
    if (located.task.landing || this.statusOf(tab.id) !== null) return { ok: false, error: 'Its agent is at work. Try again when it is done.' }
    const { findings = '', reviewer } = autopilot
    const { reason: _reason, stoppedAt: _stoppedAt, stoppedFrom: _stoppedFrom, findings: _findings, ...rest } = autopilot
    const put = (next: TaskAutopilot): void => {
      const data = this.deps.peek()
      this.deps.commit({ ...data, projects: data.projects.map(p => (p.id === located.project.id ? mapTaskInProject(p, taskId, t => ({ ...t, autopilot: next })) : p)) })
    }
    put({ ...rest, phase: 'fixing', reviews: 0 })
    this.deps.log(`autopilot task=${taskId} more reviews`)
    try {
      await this.deps.sendToAgent(located.project, located.task, tab, findingsPrompt(reviewer && reviewer !== 'you' ? reviewer : 'codex', findings))
      return { ok: true }
    } catch (err) {
      put(autopilot)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private locate(taskId: string): { project: Project; task: Task } | null {
    for (const project of this.deps.peek().projects) {
      if (!autopilotSupported(project)) continue
      const task = findTaskInProject(project, taskId)
      if (task) return { project, task }
    }
    return null
  }

  /**
   * A landing that went to the agent over a conflict resumed by itself
   * (`TaskLandingDeps.onResumed`). Landed, the task is archived already.
   */
  landingResumed(_projectId: string, taskId: string, _intent: TaskLandingIntent, result: TaskLandingResult): void {
    const found = this.find(taskId)
    if (!found || found.autopilot.phase !== 'landing') return
    const reason = landingStopReason(result, landingTargetName(found.task, found.stream.name))
    if (reason) this.stop(taskId, reason)
  }

  // ---- watching ----------------------------------------------------------------------

  /**
   * The tab's status as Autopilot reads it: background shells keep a finished turn
   * `working` here, though not in the inbox. Landing ends the tab, and with it a
   * test run Claude would pick the turn back up for.
   */
  private statusOf(tabId: string): TabStatusValue {
    const status = this.deps.statusOf(tabId)
    return status === null && shellsRunning(this.deps.activityOf(tabId)) > 0 ? 'working' : status
  }

  private tabChanged(tabId: string): void {
    const previous = this.lastStatus.get(tabId) ?? null
    const status = this.statusOf(tabId)
    this.lastStatus.set(tabId, status)
    if (previous === status) return
    if (status === 'working') this.resumeLoop(tabId)
    const found = this.findByTab(tabId)
    if (!found) return
    if (status === 'attention') {
      this.stop(found.task.id, attentionReason(this.deps.activityOf(tabId)))
      return
    }
    if (status === 'exited') {
      this.stop(found.task.id, 'The agent exited')
      return
    }
    if (status === 'working') {
      this.clearTimer(found.task.id)
      return
    }
    if (previous === 'working' && status === null && (found.autopilot.phase === 'working' || found.autopilot.phase === 'fixing')) {
      this.clearTimer(found.task.id)
      const taskId = found.task.id
      this.timers.set(taskId, setTimeout(() => {
        this.timers.delete(taskId)
        void this.turnEnded(taskId, tabId)
      }, this.deps.settleMs ?? SETTLE_MS))
    }
  }

  /** You wrote to a loop's worker after it was handed back mid-round: the loop goes on, and this turn ends the round. */
  private resumeLoop(tabId: string): void {
    for (const project of this.deps.peek().projects) {
      if (!autopilotSupported(project)) continue
      for (const stream of project.streams) {
        for (const task of stream.tasks) {
          if (!loopResumable(task.autopilot) || autopilotTab(task)?.id !== tabId) continue
          this.deps.commit({
            ...this.deps.peek(),
            projects: this.deps.peek().projects.map(p => (p.id === project.id
              ? mapTaskInProject(p, task.id, t => (t.autopilot ? { ...t, autopilot: resumedAutopilot(t.autopilot) } : t))
              : p))
          })
          this.deps.log(`autopilot task=${task.id} loop resumed in round ${task.autopilot!.loop!.round}`)
          return
        }
      }
    }
  }

  /** A task with no worktree of its own diffs against where its folder was when the run began. */
  private projectsChanged(): void {
    this.forEachRun(found => {
      const { project, stream, task, autopilot } = found
      if (autopilot.phase !== 'working' || autopilot.base || task.workspace || this.basing.has(task.id)) return
      if (needsTaskWorktree(project, stream, task)) return
      this.basing.add(task.id)
      void this.deps.runner.run(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: taskDirectory(project, task) })
        .then(result => {
          const base = result.code === 0 ? result.stdout.trim() : ''
          if (base) this.update(task.id, current => (current.base ? current : { ...current, base }))
        })
        .finally(() => this.basing.delete(task.id))
    })
  }

  // ---- moving the run on --------------------------------------------------------------

  private async turnEnded(taskId: string, tabId: string): Promise<void> {
    const found = this.find(taskId)
    if (!found || found.tab.id !== tabId) return
    const { phase } = found.autopilot
    if (phase !== 'working' && phase !== 'fixing') return
    // A turn that resumed meanwhile, or a landing someone else started (✓ Done).
    if (this.statusOf(tabId) !== null || found.task.landing || this.deps.landing.isBusy(taskId) || this.acting.has(taskId)) return
    if (this.deps.waitingOnChildren?.(taskId)) {
      this.deps.log(`autopilot task=${taskId} waits for the tasks it started`)
      return
    }
    this.acting.add(taskId)
    try {
      await this.advance(found)
    } catch (err) {
      this.stop(taskId, `Autopilot failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.acting.delete(taskId)
    }
  }

  private async advance(found: Found): Promise<void> {
    const { project, task, autopilot, tab } = found
    if (autopilot.loop) {
      if (!this.loop) this.stop(task.id, 'Loops run only in the desktop app')
      else await this.loop.roundEnded(found, this.deps.activityOf(tab.id)?.lastAnswer)
      return
    }
    const diff = await this.diffOf(found)
    if (!diff) {
      this.stop(task.id, 'Couldn\'t read what the task changed')
      return
    }
    if (diff.files === 0) {
      this.stop(task.id, 'No files changed')
      return
    }
    const review = reviewOf(autopilot)
    const agents = review.reviewers.filter((reviewer): reviewer is AiTabType => reviewer !== 'you')
    if (agents.length > 0 && !await this.reviewed(found, diff, agents, review.rounds)) return
    if (review.reviewers.includes('you')) {
      this.stop(task.id, YOUR_REVIEW_REASON)
      return
    }
    await this.land(task.id, project.id)
  }

  /**
   * One review: each of `agents` in turn, until one finds something. True when
   * none did. Otherwise the run has moved on: the findings are with the author,
   * or it was handed back (findings after the last review, a reviewer that
   * failed, files that changed under the review), or someone else took it.
   */
  private async reviewed(found: Found, diff: AutopilotDiff, agents: readonly AiTabType[], rounds: number): Promise<boolean> {
    const { task, autopilot, tab } = found
    const reviews = (autopilot.reviews ?? 0) + 1
    const summary = this.deps.activityOf(tab.id)?.lastAnswer
    // Someone else may be working in a shared folder; the task's own worktree must hold still.
    const watched = !!task.workspace
    const before = watched ? await this.snapshot(diff.root) : null
    for (const agent of agents) {
      const label = reviewerLabel(agent)
      if (!this.update(task.id, current => ({ ...current, phase: 'reviewing', reviewer: agent }))) return false
      this.deps.log(`autopilot task=${task.id} review ${reviews} by ${agent}`)
      const review = await this.deps.review(agent, diff.root, { base: diff.base, target: diff.target, taskName: task.name, summary })
      // Handed back, or Done, while it read.
      const current = this.find(task.id)
      if (!current || current.autopilot.phase !== 'reviewing') return false
      if (review.status === 'failed') {
        this.stop(task.id, `${label} couldn't review: ${review.error}`)
        return false
      }
      if (watched && before !== await this.snapshot(diff.root)) {
        this.stop(task.id, `Files changed while ${label} was reviewing`)
        return false
      }
      if (review.status === 'clean') continue
      if (reviews >= rounds) {
        this.update(task.id, ap => ({ ...ap, reviews, findings: review.text }))
        this.stop(task.id, `${label} still has findings: ${review.text}`)
        return false
      }
      this.update(task.id, ap => ({ ...ap, reviews, phase: 'fixing' }))
      try {
        await this.deps.sendToAgent(current.project, current.task, current.tab, findingsPrompt(agent, review.text))
      } catch (err) {
        this.stop(task.id, `Couldn't send ${label}'s findings to the agent: ${err instanceof Error ? err.message : String(err)}`)
      }
      return false
    }
    this.update(task.id, ap => ({ ...ap, reviews }))
    return this.find(task.id) !== null
  }

  /** What the folder holds, for telling whether a review left it alone; null when git can't say. */
  private async snapshot(root: string): Promise<string | null> {
    const run = async (args: string[]): Promise<string | null> => {
      const result = await this.deps.runner.run(args, { cwd: root })
      return result.code === 0 ? result.stdout : null
    }
    const head = await run(['rev-parse', 'HEAD'])
    const changed = await run(['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-color'])
    const untracked = await run(['ls-files', '--others', '--exclude-standard', '-z'])
    if (head === null || changed === null || untracked === null) return null
    const files = untracked.split('\0').filter(Boolean)
    // Enough to notice a reviewer that writes; thousands of new files are told apart by name only.
    const contents = files.length > 0 && files.length <= 500 ? await run(['hash-object', '--', ...files]) : ''
    return createHash('sha256').update([head, changed, untracked, contents ?? ''].join('\0')).digest('hex')
  }

  /** Lands as ✓ Done does; a task with no worktree of its own just closes. */
  private async land(taskId: string, projectId: string): Promise<void> {
    const found = this.find(taskId)
    if (!found) return
    this.update(taskId, current => ({ ...current, phase: 'landing' }))
    const { project, stream, task } = found
    this.deps.log(`autopilot task=${taskId} landing`)
    if (!(taskWorktreesSupported(project) && task.workspace && streamTakesLandings(stream))) {
      const latest = this.find(taskId)
      if (latest) await this.deps.archiveTask(latest.project, latest.task)
      return
    }
    // No summary: the agent's last answer is chat, and the commit message is the repo's history.
    let result = await this.deps.landing.landTask(projectId, taskId)
    if (result.status === 'conflict') result = await this.deps.landing.fixWithAgent(projectId, taskId)
    const reason = landingStopReason(result, landingTargetName(task, stream.name))
    if (reason) this.stop(taskId, reason)
  }

  /**
   * What the task changed: in its own worktree, everything since it left the
   * stream (committed or not); else what changed in its folder since the run
   * began. Untracked files count. Null when git can't tell (not a repository).
   */
  private async diffOf({ project, stream, task, autopilot }: Found): Promise<AutopilotDiff | null> {
    const run = (root: string, args: string[]): Promise<string | null> =>
      this.deps.runner.run(args, { cwd: root }).then(result => (result.code === 0 ? result.stdout : null))
    let root: string
    let base: string | null
    let target: string
    if (task.workspace && streamTakesLandings(stream)) {
      root = task.workspace.worktreePath
      // The stream's branch; main's is the one the task left.
      const branch = task.delegatedFrom?.parentBranch ?? stream.workspace?.branchName ?? task.workspace.baseBranch
      base = (await run(root, ['merge-base', `refs/heads/${branch}`, 'HEAD']))?.trim() ?? null
      target = `the ${task.delegatedFrom?.parentBranch ? 'parent ' : stream.workspace ? 'stream ' : ''}branch \`${branch}\``
    } else {
      root = taskDirectory(project, task)
      base = autopilot.base ?? (await run(root, ['rev-parse', '--verify', '-q', 'HEAD']))?.trim() ?? null
      const branch = (await run(root, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim()
      target = branch ? `the branch \`${branch}\`` : 'this checkout'
    }
    if (!base) return null
    const changed = await run(root, ['diff', '--name-only', '-z', base])
    const untracked = await run(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    if (changed === null || untracked === null) return null
    const files = new Set([...changed.split('\0'), ...untracked.split('\0')]
      .filter(file => file && file !== HOOK_FILE && !file.endsWith(`/${HOOK_FILE}`)))
    return { root, base, target, files: files.size }
  }

  // ---- data ---------------------------------------------------------------------------

  private stop(taskId: string, reason: string): void {
    this.clearTimer(taskId)
    const now = this.deps.now?.() ?? Date.now()
    if (this.update(taskId, current => (current.phase === 'stopped' ? current : stoppedAutopilot(current, oneLine(reason), now)))) {
      this.deps.log(`autopilot task=${taskId} stopped reason=${JSON.stringify(oneLine(reason))}`)
    }
  }

  /** `fn` on the task's running Autopilot, committed when it changed anything. */
  private update(taskId: string, fn: (autopilot: TaskAutopilot) => TaskAutopilot): boolean {
    const data = this.deps.peek()
    let changed = false
    const projects = data.projects.map(project => {
      const found = this.inProject(project, taskId)
      if (!found) return project
      const next = fn(found.autopilot)
      if (next === found.autopilot) return project
      changed = true
      return mapTaskInProject(project, taskId, task => ({ ...task, autopilot: next }))
    })
    if (changed) this.deps.commit({ ...data, projects })
    return changed
  }

  private clearTimer(taskId: string): void {
    const timer = this.timers.get(taskId)
    if (timer) clearTimeout(timer)
    this.timers.delete(taskId)
  }

  private inProject(project: Project, taskId: string): Found | null {
    if (!autopilotSupported(project)) return null
    for (const stream of project.streams) {
      const task = stream.tasks.find(candidate => candidate.id === taskId)
      if (!task) continue
      const tab = autopilotTab(task)
      // Queued: its run begins with its first prompt.
      if (!task.autopilot || !autopilotActive(task) || task.queued || !tab) return null
      return { project, stream, task, autopilot: task.autopilot, tab }
    }
    return null
  }

  private find(taskId: string): Found | null {
    for (const project of this.deps.peek().projects) {
      const found = this.inProject(project, taskId)
      if (found) return found
    }
    return null
  }

  private findByTab(tabId: string): Found | null {
    let hit: Found | null = null
    this.forEachRun(found => {
      if (!hit && found.tab.id === tabId) hit = found
    })
    return hit
  }

  private forEachRun(fn: (found: Found) => void): void {
    for (const project of this.deps.peek().projects) {
      if (!autopilotSupported(project)) continue
      for (const stream of project.streams) {
        for (const task of stream.tasks) {
          if (!autopilotActive(task)) continue
          const found = this.inProject(project, task.id)
          if (found) fn(found)
        }
      }
    }
  }
}
