import { randomBytes } from 'crypto'
import fs from 'fs'
import path from 'path'
import type { ProjectArchive } from '../../shared/archive'
import { stoppedAutopilot } from '../../shared/autopilot'
import {
  PROJECT_MOVE_PHASES, moveProgressOf, sameEndpoint,
  type MoveChoices, type MoveEndpoint, type MoveHostProgress, type MoveJob, type MoveLeftover, type MoveLeftoverEntry,
  type MoveProbe, type MovePublicKey, type MoveResultPart, type MoveRollback, type MoveScan, type MoveSealTo, type MoveStagedBytes,
  type MoveWorkingTask, type ProjectMovePhase, type ProjectMoveStartOptions, type ProjectMoveState, type ProjectMoveTarget,
  type ProjectMoveTargets, type ProjectMoveView
} from '../../shared/host-move'
import { projectTabIds } from '../../shared/project-move'
import { streamRunCommands } from '../../shared/stream-run'
import type { Project, ProjectsData } from '../../shared/types'
import { atomicWriteFileSync } from '../atomic-write'
import type { HostMoves } from '../host-move/host-moves'
import { isMoveId, movePackFile, moveStagingDir } from '../host-move/pack'
import { LinkError, LinkErrorCode } from '../host/link/errors'
import { MOVE_FEATURE, MOVE_HYBRID_FEATURE, MOVE_SECRETS_FEATURE, pullMovePack, pushMovePack } from '../host/link/move-streams'
import { SECRETS_HOST_FEATURE, type ProjectSecretsList } from '../../shared/project-secrets'
import type { LinkStream } from '../host/link/stream'
import { LAZY_AGENT_TABS, copyArchiveToServer } from './project-move'
import { checkedPathMaps, localRecordFromSnapshot, movedIdsProblem, projectIdsOf, sanitizedArchive } from './move-result-check'
import { MAIN_CLIENT_ID } from './server-projects'

/**
 * The desktop's project moves between hosts (plan 2026-11-26, step 4): this Mac
 * → a server, a server → another, a server → this Mac, every id kept. Each move
 * is a job recorded in `<configDir>/moves.json` and resumed after a link drop
 * or a restart:
 *
 *   waiting (the source's agents finish their turn, then every tab stops)
 *   → packing (the source writes its pack)
 *   → sending (pull from a server source, push to a server target; a local end
 *     reads or writes the desktop's own staging, which is the same folder)
 *   → applying (the target's own job: clone, apply, sessions; runs without us)
 *   → switching → done.
 *
 * The switch keeps the rules of the SSH move (`project-move.ts`): the target's
 * copy stays hidden (a server's reserved by `reserveIncoming`) until the
 * source's is gone, never two visible copies with the same ids, and every
 * failure before the source let go of the project removes the target's copy
 * and thaws the source. After that point a failure is only a warning.
 *
 * A host's half of the work is {@link MoveEndpointApi}: `HostMoves` in process
 * for this desktop, link calls and streams as `main` for a server.
 */

// ---- endpoints ---------------------------------------------------------------------------

/** One host's part in a move, as the orchestrator drives it. */
export interface MoveEndpointApi {
  readonly endpoint: MoveEndpoint
  name(): string
  online(): boolean
  /** It serves project moves (a server's hello lists `move`). */
  canMove(): boolean
  /** A move carries the project's secrets sealed, to or from it (a server's hello lists `move.secrets`; this desktop always). */
  canMoveSecrets(): boolean
  /** Its long-term X25519 public key (base64url), which a source seals the secrets to; null when unknown. */
  sealKey(): string | null
  /** Available only on upgraded endpoints. Fetched over the established host link. */
  hybridKey?(): Promise<string>
  scan(projectId: string, choices?: MoveChoices): Promise<MoveScan>
  probe(targetPath: string, remoteUrl?: string): Promise<MoveProbe>
  quiesce(projectId: string, moveId: string, force: boolean): Promise<{ stopped: string[] }>
  release(projectId: string, moveId: string): Promise<void>
  pack(moveId: string, projectId: string, choices: MoveChoices, sealTo?: MoveSealTo): Promise<{ bytes: number; sha256: string; secrets?: number }>
  /** Source: its pack into the desktop's staging (a local source's is there already). */
  fetchPack(moveId: string, expect: { bytes: number; sha256: string }, onProgress: (done: number) => void, signal: AbortSignal): Promise<void>
  /** Target: the pack from the desktop's staging (a local target reads it there). */
  receivePack(moveId: string, expect: { bytes: number; sha256: string }, onProgress: (done: number) => void, signal: AbortSignal): Promise<void>
  apply(moveId: string, targetPath: string): Promise<MoveJob | null>
  /** The target's job without its `result`. */
  status(moveId: string): Promise<MoveJob | null>
  result(moveId: string): Promise<NonNullable<MoveJob['result']>>
  abort(moveId: string): Promise<void>
  cleanup(moveId: string): Promise<void>
  finishSource(moveId: string, projectId: string, movedTo: string): Promise<MoveLeftover | null>
  leftovers(): Promise<MoveLeftover[]>
  deleteLeftover(id: string): Promise<void>
  publicKey(): Promise<MovePublicKey>
  /** Target: a project with this id is here already. */
  hasProject(projectId: string): boolean
  /** Target: the moved project and its archive arrive, hidden (a server's reserved) while the source has it. */
  stageProject(project: Project, archive: ProjectArchive): Promise<void>
  /** Target: this desktop commits the project (which hides the source's copy); a server's shows by itself once the source's is gone. */
  revealProject(project: Project): Promise<void>
  /** Target: the move is over (a server's reservation ends). */
  settleProject(projectId: string): void
  /** Target: undoes {@link stageProject} and {@link revealProject}. */
  unstageProject(projectId: string): Promise<void>
  /** Starts one of the project's named commands in its stream's run dock. */
  runCommand(projectId: string, streamId: string, commandId: string): Promise<void>
  /** How many project secrets it keeps for the project (0 for a server without `secrets`). */
  secretCount(projectId: string): Promise<number>
}

/** The part of HostMoves a local endpoint calls in process. */
export type LocalHostMoves = Pick<HostMoves,
  'scan' | 'probe' | 'quiesce' | 'release' | 'pack' | 'apply' | 'status' | 'result' | 'abort' | 'cleanup' | 'finishSource' |
  'leftovers' | 'deleteLeftover' | 'publicKey' | 'kemPublicKey'>

export interface MoveEndpointsDeps {
  /** This desktop's config dir: its staging is the local host's own. */
  configDir: string
  local: {
    moves: LocalHostMoves
    peek(): ProjectsData
    commit(data: ProjectsData): void
    addArchive(projectId: string, archive: ProjectArchive): void
    forgetArchive(projectId: string): void
    savedSecretCount(projectId: string): number
    /** This desktop's own X25519 public key (base64url): a project coming here gets its secrets sealed to it. */
    sealKey(): string
    startStreamRun(projectId: string, streamId: string, commandId: string): Promise<unknown>
  }
  hub: {
    call(serverId: string, clientId: string, ch: string, args?: unknown[]): Promise<unknown>
    openStream(serverId: string, kind: string, params: unknown): LinkStream
    hasFeature(serverId: string, feature: string): boolean
    /** A paired server's X25519 public key (base64url). */
    x25519Pub(serverId: string): string | null
  }
  /** ServerProjects. */
  servers: {
    isOnline(serverId: string): boolean
    hasProject(serverId: string, projectId: string): boolean
    reserveIncoming(serverId: string, projectId: string): void
    endIncoming(projectId: string): void
    writeProjects(serverId: string, change: { add?: Project[]; remove?: string[] }): Promise<void>
  }
  serverName(serverId: string): string
  log(message: string): void
}

