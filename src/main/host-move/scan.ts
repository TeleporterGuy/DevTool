import fs from 'fs'
import path from 'path'
import type { ProjectArchive } from '../../shared/archive'
import {
  MOVE_FILE_CAP_BYTES, defaultMoveTarget, isGroupChosen, moveSkipPattern,
  type MoveBranchInfo, type MoveBranchRef, type MoveChange, type MoveChoices, type MoveFileGroup,
  type MoveRemote, type MoveRepoScan, type MoveScan
} from '../../shared/host-move'
import type { Project, Stream, Task } from '../../shared/types'
import { MoveGit, type MoveHostEnv } from './git'
import { isSealedCopy } from './secrets'
import { findMoveSessions, moveSessionRoots, projectSessionRefs, treeBytes, type FoundSession } from './sessions'

/**
 * The source half's look at a project before it moves: its repository (main
 * folder + every worktree), what the remote lacks, the uncommitted changes, the
 * untracked and ignored files with sizes, and the agent sessions its tabs use.
 * `scanMove` is the preview the dialog shows; the pack (`pack.ts`) runs the
 * same inspection again after the project has gone quiet, so it carries what is
 * there then, filtered by the user's choices.
 */

/** One untracked or ignored file (or symlink) that would travel. */
export interface MoveFileItem {
  /** POSIX path relative to its repo folder. */
  rel: string
  abs: string
  kind: 'untracked' | 'ignored'
  link?: string
  size: number
  mode: number
  /** The group it belongs to (what the user ticks). */
  groupId: string
}

export interface InspectedRepo extends MoveRepoScan {
  items: MoveFileItem[]
}

export interface MoveInspection {
  scan: Omit<MoveScan, 'repos'> & { repos: InspectedRepo[] }
  sessions: FoundSession[]
  branchRefs: MoveBranchRef[]
  stash: { sha: string; message: string } | null
}

interface WorktreeEntry {
  path: string
  head: string | null
  branch: string | null
  prunable: boolean
}

function parseWorktrees(out: string): WorktreeEntry[] {
  const list: WorktreeEntry[] = []
  let current: WorktreeEntry | null = null
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: null, branch: null, prunable: false }
      list.push(current)
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice(5)
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, '')
    } else if (current && line.startsWith('prunable')) {
      current.prunable = true
    }
  }
  return list
}

function realpath(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

/** The worktree folders the project's streams and tasks name, open and archived. */
function projectWorkspacePaths(project: Project, archive: ProjectArchive): string[] {
  const out = new Set<string>()
  const task = (t: Task) => { if (t.workspace?.worktreePath) out.add(t.workspace.worktreePath) }
  const stream = (s: Stream) => {
    if (s.workspace?.worktreePath) out.add(s.workspace.worktreePath)
    s.tasks.forEach(task)
  }
  project.streams.forEach(stream)
  for (const entry of archive.tasks) task(entry.task)
  for (const entry of archive.streams) {
    stream(entry.stream)
    for (const done of entry.doneTasks) task(done.task)
  }
  return [...out]
}

/** `git status --porcelain -z` split into staged and unstaged changes (untracked files are listed separately). */
export function parseStatus(out: string): { staged: MoveChange[]; unstaged: MoveChange[] } {
  const staged: MoveChange[] = []
  const unstaged: MoveChange[] = []
  const parts = out.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    const file = entry.slice(3)
    // A rename or copy is followed by its old path.
    if (x === 'R' || x === 'C') i++
    if (x === '?' || x === '!') continue
    if (x !== ' ') staged.push({ status: x, path: file })
    if (y !== ' ') unstaged.push({ status: y, path: file })
  }
  return { staged, unstaged }
}

/** Paths with a staged or unstaged change: what `git status --untracked-files=no` lists once each. */
export function changedPathCount(changes: { staged: MoveChange[]; unstaged: MoveChange[] }): number {
  return new Set([...changes.staged, ...changes.unstaged].map(change => change.path)).size
}

