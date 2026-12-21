/**
 * Project secrets: named values and whole files that belong to a project and
 * live, encrypted, on the host that owns it (`main/secrets/project-secret-store.ts`).
 * Every task of the project gets them: values as env vars, files written where
 * their target says (`main/secrets/task-secrets.ts`).
 *
 * Clients (windows, the phone) only ever see {@link ProjectSecretInfo}: names,
 * kind, target and flags. Values never leave the host except sealed to another
 * host (`protocol/ts/seal.ts`).
 */

export interface VariableSensitivity {
  key: string
  sensitive: boolean
}

export interface SensitivityChange extends VariableSensitivity {
  /** A replacement must never inherit an open editor's choice. */
  savedAt: number
}

export type ProjectSecretKind = 'value' | 'file'

/** One secret as a client sees it: everything but the value. */
export interface ProjectSecretInfo {
  name: string
  kind: ProjectSecretKind
  /** A file's target: `~/.aws/credentials` (home) or `config/master.key` (in the project). */
  target?: string
  /** Confirm each use: a task gets it only after the user approves. */
  confirm: boolean
  /** Bytes of the value or file. */
  size: number
  savedAt: number
  /** Who saved it (a device or host name), when known. */
  savedBy?: string
}

/** `project-secrets-list`: a project's secrets on its host, and that host's switches. */
export interface ProjectSecretsList {
  secrets: ProjectSecretInfo[]
  /** The host can encrypt secrets now (a desktop's keychain said yes, a server's key file is there). */
  canSave: boolean
  settings: ProjectSecretsSettings
}

/** What a change to a project's secrets answers. */
export type ProjectSecretsResult<T = Record<string, never>> = ({ ok: true } & T) | { ok: false; error: string }

/** A file on the project's host Import from this host offers. */
export interface ProjectSecretImportCandidate {
  /** Where the file is on that host. */
  path: string
  /** The secret's target: `~/.aws/credentials` or `.env.local`. */
  target: string
  /** The name it is saved under unless the user picks another. */
  name: string
  size: number
  /** Over the file limit: listed, but import refuses it. */
  tooBig: boolean
}

export interface ProjectSecretImportPick {
  target: string
  /** Defaults to the candidate's name. */
  name?: string
}

export interface ProjectSecretImportResult {
  imported: ProjectSecretInfo[]
  errors: { target: string; error: string }[]
}

/** A DevTool server's hello feature: it keeps project secrets and serves the `project-secrets-*` channels. */
export const SECRETS_HOST_FEATURE = 'secrets'

/** Per-host switches, stored in that host's `project-secrets.json`. */
export interface ProjectSecretsSettings {
  /** Give tasks their project's secrets. Off: nothing is delivered, secrets stay stored. */
  deliver: boolean
  /** New secrets start flagged Confirm each use. */
  confirmNew: boolean
}

export const DEFAULT_PROJECT_SECRETS_SETTINGS: ProjectSecretsSettings = { deliver: true, confirmNew: false }

export const PROJECT_SECRET_VALUE_MAX = 64 * 1024
export const PROJECT_SECRET_FILE_MAX = 1024 * 1024
export const PROJECT_SECRETS_PER_PROJECT_MAX = 200

/** Env-var safe, upper case: a value becomes `NAME=value` in every process of a task. */
export const VALUE_SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/
/** A file's name is a slug (`aws-credentials`); it never reaches an environment. */
export const FILE_SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function validValueSecretName(name: string): boolean {
  return VALUE_SECRET_NAME_RE.test(name)
}

export function validFileSecretName(name: string): boolean {
  return FILE_SECRET_NAME_RE.test(name)
}

/** A relative path normalized to `a/b`, or null when it is empty, absolute, escapes with `..` or enters `.git`. */
function safeRelative(raw: string): string | null {
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.includes('\0')) return null
  const parts: string[] = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    parts.push(part)
  }
  if (parts.length === 0) return null
  // Any `.git`, in any case (macOS and Windows folders ignore case).
  if (parts.some(part => part.toLowerCase() === '.git')) return null
  return parts.join('/')
}

