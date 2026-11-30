import fs from 'fs'
import path from 'path'
import type { ProjectArchive } from '../../shared/archive'
import {
  MOVE_APPLY_STEPS,
  type MoveApplyStep, type MoveJob, type MoveManifest, type MoveManifestRepo, type MovePathMap
} from '../../shared/host-move'
import type { Project } from '../../shared/types'
import { atomicWriteFileSync } from '../atomic-write'
import { MoveGit, type MoveHostEnv } from './git'
import { ensureMoveStaging, movePackFile, moveStagingDir } from './pack'
import { checkManifest, isGitDirName, isInsideDir } from './manifest-check'
import { ensureRealParents, isSafeMovePath, readMovePack } from './pack-format'
import { changedPathCount, parseStatus } from './scan'
import { openMoveSecrets, type MoveSecretsHost } from './secrets'
import {
  moveSessionRoots, pathMapper, sessionTarget, writeRewrittenSession, writeRewrittenSidecar, type MovePathMapper
} from './sessions'

/**
 * The target half of a move: a job that turns a pack into the project's folder,
 * worktrees and agent sessions on this host, and hands back the project record
 * with its paths rewritten. The job lives in `<configDir>/moves/<moveId>/job.json`
 * and runs without the desktop; every step is recorded when it ends and is safe
 * to run again, so a job a restart interrupted resumes where it stopped
 * ({@link applyMove} again). {@link abortMove} removes what the job made: its
 * folder (only ever one that was missing or empty), the session files it
 * wrote and the secrets it added, nothing else.
 */

export interface ApplyMoveOptions {
  moveId: string
  configDir: string
  /** Absolute folder the project goes to. Must be missing or empty when the job starts. */
  targetDir: string
  host: MoveHostEnv
  /** The pack; `<configDir>/moves/<moveId>/pack.dtmove` by default. */
  packFile?: string
  /** Called after every change of the job. */
  onProgress?: (job: MoveJob) => void
  /** This host's project secrets and identity, for a pack that carries sealed secrets. */
  secrets?: MoveSecretsHost
  /** Runs before each step (tests use it to simulate a crash). */
  beforeStep?: (step: MoveApplyStep) => void | Promise<void>
}

function jobFile(configDir: string, moveId: string): string {
  return path.join(moveStagingDir(configDir, moveId), 'job.json')
}

function unpackedDir(configDir: string, moveId: string): string {
  return path.join(moveStagingDir(configDir, moveId), 'unpacked')
}

export function readMoveJob(configDir: string, moveId: string): MoveJob | null {
  try {
    return JSON.parse(fs.readFileSync(jobFile(configDir, moveId), 'utf8')) as MoveJob
  } catch {
    return null
  }
}

function saveJob(configDir: string, job: MoveJob): void {
  job.updatedAt = Date.now()
  const file = jobFile(configDir, job.moveId)
  ensureMoveStaging(configDir, job.moveId)
  atomicWriteFileSync(file, JSON.stringify(job, null, 2))
}

function isEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length === 0
  } catch {
    return false
  }
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** Empties `dir` (keeps the folder itself). */
function clearDir(dir: string): void {
  for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true })
}

function realpath(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

/** Every string in `value` that names an old folder (or a path below it), mapped. */
function mapPathsDeep<T>(value: T, map: MovePathMapper): T {
  if (typeof value === 'string') return map(value) as T
  if (Array.isArray(value)) return value.map(item => mapPathsDeep(item, map)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = mapPathsDeep(item, map)
    return out as T
  }
  return value
}

/**
 * Copies a tree from the unpacked pack into a repo folder: files with their
 * modes, symlinks as symlinks. A copy over an earlier, interrupted copy just
 * replaces it; nothing is ever written through a symlink.
 */
function copyTreeInto(source: string, dest: string, refuse: (rel: string) => string | null): void {
  const real = new Set<string>([dest])
  const walk = (abs: string, rel: string) => {
    for (const name of fs.readdirSync(abs)) {
      const from = path.join(abs, name)
      const childRel = rel ? `${rel}/${name}` : name
      if (isGitDirName(name)) throw new Error(`The move pack carries git metadata: ${childRel}`)
      const stat = fs.lstatSync(from)
      if (stat.isDirectory()) {
        walk(from, childRel)
        continue
      }
      const why = refuse(childRel)
      if (why) throw new Error(why)
      const target = ensureRealParents(dest, childRel, real)
      if (!isInsideDir(target, dest)) throw new Error(`${childRel} is outside the folder`)
      if (exists(target)) fs.rmSync(target, { recursive: true, force: true })
      if (stat.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(from), target)
      } else if (stat.isFile()) {
        fs.copyFileSync(from, target)
        if (process.platform !== 'win32') fs.chmodSync(target, stat.mode & 0o777)
      }
    }
  }
  walk(source, '')
}

