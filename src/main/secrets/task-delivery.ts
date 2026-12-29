import fs from 'fs'
import path from 'path'
import type { GitRunner } from '../git-runner'
import { atomicWriteFileSync } from '../atomic-write'
import type { ProjectSecretsSettings } from '../../shared/project-secrets'
import { secretRedactions, type DecryptedProjectSecret } from './project-secret-store'
import { materializeTaskSecrets, removeTaskSecrets, sweepTaskSecrets, TASK_SECRETS_DIR, type SecretConflict } from './task-secrets'

/**
 * Gives each task its project's secrets on the host that owns the project:
 * materializes them (`task-secrets.ts`) before the task's first process starts,
 * keeps the env vars that came out of it per task, and does it again when the
 * project's secrets or the task's approvals change. Env vars only reach the
 * processes started afterwards; files are rewritten in place.
 *
 * A secret flagged Confirm each use stays out until the user allows it for the
 * task (`askApproval`); the answer holds for the task's life, in memory and in
 * `<configDir>/task-secrets/<taskId>/approvals.json` (removed with the task).
 *
 * Electron-free: HostServices supplies the store, where tasks are and the prompt.
 */

/** One task (or a stream's own run, see {@link streamDeliveryId}) as delivery sees it. */
export interface DeliveryTarget {
  projectId: string
  /** The id its private dir is named by: a task id, or {@link streamDeliveryId}. */
  taskId: string
  /** Its folder; null when it has none (project files are then left out). */
  worktree: string | null
  /** A tab of the task an approval prompt can show on; none: confirm-flagged secrets stay out without asking. */
  promptTabId?: string
}

export interface TaskDeliveryStore {
  projectIds(): string[]
  getAll(projectId: string): DecryptedProjectSecret[]
  settings(): ProjectSecretsSettings
}

export interface TaskDeliveryDeps {
  configDir: string
  homeDir: () => string
  store: TaskDeliveryStore
  git: GitRunner
  /** Every value delivered goes to redaction. */
  remember: (name: string, value: string) => void
  /** Opens one prompt per name (deduplicated by the caller); resolves with the answer. */
  askApproval: (target: DeliveryTarget & { promptTabId: string }, name: string) => Promise<'allowed' | 'declined' | 'timeout' | 'cancelled'>
  /** Files materialize couldn't write (another project's file at that path, a tracked file...). */
  onConflicts?: (target: DeliveryTarget, conflicts: SecretConflict[]) => void
  log: (message: string) => void
}

interface Approvals {
  allowed: Set<string>
  denied: Set<string>
}

interface CacheEntry {
  target: DeliveryTarget
  /** The project's and the task's generations it was made from ({@link TaskSecretDelivery.generationOf}). */
  generation: string
  env: Record<string, string>
  pending: string[]
}

const APPROVALS_FILE = 'approvals.json'
const DELIVERY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** The private-dir id of a stream's own command runs (no task): `stream-<streamId>`. */
export function streamDeliveryId(streamId: string): string {
  return `stream-${streamId}`.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128)
}

/** Ids that were live and aren't now: tasks closed or deleted, streams archived, projects removed or moved away. */
export function vanishedDeliveryIds(before: ReadonlySet<string>, now: ReadonlySet<string>): string[] {
  return [...before].filter(id => !now.has(id))
}

/** Tasks whose project isn't the one they were in before. */
export function movedTaskIds(before: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): string[] {
  return [...now].flatMap(([taskId, projectId]) => (before.has(taskId) && before.get(taskId) !== projectId ? [taskId] : []))
}

export class TaskSecretDelivery {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<CacheEntry | null>>()
  /** Bumped when a project's secrets change. */
  private readonly generations = new Map<string, number>()
  /** Bumped when one task's approvals change. */
  private readonly taskGenerations = new Map<string, number>()
  /** How often a task changed project: work begun for the one before is thrown away. */
  private readonly moves = new Map<string, number>()
  /** Tasks forgotten this run: never materialized again (ids aren't reused). */
  private readonly gone = new Set<string>()
  /** One materialize at a time: tasks share `managed-home-files.json`. */
  private queue: Promise<unknown> = Promise.resolve()
  private readonly approvals = new Map<string, Approvals>()
  /** Approval prompts open now, by `taskId|moves|name`. */
  private readonly asking = new Set<string>()

  constructor(private readonly deps: TaskDeliveryDeps) {}

  /**
   * The env vars the task's processes get (values and tools' pointer vars),
   * materializing first when the task has none yet or its project's secrets
   * changed since. Empty when delivery is off or the project has no secrets.
   */
  async env(target: DeliveryTarget): Promise<Record<string, string>> {
    const entry = await this.ensure(target)
    return entry ? { ...entry.env } : {}
  }

