import type { VariableSensitivity } from '../../shared/project-secrets'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { Project } from '../../shared/types'
import {
  PROJECT_SECRET_FILE_MAX,
  PROJECT_SECRET_VALUE_MAX,
  SECRETS_HOST_FEATURE,
  fileSecretNameFor,
  safeSecretTarget,
  validFileSecretName,
  validValueSecretName,
  type ProjectSecretImportCandidate,
  type ProjectSecretInfo,
  type ProjectSecretsList,
  type ProjectSecretsResult
} from '../../shared/project-secrets'
import { useServerStatus } from '../serversState'
import { ipcErrorMessage } from '../utils/ipcErrorMessage'
import { formatRelativeTime } from './projectStats'
import { Field, Group, GroupRow, HelperText, InlineConfirm, LinkBtn, SetBlock, Switch } from './ui'

/** Where a file secret usually goes: the tools DevTool points at a task's own copy, and one in the project. */
const TARGET_PRESETS: ReadonlyArray<{ label: string; target: string }> = [
  { label: 'AWS credentials', target: '~/.aws/credentials' },
  { label: 'AWS config', target: '~/.aws/config' },
  { label: 'kubeconfig', target: '~/.kube/config' },
  { label: 'Docker', target: '~/.docker/config.json' },
  { label: '.npmrc', target: '~/.npmrc' },
  { label: '.netrc', target: '~/.netrc' },
  { label: 'gcloud ADC', target: '~/.config/gcloud/application_default_credentials.json' },
  { label: 'In the project', target: '.env.local' }
]

type Editing =
  | { kind: 'value'; replace?: ProjectSecretInfo }
  | { kind: 'file'; replace?: ProjectSecretInfo }
  | { kind: 'import' }

const textareaCls =
  'w-full min-h-[88px] max-h-[40vh] px-2.5 py-1.5 rounded-md bg-field border border-control text-sm text-text font-mono ' +
  'focus:border-border-focus focus:shadow-focus outline-none resize-y placeholder:text-text-subtle placeholder:font-sans'
const panelCls = 'flex flex-col gap-2 p-3 rounded-lg border border-border bg-surface-2'
const buttonCls =
  'shrink-0 inline-flex items-center h-(--ctl-h) px-3 rounded-md border-0 cursor-pointer text-sm font-medium ' +
  'text-accent-ink bg-accent hover:brightness-105 disabled:opacity-50 disabled:cursor-not-allowed'

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

async function unwrap<T extends object>(call: Promise<ProjectSecretsResult<T>>): Promise<T> {
  const result = await call
  if (!result.ok) throw new Error(result.error)
  return result
}

/**
 * Why a project's secrets can't be edited from here, or null when they can.
 * SSH projects run their agents elsewhere and keep `request_secret` only; a
 * server project needs its server online and new enough to keep secrets.
 */
function unavailableReason(project: Project, server: ReturnType<typeof useServerStatus>): string | null {
  if (project.ssh) return 'SSH projects don\'t keep secrets. Their agents ask for what they need when they need it.'
  if (project.shellCommand) return 'Projects run through a shell command don\'t get secrets. Their agents ask for what they need when they need it.'
  if (!project.host) return null
  const name = server?.name || 'Its server'
  if (!server || server.state !== 'online') return `${name} is not connected. Its secrets live there: edit them once it is back.`
  if (!server.features?.includes(SECRETS_HOST_FEATURE)) return `${name} runs a DevTool from before project secrets. Update it in Settings › Hosts to keep secrets there.`
  return null
}

/**
 * Project settings › Secrets: the project's values and files, kept encrypted on
 * the host that owns the project (`project-secrets-*`, routed there). Write-only:
 * names, kinds, targets and flags come back, never a value.
 */
export default function ProjectSecrets({ project }: { project: Project }): React.ReactElement | null {
  const server = useServerStatus(project.host)
  const reason = unavailableReason(project, server)
  if (reason) {
    return (
      <SetBlock label="Secrets" divider>
        <HelperText>{reason}</HelperText>
      </SetBlock>
    )
  }
  return <SecretsEditor projectId={project.id} hostName={project.host ? server?.name || 'its server' : 'this computer'} />
}

