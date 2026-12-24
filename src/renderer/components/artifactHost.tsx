import React, { useEffect, useState } from 'react'
import type { PublishingStatus } from '../../shared/artifact-preview'
import { ipcErrorMessage } from '../utils/ipcErrorMessage'
import { Field, LinkBtn } from './ui'

// Settings needs only the desktop connection. Share also requests links for its source.
export function useArtifactPublisher(source?: string) {
  const [status, setStatus] = useState<PublishingStatus>()
  const [setup, setSetup] = useState(false)
  const [host, setHost] = useState('')
  const [invite, setInvite] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await action() }
    catch (e) { setError(ipcErrorMessage(e)) }
    finally { setBusy(false) }
  }

  const apply = (current: PublishingStatus) => {
    setStatus(current)
    setHost(current.origin)
    setInvite('')
    setSetup(!current.authorized)
  }

  useEffect(() => {
    let live = true
    void run(async () => {
      const current = await window.api.artifactPublisher(source)
      if (live) apply(current)
    })
    return () => { live = false }
  }, [source])

  const connect = async () => apply(await window.api.artifactRedeem(source, host, invite))
  const cancel = () => {
    if (status) apply(status)
    setError('')
  }

  const fields = { host, setHost, invite, setInvite, busy, cancel: status?.authorized ? cancel : undefined }
  return { status, setStatus, setup, setSetup, host, busy, error, run, connect, fields }
}

export function ArtifactHostFields({ host, setHost, invite, setInvite, busy, cancel }: ReturnType<typeof useArtifactPublisher>['fields']): React.ReactElement {
  return (
    <>
      <label className="flex flex-col gap-1 text-sm text-text">
        Artifact host
        <Field disabled={busy} placeholder="https://artifacts.example.org" value={host} onChange={e => setHost(e.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-sm text-text">
        Invitation code
        <Field disabled={busy} type="password" autoComplete="off" value={invite} onChange={e => setInvite(e.target.value)} />
      </label>
      {cancel && <LinkBtn disabled={busy} onClick={cancel}>Keep current host</LinkBtn>}
    </>
  )
}
