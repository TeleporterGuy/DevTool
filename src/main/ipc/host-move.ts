import type { MoveChoices } from '../../shared/host-move'
import type { HostMoves } from '../host-move/host-moves'
import type { IpcContext, IpcRegistrar } from './registrar'
import { safeId } from './schemas'
import { v } from './validate'

/**
 * Moving a project between hosts (protocol/SERVER.md §14): the host calls the
 * desktop's move orchestrator makes on a DevTool server as its main client
 * (`link:<desktopId>:main`). A window never calls them: it asks the desktop's
 * orchestrator, which drives a local project through HostMoves in process. So
 * the handlers refuse every caller but a desktop's main.
 */

export const HOST_MOVE_CHANNELS = [
  'move-scan', 'move-probe', 'move-quiesce', 'move-release', 'move-pack', 'move-staged-bytes', 'move-apply',
  'move-status', 'move-result', 'move-abort', 'move-finish-source', 'move-cleanup', 'move-leftovers', 'move-leftover-delete',
  'move-kem-key', 'move-public-key'
] as const

/** The event a host pushes while it works on a move (`MoveHostProgress`). */
export const MOVE_PROGRESS_EVENT = 'move-progress'

export interface HostMoveIpcDeps {
  moves: () => HostMoves
}

const moveId = v.string({ nonEmpty: true, max: 64, pattern: /^[A-Za-z0-9_-]+$/, patternName: 'a move id' })
const groupIds = v.optional(v.array(v.string({ max: 4096 }), { max: 100_000 }))
const choices = v.object({
  fullBundle: v.optional(v.boolean()),
  include: groupIds,
  exclude: groupIds
}) as (value: unknown, path: string) => MoveChoices
const path = v.string({ nonEmpty: true, max: 4096 })
/** The target host's X25519 key, base64url (43 characters). */
const sealTo = v.object({
  x25519Pub: v.string({ nonEmpty: true, max: 64, pattern: /^[A-Za-z0-9_-]+$/, patternName: 'a base64url key' }),
  kemPub: v.optional(v.string({ max: 1579, pattern: /^[A-Za-z0-9_-]{1579}$/, patternName: 'an ML-KEM-768 key' }))
})

/** A desktop's main over the link; never a window. */
export function isMoveCaller(ctx: IpcContext): boolean {
  return /^link:[^:]+:main$/.test(ctx.clientId)
}

function allow(ctx: IpcContext, channel: string): void {
  if (!isMoveCaller(ctx)) throw new Error(`${channel} is for a desktop's move orchestrator only`)
}

export function registerHostMoveHandlers(ipc: IpcRegistrar, deps: HostMoveIpcDeps): void {
  const { moves } = deps

  ipc.handle('move-scan', [v.object({ projectId: safeId, choices: v.optional(choices) })], (ctx, req) => {
    allow(ctx, 'move-scan')
    return moves().scan(req.projectId, req.choices)
  })

  ipc.handle('move-probe', [v.object({ targetPath: path, remoteUrl: v.optional(v.string({ max: 2000 })) })], (ctx, req) => {
    allow(ctx, 'move-probe')
    return moves().probe(req.targetPath, req.remoteUrl || undefined)
  })

  ipc.handle('move-quiesce', [v.object({ projectId: safeId, moveId, force: v.optional(v.boolean()) })], (ctx, req) => {
    allow(ctx, 'move-quiesce')
    return moves().quiesce(req.projectId, req.moveId, req.force === true)
  })

  ipc.handle('move-release', [v.object({ projectId: safeId, moveId })], (ctx, req) => {
    allow(ctx, 'move-release')
    return moves().release(req.projectId, req.moveId)
  })

  ipc.handle('move-pack', [v.object({ moveId, projectId: safeId, choices, sealTo: v.optional(sealTo) })], (ctx, req) => {
    allow(ctx, 'move-pack')
    return moves().pack(req.moveId, req.projectId, req.choices, req.sealTo)
  })

  ipc.handle('move-staged-bytes', [v.object({ moveId })], (ctx, req) => {
    allow(ctx, 'move-staged-bytes')
    return moves().stagedBytes(req.moveId)
  })

  ipc.handle('move-apply', [v.object({ moveId, targetDir: path })], (ctx, req) => {
    allow(ctx, 'move-apply')
    return moves().apply(req.moveId, req.targetDir)
  })

  ipc.handle('move-status', [v.object({ moveId, brief: v.optional(v.boolean()) })], (ctx, req) => {
    allow(ctx, 'move-status')
    return moves().status(req.moveId, req.brief === true)
  })

  ipc.handle('move-result', [v.object({ moveId, offset: v.number({ int: true, min: 0 }) })], (ctx, req) => {
    allow(ctx, 'move-result')
    return moves().result(req.moveId, req.offset)
  })

  ipc.handle('move-abort', [v.object({ moveId })], (ctx, req) => {
    allow(ctx, 'move-abort')
    return moves().abort(req.moveId)
  })

  ipc.handle('move-finish-source', [v.object({ moveId, projectId: safeId, movedTo: v.optional(v.string({ max: 200 })) })], (ctx, req) => {
    allow(ctx, 'move-finish-source')
    return moves().finishSource(req.moveId, req.projectId, req.movedTo || 'another host')
  })

  ipc.handle('move-cleanup', [v.object({ moveId })], (ctx, req) => {
    allow(ctx, 'move-cleanup')
    moves().cleanup(req.moveId)
    return { ok: true }
  })

  ipc.handle('move-leftovers', [], (ctx) => {
    allow(ctx, 'move-leftovers')
    return moves().leftovers()
  })

  ipc.handle('move-kem-key', [], (ctx) => {
    allow(ctx, 'move-kem-key')
    return moves().kemPublicKey()
  })

  ipc.handle('move-public-key', [], (ctx) => {
    allow(ctx, 'move-public-key')
    return moves().publicKey()
  })

  ipc.handle('move-leftover-delete', [v.object({ id: v.string({ nonEmpty: true, max: 128 }) })], async (ctx, req) => {
    allow(ctx, 'move-leftover-delete')
    await moves().deleteLeftover(req.id)
    return { ok: true }
  })
}

