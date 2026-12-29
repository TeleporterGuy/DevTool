import React, { useState } from 'react'
import { createPortal } from 'react-dom'
import { Field, HelperText, LinkBtn, Modal, PrimaryButton, Select } from './ui'
import { confirmAction } from '../confirmAction'
import { isLocalArtifact, isProjectPreview } from '../../shared/artifact-preview'
import type { ArtifactFeedback, ShareMode } from '../../shared/artifact-sharing'
import { ArtifactHostFields, useArtifactPublisher } from './artifactHost'
import { addSelection } from './artifactSelections'
import type { Tab } from '../../shared/types'

interface Props {
  artifact: NonNullable<Tab['artifact']>
  ready: boolean
  snapshot: () => Promise<string>
  capture: () => Promise<string>
  close: () => void
}

export function ShareArtifact({ artifact, ready, capture, snapshot, close }: Props): React.ReactElement {
  const { url, title = 'Preview', chatTabId } = artifact
  const standalone = isLocalArtifact(url)
  const source = standalone ? url : JSON.stringify([chatTabId, url])
  const publisher = useArtifactPublisher(source)
  const { status, setStatus, setup, setSetup, host, busy, error, run, connect } = publisher
  const project = isProjectPreview(url)
  const [mode, setMode] = useState<ShareMode | ''>(project || standalone ? '' : 'view')
  const [choices, setChoices] = useState('')
  const [copied, setCopied] = useState('')
  const [results, setResults] = useState<{ link: string; rows: ArtifactFeedback[] }>()
  const votes = new Map<string, number>()
  for (const { vote } of results?.rows ?? []) if (vote) votes.set(vote, (votes.get(vote) ?? 0) + 1)

  const submit = () => run(async () => {
    if (setup) {
      await connect()
    } else if (status && ready && mode) {
      const image = mode === 'view' ? await capture() : undefined
      setStatus(await window.api.artifactPublish(source, {
        origin: status.origin, mode, title, image,
        projectHtml: project && mode !== 'view' ? await snapshot() : undefined,
        choices: choices.split(',').map(s => s.trim()).filter(Boolean)
      }))
      setCopied('')
    }
  })

  return createPortal(
    <Modal title={`Share “${title}”`} width="w-[510px]" onClose={close} footer={
      <>
        <LinkBtn onClick={close}>Done</LinkBtn>
        <PrimaryButton disabled={busy || !status || (setup ? !host.trim() : !ready || !mode)} onClick={submit}>
          {busy ? 'Working…' : setup ? 'Connect host' : 'Create encrypted link'}
        </PrimaryButton>
      </>
    }>
      {error && <span role="alert" className="text-sm text-danger">{error}</span>}
      {setup ? (
        <>
          <HelperText>Enter the HTTPS address and invitation from your artifact host. Anyone with a complete link can open its snapshot.</HelperText>
          <ArtifactHostFields {...publisher.fields} />
        </>
      ) : status && (
        <>
          <div className="flex items-center justify-between gap-2 text-sm text-text-muted">
            <span className="truncate">{status.origin}</span>
            <LinkBtn onClick={() => setSetup(true)}>Change host</LinkBtn>
          </div>
          {!ready && <HelperText>Load the original preview to create a link. You can still manage existing links below.</HelperText>}
          {(standalone || project) && <Select disabled={busy || !ready} aria-label="Sharing mode" value={mode} onChange={e => setMode(e.target.value as ShareMode)}>
            <option value="" disabled>Choose what to share</option>
            <option value="view">Screenshot of visible area</option>
            <option value="interactive">Interactive page</option>
            <option value="feedback">Collect votes and comments</option>
          </Select>}
          {mode === 'feedback' && <Field aria-label="Voting options" placeholder="Optional choices, separated by commas" value={choices} onChange={e => setChoices(e.target.value)} />}
          {ready && mode && <HelperText>Anyone with the complete link can {mode === 'view' ? 'see a screenshot of the visible area only. It won’t scroll or respond to clicks.' : 'run this snapshot and inspect its HTML and scripts.'} Later edits stay private.</HelperText>}
          {ready && project && mode && mode !== 'view' && <HelperText>DevTool reads the HTML again from the preview server. Only self-contained pages work. External files and API calls are blocked.</HelperText>}
        </>
      )}
      {status?.shares.map((share, i) => (
        <div key={share.url} className="flex flex-col gap-2 border-t border-hair pt-3 text-sm text-text">
          <div className="flex items-center justify-between">
            <span>{share.mode === 'view' ? 'Screenshot' : share.mode === 'feedback' ? 'Feedback' : 'Interactive'} · expires {new Date(share.expiresAt).toLocaleDateString()}</span>
            <LinkBtn disabled={busy} onClick={async () => {
              if (await confirmAction({ title: 'Revoke this link?', message: 'The snapshot and its responses will be deleted from the host.', confirmLabel: 'Revoke', danger: true })) {
                await run(async () => setStatus(await window.api.artifactRevoke(source, share.url)))
              }
            }} danger>Revoke</LinkBtn>
          </div>
          <div className="flex gap-2 items-center">
            <Field readOnly className="min-w-0 flex-1" aria-label={`Link ${i + 1}`} value={share.url} onFocus={e => e.target.select()} />
            <LinkBtn disabled={busy} onClick={() => run(async () => {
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