interface WalkContext {
  repoKey: string
  root: string
  /** Paths (relative, POSIX) never listed: other worktrees, `.worktrees`. */
  exclude: Set<string>
  /**
   * Paths git listed as ignored: skipped while walking an untracked folder (git
   * collapses `.claude/` to one entry even when `.claude/settings.local.json` in
   * it is ignored), so the ignored walk lists them once.
   */
  ignored?: Set<string>
  choices: MoveChoices | null
  groups: Map<string, MoveFileGroup>
  items: MoveFileItem[]
  /** Paths already visited, so no file is counted or carried twice. */
  seen: Set<string>
}

/** Whether a folder above `rel` is in `listed` (it is walked under that folder). */
function hasListedAncestor(rel: string, listed: Set<string>): boolean {
  for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) {
    if (listed.has(rel.slice(0, i))) return true
  }
  return false
}

function groupFor(ctx: WalkContext, kind: MoveFileItem['kind'], groupPath: string, skipped?: MoveFileGroup['skipped']): MoveFileGroup {
  const id = `${ctx.repoKey}:${kind}:${groupPath}`
  let group = ctx.groups.get(id)
  if (!group) {
    group = { id, path: groupPath, kind, files: 0, bytes: 0, ...(skipped ? { skipped } : {}) }
    ctx.groups.set(id, group)
  }
  return group
}

function countFiles(p: string): number {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(p)
  } catch {
    return 0
  }
  if (!stat.isDirectory()) return 1
  let n = 0
  for (const name of fs.readdirSync(p)) n += countFiles(path.join(p, name))
  return n
}

/** A folder git lists below the top level gets its own tickbox from this size (1 MiB). */
const MOVE_OWN_GROUP_BYTES = 1024 * 1024

/**
 * Lists `rel` (a file or a folder git called untracked or ignored) into groups
 * and, for what is chosen, items. `carry` is set below a skipped item the user
 * ticked back: everything under it goes, without the denylist or the cap.
 */
function visit(ctx: WalkContext, rel: string, kind: MoveFileItem['kind'], carry: MoveFileGroup | null, home?: string): void {
  if (ctx.exclude.has(rel)) return
  if (kind === 'untracked' && ctx.ignored?.has(rel)) return
  if (ctx.seen.has(rel)) return
  ctx.seen.add(rel)
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  // Another repository's metadata is never carried (a nested clone's files are).
  if (name === '.git') return
  const abs = path.join(ctx.root, ...rel.split('/'))
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(abs)
  } catch {
    return
  }
  let group = carry
  if (!group) {
    const pattern = moveSkipPattern(rel)
    if (pattern) {
      const skipped = groupFor(ctx, kind, pattern, 'denylist')
      skipped.places = (skipped.places ?? 0) + 1
      skipped.files += countFiles(abs)
      skipped.bytes += treeBytes(abs)
      if (!ctx.choices || !isGroupChosen(skipped, ctx.choices)) return
      group = skipped
    } else if (stat.isFile() && stat.size > MOVE_FILE_CAP_BYTES) {
      const big = groupFor(ctx, kind, rel, 'too-large')
      big.files += 1
      big.bytes += stat.size
      if (!ctx.choices || !isGroupChosen(big, ctx.choices)) return
      group = big
    }
  }
  // The group a travelling file joins: its top-level folder, or a big folder git listed deeper down.
  const groupPath = home ?? (rel.includes('/') && stat.isDirectory() && treeBytes(abs) >= MOVE_OWN_GROUP_BYTES ? rel : rel.split('/')[0])
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(abs).sort()) visit(ctx, `${rel}/${child}`, kind, group, groupPath)
    return
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) return
  const own = group ?? groupFor(ctx, kind, groupPath)
  if (!carry && !own.skipped) {
    own.files += 1
    own.bytes += stat.size
  }
  if (ctx.choices && !isGroupChosen(own, ctx.choices)) return
  ctx.items.push({
    rel, abs, kind, size: stat.isSymbolicLink() ? 0 : stat.size, mode: stat.mode & 0o777, groupId: own.id,
    ...(stat.isSymbolicLink() ? { link: fs.readlinkSync(abs) } : {})
  })
}

