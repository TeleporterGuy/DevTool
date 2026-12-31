import type { Project, ProjectsData, TaskFolder } from './types'

/**
 * Folders in the Inbox column: made by hand, holding tasks of any project.
 * They are the desktop's own, like pins (`ProjectsData.taskFolders`, in the
 * local slice), so one folder can mix this machine's tasks with a server's. A
 * task is in one folder at most; the folder keeps the ids, the tasks know nothing.
 */

export const FOLDER_NAME_MAX = 60
export const NEW_FOLDER_NAME = 'New folder'

export function cleanFolderName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, FOLDER_NAME_MAX).trim()
}

/** Task id → the id of the folder it is in. */
export function folderIndex(folders: readonly TaskFolder[] | undefined): Map<string, string> {
  const index = new Map<string, string>()
  for (const folder of folders ?? []) for (const id of folder.taskIds) if (!index.has(id)) index.set(id, folder.id)
  return index
}

function mapFolders(data: ProjectsData, map: (folder: TaskFolder) => TaskFolder): ProjectsData {
  const folders = data.taskFolders ?? []
  const next = folders.map(map)
  return next.some((folder, i) => folder !== folders[i]) ? { ...data, taskFolders: next } : data
}

/** Move tasks into a folder (at its end), or out of any with `folderId` null. An unknown folder changes nothing. */
export function moveTasksToFolder(data: ProjectsData, taskIds: readonly string[], folderId: string | null): ProjectsData {
  if (folderId !== null && !data.taskFolders?.some(folder => folder.id === folderId)) return data
  const moving = new Set(taskIds)
  return mapFolders(data, folder => {
    if (folder.id === folderId) {
      const added = [...moving].filter(id => !folder.taskIds.includes(id))
      return added.length > 0 ? { ...folder, taskIds: [...folder.taskIds, ...added] } : folder
    }
    return folder.taskIds.some(id => moving.has(id)) ? { ...folder, taskIds: folder.taskIds.filter(id => !moving.has(id)) } : folder
  })
}

export function addFolderToData(data: ProjectsData, id: string, name: string, taskIds: readonly string[] = []): ProjectsData {
  const folder: TaskFolder = { id, name: cleanFolderName(name) || NEW_FOLDER_NAME, taskIds: [] }
  return moveTasksToFolder({ ...data, taskFolders: [...(data.taskFolders ?? []), folder] }, taskIds, id)
}

/** An empty name leaves the folder's as it is. */
export function renameFolderInData(data: ProjectsData, folderId: string, name: string): ProjectsData {
  const next = cleanFolderName(name)
  return next ? mapFolders(data, folder => (folder.id === folderId && folder.name !== next ? { ...folder, name: next } : folder)) : data
}

export function setFolderCollapsedInData(data: ProjectsData, folderId: string, collapsed: boolean): ProjectsData {
  return mapFolders(data, folder => {
    if (folder.id !== folderId || !!folder.collapsed === collapsed) return folder
    const { collapsed: _was, ...rest } = folder
    return collapsed ? { ...rest, collapsed: true } : rest
  })
}

/** The folder goes; its tasks go back to the Inbox groups. */
export function removeFolderFromData(data: ProjectsData, folderId: string): ProjectsData {
  const folders = data.taskFolders ?? []
  const next = folders.filter(folder => folder.id !== folderId)
  return next.length === folders.length ? data : { ...data, taskFolders: next }
}

/** Undo of a removal: the folder back where it was, with the tasks no other folder took meanwhile. */
export function restoreFolderInData(data: ProjectsData, folder: TaskFolder, index: number): ProjectsData {
  const folders = data.taskFolders ?? []
  if (folders.some(other => other.id === folder.id)) return data
  const taken = folderIndex(folders)
  const back = { ...folder, taskIds: folder.taskIds.filter(id => !taken.has(id)) }
  return { ...data, taskFolders: [...folders.slice(0, index), back, ...folders.slice(index)] }
}

/** Move a folder one place up or down. */
export function shiftFolderInData(data: ProjectsData, folderId: string, step: 1 | -1): ProjectsData {
  const folders = [...(data.taskFolders ?? [])]
  const from = folders.findIndex(folder => folder.id === folderId)
  const to = from + step
  if (from < 0 || to < 0 || to >= folders.length) return data
  ;[folders[from], folders[to]] = [folders[to], folders[from]]
  return { ...data, taskFolders: folders }
}

/** Folders as stored: well-formed ones, each task in one folder, tasks that are gone dropped. */
export function normalizeTaskFolders(raw: unknown, projects: readonly Project[]): TaskFolder[] {
  if (!Array.isArray(raw)) return []
  const live = new Set<string>()
  for (const project of projects) {
    for (const stream of Array.isArray(project.streams) ? project.streams : []) for (const task of stream.tasks) live.add(task.id)
  }
  const ids = new Set<string>()
  const filed = new Set<string>()
  const out: TaskFolder[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const { id, name, taskIds, collapsed } = item as Record<string, unknown>
    if (typeof id !== 'string' || !id || ids.has(id)) continue
    ids.add(id)
    const kept: string[] = []
    for (const taskId of Array.isArray(taskIds) ? taskIds : []) {
      if (typeof taskId !== 'string' || !live.has(taskId) || filed.has(taskId)) continue
      filed.add(taskId)
      kept.push(taskId)
    }
    out.push({ id, name: (typeof name === 'string' && cleanFolderName(name)) || NEW_FOLDER_NAME, taskIds: kept, ...(collapsed === true ? { collapsed: true as const } : {}) })
  }
  return out
}
