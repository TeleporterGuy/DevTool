import type { SensitivityChange, VariableSensitivity } from '../../shared/project-secrets'
import fs from 'fs'
import path from 'path'
import { atomicWriteFileSync } from '../atomic-write'
import { SafeStorageKeyProvider, secretAad, type KeyProvider } from './key-provider'
import { validSecretName } from '../../shared/secrets'
import {
  DEFAULT_PROJECT_SECRETS_SETTINGS,
  PROJECT_SECRETS_PER_PROJECT_MAX,
  PROJECT_SECRET_FILE_MAX,
  PROJECT_SECRET_VALUE_MAX,
  parseProjectSecretsSettings,
  safeSecretTarget,
  secretValuesInFile,
  validFileSecretName,
  validValueSecretName,
  type ProjectSecretInfo,
  type ProjectSecretKind,
  type ProjectSecretsSettings
} from '../../shared/project-secrets'

/**
 * A project's secrets on the host that owns it: `<configDir>/project-secrets.json`
 * (mode 0600), every value or file encrypted on its own with the host's
 * {@link KeyProvider} and bound to `projectId|name`. Names, kinds and targets
 * stay in clear so the list shows without touching the key.
 *
 * Replaces v1 `secrets.json` (remembered `request_secret` values), which
 * {@link ProjectSecretStore.migrateLegacy} folds in once.
 */

interface StoredEntry {
  kind: ProjectSecretKind
  target?: string
  nonSensitive?: string[]
  confirm: boolean
  /** base64 of the encrypted value or file. */
  data: string
  size: number
  savedAt: number
  savedBy?: string
}

interface StoredProject {
  /** Keyed one level down so a per-stream layer can sit beside it later. */
  secrets: Record<string, StoredEntry>
}

interface ProjectSecretsFile {
  version: 2
  settings: ProjectSecretsSettings
  projects: Record<string, StoredProject>
}

/** A decrypted secret, for delivery to a task or a move. Never sent to a client. */
export interface DecryptedProjectSecret {
  name: string
  kind: ProjectSecretKind
  target?: string
  nonSensitive?: string[]
  confirm: boolean
  data: Buffer
}

/** A secret as a move carries it, sealed to the target host (`move-pack`). */
export interface MovedProjectSecret {
  name: string
  kind: ProjectSecretKind
  target?: string
  nonSensitive?: string[]
  confirm: boolean
  savedAt: number
  savedBy?: string
  data: Buffer
}

export interface SaveOptions {
  /** Defaults to the setting Confirm each use for new secrets, or the replaced secret's flag. */
  confirm?: boolean
  savedBy?: string
  now?: number
  /**
   * Accept any env-var name, lower case too (`request_secret`'s names, as v1
   * remembered ones were): such a name is kept as it is and becomes that env var.
   */
  anyCase?: boolean
}

export const PROJECT_SECRETS_FILE = 'project-secrets.json'
export const LEGACY_SECRETS_FILE = 'secrets.json'
export const LEGACY_SECRETS_MIGRATED = 'secrets.json.migrated'

export class ProjectSecretStore {
  private readonly file: string
  private cache: ProjectSecretsFile | null = null

  constructor(
    private readonly dir: string,
    private readonly keys: KeyProvider,
    private readonly log: (message: string) => void = () => {}
  ) {
    this.file = path.join(dir, PROJECT_SECRETS_FILE)
  }

  /** Whether this host can save secrets now. */
  canSave(): boolean {
    return this.keys.isAvailable()
  }