/** `git ls-files --others` (untracked, or ignored) with folders collapsed. */
async function listOthers(git: MoveGit, dir: string, ignored: boolean): Promise<string[]> {
  const args = ['ls-files', '--others', '--exclude-standard', '--directory', '-z', ...(ignored ? ['--ignored'] : [])]
  const out = await git.out(args, dir)
  return out.split('\0').filter(Boolean).map(p => p.replace(/\/$/, ''))
}

async function walkRepoFiles(
  git: MoveGit | null,
  repoKey: string,
  dir: string,
  exclude: Set<string>,
  choices: MoveChoices | null
): Promise<{ groups: MoveFileGroup[]; items: MoveFileItem[] }> {
  const ctx: WalkContext = { repoKey, root: dir, exclude, choices, groups: new Map(), items: [], seen: new Set() }
  if (git) {
    const untracked = await listOthers(git, dir, false)
    const ignored = await listOthers(git, dir, true)
    ctx.ignored = new Set(ignored)
    for (const rel of untracked) visit(ctx, rel, 'untracked', null)
    // git can list an ignored folder and a file in it (`.claude/` and
    // `.claude/settings.local.json`): the file is walked under the folder.
    for (const rel of ignored) if (!hasListedAncestor(rel, ctx.ignored)) visit(ctx, rel, 'ignored', null)
  } else {
    for (const name of fs.readdirSync(dir).sort()) visit(ctx, name, 'untracked', null)
  }
  const groups = [...ctx.groups.values()].sort((a, b) => a.path.localeCompare(b.path))
  return { groups, items: ctx.items }
}

async function diskUsage(git: MoveGit, dir: string, revs: string[]): Promise<number> {
  const out = await git.maybe(['rev-list', '--objects', '--disk-usage', ...revs], dir)
  const n = out ? Number(out) : NaN
  return Number.isFinite(n) ? n : 0
}

function blocked(project: Project, host: MoveHostEnv, blockers: string[]): MoveInspection {
  return {
    scan: {
      projectId: project.id, projectName: project.name, sourceDir: project.directory, sourceHome: host.homeDir,
      defaultTarget: defaultMoveTarget(project.directory, host.homeDir), git: false, remotes: [], cloneRemote: null,
      branches: [], stashCount: 0, repos: [], sessions: [], missingSessions: [], deltaBytes: 0, fullBundleBytes: 0,
      warnings: [], blockers
    },
    sessions: [], branchRefs: [], stash: null
  }
}

/**
 * Looks at the project as {@link scanMove} does. With `choices`, also lists the
 * files that would travel under them (each repo's `items`).
 */
