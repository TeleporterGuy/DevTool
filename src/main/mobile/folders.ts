import type { Project, ProjectsData } from '../../shared/types'
import { projectTasks } from '../../shared/streams'
import { addFolderToData, folderIndex, moveTasksToFolder, removeFolderFromData, renameFolderInData } from '../../shared/task-folders'
import { AppErrorCode, type FolderUpdateParams, type InboxFolder } from '../../../protocol/ts/index.ts'
import { isVisibleOnMobile } from './inbox'

/**
 * The Inbox's folders for a phone (SPEC.md §8.35). A desktop's folders may hold
 * tasks of its servers' projects (`foreign`): the phone gets those ids too, and
 * finds the tasks in the server's own inbox.
 */

/** Every task a phone may hear of, here or on this desktop's servers. */
function visibleTaskIds(data: ProjectsData, foreign: readonly Project[]): Set<string> {
  const ids = new Set<string>()
  const local = new Set(data.projects.map((project) => project.id))
  // A project moving between hosts is in both lists for a moment: the local one says whether it is hidden.
  for (const project of [...data.projects, ...foreign.filter((p) => !local.has(p.id))]) {
    if (isVisibleOnMobile(project)) for (const task of projectTasks(project)) ids.add(task.id)
  }
  return ids
}

/** The folders as the phone gets them: hidden projects' tasks left out, and a folder holding only those not sent. */
export function mobileFolders(data: ProjectsData, foreign: readonly Project[]): InboxFolder[] {
  if (!data.taskFolders?.length) return []
  const visible = visibleTaskIds(data, foreign)
  return data.taskFolders.flatMap((folder): InboxFolder[] => {
    const taskIds = folder.taskIds.filter((id) => visible.has(id))
    if (taskIds.length === 0 && folder.taskIds.length > 0) return []
    return [{ id: folder.id, name: folder.name, taskIds, ...(folder.collapsed ? { collapsed: true as const } : {}) }]
  })
}

export type FolderUpdateOutcome =
  | { ok: true; data: ProjectsData; changed: boolean; folderId?: string }
  | { ok: false; code: string; message: string }

/** `folder.update`: one edit, on what the phone can see. `newId` is a new folder's id. */
export function updateFoldersInData(data: ProjectsData, params: FolderUpdateParams, foreign: readonly Project[], newId: string): FolderUpdateOutcome {
  const notFound = (message: string): FolderUpdateOutcome => ({ ok: false, code: AppErrorCode.NotFound, message })
  const done = (next: ProjectsData, folderId?: string): FolderUpdateOutcome =>
    ({ ok: true, data: next, changed: next !== data, ...(folderId !== undefined ? { folderId } : {}) })
  const folderId = params.action === 'add' ? undefined : params.folderId
  if (folderId !== undefined && !mobileFolders(data, foreign).some((folder) => folder.id === folderId)) return notFound('That folder is gone.')
  const taskIds = params.action === 'add' ? params.taskIds ?? [] : params.action === 'file' ? [params.taskId] : []
  if (taskIds.length > 0) {
    const visible = visibleTaskIds(data, foreign)
    if (!taskIds.every((id) => visible.has(id))) return notFound('This DevTool doesn\'t have that task.')
  }
  switch (params.action) {
    case 'add':
      return done(addFolderToData(data, newId, params.name, taskIds), newId)
    case 'rename':
      return done(renameFolderInData(data, params.folderId, params.name), params.folderId)
    case 'remove':
      return done(removeFolderFromData(data, params.folderId), params.folderId)
    case 'file':
      // Already there: it keeps its place.
      if (folderIndex(data.taskFolders).get(params.taskId) === params.folderId) return done(data, params.folderId)
      return done(moveTasksToFolder(data, taskIds, params.folderId ?? null), params.folderId)
  }
}
