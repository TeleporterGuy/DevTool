import fs from 'fs'
import path from 'path'
import type {
  EnsureTaskWorktreeOptions,
  PendingWorktreeSetup,
  Project,
  ProjectsData,
  Stream,
  StreamSetupResult,
  Task,
  TaskWorktreeResult,
  TaskWorktreeState,
  WorkspaceConfig,
  WorkspaceRestoreResult,
  WorktreeSetupDecision,
  WorktreeSetupOfferAnswer
} from '../shared/types'
import { parentWorkspace, findStreamOfTask, findTaskInProject, mapTaskInProject, needsTaskWorktree, streamGivesTaskWorktrees, taskWorktreesSupported, waitsForAfters } from '../shared/streams'
import { afterLine } from '../shared/task-plan'
import { taskBranchName } from '../shared/branch-name'
import { WorktreeCancelledError, type WorkspaceManager } from './workspace-manager'
import { depsMatch, staleDepsFolders, staleDepsLinks, type WorktreeSetupResult } from './worktree-setup'

/**
 * A task's own worktree, made lazily: the first time something is about to
 * spawn in the task (a window mounting its tabs, a phone's `task.new` or chat),
 * on a branch `<stream>--<task slug>` off the stream's branch, next to the
 * stream's worktree, with the repo's `.devtool/worktree.json` setup taken from
 * the stream's worktree. One creation per task at a time; everyone who asks
 * meanwhile gets the same answer.
 *
 * A reopened task can bring the worktree it had recorded (closed with Keep
 * branch, or with its stream): its folder is gone, so it comes back from the
 * branch, setup included, or as a fresh worktree when the branch went too.
 *
 * Progress is a per-task {@link TaskWorktreeState}, pushed to the windows so a
 * task shows "Preparing worktree…", the setup approval or an error wherever it
 * is on screen.
 */

export type TaskWorktreeGit = Pick<
  WorkspaceManager,
  'listBranches' | 'create' | 'restore' | 'runSetup' | 'approveSetup' | 'delete' | 'repoRoot' | 'currentBranch' |
  'setupOffer' | 'addSuggestedSetup' | 'declineSetupOffer' | 'headCommit' | 'copyUncommitted' | 'worktreeHolds'
>

export interface TaskWorktreeDeps {
  /** Main's canonical projects: `commit` is app-runtime's one write path. */
  projects: {
    peek(): ProjectsData
    commit(next: ProjectsData): void
    subscribe(listener: () => void): () => void
  }
  git: TaskWorktreeGit
  /** A task's state changed; null when it has none any more. */
  onState?(taskId: string, state: TaskWorktreeState | null): void
  log?(message: string): void
  /**
   * Setup commands finished in a new task worktree: note what they left
   * untracked, so landing doesn't commit it (`recordSetupArtifacts` in task-landing.ts).
   */
  recordSetupArtifacts?(worktreeRoot: string): Promise<void>
  /** How long to wait for a window's save to bring a task main does not know yet. */
  waitMs?: number
  /** Whether a worktree folder is there (`fs.existsSync`). */
  exists?(path: string): boolean
  /**
   * A landing call is queued or running for the task (`TaskLandingManager.isBusy`).
   * A close removes the worktree before it archives the task, so a folder gone
   * meanwhile is not one to restore.
   */
  isLanding?(taskId: string): boolean
  /**
   * Settings → Set up worktrees without asking: a repo with no config gets
   * DevTool's suggested one added as if the user had said Add setup.
   */
  autoSetup?(): boolean
  /**
   * Something runs in the stream's own folder (a run command, a task working
   * there): its packages are not reinstalled under it.
   */
  streamFolderBusy?(projectId: string, streamId: string): boolean
}

interface Located {
  project: Project
  stream: Stream
  task: Task
}

/** A made worktree whose setup commands wait for the user's answer. */
interface HeldSetup {
  workspace: WorkspaceConfig
  pending: PendingWorktreeSetup
  sourceRoot: string
  worktreeRoot: string
}

/** A window adds a task and its first tab before its save reaches main. */
const WAIT_FOR_SAVE_MS = 10_000
/** Setup output a window gets to show, from the end. */
const LOG_TAIL_CHARS = 4000
/** Output streams in; windows get it at most this often. */
const LOG_PUBLISH_MS = 250