function SecretsEditor({ projectId, hostName }: { projectId: string; hostName: string }): React.ReactElement | null {
  const [list, setList] = useState<ProjectSecretsList | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [error, setError] = useState<string | null>(null)
  // A stubbed api (tests) may not have it.
  const api = window.api as Partial<typeof window.api>

  const reload = useCallback(async (): Promise<void> => {
    if (!api.projectSecretsList) return
    try {
      setList(await api.projectSecretsList(projectId))
    } catch (err) {
      setError(ipcErrorMessage(err))
    }
  }, [api, projectId])

  useEffect(() => { void reload() }, [reload])

  if (!api.projectSecretsList) return null

  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setError(null)
    try {
      await action()
      await reload()
      return true
    } catch (err) {
      setError(ipcErrorMessage(err))
      return false
    }
  }

  const secrets = list?.secrets ?? []
  const canSave = list?.canSave !== false
  const done = (): void => setEditing(null)

  return (
    <SetBlock label="Secrets" divider>
      {secrets.length > 0 && (
        <Group>
          {secrets.map(secret => (
            <SecretRow
              key={JSON.stringify([projectId, secret.name, secret.savedAt])}
              projectId={projectId}
              secret={secret}
              onConfirm={(confirm) => void run(() => unwrap(window.api.projectSecretsSetConfirm(projectId, secret.name, confirm)))}
              onReplace={() => setEditing({ kind: secret.kind, replace: secret })}
              onDelete={() => void run(async () => {
                await unwrap(window.api.projectSecretsDelete(projectId, secret.name))
                setEditing(current => (current && 'replace' in current && current.replace?.name === secret.name ? null : current))
              })}
            />
          ))}
        </Group>
      )}
      {list && secrets.length === 0 && !editing && (
        <HelperText>None yet. Values become env vars of every process a task starts; files are written where their path says.</HelperText>
      )}

      {editing?.kind === 'value' && (
        <ValueForm
          key={editing.replace?.name ?? 'new'}
          replace={editing.replace}
          taken={(name) => secrets.some(s => s.name === name)}
          onCancel={done}
          onSave={(name, value) => run(() => unwrap(window.api.projectSecretsSetValue(projectId, name, value))).then(ok => { if (ok) done() })}
        />
      )}
      {editing?.kind === 'file' && (
        <FileForm
          key={editing.replace?.name ?? 'new'}
          replace={editing.replace}
          taken={(name) => secrets.some(s => s.name === name)}
          onCancel={done}
          onSave={(name, target, content) => run(() => unwrap(window.api.projectSecretsSetFile(projectId, name, target, content))).then(ok => { if (ok) done() })}
        />
      )}
      {editing?.kind === 'import' && (
        <ImportPanel
          projectId={projectId}
          hostName={hostName}
          existing={secrets}
          onCancel={done}
          onImported={() => { done(); void reload() }}
        />
      )}

      {!editing && list && (
        <div className="flex items-center gap-4 flex-wrap">
          <LinkBtn disabled={!canSave} onClick={() => setEditing({ kind: 'value' })}>Add value</LinkBtn>
          <LinkBtn disabled={!canSave} onClick={() => setEditing({ kind: 'file' })}>Add file</LinkBtn>
          <LinkBtn disabled={!canSave} onClick={() => setEditing({ kind: 'import' })}>Import from {hostName}…</LinkBtn>
        </div>
      )}
      {list && !canSave && (
        <HelperText><span className="text-danger">{hostName === 'this computer' ? 'The keychain' : `${hostName}'s key`} can't encrypt right now, so nothing new can be saved.</span></HelperText>
      )}
      <HelperText>
        Kept encrypted on {hostName}; never shown again, only replaced. Every task of the project gets them, ones flagged Confirm each use after you allow it.
        Changes reach processes started afterwards: restart a running agent or terminal to pick them up.
      </HelperText>
      {error && <HelperText><span className="text-danger" role="alert">{error}</span></HelperText>}
    </SetBlock>
  )
}

