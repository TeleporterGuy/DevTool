import fs from 'fs'
import path from 'path'
import type { ProjectArchive } from '../../shared/archive'
import type { MoveManifestSession, MoveSessionKind } from '../../shared/host-move'
import type { Project, Tab, Task } from '../../shared/types'
import { claudeProjectSlug, isClaudeSessionId } from '../ipc/agents'
import { localSessionRoots, piSessionDirName } from '../agent-session-move'
import { atomicWriteFileSync } from '../atomic-write'
import { rebasePath } from '../project-rename'
import type { MoveHostEnv } from './git'
import { isInsideDir, isSafeSegment } from './manifest-check'
import { isSafeMovePath } from './pack-format'

/**
 * The agent sessions a moving project takes along: every session id its tabs
 * (open and archived) refer to. Claude and Pi file them per directory
 * (`~/.claude/projects/<slug>/<id>.jsonl` plus a sidecar folder `<id>/`;
 * `<pi sessions>/--<slug>--/<ts>_<id>.jsonl`), Codex in one dated tree under
 * `CODEX_HOME` that `codex resume <id>` searches from anywhere. On the target a
 * session lands in the folder of its directory's new path, with the `cwd` fields
 * rewritten, and never over a file that is already there.
 */

export interface MoveSessionRoots {
  claudeProjects: string
  piSessions: string
  codexHome: string
}

export function moveSessionRoots(host: Pick<MoveHostEnv, 'homeDir' | 'env'>): MoveSessionRoots {
  return {
    ...localSessionRoots(host.homeDir, host.env),
    codexHome: host.env.CODEX_HOME || path.join(host.homeDir, '.codex')
  }
}

const KIND_OF_TAB: Partial<Record<Tab['type'], MoveSessionKind>> = {
  claude: 'claude', 'claude-chat': 'claude', pi: 'pi', 'pi-chat': 'pi', codex: 'codex', 'codex-chat': 'codex'
}

/** Every session the project's tabs refer to, open or archived, once each. */
export function projectSessionRefs(project: Project, archive: ProjectArchive): { kind: MoveSessionKind; sessionId: string }[] {
  const out = new Map<string, { kind: MoveSessionKind; sessionId: string }>()
  const addTask = (task: Task) => {
    for (const pane of task.panes) {
      for (const tab of pane.tabs) {
        const kind = KIND_OF_TAB[tab.type]
        if (!kind || !tab.sessionId || !isClaudeSessionId(tab.sessionId)) continue
        out.set(`${kind}:${tab.sessionId}`, { kind, sessionId: tab.sessionId })
      }
    }
  }
  for (const stream of project.streams) stream.tasks.forEach(addTask)
  for (const entry of archive.tasks) addTask(entry.task)
  for (const entry of archive.streams) {
    entry.stream.tasks.forEach(addTask)
    for (const done of entry.doneTasks) addTask(done.task)
  }
  return [...out.values()]
}

const HEAD_BYTES = 64 * 1024

/** The `cwd` a session file records near its start, if any. */
export function sessionFileCwd(file: string): string | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(HEAD_BYTES)
    const read = fs.readSync(fd, buffer, 0, HEAD_BYTES, 0)
    const match = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(buffer.subarray(0, read).toString('utf8'))
    return match ? (JSON.parse(match[1]) as string) : null
  } catch {
    return null
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

/** Bytes of a file or a folder tree (symlinks counted as themselves). */
export function treeBytes(p: string): number {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(p)
  } catch {
    return 0
  }
  if (!stat.isDirectory()) return stat.size
  let total = 0
  for (const name of fs.readdirSync(p)) total += treeBytes(path.join(p, name))
  return total
}

/** A session found on the source. */
export interface FoundSession {
  kind: MoveSessionKind
  sessionId: string
  file: string
  /** Claude's `<id>/` folder next to the file, when there is one. */
  sidecar?: string
  name: string
  /** Claude/Pi: the session folder's name. Codex: the file's folder relative to `CODEX_HOME`. */
  folder: string
  cwd: string | null
  bytes: number
}

