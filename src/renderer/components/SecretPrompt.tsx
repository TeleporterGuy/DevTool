import React, { useState } from 'react'
import { KeyRound } from 'lucide-react'
import type { SecretRequest } from '../../shared/secrets'
import { LinkBtn } from './ui'

/**
 * The masked field for an agent's `request_secret`. The value goes straight to
 * main (`secret-answer`) and is dropped from this component once sent; the
 * agent learns only the file it was written to.
 *
 * `compact`: the Inbox row's version. Clicks and keys stay inside it, so the
 * row doesn't open and the Inbox's shortcuts don't fire while typing.
 */
export default function SecretPrompt({ request, compact = false, projectName }: {
  request: SecretRequest
  compact?: boolean
  /** The banner's: whose secret it is. The Inbox row names the project itself. */
  projectName?: string
}): React.ReactElement {
  const [value, setValue] = useState('')
  // On by default: a value the agent needed once, every task of the project needs.
  const [remember, setRemember] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const send = async (answer: Parameters<typeof window.api.secretAnswer>[1]): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.secretAnswer(request.id, answer, request.tabId)
      if (!result.ok) setError(result.error)
      else setValue('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const submit = (): void => {
    if (!value || busy) return
    void send({ kind: 'value', value, remember })
  }

  const stop = (e: React.SyntheticEvent): void => e.stopPropagation()

  if (request.kind === 'approve') {
    // A project secret flagged Confirm each use, waiting to reach this task.
    // The Inbox row already reads "Allow secret: NAME": compact keeps only where it goes and the buttons.
    const destination = request.file && <span className="text-text-muted">to <span className="font-mono">{request.file}</span></span>
    return (
      <div
        className={compact
          ? 'mt-1.5 flex items-center gap-2.5 flex-wrap cursor-default text-xs'
          : 'shrink-0 flex items-center gap-x-3 gap-y-1.5 flex-wrap px-3 py-2 text-sm bg-surface-2 border-b-[0.5px] border-border'}
        role="group"
        aria-label={`Allow secret ${request.name}`}
        onClick={stop}
        onDoubleClick={stop}
        onKeyDown={stop}
        onContextMenu={stop}
        data-testid="secret-approval"
        data-request-id={request.id}
      >
        {!compact && <KeyRound size={14} className="shrink-0 text-status-attention" aria-hidden="true" />}
        {!compact && (
          <span className="text-text min-w-0">
            Give {projectName ? <>{projectName}&apos;s secret </> : null}<span className="font-mono font-medium">{request.name}</span> to this task?
            {destination && <> {destination}</>}
          </span>
        )}
        {compact && destination}
        <span className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            disabled={busy}
            className={`shrink-0 inline-flex items-center ${compact ? 'h-(--ctl-h-sm) px-2.5 text-xs' : 'h-(--ctl-h) px-3 text-sm'} rounded-md border-0 cursor-pointer font-medium text-accent-ink bg-accent hover:brightness-105 disabled:opacity-50 disabled:cursor-not-allowed`}
            onClick={() => void send({ kind: 'allow' })}
            data-testid="secret-approval-allow"
          >Allow</button>
          <LinkBtn danger disabled={busy} onClick={() => void send({ kind: 'decline' })}>Deny</LinkBtn>
        </span>
        {!compact && <span className="text-xs text-text-subtle">Flagged Confirm each use. Reaches what the task starts from now on.</span>}
        {error && <div className="basis-full text-xs text-danger" role="alert">{error}</div>}
      </div>
    )
  }

  return (
    <div
      className={compact
        ? 'mt-1.5 flex flex-col gap-1.5 cursor-default'
        : 'shrink-0 flex flex-col gap-1.5 px-3 py-2 text-sm bg-surface-2 border-b-[0.5px] border-border'}
      role="group"
      aria-label={`Secret ${request.name}`}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={stop}
      onContextMenu={stop}
      data-testid="secret-prompt"
      data-request-id={request.id}
    >
      {!compact && (
        <div className="flex items-center gap-2 min-w-0">
          <KeyRound size={14} className="shrink-0 text-status-attention" aria-hidden="true" />
          <span className="text-text">The agent needs <span className="font-mono font-medium">{request.name}</span></span>
          {request.reason && <span className="text-text-muted truncate" title={request.reason}>· {request.reason}</span>}
        </div>
      )}
      <form
        className="flex items-center gap-2 min-w-0"
        onSubmit={(e) => { e.preventDefault(); submit() }}
      >
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          autoFocus={!compact}
          aria-label={`Value for ${request.name}`}
          placeholder="Paste the value"
          className="flex-1 min-w-0 h-(--ctl-h) px-2.5 rounded-md bg-field border border-border text-base text-text font-mono focus:border-border-focus focus:shadow-focus outline-none placeholder:text-text-subtle placeholder:font-sans"
          value={value}
          disabled={busy}
          onChange={e => setValue(e.target.value)}
          data-testid="secret-prompt-input"
        />
        <button
          type="submit"
          disabled={!value || busy}
          className="shrink-0 inline-flex items-center h-(--ctl-h) px-3 rounded-md border-0 cursor-pointer text-sm font-medium text-accent-ink bg-accent hover:brightness-105 disabled:opacity-50 disabled:cursor-not-allowed"
          data-testid="secret-prompt-save"
        >Save</button>
      </form>
      <div className="flex items-center gap-4 text-xs text-text-muted flex-wrap">
        {request.canRemember !== false && <label className="flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            className="accent-(--color-accent)"
            checked={remember}
            disabled={busy}
            onChange={e => setRemember(e.target.checked)}
            data-testid="secret-prompt-remember"
          />
          Remember for this project
        </label>}
        {request.saved && <LinkBtn disabled={busy} onClick={() => void send({ kind: 'saved' })}>Use saved</LinkBtn>}
        <LinkBtn danger disabled={busy} onClick={() => void send({ kind: 'decline' })}>Decline</LinkBtn>
        <span className="text-text-subtle">Goes to <span className="font-mono">{request.file}</span>, kept out of git and the chat.</span>
      </div>
      {error && <div className="text-xs text-danger" role="alert">{error}</div>}
    </div>
  )
}
