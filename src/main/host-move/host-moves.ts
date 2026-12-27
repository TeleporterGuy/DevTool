import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { AgentClisReport } from '../../shared/agent-clis'
import type { ProjectArchive } from '../../shared/archive'
import {
  moveProgressOf, resolveMoveTarget,
  type MoveChoices, type MoveHostProgress, type MoveJob, type MoveLeftover, type MoveProbe, type MovePublicKey, type MoveResultPart,
  type MoveScan, type MoveSealTo, type MoveStagedBytes
} from '../../shared/host-move'
import type { Project, ProjectsData, TabStatusValue } from '../../shared/types'
import { abortMove, applyMove, readMoveJob } from './apply'
import { MoveGit, type MoveHostEnv } from './git'
import { deleteLeftover, listLeftovers, recordLeftover } from './leftovers'
import { isInsideDir } from './manifest-check'
import { isMoveId, movePackFile, moveStagingDir, packMove } from './pack'
import { MOVE_FROZEN_REASON, MoveFreezes, QuiesceRun, type QuiesceResult } from './quiesce'
import { inspectMove } from './scan'
import { sealRecipient, type MoveSecretsHost } from './secrets'
import { moveStagedBytes } from '../host/link/move-streams'

/**
 * One host's part in moving projects between hosts (plan 2026-11-26): the
 * calls `src/main/ipc/host-move.ts` serves. A DevTool server runs it for the
 * desktop that orchestrates the move; a desktop runs it for its own (local)
 * projects. Electron-free.
 *
 * Source side: scan, quiesce (freeze + wait + stop), pack, finish (forget the
 * project, keep its folder, list it as a leftover). Target side: probe, the
 * apply job in the background (resumed after a restart), status, abort, cleanup.
 */

export interface HostMovesDeps {
  configDir: string
  isServer: boolean
  /** Where git and the agents' sessions live (the user's home and login env). */
  moveHost(): MoveHostEnv
  peek(): ProjectsData
  commit(data: ProjectsData): void
  archive(projectId: string): ProjectArchive
  /** The project's notes on this host, or undefined. */
  notes(projectId: string): unknown
  /** Drops the project's notes on this host. */
  forgetNotes(projectId: string): void
  statusOf(tabId: string): TabStatusValue
  /** Every tab status change. */
  subscribeStatus(listener: () => void): () => void
  liveTabs(tabIds: readonly string[]): string[]
  /** Stops the project's tabs: processes end, scrollback stays (Cancel restarts them lazily). */
  stopTabs(project: Project): Promise<void>
  /** Ends the project's tabs for good: processes, scrollback, activity, injected hooks. */
  endTabs(project: Project): Promise<void>
  agentClis(): Promise<AgentClisReport>
  /** `move-progress` to every client. */
  progress(event: MoveHostProgress): void
  log(message: string): void
  /** The project secrets and identity of this host: moves seal them to the target and take them in (`move.secrets`). */
  secrets?: MoveSecretsHost
  /** `git ls-remote` gets this long (default 20 s). */
  probeTimeoutMs?: number
}

interface ApplyRun {
  promise: Promise<void>
  aborting: boolean
  error?: string
}

const PROBE_TIMEOUT_MS = 20_000

/** `<staging>/secrets-sealed.json`: the pack carries the project's secrets, so the source drops its own once the move is through. */
const SECRETS_SEALED_FILE = 'secrets-sealed.json'

/** `move-result` slices: at most this many characters (a link message holds 4 MiB, JSON escapes can grow a character to 6 bytes). */
export const MOVE_RESULT_PART_CHARS = 512 * 1024

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function checkMoveId(moveId: string): void {
  if (!isMoveId(moveId)) throw new Error('Bad move id.')
}

/** The nearest folder that exists at or above `p`. */
function existingAncestor(p: string): string {
  let dir = p
  for (;;) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir
    } catch {
      // not there
    }
    const up = path.dirname(dir)
    if (up === dir) return dir
    dir = up
  }
}

/** A remote URL the probe hands to git: what the manifest check accepts. */
export function isProbeUrl(url: string): boolean {
  return url.length > 0 && url.length <= 2000 && !url.startsWith('-') && !/[\0\n\r]/.test(url) && !/^ext::/i.test(url)
}