  list(projectId: string): ProjectSecretInfo[] {
    const entries = this.read().projects[projectId]?.secrets ?? {}
    return Object.entries(entries)
      .map(([name, e]) => info(name, e))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  has(projectId: string, name: string): boolean {
    return !!this.read().projects[projectId]?.secrets[name]
  }

  /** Projects that have any secret; reads the file only, never the key. */
  projectIds(): string[] {
    return Object.keys(this.read().projects)
  }

  /** Saves a named value (an env var for every task). */
  setValue(projectId: string, name: string, value: string, options: SaveOptions = {}): ProjectSecretInfo {
    if (!(options.anyCase ? validSecretName(name) : validValueSecretName(name))) throw new Error(`${name} is not a valid name: use A-Z, 0-9 and _, not starting with a digit.`)
    const bytes = Buffer.from(value, 'utf-8')
    if (bytes.length === 0) throw new Error('The value is empty.')
    if (bytes.length > PROJECT_SECRET_VALUE_MAX) throw new Error(`The value is over ${PROJECT_SECRET_VALUE_MAX / 1024} KiB.`)
    return this.save(projectId, name, 'value', undefined, bytes, options)
  }

  /** Saves a whole file for `target` (`~/.aws/credentials` or a path inside the project). */
  setFile(projectId: string, name: string, target: string, content: Buffer | string, options: SaveOptions = {}): ProjectSecretInfo {
    if (!validFileSecretName(name)) throw new Error(`${name} is not a valid file name: use a-z, 0-9, ., _ and -.`)
    const normalized = safeSecretTarget(target)
    if (!normalized) throw new Error(`${target} is not a place a secret file can go: use ~/... or a path inside the project.`)
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
    if (bytes.length > PROJECT_SECRET_FILE_MAX) throw new Error(`The file is over ${PROJECT_SECRET_FILE_MAX / 1024 / 1024} MiB.`)
    const clash = Object.entries(this.read().projects[projectId]?.secrets ?? {})
      .find(([other, e]) => other !== name && e.kind === 'file' && e.target === normalized)
    if (clash) throw new Error(`${clash[0]} already goes to ${normalized}.`)
    return this.save(projectId, name, 'file', normalized, bytes, options)
  }

  /** The decrypted secret, or null when there is none or it can't be decrypted. */
  get(projectId: string, name: string): DecryptedProjectSecret | null {
    const entry = this.read().projects[projectId]?.secrets[name]
    if (!entry) return null
    try {
      const data = this.keys.decrypt(Buffer.from(entry.data, 'base64'), secretAad(projectId, name))
      return { name, kind: entry.kind, ...(entry.target ? { target: entry.target } : {}), confirm: entry.confirm, ...(entry.nonSensitive ? { nonSensitive: entry.nonSensitive } : {}), data }
    } catch (err) {
      this.log(`projectSecrets decrypt-failed project=${projectId} name=${name} error=${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  /** Every secret of a project that decrypts. */
  getAll(projectId: string): DecryptedProjectSecret[] {
    const out: DecryptedProjectSecret[] = []
    for (const name of Object.keys(this.read().projects[projectId]?.secrets ?? {})) {
      const secret = this.get(projectId, name)
      if (secret) out.push(secret)
    }
    return out
  }

  /**
   * Every value redaction must know, in every project: values whole, and the
   * values inside files (`aws_secret_access_key = ...`) as `name.key`.
   */
  all(): { name: string; value: string }[] {
    const out: { name: string; value: string }[] = []
    for (const projectId of this.projectIds()) {
      for (const secret of this.getAll(projectId)) out.push(...secretRedactions(secret))
    }
    return out
  }

  sensitivity(projectId: string, name: string, change?: SensitivityChange): VariableSensitivity[] {
    const secret = this.get(projectId, name)
    if (!secret) throw new Error('Cannot read this secret.')
    const rows = secret.kind === 'value' ? [] : secretValuesInFile(secret.data.toString('utf8'))
    const keys = secret.kind === 'value' ? [name] : [...new Set(rows.map(row => row.key).filter(validSecretName))]
    const ambiguous = ambiguousKeys(rows)
    const visible = new Set(secret.nonSensitive)
    if (change) {
      if (!keys.includes(change.key)) throw new Error('Unknown variable.')
      if (!change.sensitive && ambiguous.has(change.key)) throw new Error(`${change.key} is in this file more than once with different values, so it stays sensitive.`)
      if (change.sensitive) visible.delete(change.key)
      else visible.add(change.key)
      const file = this.read()
      const entry = file.projects[projectId].secrets[name]
      if (entry.savedAt !== change.savedAt) throw new Error('The saved value changed. Reopen project settings.')
      this.write(withEntry(file, projectId, name, { ...entry, nonSensitive: [...visible] }))
    }
    return keys.map(key => ({ key, sensitive: !visible.has(key) || ambiguous.has(key) }))
  }

  setConfirm(projectId: string, name: string, confirm: boolean): boolean {
    const file = this.read()
    const entry = file.projects[projectId]?.secrets[name]
    if (!entry) return false
    if (entry.confirm === confirm) return true
    this.write(withEntry(file, projectId, name, { ...entry, confirm }))
    return true
  }

  delete(projectId: string, name: string): boolean {
    const file = this.read()
    const entries = file.projects[projectId]?.secrets
    if (!entries?.[name]) return false
    const { [name]: _gone, ...rest } = entries
    const projects = { ...file.projects }
    if (Object.keys(rest).length > 0) projects[projectId] = { ...projects[projectId], secrets: rest }
    else delete projects[projectId]
    this.write({ ...file, projects })
    return true
  }

  /**
   * Every secret of a project that decrypts, with what the list shows, for a
   * move to seal to its target.
   */
  exportProject(projectId: string): MovedProjectSecret[] {
    const entries = this.read().projects[projectId]?.secrets ?? {}
    const out: MovedProjectSecret[] = []
    for (const [name, entry] of Object.entries(entries)) {
      const secret = this.get(projectId, name)
      if (!secret) continue
      out.push({
        name, kind: entry.kind, ...(entry.target ? { target: entry.target } : {}), confirm: entry.confirm,
        ...(entry.nonSensitive ? { nonSensitive: entry.nonSensitive } : {}),
        savedAt: entry.savedAt, ...(entry.savedBy ? { savedBy: entry.savedBy } : {}), data: secret.data
      })
    }
    return out
  }

  /**
   * Takes a moved project's secrets in, re-encrypted with this host's key. A
   * moved secret replaces one of the same name, and a file secret of another
   * name that went to the same target. Checked like any save (they came from
   * another host); nothing is written unless every one is valid.
   */
  importMoved(projectId: string, secrets: readonly MovedProjectSecret[]): { added: string[] } {
    if (!projectId) throw new Error('No project.')
    if (!this.canSave()) throw new Error('This host cannot encrypt secrets.')
    const file = this.read()
    const entries: Record<string, StoredEntry> = { ...(file.projects[projectId]?.secrets ?? {}) }
    const added: string[] = []
    for (const secret of secrets) {
      const { name, kind, data } = secret
      if (!Buffer.isBuffer(data)) throw new Error(`${String(name)} has no content.`)
      let target: string | undefined
      if (kind === 'value') {
        if (!validSecretName(name)) throw new Error(`${String(name)} is not a valid name.`)
        if (data.length === 0 || data.length > PROJECT_SECRET_VALUE_MAX) throw new Error(`${name} has a bad size.`)
      } else if (kind === 'file') {
        if (!validFileSecretName(name)) throw new Error(`${String(name)} is not a valid file name.`)
        target = safeSecretTarget(typeof secret.target === 'string' ? secret.target : '') ?? undefined
        if (!target) throw new Error(`${name} goes to a place a secret file can't go.`)
        if (data.length > PROJECT_SECRET_FILE_MAX) throw new Error(`${name} is too big.`)
        for (const [other, e] of Object.entries(entries)) if (other !== name && e.kind === 'file' && e.target === target) delete entries[other]
      } else {
        throw new Error(`${String(name)} is of an unknown kind.`)
      }
      if (!entries[name]) added.push(name)
      entries[name] = {
        kind,
        ...(target ? { target } : {}),
        ...(secret.nonSensitive ? { nonSensitive: secret.nonSensitive } : {}),
        confirm: secret.confirm === true,
        data: this.keys.encrypt(data, secretAad(projectId, name)).toString('base64'),
        size: data.length,
        savedAt: typeof secret.savedAt === 'number' && Number.isFinite(secret.savedAt) ? secret.savedAt : Date.now(),
        ...(typeof secret.savedBy === 'string' && secret.savedBy ? { savedBy: secret.savedBy.slice(0, 200) } : {})
      }
    }
    if (Object.keys(entries).length > PROJECT_SECRETS_PER_PROJECT_MAX) throw new Error(`A project can have at most ${PROJECT_SECRETS_PER_PROJECT_MAX} secrets.`)
    if (secrets.length === 0) return { added }
    this.write({ ...file, projects: { ...file.projects, [projectId]: { ...(file.projects[projectId] ?? {}), secrets: entries } } })
    return { added }
  }

  /** Forgets every secret of a project (it was removed). */
  deleteProject(projectId: string): void {
    const file = this.read()
    if (!file.projects[projectId]) return
    const projects = { ...file.projects }
    delete projects[projectId]
    this.write({ ...file, projects })
  }

  settings(): ProjectSecretsSettings {
    return { ...this.read().settings }
  }

  setSettings(patch: Partial<ProjectSecretsSettings>): ProjectSecretsSettings {
    const file = this.read()
    const settings = parseProjectSecretsSettings({ ...file.settings, ...patch })
    this.write({ ...file, settings })
    return { ...settings }
  }

  /**
   * Folds v1 `secrets.json` in once: each remembered value becomes a value
   * secret flagged Confirm each use, so nothing starts reaching tasks unasked.
   * The old file is renamed to `secrets.json.migrated`, not deleted. Needs the
   * keychain provider the old file was written with; left alone (and tried again
   * next start) when it isn't available or nothing in it decrypts.
   */
  migrateLegacy(): { migrated: number } {
    const legacyFile = path.join(this.dir, LEGACY_SECRETS_FILE)
    if (!(this.keys instanceof SafeStorageKeyProvider) || !fs.existsSync(legacyFile)) return { migrated: 0 }
    if (!this.keys.isAvailable()) return { migrated: 0 }
    let legacy: Record<string, Record<string, { data?: unknown; savedAt?: unknown }>>
    try {
      const raw = JSON.parse(fs.readFileSync(legacyFile, 'utf-8')) as { version?: unknown; projects?: unknown }
      legacy = raw?.version === 1 && raw.projects && typeof raw.projects === 'object' ? raw.projects as typeof legacy : {}
    } catch (err) {
      this.log(`projectSecrets legacy-unreadable error=${err instanceof Error ? err.message : String(err)}`)
      return { migrated: 0 }
    }
    let file = this.read()
    let migrated = 0
    let failed = 0
    for (const [projectId, entries] of Object.entries(legacy)) {
      if (!entries || typeof entries !== 'object') continue
      for (const [name, entry] of Object.entries(entries)) {
        if (!validSecretName(name) || !entry || typeof entry.data !== 'string') continue
        if (file.projects[projectId]?.secrets[name]) continue
        let value: string
        try {
          value = this.keys.decryptLegacy(Buffer.from(entry.data, 'base64'))
        } catch {
          failed += 1
          continue
        }
        const bytes = Buffer.from(value, 'utf-8')
        // Re-encrypted rather than copied: the new entry is bound to its project and name.
        file = withEntry(file, projectId, name, {
          kind: 'value',
          confirm: true,
          data: this.keys.encrypt(bytes, secretAad(projectId, name)).toString('base64'),
          size: bytes.length,
          savedAt: typeof entry.savedAt === 'number' ? entry.savedAt : 0
        })
        migrated += 1
      }
    }
    // Nothing decrypted at all: most likely the keychain said no. Try again next start.
    if (migrated === 0 && failed > 0) {
      this.log(`projectSecrets legacy-migrate-deferred failed=${failed}`)
      return { migrated: 0 }
    }
    if (migrated > 0) this.write(file)
    fs.renameSync(legacyFile, path.join(this.dir, LEGACY_SECRETS_MIGRATED))
    this.log(`projectSecrets legacy-migrated count=${migrated} failed=${failed}`)
    return { migrated }
  }

  private save(projectId: string, name: string, kind: ProjectSecretKind, target: string | undefined, bytes: Buffer, options: SaveOptions): ProjectSecretInfo {
    if (!projectId) throw new Error('No project.')
    if (!this.canSave()) throw new Error('This host cannot encrypt secrets.')
    const file = this.read()
    const entries = file.projects[projectId]?.secrets ?? {}
    const existing = entries[name]
    if (existing && existing.kind !== kind) throw new Error(`${name} is already a ${existing.kind} secret.`)
    if (!existing && Object.keys(entries).length >= PROJECT_SECRETS_PER_PROJECT_MAX) {
      throw new Error(`A project can have at most ${PROJECT_SECRETS_PER_PROJECT_MAX} secrets.`)
    }
    const entry: StoredEntry = {
      kind,
      ...(target ? { target } : {}),
      confirm: options.confirm ?? existing?.confirm ?? file.settings.confirmNew,
      data: this.keys.encrypt(bytes, secretAad(projectId, name)).toString('base64'),
      size: bytes.length,
      savedAt: options.now ?? Date.now(),
      ...(options.savedBy ? { savedBy: options.savedBy } : {})
    }
    this.write(withEntry(file, projectId, name, entry))
    return info(name, entry)
  }

  private read(): ProjectSecretsFile {
    if (this.cache) return this.cache
    let parsed: ProjectSecretsFile = { version: 2, settings: { ...DEFAULT_PROJECT_SECRETS_SETTINGS }, projects: {} }
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf-8')) as Partial<ProjectSecretsFile>
      if (raw && raw.version === 2) {
        parsed = {
          version: 2,
          settings: parseProjectSecretsSettings(raw.settings),
          projects: raw.projects && typeof raw.projects === 'object' ? sanitize(raw.projects) : {}
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`projectSecrets unreadable error=${err instanceof Error ? err.message : String(err)}`)
    }
    this.cache = parsed
    return parsed
  }

  private write(next: ProjectSecretsFile): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(this.file, JSON.stringify(next, null, 2), 0o600)
    this.cache = next
  }
}

