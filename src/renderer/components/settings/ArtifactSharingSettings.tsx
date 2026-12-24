import React from 'react'
import { ArtifactHostFields, useArtifactPublisher } from '../artifactHost'
import { Group, GroupRow, HelperText, LinkBtn, PrimaryButton } from '../ui'

export default function ArtifactSharingSettings(): React.ReactElement {
  const publisher = useArtifactPublisher()
  const { status, setup, setSetup, host, busy, error, run, connect } = publisher
  return (
    <>
      {error && <span role="alert" className="text-sm text-danger">{error}</span>}
      {setup ? (
        <Group>
          <div className="flex flex-col gap-3 p-3">
            <ArtifactHostFields {...publisher.fields} />
            <div className="flex justify-end">
              <PrimaryButton disabled={busy || !host.trim()} onClick={() => run(connect)}>
                {busy ? 'Connecting…' : 'Connect host'}
              </PrimaryButton>
            </div>
          </div>
        </Group>
      ) : status && (
        <>
          <Group>
            <GroupRow label="Connected host" sub={status.origin} trailing={
              <LinkBtn onClick={() => setSetup(true)}>Change host</LinkBtn>
            } />
          </Group>
          <HelperText>Open an artifact preview and click Share to create a link.</HelperText>
        </>
      )}
    </>
  )
}
