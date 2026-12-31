import { useSyncExternalStore } from 'react'
import type { MenuAnchor } from './hooks/useMenuPosition'

/**
 * "New title" for a task, asked for from its row, its header or ⌘K:
 * `TaskTitleMenu` (mounted once by the sidebar) draws the choices at the anchor.
 */
export interface TaskTitleRequest extends MenuAnchor {
  projectId: string
  taskId: string
}

let request: TaskTitleRequest | null = null
const listeners = new Set<() => void>()

function set(next: TaskTitleRequest | null): void {
  request = next
  listeners.forEach(listener => listener())
}

export const openTaskTitles = (next: TaskTitleRequest): void => set(next)
export const closeTaskTitles = (): void => set(null)

export function useTaskTitleRequest(): TaskTitleRequest | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => request
  )
}
