import fs from 'fs'
import path from 'path'
import type { GitRunner } from '../git-runner'
import type { ProjectSecretStore, SaveOptions } from './project-secret-store'
import {
  IMPORTABLE_HOME_FILES,
  PROJECT_SECRET_FILE_MAX,
  fileSecretNameFor,
  safeSecretTarget,
  type ProjectSecretImportCandidate,
  type ProjectSecretImportPick,
  type ProjectSecretImportResult
} from '../../shared/project-secrets'

/**
 * Import from this host: the credentials files already on the host that owns
 * the project, read there and saved as file secrets, so nothing passes through
 * a client. Offered: the well-known home files ({@link IMPORTABLE_HOME_FILES})
 * and the project's git-ignored `.env*` files, top level and one folder down.
 */

export type ImportCandidate = ProjectSecretImportCandidate

export interface ImportContext {
  homeDir: string
  projectDir: string
  git: GitRunner
}

/**
 * A home file may be a symlink (dotfile managers link `~/.aws/credentials`), so
 * it is followed. A project file must be a regular file inside the project: an
 * ignored `.env` symlinked to `~/.ssh/id_ed25519` must not get imported.
 */
function candidate(file: string, target: string, projectDir?: string): ImportCandidate | null {
  try {
    const stat = projectDir ? fs.lstatSync(file) : fs.statSync(file)
    if (projectDir && !isInside(fs.realpathSync(projectDir), fs.realpathSync(file))) return null
    if (!stat.isFile()) return null
    return { path: file, target, name: fileSecretNameFor(target), size: stat.size, tooBig: stat.size > PROJECT_SECRET_FILE_MAX }
  } catch {
    return null
  }
}

function isInside(root: string, p: string): boolean {
  return p === root || p.startsWith(root + path.sep)
}

/** Reads a candidate through one handle: a regular file, within the size cap, no symlink swapped in for a project file. */
function readCandidate(found: ImportCandidate, project: boolean): Buffer {
  const fd = fs.openSync(found.path, fs.constants.O_RDONLY | (project ? fs.constants.O_NOFOLLOW : 0))
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error('Not a regular file.')
    if (stat.size > PROJECT_SECRET_FILE_MAX) throw new Error('Too big for a file secret.')
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** The project's git-ignored `.env*` files, top level and one folder down. */
async function ignoredEnvFiles(projectDir: string, git: GitRunner): Promise<string[]> {
  const out = await git.run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', '.env*', '*/.env*'], { cwd: projectDir })
  if (out.code !== 0) return []
  return out.stdout
    .split('\0')
    .filter(Boolean)
    .filter(rel => {
      const parts = rel.split('/')
      return parts.length <= 2 && parts[parts.length - 1].startsWith('.env')
    })
    .sort()
}

export async function listImportCandidates(ctx: ImportContext): Promise<ImportCandidate[]> {
  const out: ImportCandidate[] = []
  for (const target of IMPORTABLE_HOME_FILES) {
    const found = candidate(path.join(ctx.homeDir, ...target.slice(2).split('/')), target)
    if (found) out.push(found)
  }
  for (const rel of await ignoredEnvFiles(ctx.projectDir, ctx.git)) {
    const target = safeSecretTarget(rel)
    if (!target) continue
    const found = candidate(path.join(ctx.projectDir, ...rel.split('/')), target, ctx.projectDir)
    if (found) out.push(found)
  }
  return out
}

export type ImportPick = ProjectSecretImportPick
export type ImportResult = ProjectSecretImportResult

/**
 * Saves the picked candidates as file secrets. Picks name targets, never paths:
 * the candidates are listed again here, so a client can't make the host read
 * any file but these.
 */
export async function importCandidates(
  store: ProjectSecretStore,
  projectId: string,
  picks: readonly ImportPick[],
  ctx: ImportContext,
  options: SaveOptions = {}
): Promise<ImportResult> {
  const candidates = new Map((await listImportCandidates(ctx)).map(c => [c.target, c]))
  const result: ImportResult = { imported: [], errors: [] }
  for (const pick of picks) {
    const target = safeSecretTarget(pick.target)
    const found = target ? candidates.get(target) : undefined
    if (!found) {
      result.errors.push({ target: pick.target, error: 'Not a file this host can import.' })
      continue
    }
    if (found.tooBig) {
      result.errors.push({ target: pick.target, error: 'Too big for a file secret.' })
      continue
    }
    try {
      const content = readCandidate(found, !found.target.startsWith('~/'))
      result.imported.push(store.setFile(projectId, pick.name ?? found.name, found.target, content, options))
    } catch (err) {
      result.errors.push({ target: pick.target, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return result
}