/** The project gone from this host's projects: the list, its order and its pins. */
export function withoutProject(data: ProjectsData, projectId: string): ProjectsData {
  return {
    ...data,
    projects: data.projects.filter(p => p.id !== projectId),
    projectOrder: data.projectOrder.filter(id => id !== projectId),
    pinnedItems: data.pinnedItems.filter(item => item.projectId !== projectId)
  }
}

export class HostMoves {
  readonly freezes: MoveFreezes
  private readonly quiescing = new Map<string, { moveId: string; run: QuiesceRun }>()
  private readonly packing = new Set<string>()
  private readonly applying = new Map<string, ApplyRun>()

  constructor(private readonly deps: HostMovesDeps) {
    this.freezes = new MoveFreezes(deps.configDir)
  }

  // ---- the freeze ------------------------------------------------------------------------

  /** Why nothing new may start in the project now (it is moving), or null. */
  frozenReason(projectId: string): string | null {
    return this.freezes.isFrozen(projectId) ? MOVE_FROZEN_REASON : null
  }

  /**
   * A window may not start the tab's process again while its project moves (a
   * running one may still be watched), nor, with `always`, give it new work.
   * Null when it may.
   */
  tabStartRefusal(tabId: string, always = false): string | null {
    const frozen = this.freezes.list()
    if (frozen.length === 0) return null
    const ids = new Set(frozen.map(f => f.projectId))
    for (const project of this.deps.peek().projects) {
      if (!ids.has(project.id)) continue
      const owns = project.streams.some(s => s.tasks.some(t => t.panes.some(p => p.tabs.some(tab => tab.id === tabId))))
      if (owns && (always || this.deps.liveTabs([tabId]).length === 0)) return MOVE_FROZEN_REASON
    }
    return null
  }

  private project(projectId: string): Project {
    const project = this.deps.peek().projects.find(p => p.id === projectId)
    if (!project) throw new Error('That project is gone.')
    return project
  }

  private emit(event: MoveHostProgress): void {
    try {
      this.deps.progress(event)
    } catch (err) {
      this.deps.log(`move progress error=${errorText(err)}`)
    }
  }

  // ---- source ------------------------------------------------------------------------------

  async scan(projectId: string, choices?: MoveChoices): Promise<MoveScan> {
    const project = this.project(projectId)
    const { scan } = await inspectMove(project, this.deps.archive(projectId), this.deps.moveHost(), choices ?? null)
    const secretCount = this.deps.secrets?.names(projectId).length ?? 0
    return { ...scan, repos: scan.repos.map(({ items: _items, ...repo }) => repo), ...(secretCount > 0 ? { secretCount } : {}) }
  }

  /**
   * Freezes the project for `moveId`, waits until none of its tasks is working
   * (`force`: at once) and stops every tab. A second call for the same move
   * joins the first (and forces it when asked).
   */
  quiesce(projectId: string, moveId: string, force = false): Promise<QuiesceResult> {
    checkMoveId(moveId)
    const project = this.project(projectId)
    if (project.ssh || project.host) throw new Error('Only a project on this host can move this way.')
    this.freezes.freeze(projectId, moveId)
    const running = this.quiescing.get(projectId)
    if (running) {
      if (running.moveId !== moveId) throw new Error('This project is already moving.')
      if (force) running.run.force()
      return running.run.promise
    }
    this.deps.log(`move quiesce project=${projectId} move=${moveId} force=${force}`)
    const run = new QuiesceRun({
      project: () => this.deps.peek().projects.find(p => p.id === projectId) ?? null,
      statusOf: (tabId) => this.deps.statusOf(tabId),
      subscribe: (listener) => this.deps.subscribeStatus(listener),
      liveTabs: (tabIds) => this.deps.liveTabs(tabIds),
      stopTabs: (p) => this.deps.stopTabs(p),
      onWaiting: (working) => this.emit({
        moveId, projectId, phase: 'waiting', working,
        message: `Waiting for ${working.length} ${working.length === 1 ? 'task' : 'tasks'}`
      }),
      onStopping: () => this.emit({ moveId, projectId, phase: 'stopping' })
    }, force)
    this.quiescing.set(projectId, { moveId, run })
    const forget = () => {
      if (this.quiescing.get(projectId)?.run === run) this.quiescing.delete(projectId)
    }
    return run.promise.then(result => {
      forget()
      this.emit({ moveId, projectId, phase: 'stopped', done: result.stopped.length, total: result.stopped.length })
      this.deps.log(`move quiesced project=${projectId} move=${moveId} stopped=${result.stopped.length}`)
      return result
    }, (err: unknown) => {
      forget()
      throw err
    })
  }