const CANCELLED = { status: 'failed', error: 'Cancelled', cancelled: true } as const

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class TaskWorktreeManager {
  private readonly inflight = new Map<string, Promise<TaskWorktreeResult>>()
  /** What {@link cancel} aborts, one per running call. */
  private readonly aborts = new Map<string, AbortController>()
  private readonly states = new Map<string, TaskWorktreeState>()
  private readonly held = new Map<string, HeldSetup>()
  private readonly publishTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Forks still to get their worktree: the folder whose commit and uncommitted work they start from. */
  private readonly forkSources = new Map<string, string>()
  /** A stream worktree's `node_modules` being set up again, by worktree path. */
  private readonly streamRefreshes = new Map<string, Promise<void>>()

  constructor(private readonly deps: TaskWorktreeDeps) {}

  /**
   * `taskId` is a fork of the task working in `sourceDir`: its worktree, when
   * made, starts on that folder's commit with its uncommitted changes, not on
   * the stream's tip. Set before the task is committed, so nothing makes the
   * worktree the usual way first.
   */
  forkFrom(taskId: string, sourceDir: string): void {
    this.forkSources.set(taskId, sourceDir)
  }

  /** The fork's worktree is made, or it never needed one. */
  forgetFork(taskId: string): void {
    this.forkSources.delete(taskId)
  }

  /** A worktree is being made or set up for the task right now. */
  isBusy(taskId: string): boolean {
    return this.inflight.has(taskId)
  }

  /**
   * Makes the task's worktree if it is still to get one, and records it as
   * `Task.workspace`. Safe to call for any task: one that has a worktree, or
   * works in its stream's directory, answers at once. A recorded worktree
   * whose folder is gone is restored from its branch (see {@link restore}).
   *
   * A git failure leaves nothing behind and nothing to spawn in (`failed`).
   * A failed setup step keeps the worktree (`ready` with `setupError`); setup
   * commands not approved yet keep it too (`needs-approval`): answer with
   * {@link decideSetup}.
   */
  ensureTaskWorktree(projectId: string, taskId: string, options: EnsureTaskWorktreeOptions = {}): Promise<TaskWorktreeResult> {
    return this.single(taskId, () => this.ensure(projectId, taskId, options))
  }

  /**
   * A queued task about to start whose worktree was made before what it
   * waited for landed (`commits`, from those tasks' `landedCommits`) is
   * dropped, so the next {@link ensureTaskWorktree} cuts it again from the
   * branch's tip. Not when it holds work of its own: that stays, logged, for
   * the user. A check git can't make leaves the worktree as it is.
   */
  recutIfStale(projectId: string, taskId: string, commits: readonly string[]): Promise<void> {
    if (commits.length === 0) return Promise.resolve()
    return this.single(taskId, async () => {
      const found = this.find(projectId, taskId)
      const workspace = found?.task.workspace
      if (!found || !workspace || this.isGone(found, workspace)) return this.current(taskId)
      let holds: { contains: boolean; ownWork: boolean }
      try {
        holds = await this.deps.git.worktreeHolds(workspace.worktreePath, workspace.baseBranch, commits)
      } catch (err) {
        this.deps.log?.(`task worktree task=${taskId} stale check error=${errorMessage(err)}`)
        return this.current(taskId)
      }
      if (holds.contains) return this.current(taskId)
      if (holds.ownWork) {
        this.deps.log?.(`task worktree task=${taskId} lacks what it waited for, but has work of its own: left as it is`)
        return this.current(taskId)
      }
      this.deps.log?.(`task worktree task=${taskId} lacks what it waited for: cutting it again`)
      await this.discard(found.project, workspace)
      this.held.delete(taskId)
      this.setState(taskId, null)
      this.commitTask(projectId, taskId, t => {
        if (t.workspace?.worktreePath !== workspace.worktreePath) return t
        const { workspace: _gone, ...rest } = t
        return rest
      })
      return this.current(taskId)
    }).then(() => undefined)
  }

  /**
   * Stops what is running for the task. While git writes the files: the
   * worktree and its branch go, and the call answers `failed` with `cancelled`.
   * During the setup: its commands stop and the task starts in the worktree.
   */
  cancel(taskId: string): boolean {
    const running = this.aborts.get(taskId)
    if (!running) return false
    const state = this.states.get(taskId)
    if (state?.phase === 'creating' || state?.phase === 'setup') this.setState(taskId, { ...state, cancelling: true })
    running.abort()
    return true
  }

  /**
   * The user's answer to a task's held setup: `run` approves this exact
   * config for the repo and runs the commands, `skip` lets the task start
   * without them.
   */
  decideSetup(taskId: string, decision: WorktreeSetupDecision): Promise<TaskWorktreeResult> {
    if (this.inflight.has(taskId)) return this.inflight.get(taskId)!
    const held = this.held.get(taskId)
    if (!held) return Promise.resolve(this.current(taskId))
    return this.single(taskId, () => this.runHeld(taskId, held, decision))
  }

  /** Clears a shown error (`failed`, `setup-failed`) or a setup offer not being added. */
  dismiss(taskId: string): void {
    const state = this.states.get(taskId)
    if (state?.phase === 'failed' || state?.phase === 'setup-failed' || (state?.phase === 'setup-offer' && !state.adding)) {
      this.setState(taskId, null)
    }
  }

  /**
   * The answer to a task's `setup-offer`. `add` commits DevTool's suggested
   * `.devtool/worktree.json` on the stream's branch, installs in the stream's
   * worktree when it has no `node_modules`, then links it into every task
   * worktree of the stream that is there. `decline` stops the offer for the repo.
   */
  async answerSetupOffer(taskId: string, answer: WorktreeSetupOfferAnswer): Promise<void> {
    const found = this.locate(taskId)
    const base = found ? await this.baseOf(found.project, found.stream).catch(() => null) : null
    // Read after the wait: another task's answer for the same stream may have started meanwhile.
    const state = this.states.get(taskId)
    if (state?.phase !== 'setup-offer' || state.adding) return
    if (!found || !base) {
      this.setState(taskId, null)
      return
    }
    const offered = this.offerTasks(found.stream)
    if (answer === 'decline') {
      try {
        await this.deps.git.declineSetupOffer(base.worktreePath)
      } catch (err) {
        this.deps.log?.(`task worktree setup offer decline error=${errorMessage(err)}`)
      }
      for (const id of offered) this.setState(id, null)
      return
    }
    for (const id of offered) {
      const current = this.states.get(id)
      if (current?.phase === 'setup-offer') this.setState(id, { ...current, adding: true })
    }
    const errors: string[] = []
    try {
      const { commitError } = await this.deps.git.addSuggestedSetup(base.worktreePath)
      if (commitError) errors.push(`.devtool/worktree.json is written but not committed: ${commitError}`)
      // The stream's worktree is its own source: the config's install fills it, and its tasks link to that.
      const stream = await this.deps.git.runSetup({ sourceRoot: base.worktreePath, worktreeRoot: base.worktreePath, branch: base.branchName })
      if (stream.status === 'failed') errors.push(stream.error)
      else {
        const exists = this.deps.exists ?? fs.existsSync
        for (const task of found.stream.tasks) {
          const own = task.workspace
          if (!own || !exists(own.worktreePath)) continue
          const setup = await this.deps.git.runSetup({ sourceRoot: base.worktreePath, worktreeRoot: own.worktreePath, branch: own.branchName })
          if (setup.status === 'failed') errors.push(setup.error)
        }
      }
    } catch (err) {
      errors.push(errorMessage(err))
    }
    this.deps.log?.(`task worktree setup offer added stream=${found.stream.id}${errors.length ? ` errors=${errors.length}` : ''}`)
    for (const id of offered) this.setState(id, null)
    if (errors.length) this.setState(taskId, { phase: 'setup-failed', branch: state.branch, error: errors.join('\n\n') })
  }

  /** The task's worktree is gone (landed, kept as a branch, discarded): drop its held setup and state. */
  forget(taskId: string): void {
    this.held.delete(taskId)
    this.setState(taskId, null)
  }

  stateOf(taskId: string): TaskWorktreeState | undefined {
    return this.states.get(taskId)
  }

  /** Every task with a state, for a window that just loaded. */
  getStates(): Record<string, TaskWorktreeState> {
    return Object.fromEntries(this.states)
  }

  /**
   * The New stream dialog's approval: approve this config for the repo and
   * run the setup in the stream's worktree, from the project's checkout.
   */
  async runStreamSetup(projectId: string, streamId: string, pending: PendingWorktreeSetup): Promise<StreamSetupResult> {
    const located = await this.waitFor(() => {
      const project = this.deps.projects.peek().projects.find(p => p.id === projectId)
      const stream = project?.streams.find(s => s.id === streamId)
      return project && stream ? { project, stream } : null
    })
    const workspace = located?.stream.workspace
    if (!located || !workspace || !taskWorktreesSupported(located.project)) return { status: 'failed', error: 'No such stream worktree' }
    this.deps.git.approveSetup(pending.repoKey, pending.hash)
    try {
      const sourceRoot = await this.deps.git.repoRoot(located.project.directory)
      const setup = await this.deps.git.runSetup({ sourceRoot, worktreeRoot: workspace.worktreePath, branch: workspace.branchName })
      if (setup.status === 'failed') return { status: 'failed', error: setup.error }
      if (setup.status === 'needs-approval') return { status: 'needs-approval', pending: setup.pending }
      return { status: 'ok' }
    } catch (err) {
      return { status: 'failed', error: errorMessage(err) }
    }
  }

  private single(taskId: string, run: () => Promise<TaskWorktreeResult>): Promise<TaskWorktreeResult> {
    const running = this.inflight.get(taskId)
    if (running) return running
    this.aborts.set(taskId, new AbortController())
    const promise = run().finally(() => {
      this.inflight.delete(taskId)
      this.aborts.delete(taskId)
    })
    this.inflight.set(taskId, promise)
    return promise
  }

  private async ensure(projectId: string, taskId: string, options: EnsureTaskWorktreeOptions): Promise<TaskWorktreeResult> {
    const found = await this.waitFor(() => {
      const located = this.find(projectId, taskId)
      return located && (!options.streamId || located.stream.id === options.streamId) ? located : null
    }, () => this.find(projectId, taskId))
    if (!found) return { status: 'failed', error: 'No such task' }
    const { project, stream, task } = found
    if (task.workspace) {
      if (!this.isGone(found, task.workspace)) return this.current(taskId)
      // Closing: the archive follows, and a worktree made now would be left behind.
      if (this.deps.isLanding?.(taskId)) return { status: 'failed', error: 'The task is being closed' }
      return this.restore(found, task.workspace, options)
    }
    if (!needsTaskWorktree(project, stream, task)) return { status: 'not-needed' }
    // Cut now, it would start from the parent branch without their work.
    if (waitsForAfters(task)) return { status: 'failed', error: `It starts ${afterLine(task) ?? 'after other tasks'}: its worktree is made once they have landed.` }
    return this.createOffBase(found, options)
  }

  /**
   * Where the stream's tasks branch off and take their setup from: its
   * worktree, or for `main` the project folder's checkout and the branch it is
   * on now. Null for a main whose folder is not a git repository. Throws when
   * main's folder is not on a branch.
   */
  private async baseOf(project: Project, stream: Stream): Promise<WorkspaceConfig | null> {
    if (stream.workspace) return stream.workspace
    if (!stream.isMain) return null
    let worktreePath: string
    try {
      worktreePath = await this.deps.git.repoRoot(project.directory)
    } catch {
      return null
    }
    const branchName = await this.deps.git.currentBranch(project.directory)
    return { worktreePath, branchName, baseBranch: branchName, relativeProjectPath: '' }
  }

  /**
   * A stream worktree whose `node_modules` no longer matches its lockfile gets
   * its setup again from the project's checkout first, so the new task links
   * packages that match instead of installing its own:
   *  - a link (set up from `main` before the stream upgraded a dependency, or
   *    before DevTool compared lockfiles): the stale link goes and the setup
   *    installs the stream's own;
   *  - the stream's own folder, installed before a task landed a lockfile
   *    change into the stream: it is moved aside, the setup installs again,
   *    and it comes back when that does not leave matching packages. Not while
   *    something runs in the stream's folder.
   * `main` is never reinstalled; a task off a stale `main` installs its own instead.
   */
  private refreshStreamDeps(found: Located, base: WorkspaceConfig, taskId: string): Promise<void> {
    if (found.task.delegatedFrom?.parentBranch || !found.stream.workspace || found.stream.isMain) return Promise.resolve()
    // One refresh per stream at a time: tasks started together wait for the same install.
    const key = base.worktreePath
    const previous = this.streamRefreshes.get(key) ?? Promise.resolve()
    const next = previous.then(() => this.refreshStreamDepsNow(found, base, taskId))
    this.streamRefreshes.set(key, next)
    const done = next.finally(() => {
      if (this.streamRefreshes.get(key) === next) this.streamRefreshes.delete(key)
    })
    // The packages are the whole stream's: a cancelled task stops waiting, and the install goes on.
    const signal = this.aborts.get(taskId)?.signal
    if (!signal) return done
    return new Promise((resolve, reject) => {
      if (signal.aborted) resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
      done.then(resolve, reject)
    })
  }

  private async refreshStreamDepsNow(found: Located, base: WorkspaceConfig, taskId: string): Promise<void> {
    const stale = staleDepsLinks(base.worktreePath)
    if (stale.length === 0) return this.reinstallStreamDeps(found, base, taskId)
    this.appendLog(taskId, `The stream's ${stale.join('; ')}. Setting the stream up again.\n`)
    try {
      await this.redoStreamSetup(found, base, taskId)
    } catch (err) {
      this.deps.log?.(`task worktree stream=${found.stream.id} deps refresh error=${errorMessage(err)}`)
    }
  }

  private async redoStreamSetup(found: Located, base: WorkspaceConfig, taskId: string): Promise<WorktreeSetupResult> {
    const sourceRoot = await this.deps.git.repoRoot(found.project.directory)
    const setup = await this.deps.git.runSetup({
      sourceRoot,
      worktreeRoot: base.worktreePath,
      branch: base.branchName,
      onOutput: (text) => this.appendLog(taskId, text)
    })
    this.deps.log?.(`task worktree stream=${found.stream.id} deps refreshed setup=${setup.status}`)
    return setup
  }

  private async reinstallStreamDeps(found: Located, base: WorkspaceConfig, taskId: string): Promise<void> {
    const stale = staleDepsFolders(base.worktreePath)
    if (stale.length === 0) return
    const described = stale.map(({ entry, reason }) => `${entry}: ${reason}`).join('; ')
    if (this.deps.streamFolderBusy?.(found.project.id, found.stream.id)) {
      this.appendLog(taskId, `The stream's ${described}. Something runs in the stream's folder, so this task installs its own.\n`)
      this.deps.log?.(`task worktree stream=${found.stream.id} deps stale, stream busy`)
      return
    }
    this.appendLog(taskId, `The stream's ${described}. Installing the stream's packages again.\n`)
    const root = base.worktreePath
    // Beside the worktree, on the same disk: a rename, and nothing git sees.
    const stamp = Date.now()
    const aside = stale.map(({ entry }) => ({
      entry,
      from: path.join(root, entry),
      to: path.join(path.dirname(root), `.${path.basename(root)}-${entry.replace(/[\\/]/g, '-')}-stale-${stamp}`)
    }))
    const moved: typeof aside = []
    let ok = false
    try {
      for (const item of aside) {
        fs.renameSync(item.from, item.to)
        moved.push(item)
      }
      const setup = await this.redoStreamSetup(found, base, taskId)
      ok = setup.status === 'ok' && aside.every(({ entry }) => depsMatch(root, entry))
      if (!ok) this.appendLog(taskId, 'The stream\'s setup did not install matching packages; its old ones are back.\n')
    } catch (err) {
      this.deps.log?.(`task worktree stream=${found.stream.id} deps reinstall error=${errorMessage(err)}`)
    }
    for (const item of moved) {
      if (ok) {
        fs.promises.rm(item.to, { recursive: true, force: true })
          .catch(err => this.deps.log?.(`task worktree stale deps remove error=${errorMessage(err)}`))
        continue
      }
      try {
        fs.rmSync(item.from, { recursive: true, force: true })
        fs.renameSync(item.to, item.from)
      } catch (err) {
        this.deps.log?.(`task worktree stream=${found.stream.id} deps restore error=${errorMessage(err)}`)
      }
    }
  }

  private taskBase(found: Located): Promise<WorkspaceConfig | null> {
    if (!found.task.delegatedFrom?.parentBranch) return this.baseOf(found.project, found.stream)
    const parent = parentWorkspace(found.stream, found.task)
    if (!parent) throw new Error('The parent worktree is unavailable. Reopen the parent task first.')
    return Promise.resolve(parent)
  }

  /** {@link create} off the stream's base, or the failure to find one. */
  private async createOffBase(found: Located, options: EnsureTaskWorktreeOptions): Promise<TaskWorktreeResult> {
    let base: WorkspaceConfig | null
    try {
      base = await this.taskBase(found)
    } catch (err) {
      const error = errorMessage(err)
      this.deps.log?.(`task worktree task=${found.task.id} base error=${error}`)
      this.setState(found.task.id, { phase: 'failed', error })
      return { status: 'failed', error }
    }
    if (!base) {
      // Main in a folder that isn't a repository: the task works in the folder, and stops asking.
      this.deps.log?.(`task worktree task=${found.task.id} project folder is not a repository, sharing it`)
      this.commitTask(found.project.id, found.task.id, t => (t.workspace || t.sharesStreamWorktree ? t : { ...t, sharesStreamWorktree: true }))
      this.setState(found.task.id, null)
      return { status: 'not-needed' }
    }
    return this.create(found, base, options)
  }

  /** A new worktree and branch off the stream's tip, then setup. */
  private async create(found: Located, base: WorkspaceConfig, options: EnsureTaskWorktreeOptions): Promise<TaskWorktreeResult> {
    const { project, stream, task } = found
    const projectId = project.id
    const taskId = task.id

    const signal = this.aborts.get(taskId)?.signal
    this.setState(taskId, { phase: 'creating' })
    // Closing the task cancels: git may still have minutes to go.
    const stopWatching = this.deps.projects.subscribe(() => {
      if (!this.find(projectId, taskId)) this.aborts.get(taskId)?.abort()
    })
    // Cancelled as git got done: the worktree is there, and unwanted.
    let undo = false
    let created: Awaited<ReturnType<TaskWorktreeGit['create']>>
    try {
      await this.refreshStreamDeps(found, base, taskId)
      if (signal?.aborted) throw new WorktreeCancelledError()
      const branches = await this.deps.git.listBranches(project.directory)
      // The latest name: a prompt box renames the task as it adds the first tab.
      const name = options.name?.trim() || (this.find(projectId, taskId)?.task.name ?? task.name)
      const branch = taskBranchName(base.branchName, name, branches)
      this.setState(taskId, { phase: 'creating', branch })
      const forkSource = this.forkSources.get(taskId)
      const startPoint = forkSource ? await this.deps.git.headCommit(forkSource) : base.branchName
      created = await this.deps.git.create(project.directory, branch, startPoint, {
        setupSource: base.worktreePath,
        signal,
        onProgress: (percent) => this.setPercent(taskId, percent),
        onSetupStart: () => {
          if (signal?.aborted) undo = true
          else this.startSetup(taskId, branch)
        },
        onSetupOutput: (text) => this.appendLog(taskId, text)
      })
      if (forkSource && !undo) {
        this.forkSources.delete(taskId)
        const missed = await this.deps.git.copyUncommitted(forkSource, created.worktreePath).catch((err: unknown) => [errorMessage(err)])
        this.deps.log?.(`task worktree task=${taskId} fork from=${forkSource} at=${startPoint}${missed.length ? ` missed=${missed.length}` : ''}`)
        if (missed.length) this.appendLog(taskId, `Couldn't copy some uncommitted changes into the fork: ${missed.slice(0, 10).join(', ')}\n`)
      }
    } catch (err) {
      if (err instanceof WorktreeCancelledError) return this.cancelled(projectId, taskId)
      const error = errorMessage(err)
      this.deps.log?.(`task worktree task=${taskId} error=${error}`)
      this.setState(taskId, { phase: 'failed', error })
      return { status: 'failed', error }
    } finally {
      stopWatching()
    }
    const workspace: WorkspaceConfig = {
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      baseBranch: base.branchName,
      relativeProjectPath: created.relativeProjectPath
    }

    if (undo) {
      await this.discard(project, workspace)
      return this.cancelled(projectId, taskId)
    }
    // Git took a while: the task may have been closed or moved meanwhile.
    const now = this.find(projectId, taskId)
    if (!now || now.stream.id !== stream.id || now.task.workspace) {
      await this.discard(project, workspace)
      if (now?.task.workspace) return this.current(taskId)
      if (!now) {
        this.setState(taskId, null)
        return { status: 'failed', error: 'The task was closed' }
      }
      const error = 'The task moved to another stream while its worktree was being made'
      this.setState(taskId, { phase: 'failed', error })
      return { status: 'failed', error }
    }
    this.commitTask(projectId, taskId, t => ({ ...t, workspace }))
    this.deps.log?.(`task worktree task=${taskId} branch=${workspace.branchName} setup=${created.setup.status}`)
    return this.afterSetup(taskId, workspace, created.setup, { sourceRoot: base.worktreePath, worktreeRoot: created.worktreePath })
  }

  /** Nothing is left of the worktree the user cancelled. A closed task shows nothing more. */
  private cancelled(projectId: string, taskId: string): TaskWorktreeResult {
    this.deps.log?.(`task worktree task=${taskId} cancelled`)
    this.setState(taskId, this.find(projectId, taskId) ? { phase: 'failed', error: CANCELLED.error, cancelled: true } : null)
    return CANCELLED
  }

  private startSetup(taskId: string, branch: string): void {
    const state = this.states.get(taskId)
    const log = state && 'log' in state ? state.log : undefined
    this.setState(taskId, { phase: 'setup', branch, ...(log ? { log } : {}) })
  }

  /** A recorded worktree of a task in a task-worktree stream (not over SSH), whose folder is not there. */
  private isGone(found: Located, recorded: WorkspaceConfig): boolean {
    const { project, stream } = found
    if (!taskWorktreesSupported(project) || !(streamGivesTaskWorktrees(stream) || stream.isMain)) return false
    return !(this.deps.exists ?? fs.existsSync)(recorded.worktreePath)
  }

  /**
   * The recorded worktree back from its branch (`git worktree add <path>
   * <branch>`), then setup again: links, copies, and the commands once
   * approved. When the branch is gone the record goes and the task gets a
   * fresh worktree off the stream's tip, as a new task would.
   */
  private async restore(found: Located, recorded: WorkspaceConfig, options: EnsureTaskWorktreeOptions): Promise<TaskWorktreeResult> {
    const { project, stream, task } = found
    this.setState(task.id, { phase: 'creating', branch: recorded.branchName })
    const signal = this.aborts.get(task.id)?.signal
    let base: WorkspaceConfig | null
    let restored: WorkspaceRestoreResult
    try {
      base = await this.taskBase(found)
      if (!base) throw new Error(stream.isMain ? 'The project folder is not a git repository' : 'The task\'s stream has no worktree')
      await this.refreshStreamDeps(found, base, task.id)
      if (signal?.aborted) throw new WorktreeCancelledError()
      restored = await this.deps.git.restore(project.directory, recorded.worktreePath, recorded.branchName, {
        signal,
        onProgress: (percent) => this.setPercent(task.id, percent)
      })
    } catch (err) {
      if (err instanceof WorktreeCancelledError) return this.cancelled(project.id, task.id)
      const error = errorMessage(err)
      this.deps.log?.(`task worktree restore task=${task.id} error=${error}`)
      this.setState(task.id, { phase: 'failed', error })
      return { status: 'failed', error }
    }
    if (restored.status === 'branch-missing') {
      this.deps.log?.(`task worktree task=${task.id} branch ${recorded.branchName} is gone, making a fresh worktree`)
      this.commitTask(project.id, task.id, current => {
        const { workspace: _gone, ...rest } = current
        return rest
      })
      const now = this.find(project.id, task.id)
      if (!now || !needsTaskWorktree(now.project, now.stream, now.task)) {
        this.setState(task.id, null)
        return now ? { status: 'not-needed' } : { status: 'failed', error: 'The task was closed' }
      }
      return this.createOffBase(now, options)
    }
    const workspace: WorkspaceConfig = {
      worktreePath: restored.worktreePath,
      branchName: restored.branchName,
      // Main's base is the branch the task left, whatever the project folder is on now.
      baseBranch: stream.workspace ? base.branchName : recorded.baseBranch,
      relativeProjectPath: restored.relativeProjectPath
    }
    const now = this.find(project.id, task.id)
    if (!now || now.stream.id !== stream.id) {
      // Closed or moved meanwhile: the folder goes again; the branch is the user's work.
      await this.discard(project, workspace, { keepBranch: true })
      this.setState(task.id, null)
      return { status: 'failed', error: 'The task was closed' }
    }
    this.commitTask(project.id, task.id, current => ({ ...current, workspace }))
    this.deps.log?.(`task worktree task=${task.id} restored branch=${workspace.branchName}`)
    const roots = { sourceRoot: base.worktreePath, worktreeRoot: workspace.worktreePath }
    this.startSetup(task.id, workspace.branchName)
    const setup = await this.deps.git.runSetup({ ...roots, branch: workspace.branchName, onOutput: (text) => this.appendLog(task.id, text), signal })
    return this.afterSetup(task.id, workspace, setup, roots)
  }

  private async runHeld(taskId: string, held: HeldSetup, decision: WorktreeSetupDecision): Promise<TaskWorktreeResult> {
    this.held.delete(taskId)
    if (decision === 'skip') {
      this.setState(taskId, null)
      return { status: 'ready', workspace: held.workspace }
    }
    this.deps.git.approveSetup(held.pending.repoKey, held.pending.hash)
    this.setState(taskId, { phase: 'setup', branch: held.workspace.branchName })
    const setup = await this.deps.git.runSetup({
      sourceRoot: held.sourceRoot,
      worktreeRoot: held.worktreeRoot,
      branch: held.workspace.branchName,
      onOutput: (text) => this.appendLog(taskId, text),
      signal: this.aborts.get(taskId)?.signal
    })
    return this.afterSetup(taskId, held.workspace, setup, held)
  }

  private async afterSetup(
    taskId: string,
    workspace: WorkspaceConfig,
    setup: WorktreeSetupResult,
    roots: { sourceRoot: string; worktreeRoot: string }
  ): Promise<TaskWorktreeResult> {
    if (setup.status !== 'needs-approval') {
      try {
        await this.deps.recordSetupArtifacts?.(roots.worktreeRoot)
      } catch (err) {
        this.deps.log?.(`task worktree setup artifacts task=${taskId} error=${errorMessage(err)}`)
      }
    }
    if (setup.status === 'needs-approval') {
      this.held.set(taskId, { workspace, pending: setup.pending, ...roots })
      this.setState(taskId, { phase: 'needs-approval', branch: workspace.branchName, pending: setup.pending })
      return { status: 'needs-approval', workspace, pending: setup.pending }
    }
    if (setup.status === 'failed') {
      this.setState(taskId, { phase: 'setup-failed', branch: workspace.branchName, error: setup.error })
      return { status: 'ready', workspace, setupError: setup.error }
    }
    const offer = await this.setupOffer(roots.sourceRoot)
    this.setState(taskId, offer ? { phase: 'setup-offer', branch: workspace.branchName, commands: offer } : null)
    // The task starts now; the install and links follow in the background.
    if (offer && this.deps.autoSetup?.()) {
      void this.answerSetupOffer(taskId, 'add').catch((err: unknown) => {
        this.deps.log?.(`task worktree auto setup task=${taskId} error=${errorMessage(err)}`)
      })
    }
    return { status: 'ready', workspace }
  }

  /** DevTool's suggested setup commands for a repo with no config; null on any doubt. */
  private async setupOffer(sourceRoot: string): Promise<string[] | null> {
    try {
      return await this.deps.git.setupOffer(sourceRoot)
    } catch (err) {
      this.deps.log?.(`task worktree setup offer error=${errorMessage(err)}`)
      return null
    }
  }

  /** The stream's tasks showing a setup offer (one answer covers them all). */
  private offerTasks(stream: Stream): string[] {
    return stream.tasks.map(t => t.id).filter(id => this.states.get(id)?.phase === 'setup-offer')
  }

  /** The task wherever it is. */
  private locate(taskId: string): Located | null {
    for (const project of this.deps.projects.peek().projects) {
      const found = this.find(project.id, taskId)
      if (found) return found
    }
    return null
  }

  /** What a task that needs nothing more done answers. */
  private current(taskId: string): TaskWorktreeResult {
    for (const project of this.deps.projects.peek().projects) {
      const task = findTaskInProject(project, taskId)
      if (!task) continue
      if (!task.workspace) return { status: 'not-needed' }
      const held = this.held.get(taskId)
      return held
        ? { status: 'needs-approval', workspace: task.workspace, pending: held.pending }
        : { status: 'ready', workspace: task.workspace }
    }
    return { status: 'failed', error: 'No such task' }
  }

  /** `fn` on the task in main's projects, committed. */
  private commitTask(projectId: string, taskId: string, fn: (task: Task) => Task): void {
    const data = this.deps.projects.peek()
    this.deps.projects.commit({
      ...data,
      projects: data.projects.map(p => (p.id === projectId ? mapTaskInProject(p, taskId, fn) : p))
    })
  }

  /** A worktree made for a task that no longer wants it: nothing was done in it yet. */
  private async discard(project: Project, workspace: WorkspaceConfig, options: { keepBranch?: boolean } = {}): Promise<void> {
    try {
      await this.deps.git.delete({
        projectDir: project.directory,
        worktreePath: workspace.worktreePath,
        branchName: workspace.branchName,
        baseBranch: workspace.baseBranch,
        force: true,
        keepBranch: options.keepBranch
      })
    } catch (err) {
      this.deps.log?.(`task worktree discard ${workspace.worktreePath} error=${errorMessage(err)}`)
    }
  }

  private find(projectId: string, taskId: string): Located | null {
    const project = this.deps.projects.peek().projects.find(p => p.id === projectId)
    const stream = findStreamOfTask(project, taskId)
    const task = findTaskInProject(project, taskId)
    return project && stream && task ? { project, stream, task } : null
  }

  /**
   * `probe()` once main's projects have it: a window's save can trail the
   * request it sent right after the change. After the wait, `fallback()`.
   */
  private waitFor<T>(probe: () => T | null, fallback: () => T | null = probe): Promise<T | null> {
    const now = probe()
    if (now) return Promise.resolve(now)
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        unsubscribe()
        resolve(fallback())
      }, this.deps.waitMs ?? WAIT_FOR_SAVE_MS)
      const unsubscribe = this.deps.projects.subscribe(() => {
        const found = probe()
        if (!found) return
        clearTimeout(timer)
        unsubscribe()
        resolve(found)
      })
    })
  }

  private setState(taskId: string, state: TaskWorktreeState | null): void {
    const timer = this.publishTimers.get(taskId)
    if (timer) {
      clearTimeout(timer)
      this.publishTimers.delete(taskId)
    }
    if (state) this.states.set(taskId, state)
    else if (this.states.has(taskId)) this.states.delete(taskId)
    else return
    this.deps.onState?.(taskId, state)
  }

  private appendLog(taskId: string, text: string): void {
    const state = this.states.get(taskId)
    if (!state || (state.phase !== 'creating' && state.phase !== 'setup')) return
    this.states.set(taskId, { ...state, log: ((state.log ?? '') + text).slice(-LOG_TAIL_CHARS) })
    this.publishSoon(taskId)
  }

  private setPercent(taskId: string, percent: number): void {
    const state = this.states.get(taskId)
    if (state?.phase !== 'creating') return
    this.states.set(taskId, { ...state, percent })
    this.publishSoon(taskId)
  }

  private publishSoon(taskId: string): void {
    if (this.publishTimers.has(taskId)) return
    this.publishTimers.set(taskId, setTimeout(() => {
      this.publishTimers.delete(taskId)
      const latest = this.states.get(taskId)
      if (latest) this.deps.onState?.(taskId, latest)
    }, LOG_PUBLISH_MS))
  }
}
