import { useSyncExternalStore } from 'react'
import type { PendingWorktreeSetup, Project } from '../shared/types'
import type { MoveEndpoint } from '../shared/host-move'

/**
 * The window's one place for the dialogs a project or stream menu opens, so
 * those menus work wherever they are shown (an inbox row's menu, the task
 * header, the Project map), with the inbox column shown or hidden.
 * `EntityActionsHost` (mounted by App) draws them.
 */
export type EntityDialog =
  | { kind: 'project-settings'; projectId: string }
  /** Rename… for a project with a folder: the dialog that can rename the folder too. */
  | { kind: 'rename-project'; projectId: string }
  /** A plain name: a stream, or a project without a folder; `fresh` names a project just added (from the Inbox). */
  | { kind: 'rename'; projectId: string; streamId?: string; fresh?: boolean }
  | { kind: 'duplicate-project'; projectId: string }
  /**
   * Move to…: the project as it was when the dialog opened (an SSH project has
   * no `ssh` once moved); `target` preselects where it goes.
   */
  | { kind: 'move-project'; project: Project; target?: MoveEndpoint }
  /** Move to project…: a task to another project on the same machine. */
  | { kind: 'move-task'; projectId: string; taskId: string }
  /** A stream's worktree setup commands waiting for approval (a new or reopened stream). */
  | { kind: 'stream-setup'; projectId: string; streamId: string; branch: string; pending: PendingWorktreeSetup }

let dialog: EntityDialog | null = null
const listeners = new Set<() => void>()

function notify(): void {
  listeners.forEach((listener) => listener())
}

export function openEntityDialog(next: EntityDialog): void {
  dialog = next
  notify()
}

export function getEntityDialog(): EntityDialog | null {
  return dialog
}

export function closeEntityDialog(): void {
  dialog = null
  notify()
}

export function useEntityDialog(): EntityDialog | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => dialog
  )
}

// ---- requests the host carries out ------------------------------------------

type CloseStreamListener = (projectId: string, streamId: string) => void
const closeStreamListeners = new Set<CloseStreamListener>()

/** Close a stream through the host's close flow (its questions show as dialogs there). */
export function requestCloseStream(projectId: string, streamId: string): void {
  closeStreamListeners.forEach((listener) => listener(projectId, streamId))
}

export function onCloseStreamRequest(listener: CloseStreamListener): () => void {
  closeStreamListeners.add(listener)
  return () => { closeStreamListeners.delete(listener) }
}
