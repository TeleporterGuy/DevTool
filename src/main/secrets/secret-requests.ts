import { randomUUID } from 'crypto'
import { redactionList, SECRET_VALUE_MAX, type RedactionList, type SecretAnswer, type SecretRequest } from '../../shared/secrets'
import type { ProjectSecretInfo } from '../../shared/project-secrets'
import type { DecryptedProjectSecret, SaveOptions } from './project-secret-store'

/**
 * Open prompts, each waiting on the user's answer in a window: an agent's
 * `request_secret` (a value), and a project secret flagged Confirm each use
 * waiting for Allow or Deny before it reaches a task (an approval).
 * Main keeps them (not the windows), so every window and the Inbox show the
 * same list, and a value only ever travels window → main → the named file and
 * the project's store.
 */

export interface SecretRequestInput {
  projectId: string
  taskId: string
  tabId: string
  name: string
  reason: string
  /** Relative to `dir`, already checked (`safeSecretFile`, `checkSecretFile`). */
  file: string
  /** The task's folder on this machine. */
  dir: string
}

/** A Confirm each use secret waiting to reach one task. */
export interface ApprovalInput {
  projectId: string
  taskId: string
  /** The tab the prompt shows on (its task's banner and Inbox row); closing it drops the prompt. */
  tabId: string
  name: string
  /** A file secret's target. */
  target?: string
}

export type SecretOutcome =
  | { status: 'provided'; file: string; excluded: boolean; remembered: boolean; rememberFailed: boolean; fromSaved: boolean }
  | { status: 'allowed' }
  | { status: 'declined' }
  | { status: 'timeout' }
  | { status: 'cancelled' }

export type ApprovalOutcome = 'allowed' | 'declined' | 'timeout' | 'cancelled'

/** The part of the project's store a prompt uses (`ProjectSecretStore`). */
export interface SecretRequestStore {
  canSave(): boolean
  list(projectId: string): ProjectSecretInfo[]
  get(projectId: string, name: string): DecryptedProjectSecret | null
  setValue(projectId: string, name: string, value: string, options?: SaveOptions): ProjectSecretInfo
  all(): { name: string; value: string }[]
}

export interface SecretRequestsDeps {
  store: SecretRequestStore
  /** Puts the value into the file (`secret-file.ts`). */
  write(dir: string, file: string, name: string, value: string): Promise<{ excluded: boolean }>
  /** The list changed: windows redraw it. */
  onChange(list: SecretRequest[]): void
  /** A request opened or closed for a tab: its status shows (or stops showing) that it waits on you. */
  onOpen?(request: SecretRequest): void
  onClose?(request: SecretRequest): void
  /** A value was saved into the project's store (Remember). */
  onSaved?(projectId: string, name: string): void
  log?(message: string): void
  now?(): number
}

interface Pending {
  request: SecretRequest
  dir: string
  settle(outcome: SecretOutcome): void
  /** Callers waiting on it: the same name asked twice by one tab shares one prompt. */
  waiters: number
  listeners: ((outcome: SecretOutcome) => void)[]
}

/** How long a call waits for the user before it answers `timeout`. */
export const SECRET_WAIT_MS = 30 * 60_000

export class SecretRequests {
  private readonly pending = new Map<string, Pending>()
  /** Values given this run, for redaction. Never written anywhere. */
  private readonly known = new Map<string, { name: string; value: string }>()
  private readonly unsaved = new Set<string>()
  private redactions: RedactionList = []

  constructor(private readonly deps: SecretRequestsDeps) {}

  list(): SecretRequest[] {
    return [...this.pending.values()].map(p => p.request).sort((a, b) => a.createdAt - b.createdAt)
  }

  /** What chat views and replies must not show: every value given this run, longest first. */
  redactionList(): RedactionList {
    return this.redactions
  }

