import fs from 'fs'
import path from 'path'
import type { ProjectArchive } from '../../shared/archive'
import { MOVE_MANIFEST_VERSION, type MoveChoices, type MoveManifest, type MoveManifestRepo, type MoveManifestSession } from '../../shared/host-move'
import type { Project } from '../../shared/types'
import { GitError } from '../git-runner'
import { MoveGit, type MoveHostEnv } from './git'
import { writeMovePack, type MovePackSource } from './pack-format'
import { changedPathCount, inspectMove, withoutSealedCopies } from './scan'
import type { MovedProjectSecret } from '../secrets/project-secret-store'
import { MOVE_SECRETS_ENTRY, sealMoveSecrets, sealedProjectFiles } from './secrets'

/**
 * The source half of a move: everything the target can't get from the git
 * remote, in one pack file (`pack-format.ts`) under
 * `<configDir>/moves/<moveId>/pack.dtmove`:
 *
 *     manifest.json            MoveManifest (src/shared/host-move.ts)
 *     project.json, archive.json, notes.json   the records as they are here
 *     git/delta.bundle         commits the clone remote lacks, refs/stash too (or the whole repo)
 *     repos/<key>/staged.diff  `git diff --binary --cached`
 *     repos/<key>/unstaged.diff `git diff --binary`
 *     repos/<key>/files/...    the chosen untracked and ignored files
 *     sessions/<n>/<file>      agent sessions (+ `sidecar/` for Claude's folder)
 *     secrets.sealed           the project's secrets, sealed to the target host (`secrets.ts`)
 *
 * Paths are not rewritten here: the target knows where things land.
 */

export interface PackMoveOptions {
  moveId: string
  configDir: string
  project: Project
  archive: ProjectArchive
  /** The project's notes, carried as they are. */
  notes?: unknown
  choices: MoveChoices
  host: MoveHostEnv
  /**
   * The project's secrets and the target host's X25519 key to seal them to.
   * Their project-path files are then left out of the files (a task's folder
   * holds delivered copies), since they travel sealed.
   */
  secrets?: { list: readonly MovedProjectSecret[]; recipient: Uint8Array; kemPub?: string }
}

export interface PackMoveResult {
  file: string
  bytes: number
  sha256: string
  manifest: MoveManifest
}

const MOVE_ID = /^[A-Za-z0-9_-]{1,64}$/

export function isMoveId(moveId: string): boolean {
  return MOVE_ID.test(moveId)
}

/** `<configDir>/moves/<moveId>`: a move's staging folder on either host. */
export function moveStagingDir(configDir: string, moveId: string): string {
  if (!isMoveId(moveId)) throw new Error(`bad move id: ${moveId}`)
  return path.join(configDir, 'moves', moveId)
}

/**
 * The move's staging folder, made owner-only (`moves/` too): a pack carries
 * `.env` files and agent transcripts, so nobody else on the host may read it.
 */
export function ensureMoveStaging(configDir: string, moveId: string): string {
  const dir = moveStagingDir(configDir, moveId)
  for (const d of [path.dirname(dir), dir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') fs.chmodSync(d, 0o700)
  }
  return dir
}

export function movePackFile(configDir: string, moveId: string): string {
  return path.join(moveStagingDir(configDir, moveId), 'pack.dtmove')
}

/** Every file and symlink under `dir`, as pack sources below `prefix`. */
function treeSources(dir: string, prefix: string): MovePackSource[] {
  const out: MovePackSource[] = []
  const walk = (abs: string, rel: string) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const child = path.join(abs, name)
      const childRel = `${rel}/${name}`
      const stat = fs.lstatSync(child)
      if (stat.isDirectory()) walk(child, childRel)
      else if (stat.isSymbolicLink()) out.push({ p: childRel, link: fs.readlinkSync(child) })
      else if (stat.isFile()) out.push({ p: childRel, file: child, mode: stat.mode })
    }
  }
  walk(dir, prefix)
  return out
}

/** Diff flags that always produce something `git apply -p1` takes, whatever the user's diff config says. */
const DIFF_FLAGS = ['--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/']