export async function inspectMove(
  project: Project,
  archive: ProjectArchive,
  host: MoveHostEnv,
  choices: MoveChoices | null = null
): Promise<MoveInspection> {
  const dir = project.directory
  if (project.ssh || project.shellCommand || !dir) return blocked(project, host, ['Only a project with a folder on this host can move this way.'])
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return blocked(project, host, [`The folder ${dir} is gone.`])

  const git = new MoveGit(host)
  const warnings: string[] = []
  const blockers: string[] = []
  const realDir = realpath(dir)
  const top = await git.maybe(['rev-parse', '--show-toplevel'], dir)
  const isGit = top !== null && top !== ''
  if (isGit && realpath(top) !== realDir) {
    return blocked(project, host, [`This folder is inside the git repository at ${top}; move that repository instead.`])
  }

  let remotes: MoveRemote[] = []
  let cloneRemote: MoveRemote | null = null
  const branches: MoveBranchInfo[] = []
  const branchRefs: MoveBranchRef[] = []
  let stash: { sha: string; message: string } | null = null
  let stashCount = 0
  let unpushedCommits = 0
  const repos: InspectedRepo[] = []
  let worktrees: WorktreeEntry[] = []

  if (isGit) {
    const remoteLines = (await git.out(['remote', '-v'], dir)).split('\n')
    const seen = new Map<string, string>()
    for (const line of remoteLines) {
      const match = /^(\S+)\t(.+) \(fetch\)$/.exec(line)
      if (match && !seen.has(match[1])) seen.set(match[1], match[2])
    }
    remotes = [...seen].map(([name, url]) => ({ name, url }))
    cloneRemote = remotes.find(r => r.name === 'origin') ?? remotes[0] ?? null
    const notRemote = cloneRemote ? ['--not', `--remotes=${cloneRemote.name}`] : []

    const refs = await git.out(['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads'], dir)
    for (const line of refs.split('\n').filter(Boolean)) {
      const [name, tip, upstream, remoteName, remoteRef] = line.split('\0')
      let ahead: number | null = null
      if (upstream && await git.maybe(['rev-parse', '--verify', '-q', `${upstream}^{commit}`], dir)) {
        ahead = Number(await git.out(['rev-list', '--count', `${upstream}..${tip}`], dir))
      }
      const unpushed = Number(await git.out(['rev-list', '--count', tip, ...notRemote], dir))
      branches.push({ name, tip, upstream: upstream || null, ahead, unpushed })
      branchRefs.push({ name, tip, ...(remoteName ? { upstreamRemote: remoteName } : {}), ...(remoteRef ? { upstreamMerge: remoteRef } : {}) })
    }
    if (branches.length > 0) unpushedCommits = Number(await git.out(['rev-list', '--count', '--branches', ...notRemote], dir))

    const stashes = (await git.maybe(['stash', 'list', '--format=%H%x00%gs'], dir)) ?? ''
    const stashLines = stashes.split('\n').filter(Boolean)
    stashCount = stashLines.length
    if (stashLines[0]) {
      const [sha, message] = stashLines[0].split('\0')
      stash = { sha, message: message ?? '' }
    }
    if (stashCount > 1) warnings.push(`Only the newest of ${stashCount} stashes comes along.`)
    if (fs.existsSync(path.join(dir, '.gitmodules'))) warnings.push('Submodules are cloned again on the target; commits only in a submodule here don\'t come along.')
    if ((await git.maybe(['rev-parse', '--is-shallow-repository'], dir)) === 'true') warnings.push('This is a shallow clone; sending the whole repository needs a full one.')
    try {
      if (/filter=lfs/.test(fs.readFileSync(path.join(dir, '.gitattributes'), 'utf8'))) warnings.push('Git LFS files come from the remote; LFS objects only on this host don\'t come along.')
    } catch {
      // No attributes.
    }

    worktrees = parseWorktrees(await git.out(['worktree', 'list', '--porcelain'], dir))
  }

  // The main folder, then every live worktree; one outside the folder goes to `.worktrees/<name>` on the target.
  const known = projectWorkspacePaths(project, archive)
  const targetRels = new Set<string>([''])
  const worktreeDirs: { key: string; dir: string; targetRel: string; head: string | null; branch: string | null }[] = []
  const mainEntry = worktrees[0]
  worktreeDirs.push({ key: 'main', dir, targetRel: '', head: mainEntry?.head ?? null, branch: mainEntry?.branch ?? null })
  for (const [i, wt] of worktrees.slice(1).entries()) {
    if (wt.prunable || !fs.existsSync(wt.path)) {
      warnings.push(`The worktree ${wt.path} is gone and stays behind.`)
      continue
    }
    const real = realpath(wt.path)
    const spelled = known.find(p => realpath(p) === real)
    let wtDir: string
    let targetRel: string
    if (isInside(real, realDir)) {
      const rel = toPosix(path.relative(realDir, real))
      wtDir = spelled ?? path.join(dir, rel)
      targetRel = rel
    } else {
      wtDir = spelled ?? wt.path
      const base = path.basename(real)
      targetRel = `.worktrees/${base}`
      for (let n = 2; targetRels.has(targetRel); n++) targetRel = `.worktrees/${base}-${n}`
    }
    targetRels.add(targetRel)
    worktreeDirs.push({ key: `wt-${i + 1}`, dir: wtDir, targetRel, head: wt.head, branch: wt.branch })
  }
  for (const p of known) {
    if (!worktreeDirs.some(w => realpath(w.dir) === realpath(p)) && fs.existsSync(p)) warnings.push(`${p} is not a worktree of this repository and stays behind.`)
  }

  let diffBytes = 0
  for (const wt of worktreeDirs) {
    let staged: MoveChange[] = []
    let unstaged: MoveChange[] = []
    if (isGit) {
      ({ staged, unstaged } = parseStatus(await git.out(['status', '--porcelain=v1', '-z', '--untracked-files=no'], wt.dir)))
      for (const args of [['diff', '--binary', '--cached'], ['diff', '--binary']]) {
        diffBytes += Buffer.byteLength((await git.maybe(args, wt.dir)) ?? '')
      }
    }
    // Worktrees inside the main folder are listed as their own repos, never as its files.
    const exclude = new Set<string>()
    if (wt.key === 'main') {
      exclude.add('.worktrees')
      for (const other of worktreeDirs) if (other.key !== 'main' && isInside(realpath(other.dir), realDir)) exclude.add(toPosix(path.relative(realDir, realpath(other.dir))))
    }
    const { groups, items } = await walkRepoFiles(isGit ? git : null, wt.key, wt.dir, exclude, choices)
    repos.push({ key: wt.key, dir: wt.dir, targetRel: wt.targetRel, branch: wt.branch, head: wt.head, staged, unstaged, groups, items })
  }

  const roots = moveSessionRoots(host)
  const { found, missing } = findMoveSessions(projectSessionRefs(project, archive), roots, worktreeDirs.map(w => w.dir))

  let fullBundleBytes = 0
  let deltaBundleBytes = 0
  if (isGit) {
    fullBundleBytes = await diskUsage(git, dir, ['--all'])
    const tips = ['--branches', '--tags', ...(stash ? ['refs/stash'] : [])]
    deltaBundleBytes = cloneRemote ? await diskUsage(git, dir, [...tips, '--not', `--remotes=${cloneRemote.name}`]) : fullBundleBytes
  }
  const fileBytes = repos.reduce((sum, repo) => sum + repo.groups.filter(g => isGroupChosen(g, choices ?? {})).reduce((s, g) => s + g.bytes, 0), 0)
  const sessionBytes = found.reduce((sum, s) => sum + s.bytes, 0)
  const recordBytes = Buffer.byteLength(JSON.stringify(project)) + Buffer.byteLength(JSON.stringify(archive))

  return {
    scan: {
      projectId: project.id,
      projectName: project.name,
      sourceDir: dir,
      sourceHome: host.homeDir,
      defaultTarget: defaultMoveTarget(dir, host.homeDir),
      git: isGit,
      remotes,
      cloneRemote,
      branches,
      unpushedCommits,
      stashCount,
      repos,
      sessions: found.map(s => ({ kind: s.kind, sessionId: s.sessionId, file: s.file, bytes: s.bytes })),
      missingSessions: missing,
      deltaBytes: diffBytes + fileBytes + sessionBytes + recordBytes + deltaBundleBytes,
      fullBundleBytes,
      warnings,
      blockers
    },
    sessions: found,
    branchRefs,
    stash
  }
}

/**
 * Drops from each repo's items the delivered copies of the project's file
 * secrets (`sealed`: relative target → sha256, from `sealedProjectFiles`): a
 * regular file at the secret's target whose content is the secret's. They
 * travel sealed instead of in clear; a file there with other content still goes.
 */
export function withoutSealedCopies(repos: InspectedRepo[], sealed: ReadonlyMap<string, string>): void {
  if (sealed.size === 0) return
  for (const repo of repos) {
    repo.items = repo.items.filter(item => item.link !== undefined || !isSealedCopy(sealed, item.rel, () => {
      try {
        return fs.readFileSync(item.abs)
      } catch {
        return null
      }
    }))
  }
}

/** The preview of moving `project` off this host. */
export async function scanMove(project: Project, archive: ProjectArchive, host: MoveHostEnv): Promise<MoveScan> {
  const { scan } = await inspectMove(project, archive, host)
  return { ...scan, repos: scan.repos.map(({ items: _items, ...repo }) => repo) }
}