export const LOCAL_HOST_NAME = 'This Mac'

/** Streams a transfer opened, destroyed when the move is cancelled or DevTool quits. */
function tracked(signal: AbortSignal, open: (kind: string, params: unknown) => LinkStream): (kind: string, params: unknown) => LinkStream {
  return (kind, params) => {
    if (signal.aborted) throw new Error('The move was stopped.')
    const stream = open(kind, params)
    const stop = () => stream.destroy(new Error('The move was stopped.'))
    signal.addEventListener('abort', stop, { once: true })
    stream.once('close', () => signal.removeEventListener('abort', stop))
    return stream
  }
}

function localEndpoint(deps: MoveEndpointsDeps): MoveEndpointApi {
  const { local } = deps
  const packThere = (moveId: string, expect: { bytes: number }) => {
    let size: number | null
    try {
      size = fs.statSync(movePackFile(deps.configDir, moveId)).size
    } catch {
      size = null
    }
    if (size !== expect.bytes) throw new Error('The move\'s pack is missing on this Mac.')
  }
  return {
    endpoint: { kind: 'local' },
    name: () => LOCAL_HOST_NAME,
    online: () => true,
    canMove: () => true,
    canMoveSecrets: () => true,
    sealKey: () => local.sealKey(),
    hybridKey: async () => local.moves.kemPublicKey(),
    scan: (projectId, choices) => local.moves.scan(projectId, choices),
    probe: (targetPath, remoteUrl) => local.moves.probe(targetPath, remoteUrl),
    quiesce: (projectId, moveId, force) => local.moves.quiesce(projectId, moveId, force),
    release: async (projectId, moveId) => { local.moves.release(projectId, moveId) },
    pack: (moveId, projectId, choices, sealTo) => local.moves.pack(moveId, projectId, choices, sealTo),
    fetchPack: async (moveId, expect, onProgress) => {
      packThere(moveId, expect)
      onProgress(expect.bytes)
    },
    receivePack: async (moveId, expect, onProgress) => {
      packThere(moveId, expect)
      onProgress(expect.bytes)
    },
    apply: async (moveId, targetPath) => local.moves.apply(moveId, targetPath),
    status: async (moveId) => local.moves.status(moveId, true),
    result: async (moveId) => {
      const job = local.moves.status(moveId)
      if (job?.state !== 'ready' || !job.result) throw new Error('The move is not ready on this Mac.')
      return job.result
    },
    abort: async (moveId) => { await local.moves.abort(moveId) },
    cleanup: async (moveId) => { local.moves.cleanup(moveId) },
    finishSource: async (moveId, projectId, movedTo) => (await local.moves.finishSource(moveId, projectId, movedTo)).leftover,
    leftovers: async () => local.moves.leftovers(),
    deleteLeftover: (id) => local.moves.deleteLeftover(id),
    publicKey: () => local.moves.publicKey(),
    hasProject: (projectId) => local.peek().projects.some(p => p.id === projectId),
    stageProject: async (project, archive) => { local.addArchive(project.id, archive) },
    revealProject: async (project) => {
      const data = local.peek()
      local.commit({ ...data, projects: [...data.projects.filter(p => p.id !== project.id), project] })
    },
    settleProject: () => {},
    unstageProject: async (projectId) => {
      const data = local.peek()
      if (data.projects.some(p => p.id === projectId)) local.commit({ ...data, projects: data.projects.filter(p => p.id !== projectId) })
      local.forgetArchive(projectId)
    },
    runCommand: async (projectId, streamId, commandId) => { await local.startStreamRun(projectId, streamId, commandId) },
    secretCount: async (projectId) => local.savedSecretCount(projectId)
  }
}

function serverEndpoint(deps: MoveEndpointsDeps, serverId: string): MoveEndpointApi {
  const call = (ch: string, args: unknown[] = []) => deps.hub.call(serverId, MAIN_CLIENT_ID, ch, args)
  return {
    endpoint: { kind: 'server', serverId },
    name: () => deps.serverName(serverId),
    online: () => deps.servers.isOnline(serverId),
    canMove: () => deps.hub.hasFeature(serverId, MOVE_FEATURE),
    canMoveSecrets: () => deps.hub.hasFeature(serverId, MOVE_SECRETS_FEATURE),
    sealKey: () => deps.hub.x25519Pub(serverId),
    ...(deps.hub.hasFeature(serverId, MOVE_HYBRID_FEATURE) ? {
      hybridKey: async () => await call('move-kem-key') as string
    } : {}),
    scan: async (projectId, choices) => await call('move-scan', [{ projectId, ...(choices ? { choices } : {}) }]) as MoveScan,
    probe: async (targetPath, remoteUrl) => await call('move-probe', [{ targetPath, ...(remoteUrl ? { remoteUrl } : {}) }]) as MoveProbe,
    quiesce: async (projectId, moveId, force) => await call('move-quiesce', [{ projectId, moveId, force }]) as { stopped: string[] },
    release: async (projectId, moveId) => { await call('move-release', [{ projectId, moveId }]) },
    // `sealTo` only to a server that takes it (an older one refuses the unknown field).
    pack: async (moveId, projectId, choices, sealTo) =>
      await call('move-pack', [{ moveId, projectId, choices, ...(sealTo ? { sealTo } : {}) }]) as { bytes: number; sha256: string; secrets?: number },
    fetchPack: async (moveId, expect, onProgress, signal) => {
      await pullMovePack({
        openStream: tracked(signal, (kind, params) => deps.hub.openStream(serverId, kind, params)),
        moveId, configDir: deps.configDir, expect, onProgress: (p) => onProgress(p.done)
      })
    },
    receivePack: async (moveId, expect, onProgress, signal) => {
      await pushMovePack({
        openStream: tracked(signal, (kind, params) => deps.hub.openStream(serverId, kind, params)),
        stagedBytes: async () => await call('move-staged-bytes', [{ moveId }]) as MoveStagedBytes,
        moveId, srcFile: movePackFile(deps.configDir, moveId), sha256: expect.sha256, onProgress: (p) => onProgress(p.done)
      })
    },
    apply: async (moveId, targetPath) => await call('move-apply', [{ moveId, targetDir: targetPath }]) as MoveJob | null,
    status: async (moveId) => await call('move-status', [{ moveId, brief: true }]) as MoveJob | null,
    result: async (moveId) => {
      let text = ''
      for (;;) {
        const part = await call('move-result', [{ moveId, offset: text.length }]) as MoveResultPart
        if (!part || typeof part.text !== 'string' || typeof part.total !== 'number') throw new Error('The server sent no result.')
        text += part.text
        if (text.length >= part.total) break
        if (part.text.length === 0) throw new Error('The server\'s result ended early.')
      }
      return JSON.parse(text) as NonNullable<MoveJob['result']>
    },
    abort: async (moveId) => { await call('move-abort', [{ moveId }]) },
    cleanup: async (moveId) => { await call('move-cleanup', [{ moveId }]) },
    finishSource: async (moveId, projectId, movedTo) =>
      (await call('move-finish-source', [{ moveId, projectId, movedTo }]) as { leftover: MoveLeftover | null }).leftover,
    leftovers: async () => await call('move-leftovers') as MoveLeftover[],
    deleteLeftover: async (id) => { await call('move-leftover-delete', [{ id }]) },
    publicKey: async () => await call('move-public-key') as MovePublicKey,
    hasProject: (projectId) => deps.servers.hasProject(serverId, projectId),
    stageProject: async (project, archive) => {
      deps.servers.reserveIncoming(serverId, project.id)
      await deps.servers.writeProjects(serverId, { add: [project] })
      await copyArchiveToServer((ch, args) => call(ch, args), project.id, archive)
    },
    revealProject: async () => {},
    settleProject: (projectId) => deps.servers.endIncoming(projectId),
    unstageProject: async (projectId) => {
      try {
        await deps.servers.writeProjects(serverId, { remove: [projectId] })
      } finally {
        deps.servers.endIncoming(projectId)
      }
    },
    runCommand: async (projectId, streamId, commandId) => { await call('stream-run-control', [projectId, streamId, commandId, 'start']) },
    secretCount: async (projectId) => {
      if (!deps.hub.hasFeature(serverId, SECRETS_HOST_FEATURE)) return 0
      try {
        const list = await call('project-secrets-list', [projectId]) as ProjectSecretsList | null
        return Array.isArray(list?.secrets) ? list.secrets.length : 0
      } catch {
        return 0
      }
    }
  }
}

