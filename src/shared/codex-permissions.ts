import { codexModePolicy } from './claude-chat'

/**
 * `/permissions` in a Codex chat. Codex has no allow/ask/deny rules like Claude:
 * what it may do is a sandbox (read only, the project folder, or everything),
 * an approval policy (when it asks), and who answers its approval requests (you,
 * or Codex's own auto-review agent). The two Ask modes also pick the reviewer. The
 * dialog adds the rest of what `codex app-server` lets a client set on a thread:
 * the reviewer, network access and extra writable folders in the sandbox, and a
 * named permissions profile from `config.toml`. Changes apply to the running
 * thread (`thread/settings/update`) and to every later turn; "Save as default"
 * writes them to the user's `config.toml` for new chats.
 */

/** `approvals_reviewer`: `guardian_subagent` is the older name of `auto_review`. */
export const CODEX_REVIEWERS = [
  { value: 'user', label: 'You', description: 'Approval requests come to you as cards' },
  { value: 'auto_review', label: 'Auto-review', description: "Codex's review agent approves or denies requests by risk; only what it can't decide reaches you" }
] as const

export type CodexReviewer = typeof CODEX_REVIEWERS[number]['value']

export function isCodexReviewer(value: unknown): value is CodexReviewer {
  return CODEX_REVIEWERS.some((r) => r.value === value)
}

/** A reviewer as Codex names it, the old name folded into the new one. */
export function normalizeReviewer(value: unknown): CodexReviewer | undefined {
  if (value === 'guardian_subagent') return 'auto_review'
  return isCodexReviewer(value) ? value : undefined
}

/** A permissions profile `permissionProfile/list` offers (`:workspace`, or one of `config.toml`'s). */
export interface CodexPermissionProfile {
  id: string
  description?: string
  allowed: boolean
}

/** What the thread runs with now, as Codex reported it last (`thread/settings/updated`, `thread/start`). */
export interface CodexEffectivePermissions {
  approvalPolicy?: string
  /** `readOnly`, `workspaceWrite`, `dangerFullAccess`, `externalSandbox`. */
  sandbox?: string
  networkAccess?: boolean
  writableRoots?: string[]
  reviewer?: string
  profile?: string
}

/** The user's `config.toml` defaults these settings start from. */
export interface CodexPermissionDefaults {
  reviewer?: CodexReviewer
  networkAccess: boolean
  writableRoots: string[]
  approvalPolicy?: string
  sandboxMode?: string
  /** The user config file "Save as default" writes. */
  configPath?: string
  /** Settings an admin layer (MDM, system, managed config) fixes: they can't be changed here. */
  locked: string[]
}

export interface CodexPermissions {
  /** DevTool's mode (`CODEX_CHAT_MODES`): the sandbox and approval policy. */
  mode: string
  reviewer: CodexReviewer
  /** Network access inside the workspace-write sandbox (Ask and Auto). */
  networkAccess: boolean
  /** Folders writable besides the project folder (Ask and Auto). */
  writableRoots: string[]
  /** A named profile used instead of the mode's sandbox; absent when none. */
  profile?: string
  /** Named profiles from `config.toml` (the built-in `:` ones are the modes). */
  profiles: CodexPermissionProfile[]
  effective?: CodexEffectivePermissions
  defaults: CodexPermissionDefaults
  /** The chat's folder: always writable in Ask and Auto. */
  cwd: string
}

export type CodexPermissionsChange =
  | { kind: 'mode'; mode: string }
  | { kind: 'reviewer'; reviewer: CodexReviewer }
  | { kind: 'network'; enabled: boolean }
  | { kind: 'writable-root'; path: string; action: 'add' | 'remove' }
  | { kind: 'profile'; profile: string | null }
  /** Write the reviewer, network access and writable folders to `config.toml`. */
  | { kind: 'save-defaults' }

/** The parts of a chat's permissions a session keeps beside its mode. */
export interface CodexPermissionExtras {
  reviewer?: CodexReviewer
  networkAccess: boolean
  writableRoots: string[]
  profile?: string
}

/** A folder as the sandbox takes it: absolute, without a trailing slash. */
export function normalizeRoot(path: string): string | null {
  const trimmed = path.trim()
  if (!trimmed || trimmed.length > 4096) return null
  const absolute = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')
  if (!absolute) return null
  const stripped = trimmed.replace(/[\\/]+$/u, '')
  return stripped || trimmed.slice(0, 1)
}