/**
 * A file secret's target normalized (`~/.aws/credentials`, `config/master.key`),
 * or null when it isn't one: only `~/...` or a path inside the project, never
 * another absolute path, `..` or `.git`. Plain string work, so it reads the same
 * on every platform.
 */
export function safeSecretTarget(target: string): string | null {
  const raw = target.trim().replace(/\\/g, '/')
  if (raw.startsWith('~/')) {
    const rel = safeRelative(raw.slice(2))
    return rel ? `~/${rel}` : null
  }
  if (raw.startsWith('~')) return null
  return safeRelative(raw)
}

export function isHomeTarget(target: string): boolean {
  return target.startsWith('~/')
}

/** The name a file secret gets from its target, which the user can change: `~/.aws/credentials` → `aws-credentials`. */
export function fileSecretNameFor(target: string): string {
  const rel = target.startsWith('~/') ? target.slice(2) : target
  const slug = rel
    .split('/')
    .map(part => part.replace(/^\.+/, ''))
    .filter(Boolean)
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
  return slug || 'file'
}

/**
 * A home file a tool can be pointed at: instead of writing into the real home,
 * the task gets a private copy and the tool's env var names it. `file` is where
 * the copy goes inside the task's own dir.
 */
export interface HomePointer {
  target: string
  env: string
  file: string
  /** The var names the folder holding the file (Docker), not the file. */
  dir?: boolean
}

export const HOME_POINTERS: readonly HomePointer[] = [
  { target: '~/.aws/credentials', env: 'AWS_SHARED_CREDENTIALS_FILE', file: 'aws/credentials' },
  { target: '~/.aws/config', env: 'AWS_CONFIG_FILE', file: 'aws/config' },
  { target: '~/.kube/config', env: 'KUBECONFIG', file: 'kube/config' },
  { target: '~/.docker/config.json', env: 'DOCKER_CONFIG', file: 'docker/config.json', dir: true },
  {
    target: '~/.config/gcloud/application_default_credentials.json',
    env: 'GOOGLE_APPLICATION_CREDENTIALS',
    file: 'gcloud/application_default_credentials.json'
  },
  { target: '~/.npmrc', env: 'NPM_CONFIG_USERCONFIG', file: 'npmrc' }
]

export function homePointerFor(target: string): HomePointer | null {
  return HOME_POINTERS.find(p => p.target === target) ?? null
}

/** Home files Import from this host offers when they exist (plus the project's ignored `.env*` files). */
export const IMPORTABLE_HOME_FILES: readonly string[] = [
  '~/.aws/credentials',
  '~/.aws/config',
  '~/.kube/config',
  '~/.docker/config.json',
  '~/.npmrc',
  '~/.netrc',
  '~/.config/gcloud/application_default_credentials.json'
]

/** Settings as another host or a window sent them; anything malformed falls back to the default. */
export function parseProjectSecretsSettings(value: unknown): ProjectSecretsSettings {
  const o = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  return {
    deliver: typeof o.deliver === 'boolean' ? o.deliver : DEFAULT_PROJECT_SECRETS_SETTINGS.deliver,
    confirmNew: typeof o.confirmNew === 'boolean' ? o.confirmNew : DEFAULT_PROJECT_SECRETS_SETTINGS.confirmNew
  }
}

/**
 * The values inside a credentials file worth redacting: the right side of
 * `key = value`, `key: value` and `export KEY=value` lines (ini, dotenv, yaml),
 * quotes stripped. Redaction skips the short ones itself.
 */
export function secretValuesInFile(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z0-9_.-]+)\s*[=:]\s*(.+?)\s*$/.exec(line)
    if (!m) continue
    let value = m[2]
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) value = value.slice(1, -1)
    if (value) out.push({ key: m[1], value })
  }
  return out
}