  /**
   * Cancels the source side of `moveId`: a wait gives up, the freeze goes, the
   * staged pack goes. Nothing is restarted: the tabs start when a window shows
   * them. True when the project was frozen for this move.
   */
  release(projectId: string, moveId: string): { released: boolean } {
    checkMoveId(moveId)
    const running = this.quiescing.get(projectId)
    if (running?.moveId === moveId) running.run.cancel()
    const released = this.freezes.release(projectId, moveId)
    if (!this.applying.has(moveId) && !readMoveJob(this.deps.configDir, moveId)) {
      fs.rmSync(moveStagingDir(this.deps.configDir, moveId), { recursive: true, force: true })
    }
    this.deps.log(`move release project=${projectId} move=${moveId} released=${released}`)
    return { released }
  }

  /**
   * Writes the pack; the project must be quiesced for this move. With `sealTo`
   * (the target's X25519 key, from the desktop), the project's secrets go in
   * sealed to it, and this host drops them once the move is through.
   */
  async pack(moveId: string, projectId: string, choices: MoveChoices, sealTo?: MoveSealTo): Promise<{ bytes: number; sha256: string; secrets?: number }> {
    checkMoveId(moveId)
    const project = this.project(projectId)
    if (this.freezes.moveOf(projectId) !== moveId) throw new Error('Stop the project for this move (move-quiesce) before packing it.')
    if (this.quiescing.has(projectId)) throw new Error('The project\'s tabs are still stopping.')
    if (this.packing.has(moveId)) throw new Error('This move is already being packed.')
    this.packing.add(moveId)
    try {
      this.emit({ moveId, projectId, phase: 'packing' })
      const notes = this.deps.notes(projectId)
      const recipient = sealTo ? sealRecipient(sealTo.x25519Pub) : null
      const list = recipient && this.deps.secrets ? this.deps.secrets.exportProject(projectId) : []
      const marker = path.join(moveStagingDir(this.deps.configDir, moveId), SECRETS_SEALED_FILE)
      fs.rmSync(marker, { force: true })
      const result = await packMove({
        moveId, configDir: this.deps.configDir, project, archive: this.deps.archive(projectId),
        ...(notes !== undefined ? { notes } : {}), choices, host: this.deps.moveHost(),
        ...(recipient && list.length > 0 ? { secrets: { list, recipient, kemPub: sealTo?.kemPub } } : {})
      })
      if (result.manifest.secrets) fs.writeFileSync(marker, JSON.stringify({ count: result.manifest.secrets.count }), { mode: 0o600 })
      this.deps.log(`move packed project=${projectId} move=${moveId} bytes=${result.bytes} secrets=${result.manifest.secrets?.count ?? 0}`)
      return { bytes: result.bytes, sha256: result.sha256, ...(result.manifest.secrets ? { secrets: result.manifest.secrets.count } : {}) }
    } finally {
      this.packing.delete(moveId)
    }
  }

