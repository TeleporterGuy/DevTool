import type { MoveChoices, MoveEndpoint, ProjectMoveStartOptions } from '../../shared/host-move'
import type { ProjectMoves } from '../servers/project-move-job'
import type { IpcRegistrar } from './registrar'
import { safeId } from './schemas'
import { v } from './validate'

/**
 * Move to… (plan 2026-11-26): the windows' side of moving a project between
 * this Mac and its DevTool servers. Desktop-only: the orchestrator runs here
 * and drives each host's `move-*` channels itself. Every change of a move is
 * also broadcast as `project-moves-changed` (`ProjectMoveView[]`). Failures
 * reject with a message meant for the user.
 */

/** Server device ids are 32 lowercase hex characters (SPEC.md §1). */
const serverId = v.string({ pattern: /^[0-9a-f]{32}$/, patternName: 'a server id' })
const endpoint = v.union(
  v.object({ kind: v.literal('local') }, 'reject'),
  v.object({ kind: v.literal('server'), serverId }, 'reject')
) as (value: unknown, path: string) => MoveEndpoint
const moveId = v.string({ nonEmpty: true, max: 64, pattern: /^[A-Za-z0-9_-]+$/, patternName: 'a move id' })
const groupIds = v.optional(v.array(v.string({ max: 4096 }), { max: 100_000 }))
const choices = v.object({
  fullBundle: v.optional(v.boolean()),
  include: groupIds,
  exclude: groupIds
}) as (value: unknown, path: string) => MoveChoices
const startOptions = v.object({
  targetPath: v.optional(v.string({ max: 4096 })),
  choices: v.optional(choices),
  fullBundle: v.optional(v.boolean())
}) as (value: unknown, path: string) => ProjectMoveStartOptions
const targetPath = v.string({ nonEmpty: true, max: 4096 })

export function registerProjectMovesHandlers(ipc: IpcRegistrar, deps: { moves: () => ProjectMoves }): void {
  const { moves } = deps
  ipc.handle('project-move-targets', [safeId], (_ctx, projectId) => moves().targets(projectId))
  ipc.handle('project-move-scan', [safeId, v.optional(choices)], (_ctx, projectId, picked) => moves().scan(projectId, picked))
  ipc.handle('project-move-probe', [safeId, endpoint, targetPath], (_ctx, projectId, target, path) => moves().probe(projectId, target, path))
  ipc.handle('project-move-start', [safeId, endpoint, v.optional(startOptions)], async (_ctx, projectId, target, options) =>
    ({ moveId: await moves().move(projectId, target, options ?? {}) }))
  ipc.handle('project-move-stop-now', [moveId], (_ctx, id) => { moves().stopNow(id) })
  ipc.handle('project-move-resume', [moveId], (_ctx, id) => { moves().resume(id) })
  ipc.handle('project-move-cancel', [moveId], (_ctx, id) => moves().cancel(id))
  ipc.handle('project-move-dismiss', [moveId], (_ctx, id) => { moves().dismiss(id) })
  ipc.handle('project-moves-state', [], () => moves().list())
  ipc.handle('project-move-leftovers', [], () => moves().leftovers())
  ipc.handle('project-move-leftover-delete', [endpoint, v.string({ nonEmpty: true, max: 128 })], (_ctx, host, id) => moves().deleteLeftover(host, id))
  ipc.handle('project-move-public-key', [endpoint], (_ctx, target) => moves().publicKey(target))
}
