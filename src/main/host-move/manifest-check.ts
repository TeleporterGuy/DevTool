import path from 'path'
import { MOVE_MANIFEST_VERSION, type MoveManifest } from '../../shared/host-move'
import type { MoveGit } from './git'
import { isSafeMovePath } from './pack-format'
import { MOVE_SECRETS_ENTRY } from './secrets'
import { PROJECT_SECRETS_PER_PROJECT_MAX } from '../../shared/project-secrets'

/**
 * A pack comes from another host, so the target trusts nothing in its manifest:
 * every path must stay inside the target folder or the staging folder, every
 * name git sees must be one git takes as a name (never an option), and every
 * session must land inside its agent's own folder.
 */

/**
 * Code points HFS+ ignores in names (git's `is_hfs_dotgit`): zero-width and
 * direction marks, and U+FEFF. `.g\u200cit` is `.git` on a Mac.
 */
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

/**
 * A path component git would read as its own metadata folder: `.git` in any
 * case, with what NTFS drops (trailing dots and spaces, an `:stream` suffix),
 * HFS+'s ignorable code points, and NTFS's short name `GIT~1`. A name with `:`
 * at all is refused too, since NTFS reads it as an alternate data stream.
 */
export function isGitDirName(name: string): boolean {
  if (name.includes(':')) return true
  const folded = name.normalize('NFC').replace(HFS_IGNORABLE, '').replace(/[.\s]+$/, '').toLowerCase()
  return folded === '.git' || /^git~\d+$/.test(folded)
}

/** A relative POSIX path with no `.git` component. */
export function hasGitComponent(p: string): boolean {
  return p.split('/').some(isGitDirName)
}

/** A single path segment: no separators, not `.`/`..` (agent slugs do start with `-`, so that is allowed). */
export function isSafeSegment(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && name !== '.' && name !== '..' &&
    !/[/\\\0]/.test(name)
}

/** `child` is `parent` or below it. */
export function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const REPO_KEY = /^(main|wt-\d{1,4})$/

function fail(what: string): never {
  throw new Error(`The move pack is not valid: ${what}`)
}

function checkEntry(entry: unknown, what: string, prefix?: string): void {
  if (typeof entry !== 'string' || !isSafeMovePath(entry)) fail(`${what} has an unsafe path`)
  if (prefix && !entry.startsWith(prefix)) fail(`${what} is outside ${prefix}`)
}

async function checkBranchName(git: MoveGit, cwd: string, name: unknown, what: string): Promise<void> {
  if (typeof name !== 'string' || !name || name.startsWith('-')) fail(`${what} is not a branch name`)
  const ok = await git.maybe(['check-ref-format', '--branch', name], cwd)
  if (ok !== name) fail(`${what} "${name}" is not a branch name`)
}

async function checkRefName(git: MoveGit, cwd: string, ref: unknown, what: string): Promise<void> {
  if (typeof ref !== 'string' || !ref.startsWith('refs/')) fail(`${what} is not a ref`)
  if ((await git.run(['check-ref-format', ref], cwd)).code !== 0) fail(`${what} "${ref}" is not a ref`)
}

/**
 * Throws unless every value of `m` the apply job hands to git or the file system
 * is safe. `cwd` is any folder git can run in (for `check-ref-format`).
 */