function readdir(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/** Codex rollouts under `CODEX_HOME` (`sessions/`, `archived_sessions/`), by session id. */
function codexRollouts(codexHome: string): Map<string, string> {
  const byId = new Map<string, string>()
  const walk = (dir: string, depth: number) => {
    for (const name of readdir(dir)) {
      const full = path.join(dir, name)
      if (name.endsWith('.jsonl')) {
        const match = /([0-9a-fA-F-]{36})\.jsonl$/.exec(name)
        if (match && !byId.has(match[1].toLowerCase())) byId.set(match[1].toLowerCase(), full)
      } else if (depth < 4) {
        walk(full, depth + 1)
      }
    }
  }
  walk(path.join(codexHome, 'sessions'), 0)
  walk(path.join(codexHome, 'archived_sessions'), 0)
  return byId
}

/**
 * Finds each session's file: in the folder of one of `dirs` (the project's
 * folder and worktrees) first, else in any folder under the agent's root.
 */
export function findMoveSessions(
  refs: readonly { kind: MoveSessionKind; sessionId: string }[],
  roots: MoveSessionRoots,
  dirs: readonly string[]
): { found: FoundSession[]; missing: { kind: MoveSessionKind; sessionId: string }[] } {
  const found: FoundSession[] = []
  const missing: { kind: MoveSessionKind; sessionId: string }[] = []
  let codex: Map<string, string> | null = null
  const folderLists: Partial<Record<'claude' | 'pi', string[]>> = {}
  for (const ref of refs) {
    let file: string | null = null
    if (ref.kind === 'codex') {
      codex ??= codexRollouts(roots.codexHome)
      file = codex.get(ref.sessionId.toLowerCase()) ?? null
    } else {
      const root = ref.kind === 'claude' ? roots.claudeProjects : roots.piSessions
      const slug = ref.kind === 'claude' ? claudeProjectSlug : piSessionDirName
      const match = (folder: string): string | null => {
        if (ref.kind === 'claude') {
          const f = path.join(root, folder, `${ref.sessionId}.jsonl`)
          return fs.existsSync(f) ? f : null
        }
        const name = readdir(path.join(root, folder)).find(entry => entry.endsWith(`_${ref.sessionId}.jsonl`))
        return name ? path.join(root, folder, name) : null
      }
      const preferred = [...new Set(dirs.map(slug))]
      const all = (folderLists[ref.kind] ??= readdir(root))
      for (const folder of [...preferred, ...all.filter(f => !preferred.includes(f))]) {
        file = match(folder)
        if (file) break
      }
    }
    if (!file) {
      missing.push(ref)
      continue
    }
    const sidecarPath = ref.kind === 'claude' ? file.replace(/\.jsonl$/, '') : null
    const sidecar = sidecarPath && fs.existsSync(sidecarPath) && fs.lstatSync(sidecarPath).isDirectory() ? sidecarPath : undefined
    const folder = ref.kind === 'codex'
      ? path.relative(roots.codexHome, path.dirname(file)).split(path.sep).join('/')
      : path.basename(path.dirname(file))
    found.push({
      kind: ref.kind,
      sessionId: ref.sessionId,
      file,
      ...(sidecar ? { sidecar } : {}),
      name: path.basename(file),
      folder,
      cwd: sessionFileCwd(file),
      bytes: treeBytes(file) + (sidecar ? treeBytes(sidecar) : 0)
    })
  }
  return { found, missing }
}

/** Maps an old absolute path to the target's through the move's folder mapping. */
export type MovePathMapper = (p: string) => string

/** One JSONL line with every `cwd` value (at any depth) mapped. Lines that aren't JSON stay as they were. */
export function rewriteSessionLine(line: string, map: MovePathMapper): string {
  if (!line.includes('"cwd"')) return line
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return line
  }
  let changed = false
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!node || typeof node !== 'object') return node
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(node)) {
      if (key === 'cwd' && typeof item === 'string') {
        const next = map(item)
        if (next !== item) changed = true
        out[key] = next
      } else {
        out[key] = walk(item)
      }
    }
    return out
  }
  const next = walk(value)
  return changed ? JSON.stringify(next) : line
}