export async function packMove(options: PackMoveOptions): Promise<PackMoveResult> {
  const { moveId, configDir, project, archive, choices, host } = options
  const staging = moveStagingDir(configDir, moveId)
  const inspection = await inspectMove(project, archive, host, choices)
  const { scan } = inspection
  if (scan.blockers.length > 0) throw new Error(scan.blockers.join(' '))
  const sealed = options.secrets && options.secrets.list.length > 0 ? options.secrets : null
  if (sealed) withoutSealedCopies(scan.repos, sealedProjectFiles(sealed.list))

  ensureMoveStaging(configDir, moveId)
  const work = path.join(staging, 'work')
  fs.rmSync(work, { recursive: true, force: true })
  fs.mkdirSync(work, { recursive: true })
  const git = new MoveGit(host)
  const sources: MovePackSource[] = []
  const fullBundle = scan.git && (!!choices.fullBundle || !scan.cloneRemote)

  try {
    let bundle: string | undefined
    if (scan.git) {
      const file = path.join(work, 'delta.bundle')
      const revs = fullBundle
        ? ['--all']
        : ['--branches', '--tags', ...(inspection.stash ? ['refs/stash'] : []), '--not', `--remotes=${scan.cloneRemote!.name}`]
      const result = await git.run(['bundle', 'create', file, ...revs], scan.sourceDir)
      if (result.code === 0) {
        bundle = 'git/delta.bundle'
        sources.push({ p: bundle, file })
      } else if (!/empty bundle/i.test(result.stderr)) {
        throw new GitError(['bundle', 'create'], result)
      }
      // Else the remote has every commit: nothing to send.
    }

    const repos: MoveManifestRepo[] = []
    for (const repo of scan.repos) {
      const entry: MoveManifestRepo = {
        key: repo.key, dir: repo.dir, targetRel: repo.targetRel, branch: repo.branch, head: repo.head, fileCount: 0, statusCount: 0
      }
      if (scan.git) {
        for (const [field, args] of [['stagedDiff', ['--cached']], ['unstagedDiff', []]] as const) {
          const name = field === 'stagedDiff' ? 'staged.diff' : 'unstaged.diff'
          const file = path.join(work, `${repo.key}.${name}`)
          await git.out(['diff', ...DIFF_FLAGS, ...args, `--output=${file}`], repo.dir)
          if (fs.statSync(file).size > 0) {
            entry[field] = `repos/${repo.key}/${name}`
            sources.push({ p: entry[field]!, file })
          }
        }
        entry.statusCount = changedPathCount(repo)
      }
      if (repo.items.length > 0) {
        entry.files = `repos/${repo.key}/files`
        entry.fileCount = repo.items.length
        for (const item of repo.items) {
          const p = `${entry.files}/${item.rel}`
          sources.push(item.link !== undefined ? { p, link: item.link } : { p, file: item.abs, mode: item.mode })
        }
      }
      repos.push(entry)
    }

    const sessions: MoveManifestSession[] = inspection.sessions.map((session, i) => {
      const entry = `sessions/${i}/${session.name}`
      sources.push({ p: entry, file: session.file, mode: 0o600 })
      let sidecar: string | undefined
      if (session.sidecar) {
        sidecar = `sessions/${i}/sidecar`
        sources.push(...treeSources(session.sidecar, sidecar))
      }
      return {
        kind: session.kind, sessionId: session.sessionId, entry, name: session.name, folder: session.folder, cwd: session.cwd,
        ...(sidecar ? { sidecar } : {})
      }
    })

    sources.push({ p: 'project.json', data: JSON.stringify(project) })
    sources.push({ p: 'archive.json', data: JSON.stringify(archive) })
    if (options.notes !== undefined) sources.push({ p: 'notes.json', data: JSON.stringify(options.notes) })
    if (sealed) sources.push({ p: MOVE_SECRETS_ENTRY, data: sealMoveSecrets(project.id, sealed.list, sealed.recipient, sealed.kemPub), mode: 0o600 })

    const manifest: MoveManifest = {
      v: MOVE_MANIFEST_VERSION,
      moveId,
      createdAt: Date.now(),
      projectId: project.id,
      projectName: project.name,
      sourceDir: scan.sourceDir,
      sourceHome: scan.sourceHome,
      git: scan.git,
      remotes: scan.remotes,
      ...(scan.cloneRemote ? { cloneRemote: scan.cloneRemote.name } : {}),
      fullBundle,
      ...(bundle ? { bundle } : {}),
      ...(inspection.stash && bundle ? { stash: inspection.stash.sha, stashMessage: inspection.stash.message } : {}),
      branches: inspection.branchRefs,
      repos,
      sessions,
      project: 'project.json',
      archive: 'archive.json',
      ...(options.notes !== undefined ? { notes: 'notes.json' } : {}),
      ...(sealed ? { secrets: { entry: MOVE_SECRETS_ENTRY, count: sealed.list.length } } : {})
    }
    // The manifest first, so a reader can look at it before the rest.
    sources.unshift({ p: 'manifest.json', data: JSON.stringify(manifest, null, 2) })

    const file = movePackFile(configDir, moveId)
    const { bytes, sha256 } = await writeMovePack(file, sources)
    return { file, bytes, sha256, manifest }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}