function SecretRow({ projectId, secret, onConfirm, onReplace, onDelete }: {
  projectId: string
  secret: ProjectSecretInfo
  onConfirm: (confirm: boolean) => void
  onReplace: () => void
  onDelete: () => void
}): React.ReactElement {
  const [variables, setVariables] = useState<VariableSensitivity[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sensitivity = async (change?: VariableSensitivity): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const result = await unwrap(window.api.projectSecretsSensitivity(projectId, secret.name, change && { ...change, savedAt: secret.savedAt }))
      setVariables(result.variables)
    } catch (err) {
      setError(ipcErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const what = secret.kind === 'file'
    ? <>File → <span className="font-mono">{secret.target}</span></>
    : 'Value'
  return (
    <div data-testid="project-secret" data-name={secret.name}>
      <GroupRow
        label={<span className="font-mono">{secret.name}</span>}
        sub={
          <span className="flex flex-col gap-1">
            <span>{what} · {formatSize(secret.size)} · changed {formatRelativeTime(secret.savedAt)}{secret.savedBy ? ` on ${secret.savedBy}` : ''}</span>
            <span className="flex items-center gap-3">
              <LinkBtn disabled={busy} onClick={() => variables ? setVariables(null) : void sensitivity()}>{variables ? 'Hide sensitivity' : 'Sensitivity…'}</LinkBtn>
              <LinkBtn onClick={onReplace}>Replace…</LinkBtn>
              <InlineConfirm trigger="Delete…" prompt={`Delete ${secret.name}?`} confirmLabel="Delete" onConfirm={onDelete} />
            </span>
          </span>
        }
        trailing={
          <span className="flex items-center gap-1.5 text-xs text-text-muted" title="A task gets it only after you allow it">
            Confirm each use
            <Switch checked={secret.confirm} onChange={onConfirm} label={`Confirm each use of ${secret.name}`} />
          </span>
        }
      />
      {error && <div className="px-3 py-2 text-xs text-danger" role="alert">{error}</div>}
      {variables && <div className="mx-3 mb-3 rounded-md bg-surface-2 p-3 text-xs">
        <p className="text-text-muted mb-2">{variables.length
          ? 'Non-sensitive values can appear in chat and logs. Encryption and task access stay the same. Replacing the secret resets sensitivity.'
          : 'No environment variables found in this file.'}</p>
        <div className="max-h-60 overflow-auto">
          {variables.map(({ key, sensitive }) => (
            <label key={key} className="flex items-center justify-between gap-3 py-1">
              <span className="font-mono break-all">{key}</span>
              <select aria-label={`Sensitivity of ${key}`} disabled={busy} value={sensitive ? 'private' : 'public'}
                className="bg-field text-text border border-control rounded px-2 py-1"
                onChange={e => void sensitivity({ key, sensitive: e.target.value === 'private' })}>
                <option value="private">Sensitive</option>
                <option value="public">Non-sensitive</option>
              </select>
            </label>
          ))}
        </div>
      </div>}
    </div>
  )
}

function FormButtons({ saveLabel, disabled, busy, onCancel }: { saveLabel: string; disabled: boolean; busy: boolean; onCancel: () => void }): React.ReactElement {
  return (
    <div className="flex items-center gap-3">
      <button type="submit" className={buttonCls} disabled={disabled || busy}>{busy ? 'Saving…' : saveLabel}</button>
      <LinkBtn onClick={onCancel}>Cancel</LinkBtn>
    </div>
  )
}

function ValueForm({ replace, taken, onCancel, onSave }: {
  replace?: ProjectSecretInfo
  taken: (name: string) => boolean
  onCancel: () => void
  onSave: (name: string, value: string) => Promise<void>
}): React.ReactElement {
  const [name, setName] = useState(replace?.name ?? '')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const problem = replace ? null
    : name && !validValueSecretName(name) ? 'Letters, digits and _, starting with a letter or _: it becomes an env var.'
      : name && taken(name) ? `${name} already exists: use Replace on it.`
        : value.length > PROJECT_SECRET_VALUE_MAX ? `At most ${formatSize(PROJECT_SECRET_VALUE_MAX)}.`
          : null

  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (!name || !value || problem || busy) return
    setBusy(true)
    void onSave(name, value).finally(() => { setBusy(false); setValue('') })
  }

  return (
    <form className={panelCls} onSubmit={submit} data-testid="secret-value-form">
      <div className="text-sm text-text">{replace ? <>Replace <span className="font-mono">{replace.name}</span></> : 'New value'}</div>
      {!replace && (
        <Field
          value={name}
          onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))}
          placeholder="NAME, e.g. OPENAI_API_KEY"
          aria-label="Name"
          spellCheck={false}
          autoFocus
          className="font-mono"
        />
      )}
      <Field
        type="password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={replace ? 'Paste the new value' : 'Paste the value'}
        aria-label="Value"
        autoComplete="off"
        spellCheck={false}
        autoFocus={!!replace}
        className="font-mono"
      />
      {problem && <HelperText><span className="text-danger">{problem}</span></HelperText>}
      <FormButtons saveLabel={replace ? 'Replace' : 'Save'} disabled={!name || !value || !!problem} busy={busy} onCancel={onCancel} />
    </form>
  )
}

