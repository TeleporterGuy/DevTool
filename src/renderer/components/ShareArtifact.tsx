import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Field, HelperText, LinkBtn, Modal, PrimaryButton, Select } from './ui'
import { confirmAction } from '../confirmAction'
import { isLocalArtifact, type PublishingStatus } from '../../shared/artifact-preview'
import type { ArtifactFeedback, ShareMode } from '../../shared/artifact-sharing'
import { addSelection } from './artifactSelections'
import type { Tab } from '../../shared/types'

interface Props {
  artifact: NonNullable<Tab['artifact']>
  capture: () => Promise<string>
  close: () => void
}

export function ShareArtifact({ artifact, capture, close }: Props): React.ReactElement {
  const { url, title = 'Preview', chatTabId } = artifact
  const standalone = isLocalArtifact(url)
  const source = standalone ? url : JSON.stringify([chatTabId, url])
  const [status, setStatus] = useState<PublishingStatus>()
  const [setup, setSetup] = useState(false)
  const [host, setHost] = useState('')
  const [invite, setInvite] = useState('')
  const [mode, setMode] = useState<ShareMode>('view')
  const [choices, setChoices] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const [results, setResults] = useState<{ link: string; rows: ArtifactFeedback[] }>()
  const votes = new Map<string, number>()
  for (const { vote } of results?.rows ?? []) if (vote) votes.set(vote, (votes.get(vote) ?? 0) + 1)

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await action() }
    catch (e) { setError(String(e).replace(/^Error: Error invoking remote method '[^']+': Error: /, '')) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    void run(async () => {
      const current = await window.api.artifactPublisher(source)
      setStatus(current)
      setHost(current.origin)
      setSetup(!current.authorized)
    })
  }, [source])

  const submit = () => run(async () => {
    if (setup) {
      const current = await window.api.artifactRedeem(source, host, invite)
      setStatus(current)
      setHost(current.origin)
      setInvite('')
      setSetup(false)
    } else if (status) {
      const image = mode === 'view' ? await capture() : undefined
      setStatus(await window.api.artifactPublish(source, {
        origin: status.origin, mode, title, image,
        choices: choices.split(',').map(s => s.trim()).filter(Boolean)
      }))
      setCopied('')
    }
  })

  return createPortal(
    <Modal title={`Share “${title}”`} width="w-[510px]" onClose={close} footer={
      <>
        <LinkBtn onClick={close}>Done</LinkBtn>
        <PrimaryButton disabled={busy || !status || (setup && !host.trim())} onClick={submit}>
          {busy ? 'Working…' : setup ? 'Connect host' : 'Create encrypted link'}
        </PrimaryButton>
      </>
    }>
      {error && <span role="alert" className="text-sm text-danger">{error}</span>}
      {setup ? (
        <>
          <HelperText>Enter the HTTPS address and invitation from your artifact host. Anyone with a complete link can open its snapshot.</HelperText>
          <Field aria-label="Artifact host" placeholder="https://artifacts.example.org" value={host} onChange={e => setHost(e.target.value)} />
          <Field aria-label="Invitation code" type="password" autoComplete="off" placeholder="Invitation code" value={invite} onChange={e => setInvite(e.target.value)} />
          {status?.authorized && <LinkBtn onClick={() => setSetup(false)}>Keep current host</LinkBtn>}
        </>
      ) : status && (
        <>
          <div className="flex items-center justify-between gap-2 text-sm text-text-muted">
            <span className="truncate">{status.origin}</span>
            <LinkBtn onClick={() => setSetup(true)}>Change host</LinkBtn>
          </div>
          {standalone && <Select aria-label="Sharing mode" value={mode} onChange={e => setMode(e.target.value as ShareMode)}>
            <option value="view">View only</option>
            <option value="interactive">Interactive</option>
            <option value="feedback">Collect votes and comments</option>
          </Select>}
          {mode === 'feedback' && <Field aria-label="Voting options" placeholder="Optional choices, separated by commas" value={choices} onChange={e => setChoices(e.target.value)} />}
          <HelperText>Anyone with the complete link can {mode === 'view' ? 'see a screenshot of the visible preview.' : 'run this snapshot and inspect its HTML and scripts.'} Later edits stay private.</HelperText>
        </>
      )}
      {status?.shares.map((share, i) => (
        <div key={share.url} className="flex flex-col gap-2 border-t border-hair pt-3 text-sm text-text">
          <div className="flex items-center justify-between">
            <span>{share.mode === 'view' ? 'View only' : share.mode === 'feedback' ? 'Feedback' : 'Interactive'} · expires {new Date(share.expiresAt).toLocaleDateString()}</span>
            <LinkBtn disabled={busy} onClick={() => run(async () => {
              if (await confirmAction({ title: 'Revoke this link?', message: 'The snapshot and its responses will be deleted from the host.', confirmLabel: 'Revoke', danger: true })) {
                setStatus(await window.api.artifactRevoke(source, share.url))
              }
            })} danger>Revoke</LinkBtn>
          </div>
          <div className="flex gap-2 items-center">
            <Field readOnly className="min-w-0 flex-1" aria-label={`Link ${i + 1}`} value={share.url} onFocus={e => e.target.select()} />
            <LinkBtn onClick={() => run(async () => {
              await navigator.clipboard.writeText(share.url)
              setCopied(share.url)
            })}>{copied === share.url ? 'Copied' : 'Copy link'}</LinkBtn>
          </div>
          {share.mode === 'feedback' && <LinkBtn disabled={busy} onClick={() => run(async () => {
            setResults({ link: share.url, rows: await window.api.artifactResponses(source, share.url) })
          })}>Load responses</LinkBtn>}
          {results?.link === share.url && <>
            <HelperText>{results.rows.length} responses · {[...votes].map(([label, total]) => label + ' (' + total + ')').join(' · ')}</HelperText>
            {results.rows.map(({ name, vote, comment }, index) => (
              <div key={index} className="break-words bg-surface-2 rounded-md p-2">
                <strong>{name || 'Anonymous'}</strong> {vote} {comment}
                <div><LinkBtn onClick={() => {
                  addSelection(chatTabId, { source, title, group: 'Feedback ' + (index + 1), label: JSON.stringify({ name, vote, comment }) })
                }}>Attach to draft</LinkBtn></div>
              </div>
            ))}
          </>}
        </div>
      ))}
    </Modal>, document.body
  )
}