  canRunMasked(target: DeliveryTarget, name: string, value: string): boolean {
    const { store } = this.deps
    if (!store.settings().deliver || this.gone.has(target.taskId)) return false
    const matches = store.getAll(target.projectId).flatMap(secret => {
      if (secret.confirm && !this.approvalsOf(target.taskId).allowed.has(secret.name)) return []
      return secretRedactions(secret).filter(row => row.name === name)
    })
    return matches.length > 0 && matches.every(row => row.value === value)
  }

  /** What {@link env} last made for the task, without waiting (a PTY spawn that can't). */
  envNow(taskId: string): Record<string, string> {
    const entry = this.cache.get(taskId)
    return entry ? { ...entry.env } : {}
  }

  /** The project's secrets changed (saved, deleted, flag, settings): tasks that have them get them again. */
  changed(projectId?: string): void {
    const projects = projectId ? [projectId] : [...new Set([...this.cache.values()].map(e => e.target.projectId))]
    for (const id of projects) this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    for (const entry of [...this.cache.values()]) {
      if (projectId && entry.target.projectId !== projectId) continue
      void this.ensure(entry.target).catch(err => this.deps.log(`taskSecrets refresh task=${entry.target.taskId} error=${errorText(err)}`))
    }
  }

  /** The user's answer for a Confirm each use secret, kept for the task's life. */
  decide(taskId: string, name: string, allowed: boolean): void {
    const approvals = this.approvalsOf(taskId)
    if (allowed) {
      approvals.allowed.add(name)
      approvals.denied.delete(name)
    } else {
      approvals.denied.add(name)
      approvals.allowed.delete(name)
    }
    this.saveApprovals(taskId, approvals)
    const entry = this.cache.get(taskId)
    if (!entry) return
    this.taskGenerations.set(taskId, (this.taskGenerations.get(taskId) ?? 0) + 1)
    void this.ensure(entry.target).catch(err => this.deps.log(`taskSecrets approve task=${taskId} error=${errorText(err)}`))
  }

  /**
   * The task moved to another project: the old one's secrets and the approvals
   * given for them are taken away, and its next process gets the new project's.
   */
  movedProject(taskId: string): void {
    this.moves.set(taskId, this.movesOf(taskId) + 1)
    this.taskGenerations.set(taskId, (this.taskGenerations.get(taskId) ?? 0) + 1)
    this.drop(taskId)
  }

  /** The task is gone: its private dir, approvals and hold on home files go with it. */
  forget(taskId: string): void {
    this.gone.add(taskId)
    this.drop(taskId)
  }

  private drop(taskId: string): void {
    this.cache.delete(taskId)
    this.approvals.delete(taskId)
    try {
      removeTaskSecrets(this.deps.configDir, taskId)
    } catch (err) {
      this.deps.log(`taskSecrets remove task=${taskId} error=${errorText(err)}`)
    }
  }

  /** At startup: removes what tasks that are gone left behind. */
  sweep(liveIds: Iterable<string>): string[] {
    try {
      const removed = sweepTaskSecrets(this.deps.configDir, liveIds)
      if (removed.length > 0) this.deps.log(`taskSecrets sweep removed=${removed.length}`)
      return removed
    } catch (err) {
      this.deps.log(`taskSecrets sweep error=${errorText(err)}`)
      return []
    }
  }

  /** Task ids that have been given secrets this run. */
  knownIds(): string[] {
    return [...this.cache.keys()]
  }

  private movesOf(taskId: string): number {
    return this.moves.get(taskId) ?? 0
  }

  private generationOf(target: DeliveryTarget): string {
    return `${this.generations.get(target.projectId) ?? 0}:${this.taskGenerations.get(target.taskId) ?? 0}`
  }

  private async ensure(target: DeliveryTarget): Promise<CacheEntry | null> {
    if (!DELIVERY_ID_RE.test(target.taskId) || this.gone.has(target.taskId)) return null
    const cached = this.cache.get(target.taskId)
    if (cached && cached.generation === this.generationOf(target) && cached.target.projectId === target.projectId && cached.target.worktree === target.worktree) return cached
    const moves = this.movesOf(target.taskId)
    const running = this.inflight.get(target.taskId)
    if (running) {
      // Its failure is its own caller's to hear about; this delivery still runs.
      const result = await running.catch(() => null)
      // Nothing changed while it ran: that's the answer. Otherwise once more.
      if (this.gone.has(target.taskId) || this.movesOf(target.taskId) !== moves) return null
      if (result && result.target.projectId === target.projectId && result.generation === this.generationOf(target)) return result
    }
    const generation = this.generationOf(target)
    const job = this.queue.then(() => this.materialize(target, generation, moves)).finally(() => {
      if (this.inflight.get(target.taskId) === job) this.inflight.delete(target.taskId)
    })
    this.queue = job.catch(() => {})
    this.inflight.set(target.taskId, job)
    return job
  }