/** Throws when a folder between `root` and `dir` (both included) is a symlink. */
function noSymlinkBetween(root: string, dir: string): void {
  let p = root
  for (const part of ['', ...path.relative(root, dir).split(path.sep).filter(Boolean)]) {
    p = part ? path.join(p, part) : p
    try {
      if (fs.lstatSync(p).isSymbolicLink()) throw new Error(`${p} is a symlink; nothing is written through it`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
  }
}

class ApplyRun {
  private readonly git: MoveGit
  private manifestCache: MoveManifest | null = null

  constructor(private readonly options: ApplyMoveOptions, private readonly job: MoveJob) {
    // Nothing from the pack or the remote runs here: no hooks, no fsmonitor, no `ext::` transport.
    const noHooks = path.join(moveStagingDir(options.configDir, options.moveId), 'no-hooks')
    fs.mkdirSync(noHooks, { recursive: true })
    this.git = new MoveGit(options.host, [
      '-c', 'protocol.ext.allow=never', '-c', `core.hooksPath=${noHooks}`, '-c', 'core.fsmonitor=false'
    ])
  }

  private get unpacked(): string {
    return unpackedDir(this.options.configDir, this.options.moveId)
  }

  private get manifest(): MoveManifest {
    if (!this.manifestCache) throw new Error('the move manifest was not read')
    return this.manifestCache
  }

  /** Reads and checks the manifest: it came from another host. */
  async loadManifest(): Promise<void> {
    if (this.manifestCache) return
    const manifest = JSON.parse(fs.readFileSync(this.packPath('manifest.json', 'file'), 'utf8')) as MoveManifest
    await checkManifest(manifest, this.options.moveId, this.git, moveStagingDir(this.options.configDir, this.options.moveId))
    this.manifestCache = manifest
  }

  /** The folder a repo goes to: the target folder, or a worktree under its `.worktrees/`. */
  private repoDir(repo: MoveManifestRepo): string {
    if (repo.key === 'main' ? repo.targetRel !== '' : !isSafeMovePath(repo.targetRel) || !repo.targetRel.startsWith('.worktrees/')) {
      throw new Error(`bad target for ${repo.key}`)
    }
    const dir = repo.targetRel ? path.join(this.job.targetDir, ...repo.targetRel.split('/')) : this.job.targetDir
    if (!isInsideDir(dir, this.job.targetDir)) throw new Error(`${repo.targetRel} is outside the target folder`)
    return dir
  }

  /**
   * A path inside the unpacked pack, never through a symlink (the pack can hold
   * symlinks among a repo's files; nothing the job reads may follow one).
   */
  private packPath(entry: string, kind: 'file' | 'dir'): string {
    if (!isSafeMovePath(entry)) throw new Error(`unsafe pack entry ${entry}`)
    let p = this.unpacked
    for (const part of entry.split('/')) {
      p = path.join(p, part)
      const stat = fs.lstatSync(p)
      if (stat.isSymbolicLink()) throw new Error(`the pack entry ${entry} goes through a symlink`)
    }
    const stat = fs.lstatSync(p)
    if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) throw new Error(`the pack entry ${entry} is not a ${kind}`)
    return p
  }

  /** Worktrees first: an outside worktree's path is more specific than the main folder's. */
  private pathMaps(): MovePathMap[] {
    const repos = this.manifest.repos
    return [...repos.filter(r => r.key !== 'main'), ...repos.filter(r => r.key === 'main')]
      .map(repo => ({ from: repo.dir, to: this.repoDir(repo) }))
  }

  private async gitIn(dir: string, args: string[]): Promise<string> {
    return this.git.out(args, dir)
  }

  async step(step: MoveApplyStep): Promise<void> {
    if (step !== 'unpack') await this.loadManifest()
    switch (step) {
      case 'unpack': return this.unpack()
      case 'clone': return this.clone()
      case 'refs': return this.refs()
      case 'checkout': return this.checkout()
      case 'worktrees': return this.worktrees()
      case 'diffs': return this.diffs()
      case 'files': return this.files()
      case 'secrets': return this.secrets()
      case 'stash': return this.stash()
      case 'sessions': return this.sessions()
      case 'rewrite': return this.rewrite()
      case 'verify': return this.verify()
    }
  }

  private async unpack(): Promise<void> {
    fs.rmSync(this.unpacked, { recursive: true, force: true })
    await readMovePack(this.options.packFile ?? movePackFile(this.options.configDir, this.options.moveId), this.unpacked)
    this.manifestCache = null
    await this.loadManifest()
    this.job.paths = this.pathMaps()
  }

  private async clone(): Promise<void> {
    const dir = this.job.targetDir
    // An interrupted clone left a partial folder: start it again.
    if (this.job.createdTarget) fs.rmSync(dir, { recursive: true, force: true })
    else if (fs.existsSync(dir)) clearDir(dir)
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    const m = this.manifest
    if (!m.git) {
      fs.mkdirSync(dir, { recursive: true })
      return
    }
    const clone = m.remotes.find(r => r.name === m.cloneRemote)
    if (!m.fullBundle && clone) {
      await this.gitIn(path.dirname(dir), ['clone', '--no-checkout', '--origin', clone.name, '--', clone.url, dir])
    } else {
      fs.mkdirSync(dir, { recursive: true })
      await this.gitIn(dir, ['init', '-q'])
    }
    const have = new Set((await this.gitIn(dir, ['remote'])).split('\n').filter(Boolean))
    for (const remote of m.remotes) if (!have.has(remote.name)) await this.gitIn(dir, ['remote', 'add', '--', remote.name, remote.url])
  }

  private async refs(): Promise<void> {
    const m = this.manifest
    if (!m.git) return
    const dir = this.job.targetDir
    if (m.bundle) {
      const specs = ['+refs/heads/*:refs/devtool-move/heads/*', '+refs/tags/*:refs/tags/*']
      if (m.fullBundle) specs.push('+refs/remotes/*:refs/remotes/*')
      if (m.stash) specs.push('+refs/stash:refs/devtool-move/stash')
      await this.gitIn(dir, ['fetch', '--quiet', '--no-write-fetch-head', this.packPath(m.bundle, 'file'), ...specs])
    }
    for (const branch of m.branches) {
      if ((await this.git.maybe(['cat-file', '-e', `${branch.tip}^{commit}`], dir)) === null) {
        throw new Error(`The commit of branch ${branch.name} (${branch.tip.slice(0, 10)}) is neither on the remote nor in the pack. Send the whole repository instead.`)
      }
      await this.gitIn(dir, ['update-ref', `refs/heads/${branch.name}`, branch.tip])
      if (branch.upstreamRemote && branch.upstreamMerge) {
        await this.gitIn(dir, ['config', `branch.${branch.name}.remote`, branch.upstreamRemote])
        await this.gitIn(dir, ['config', `branch.${branch.name}.merge`, branch.upstreamMerge])
      }
    }
    const temp = (await this.gitIn(dir, ['for-each-ref', '--format=%(refname)', 'refs/devtool-move/heads'])).split('\n').filter(Boolean)
    for (const ref of temp) await this.gitIn(dir, ['update-ref', '-d', ref])
  }

  private async checkout(): Promise<void> {
    const m = this.manifest
    if (!m.git) return
    const dir = this.job.targetDir
    const main = m.repos.find(r => r.key === 'main')!
    if (!main.head || /^0+$/.test(main.head)) {
      // No commits yet: just point HEAD at the branch to be born.
      if (main.branch) await this.gitIn(dir, ['symbolic-ref', 'HEAD', `refs/heads/${main.branch}`])
    } else if (main.branch) {
      await this.gitIn(dir, ['checkout', '-q', '-f', main.branch, '--'])
    } else {
      await this.gitIn(dir, ['checkout', '-q', '-f', '--detach', main.head])
    }
    // The clone made its default branch; one the source didn't have goes.
    const wanted = new Set(m.branches.map(b => b.name))
    const local = (await this.gitIn(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(Boolean)
    for (const name of local) if (!wanted.has(name) && name !== main.branch) await this.gitIn(dir, ['branch', '-q', '-D', name])
    if (fs.existsSync(path.join(dir, '.gitmodules'))) {
      const result = await this.git.run(['submodule', 'update', '--init', '--recursive'], dir)
      if (result.code !== 0) this.job.warnings.push(`Submodules didn't update: ${result.stderr.trim()}`)
    }
  }

  private async worktrees(): Promise<void> {
    const m = this.manifest
    if (!m.git) return
    const main = this.job.targetDir
    for (const repo of m.repos) {
      if (repo.key === 'main') continue
      const dir = this.repoDir(repo)
      // A symlink the repository itself tracks (`.worktrees -> /elsewhere`) must not carry a worktree out of the folder.
      noSymlinkBetween(this.job.targetDir, dir)
      if (exists(dir)) {
        const top = await this.git.maybe(['rev-parse', '--show-toplevel'], dir)
        if (top && realpath(top) === realpath(dir)) continue
        fs.rmSync(dir, { recursive: true, force: true })
      }
      await this.gitIn(main, ['worktree', 'prune'])
      fs.mkdirSync(path.dirname(dir), { recursive: true })
      if (repo.branch) await this.gitIn(main, ['worktree', 'add', '-q', '--', dir, repo.branch])
      else if (repo.head) await this.gitIn(main, ['worktree', 'add', '-q', '--detach', '--', dir, repo.head])
    }
  }

  private async diffs(): Promise<void> {
    const m = this.manifest
    if (!m.git) return
    for (const repo of m.repos) {
      if (!repo.stagedDiff && !repo.unstagedDiff) continue
      const dir = this.repoDir(repo)
      // A run that stopped half-way left some of it applied: start from the commit again.
      if (repo.head && !/^0+$/.test(repo.head)) await this.gitIn(dir, ['reset', '-q', '--hard'])
      else await this.git.run(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '.'], dir)
      if (repo.stagedDiff) await this.gitIn(dir, ['apply', '--index', '--whitespace=nowarn', this.packPath(repo.stagedDiff, 'file')])
      if (repo.unstagedDiff) await this.gitIn(dir, ['apply', '--whitespace=nowarn', this.packPath(repo.unstagedDiff, 'file')])
    }
  }

  private async files(): Promise<void> {
    for (const repo of this.manifest.repos) {
      if (!repo.files) continue
      const dir = this.repoDir(repo)
      // Carried files are untracked ones: never one git tracks here (case-insensitively, for macOS), never into a worktree.
      const tracked = this.manifest.git
        ? new Set((await this.gitIn(dir, ['ls-files', '-z'])).split('\0').filter(Boolean).map(p => p.toLowerCase()))
        : new Set<string>()
      copyTreeInto(this.packPath(repo.files, 'dir'), dir, rel => {
        if (tracked.has(rel.toLowerCase())) return `The move pack would overwrite the tracked file ${rel}`
        if (repo.key === 'main' && rel.split('/')[0].toLowerCase() === '.worktrees') return `The move pack would write into a worktree: ${rel}`
        return null
      })
    }
  }

  /**
   * The project's secrets, sealed to this host: opened with its identity and
   * stored under the project's id with its own key (one already here under the
   * same name is kept). The names it adds are recorded first, so an abort after
   * a crash still removes them.
   */
  private async secrets(): Promise<void> {
    const m = this.manifest
    if (!m.secrets) return
    const host = this.options.secrets
    if (!host) throw new Error('The project\'s secrets came along, but this host can\'t keep secrets.')
    const list = openMoveSecrets(new Uint8Array(fs.readFileSync(this.packPath(m.secrets.entry, 'file'))), (sealed) => host.open(sealed), m.projectId)
    if (list.length !== m.secrets.count) throw new Error('The pack\'s secrets don\'t match its manifest.')
    const have = new Set(host.names(m.projectId))
    const earlier = this.job.writtenSecrets?.projectId === m.projectId ? this.job.writtenSecrets.names : []
    const ours = new Set(earlier)
    // A secret already here that this move didn't write is kept, never replaced:
    // a pack must not overwrite another project's secrets (or ones an abort
    // couldn't restore). A leftover from an earlier stay of the project wins too.
    const theirTargets = new Set(Object.entries(host.targets(m.projectId)).filter(([name]) => !ours.has(name)).map(([, target]) => target))
    const kept = list.filter(s => (have.has(s.name) && !ours.has(s.name)) || (s.target !== undefined && theirTargets.has(s.target)))
    const incoming = list.filter(s => !kept.includes(s))
    const names = [...new Set([...earlier, ...incoming.map(s => s.name)])]
    this.job.writtenSecrets = { projectId: m.projectId, names }
    for (const secret of kept) {
      const warning = `The secret ${secret.name} was already here and was kept.`
      if (!this.job.warnings.includes(warning)) this.job.warnings.push(warning)
    }
    saveJob(this.options.configDir, this.job)
    if (incoming.length > 0) host.importMoved(m.projectId, incoming)
  }

  private async stash(): Promise<void> {
    const m = this.manifest
    if (!m.git || !m.stash) return
    const dir = this.job.targetDir
    if ((await this.git.maybe(['rev-parse', '-q', '--verify', 'refs/stash'], dir)) !== m.stash) {
      await this.gitIn(dir, ['stash', 'store', '-m', m.stashMessage || 'Stash from before the move', m.stash])
    }
    await this.git.run(['update-ref', '-d', 'refs/devtool-move/stash'], dir)
  }

  private async sessions(): Promise<void> {
    const m = this.manifest
    const roots = moveSessionRoots(this.options.host)
    const map = pathMapper(this.job.paths ?? this.pathMaps())
    const oldDirs = m.repos.map(r => r.dir)
    for (const session of m.sessions) {
      const target = sessionTarget(session, roots, map, oldDirs)
      if (exists(target.file)) {
        if (!this.job.writtenSessions.includes(target.file)) this.job.warnings.push(`A ${session.kind} session ${session.sessionId} was already here and was kept.`)
        continue
      }
      // Recorded before writing, so an abort after a crash still finds it.
      this.job.writtenSessions.push(target.file)
      const sidecarNew = !!(session.sidecar && target.sidecar && !exists(target.sidecar))
      if (sidecarNew) this.job.writtenSessions.push(target.sidecar!)
      saveJob(this.options.configDir, this.job)
      if (session.sidecar && target.sidecar) writeRewrittenSidecar(this.packPath(session.sidecar, 'dir'), target.sidecar, map)
      writeRewrittenSession(this.packPath(session.entry, 'file'), target.file, map)
    }
  }

  private async rewrite(): Promise<void> {
    const m = this.manifest
    const map = pathMapper(this.job.paths ?? this.pathMaps())
    const read = (entry: string): unknown => JSON.parse(fs.readFileSync(this.packPath(entry, 'file'), 'utf8'))
    const project = mapPathsDeep(read(m.project) as Project, map)
    const archive = mapPathsDeep(read(m.archive) as ProjectArchive, map)
    const notes = m.notes ? read(m.notes) : undefined
    this.job.result = { project: { ...project, directory: this.job.targetDir }, archive, ...(notes !== undefined ? { notes } : {}) }
  }

  private async verify(): Promise<void> {
    const m = this.manifest
    if (!m.git) return
    const dir = this.job.targetDir
    const wrong: string[] = []
    for (const branch of m.branches) {
      const tip = await this.git.maybe(['rev-parse', '-q', '--verify', `refs/heads/${branch.name}`], dir)
      if (tip !== branch.tip) wrong.push(`branch ${branch.name} is at ${tip ?? 'nothing'}, expected ${branch.tip}`)
    }
    for (const repo of m.repos) {
      const rdir = this.repoDir(repo)
      const branch = await this.git.maybe(['symbolic-ref', '-q', '--short', 'HEAD'], rdir)
      if ((branch || null) !== repo.branch) wrong.push(`${repo.targetRel || 'the folder'} is on ${branch || 'a detached HEAD'}, expected ${repo.branch ?? 'a detached HEAD'}`)
      const status = parseStatus(await this.gitIn(rdir, ['status', '--porcelain=v1', '-z', '--untracked-files=no']))
      const count = changedPathCount(status)
      if (count !== repo.statusCount) wrong.push(`${repo.targetRel || 'the folder'} has ${count} changed files, expected ${repo.statusCount}`)
    }
    if (wrong.length > 0) throw new Error(`The moved repository doesn't match: ${wrong.join('; ')}`)
  }
}

/**
 * Starts the apply job for `moveId`, or resumes it after an interruption. Resolves
 * with the job as it ended: `ready` (with `result`), or `failed` (with `error`;
 * calling again retries from the failed step).
 */
export async function applyMove(options: ApplyMoveOptions): Promise<MoveJob> {
  const { configDir, moveId } = options
  const targetDir = path.resolve(options.targetDir)
  let job = readMoveJob(configDir, moveId)
  if (job && job.targetDir !== targetDir) throw new Error(`This move is already going to ${job.targetDir}.`)
  if (job?.state === 'ready') return job
  if (job?.state === 'aborted') throw new Error('This move was cancelled.')
  if (!job) {
    const free = !exists(targetDir) || isEmptyDir(targetDir)
    if (!free) throw new Error(`${targetDir} is not empty. Choose another folder.`)
    job = {
      moveId, state: 'applying', targetDir, done: [], writtenSessions: [], warnings: [],
      createdTarget: !exists(targetDir), updatedAt: Date.now()
    }
  }
  job.state = 'applying'
  delete job.error
  saveJob(configDir, job)
  options.onProgress?.(job)

  const run = new ApplyRun({ ...options, targetDir }, job)
  for (const step of MOVE_APPLY_STEPS) {
    if (job.done.includes(step)) continue
    job.current = step
    saveJob(configDir, job)
    options.onProgress?.(job)
    try {
      await options.beforeStep?.(step)
      await run.step(step)
    } catch (err) {
      job.state = 'failed'
      job.error = { step, message: err instanceof Error ? err.message : String(err) }
      saveJob(configDir, job)
      options.onProgress?.(job)
      return job
    }
    job.done.push(step)
    saveJob(configDir, job)
  }
  delete job.current
  job.state = 'ready'
  saveJob(configDir, job)
  fs.rmSync(unpackedDir(configDir, moveId), { recursive: true, force: true })
  options.onProgress?.(job)
  return job
}

/**
 * Cancels the move on this host: removes the target folder (its contents, when
 * the folder was there, empty, before) and the session files the job wrote,
 * then the staging files. The job stays, `aborted`. Null when there is no job.
 */
export function abortMove(configDir: string, moveId: string, secrets?: MoveSecretsHost): MoveJob | null {
  const job = readMoveJob(configDir, moveId)
  const staging = moveStagingDir(configDir, moveId)
  if (!job) {
    fs.rmSync(staging, { recursive: true, force: true })
    return null
  }
  if (job.state !== 'aborted') {
    if (job.createdTarget) fs.rmSync(job.targetDir, { recursive: true, force: true })
    else if (fs.existsSync(job.targetDir)) clearDir(job.targetDir)
    for (const file of job.writtenSessions) fs.rmSync(file, { recursive: true, force: true })
    if (job.writtenSecrets && secrets) secrets.remove(job.writtenSecrets.projectId, job.writtenSecrets.names)
    job.state = 'aborted'
    delete job.current
    delete job.result
  }
  fs.rmSync(unpackedDir(configDir, moveId), { recursive: true, force: true })
  fs.rmSync(movePackFile(configDir, moveId), { force: true })
  saveJob(configDir, job)
  return job
}
