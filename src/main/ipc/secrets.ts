import type { IpcRegistrar } from './registrar'
import { v } from './validate'
import { SECRET_VALUE_MAX, type SecretAnswer } from '../../shared/secrets'
import type { SecretRequests } from '../secrets/secret-requests'

export interface SecretIpcDeps {
  requests: Pick<SecretRequests, 'list' | 'answer'>
}

const id = v.string({ nonEmpty: true, max: 200 })

const answer = v.union(
  v.object({ kind: v.literal('value'), value: v.string({ nonEmpty: true, max: SECRET_VALUE_MAX }), remember: v.boolean() }, 'reject'),
  v.object({ kind: v.literal('saved') }, 'reject'),
  v.object({ kind: v.literal('allow') }, 'reject'),
  v.object({ kind: v.literal('decline') }, 'reject')
)

/**
 * The windows' side of the open secret prompts: an agent's `request_secret`
 * and Confirm each use approvals, and the user's answers. No channel ever sends
 * a value back to a window. A project's saved secrets are `ipc/project-secrets.ts`.
 */
export function registerSecretHandlers(ipc: IpcRegistrar, deps: SecretIpcDeps): void {
  ipc.handle('secret-requests-get', [], () => deps.requests.list())
  // The third argument, the request's tab, only routes it: a server task's prompt is answered on its server.
  ipc.handle('secret-answer', [id, answer, v.optional(id)], (_ctx, requestId, reply) => deps.requests.answer(requestId, reply as SecretAnswer))
}