/**
 * Keys a file repeats with different values (one per AWS profile, say). A key
 * name can't tell those apart, so they are always redacted.
 */
function ambiguousKeys(rows: readonly { key: string; value: string }[]): Set<string> {
  const first = new Map<string, string>()
  const out = new Set<string>()
  for (const { key, value } of rows) {
    if (!first.has(key)) first.set(key, value)
    else if (first.get(key) !== value) out.add(key)
  }
  return out
}

/** What redaction must know of one secret: a value whole, a file's `key = value` values as `name.key`. */
export function secretRedactions(secret: Pick<DecryptedProjectSecret, 'name' | 'kind' | 'data' | 'nonSensitive'>): { name: string; value: string }[] {
  const text = secret.data.toString('utf-8')
  const visible = new Set(secret.nonSensitive)
  if (secret.kind === 'value') return visible.has(secret.name) ? [] : [{ name: secret.name, value: text }]
  const rows = secretValuesInFile(text)
  const ambiguous = ambiguousKeys(rows)
  return rows.filter(({ key }) => !visible.has(key) || ambiguous.has(key)).map(({ key, value }) => ({ name: `${secret.name}.${key}`, value }))
}

function info(name: string, e: StoredEntry): ProjectSecretInfo {
  return {
    name,
    kind: e.kind,
    ...(e.target ? { target: e.target } : {}),
    confirm: e.confirm,
    size: e.size,
    savedAt: e.savedAt,
    ...(e.savedBy ? { savedBy: e.savedBy } : {})
  }
}