function FileForm({ replace, taken, onCancel, onSave }: {
  replace?: ProjectSecretInfo
  taken: (name: string) => boolean
  onCancel: () => void
  onSave: (name: string, target: string, contentBase64: string) => Promise<void>
}): React.ReactElement {
  const [target, setTarget] = useState(replace?.target ?? '')
  // Follows the target until the user types a name of their own.
  const [name, setName] = useState(replace?.name ?? '')
  const [nameEdited, setNameEdited] = useState(!!replace)
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<{ fileName: string; base64: string; size: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const pickTarget = (next: string): void => {
    setTarget(next)
    if (!nameEdited) {
      const safe = safeSecretTarget(next)
      setName(safe ? fileSecretNameFor(safe) : '')
    }
  }

  const readPicked = (file: File | undefined): void => {
    setPickError(null)
    if (!file) return
    if (file.size > PROJECT_SECRET_FILE_MAX) {
      setPickError(`${file.name} is ${formatSize(file.size)}; a file secret holds at most ${formatSize(PROJECT_SECRET_FILE_MAX)}.`)
      return
    }
    void file.arrayBuffer()
      .then(buffer => {
        setPicked({ fileName: file.name, base64: bytesToBase64(new Uint8Array(buffer)), size: file.size })
        setText('')
      })
      .catch((err: unknown) => setPickError(ipcErrorMessage(err)))
  }

  const contentSize = picked ? picked.size : new TextEncoder().encode(text).length
  const safeTarget = safeSecretTarget(target)
  const problem = target.trim() && !safeTarget ? 'A path in your home folder (~/…) or inside the project; no other absolute paths, .. or .git.'
    : !replace && name && !validFileSecretName(name) ? 'Lower-case letters, digits, ., _ and -.'
      : !replace && name && taken(name) ? `${name} already exists: use Replace on it.`
        : contentSize > PROJECT_SECRET_FILE_MAX ? `At most ${formatSize(PROJECT_SECRET_FILE_MAX)}.`
          : null
  const ready = !!safeTarget && !!name && (picked !== null || text.length > 0) && !problem

  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (!ready || busy || !safeTarget) return
    setBusy(true)
    const base64 = picked ? picked.base64 : bytesToBase64(new TextEncoder().encode(text))
    void onSave(name, safeTarget, base64).finally(() => setBusy(false))
  }

  return (
    <form className={panelCls} onSubmit={submit} data-testid="secret-file-form">
      <div className="text-sm text-text">{replace ? <>Replace <span className="font-mono">{replace.name}</span></> : 'New file'}</div>
      <Field
        value={target}
        onChange={(e) => pickTarget(e.target.value)}
        placeholder="Path: ~/.aws/credentials or config/master.key"
        aria-label="Path"
        spellCheck={false}
        autoFocus={!replace}
        className="font-mono"
      />
      <div className="flex items-center gap-1.5 flex-wrap">
        {TARGET_PRESETS.map(preset => (
          <button
            key={preset.target}
            type="button"
            title={preset.target}
            onClick={() => pickTarget(preset.target)}
            className={[
              'px-2 py-0.5 rounded-full border text-xs cursor-pointer',
              target === preset.target ? 'border-accent text-accent bg-sel' : 'border-border text-text-muted bg-transparent hover:text-text hover:border-control'
            ].join(' ')}
          >
            {preset.label}
          </button>
        ))}
      </div>
      {safeTarget && (
        <HelperText>
          {safeTarget.startsWith('~/')
            ? 'Each task gets its own copy; tools like aws, kubectl, docker, gcloud and npm are pointed at it.'
            : 'Written into each task\'s folder, kept out of git.'}
        </HelperText>
      )}
      <Field
        value={name}
        onChange={(e) => { setName(e.target.value.toLowerCase()); setNameEdited(true) }}
        placeholder="Name, e.g. aws-credentials"
        aria-label="Name"
        spellCheck={false}
        disabled={!!replace}
        className="font-mono"
      />
      {picked ? (
        <div className="flex items-center gap-3 text-sm text-text min-w-0">
          <span className="truncate min-w-0">Contents of <span className="font-mono">{picked.fileName}</span> · {formatSize(picked.size)}</span>
          <LinkBtn onClick={() => setPicked(null)}>Clear</LinkBtn>
        </div>
      ) : (
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Paste the file's contents"
          aria-label="Contents"
          spellCheck={false}
          autoComplete="off"
          className={textareaCls}
        />
      )}
      <div className="flex items-center gap-3 text-xs text-text-muted">
        <LinkBtn onClick={() => fileInput.current?.click()}>{picked ? 'Pick another file…' : 'Or pick a file…'}</LinkBtn>
        <span>Its contents go straight to the project's host.</span>
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          onChange={(e) => { readPicked(e.target.files?.[0]); e.target.value = '' }}
        />
      </div>
      {(problem || pickError) && <HelperText><span className="text-danger">{problem ?? pickError}</span></HelperText>}
      <FormButtons saveLabel={replace ? 'Replace' : 'Save'} disabled={!ready} busy={busy} onCancel={onCancel} />
    </form>
  )
}