  /**
   * Opens a prompt and waits for the answer. `signal` aborting (the agent's call
   * went away) closes it; so does the timeout.
   */
  request(input: SecretRequestInput, signal?: AbortSignal, timeoutMs = SECRET_WAIT_MS): Promise<SecretOutcome> {
    const same = [...this.pending.values()].find(p => (p.request.kind ?? 'value') === 'value' && p.request.tabId === input.tabId && p.request.name === input.name && p.request.file === input.file)
    return this.wait(same, () => ({
      request: {
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        tabId: input.tabId,
        name: input.name,
        reason: input.reason,
        file: input.file,
        saved: this.savedValue(input.projectId, input.name),
        canRemember: this.deps.store.canSave(),
        createdAt: this.deps.now?.() ?? Date.now()
      },
      dir: input.dir
    }), signal, timeoutMs)
  }

  /**
   * Asks the user whether a Confirm each use secret may reach a task. One prompt
   * per task and name, however many processes of the task wait on it.
   */
  async approve(input: ApprovalInput, signal?: AbortSignal, timeoutMs = SECRET_WAIT_MS): Promise<ApprovalOutcome> {
    const same = [...this.pending.values()].find(p => p.request.kind === 'approve' && p.request.taskId === input.taskId && p.request.name === input.name)
    const outcome = await this.wait(same, () => ({
      request: {
        kind: 'approve',
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        tabId: input.tabId,
        name: input.name,
        reason: input.target ? `Confirm each use · goes to ${input.target}` : 'Confirm each use',
        file: input.target ?? '',
        saved: true,
        canRemember: false,
        createdAt: this.deps.now?.() ?? Date.now()
      },
      dir: ''
    }), signal, timeoutMs)
    return outcome.status === 'allowed' || outcome.status === 'declined' || outcome.status === 'timeout' ? outcome.status : 'cancelled'
  }

  private savedValue(projectId: string, name: string): boolean {
    try {
      return this.deps.store.list(projectId).some(s => s.name === name && s.kind === 'value')
    } catch {
      return false
    }
  }

  private wait(same: Pending | undefined, make: () => { request: SecretRequest; dir: string }, signal: AbortSignal | undefined, timeoutMs: number): Promise<SecretOutcome> {
    if (signal?.aborted) return Promise.resolve({ status: 'cancelled' })
    return new Promise<SecretOutcome>(resolve => {
      let pending = same
      if (!pending) {
        const { request, dir } = make()
        const created: Pending = {
          request,
          dir,
          waiters: 0,
          listeners: [],
          settle: (outcome) => {
            if (this.pending.get(request.id) !== created) return
            this.pending.delete(request.id)
            this.deps.log?.(`secretRequest closed id=${request.id} kind=${request.kind ?? 'value'} tab=${request.tabId} name=${request.name} status=${outcome.status}`)
            this.deps.onClose?.(request)
            this.changed()
            for (const listener of created.listeners) listener(outcome)
          }
        }
        this.pending.set(request.id, created)
        pending = created
        this.deps.log?.(`secretRequest open id=${request.id} kind=${request.kind ?? 'value'} tab=${request.tabId} name=${request.name} file=${request.file}`)
        this.deps.onOpen?.(request)
        this.changed()
      }
      const target = pending
      target.waiters += 1
      let done = false
      const finish = (outcome: SecretOutcome): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      target.listeners.push(finish)
      const leave = (outcome: SecretOutcome): void => {
        if (done) return
        target.waiters -= 1
        // The last caller gone: nobody would get the answer, so the prompt goes too.
        if (target.waiters <= 0) target.settle(outcome)
        finish(outcome)
      }
      const onAbort = (): void => leave({ status: 'cancelled' })
      const timer = setTimeout(() => leave({ status: 'timeout' }), timeoutMs)
      signal?.addEventListener('abort', onAbort)
    })
  }