/** The endpoint for `endpoint`: this desktop in process, or a server over the link. */
export function moveEndpoint(deps: MoveEndpointsDeps, endpoint: MoveEndpoint): MoveEndpointApi {
  return endpoint.kind === 'local' ? localEndpoint(deps) : serverEndpoint(deps, endpoint.serverId)
}

// ---- the jobs ----------------------------------------------------------------------------

/** A move as `moves.json` keeps it. */
interface MoveRecord {
  moveId: string
  projectId: string
  projectName: string
  from: MoveEndpoint
  to: MoveEndpoint
  targetPath: string
  /** The target folder, absolute, as the target's probe resolved it when the move began. */
  targetDir?: string
  /**
   * The project as this desktop saw it when the move began (refreshed once its
   * source froze it): the target's record must keep to its ids, and a project
   * coming to this desktop from a server is rebuilt from it.
   */
  source?: Project
  /** A local target's `install` command, offered to the user instead of run. */
  installCommand?: ProjectMoveView['installCommand']
  choices: MoveChoices
  state: ProjectMoveState
  phase: ProjectMovePhase
  forced: boolean
  /** Tabs that had a process when the source stopped them (agent tabs among them resume on the target). */
  stopped: string[]
  pack?: { bytes: number; sha256: string }
  /** The pack is in the desktop's staging. */
  fetched?: boolean
  /** How far the switch got: the target's copy staged, revealed (this desktop), the source's gone. */
  switched: { staged?: boolean; revealed?: boolean; source?: boolean }
  pausedReason?: string
  /** A paused move goes on by itself once both hosts are online. */
  autoResume?: boolean
  error?: ProjectMoveView['error']
  warnings: string[]
  leftover?: MoveLeftover | null
  /** Undo steps for a host that was offline, done when it is back. */
  pending: PendingUndo[]
  /** Dismissed by the user; kept only until `pending` is done. */
  dismissed?: boolean
  /** When it became `done` (its notice goes by itself {@link DONE_NOTICE_MS} later). */
  finishedAt?: number
  ssh?: boolean
  startedAt: number
  updatedAt: number
}

type UndoOp = 'unstage' | 'abort' | 'cleanup' | 'release'
interface PendingUndo {
  endpoint: MoveEndpoint
  op: UndoOp
}

interface MovesFile {
  version: 1
  jobs: MoveRecord[]
}

/** A paired server, as the targets list shows it. */
export interface MoveServerInfo {
  id: string
  name: string
  online: boolean
}

export interface ProjectMovesDeps {
  configDir: string
  endpoint(endpoint: MoveEndpoint): MoveEndpointApi
  servers(): MoveServerInfo[]
  /** The project wherever it lives (a server's with `host`), or null. */
  findProject(projectId: string): { project: Project; from: MoveEndpoint } | null
  /** Every window drops these tabs without ending anything; `resume` start again on the new host by themselves. */
  tabsMoved(event: { tabIds: string[]; resume: string[] }): void
  /** The router's pins: a tab must route to its new host. */
  unpin(tabId: string): void
  /** The desktop keeps a project's notes by id wherever it lives: a moved project's are kept when it has none. */
  adoptNotes(projectId: string, notes: unknown): void
  /** `move-progress` from any host (this desktop's own and its servers'). */
  onProgress(listener: (from: MoveEndpoint, event: MoveHostProgress) => void): () => void
  /** Servers came online or went away. */
  onServersChanged(listener: () => void): () => void
  /** The SSH special case (no data moves): ProjectMover. */
  sshMove?(projectId: string, serverId: string): Promise<unknown>
  changed(moves: ProjectMoveView[]): void
  log(message: string): void
  now?(): number
  /** How often an applying target is asked for its job (default 2 s). */
  pollMs?: number
  /** Tries per transfer leg before the move pauses (default 3). */
  transferTries?: number
}

const TERMINAL: ReadonlySet<ProjectMoveState> = new Set(['done', 'failed', 'cancelled'])

/** A done move's notice dismisses itself this long after it finished (failed and paused ones wait for the user). */
export const DONE_NOTICE_MS = 24 * 60 * 60 * 1000
/** How often done notices are checked for their age. */
const DONE_SWEEP_MS = 10 * 60 * 1000

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** A step that failed for good: the move rolls back. */
class MoveFailure extends Error {}

/** The transfer broke with both hosts online, after its tries: the move pauses for Resume. */
class TransferBroke extends Error {}

function newMoveId(now: number): string {
  return `mv-${now.toString(36)}-${randomBytes(6).toString('hex')}`
}

/** Both ends seal and open a move's secrets (`move.secrets`); else they stay on the source. */
export function movesSecrets(source: MoveEndpointApi, target: MoveEndpointApi): boolean {
  return source.canMoveSecrets() && target.canMoveSecrets()
}

/** The source keeps the project's secrets because the target (or the source) is too old to take them along. */
export function secretsStayWarning(count: number, source: MoveEndpointApi, target: MoveEndpointApi): string {
  const what = count === 1 ? 'A project secret stays' : `${count} project secrets stay`
  const old = source.canMoveSecrets() ? target.name() : source.name()
  return `${what} on ${source.name()}: ${old} can't move secrets yet. Update it, or add them again on ${target.name()}.`
}

function isOfflineError(err: unknown): boolean {
  return err instanceof LinkError && err.code === LinkErrorCode.ServerOffline
}

/**
 * The project as it arrives on the target: no host of its own (a server's is
 * implied; this desktop's projects have none), never an SSH project, and every
 * Autopilot run stopped (it is the user's to pick up again there).
 */