function ImportPanel({ projectId, hostName, existing, onCancel, onImported }: {
  projectId: string
  hostName: string
  existing: ProjectSecretInfo[]
  onCancel: () => void
  onImported: () => void
}): React.ReactElement {
  const [candidates, setCandidates] = useState<ProjectSecretImportCandidate[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    window.api.projectSecretsImportCandidates(projectId)
      .then(found => { if (live) setCandidates(found) })
      .catch((err: unknown) => { if (live) { setCandidates([]); setError(ipcErrorMessage(err)) } })
    return () => { live = false }
  }, [projectId])

  const toggle = (target: string, on: boolean): void => setChosen(current => {
    const next = new Set(current)
    if (on) next.add(target)
    else next.delete(target)
    return next
  })

  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (chosen.size === 0 || busy) return
    setBusy(true)
    setError(null)
    window.api.projectSecretsImport(projectId, [...chosen].map(target => ({ target })))
      .then(result => {
        if (!result.ok) throw new Error(result.error)
        if (result.errors.length === 0) { onImported(); return }
        setError(result.errors.map(failure => `${failure.target}: ${failure.error}`).join('\n'))
        setChosen(new Set(result.errors.map(failure => failure.target)))
      })
      .catch((err: unknown) => setError(ipcErrorMessage(err)))
      .finally(() => setBusy(false))
  }

  return (
    <form className={panelCls} onSubmit={submit} data-testid="secret-import">
      <div className="text-sm text-text">Import from {hostName}</div>
      {candidates === null && <HelperText>Looking for credential files…</HelperText>}
      {candidates?.length === 0 && !error && (
        <HelperText>No credential files found in the home folder or the project&apos;s ignored .env files.</HelperText>
      )}
      {candidates && candidates.length > 0 && (
        <div className="flex flex-col gap-1">
          {candidates.map(candidate => {
            const replaces = existing.some(s => s.name === candidate.name)
            return (
              <label
                key={candidate.target}
                className={`flex items-center gap-2 text-sm min-w-0 ${candidate.tooBig ? 'opacity-50 cursor-default' : 'cursor-pointer'}`}
                title={candidate.path}
              >
                <input
                  type="checkbox"
                  className="accent-(--color-accent)"
                  disabled={candidate.tooBig || busy}
                  checked={chosen.has(candidate.target)}
                  onChange={(e) => toggle(candidate.target, e.target.checked)}
                />
                <span className="font-mono text-text truncate min-w-0">{candidate.target}</span>
                <span className="shrink-0 text-xs text-text-muted">
                  {formatSize(candidate.size)}
                  {candidate.tooBig ? ` · over ${formatSize(PROJECT_SECRET_FILE_MAX)}` : replaces ? ` · replaces ${candidate.name}` : ''}
                </span>
              </label>
            )
          })}
        </div>
      )}
      <HelperText>{hostName === 'this computer' ? 'DevTool' : hostName} reads the files itself; nothing passes through this window.</HelperText>
      {error && <HelperText><span className="text-danger whitespace-pre-line">{error}</span></HelperText>}
      <FormButtons saveLabel={chosen.size > 1 ? `Import ${chosen.size}` : 'Import'} disabled={chosen.size === 0} busy={busy} onCancel={onCancel} />
    </form>
  )
}