  /**
   * After the switch: the project leaves this host's projects (its archive, its
   * notes on a server, its tabs' scrollback go with it) while its folder and
   * worktrees stay on disk, listed as a leftover. The staged pack goes. Calling
   * it again after it worked answers the same leftover.
   */
  async finishSource(moveId: string, projectId: string, movedTo: string): Promise<{ leftover: MoveLeftover | null }> {
    checkMoveId(moveId)
    const project = this.deps.peek().projects.find(p => p.id === projectId)
    if (!project) {
      this.dropSealedSecrets(moveId, projectId)
      this.freezes.release(projectId)
      fs.rmSync(moveStagingDir(this.deps.configDir, moveId), { recursive: true, force: true })
      return { leftover: listLeftovers(this.deps.configDir).find(l => l.projectId === projectId) ?? null }
    }
    const frozenFor = this.freezes.moveOf(projectId)
    if (frozenFor !== moveId) throw new Error('This project is not moving with this move.')
    if (project.ssh || project.host || !project.directory) throw new Error('Only a project on this host can move this way.')

    const dir = path.resolve(project.directory)
    const worktrees = await this.outsideWorktrees(dir)
    try {
      await this.deps.endTabs(project)
    } catch (err) {
      this.deps.log(`move finishSource endTabs project=${projectId} error=${errorText(err)}`)
    }
    // Listed before the project goes: a crash in between still shows the folder.
    const leftover = recordLeftover(this.deps.configDir, {
      projectId, projectName: project.name, dir, worktrees, movedTo, movedAt: Date.now()
    })
    // No folder is deleted here: forgetting a project removes its archive, never its files.
    // A desktop keeps the project's place in its order and pins: the copy on the
    // target is one of its servers' (or the order drops the id when it is not).
    const data = this.deps.peek()
    this.deps.commit(this.deps.isServer ? withoutProject(data, projectId) : { ...data, projects: data.projects.filter(p => p.id !== projectId) })
    // A desktop's notes follow the project's id wherever it lives; a server's are its own.
    if (this.deps.isServer) this.deps.forgetNotes(projectId)
    // The target has the secrets now (they were sealed to it): this host's copy goes.
    this.dropSealedSecrets(moveId, projectId)
    this.freezes.release(projectId)
    fs.rmSync(moveStagingDir(this.deps.configDir, moveId), { recursive: true, force: true })
    this.deps.log(`move finishSource project=${projectId} move=${moveId} leftover=${leftover.id} dir=${dir}`)
    return { leftover }
  }

  /** After the switch: the project's secrets go from here when this move's pack carried them sealed. */
  private dropSealedSecrets(moveId: string, projectId: string): void {
    if (!this.deps.secrets || !fs.existsSync(path.join(moveStagingDir(this.deps.configDir, moveId), SECRETS_SEALED_FILE))) return
    try {
      this.deps.secrets.deleteProject(projectId)
      this.deps.log(`move finishSource secrets dropped project=${projectId} move=${moveId}`)
    } catch (err) {
      this.deps.log(`move finishSource secrets project=${projectId} error=${errorText(err)}`)
    }
  }

  /** The project's git worktrees that live outside its folder (they stay with it as a leftover). */
  private async outsideWorktrees(dir: string): Promise<string[]> {
    if (!fs.existsSync(dir)) return []
    const list = await new MoveGit(this.deps.moveHost()).maybe(['worktree', 'list', '--porcelain'], dir)
    const out: string[] = []
    for (const line of (list ?? '').split('\n')) {
      if (!line.startsWith('worktree ')) continue
      const wt = path.resolve(line.slice('worktree '.length))
      if (!isInsideDir(wt, dir) && !isInsideDir(wt, fs.realpathSync.native(dir))) out.push(wt)
    }
    return out
  }

  leftovers(): MoveLeftover[] {
    return listLeftovers(this.deps.configDir)
  }

  async deleteLeftover(id: string): Promise<void> {
    const used = this.deps.peek().projects.filter(p => !p.ssh && !p.host && p.directory).map(p => path.resolve(p.directory))
    await deleteLeftover(this.deps.configDir, id, {
      host: this.deps.moveHost(),
      inUse: (dir) => used.some(u => isInsideDir(u, dir) || isInsideDir(dir, u))
    })
  }

  // ---- target ------------------------------------------------------------------------------