  private async materialize(target: DeliveryTarget, generation: string, moves: number): Promise<CacheEntry | null> {
    if (this.gone.has(target.taskId) || this.movesOf(target.taskId) !== moves) return null
    const { store } = this.deps
    let secrets: DecryptedProjectSecret[] = []
    if (store.settings().deliver && store.projectIds().includes(target.projectId)) secrets = store.getAll(target.projectId)
    const hadState = this.cache.has(target.taskId) || fs.existsSync(path.join(this.deps.configDir, TASK_SECRETS_DIR, target.taskId))
    if (secrets.length === 0 && !hadState) {
      // Nothing to give and nothing given before: no dir for this task.
      const empty: CacheEntry = { target, generation, env: {}, pending: [] }
      this.cache.set(target.taskId, empty)
      return empty
    }
    const approvals = this.approvalsOf(target.taskId)
    // Learn before yielding so an in-flight delivery cannot undo a later sensitivity change.
    for (const secret of secrets) {
      if (secret.confirm && !approvals.allowed.has(secret.name)) continue
      for (const { name, value } of secretRedactions(secret)) this.deps.remember(name, value)
    }
    const stale = (): boolean => this.gone.has(target.taskId) || this.movesOf(target.taskId) !== moves
    const result = await materializeTaskSecrets({
      configDir: this.deps.configDir,
      projectId: target.projectId,
      taskId: target.taskId,
      worktree: target.worktree,
      homeDir: this.deps.homeDir(),
      secrets,
      approved: approvals.allowed,
      git: this.deps.git
    }).catch((err: unknown) => {
      // The task left while it ran, which can be why it failed: what it wrote goes all the same.
      if (stale()) return null
      throw err
    })
    if (!result || stale()) {
      // Closed, or moved to another project: take away what it just wrote for the old one.
      this.drop(target.taskId)
      return null
    }
    if (result.conflicts.length > 0) {
      this.deps.log(`taskSecrets conflicts task=${target.taskId} ${result.conflicts.map(c => `${c.name}:${c.reason}`).join('; ')}`)
      this.deps.onConflicts?.(target, result.conflicts)
    }
    const entry: CacheEntry = { target, generation, env: result.env, pending: result.pending }
    this.cache.set(target.taskId, entry)
    this.deps.log(`taskSecrets delivered task=${target.taskId} env=${Object.keys(result.env).length} files=${result.written.length} pending=${result.pending.length}`)
    this.askFor(target, result.pending.filter(name => !approvals.denied.has(name)))
    return entry
  }

  private askFor(target: DeliveryTarget, names: string[]): void {
    const tabId = target.promptTabId
    if (!tabId) return
    const moves = this.movesOf(target.taskId)
    for (const name of names) {
      const key = `${target.taskId}|${moves}|${name}`
      if (this.asking.has(key)) continue
      this.asking.add(key)
      void this.deps.askApproval({ ...target, promptTabId: tabId }, name)
        .then((outcome) => {
          // An answer about the project the task has left says nothing about this one's.
          if (this.movesOf(target.taskId) !== moves) return
          if (outcome === 'allowed') this.decide(target.taskId, name, true)
          else if (outcome === 'declined') this.decide(target.taskId, name, false)
        })
        .catch(err => this.deps.log(`taskSecrets ask task=${target.taskId} name=${name} error=${errorText(err)}`))
        .finally(() => { this.asking.delete(key) })
    }
  }

  private approvalsOf(taskId: string): Approvals {
    let approvals = this.approvals.get(taskId)
    if (approvals) return approvals
    approvals = { allowed: new Set(), denied: new Set() }
    try {
      const raw = JSON.parse(fs.readFileSync(this.approvalsFile(taskId), 'utf-8')) as { allowed?: unknown; denied?: unknown }
      for (const name of Array.isArray(raw.allowed) ? raw.allowed : []) if (typeof name === 'string') approvals.allowed.add(name)
      for (const name of Array.isArray(raw.denied) ? raw.denied : []) if (typeof name === 'string') approvals.denied.add(name)
    } catch {
      // None yet.
    }
    this.approvals.set(taskId, approvals)
    return approvals
  }

  private saveApprovals(taskId: string, approvals: Approvals): void {
    try {
      const file = this.approvalsFile(taskId)
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      atomicWriteFileSync(file, JSON.stringify({ allowed: [...approvals.allowed], denied: [...approvals.denied] }), 0o600)
    } catch (err) {
      this.deps.log(`taskSecrets approvals-save task=${taskId} error=${errorText(err)}`)
    }
  }

  private approvalsFile(taskId: string): string {
    return path.join(this.deps.configDir, TASK_SECRETS_DIR, taskId, APPROVALS_FILE)
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