  /**
   * The user's answer from a window. An error keeps the prompt open (the
   * window shows it); a decline or a delivered value closes it.
   */
  async answer(id: string, answer: SecretAnswer): Promise<{ ok: true; rememberFailed?: boolean } | { ok: false; error: string }> {
    const pending = this.pending.get(id)
    if (!pending) return { ok: false, error: 'That request is gone.' }
    const { request } = pending
    if (answer.kind === 'decline') {
      pending.settle({ status: 'declined' })
      return { ok: true }
    }
    if (request.kind === 'approve') {
      if (answer.kind !== 'allow') return { ok: false, error: 'Allow or deny it.' }
      pending.settle({ status: 'allowed' })
      return { ok: true }
    }
    if (answer.kind === 'allow') return { ok: false, error: 'Enter a value.' }
    let value: string
    let fromSaved = false
    let sensitive = true
    if (answer.kind === 'saved') {
      const saved = this.deps.store.get(request.projectId, request.name)
      if (saved === null || saved.kind !== 'value') return { ok: false, error: 'The saved value could not be read. Enter it again.' }
      value = saved.data.toString('utf-8')
      fromSaved = true
      sensitive = !saved.nonSensitive?.includes(request.name)
    } else {
      value = answer.value
      if (value.length === 0) return { ok: false, error: 'Enter a value.' }
      if (value.length > SECRET_VALUE_MAX) return { ok: false, error: 'That value is too long.' }
    }
    let excluded: boolean
    try {
      excluded = (await this.deps.write(pending.dir, request.file, request.name, value)).excluded
    } catch (err) {
      return { ok: false, error: `Couldn't write ${request.file}: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (sensitive) this.remember(request.name, value)
    let remembered = false
    let rememberFailed = false
    if (answer.kind === 'value' && answer.remember) {
      try {
        // request_secret's names may be lower case: kept as they are.
        this.deps.store.setValue(request.projectId, request.name, value, { anyCase: true })
        remembered = true
        this.deps.onSaved?.(request.projectId, request.name)
      } catch (err) {
        this.deps.log?.(`secretRequest remember-failed name=${request.name} error=${err instanceof Error ? err.message : String(err)}`)
        remembered = false
      }
      rememberFailed = !remembered
    }
    if (!fromSaved && !remembered) this.unsaved.add(value)
    pending.settle({ status: 'provided', file: request.file, excluded, remembered, rememberFailed, fromSaved })
    return rememberFailed ? { ok: true, rememberFailed } : { ok: true }
  }

  /** A tab is gone (closed, its task removed): its prompts go with it. */
  cancelTab(tabId: string): void {
    for (const pending of [...this.pending.values()]) {
      if (pending.request.tabId === tabId) pending.settle({ status: 'cancelled' })
    }
  }

  /** A task is gone (closed, removed): its prompts go with it, whichever of its tabs shows them. */
  cancelTask(taskId: string): void {
    for (const pending of [...this.pending.values()]) {
      if (pending.request.taskId === taskId) pending.settle({ status: 'cancelled' })
    }
  }

  // Drop only explicitly declassified values. A second sensitive source still wins.
  refreshSensitivity(previous: { value: string }[]): void {
    const saved = this.deps.store.all()
    for (const { value } of previous) if (!this.unsaved.has(value)) this.known.delete(value)
    for (const row of saved) this.known.set(row.value, row)
    this.redactions = redactionList(this.known.values())
  }

  /**
   * Learns every project secret's value, so a chat's history replayed after a
   * restart is redacted too. Values given without Remember were never stored,
   * so they can't be known again.
   */
  learnSaved(): void {
    for (const { name, value } of this.deps.store.all()) this.remember(name, value)
  }

  /** Adds a value to the redaction list (also used for saved values once read). */
  remember(name: string, value: string): void {
    if (this.known.get(value)?.name === name) return
    this.known.set(value, { name, value })
    this.redactions = redactionList(this.known.values())
  }

  private changed(): void {
    this.deps.onChange(this.list())
  }
}