  async probe(targetPath: string, remoteUrl?: string): Promise<MoveProbe> {
    const host = this.deps.moveHost()
    const target = resolveMoveTarget(targetPath, host.homeDir)
    if (!path.isAbsolute(target)) throw new Error('The target folder must be an absolute path or start with ~/.')
    // `~/x` is joined with a slash; the project records this path, so spell it this host's way.
    const targetDir = path.resolve(target)
    const probe: MoveProbe = {
      homeDir: host.homeDir, targetDir, folderExists: false, folderFree: false,
      remoteReachable: null, freeBytes: null, agents: {}
    }

    let stat: fs.Stats | null
    try {
      stat = fs.statSync(targetDir)
    } catch {
      stat = null
    }
    probe.folderExists = stat !== null
    const base = existingAncestor(targetDir)
    if (stat && !stat.isDirectory()) probe.folderProblem = `${targetDir} is a file.`
    else if (stat && fs.readdirSync(targetDir).length > 0) probe.folderProblem = `${targetDir} is not empty. Choose another folder.`
    else if (targetDir === path.resolve(host.homeDir) || targetDir === path.parse(targetDir).root) probe.folderProblem = 'Choose a folder of its own.'
    else {
      try {
        fs.accessSync(base, fs.constants.W_OK)
      } catch {
        probe.folderProblem = `This host can't write to ${base}.`
      }
    }
    probe.folderFree = !probe.folderProblem
    try {
      const fsStat = fs.statfsSync(base)
      probe.freeBytes = Number(fsStat.bavail) * Number(fsStat.bsize)
    } catch {
      probe.freeBytes = null
    }

    if (remoteUrl) {
      if (!isProbeUrl(remoteUrl)) throw new Error('That is not a remote URL.')
      const env: NodeJS.ProcessEnv = { ...host.env }
      // No terminal to ask on: fail instead of waiting for a password or a host key answer.
      if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10'
      const git = new MoveGit({ ...host, env }, ['-c', 'protocol.ext.allow=never'])
      const result = await git.run(['ls-remote', '--heads', '--', remoteUrl], base, this.deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS)
      probe.remoteReachable = result.code === 0
      if (result.code !== 0) {
        probe.remoteError = result.failure === 'timeout'
          ? 'The remote did not answer in time.'
          : (result.stderr.trim().split('\n').slice(-3).join('\n') || 'git ls-remote failed.')
      }
    }

    try {
      const report = await this.deps.agentClis()
      probe.agents = { claude: report.clis.claude.found, codex: report.clis.codex.found, pi: report.clis.pi.found }
    } catch (err) {
      this.deps.log(`move probe agents error=${errorText(err)}`)
    }
    return probe
  }

  stagedBytes(moveId: string): MoveStagedBytes {
    checkMoveId(moveId)
    return moveStagedBytes(this.deps.configDir, moveId)
  }

  /**
   * Starts the apply job for `moveId` in the background, or resumes it, and
   * answers at once with the job as it stands (null before its first save).
   * Follow it with {@link status} and `move-progress`.
   */
  apply(moveId: string, targetPath: string): MoveJob | null {
    checkMoveId(moveId)
    const host = this.deps.moveHost()
    const targetDir = path.resolve(resolveMoveTarget(targetPath, host.homeDir))
    const job = readMoveJob(this.deps.configDir, moveId)
    if (job && job.targetDir !== targetDir) throw new Error(`This move is already going to ${job.targetDir}.`)
    if (job?.state === 'aborted') throw new Error('This move was cancelled.')
    if (this.applying.has(moveId) || job?.state === 'ready') return job
    if (!job) {
      if (!fs.existsSync(movePackFile(this.deps.configDir, moveId))) throw new Error('The pack has not arrived here yet.')
      if (fs.existsSync(targetDir) && (!fs.statSync(targetDir).isDirectory() || fs.readdirSync(targetDir).length > 0)) {
        throw new Error(`${targetDir} is not empty. Choose another folder.`)
      }
    }
    this.startApply(moveId, targetDir)
    return readMoveJob(this.deps.configDir, moveId)
  }

  private startApply(moveId: string, targetDir: string): void {
    const run: ApplyRun = { aborting: false, promise: Promise.resolve() }
    this.applying.set(moveId, run)
    this.deps.log(`move apply start move=${moveId} dir=${targetDir}`)
    run.promise = applyMove({
      moveId, configDir: this.deps.configDir, targetDir, host: this.deps.moveHost(),
      ...(this.deps.secrets ? { secrets: this.deps.secrets } : {}),
      onProgress: (job) => this.emitJob(job),
      beforeStep: () => {
        if (run.aborting) throw new Error('The move was cancelled.')
      }
    }).then(job => {
      this.deps.log(`move apply end move=${moveId} state=${job.state}${job.error ? ` step=${job.error.step} error=${job.error.message}` : ''}`)
    }, (err: unknown) => {
      run.error = errorText(err)
      this.deps.log(`move apply error move=${moveId} error=${run.error}`)
      this.emit({ moveId, phase: 'failed', message: run.error })
    }).finally(() => {
      if (this.applying.get(moveId) === run) this.applying.delete(moveId)
    })
  }

  private emitJob(job: MoveJob): void {
    const progress = moveProgressOf(job)
    const phase = job.state === 'applying' ? 'applying' : job.state
    this.emit({
      moveId: job.moveId, phase, done: progress.stepIndex, total: progress.steps,
      ...(job.error ? { message: job.error.message } : progress.step ? { message: progress.step } : {})
    })
  }