function withEntry(file: ProjectSecretsFile, projectId: string, name: string, entry: StoredEntry): ProjectSecretsFile {
  const project = file.projects[projectId] ?? { secrets: {} }
  return {
    ...file,
    projects: { ...file.projects, [projectId]: { ...project, secrets: { ...project.secrets, [name]: entry } } }
  }
}

function sanitize(projects: Record<string, unknown>): ProjectSecretsFile['projects'] {
  const out: ProjectSecretsFile['projects'] = {}
  for (const [projectId, project] of Object.entries(projects)) {
    const secrets = (project as { secrets?: unknown } | null)?.secrets
    if (!secrets || typeof secrets !== 'object') continue
    const kept: Record<string, StoredEntry> = {}
    for (const [name, entry] of Object.entries(secrets as Record<string, unknown>)) {
      const e = entry as Partial<StoredEntry> | null
      if (!e || typeof e.data !== 'string') continue
      if (e.kind === 'value') {
        // Migrated v1 names may be lower case; new ones can't be.
        if (!validSecretName(name)) continue
      } else if (e.kind === 'file') {
        if (!validFileSecretName(name) || typeof e.target !== 'string' || safeSecretTarget(e.target) !== e.target) continue
      } else {
        continue
      }
      kept[name] = {
        kind: e.kind,
        ...(e.kind === 'file' ? { target: e.target } : {}),
        confirm: e.confirm === true,
        ...(Array.isArray(e.nonSensitive) ? { nonSensitive: e.nonSensitive.filter(k => typeof k === 'string' && validSecretName(k)) } : {}),
        data: e.data,
        size: typeof e.size === 'number' ? e.size : 0,
        savedAt: typeof e.savedAt === 'number' ? e.savedAt : 0,
        ...(typeof e.savedBy === 'string' ? { savedBy: e.savedBy } : {})
      }
    }
    if (Object.keys(kept).length > 0) out[projectId] = { secrets: kept }
  }
  return out
}
