import fs from 'fs'
import path from 'path'
import { createHash, randomBytes } from 'crypto'
import type { GitRunner } from '../git-runner'
import { atomicWriteFileSync } from '../atomic-write'
import { checkSecretFile, writeSecretFileContent } from './secret-file'
import type { DecryptedProjectSecret } from './project-secret-store'
import { homePointerFor, isHomeTarget, safeSecretTarget } from '../../shared/project-secrets'

/**
 * Hands a project's secrets to one task:
 *
 * - values → env vars for every process of the task;
 * - files inside the project → written into the task's folder, 0600, kept out
 *   of git (`secret-file.ts` rules: never a tracked file, a symlink or a path
 *   that leads outside);
 * - home files a tool can be pointed at (`~/.aws/credentials`…) → a private
 *   copy in `<configDir>/task-secrets/<taskId>/home/` plus the tool's env var,
 *   so the real home stays untouched and two projects never clash;
 * - any other home file → the real path. DevTool records that it manages it
 *   (`<configDir>/managed-home-files.json`) and never overwrites a file it
 *   didn't write, one the user changed since, or one another project manages
 *   with different content: those come back as conflicts.
 *
 * Idempotent: run again after a secret changes, it rewrites what differs and
 * takes away what is gone. Env vars only reach processes started afterwards.
 */

export interface MaterializeInput {
  configDir: string
  projectId: string
  taskId: string
  /** The task's folder; null when it has none (project files are then left out). */
  worktree: string | null
  homeDir: string
  secrets: readonly DecryptedProjectSecret[]
  /** Confirm-flagged secrets the user approved for this task. */
  approved?: ReadonlySet<string>
  git: GitRunner
}

export interface SecretConflict {
  name: string
  path: string
  reason: string
}

export interface MaterializedSecrets {
  env: Record<string, string>
  /** Every file this task's secrets are in now. */
  written: string[]
  /** Confirm-flagged secrets held back until approved. */
  pending: string[]
  conflicts: SecretConflict[]
}

interface TaskState {
  projectId: string
  projectFiles: { path: string; sha256: string }[]
  homeFiles: string[]
}

interface ManagedRecord {
  projectId: string
  sha256: string
  /** DevTool made the file (it wasn't there): only then is it removed when the last task lets go. */
  created: boolean
  tasks: string[]
}

interface ManagedFile {
  version: 1
  files: Record<string, ManagedRecord>
}

export const TASK_SECRETS_DIR = 'task-secrets'
export const MANAGED_HOME_FILES = 'managed-home-files.json'
const STATE_FILE = 'state.json'

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function taskDirFor(configDir: string, taskId: string): string {
  if (!TASK_ID_RE.test(taskId)) throw new Error(`Not a task id: ${taskId}`)
  return path.join(configDir, TASK_SECRETS_DIR, taskId)
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function mkdirPrivate(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch { /* not on every filesystem */ }
}

/** Temp file and rename, 0600 from creation; the rename replaces a symlink rather than writing through it. */
function writePrivateFile(target: string, content: Buffer): void {
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
  try {
    fs.writeSync(fd, content, 0, content.length, 0)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, target)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
    throw err
  }
}

/** The file's content when it is a plain file, null when nothing is there; throws for anything else. */
function readPlain(file: string): Buffer | null {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(file)
  } catch {
    return null
  }
  if (!stat.isFile()) throw new Error(stat.isSymbolicLink() ? 'is a symlink' : 'is not a file')
  return fs.readFileSync(file)
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return null
  }
}

function readState(taskDir: string): TaskState | null {
  const raw = readJson<Partial<TaskState>>(path.join(taskDir, STATE_FILE))
  if (!raw || typeof raw.projectId !== 'string') return null
  return {
    projectId: raw.projectId,
    projectFiles: Array.isArray(raw.projectFiles)
      ? raw.projectFiles.filter(f => f && typeof f.path === 'string' && typeof f.sha256 === 'string')
      : [],
    homeFiles: Array.isArray(raw.homeFiles) ? raw.homeFiles.filter(f => typeof f === 'string') : []
  }
}

