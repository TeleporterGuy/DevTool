import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type { MoveLeftover } from '../../shared/host-move'
import { atomicWriteFileSync } from '../atomic-write'
import { MoveGit, type MoveHostEnv } from './git'

/**
 * A project that moved away leaves its folder on the source host until the user
 * deletes it (**Delete old folder**). Each host lists its own in
 * `<configDir>/move-leftovers.json`. Deleting removes the folder and the
 * worktrees that go with it; the agents' sessions stay.
 */

function leftoversFile(configDir: string): string {
  return path.join(configDir, 'move-leftovers.json')
}

export function listLeftovers(configDir: string): MoveLeftover[] {
  try {
    const list = JSON.parse(fs.readFileSync(leftoversFile(configDir), 'utf8')) as unknown
    return Array.isArray(list) ? (list as MoveLeftover[]) : []
  } catch {
    return []
  }
}

function save(configDir: string, list: MoveLeftover[]): void {
  fs.mkdirSync(configDir, { recursive: true })
  atomicWriteFileSync(leftoversFile(configDir), JSON.stringify(list, null, 2))
}

/** Records a folder left behind; one already recorded for the same folder is replaced. */
export function recordLeftover(configDir: string, leftover: Omit<MoveLeftover, 'id'> & { id?: string }): MoveLeftover {
  const entry: MoveLeftover = { ...leftover, id: leftover.id ?? crypto.randomUUID() }
  save(configDir, [...listLeftovers(configDir).filter(l => l.dir !== entry.dir), entry])
  return entry
}

/** Forgets a leftover without touching the disk. */
export function forgetLeftover(configDir: string, id: string): void {
  save(configDir, listLeftovers(configDir).filter(l => l.id !== id))
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export interface DeleteLeftoverOptions {
  host: MoveHostEnv
  /** A folder a project of this host still uses: refused. */
  inUse?: (dir: string) => boolean
}

/**
 * Deletes a leftover folder and its worktrees (git's list after `git worktree
 * prune`, plus the ones recorded), then forgets it. Refuses the home folder, a
 * filesystem root, and a folder a project uses.
 */
export async function deleteLeftover(configDir: string, id: string, options: DeleteLeftoverOptions): Promise<void> {
  const leftover = listLeftovers(configDir).find(l => l.id === id)
  if (!leftover) throw new Error('That old folder is not listed any more.')
  const dir = path.resolve(leftover.dir)
  if (dir === path.parse(dir).root || dir === path.resolve(options.host.homeDir)) throw new Error(`Refusing to delete ${dir}.`)
  const targets = [dir, ...leftover.worktrees.map(p => path.resolve(p))]
  for (const target of targets) {
    if (options.inUse?.(target)) throw new Error(`${target} is used by a project here; it stays.`)
  }

  const worktrees = new Set(leftover.worktrees.map(p => path.resolve(p)))
  if (fs.existsSync(dir)) {
    const git = new MoveGit(options.host)
    if ((await git.run(['worktree', 'prune'], dir)).code === 0) {
      const list = await git.maybe(['worktree', 'list', '--porcelain'], dir)
      for (const line of (list ?? '').split('\n')) {
        if (line.startsWith('worktree ')) worktrees.add(path.resolve(line.slice('worktree '.length)))
      }
    }
  }
  const realDir = fs.existsSync(dir) ? fs.realpathSync.native(dir) : dir
  const home = path.resolve(options.host.homeDir)
  for (const wt of worktrees) {
    if (isInside(wt, dir) || isInside(wt, realDir) || wt === path.parse(wt).root || wt === home || options.inUse?.(wt)) continue
    fs.rmSync(wt, { recursive: true, force: true })
  }
  fs.rmSync(dir, { recursive: true, force: true })
  forgetLeftover(configDir, id)
}
