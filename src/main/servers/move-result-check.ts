import path from 'path'
import { emptyArchive, type ArchivedStream, type ArchivedTask, type ProjectArchive } from '../../shared/archive'
import type { MovePathMap } from '../../shared/host-move'
import type { Project, Task } from '../../shared/types'
import { pathMapper } from '../host-move/sessions'

/**
 * What the desktop accepts of a target's `move-result` (plan 2026-11-26). The
 * record comes out of a pack another host wrote, so it is checked against the
 * project as this desktop saw it when the move began: same ids only, and for a
 * project arriving on this desktop from a server, this desktop's own copy of
 * the record is used, only re-rooted at the new folder.
 */

export interface ProjectIds {
  projectId: string
  streams: string[]
  tasks: string[]
  tabs: string[]
}

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/** The project's own ids, by kind. */
export function projectIdsOf(project: Project): ProjectIds {
  const ids: ProjectIds = { projectId: project.id, streams: [], tasks: [], tabs: [] }
  for (const stream of project.streams) {
    ids.streams.push(stream.id)
    for (const task of stream.tasks) {
      ids.tasks.push(task.id)
      for (const pane of task.panes) for (const tab of pane.tabs) ids.tabs.push(tab.id)
    }
  }
  return ids
}

/**
 * Why the target's record can't be taken, or null: another project id, or a
 * stream, task or tab id the project didn't have when the move began (a host
 * could otherwise slip a local tab's id into this desktop's routing).
 */
export function movedIdsProblem(record: unknown, before: ProjectIds): string | null {
  const project = record as Partial<Project> | null
  if (!project || typeof project !== 'object') return 'The target sent no project.'
  if (project.id !== before.projectId) return 'The target sent another project.'
  if (!Array.isArray(project.streams)) return 'The target sent a project without streams.'
  const streams = new Set(before.streams)
  const tasks = new Set(before.tasks)
  const tabs = new Set(before.tabs)
  for (const stream of project.streams) {
    if (!stream || !streams.has(stream.id)) return `The target sent a stream the project didn't have (${String(stream?.id)}).`
    if (!Array.isArray(stream.tasks)) return 'The target sent a stream without tasks.'
    for (const task of stream.tasks) {
      if (!task || !tasks.has(task.id)) return `The target sent a task the project didn't have (${String(task?.id)}).`
      if (!Array.isArray(task.panes)) return 'The target sent a task without panes.'
      for (const pane of task.panes) {
        if (!pane || !Array.isArray(pane.tabs)) return 'The target sent a pane without tabs.'
        for (const tab of pane.tabs) {
          if (!tab || !tabs.has(tab.id)) return `The target sent a tab the project didn't have (${String(tab?.id)}).`
        }
      }
    }
  }
  return null
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * The folder map a target reported, checked: every new folder absolute and
 * inside the target folder the user confirmed, and the project's own folder
 * mapped onto that target folder. Throws a readable error otherwise.
 */
export function checkedPathMaps(paths: unknown, sourceDir: string, targetDir: string): MovePathMap[] {
  if (!path.isAbsolute(targetDir)) throw new Error('The target folder is not absolute.')
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('The target reported no folders.')
  const maps: MovePathMap[] = []
  for (const entry of paths as Partial<MovePathMap>[]) {
    if (!entry || typeof entry.from !== 'string' || typeof entry.to !== 'string' || !entry.from || !path.isAbsolute(entry.to)) {
      throw new Error('The target reported a bad folder.')
    }
    if (!inside(path.resolve(entry.to), path.resolve(targetDir))) throw new Error(`The target reported a folder outside ${targetDir}.`)
    maps.push({ from: entry.from, to: entry.to })
  }
  const main = maps.find(m => path.resolve(m.from) === path.resolve(sourceDir))
  if (!main || path.resolve(main.to) !== path.resolve(targetDir)) throw new Error('The target did not put the project in the folder you chose.')
  return maps
}

function mapDeep<T>(value: T, map: (p: string) => string): T {
  if (typeof value === 'string') return map(value) as T
  if (Array.isArray(value)) return value.map(item => mapDeep(item, map)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = mapDeep(item, map)
    return out as T
  }
  return value
}

/**
 * The record for a project arriving on this desktop from a server: this
 * desktop's own copy from before the move, every path under an old folder
 * re-rooted (worktrees first, as the target's map orders them), in `targetDir`.
 */
export function localRecordFromSnapshot(snapshot: Project, maps: readonly MovePathMap[], targetDir: string): Project {
  const mapped = mapDeep(snapshot, pathMapper(maps))
  return { ...mapped, directory: targetDir }
}

function validTask(task: unknown): task is Task {
  const t = task as Partial<Task> | null
  return !!t && isId(t.id) && Array.isArray(t.panes) &&
    t.panes.every(p => !!p && Array.isArray(p.tabs) && p.tabs.every(tab => !!tab && isId(tab.id)))
}

function validArchivedTask(entry: unknown): entry is ArchivedTask {
  const e = entry as Partial<ArchivedTask> | null
  return !!e && validTask(e.task) && isId(e.streamId) && typeof e.dir === 'string' && typeof e.archivedAt === 'number'
}

/**
 * A server's archive for a project arriving on this desktop, with what is
 * malformed dropped: entries without string ids, tasks of a stream the project
 * neither has nor archived.
 */
export function sanitizedArchive(archive: unknown, project: Project): { archive: ProjectArchive; dropped: number } {
  const raw = (archive && typeof archive === 'object' ? archive : {}) as Partial<ProjectArchive>
  let dropped = 0
  const streams: ArchivedStream[] = []
  for (const entry of Array.isArray(raw.streams) ? raw.streams : []) {
    const e = entry as Partial<ArchivedStream> | null
    const stream = e?.stream
    if (!e || !stream || !isId(stream.id) || !Array.isArray(stream.tasks) || typeof e.dir !== 'string' || typeof e.archivedAt !== 'number' || !Array.isArray(e.doneTasks)) {
      dropped++
      continue
    }
    const tasks = stream.tasks.filter(validTask)
    const doneTasks = e.doneTasks.filter(t => validArchivedTask(t) && t.streamId === stream.id)
    dropped += stream.tasks.length - tasks.length + e.doneTasks.length - doneTasks.length
    streams.push({ ...(e as ArchivedStream), stream: { ...stream, tasks }, doneTasks })
  }
  const streamIds = new Set([...project.streams.map(s => s.id), ...streams.map(s => s.stream.id)])
  const tasks: ArchivedTask[] = []
  for (const entry of Array.isArray(raw.tasks) ? raw.tasks : []) {
    if (validArchivedTask(entry) && streamIds.has(entry.streamId)) tasks.push(entry)
    else dropped++
  }
  return { archive: { ...emptyArchive(), streams, tasks }, dropped }
}