/** A session file's text with its `cwd` fields mapped. */
export function rewriteSessionText(text: string, map: MovePathMapper): string {
  return text.split('\n').map(line => rewriteSessionLine(line, map)).join('\n')
}

/**
 * Where a session goes on the target: the folder of the directory it ran in,
 * at its new path. Without a recorded `cwd` the folder name is matched against
 * the old folders' slugs; a folder nothing matches keeps its name.
 */
export function sessionTarget(
  session: MoveManifestSession,
  roots: MoveSessionRoots,
  map: MovePathMapper,
  oldDirs: readonly string[]
): { file: string; sidecar: string | null } {
  // The manifest came from another host: names are single segments, and the file lands inside its agent's folder.
  if (!isSafeSegment(session.name) || !session.name.endsWith('.jsonl')) throw new Error(`bad session file name ${session.name}`)
  if (session.kind === 'codex') {
    if (!isSafeMovePath(session.folder) || !/^(sessions|archived_sessions)(\/|$)/.test(session.folder)) throw new Error(`bad Codex folder ${session.folder}`)
    const dir = path.join(roots.codexHome, ...session.folder.split('/'))
    const file = path.join(dir, session.name)
    if (!isInsideDir(file, path.join(roots.codexHome, session.folder.split('/')[0]))) throw new Error(`${file} is outside Codex's sessions`)
    return { file, sidecar: null }
  }
  if (!isSafeSegment(session.folder)) throw new Error(`bad session folder ${session.folder}`)
  const slug = session.kind === 'claude' ? claudeProjectSlug : piSessionDirName
  const root = session.kind === 'claude' ? roots.claudeProjects : roots.piSessions
  const ranIn = session.cwd ?? oldDirs.find(dir => slug(dir) === session.folder) ?? null
  const folder = ranIn && map(ranIn) !== ranIn ? slug(map(ranIn)) : session.folder
  if (!isSafeSegment(folder)) throw new Error(`bad session folder ${folder}`)
  const file = path.join(root, folder, session.name)
  if (!isInsideDir(file, root) || path.dirname(path.dirname(file)) !== path.resolve(root)) throw new Error(`${file} is outside the agent's sessions`)
  return { file, sidecar: session.kind === 'claude' ? file.replace(/\.jsonl$/, '') : null }
}

/** Copies a session file with its `cwd` fields mapped, atomically. */
export function writeRewrittenSession(source: string, target: string, map: MovePathMapper): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  atomicWriteFileSync(target, rewriteSessionText(fs.readFileSync(source, 'utf8'), map), 0o600)
}

/** Copies Claude's sidecar folder, `.jsonl` files rewritten like the session; nothing that exists is overwritten. */
export function writeRewrittenSidecar(source: string, target: string, map: MovePathMapper): void {
  fs.mkdirSync(target, { recursive: true })
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name)
    const to = path.join(target, name)
    const stat = fs.lstatSync(from)
    if (fs.existsSync(to)) {
      if (stat.isDirectory() && fs.lstatSync(to).isDirectory()) writeRewrittenSidecar(from, to, map)
      continue
    }
    if (stat.isDirectory()) writeRewrittenSidecar(from, to, map)
    else if (stat.isFile() && name.endsWith('.jsonl')) writeRewrittenSession(from, to, map)
    else if (stat.isFile()) fs.copyFileSync(from, to)
  }
}

/** The mapper for a list of folder mappings: the first (most specific) that covers the path wins. */
export function pathMapper(maps: readonly { from: string; to: string }[]): MovePathMapper {
  return (p: string) => {
    for (const { from, to } of maps) {
      const next = rebasePath(p, from, to)
      if (next !== p) return next
    }
    return p
  }
}
