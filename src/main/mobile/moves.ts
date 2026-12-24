import type { ProjectMoveView } from '../../shared/host-move'
import type { InboxMove } from '../../../protocol/ts/index.ts'

/** A move's `message` is one line on a phone (SPEC.md §8.30). */
const MESSAGE_LIMIT = 1000

function oneLine(text: string | undefined): string | undefined {
  const line = text?.split('\n').map(l => l.trim()).find(l => l !== '')
  if (!line) return undefined
  return line.length > MESSAGE_LIMIT ? `${line.slice(0, MESSAGE_LIMIT - 1)}…` : line
}

/** One move as the phone's inbox carries it (§8.30 `moves`). */
export function mobileMoveOf(view: ProjectMoveView): InboxMove {
  const move: InboxMove = {
    id: view.moveId,
    projectId: view.projectId,
    projectName: view.projectName,
    from: view.fromName,
    to: view.toName,
    state: view.state,
    updatedAt: view.updatedAt
  }
  const progress = view.progress
  if ((view.state === 'sending' || view.state === 'applying') && progress && progress.total > 0) {
    move.percent = Math.max(0, Math.min(100, Math.floor((progress.done / progress.total) * 100)))
  }
  if (view.state === 'waiting' && view.working.length > 0) move.working = view.working.length
  const message = view.state === 'paused'
    ? oneLine(view.pausedReason)
    : view.state === 'failed' || view.state === 'cancelled' ? oneLine(view.error?.message) : undefined
  if (message) move.message = message
  return move
}

export interface MobileMoveSource {
  /** The moves the desktop's windows list (not dismissed), oldest first. */
  list(): ProjectMoveView[]
  /** The project is hidden from phones (`hideFromMobile`) wherever it lives now. */
  hidden(projectId: string): boolean
}

/**
 * The desktop's project moves for its phones (§8.30 `moves`). A host without an
 * orchestrator (a server) never gets a source and sends none; the desktop attaches
 * its `ProjectMoves` and calls {@link changed} whenever they change.
 */
export class MobileMoveFeed {
  private source: MobileMoveSource | null = null
  private readonly listeners = new Set<() => void>()

  attach(source: MobileMoveSource): void {
    this.source = source
    this.changed()
  }

  changed(): void {
    for (const listener of [...this.listeners]) listener()
  }

  /** What the inbox sends now. */
  peek(): InboxMove[] {
    const source = this.source
    if (!source) return []
    return source.list().filter(view => !source.hidden(view.projectId)).map(mobileMoveOf)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