export function movedProjectRecord(project: Project, toName: string, now: number): Project {
  const { host: _host, ssh: _ssh, tunnel: _tunnel, ...rest } = project
  return {
    ...rest,
    streams: rest.streams.map(stream => ({
      ...stream,
      tasks: stream.tasks.map(task => (task.autopilot && task.autopilot.phase !== 'stopped'
        ? { ...task, autopilot: stoppedAutopilot(task.autopilot, `Stopped by the move to ${toName}`, now) }
        : task))
    }))
  }
}

interface Run {
  controller: AbortController
  promise: Promise<void>
  /** Why it was stopped from outside. */
  reason?: 'cancel' | 'quit'
}

export class ProjectMoves {
  private readonly file: string
  private readonly jobs = new Map<string, MoveRecord>()
  private readonly runs = new Map<string, Run>()
  /** Live progress, not persisted. */
  private readonly progress = new Map<string, ProjectMoveView['progress']>()
  private readonly working = new Map<string, MoveWorkingTask[]>()
  private readonly wakers = new Map<string, () => void>()
  /** The clone remote each project's last scan found (the probe asks the target about it). */
  private readonly remotes = new Map<string, string | null>()
  private readonly unsubscribe: (() => void)[] = []
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private lastEmit = 0
  private started = false