export async function checkManifest(m: MoveManifest, moveId: string, git: MoveGit, cwd: string): Promise<void> {
  if (!m || typeof m !== 'object') fail('no manifest')
  if (m.v !== MOVE_MANIFEST_VERSION) fail(`unknown version ${String(m.v)}`)
  if (m.moveId !== moveId) fail('it belongs to another move')
  checkEntry(m.project, 'project.json')
  checkEntry(m.archive, 'archive.json')
  if (m.notes !== undefined) checkEntry(m.notes, 'notes.json')
  if (m.bundle !== undefined) checkEntry(m.bundle, 'the bundle', 'git/')
  if (m.secrets !== undefined) {
    if (!m.secrets || typeof m.secrets !== 'object' || m.secrets.entry !== MOVE_SECRETS_ENTRY) fail('bad secrets entry')
    if (!Number.isInteger(m.secrets.count) || m.secrets.count < 1 || m.secrets.count > PROJECT_SECRETS_PER_PROJECT_MAX) fail('bad secrets count')
  }
  if (m.stash !== undefined && !SHA.test(m.stash)) fail('the stash is not a commit id')
  if (m.stashMessage !== undefined && (typeof m.stashMessage !== 'string' || m.stashMessage.length > 1000)) fail('bad stash message')

  if (!Array.isArray(m.remotes)) fail('no remotes')
  for (const remote of m.remotes) {
    if (typeof remote?.name !== 'string' || !REMOTE_NAME.test(remote.name)) fail(`bad remote name ${String(remote?.name)}`)
    if (typeof remote.url !== 'string' || !remote.url || remote.url.startsWith('-') || /[\0\n\r]/.test(remote.url)) fail(`bad URL for remote ${remote.name}`)
    // `ext::` runs a command; git refuses it by default, and the apply's git config says so again.
    if (/^ext::/i.test(remote.url)) fail(`remote ${remote.name} uses the ext transport`)
  }
  if (m.cloneRemote !== undefined && !m.remotes.some(r => r.name === m.cloneRemote)) fail('the clone remote is not listed')

  if (!Array.isArray(m.branches)) fail('no branches')
  for (const branch of m.branches) {
    await checkBranchName(git, cwd, branch?.name, 'a branch')
    if (typeof branch.tip !== 'string' || !SHA.test(branch.tip)) fail(`branch ${branch.name} has no commit id`)
    if (branch.upstreamRemote !== undefined && (typeof branch.upstreamRemote !== 'string' || !REMOTE_NAME.test(branch.upstreamRemote))) fail(`bad upstream remote of ${branch.name}`)
    if (branch.upstreamMerge !== undefined) await checkRefName(git, cwd, branch.upstreamMerge, `the upstream of ${branch.name}`)
  }

  if (!Array.isArray(m.repos) || m.repos.filter(r => r?.key === 'main').length !== 1) fail('it needs exactly one main folder')
  const keys = new Set<string>()
  const rels = new Set<string>()
  for (const repo of m.repos) {
    if (typeof repo.key !== 'string' || !REPO_KEY.test(repo.key) || keys.has(repo.key)) fail(`bad repo key ${String(repo.key)}`)
    keys.add(repo.key)
    if (typeof repo.dir !== 'string' || !path.isAbsolute(repo.dir) || repo.dir === path.parse(repo.dir).root) fail(`bad source folder for ${repo.key}`)
    if (repo.key === 'main') {
      if (repo.targetRel !== '') fail('the main folder must map to the target folder')
    } else {
      if (typeof repo.targetRel !== 'string' || !isSafeMovePath(repo.targetRel) || !repo.targetRel.startsWith('.worktrees/') || hasGitComponent(repo.targetRel)) {
        fail(`worktree ${repo.key} must go under .worktrees/`)
      }
    }
    if (rels.has(repo.targetRel)) fail(`two repos go to ${repo.targetRel || 'the target folder'}`)
    rels.add(repo.targetRel)
    if (repo.branch !== null) await checkBranchName(git, cwd, repo.branch, `the branch of ${repo.key}`)
    if (repo.head !== null && (typeof repo.head !== 'string' || !SHA.test(repo.head))) fail(`bad HEAD for ${repo.key}`)
    if (repo.stagedDiff !== undefined) checkEntry(repo.stagedDiff, `${repo.key}'s staged diff`, `repos/${repo.key}/`)
    if (repo.unstagedDiff !== undefined) checkEntry(repo.unstagedDiff, `${repo.key}'s diff`, `repos/${repo.key}/`)
    if (repo.files !== undefined) checkEntry(repo.files, `${repo.key}'s files`, `repos/${repo.key}/`)
  }

  if (!Array.isArray(m.sessions)) fail('no sessions')
  for (const session of m.sessions) {
    if (!['claude', 'pi', 'codex'].includes(session?.kind)) fail('unknown session kind')
    checkEntry(session.entry, `session ${String(session.sessionId)}`, 'sessions/')
    if (session.sidecar !== undefined) checkEntry(session.sidecar, `session ${String(session.sessionId)}'s folder`, 'sessions/')
    if (!isSafeSegment(session.name) || !session.name.endsWith('.jsonl')) fail(`bad session file name ${String(session.name)}`)
    if (session.kind === 'codex') {
      if (typeof session.folder !== 'string' || !isSafeMovePath(session.folder) || !/^(sessions|archived_sessions)(\/|$)/.test(session.folder)) fail(`bad Codex folder ${String(session.folder)}`)
    } else if (!isSafeSegment(session.folder)) {
      fail(`bad session folder ${String(session.folder)}`)
    }
    if (session.cwd !== null && typeof session.cwd !== 'string') fail('bad session cwd')
  }
}
