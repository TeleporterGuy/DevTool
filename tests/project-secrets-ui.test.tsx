// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMainStream, type Project } from '../src/shared/types'
import type { ProjectSecretsList } from '../src/shared/project-secrets'
import type { ServersState } from '../src/shared/servers'
import { resetServersStateForTests } from '../src/renderer/serversState'
import ProjectSecrets from '../src/renderer/components/ProjectSecrets'

void React

function project(patch: Partial<Project> = {}): Project {
  return { id: 'p1', name: 'Demo', directory: '/work/demo', streams: [createMainStream('p1')], ...patch }
}

function serverState(state: 'online' | 'offline', features?: string[]): ServersState {
  return {
    relay: { kind: 'online' },
    servers: [{ id: 'srvA', name: 'box', state, pairedAt: 1, lastSeen: 2, build: null, host: null, ...(features ? { features } : {}) }],
    invite: null
  }
}

function stubApi(list: ProjectSecretsList) {
  const api = {
    projectSecretsList: vi.fn().mockResolvedValue(list),
    projectSecretsSetValue: vi.fn().mockResolvedValue({ ok: true, secret: {} }),
    projectSecretsSetFile: vi.fn().mockResolvedValue({ ok: true, secret: {} }),
    projectSecretsDelete: vi.fn().mockResolvedValue({ ok: true }),
    projectSecretsSensitivity: vi.fn(),
    projectSecretsSetConfirm: vi.fn().mockResolvedValue({ ok: true }),
    projectSecretsImportCandidates: vi.fn().mockResolvedValue([
      { path: '/home/me/.aws/credentials', target: '~/.aws/credentials', name: 'aws-credentials', size: 120, tooBig: false },
      { path: '/home/me/.kube/config', target: '~/.kube/config', name: 'kube-config', size: 5_000_000, tooBig: true }
    ]),
    projectSecretsImport: vi.fn().mockResolvedValue({ ok: true, imported: [], errors: [] })
  }
  ;(window as unknown as { api: typeof api }).api = api
  return api
}

const settings = { deliver: true, confirmNew: false }

afterEach(() => {
  cleanup()
  resetServersStateForTests()
})

describe('ProjectSecrets', () => {
  it('edits the sensitivity of an individual imported variable without reading its value', async () => {
    const api = stubApi({ canSave: true, settings, secrets: [
      { name: 'env', kind: 'file', target: '.env', confirm: false, size: 42, savedAt: 1 }
    ] })
    api.projectSecretsSensitivity.mockImplementation(async (_project, _name, change) => ({
      ok: true, variables: [{ key: 'REGION', sensitive: change?.sensitive ?? true }, { key: 'TOKEN', sensitive: true }]
    }))
    render(<ProjectSecrets project={project()} />)
    fireEvent.click(await screen.findByText('Sensitivity…'))
    const region = await screen.findByLabelText('Sensitivity of REGION') as HTMLSelectElement
    fireEvent.change(region, { target: { value: 'public' } })
    await waitFor(() => expect(region.value).toBe('public'))
    expect(api.projectSecretsSensitivity).toHaveBeenLastCalledWith('p1', 'env', { key: 'REGION', sensitive: false, savedAt: 1 })
    expect((screen.getByLabelText('Sensitivity of TOKEN') as HTMLSelectElement).value).toBe('private')
  })

  it('lists names, kinds and targets, never values, and saves a new value', async () => {
    const api = stubApi({
      canSave: true,
      settings,
      secrets: [
        { name: 'OPENAI_API_KEY', kind: 'value', confirm: false, size: 51, savedAt: Date.now() },
        { name: 'aws-credentials', kind: 'file', target: '~/.aws/credentials', confirm: true, size: 120, savedAt: Date.now() }
      ]
    })
    render(<ProjectSecrets project={project()} />)
    expect(await screen.findByText('OPENAI_API_KEY')).toBeTruthy()
    expect(screen.getByText('~/.aws/credentials')).toBeTruthy()

    fireEvent.click(screen.getByText('Add value'))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'stripe-key' } })
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('STRIPE_KEY')
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'sk_live_123' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => expect(api.projectSecretsSetValue).toHaveBeenCalledWith('p1', 'STRIPE_KEY', 'sk_live_123'))
  })

  it('saves pasted file contents as base64 under a name taken from the preset target', async () => {
    const api = stubApi({ canSave: true, settings, secrets: [] })
    render(<ProjectSecrets project={project()} />)
    fireEvent.click(await screen.findByText('Add file'))
    fireEvent.click(screen.getByText('kubeconfig'))
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('kube-config')
    fireEvent.change(screen.getByLabelText('Contents'), { target: { value: 'apiVersion: v1' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => expect(api.projectSecretsSetFile).toHaveBeenCalledWith('p1', 'kube-config', '~/.kube/config', btoa('apiVersion: v1')))
  })

  it('imports the picked candidates and keeps one over the limit out of reach', async () => {
    const api = stubApi({ canSave: true, settings, secrets: [] })
    render(<ProjectSecrets project={project()} />)
    fireEvent.click(await screen.findByText('Import from this computer…'))
    const boxes = await screen.findAllByRole('checkbox')
    expect((boxes[1] as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(boxes[0])
    fireEvent.click(screen.getByText('Import'))
    await waitFor(() => expect(api.projectSecretsImport).toHaveBeenCalledWith('p1', [{ target: '~/.aws/credentials' }]))
  })

  it('explains instead of editing for SSH projects and servers that are away or too old', async () => {
    const api = stubApi({ canSave: true, settings, secrets: [] })
    const { unmount } = render(<ProjectSecrets project={project({ ssh: { host: 'h', port: 22, username: 'u', remoteDir: '' } as Project['ssh'] })} />)
    expect(screen.getByText(/SSH projects don't keep secrets/)).toBeTruthy()
    unmount()

    resetServersStateForTests(serverState('offline', ['secrets']))
    const offline = render(<ProjectSecrets project={project({ host: 'srvA' })} />)
    expect(screen.getByText(/box is not connected/)).toBeTruthy()
    offline.unmount()

    resetServersStateForTests(serverState('online'))
    const old = render(<ProjectSecrets project={project({ host: 'srvA' })} />)
    expect(screen.getByText(/box runs a DevTool from before project secrets/)).toBeTruthy()
    old.unmount()
    expect(api.projectSecretsList).not.toHaveBeenCalled()

    resetServersStateForTests(serverState('online', ['secrets']))
    render(<ProjectSecrets project={project({ host: 'srvA' })} />)
    expect(await screen.findByText('Import from box…')).toBeTruthy()
    expect(api.projectSecretsList).toHaveBeenCalledWith('p1')
  })
})