  constructor(private readonly deps: ProjectMovesDeps) {
    this.file = path.join(deps.configDir, 'moves.json')
    this.load()
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  /** Follows the hosts' progress and resumes the moves DevTool was running when it stopped. */
  start(): void {
    if (this.started) return
    this.started = true
    this.unsubscribe.push(this.deps.onProgress((from, event) => this.onHostProgress(from, event)))
    this.unsubscribe.push(this.deps.onServersChanged(() => this.onServersChanged()))
    for (const job of this.jobs.values()) {
      if (TERMINAL.has(job.state)) continue
      if (job.state !== 'paused') this.pause(job, 'DevTool restarted', true)
    }
    this.onServersChanged()
    this.expireDone()
    this.sweepTimer = setInterval(() => this.expireDone(), DONE_SWEEP_MS)
    this.sweepTimer.unref?.()
  }

  /** DevTool quits: every running move stops where it is and resumes on the next start. */
  async dispose(): Promise<void> {
    for (const stop of this.unsubscribe.splice(0)) stop()
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.sweepTimer = null
    const runs = [...this.runs.values()]
    for (const run of runs) {
      run.reason = 'quit'
      run.controller.abort()
    }
    await Promise.race([Promise.allSettled(runs.map(r => r.promise)), new Promise(resolve => setTimeout(resolve, 2000))])
    if (this.emitTimer) clearTimeout(this.emitTimer)
  }

  // ---- what the windows ask ------------------------------------------------------------------

  list(): ProjectMoveView[] {
    return [...this.jobs.values()].filter(j => !j.dismissed).sort((a, b) => a.startedAt - b.startedAt).map(j => this.view(j))
  }

  get(moveId: string): ProjectMoveView | null {
    const job = this.jobs.get(moveId)
    return job && !job.dismissed ? this.view(job) : null
  }

  private activeFor(projectId: string): MoveRecord | null {
    for (const job of this.jobs.values()) {
      if (job.projectId === projectId && !TERMINAL.has(job.state)) return job
    }
    return null
  }

  private hostName(endpoint: MoveEndpoint): string {
    try {
      return this.deps.endpoint(endpoint).name()
    } catch {
      return endpoint.kind === 'local' ? LOCAL_HOST_NAME : 'a removed server'
    }
  }

  private findProject(projectId: string): { project: Project; from: MoveEndpoint } {
    const found = this.deps.findProject(projectId)
    if (!found) throw new Error('That project is gone.')
    return found
  }

  /** Why the project can't move at all, or null. */
  private blocker(project: Project): string | null {
    if (this.activeFor(project.id)) return 'This project is already moving.'
    if (project.shellCommand) return 'A shell command project has no folder to move.'
    if (project.tunnel && !project.ssh) return 'A tunnel project can\'t move.'
    if (!project.ssh && !project.directory) return 'This project has no folder.'
    return null
  }

  /** Where the project can go: paired servers that serve moves and this Mac, minus where it is. */
  targets(projectId: string): ProjectMoveTargets {
    const { project, from } = this.findProject(projectId)
    const ssh = !!project.ssh && from.kind === 'local'
    const blocker = this.blocker(project)
    const targets: ProjectMoveTarget[] = []
    const source = ssh ? null : this.deps.endpoint(from)
    const secrets = (dest: MoveEndpointApi): Pick<ProjectMoveTarget, 'secrets'> =>
      (source ? { secrets: movesSecrets(source, dest) ? 'travel' : 'stay' } : {})
    if (!ssh && from.kind !== 'local') {
      targets.push({
        target: { kind: 'local' }, name: LOCAL_HOST_NAME, online: true, available: !blocker, ...(blocker ? { reason: blocker } : {}),
        ...secrets(this.deps.endpoint({ kind: 'local' }))
      })
    }
    for (const server of this.deps.servers()) {
      if (from.kind === 'server' && from.serverId === server.id) continue
      const endpoint = this.deps.endpoint({ kind: 'server', serverId: server.id })
      let reason: string | undefined
      if (blocker) reason = blocker
      else if (!server.online) reason = `${server.name} is offline.`
      else if (!ssh && !endpoint.canMove()) reason = `Update the server first: ${server.name} can't take moved projects yet.`
      targets.push({
        target: { kind: 'server', serverId: server.id }, name: server.name, online: server.online, available: !reason, ...(reason ? { reason } : {}),
        ...secrets(endpoint)
      })
    }
    return { projectId, from, fromName: this.hostName(from), ssh, ...(blocker ? { blocker } : {}), targets }
  }

  /** Checks an endpoint can take part now. */
  private ready(endpoint: MoveEndpointApi): void {
    if (!endpoint.online()) throw new Error(`${endpoint.name()} is offline. Wait until it is online, then try again.`)
    if (!endpoint.canMove()) throw new Error(`Update the server first: ${endpoint.name()} can't move projects yet.`)
  }

  /** The preview, from the project's host. */
  async scan(projectId: string, choices?: MoveChoices): Promise<MoveScan> {
    const { project, from } = this.findProject(projectId)
    if (project.ssh) throw new Error('An SSH project moves onto its machine\'s server as it is: there is nothing to scan.')
    const source = this.deps.endpoint(from)
    this.ready(source)
    const scan = await source.scan(projectId, choices)
    this.remotes.set(projectId, scan.cloneRemote?.url ?? null)
    return scan
  }

  /**
   * What the target says about the folder and whether it can clone the
   * project's remote (the one the last scan found; scanned now when there was none).
   */
  async probe(projectId: string, target: MoveEndpoint, targetPath: string): Promise<MoveProbe> {
    const { from } = this.findProject(projectId)
    if (sameEndpoint(from, target)) throw new Error('The project is there already.')
    const dest = this.deps.endpoint(target)
    this.ready(dest)
    if (!this.remotes.has(projectId)) await this.scan(projectId)
    return dest.probe(targetPath, this.remotes.get(projectId) ?? undefined)
  }

  /** A host's public SSH key ("Set up git access"). */
  publicKey(target: MoveEndpoint): Promise<MovePublicKey> {
    const host = this.deps.endpoint(target)
    this.ready(host)
    return host.publicKey()
  }

  /** Starts moving the project to `target`; answers the move's id at once. */
  async move(projectId: string, target: MoveEndpoint, options: ProjectMoveStartOptions = {}): Promise<string> {
    const { project, from } = this.findProject(projectId)
    const blocker = this.blocker(project)
    if (blocker) throw new Error(blocker)
    if (sameEndpoint(from, target)) throw new Error('The project is there already.')
    if (project.ssh) return this.startSsh(project, target)

    const source = this.deps.endpoint(from)
    const dest = this.deps.endpoint(target)
    this.ready(source)
    this.ready(dest)
    if (dest.hasProject(projectId)) throw new Error(`${dest.name()} already has this project.`)
    const targetPath = options.targetPath?.trim()
    if (!targetPath) throw new Error('Choose a folder for the project on the target.')
    const probe = await dest.probe(targetPath)
    if (probe.folderProblem) throw new Error(probe.folderProblem)

    const warnings: string[] = []
    const secrets = await source.secretCount(projectId)
    if (secrets > 0 && !movesSecrets(source, dest)) warnings.push(secretsStayWarning(secrets, source, dest))
    const now = this.now()
    const choices: MoveChoices = { ...(options.choices ?? {}), ...(options.fullBundle ? { fullBundle: true } : {}) }
    const job: MoveRecord = {
      moveId: newMoveId(now), projectId, projectName: project.name, from, to: target, targetPath, targetDir: probe.targetDir,
      source: project, choices,
      state: 'waiting', phase: 'waiting', forced: false, stopped: [], switched: {}, warnings, pending: [],
      startedAt: now, updatedAt: now
    }
    this.jobs.set(job.moveId, job)
    this.save()
    this.deps.log(`projectMoves start move=${job.moveId} project=${projectId} from=${this.hostName(from)} to=${dest.name()} dir=${targetPath}`)
    this.drive(job)
    return job.moveId
  }

  /** The SSH special case: an SSH project onto the server on its machine, metadata only (ProjectMover). */
  private startSsh(project: Project, target: MoveEndpoint): string {
    if (target.kind !== 'server') throw new Error('An SSH project can only move onto the DevTool server on its machine.')
    const sshMove = this.deps.sshMove
    if (!sshMove) throw new Error('Moving an SSH project is not available here.')
    const now = this.now()
    const job: MoveRecord = {
      moveId: newMoveId(now), projectId: project.id, projectName: project.name, from: { kind: 'local' }, to: target,
      targetPath: '', choices: {}, state: 'switching', phase: 'switching', forced: false, stopped: [], switched: {},
      warnings: [], pending: [], ssh: true, startedAt: now, updatedAt: now
    }
    this.jobs.set(job.moveId, job)
    this.emit()
    void sshMove(project.id, target.serverId).then(() => {
      this.set(job, { state: 'done' })
    }, (err: unknown) => {
      // ProjectMover took the project off the server again before it threw.
      this.set(job, { state: 'failed', error: { step: 'switching', message: errorText(err), rollback: 'done' } })
    })
    return job.moveId
  }

  /** Stop now: the source stops every tab at once instead of waiting for working agents. */
  stopNow(moveId: string): void {
    const job = this.job(moveId)
    if (job.phase !== 'waiting' || TERMINAL.has(job.state)) throw new Error('The project is not waiting for its tasks.')
    this.set(job, { forced: true })
    if (job.state !== 'waiting') return
    const source = this.deps.endpoint(job.from)
    // Joins the running wait and forces it; the wait's own call then answers.
    source.quiesce(job.projectId, job.moveId, true).catch((err: unknown) => this.deps.log(`projectMoves stopNow move=${moveId} error=${errorText(err)}`))
  }

  /** Resume a paused move. */
  resume(moveId: string): void {
    const job = this.job(moveId)
    if (job.state !== 'paused') throw new Error('The move is not paused.')
    const source = this.deps.endpoint(job.from)
    const dest = this.deps.endpoint(job.to)
    this.ready(source)
    this.ready(dest)
    this.drive(job)
  }

  /**
   * Cancel: the target's half-made copy goes, the source thaws (its tabs start
   * again when shown), staging goes. Refused once the switch has begun.
   */
  async cancel(moveId: string): Promise<void> {
    const job = this.job(moveId)
    if (TERMINAL.has(job.state)) throw new Error('The move is over.')
    if (job.ssh) throw new Error('This move can\'t be cancelled.')
    if (job.phase === 'switching') throw new Error('The project is switching over to its new host; it can\'t be cancelled now.')
    const run = this.runs.get(moveId)
    if (run) {
      run.reason = 'cancel'
      run.controller.abort()
    }
    this.deps.log(`projectMoves cancel move=${moveId} phase=${job.phase}`)
    const undo = await this.undo(job)
    if (run) await Promise.race([run.promise, new Promise(resolve => setTimeout(resolve, 10_000))])
    this.set(job, {
      state: 'cancelled',
      error: { step: job.phase, message: 'Cancelled', rollback: undo.rollback, ...(undo.error ? { rollbackError: undo.error } : {}) }
    })
  }

  /** Forget a move that ended. */
  dismiss(moveId: string): void {
    const job = this.job(moveId)
    if (!TERMINAL.has(job.state)) throw new Error('The move is still going.')
    this.forget(job)
  }

  /**
   * Done notices go by themselves: {@link DONE_NOTICE_MS} after the move
   * finished. Failed, cancelled and paused moves stay until the user acts.
   */
  expireDone(): void {
    const now = this.now()
    for (const job of [...this.jobs.values()]) {
      if (job.state !== 'done' || job.dismissed) continue
      if (now - (job.finishedAt ?? job.updatedAt) < DONE_NOTICE_MS) continue
      this.deps.log(`projectMoves expired move=${job.moveId}`)
      this.forget(job)
    }
  }

  private forget(job: MoveRecord): void {
    const moveId = job.moveId
    if (job.pending.length > 0) {
      job.dismissed = true
      this.save()
      this.emit()
      return
    }
    this.jobs.delete(moveId)
    this.progress.delete(moveId)
    this.working.delete(moveId)
    this.save()
    this.emit()
  }

  /** Every leftover folder on this Mac and the online servers that serve moves. */
  async leftovers(): Promise<MoveLeftoverEntry[]> {
    const hosts: MoveEndpoint[] = [{ kind: 'local' }, ...this.deps.servers().filter(s => s.online).map(s => ({ kind: 'server' as const, serverId: s.id }))]
    const lists = await Promise.all(hosts.map(async (host) => {
      const endpoint = this.deps.endpoint(host)
      if (!endpoint.online() || !endpoint.canMove()) return []
      try {
        return (await endpoint.leftovers()).map(l => ({ ...l, host, hostName: endpoint.name() }))
      } catch (err) {
        this.deps.log(`projectMoves leftovers host=${endpoint.name()} error=${errorText(err)}`)
        return []
      }
    }))
    return lists.flat().sort((a, b) => b.movedAt - a.movedAt)
  }

  async deleteLeftover(host: MoveEndpoint, id: string): Promise<void> {
    const endpoint = this.deps.endpoint(host)
    this.ready(endpoint)
    await endpoint.deleteLeftover(id)
    for (const job of this.jobs.values()) {
      if (job.leftover?.id !== id || !sameEndpoint(job.from, host)) continue
      this.set(job, { leftover: null })
      // Nothing left to offer (Delete old folder done, no Run install): the done notice goes.
      if (job.state === 'done' && !job.dismissed && !job.installCommand) this.forget(job)
    }
  }

  // ---- running a move -------------------------------------------------------------------------

  private job(moveId: string): MoveRecord {
    const job = this.jobs.get(moveId)
    if (!job || job.dismissed) throw new Error('There is no such move.')
    return job
  }

  private drive(job: MoveRecord): void {
    if (this.runs.has(job.moveId)) return
    const controller = new AbortController()
    const run: Run = { controller, promise: Promise.resolve() }
    this.runs.set(job.moveId, run)
    this.set(job, { state: job.phase, pausedReason: undefined, autoResume: undefined })
    run.promise = this.steps(job, controller.signal)
      .catch((err: unknown) => this.stepFailed(job, run, err))
      .finally(() => {
        if (this.runs.get(job.moveId) === run) this.runs.delete(job.moveId)
        this.wakers.delete(job.moveId)
      })
  }

  private advance(job: MoveRecord, phase: ProjectMovePhase): void {
    this.progress.delete(job.moveId)
    if (phase !== 'waiting') this.working.delete(job.moveId)
    this.set(job, { phase, state: phase })
  }

  private async steps(job: MoveRecord, signal: AbortSignal): Promise<void> {
    const source = this.deps.endpoint(job.from)
    const target = this.deps.endpoint(job.to)
    for (;;) {
      if (signal.aborted) return
      if (!source.online() || !target.online()) throw new LinkError(LinkErrorCode.ServerOffline, 'offline')
      switch (job.phase) {
        case 'waiting': {
          const { stopped } = await source.quiesce(job.projectId, job.moveId, job.forced)
          if (signal.aborted) return
          // Frozen now: what it has is what moves (a task added while it waited included).
          const now = this.deps.findProject(job.projectId)
          const snapshot = now && sameEndpoint(now.from, job.from) ? now.project : job.source
          this.set(job, { stopped: [...new Set([...job.stopped, ...stopped])], ...(snapshot ? { source: snapshot } : {}) })
          this.advance(job, 'packing')
          break
        }
        case 'packing': {
          // The secrets go sealed to the target's own key; the desktop only ever carries ciphertext.
          const key = movesSecrets(source, target) ? target.sealKey() : null
          const sealTo: MoveSealTo | undefined = key ? { x25519Pub: key } : undefined
          if (sealTo && source.hybridKey && target.hybridKey) {
            const kemPub = await target.hybridKey()
            if (typeof kemPub !== 'string' || !/^[A-Za-z0-9_-]{1579}$/.test(kemPub)) throw new Error('Invalid hybrid transfer key.')
            sealTo.kemPub = kemPub
          }
          const pack = await source.pack(job.moveId, job.projectId, job.choices, sealTo)
          if (signal.aborted) return
          this.set(job, { pack, fetched: false })
          this.advance(job, 'sending')
          break
        }
        case 'sending':
          await this.send(job, source, target, signal)
          if (signal.aborted) return
          this.advance(job, 'applying')
          break
        case 'applying':
          await this.waitApplied(job, target, signal)
          if (signal.aborted) return
          this.advance(job, 'switching')
          break
        case 'switching':
          await this.switchOver(job, source, target)
          return
      }
    }
  }

  /** Pull from a server source, push to a server target (a local end has the pack in place), each resumed and retried. */
  private async send(job: MoveRecord, source: MoveEndpointApi, target: MoveEndpointApi, signal: AbortSignal): Promise<void> {
    const pack = job.pack
    if (!pack) throw new MoveFailure('The pack is missing.')
    const legs = (job.from.kind === 'server' ? 1 : 0) + (job.to.kind === 'server' ? 1 : 0)
    const total = Math.max(1, legs) * pack.bytes
    const report = (done: number) => {
      this.progress.set(job.moveId, { unit: 'bytes', done, total })
      this.emit()
    }
    const leg = async (what: string, fn: () => Promise<void>) => {
      const tries = this.deps.transferTries ?? 3
      for (let attempt = 1; ; attempt++) {
        try {
          return await fn()
        } catch (err) {
          if (signal.aborted || isOfflineError(err) || !source.online() || !target.online()) throw err
          this.deps.log(`projectMoves ${what} move=${job.moveId} try=${attempt} error=${errorText(err)}`)
          if (attempt >= tries) throw new TransferBroke(`The transfer stopped: ${errorText(err)}`)
          await new Promise(resolve => setTimeout(resolve, 500 * attempt))
        }
      }
    }
    const pulled = job.from.kind === 'server' ? pack.bytes : 0
    if (!job.fetched) {
      await leg('pull', () => source.fetchPack(job.moveId, pack, (done) => report(job.from.kind === 'server' ? done : 0), signal))
      if (signal.aborted) return
      this.set(job, { fetched: true })
    }
    await leg('push', () => target.receivePack(job.moveId, pack, (done) => report(pulled + (job.to.kind === 'server' ? done : 0)), signal))
    report(total)
  }

  /** Waits for the target's apply job (it runs there without us) to be ready. */
  private async waitApplied(job: MoveRecord, target: MoveEndpointApi, signal: AbortSignal): Promise<void> {
    let state = await target.status(job.moveId)
    let asked = false
    for (;;) {
      if (signal.aborted) return
      if (!target.online()) throw new LinkError(LinkErrorCode.ServerOffline, `${target.name()} is offline`)
      if (state?.state === 'ready') return
      if (state?.state === 'failed') throw new MoveFailure(`${target.name()} could not set the project up: ${state.error?.message ?? 'unknown error'}`)
      if (state?.state === 'aborted') throw new MoveFailure(`${target.name()} cancelled the move.`)
      // Starts it, resumes it, or (running) only answers it.
      if (!state || !asked) {
        state = await target.apply(job.moveId, job.targetPath) ?? state
        asked = true
      }
      if (state) {
        const p = moveProgressOf(state)
        this.progress.set(job.moveId, { unit: 'steps', done: p.stepIndex, total: p.steps })
        this.emit()
        if (state.state !== 'applying') continue
      }
      await this.sleep(job.moveId, signal)
      if (signal.aborted) return
      state = await target.status(job.moveId)
    }
  }

  private sleep(moveId: string, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        if (this.wakers.get(moveId) === done) this.wakers.delete(moveId)
        resolve()
      }
      const timer = setTimeout(done, this.deps.pollMs ?? 2000)
      signal.addEventListener('abort', done, { once: true })
      this.wakers.set(moveId, done)
    })
  }

  /**
   * The switch. Until the source let go of the project, any failure removes the
   * target's copy (and thaws the source); after it, what is left only warns.
   */
  private async switchOver(job: MoveRecord, source: MoveEndpointApi, target: MoveEndpointApi): Promise<void> {
    let moved: Project | null = null
    if (!job.switched.source) {
      const result = await target.result(job.moveId)
      const { project, archive } = await this.acceptedResult(job, target, result)
      moved = project
      const tabIds = projectTabIds(project)
      const types = new Map(project.streams.flatMap(s => s.tasks.flatMap(t => t.panes.flatMap(p => p.tabs.map(tab => [tab.id, tab.type] as const)))))

      // 1. The target's copy, hidden while the source has it (again after a restart: a reservation lives in memory).
      // Marked first: a staging that failed halfway is undone all the same.
      this.set(job, { switched: { ...job.switched, staged: true } })
      await target.stageProject(project, archive)

      // 2. The windows drop the source's tabs; they mount again on the target.
      this.deps.tabsMoved({ tabIds, resume: job.stopped.filter(id => LAZY_AGENT_TABS.has(types.get(id) ?? '')) })
      for (const tabId of tabIds) this.deps.unpin(tabId)

      // 3. This desktop as the target: its copy joins the projects, hiding the server's.
      if (!job.switched.revealed && job.to.kind === 'local') {
        await target.revealProject(project)
        this.set(job, { switched: { ...job.switched, revealed: true } })
      }

      // 4. The source lets go: the project leaves its list (its folder stays, a leftover).
      const leftover = await source.finishSource(job.moveId, job.projectId, target.name())
      this.set(job, { leftover, switched: { ...job.switched, source: true } })
      this.adoptNotes(job, result.notes)
      this.deps.log(`projectMoves switched move=${job.moveId} project=${job.projectId} tabs=${tabIds.length} leftover=${leftover?.dir ?? 'none'}`)
    }

    // From here on nothing rolls back.
    target.settleProject(job.projectId)
    const warnings = [...job.warnings]
    for (const [what, step] of [
      ['target staging', () => target.cleanup(job.moveId)],
      ['desktop staging', async () => this.removeDesktopStaging(job)]
    ] as const) {
      try {
        await step()
      } catch (err) {
        this.deps.log(`projectMoves cleanup ${what} move=${job.moveId} error=${errorText(err)}`)
      }
    }
    const install = await this.startInstall(job, target, moved ?? this.deps.findProject(job.projectId)?.project ?? null)
    if (install) warnings.push(install)
    this.progress.delete(job.moveId)
    this.working.delete(job.moveId)
    this.set(job, { state: 'done', warnings })
    this.deps.log(`projectMoves done move=${job.moveId} project=${job.projectId}`)
  }

  /**
   * What the desktop takes of the target's result. Its record must keep the
   * project's ids. Onto this desktop from a server, the record is this
   * desktop's own copy from before the move, re-rooted at the folder the target
   * reported (checked to lie inside the one the user chose), and the archive
   * loses what is malformed. A failure throws: the move rolls back.
   */
  private async acceptedResult(job: MoveRecord, target: MoveEndpointApi, result: NonNullable<MoveJob['result']>): Promise<{ project: Project; archive: ProjectArchive }> {
    const snapshot = job.source
    if (!snapshot) throw new MoveFailure('This move has no record of the project from when it began. Cancel it and move the project again.')
    const problem = movedIdsProblem(result.project, projectIdsOf(snapshot))
    if (problem) throw new MoveFailure(problem)
    let record = result.project
    let archive = result.archive
    if (job.to.kind === 'local') {
      if (job.from.kind === 'server') {
        const status = await target.status(job.moveId)
        if (!job.targetDir || !status || path.resolve(status.targetDir) !== path.resolve(job.targetDir)) {
          throw new MoveFailure('The project was not set up in the folder you chose.')
        }
        if (!snapshot.directory) throw new MoveFailure('The project has no folder.')
        record = localRecordFromSnapshot(snapshot, checkedPathMaps(status.paths, snapshot.directory, job.targetDir), job.targetDir)
      }
      const clean = sanitizedArchive(result.archive, record)
      archive = clean.archive
      if (clean.dropped > 0) {
        this.deps.log(`projectMoves archive move=${job.moveId} dropped=${clean.dropped}`)
        this.set(job, { warnings: [...job.warnings, `${clean.dropped} damaged ${clean.dropped === 1 ? 'entry' : 'entries'} of the project's Done list were left out.`] })
      }
    }
    return { project: movedProjectRecord(record, target.name(), this.now()), archive }
  }

  private adoptNotes(job: MoveRecord, notes: unknown): void {
    if (notes === undefined) return
    try {
      this.deps.adoptNotes(job.projectId, notes)
    } catch (err) {
      this.deps.log(`projectMoves notes move=${job.moveId} error=${errorText(err)}`)
    }
  }

  /** The project's named command `install`, started on the target in the main stream's run dock. A warning when it can't. */
  private async startInstall(job: MoveRecord, target: MoveEndpointApi, project: Project | null): Promise<string | null> {
    const main = project?.streams.find(s => s.isMain) ?? project?.streams[0]
    if (!project || !main) return null
    const install = streamRunCommands(project, main).find(c => c.name.trim().toLowerCase() === 'install')
    if (!install) return null
    if (job.to.kind === 'local') {
      // Never on its own on this Mac: the done notice offers it, with the command shown.
      this.set(job, { installCommand: { streamId: main.id, commandId: install.id, name: install.name, command: install.command } })
      return null
    }
    try {
      await target.runCommand(project.id, main.id, install.id)
      this.deps.log(`projectMoves install move=${job.moveId} command=${install.id}`)
      return null
    } catch (err) {
      return `The install command didn't start on ${target.name()}: ${errorText(err)}`
    }
  }

  private removeDesktopStaging(job: MoveRecord): void {
    if (!isMoveId(job.moveId)) return
    fs.rmSync(moveStagingDir(this.deps.configDir, job.moveId), { recursive: true, force: true })
  }

  /** A step threw: pause (a host is away, the transfer broke), or fail and roll back. */
  private async stepFailed(job: MoveRecord, run: Run, err: unknown): Promise<void> {
    if (run.reason === 'cancel') return
    if (run.reason === 'quit') {
      this.pause(job, 'DevTool quit', true)
      return
    }
    const source = this.deps.endpoint(job.from)
    const target = this.deps.endpoint(job.to)
    const away = [source, target].find(e => !e.online())
    if (away || isOfflineError(err)) {
      this.pause(job, `${(away ?? target).name()} went offline`, true)
      return
    }
    if (err instanceof TransferBroke) {
      this.pause(job, err.message, false)
      return
    }
    if (job.switched.source) {
      // The project lives on the target now: only the tidying up failed.
      this.deps.log(`projectMoves afterSwitch move=${job.moveId} error=${errorText(err)}`)
      this.set(job, { state: 'done', warnings: [...job.warnings, `After the move: ${errorText(err)}`] })
      return
    }
    this.deps.log(`projectMoves failed move=${job.moveId} step=${job.phase} error=${errorText(err)}`)
    const undo = await this.undo(job)
    this.set(job, {
      state: 'failed',
      error: { step: job.phase, message: errorText(err), rollback: undo.rollback, ...(undo.error ? { rollbackError: undo.error } : {}) }
    })
  }

  private pause(job: MoveRecord, reason: string, autoResume: boolean): void {
    this.deps.log(`projectMoves paused move=${job.moveId} phase=${job.phase} reason=${reason}`)
    this.set(job, { state: 'paused', pausedReason: reason, autoResume })
  }

  /**
   * Undoes what the move made, newest first: the target's copy (records, then
   * folder and sessions, then staging), then the source's freeze and staging.
   * A host that is offline gets its steps when it is back.
   */
  private async undo(job: MoveRecord): Promise<{ rollback: MoveRollback; error?: string }> {
    const ops: PendingUndo[] = []
    if (job.switched.staged || job.switched.revealed) ops.push({ endpoint: job.to, op: 'unstage' })
    if (job.phase === 'sending' || job.phase === 'applying' || job.phase === 'switching') {
      ops.push({ endpoint: job.to, op: 'abort' }, { endpoint: job.to, op: 'cleanup' })
    }
    ops.push({ endpoint: job.from, op: 'release' })
    const errors: string[] = []
    const pending: PendingUndo[] = []
    for (const op of ops) {
      const endpoint = this.deps.endpoint(op.endpoint)
      if (!endpoint.online()) {
        pending.push(op)
        continue
      }
      try {
        await this.runUndo(job, op)
      } catch (err) {
        if (isOfflineError(err)) pending.push(op)
        else errors.push(`${endpoint.name()}: ${errorText(err)}`)
      }
    }
    try {
      this.removeDesktopStaging(job)
    } catch (err) {
      errors.push(`${LOCAL_HOST_NAME}: ${errorText(err)}`)
    }
    this.set(job, { pending: [...job.pending, ...pending], switched: {} })
    if (errors.length > 0) return { rollback: 'failed', error: errors.join('; ') }
    if (pending.length > 0) return { rollback: 'pending' }
    return { rollback: 'done' }
  }

  private async runUndo(job: MoveRecord, op: PendingUndo): Promise<void> {
    const endpoint = this.deps.endpoint(op.endpoint)
    switch (op.op) {
      case 'unstage': return endpoint.unstageProject(job.projectId)
      case 'abort': return endpoint.abort(job.moveId)
      case 'cleanup': return endpoint.cleanup(job.moveId)
      case 'release': return endpoint.release(job.projectId, job.moveId)
    }
  }

  /** Undo steps that waited for their host. */
  private async flushPending(job: MoveRecord): Promise<void> {
    const left: PendingUndo[] = []
    let changed = false
    for (const op of job.pending) {
      const endpoint = this.deps.endpoint(op.endpoint)
      if (!endpoint.online()) {
        left.push(op)
        continue
      }
      changed = true
      try {
        await this.runUndo(job, op)
      } catch (err) {
        if (isOfflineError(err)) left.push(op)
        else this.deps.log(`projectMoves pendingUndo move=${job.moveId} op=${op.op} error=${errorText(err)}`)
      }
    }
    if (!changed) return
    job.pending = left
    if (left.length === 0 && job.error?.rollback === 'pending') job.error = { ...job.error, rollback: 'done' }
    if (left.length === 0 && job.dismissed) {
      this.jobs.delete(job.moveId)
      this.save()
      this.emit()
      return
    }
    this.set(job, {})
  }

  private onServersChanged(): void {
    if (!this.started) return
    for (const job of [...this.jobs.values()]) {
      if (job.pending.length > 0) void this.flushPending(job)
      if (job.state !== 'paused' || !job.autoResume || this.runs.has(job.moveId)) continue
      const source = this.deps.endpoint(job.from)
      const target = this.deps.endpoint(job.to)
      if (!source.online() || !target.online() || !source.canMove() || !target.canMove()) continue
      this.deps.log(`projectMoves resume move=${job.moveId} phase=${job.phase}`)
      this.drive(job)
    }
  }

  private onHostProgress(from: MoveEndpoint, event: MoveHostProgress): void {
    const job = this.jobs.get(event.moveId)
    if (!job || TERMINAL.has(job.state)) return
    const fromSource = sameEndpoint(from, job.from)
    const fromTarget = sameEndpoint(from, job.to)
    if (fromSource && event.phase === 'waiting') {
      this.working.set(job.moveId, event.working ?? [])
      this.emit()
    } else if (fromSource && (event.phase === 'stopping' || event.phase === 'stopped')) {
      this.working.set(job.moveId, [])
      this.emit()
    } else if (fromTarget && job.phase === 'applying' && event.phase === 'applying' && typeof event.done === 'number' && typeof event.total === 'number') {
      this.progress.set(job.moveId, { unit: 'steps', done: event.done, total: event.total })
      this.emit()
    }
    if (fromTarget && (event.phase === 'ready' || event.phase === 'failed' || event.phase === 'aborted')) this.wakers.get(job.moveId)?.()
  }

  // ---- state ------------------------------------------------------------------------------------

  private set(job: MoveRecord, patch: Partial<MoveRecord>): void {
    if (patch.state === 'done' && job.state !== 'done') patch = { ...patch, finishedAt: this.now() }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete (job as unknown as Record<string, unknown>)[key]
      else (job as unknown as Record<string, unknown>)[key] = value
    }
    job.updatedAt = this.now()
    if (!job.ssh) this.save()
    this.emit()
  }

  private view(job: MoveRecord): ProjectMoveView {
    return {
      moveId: job.moveId,
      projectId: job.projectId,
      projectName: job.projectName,
      from: job.from,
      to: job.to,
      fromName: this.hostName(job.from),
      toName: this.hostName(job.to),
      state: job.state,
      phase: job.phase,
      targetPath: job.targetPath,
      progress: job.state === 'sending' || job.state === 'applying' ? this.progress.get(job.moveId) ?? null : null,
      working: job.state === 'waiting' ? this.working.get(job.moveId) ?? [] : [],
      forced: job.forced,
      ...(job.pausedReason ? { pausedReason: job.pausedReason } : {}),
      ...(job.error ? { error: job.error } : {}),
      warnings: job.warnings,
      ...(job.leftover !== undefined ? { leftover: job.leftover } : {}),
      ...(job.ssh ? { ssh: true } : {}),
      ...(job.installCommand ? { installCommand: job.installCommand } : {}),
      startedAt: job.startedAt,
      updatedAt: job.updatedAt
    }
  }

  /** Tells the windows, at most every 250 ms (byte progress comes often). */
  private emit(): void {
    if (this.emitTimer) return
    const wait = Math.max(0, 250 - (Date.now() - this.lastEmit))
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.lastEmit = Date.now()
      try {
        this.deps.changed(this.list())
      } catch (err) {
        this.deps.log(`projectMoves changed error=${errorText(err)}`)
      }
    }, wait)
  }

  private load(): void {
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.deps.log(`projectMoves unreadable ${this.file} error=${errorText(err)}`)
      return
    }
    const file = raw as Partial<MovesFile> | null
    if (!file || file.version !== 1 || !Array.isArray(file.jobs)) return
    for (const job of file.jobs) {
      if (!job || typeof job.moveId !== 'string' || !isMoveId(job.moveId) || typeof job.projectId !== 'string') continue
      if (!PROJECT_MOVE_PHASES.includes(job.phase)) continue
      this.jobs.set(job.moveId, {
        ...job,
        stopped: Array.isArray(job.stopped) ? job.stopped : [],
        switched: job.switched ?? {},
        warnings: Array.isArray(job.warnings) ? job.warnings : [],
        pending: Array.isArray(job.pending) ? job.pending : []
      })
    }
  }

  private save(): void {
    const file: MovesFile = { version: 1, jobs: [...this.jobs.values()].filter(j => !j.ssh) }
    try {
      fs.mkdirSync(this.deps.configDir, { recursive: true })
      atomicWriteFileSync(this.file, JSON.stringify(file, null, 2), 0o600)
    } catch (err) {
      this.deps.log(`projectMoves save error=${errorText(err)}`)
    }
  }
}
