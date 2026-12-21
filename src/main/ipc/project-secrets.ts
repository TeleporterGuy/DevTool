import type { SensitivityChange, VariableSensitivity } from '../../shared/project-secrets'
import type { IpcRegistrar } from './registrar'
import { v } from './validate'
import {
  FILE_SECRET_NAME_RE,
  PROJECT_SECRET_FILE_MAX,
  PROJECT_SECRET_VALUE_MAX,
  PROJECT_SECRETS_PER_PROJECT_MAX,
  type ProjectSecretInfo,
  type ProjectSecretsList,
  type ProjectSecretsResult,
  type ProjectSecretsSettings
} from '../../shared/project-secrets'
import { SECRET_NAME_RE } from '../../shared/secrets'
import type { ImportCandidate, ImportPick, ImportResult } from '../secrets/import-candidates'

/**
 * A project's secrets, on the host that owns the project (routed by project,
 * `servers/host-routes.ts`). Windows and the phone are editors only: values go
 * in, names, kinds and targets come back, never a value.
 */

export interface ProjectSecretsIpcDeps {
  projectExists(projectId: string): boolean
  list(projectId: string): ProjectSecretInfo[]
  canSave(): boolean
  settings(): ProjectSecretsSettings
  setSettings(patch: Partial<ProjectSecretsSettings>): ProjectSecretsSettings
  setValue(projectId: string, name: string, value: string, confirm?: boolean): ProjectSecretInfo
  setFile(projectId: string, name: string, target: string, content: Buffer, confirm?: boolean): ProjectSecretInfo
  delete(projectId: string, name: string): boolean
  sensitivity?(projectId: string, name: string, change?: SensitivityChange): VariableSensitivity[]
  setConfirm(projectId: string, name: string, confirm: boolean): boolean
  importCandidates(projectId: string): Promise<ImportCandidate[]>
  importPicks(projectId: string, picks: ImportPick[]): Promise<ImportResult>
}

const id = v.string({ nonEmpty: true, max: 200 })
/** A value's name (lower case too: `request_secret` saved ones) or a file's slug. */
const anyName = v.union(
  v.string({ pattern: SECRET_NAME_RE, patternName: 'a secret name' }),
  v.string({ pattern: FILE_SECRET_NAME_RE, patternName: 'a file secret name' })
)
const target = v.string({ nonEmpty: true, max: 1024 })
const saveOptions = v.optional(v.object({ confirm: v.optional(v.boolean()) }, 'reject'))
/** base64 of at most the file limit. */
const base64 = v.string({ max: Math.ceil(PROJECT_SECRET_FILE_MAX / 3) * 4 + 4, pattern: /^[A-Za-z0-9+/]*={0,2}$/, patternName: 'base64' })
const settingsPatch = v.object({ deliver: v.optional(v.boolean()), confirmNew: v.optional(v.boolean()) }, 'reject')
const host = v.string({ nonEmpty: true, max: 200 })
const picks = v.array(v.object({ target, name: v.optional(v.string({ pattern: FILE_SECRET_NAME_RE, patternName: 'a file secret name' })) }, 'reject'), { max: PROJECT_SECRETS_PER_PROJECT_MAX })

function attempt<T extends object>(fn: () => T): ProjectSecretsResult<T> {
  try {
    return { ok: true, ...fn() }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function registerProjectSecretHandlers(ipc: IpcRegistrar, deps: ProjectSecretsIpcDeps): void {
  const known = (projectId: string): void => {
    if (!deps.projectExists(projectId)) throw new Error('No such project on this host.')
  }

  ipc.handle('project-secrets-list', [id], (_ctx, projectId): ProjectSecretsList => ({
    secrets: deps.projectExists(projectId) ? deps.list(projectId) : [],
    canSave: deps.canSave(),
    settings: deps.settings()
  }))

  ipc.handle('project-secrets-set-value', [id, anyName, v.string({ nonEmpty: true, max: PROJECT_SECRET_VALUE_MAX }), saveOptions],
    (_ctx, projectId, name, value, options) => attempt(() => {
      known(projectId)
      return { secret: deps.setValue(projectId, name, value, options?.confirm) }
    }))

  ipc.handle('project-secrets-set-file', [id, anyName, target, base64, saveOptions],
    (_ctx, projectId, name, fileTarget, content, options) => attempt(() => {
      known(projectId)
      return { secret: deps.setFile(projectId, name, fileTarget, Buffer.from(content, 'base64'), options?.confirm) }
    }))

  ipc.handle('project-secrets-delete', [id, anyName], (_ctx, projectId, name) => attempt(() => {
    known(projectId)
    if (!deps.delete(projectId, name)) throw new Error(`${name} is not a secret of this project.`)
    return {}
  }))

  ipc.handle('project-secrets-sensitivity', [id, anyName, v.optional(v.object({ key: v.string({ pattern: SECRET_NAME_RE }), sensitive: v.boolean(), savedAt: v.number() }, 'reject'))],
    (_ctx, projectId, name, change) => attempt(() => {
      known(projectId)
      if (!deps.sensitivity) throw new Error('Update the host to edit sensitivity.')
      return { variables: deps.sensitivity(projectId, name, change) }
    }))

  ipc.handle('project-secrets-set-confirm', [id, anyName, v.boolean()], (_ctx, projectId, name, confirm) => attempt(() => {
    known(projectId)
    if (!deps.setConfirm(projectId, name, confirm)) throw new Error(`${name} is not a secret of this project.`)
    return {}
  }))

  ipc.handle('project-secrets-import-candidates', [id], async (_ctx, projectId): Promise<ImportCandidate[]> => {
    known(projectId)
    return deps.importCandidates(projectId)
  })

  ipc.handle('project-secrets-import', [id, picks], async (_ctx, projectId, chosen): Promise<ProjectSecretsResult<ImportResult>> => {
    if (!deps.projectExists(projectId)) return { ok: false, error: 'No such project on this host.' }
    try {
      return { ok: true, ...(await deps.importPicks(projectId, chosen)) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // The first argument names the host (`local` or a server id): it only routes the call.
  ipc.handle('project-secrets-settings-get', [host], (): ProjectSecretsSettings => deps.settings())
  ipc.handle('project-secrets-settings-set', [host, settingsPatch], (_ctx, _host, patch): ProjectSecretsSettings => deps.setSettings(patch))
}