  /**
   * The target's job (with `result` once `ready`), or null when this host has
   * none. `brief`: without `result`, whose archive can outgrow a link message
   * (fetch it with {@link result}).
   */
  status(moveId: string, brief = false): MoveJob | null {
    checkMoveId(moveId)
    const job = readMoveJob(this.deps.configDir, moveId)
    if (!job || !brief) return job
    const { result: _result, ...rest } = job
    return rest
  }

  /**
   * A slice of the ready job's `result` as JSON text, from character `offset`:
   * the desktop concatenates slices until it has `total` characters. A slice
   * never ends inside a surrogate pair.
   */
  result(moveId: string, offset: number): MoveResultPart {
    checkMoveId(moveId)
    const job = readMoveJob(this.deps.configDir, moveId)
    if (job?.state !== 'ready' || !job.result) throw new Error('The move is not ready here.')
    const text = JSON.stringify(job.result)
    if (!Number.isInteger(offset) || offset < 0 || offset > text.length) throw new Error('Bad offset.')
    let end = Math.min(text.length, offset + MOVE_RESULT_PART_CHARS)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
    return { total: text.length, text: text.slice(offset, end) }
  }

  kemPublicKey(): string {
    const key = this.deps.secrets?.kemPublicKey?.()
    if (!key) throw new Error('The host has no hybrid transfer key.')
    return key
  }

  /**
   * This host's SSH public key (to add as a deploy key, so it can clone the
   * project's remote). Makes an ed25519 key when it has none.
   */
  async publicKey(): Promise<MovePublicKey> {
    const host = this.deps.moveHost()
    const sshDir = path.join(host.homeDir, '.ssh')
    for (const name of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
      const file = path.join(sshDir, name)
      try {
        const publicKey = fs.readFileSync(file, 'utf8').trim()
        if (publicKey) return { publicKey, file, created: false }
      } catch {
        // not this one
      }
    }
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 })
    const key = path.join(sshDir, 'id_ed25519')
    if (fs.existsSync(key)) throw new Error(`${key} exists without its .pub file. Run ssh-keygen -y -f ${key} > ${key}.pub on this host.`)
    await new Promise<void>((resolve, reject) => {
      execFile('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `devtool@${os.hostname()}`, '-f', key], { env: host.env, timeout: 30_000 }, (err) => {
        if (err) reject(new Error(`ssh-keygen failed: ${err.message}`))
        else resolve()
      })
    })
    this.deps.log(`move publicKey created file=${key}.pub`)
    return { publicKey: fs.readFileSync(`${key}.pub`, 'utf8').trim(), file: `${key}.pub`, created: true }
  }

  /** Whether the apply job runs in this process now. */
  isApplying(moveId: string): boolean {
    return this.applying.has(moveId)
  }

  /** Cancels the target side: a running job stops at its next step, then what it made goes. */
  async abort(moveId: string): Promise<MoveJob | null> {
    checkMoveId(moveId)
    const run = this.applying.get(moveId)
    if (run) {
      run.aborting = true
      await run.promise
    }
    const job = abortMove(this.deps.configDir, moveId, this.deps.secrets)
    this.emit({ moveId, phase: 'aborted' })
    this.deps.log(`move abort move=${moveId} job=${job?.state ?? 'none'}`)
    return job
  }

  /** The target's staging for a move that ended (ready and switched, or aborted). */
  cleanup(moveId: string): void {
    checkMoveId(moveId)
    if (this.applying.has(moveId)) throw new Error('The move is still being applied here.')
    fs.rmSync(moveStagingDir(this.deps.configDir, moveId), { recursive: true, force: true })
  }

  /** Host start: apply jobs a restart interrupted carry on. */
  resumeInterrupted(): void {
    let ids: string[]
    try {
      ids = fs.readdirSync(path.join(this.deps.configDir, 'moves'))
    } catch {
      return
    }
    for (const moveId of ids) {
      if (!isMoveId(moveId)) continue
      const job = readMoveJob(this.deps.configDir, moveId)
      if (job?.state !== 'applying' || this.applying.has(moveId)) continue
      this.deps.log(`move apply resume move=${moveId}`)
      this.startApply(moveId, job.targetDir)
    }
  }

  /** Host shutdown: nothing to stop (a job resumes on the next start). */
  dispose(): void {
    for (const { run } of this.quiescing.values()) run.cancel('The host is stopping.')
  }
}
