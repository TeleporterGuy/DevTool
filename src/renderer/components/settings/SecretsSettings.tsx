import React, { useEffect, useState } from 'react'
import type { ProjectSecretsSettings } from '../../../shared/project-secrets'
import { ipcErrorMessage } from '../../utils/ipcErrorMessage'
import { Group, GroupRow, HelperText, Switch } from '../ui'

/**
 * Settings › Secrets: the two switches over every project's secrets. Written to
 * this computer; main sends them on to every DevTool server that keeps secrets,
 * now and whenever one comes back online (this computer's values win).
 */
export default function SecretsSettings(): React.ReactElement {
  const [settings, setSettings] = useState<ProjectSecretsSettings | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    window.api.projectSecretsSettingsGet('local')
      .then(next => { if (live) setSettings(next) })
      .catch((err: unknown) => { if (live) setError(ipcErrorMessage(err)) })
    return () => { live = false }
  }, [])

  const change = (patch: Partial<ProjectSecretsSettings>): void => {
    setError(null)
    setSettings(current => (current ? { ...current, ...patch } : current))
    window.api.projectSecretsSettingsSet('local', patch)
      .then(setSettings)
      .catch((err: unknown) => setError(ipcErrorMessage(err)))
  }

  if (!settings) return <>{error && <HelperText><span className="text-danger">{error}</span></HelperText>}</>

  return (
    <>
      <Group>
        <GroupRow
          label="Give tasks their project's secrets"
          sub="Values as env vars, files where their path says. Off: secrets stay saved, and agents ask for what they need."
          trailing={<Switch checked={settings.deliver} onChange={(deliver) => change({ deliver })} />}
        />
        <GroupRow
          label="Confirm each use for new secrets"
          sub="A new secret reaches a task only after you allow it there. Each secret's own switch is in Project settings › Secrets."
          trailing={<Switch checked={settings.confirmNew} onChange={(confirmNew) => change({ confirmNew })} />}
        />
      </Group>
      <HelperText>
        Secrets belong to a project and stay encrypted on the computer or DevTool server that runs it; add them in Project settings.
        These switches apply on every paired server too. Changes reach processes started afterwards.
      </HelperText>
      {error && <HelperText><span className="text-danger">{error}</span></HelperText>}
    </>
  )
}