function readManaged(configDir: string): ManagedFile {
  const raw = readJson<Partial<ManagedFile>>(path.join(configDir, MANAGED_HOME_FILES))
  const files: Record<string, ManagedRecord> = {}
  if (raw?.version === 1 && raw.files && typeof raw.files === 'object') {
    for (const [file, rec] of Object.entries(raw.files)) {
      if (!rec || typeof rec.projectId !== 'string' || typeof rec.sha256 !== 'string' || !Array.isArray(rec.tasks)) continue
      files[file] = { projectId: rec.projectId, sha256: rec.sha256, created: rec.created === true, tasks: rec.tasks.filter(t => typeof t === 'string') }
    }
  }
  return { version: 1, files }
}

function writeManaged(configDir: string, managed: ManagedFile): void {
  mkdirPrivate(configDir)
  atomicWriteFileSync(path.join(configDir, MANAGED_HOME_FILES), JSON.stringify(managed, null, 2), 0o600)
}

/** Puts `content` at a real home path when that is safe (see the module note); a reason when it isn't. */
function claimHomeFile(managed: ManagedFile, file: string, projectId: string, taskId: string, content: Buffer): string | null {
  const rec = managed.files[file]
  let current: Buffer | null
  try {
    current = readPlain(file)
  } catch (err) {
    return `${file} ${(err as Error).message}`
  }
  const wanted = sha256(content)
  const addTask = (r: ManagedRecord): ManagedRecord => ({ ...r, tasks: r.tasks.includes(taskId) ? r.tasks : [...r.tasks, taskId] })
  const otherProject = !!rec && rec.projectId !== projectId && rec.tasks.some(t => t !== taskId)
  if (current === null) {
    if (otherProject && rec?.sha256 !== wanted) return `another project's secret goes to ${file}`
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writePrivateFile(file, content)
    managed.files[file] = addTask({ projectId, sha256: wanted, created: rec?.created ?? true, tasks: rec?.tasks ?? [] })
    return null
  }
  const have = sha256(current)
  if (have === wanted) {
    managed.files[file] = addTask(rec ?? { projectId, sha256: wanted, created: false, tasks: [] })
    return null
  }
  if (otherProject) return `another project's secret is in ${file}`
  if (!rec || rec.sha256 !== have) return `${file} is already there and DevTool didn't write it`
  writePrivateFile(file, content)
  managed.files[file] = addTask({ ...rec, projectId, sha256: wanted })
  return null
}

/** Lets go of a real home file for `taskId`; the last task out removes it when DevTool made it and nobody changed it. */
function releaseHomeFile(managed: ManagedFile, file: string, taskId: string): void {
  const rec = managed.files[file]
  if (!rec) return
  const tasks = rec.tasks.filter(t => t !== taskId)
  if (tasks.length > 0) {
    managed.files[file] = { ...rec, tasks }
    return
  }
  delete managed.files[file]
  if (!rec.created) return
  try {
    const current = readPlain(file)
    if (current && sha256(current) === rec.sha256) fs.unlinkSync(file)
  } catch {
    // A symlink or folder now: not ours to remove.
  }
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full))
    else out.push(full)
  }
  return out
}

