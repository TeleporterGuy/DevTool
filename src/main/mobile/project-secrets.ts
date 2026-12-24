import type { ProjectsData } from '../../shared/types'
import type { SecretAnswer, SecretRequest } from '../../shared/secrets'
import type { ProjectSecretsIpcDeps } from '../ipc/project-secrets'
import {
  AppErrorCode,
  type ProjectSecretsDeleteParams,
  type ProjectSecretsImportCandidatesResult,
  type ProjectSecretsImportParams,
  type ProjectSecretsImportResult,
  type ProjectSecretsListResult,
  type ProjectSecretsSetConfirmParams,
  type ProjectSecretsSetFileParams,
  type ProjectSecretsSetResult,
  type ProjectSecretsSetValueParams,
  type SecretAnswerParams
} from '../../../protocol/ts/index.ts'
import { mobileProject, type MobileOutcome } from './new-stream'

/**
 * `project.secrets.*` and `secret.answer` (SPEC.md §8.32): the phone's side of a
 * project's secrets, on the host that owns the project. Every op goes through
 * the same deps as the windows' `project-secrets-*` channels (`ipc/project-secrets.ts`),
 * so saving, redaction learning and re-delivery to tasks are theirs. Values go
 * in, never out.
 */

type Outcome<T> = MobileOutcome<{ result: T }>

export interface MobileProjectSecrets {
  list(projectId: string): Outcome<ProjectSecretsListResult>
  setValue(params: ProjectSecretsSetValueParams): Outcome<ProjectSecretsSetResult>
  setFile(params: ProjectSecretsSetFileParams): Outcome<ProjectSecretsSetResult>
  delete(params: ProjectSecretsDeleteParams): Outcome<Record<string, never>>
  setConfirm(params: ProjectSecretsSetConfirmParams): Outcome<Record<string, never>>
  importCandidates(projectId: string): Promise<Outcome<ProjectSecretsImportCandidatesResult>>
  import(params: ProjectSecretsImportParams): Promise<Outcome<ProjectSecretsImportResult>>
}

export interface MobileSecretRequests {
  /** This host's open prompts. */
  list(): SecretRequest[]
  subscribe(listener: () => void): () => void
  answer(params: SecretAnswerParams): Promise<MobileOutcome<object>>
}

function failed(err: unknown): { ok: false; code: string; message: string } {
  return { ok: false, code: AppErrorCode.BadRequest, message: err instanceof Error ? err.message : String(err) }
}

const ON_THIS_HOST = 'Secrets are kept for projects on this host only.'

export function mobileProjectSecrets(peek: () => ProjectsData, deps: ProjectSecretsIpcDeps): MobileProjectSecrets {
  /** A project the phone sees, and that keeps secrets here (not SSH). */
  const place = (projectId: string): MobileOutcome<object> => {
    const found = mobileProject(peek(), projectId)
    if (!found.ok) return found
    if (!deps.projectExists(projectId)) return { ok: false, code: AppErrorCode.Unsupported, message: ON_THIS_HOST }
    return { ok: true }
  }
  const change = <T extends object>(projectId: string, fn: () => T): Outcome<T> => {
    const at = place(projectId)
    if (!at.ok) return at
    try {
      return { ok: true, result: fn() }
    } catch (err) {
      return failed(err)
    }
  }
  return {
    list: (projectId) => {
      const found = mobileProject(peek(), projectId)
      if (!found.ok) return found
      return {
        ok: true,
        result: {
          secrets: deps.projectExists(projectId) ? deps.list(projectId) : [],
          canSave: deps.canSave(),
          settings: deps.settings()
        }
      }
    },
    setValue: ({ projectId, name, value, confirm }) =>
      change(projectId, () => ({ secret: deps.setValue(projectId, name, value, confirm) })),
    setFile: ({ projectId, name, target, content, confirm }) =>
      change(projectId, () => ({ secret: deps.setFile(projectId, name, target, Buffer.from(content, 'base64'), confirm) })),
    delete: ({ projectId, name }) => change(projectId, () => {
      if (!deps.delete(projectId, name)) throw new Error(`${name} is not a secret of this project.`)
      return {}
    }),
    setConfirm: ({ projectId, name, confirm }) => change(projectId, () => {
      if (!deps.setConfirm(projectId, name, confirm)) throw new Error(`${name} is not a secret of this project.`)
      return {}
    }),
    importCandidates: async (projectId) => {
      const at = place(projectId)
      if (!at.ok) return at
      try {
        return { ok: true, result: { candidates: await deps.importCandidates(projectId) } }
      } catch (err) {
        return failed(err)
      }
    },
    import: async ({ projectId, picks }) => {
      const at = place(projectId)
      if (!at.ok) return at
      try {
        const { imported, errors } = await deps.importPicks(projectId, picks)
        return { ok: true, result: { imported, errors } }
      } catch (err) {
        return failed(err)
      }
    }
  }
}

export interface SecretRequestsHost {
  list(): SecretRequest[]
  subscribe(listener: () => void): () => void
  answer(id: string, answer: SecretAnswer): Promise<{ ok: true; rememberFailed?: boolean } | { ok: false; error: string }>
}

/**
 * The phone answers a prompt its inbox lists: only one of a project it sees.
 * A refused answer (a value for an approval, a saved value that can't be read)
 * keeps the prompt open, as in a window.
 */
export function mobileSecretRequests(peek: () => ProjectsData, host: SecretRequestsHost): MobileSecretRequests {
  return {
    list: () => host.list(),
    subscribe: (listener) => host.subscribe(listener),
    answer: async ({ requestId, answer }) => {
      const request = host.list().find(r => r.id === requestId)
      if (!request || !mobileProject(peek(), request.projectId).ok) {
        return { ok: false, code: AppErrorCode.NotFound, message: 'That request is gone.' }
      }
      const outcome = await host.answer(requestId, answer)
      if (!outcome.ok) {
        const gone = !host.list().some(r => r.id === requestId)
        return { ok: false, code: gone ? AppErrorCode.NotFound : AppErrorCode.BadRequest, message: outcome.error }
      }
      return { ok: true }
    }
  }
}
