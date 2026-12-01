import { useSyncExternalStore } from 'react'
import type { ProjectMoveState, ProjectMoveView } from '../shared/host-move'
import { showToast } from './toasts'

/**
 * The project moves main runs (`project-moves-state` and the
 * `project-moves-changed` push, plan 2026-11-26), shared by every component
 * of a window: the Inbox's Moves group, the Project map's banner, the menus'
 * Move to… and every place that would start work in a moving project.
 */

let moves: ProjectMoveView[] = []
let started = false
const listeners = new Set<() => void>()

const ENDED: ReadonlySet<ProjectMoveState> = new Set(['done', 'failed', 'cancelled'])

/** The move still holds its project: it waits, sends, sets up, switches over, or is paused. */
export function isMoveUnderWay(move: Pick<ProjectMoveView, 'state'>): boolean {
  return !ENDED.has(move.state)
}

function set(next: ProjectMoveView[] | undefined): void {
  // A stubbed api (tests) may answer nothing.
  if (!Array.isArray(next)) return
  moves = next
  for (const listener of [...listeners]) listener()
}

function ensureStarted(): void {
  if (started || typeof window === 'undefined') return
  started = true
  // Test windows stub `window.api` piecemeal; no moves then.
  const api = window.api as Partial<typeof window.api> | undefined
  api?.onProjectMovesChanged?.(set)
  void api?.projectMovesState?.().then(set).catch(() => {})
}

export function getProjectMoves(): ProjectMoveView[] {
  ensureStarted()
  return moves
}

export function subscribeProjectMoves(listener: () => void): () => void {
  ensureStarted()
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useProjectMoves(): ProjectMoveView[] {
  return useSyncExternalStore(subscribeProjectMoves, getProjectMoves)
}

/** The move holding the project now, if any. */
export function activeMoveOf(projectId: string, list: readonly ProjectMoveView[] = getProjectMoves()): ProjectMoveView | null {
  return list.find(move => move.projectId === projectId && isMoveUnderWay(move)) ?? null
}

/** The project's move to show: the one under way, else the newest that ended and wasn't dismissed. */
export function shownMoveOf(projectId: string, list: readonly ProjectMoveView[]): ProjectMoveView | null {
  const active = activeMoveOf(projectId, list)
  if (active) return active
  let latest: ProjectMoveView | null = null
  for (const move of list) {
    if (move.projectId === projectId && (!latest || move.updatedAt > latest.updatedAt)) latest = move
  }
  return latest
}

export function useActiveMove(projectId: string | null | undefined): ProjectMoveView | null {
  const list = useProjectMoves()
  return projectId ? activeMoveOf(projectId, list) : null
}

/**
 * Why nothing new can start in the project: "Moving to Lab". Null while it
 * isn't moving. New tasks, prompts and new tabs wait until the move is over
 * (the host refuses most of them already; the windows' own save does not).
 */
export function moveFreezeText(projectId: string | null | undefined, list: readonly ProjectMoveView[] = getProjectMoves()): string | null {
  if (!projectId) return null
  const move = activeMoveOf(projectId, list)
  return move ? `Moving to ${move.toName}` : null
}

export function useMoveFreeze(projectId: string | null | undefined): string | null {
  const list = useProjectMoves()
  return moveFreezeText(projectId, list)
}

/**
 * The last guard before a task or tab is added to a moving project: says why
 * in a toast and answers true (the caller adds nothing). The menus and
 * composers grey their buttons first; this catches the rest (⌘K, shortcuts).
 */
export function refuseWhileMoving(projectId: string, what: string): boolean {
  const frozen = moveFreezeText(projectId)
  if (!frozen) return false
  showToast(`${frozen}. ${what}`)
  return true
}

/** Resolves with the move once it has ended (done, failed or cancelled). */
export function waitForMoveEnd(moveId: string): Promise<ProjectMoveView> {
  return new Promise((resolve) => {
    const check = (): boolean => {
      const move = getProjectMoves().find(m => m.moveId === moveId)
      if (move && !isMoveUnderWay(move)) {
        resolve(move)
        return true
      }
      return false
    }
    if (check()) return
    const off = subscribeProjectMoves(() => { if (check()) off() })
  })
}

/** Tests: start over, optionally with these moves (and no fetch from main). */
export function resetProjectMovesForTests(next?: ProjectMoveView[]): void {
  started = !!next
  moves = next ?? []
  for (const listener of [...listeners]) listener()
}
