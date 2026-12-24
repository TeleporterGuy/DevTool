import fs from 'fs'
import path from 'path'
import type { MoveWorkingTask } from '../../shared/host-move'
import { projectTabIds } from '../../shared/project-move'
import { taskTabs } from '../../shared/streams'
import type { Project, TabStatusValue } from '../../shared/types'
import { atomicWriteFileSync } from '../atomic-write'

/**
 * The source side of a move before it packs: the project is frozen (no new work
 * starts in it), its working agents finish their turn, then every tab stops.
 *
 * The freeze is persisted (`<configDir>/move-frozen.json`), so a host restart in
 * the middle of a move keeps the project frozen until the move is released
 * (cancelled) or finished. A released project's tabs start again lazily, when a
 * window shows them, as after an app restart.
 */

interface FrozenEntry {
  moveId: string
  since: number
}

/** The projects of this host that are moving away, by project id. */
export class MoveFreezes {
  private readonly file: string
  private entries: Record<string, FrozenEntry>
  private readonly listeners = new Set<() => void>()

  constructor(configDir: string) {
    this.file = path.join(configDir, 'move-frozen.json')
    this.entries = this.load()
  }

  private load(): Record<string, FrozenEntry> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
      const out: Record<string, FrozenEntry> = {}
      for (const [projectId, entry] of Object.entries(raw as Record<string, unknown>)) {
        const e = entry as Partial<FrozenEntry> | null
        if (e && typeof e.moveId === 'string') out[projectId] = { moveId: e.moveId, since: typeof e.since === 'number' ? e.since : 0 }
      }
      return out
    } catch {
      return {}
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    if (Object.keys(this.entries).length === 0) fs.rmSync(this.file, { force: true })
    else atomicWriteFileSync(this.file, JSON.stringify(this.entries, null, 2))
    for (const listener of [...this.listeners]) listener()
  }

  /** The move a project is frozen for, or null. */
  moveOf(projectId: string): string | null {
    return this.entries[projectId]?.moveId ?? null
  }

  isFrozen(projectId: string): boolean {
    return projectId in this.entries
  }

  list(): { projectId: string; moveId: string; since: number }[] {
    return Object.entries(this.entries).map(([projectId, e]) => ({ projectId, ...e }))
  }

  /** Freezes the project for `moveId`; throws when another move holds it. */
  freeze(projectId: string, moveId: string, now = Date.now()): void {
    const current = this.entries[projectId]
    if (current?.moveId === moveId) return
    if (current) throw new Error('This project is already moving.')
    this.entries = { ...this.entries, [projectId]: { moveId, since: now } }
    this.save()
  }

  /** Unfreezes the project when `moveId` holds it (any move when absent). True when it was frozen for it. */
  release(projectId: string, moveId?: string): boolean {
    const current = this.entries[projectId]
    if (!current || (moveId !== undefined && current.moveId !== moveId)) return false
    const { [projectId]: _gone, ...rest } = this.entries
    this.entries = rest
    this.save()
    return true
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

/** The words a refused start shows while a project moves. */
export const MOVE_FROZEN_REASON = 'This project is moving to another host; nothing new starts in it until the move ends.'

/** The project's tasks with a tab whose status is `working` (Claude chats, terminal agents, shells). */
export function workingTasks(project: Project, statusOf: (tabId: string) => TabStatusValue): MoveWorkingTask[] {
  const out: MoveWorkingTask[] = []
  for (const stream of project.streams) {
    for (const task of stream.tasks) {
      if (taskTabs(task).some(tab => statusOf(tab.id) === 'working')) out.push({ taskId: task.id, name: task.name })
    }
  }
  return out
}

export interface QuiesceDeps {
  /** The project as it is now; null when it is gone. */
  project(): Project | null
  statusOf(tabId: string): TabStatusValue
  /** Called on every tab status change. */
  subscribe(listener: () => void): () => void
  /** Of these tabs, the ones whose process runs here. */
  liveTabs(tabIds: readonly string[]): string[]
  /** Stops every tab of the project (processes end, scrollback stays). */
  stopTabs(project: Project): Promise<void>
  onWaiting?(working: MoveWorkingTask[]): void
  onStopping?(): void
  /** How often the statuses are looked at again besides changes (a missed event can't hang the wait). */
  recheckMs?: number
}

export interface QuiesceResult {
  /** Tabs whose process was running when they were stopped (the target may restart these). */
  stopped: string[]
}

/**
 * Waits until no tab of the project is working, then stops every tab. {@link force}
 * stops at once (Stop now); {@link cancel} gives up the wait without stopping anything.
 */
export class QuiesceRun {
  readonly promise: Promise<QuiesceResult>
  private forced: boolean
  private wake: (() => void) | null = null
  private cancelled: Error | null = null

  constructor(private readonly deps: QuiesceDeps, force = false) {
    this.forced = force
    this.promise = this.run()
    this.promise.catch(() => {})
  }

  force(): void {
    this.forced = true
    this.wake?.()
  }

  cancel(why = 'The move was cancelled.'): void {
    this.cancelled ??= new Error(why)
    this.wake?.()
  }

  private async run(): Promise<QuiesceResult> {
    const { deps } = this
    let lastKey: string | null = null
    for (;;) {
      if (this.cancelled) throw this.cancelled
      const project = deps.project()
      if (!project) throw new Error('That project is gone.')
      const working = this.forced ? [] : workingTasks(project, deps.statusOf)
      if (working.length === 0) {
        deps.onStopping?.()
        const live = deps.liveTabs(projectTabIds(project))
        await deps.stopTabs(project)
        return { stopped: live }
      }
      const key = working.map(t => t.taskId).join(',')
      if (key !== lastKey) {
        lastKey = key
        deps.onWaiting?.(working)
      }
      await new Promise<void>(resolve => {
        const unsubscribe = deps.subscribe(() => done())
        const timer = setTimeout(() => done(), deps.recheckMs ?? 5000)
        const done = () => {
          clearTimeout(timer)
          unsubscribe()
          this.wake = null
          resolve()
        }
        this.wake = done
      })
    }
  }
}