/**
 * Tab channels a moving project refuses: `start` ones only for a tab with no
 * process here (a window showing it would start it again), `always` ones
 * whatever runs (a new prompt is new work).
 */
export const MOVING_TAB_CHANNELS: Readonly<Record<string, 'start' | 'always'>> = {
  'pty-spawn': 'start',
  'chat-attach': 'start',
  'chat-send': 'always'
}

/**
 * `ipc` with the {@link MOVING_TAB_CHANNELS} refused while their tab's project
 * moves away (`args[0]` is the tab id). Every other channel passes as it is.
 */
export function guardMovingTabs(ipc: IpcRegistrar, refusal: (tabId: string, always: boolean) => string | null): IpcRegistrar {
  return {
    handle: (channel, schema, handler) => {
      const mode = MOVING_TAB_CHANNELS[channel]
      if (!mode) return ipc.handle(channel, schema, handler)
      return ipc.handle(channel, schema, (ctx, ...args) => {
        const tabId = args[0]
        const why = typeof tabId === 'string' ? refusal(tabId, mode === 'always') : null
        if (why) throw new Error(why)
        return handler(ctx, ...args)
      })
    },
    on: (channel, schema, handler) => ipc.on(channel, schema, handler),
    onSync: (channel, schema, handler, fallback) => ipc.onSync(channel, schema, handler, fallback)
  }
}

/** Which project a guarded call changes (null: none to refuse), and how it says no. */
interface MovingProjectGuard {
  projectOf(args: readonly unknown[]): unknown
  /** `result`: the channel answers `{ok: false, error}` (its window shows that); else it throws. */
  answer: 'result' | 'throw'
}

const firstArg = (args: readonly unknown[]): unknown => args[0]

/**
 * Window channels that change a project's folder or record, refused while it
 * moves away: the pack was taken after the freeze, so the change would be lost
 * on the target (and a run would run in two places). `args[0]` is the project
 * id unless said otherwise. Landing (`task-land`, `task-worktree-close`, …) is
 * refused by `TaskLandingManager` itself, for windows, phones and agents alike.
 */
export const MOVING_PROJECT_CHANNELS: Readonly<Record<string, MovingProjectGuard>> = {
  // [projectId, streamId, commandId, action, taskId?]: a run may still be stopped.
  'stream-run-control': { projectOf: (args) => (args[3] === 'stop' ? null : args[0]), answer: 'result' },
  'schedule-update': { projectOf: firstArg, answer: 'result' },
  'plan-step-add': { projectOf: firstArg, answer: 'result' },
  'plan-step-edit': { projectOf: firstArg, answer: 'result' },
  'task-review-again': { projectOf: firstArg, answer: 'result' },
  // A new stream's worktree: [{projectDir, projectId?, …}].
  'workspace-create': {
    projectOf: (args) => (args[0] && typeof args[0] === 'object' ? (args[0] as { projectId?: unknown }).projectId : null),
    answer: 'throw'
  },
  // Closing a task or a stream archives it first.
  'archive-add-tasks': { projectOf: firstArg, answer: 'throw' },
  'archive-add-stream': { projectOf: firstArg, answer: 'throw' },
  // A project's secrets travel with a move as they were when it froze.
  'project-secrets-set-value': { projectOf: firstArg, answer: 'result' },
  'project-secrets-set-file': { projectOf: firstArg, answer: 'result' },
  'project-secrets-delete': { projectOf: firstArg, answer: 'result' },
  'project-secrets-set-confirm': { projectOf: firstArg, answer: 'result' },
  'project-secrets-sensitivity': { projectOf: firstArg, answer: 'result' },
  'project-secrets-import': { projectOf: firstArg, answer: 'result' }
}

/**
 * `ipc` with the {@link MOVING_PROJECT_CHANNELS} refused while their project
 * moves away. Every other channel passes as it is.
 */
export function guardMovingProjects(ipc: IpcRegistrar, refusal: (projectId: string) => string | null): IpcRegistrar {
  return {
    handle: (channel, schema, handler) => {
      const guard = MOVING_PROJECT_CHANNELS[channel]
      if (!guard) return ipc.handle(channel, schema, handler)
      return ipc.handle(channel, schema, (ctx, ...args) => {
        const projectId = guard.projectOf(args)
        const why = typeof projectId === 'string' ? refusal(projectId) : null
        if (why && guard.answer === 'result') return { ok: false, error: why }
        if (why) throw new Error(why)
        return handler(ctx, ...args)
      })
    },
    on: (channel, schema, handler) => ipc.on(channel, schema, handler),
    onSync: (channel, schema, handler, fallback) => ipc.onSync(channel, schema, handler, fallback)
  }
}
