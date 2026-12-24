import React, { useCallback, useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { CODEX_CHAT_MODES, codexModePolicy } from '../../../shared/claude-chat'
import {
  CODEX_REVIEWERS,
  describeApproval,
  describeSandbox,
  type CodexPermissions,
  type CodexPermissionsChange
} from '../../../shared/codex-permissions'
import { Field, HelperText, LinkBtn, Modal, PrimaryButton, SegCtl, Select, Switch } from '../ui'

interface Props {
  tabId: string
  onClose: () => void
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2 min-w-0">
        <span className="text-sm font-medium text-text shrink-0">{title}</span>
        {hint && <span className="text-xs text-text-subtle truncate">{hint}</span>}
      </div>
      {children}
    </div>
  )
}

/**
 * `/permissions` in a Codex chat, as the Codex TUI's menu has it and a little
 * more: the mode (sandbox + when Codex asks), who reviews approval requests,
 * and the workspace sandbox's network access and extra writable folders. Each
 * change applies to the running thread at once; "Save as default" writes the
 * reviewer, network and folders to `~/.codex/config.toml` for new chats.
 */
export default function CodexPermissionsDialog({ tabId, onClose }: Props): React.ReactElement {
  const [perms, setPerms] = useState<CodexPermissions | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [folder, setFolder] = useState('')

  useEffect(() => {
    let live = true
    window.api.chatCodexPermissions(tabId).then((p) => { if (live) setPerms(p) }).catch((err) => { if (live) setError(errorText(err)) })
    return () => { live = false }
  }, [tabId])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const change = useCallback(async (next: CodexPermissionsChange, done?: string): Promise<void> => {
    setBusy(true)
    setError(null)
    setStatus(null)
    try {
      setPerms(await window.api.chatCodexPermissionsChange(tabId, next))
      if (next.kind === 'writable-root' && next.action === 'add') setFolder('')
      setStatus(done ?? 'Applied to this chat now.')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }, [tabId])

  const footer = <PrimaryButton onClick={onClose}>Done</PrimaryButton>

  if (!perms) {
    return (
      <Modal title="Permissions" width="w-[560px]" onClose={onClose} footer={<LinkBtn onClick={onClose}>Close</LinkBtn>}>
        {error ? <HelperText><span className="text-danger">{error}</span></HelperText> : <HelperText>Loading…</HelperText>}
      </Modal>
    )
  }

  const policy = codexModePolicy(perms.mode)
  const sandboxed = policy.sandbox === 'workspace-write' && !perms.profile
  const locked = new Set(perms.defaults.locked)
  const mode = CODEX_CHAT_MODES.find((m) => m.value === perms.mode) ?? CODEX_CHAT_MODES[1]
  const reviewer = CODEX_REVIEWERS.find((r) => r.value === perms.reviewer) ?? CODEX_REVIEWERS[0]
  const effective = perms.effective
  const sandboxLine = describeSandbox(effective, perms.cwd)
  const approvalLine = describeApproval(effective?.approvalPolicy)

  return (
    <Modal title="Permissions" width="w-[560px]" onClose={onClose} footer={footer}>
      <Section title="Mode" hint="What Codex can touch, and when it asks">
        <SegCtl
          options={CODEX_CHAT_MODES.map((m) => ({ value: m.value, label: m.label }))}
          value={mode.value}
          disabled={busy}
          onChange={(value) => { void change({ kind: 'mode', mode: value }) }}
          label="Mode"
        />
        <HelperText>{mode.description}.</HelperText>
      </Section>

      <Section title="Approval requests go to" hint={locked.has('approvals_reviewer') ? 'Set by your admin' : undefined}>
        <SegCtl
          options={CODEX_REVIEWERS.map((r) => ({ value: r.value, label: r.label }))}
          value={reviewer.value}
          disabled={busy || locked.has('approvals_reviewer') || policy.approvalPolicy === 'never'}
          onChange={(value) => { void change({ kind: 'reviewer', reviewer: value }) }}
          label="Approval reviewer"
        />
        <HelperText>
          {policy.approvalPolicy === 'never' ? `${mode.label} never asks, so there is nothing to review.` : `${reviewer.description}.`}
        </HelperText>
      </Section>

      <Section title="Sandbox" hint={sandboxed ? undefined : 'Ask and Auto only'}>
        <div className="flex items-center justify-between gap-3">
          <span className={`text-sm ${sandboxed ? 'text-text' : 'text-text-subtle'}`}>Network access</span>
          <Switch
            checked={perms.networkAccess}
            disabled={busy || !sandboxed || locked.has('sandbox_workspace_write.network_access')}
            label="Network access"
            onChange={(on) => { void change({ kind: 'network', enabled: on }) }}
          />
        </div>
        <div className="flex flex-col gap-1">
          <span className={`text-sm ${sandboxed ? 'text-text' : 'text-text-subtle'}`}>Writable folders</span>
          <ul className="m-0 p-0 list-none flex flex-col rounded-md border-[0.5px] border-border bg-surface-2">
            <li className="flex items-center gap-2 px-2 py-1 border-b border-hair last:border-b-0">
              <span className="flex-1 min-w-0 truncate font-mono text-xs text-text" title={perms.cwd}>{perms.cwd}</span>
              <span className="text-xs text-text-subtle shrink-0">This project</span>
            </li>
            {perms.writableRoots.map((root) => (
              <li key={root} className="group flex items-center gap-2 px-2 py-1 border-b border-hair last:border-b-0">
                <span className="flex-1 min-w-0 truncate font-mono text-xs text-text" title={root}>{root}</span>
                <button
                  type="button"
                  title="Remove this folder"
                  aria-label={`Remove ${root}`}
                  disabled={busy}
                  onClick={() => { void change({ kind: 'writable-root', path: root, action: 'remove' }) }}
                  className="w-5 h-5 inline-flex items-center justify-center rounded-sm border-0 bg-transparent text-text-subtle cursor-pointer opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-danger hover:bg-surface-3"
                >
                  <X size={12} />
                </button>
              </li>
            ))}
          </ul>
          <div className="flex gap-1.5">
            <Field
              className="flex-1 min-w-0 font-mono text-sm"
              placeholder="/absolute/path/to/folder"
              value={folder}
              disabled={busy || locked.has('sandbox_workspace_write.writable_roots')}
              onChange={(e) => setFolder(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && folder.trim()) void change({ kind: 'writable-root', path: folder, action: 'add' }) }}
            />
            <PrimaryButton
              disabled={busy || !folder.trim() || locked.has('sandbox_workspace_write.writable_roots')}
              onClick={() => { void change({ kind: 'writable-root', path: folder, action: 'add' }) }}
            >
              Add
            </PrimaryButton>
          </div>
        </div>
      </Section>

      {perms.profiles.length > 0 && (
        <Section title="Permissions profile" hint="From config.toml; replaces the mode's sandbox">
          <Select
            value={perms.profile ?? ''}
            disabled={busy}
            onChange={(e) => { void change({ kind: 'profile', profile: e.target.value || null }) }}
          >
            <option value="">None — use the mode</option>
            {perms.profiles.map((p) => (
              <option key={p.id} value={p.id} disabled={!p.allowed}>{p.id}{p.description ? ` — ${p.description}` : ''}{p.allowed ? '' : ' (not allowed)'}</option>
            ))}
          </Select>
        </Section>
      )}

      {(sandboxLine || approvalLine) && (
        <HelperText>
          Codex reports for this chat: {[sandboxLine, approvalLine].filter(Boolean).join(' · ')}
          {effective?.profile ? ` · profile ${effective.profile}` : ''}
        </HelperText>
      )}
      {error && <HelperText><span className="text-danger whitespace-pre-wrap">{error}</span></HelperText>}
      {status && !error && <HelperText>{status}</HelperText>}
      <HelperText>
        These apply to this chat.{' '}
        <LinkBtn disabled={busy} onClick={() => { void change({ kind: 'save-defaults' }, `Saved to ${perms.defaults.configPath ?? 'config.toml'} for new Codex chats.`) }}>
          Save reviewer, network and folders as my default
        </LinkBtn>
      </HelperText>
    </Modal>
  )
}