/** Extras with one change applied; null when the change isn't one of theirs or changes nothing. */
export function applyExtrasChange(extras: CodexPermissionExtras, change: CodexPermissionsChange): CodexPermissionExtras | null {
  switch (change.kind) {
    case 'reviewer':
      return extras.reviewer === change.reviewer ? null : { ...extras, reviewer: change.reviewer }
    case 'network':
      return extras.networkAccess === change.enabled ? null : { ...extras, networkAccess: change.enabled }
    case 'writable-root': {
      const root = normalizeRoot(change.path)
      if (!root) throw new Error('Give the folder as an absolute path.')
      const has = extras.writableRoots.includes(root)
      if (change.action === 'add') return has ? null : { ...extras, writableRoots: [...extras.writableRoots, root] }
      return has ? { ...extras, writableRoots: extras.writableRoots.filter((r) => r !== root) } : null
    }
    case 'profile': {
      const profile = change.profile?.trim() || undefined
      if (profile === extras.profile) return null
      const { profile: _old, ...rest } = extras
      return profile ? { ...rest, profile } : rest
    }
    default:
      return null
  }
}

/**
 * The sandbox a mode stands for, with the chat's network access and extra
 * folders (`turn/start` and `thread/settings/update` take the policy, not the mode).
 */
export function codexSandboxPolicy(mode: string | undefined, cwd: string, extras: Pick<CodexPermissionExtras, 'networkAccess' | 'writableRoots'> = { networkAccess: false, writableRoots: [] }): Record<string, unknown> {
  const { sandbox } = codexModePolicy(mode)
  if (sandbox === 'read-only') return { type: 'readOnly', networkAccess: false }
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' }
  const roots = [cwd, ...extras.writableRoots.filter((root) => root !== cwd)]
  return { type: 'workspaceWrite', writableRoots: roots, networkAccess: extras.networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
}

/**
 * The permission fields of a `turn/start` or `thread/settings/update`: the mode's
 * approval policy, then either the named profile or the sandbox (Codex refuses both).
 */
export function codexPermissionParams(mode: string | undefined, cwd: string, extras: CodexPermissionExtras): Record<string, unknown> {
  const policy = codexModePolicy(mode)
  return {
    approvalPolicy: policy.approvalPolicy,
    ...(extras.reviewer ? { approvalsReviewer: extras.reviewer } : {}),
    ...(extras.profile ? { permissions: extras.profile } : { sandboxPolicy: codexSandboxPolicy(mode, cwd, extras) })
  }
}

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** Layers whose settings DevTool can't override from here. */
const ADMIN_LAYERS = new Set(['mdm', 'system', 'enterpriseManaged', 'legacyManagedConfigTomlFromFile', 'legacyManagedConfigTomlFromMdm'])

const DEFAULT_KEYS = ['approvals_reviewer', 'sandbox_workspace_write.network_access', 'sandbox_workspace_write.writable_roots', 'approval_policy', 'sandbox_mode']

/** `config/read` (with layers) as the defaults the dialog starts from. */
export function codexPermissionDefaults(result: unknown): CodexPermissionDefaults {
  const r = obj(result)
  const config = obj(r?.config) ?? {}
  const sww = obj(config.sandbox_workspace_write)
  const origins = obj(r?.origins) ?? {}
  const locked = DEFAULT_KEYS.filter((key) => {
    const type = str(obj(obj(origins[key])?.name)?.type)
    return type !== undefined && ADMIN_LAYERS.has(type)
  })
  const layers = Array.isArray(r?.layers) ? r.layers.map(obj) : []
  const user = layers.map((layer) => obj(layer?.name)).find((name) => name?.type === 'user' && !name.profile)
  const reviewer = normalizeReviewer(config.approvals_reviewer)
  return {
    ...(reviewer ? { reviewer } : {}),
    networkAccess: sww?.network_access === true,
    writableRoots: strings(sww?.writable_roots),
    ...(str(config.approval_policy) ? { approvalPolicy: str(config.approval_policy) } : {}),
    ...(str(config.sandbox_mode) ? { sandboxMode: str(config.sandbox_mode) } : {}),
    ...(str(user?.file) ? { configPath: str(user?.file) } : {}),
    locked
  }
}

/** `permissionProfile/list`: the named profiles, the built-in `:` ones left out (the modes are those). */
export function codexProfiles(result: unknown): CodexPermissionProfile[] {
  const data = Array.isArray(obj(result)?.data) ? obj(result)!.data as unknown[] : []
  return data.flatMap((raw) => {
    const p = obj(raw)
    const id = str(p?.id)
    if (!p || !id || id.startsWith(':')) return []
    return [{ id, ...(str(p.description) ? { description: str(p.description) } : {}), allowed: p.allowed !== false }]
  })
}

function approvalName(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  return obj(value)?.granular ? 'granular' : undefined
}

/** A thread's settings (`thread/settings/updated`'s `threadSettings`, or `thread/start`'s result) as what it runs with. */
export function codexEffectivePermissions(settings: unknown): CodexEffectivePermissions {
  const s = obj(settings) ?? {}
  const sandbox = obj(s.sandboxPolicy) ?? obj(s.sandbox)
  const profile = str(obj(s.activePermissionProfile)?.id) ?? str(s.permissions)
  const approval = approvalName(s.approvalPolicy)
  const reviewer = str(s.approvalsReviewer)
  return {
    ...(approval ? { approvalPolicy: approval } : {}),
    ...(str(sandbox?.type) ? { sandbox: str(sandbox?.type) } : {}),
    ...(typeof sandbox?.networkAccess === 'boolean' ? { networkAccess: sandbox.networkAccess } : {}),
    ...(Array.isArray(sandbox?.writableRoots) ? { writableRoots: strings(sandbox?.writableRoots) } : {}),
    ...(reviewer ? { reviewer } : {}),
    ...(profile ? { profile } : {})
  }
}

/** The `config/batchWrite` edits "Save as default" makes. */
export function codexDefaultEdits(extras: CodexPermissionExtras, reviewer: CodexReviewer): { keyPath: string; value: unknown; mergeStrategy: 'replace' }[] {
  return [
    { keyPath: 'approvals_reviewer', value: reviewer, mergeStrategy: 'replace' },
    { keyPath: 'sandbox_workspace_write.network_access', value: extras.networkAccess, mergeStrategy: 'replace' },
    { keyPath: 'sandbox_workspace_write.writable_roots', value: extras.writableRoots, mergeStrategy: 'replace' }
  ]
}

/** One line for the sandbox Codex reports: what it can touch. Codex lists the folders beyond `cwd` (and may list `cwd`). */
export function describeSandbox(effective: CodexEffectivePermissions | undefined, cwd?: string): string | undefined {
  switch (effective?.sandbox) {
    case 'readOnly': return 'Read only'
    case 'workspaceWrite': {
      const more = (effective.writableRoots ?? []).filter((root) => root !== cwd).length
      return `Project folder${more > 0 ? ` + ${more} more` : ''}${effective.networkAccess ? ', with network' : ', no network'}`
    }
    case 'dangerFullAccess': return 'No sandbox (full access)'
    case 'externalSandbox': return 'External sandbox'
    default: return undefined
  }
}

/** One line for an approval policy. */
export function describeApproval(policy: string | undefined): string | undefined {
  switch (policy) {
    case 'untrusted': return 'Asks before anything not known to be safe'
    case 'on-request': return 'Asks when it needs to leave the sandbox'
    case 'on-failure': return 'Asks when a sandboxed command fails'
    case 'never': return 'Never asks'
    case 'granular': return 'Asks for some kinds of requests'
    default: return undefined
  }
}

/** A change from the wire (IPC, phone), checked; throws with a message to show. */
export function parseCodexPermissionsChange(value: unknown): CodexPermissionsChange {
  const v = obj(value)
  switch (v?.kind) {
    case 'mode':
      if (typeof v.mode !== 'string' || !v.mode) break
      return { kind: 'mode', mode: v.mode }
    case 'reviewer': {
      const reviewer = normalizeReviewer(v.reviewer)
      if (!reviewer) break
      return { kind: 'reviewer', reviewer }
    }
    case 'network':
      if (typeof v.enabled !== 'boolean') break
      return { kind: 'network', enabled: v.enabled }
    case 'writable-root':
      if (typeof v.path !== 'string' || !v.path.trim() || v.path.length > 4096 || (v.action !== 'add' && v.action !== 'remove')) break
      return { kind: 'writable-root', path: v.path, action: v.action }
    case 'profile':
      if (v.profile !== null && (typeof v.profile !== 'string' || v.profile.length > 200)) break
      return { kind: 'profile', profile: v.profile as string | null }
    case 'save-defaults':
      return { kind: 'save-defaults' }
  }
  throw new Error('Not a permissions change')
}