/** Gives the task its project's secrets (see the module note). */
export async function materializeTaskSecrets(input: MaterializeInput): Promise<MaterializedSecrets> {
  const { configDir, projectId, taskId, worktree, homeDir, git } = input
  const taskDir = taskDirFor(configDir, taskId)
  const homeCopies = path.join(taskDir, 'home')
  mkdirPrivate(path.join(configDir, TASK_SECRETS_DIR))
  mkdirPrivate(taskDir)
  const previous = readState(taskDir)
  const managed = readManaged(configDir)
  const managedBefore = JSON.stringify(managed)

  const result: MaterializedSecrets = { env: {}, written: [], pending: [], conflicts: [] }
  const state: TaskState = { projectId, projectFiles: [], homeFiles: [] }
  const copies = new Set<string>()

  for (const secret of input.secrets) {
    if (secret.confirm && !input.approved?.has(secret.name)) {
      result.pending.push(secret.name)
      continue
    }
    if (secret.kind === 'value') {
      const value = secret.data.toString('utf-8')
      if (value.includes('\0')) result.conflicts.push({ name: secret.name, path: '', reason: 'the value holds a NUL byte, which no env var can' })
      else result.env[secret.name] = value
      continue
    }
    const target = secret.target ? safeSecretTarget(secret.target) : null
    if (!target) {
      result.conflicts.push({ name: secret.name, path: secret.target ?? '', reason: 'not a place a secret file can go' })
      continue
    }
    try {
      if (!isHomeTarget(target)) {
        if (!worktree) {
          result.conflicts.push({ name: secret.name, path: target, reason: "the task has no folder" })
          continue
        }
        const problem = await checkSecretFile(worktree, target, git)
        if (problem) {
          result.conflicts.push({ name: secret.name, path: target, reason: problem })
          continue
        }
        await writeSecretFileContent(worktree, target, secret.data, git)
        const full = path.join(worktree, target)
        state.projectFiles.push({ path: full, sha256: sha256(secret.data) })
        result.written.push(full)
        continue
      }
      const pointer = homePointerFor(target)
      if (pointer) {
        const full = path.join(homeCopies, ...pointer.file.split('/'))
        mkdirPrivate(path.dirname(full))
        let current: Buffer | null = null
        try { current = readPlain(full) } catch { /* replaced below */ }
        if (!current || !current.equals(secret.data)) writePrivateFile(full, secret.data)
        copies.add(full)
        result.env[pointer.env] = pointer.dir ? path.dirname(full) : full
        result.written.push(full)
        continue
      }
      const full = path.join(homeDir, ...target.slice(2).split('/'))
      const problem = claimHomeFile(managed, full, projectId, taskId, secret.data)
      if (problem) {
        result.conflicts.push({ name: secret.name, path: full, reason: problem })
        continue
      }
      state.homeFiles.push(full)
      result.written.push(full)
    } catch (err) {
      result.conflicts.push({ name: secret.name, path: target, reason: err instanceof Error ? err.message : String(err) })
    }
  }

  // Take away what a removed or changed secret left behind.
  if (previous) {
    const kept = new Set(state.projectFiles.map(f => f.path))
    for (const old of previous.projectFiles) {
      if (kept.has(old.path)) continue
      try {
        const current = readPlain(old.path)
        // Only what DevTool wrote and nobody changed since.
        if (current && sha256(current) === old.sha256) fs.unlinkSync(old.path)
      } catch { /* not a plain file now: leave it */ }
    }
    const homeKept = new Set(state.homeFiles)
    for (const old of previous.homeFiles) if (!homeKept.has(old)) releaseHomeFile(managed, old, taskId)
  }
  for (const file of listFiles(homeCopies)) if (!copies.has(file)) fs.rmSync(file, { force: true })

  if (JSON.stringify(managed) !== managedBefore) writeManaged(configDir, managed)
  atomicWriteFileSync(path.join(taskDir, STATE_FILE), JSON.stringify(state, null, 2), 0o600)
  return result
}

/** Takes a task's secrets away: its private dir, and its hold on real home files. Files in its folder go with the folder. */
export function removeTaskSecrets(configDir: string, taskId: string): void {
  const taskDir = taskDirFor(configDir, taskId)
  const state = readState(taskDir)
  const managed = readManaged(configDir)
  const before = JSON.stringify(managed)
  for (const file of state?.homeFiles ?? []) releaseHomeFile(managed, file, taskId)
  // Also a hold the state lost track of.
  for (const [file, rec] of Object.entries(managed.files)) if (rec.tasks.includes(taskId)) releaseHomeFile(managed, file, taskId)
  if (JSON.stringify(managed) !== before) writeManaged(configDir, managed)
  fs.rmSync(taskDir, { recursive: true, force: true })
}

/** At startup: removes the secrets of every task that is gone. Returns the task ids it cleaned up. */
export function sweepTaskSecrets(configDir: string, liveTaskIds: Iterable<string>): string[] {
  const live = new Set(liveTaskIds)
  const removed: string[] = []
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(path.join(configDir, TASK_SECRETS_DIR), { withFileTypes: true })
  } catch {
    // No task has had secrets yet.
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || live.has(entry.name) || !TASK_ID_RE.test(entry.name)) continue
    removeTaskSecrets(configDir, entry.name)
    removed.push(entry.name)
  }
  const managed = readManaged(configDir)
  const before = JSON.stringify(managed)
  for (const [file, rec] of Object.entries(managed.files)) {
    for (const task of rec.tasks) if (!live.has(task)) releaseHomeFile(managed, file, task)
  }
  if (JSON.stringify(managed) !== before) writeManaged(configDir, managed)
  return removed
}
