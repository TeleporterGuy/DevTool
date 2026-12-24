import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { HostServices } from '../src/main/host/host-services'
import type { IpcRegistrar } from '../src/main/ipc/registrar'
import type { ProjectSecretsIpcDeps } from '../src/main/ipc/project-secrets'
import { KeyFileProvider } from '../src/main/secrets/key-provider'
import { ProjectSecretStore } from '../src/main/secrets/project-secret-store'
import { SecretRequests } from '../src/main/secrets/secret-requests'
import { passThroughImageCodec, plaintextSecrets } from '../src/server/server-env'
import { mobileProjectSecrets, mobileSecretRequests } from '../src/main/mobile/project-secrets'
import { buildInbox } from '../src/main/mobile/inbox'
import type { ProjectsData } from '../src/shared/types'
import { fixtureProject } from './helpers/streams-fixtures'

let dir: string
let configDir: string
let worktree: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-mobile-secrets-'))
  configDir = path.join(dir, 'config')
  worktree = path.join(dir, 'p1')
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(worktree, { recursive: true })
})
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

function projects(): ProjectsData {
  return {
    projects: [
      fixtureProject({ id: 'p1', name: 'P', directory: worktree, tasks: [{ id: 't1', tabs: { left: [{ id: 'tab1', type: 'terminal', title: 'T' }] } }] }),
      fixtureProject({ id: 'hidden', name: 'H', directory: worktree, hideFromMobile: true }),
      fixtureProject({ id: 'ssh', name: 'S', directory: '/srv', ssh: { host: 'h', port: 22, username: 'u', remoteDir: '/srv' } })
    ],
    tags: [], projectOrder: ['p1', 'hidden', 'ssh'], pinnedItems: []
  }
}

/** The host's own deps, as the windows' channels use them. */
function host() {
  const services = new HostServices({
    env: {
      configDir,
      appVersion: '0.0.0',
      resourcePath: (name) => name,
      secrets: plaintextSecrets,
      projectSecretKeys: new KeyFileProvider(path.join(dir, 'keys', 'secrets.key')),
      powerSave: { start: () => 1, stop: () => {}, isStarted: () => false },
      images: passThroughImageCodec,
      log: () => {}
    },
    clients: { send: () => {}, broadcast: () => {}, clientIds: () => [] }
  })
  const registrar: IpcRegistrar = { handle: () => {}, on: () => {}, onSync: () => {} }
  services.registerIpcHandlers(registrar)
  services.commitProjects({ ...services.getProjectsData(), ...projects() })
  const deps = (services as unknown as { projectSecretsIpcDeps(): ProjectSecretsIpcDeps }).projectSecretsIpcDeps()
  return { services, phone: mobileProjectSecrets(() => services.getProjectsData(), deps) }
}

describe('project.secrets on the phone (SPEC.md §8.32)', () => {
  it('saves values and files through the host deps and never answers a value', async () => {
    const { services, phone } = host()
    const set = phone.setValue({ projectId: 'p1', name: 'API_KEY', value: 'sk-live-123456789' })
    expect(set).toMatchObject({ ok: true, result: { secret: { name: 'API_KEY', kind: 'value', confirm: false } } })
    const content = Buffer.from('[default]\naws_access_key_id = AKIAEXAMPLE1234\n').toString('base64')
    expect(phone.setFile({ projectId: 'p1', name: 'aws-credentials', target: '~/.aws/credentials', content, confirm: true }))
      .toMatchObject({ ok: true, result: { secret: { name: 'aws-credentials', kind: 'file', target: '~/.aws/credentials', confirm: true } } })
    const list = phone.list('p1')
    expect(list).toMatchObject({ ok: true, result: { canSave: true, settings: { deliver: true, confirmNew: false } } })
    expect(JSON.stringify(list)).not.toContain('sk-live-123456789')
    expect(JSON.stringify(list)).not.toContain('AKIAEXAMPLE1234')
    // Delivered to the task like a window's save.
    expect((await services.taskEnv('tab1')).API_KEY).toBe('sk-live-123456789')

    expect(phone.setConfirm({ projectId: 'p1', name: 'API_KEY', confirm: true })).toEqual({ ok: true, result: {} })
    expect(phone.delete({ projectId: 'p1', name: 'aws-credentials' })).toEqual({ ok: true, result: {} })
    expect(phone.delete({ projectId: 'p1', name: 'aws-credentials' })).toMatchObject({ ok: false, code: 'bad-request' })
    // The store refuses what it can't take, with its reason.
    expect(phone.setValue({ projectId: 'p1', name: 'lower', value: 'x' })).toMatchObject({ ok: false, code: 'bad-request' })
    expect(phone.list('p1')).toMatchObject({ ok: true, result: { secrets: [{ name: 'API_KEY', confirm: true }] } })
  })

  it('answers not-found for a hidden or unknown project, and unsupported for an SSH one', async () => {
    const { phone } = host()
    expect(phone.list('hidden')).toMatchObject({ ok: false, code: 'not-found' })
    expect(phone.list('nope')).toMatchObject({ ok: false, code: 'not-found' })
    expect(phone.setValue({ projectId: 'hidden', name: 'API_KEY', value: 'x' })).toMatchObject({ ok: false, code: 'not-found' })
    expect(phone.list('ssh')).toMatchObject({ ok: true, result: { secrets: [] } })
    expect(phone.setValue({ projectId: 'ssh', name: 'API_KEY', value: 'x' })).toMatchObject({ ok: false, code: 'unsupported' })
    expect(await phone.importCandidates('ssh')).toMatchObject({ ok: false, code: 'unsupported' })
  })

  it('lists and imports the project folder’s ignored files', async () => {
    const { phone } = host()
    execFileSync('git', ['init', '-q'], { cwd: worktree })
    fs.writeFileSync(path.join(worktree, '.gitignore'), '.env*\n')
    fs.writeFileSync(path.join(worktree, '.env.local'), 'TOKEN=abcdefgh12345\n')
    const candidates = await phone.importCandidates('p1')
    expect(candidates.ok).toBe(true)
    if (!candidates.ok) return
    const local = candidates.result.candidates.find(c => c.target === '.env.local')
    expect(local).toMatchObject({ name: 'env.local', tooBig: false })
    const imported = await phone.import({ projectId: 'p1', picks: [{ target: '.env.local' }] })
    expect(imported).toMatchObject({ ok: true, result: { imported: [{ target: '.env.local', kind: 'file' }], errors: [] } })
    expect(JSON.stringify(imported)).not.toContain('abcdefgh12345')
  })
})

describe('secret.answer and the inbox secrets (SPEC.md §8.32)', () => {
  function prompts() {
    const store = new ProjectSecretStore(configDir, new KeyFileProvider(path.join(dir, 'keys', 'secrets.key')))
    const listeners = new Set<() => void>()
    const written: string[] = []
    const requests = new SecretRequests({
      store,
      write: async (_dir, file, name, value) => { written.push(`${file}:${name}=${value}`); return { excluded: true } },
      onChange: () => { for (const l of listeners) l() }
    })
    let data = projects()
    const phone = mobileSecretRequests(() => data, {
      list: () => requests.list(),
      subscribe: (l) => { listeners.add(l); return () => listeners.delete(l) },
      answer: (id, answer) => requests.answer(id, answer)
    })
    return { store, requests, phone, written, listeners, setData: (next: ProjectsData) => { data = next } }
  }

  it('lists prompts in the inbox without values and answers an approval from the phone', async () => {
    const { requests, phone } = prompts()
    const approval = requests.approve({ projectId: 'p1', taskId: 't1', tabId: 'tab1', name: 'aws-credentials', target: '~/.aws/credentials' })
    const hidden = requests.approve({ projectId: 'hidden', taskId: 'tx', tabId: 'tabx', name: 'API_KEY' })
    const inbox = buildInbox(projects(), { statusOf: () => null, activityOf: () => null, sinceOf: () => null }, { id: 'd', name: 'Mac' }, 1,
      new Set(), () => [], () => undefined, [], undefined, phone.list())
    expect(inbox.secrets).toEqual([
      expect.objectContaining({ kind: 'approve', projectId: 'p1', taskId: 't1', name: 'aws-credentials', target: '~/.aws/credentials' })
    ])
    const id = inbox.secrets![0].id
    // A value for an approval is refused and the prompt stays open.
    expect(await phone.answer({ requestId: id, answer: { kind: 'value', value: 'nope-nope', remember: false } })).toMatchObject({ ok: false, code: 'bad-request' })
    expect(await phone.answer({ requestId: id, answer: { kind: 'allow' } })).toEqual({ ok: true })
    expect(await approval).toBe('allowed')
    // A hidden project's prompt is not the phone's to answer.
    const hiddenId = requests.list().find(r => r.projectId === 'hidden')!.id
    expect(await phone.answer({ requestId: hiddenId, answer: { kind: 'decline' } })).toMatchObject({ ok: false, code: 'not-found' })
    expect(await phone.answer({ requestId: 'gone', answer: { kind: 'decline' } })).toMatchObject({ ok: false, code: 'not-found' })
    requests.cancelTab('tabx')
    expect(await hidden).toBe('cancelled')
  })

  it('takes a typed value and remembers it as a project secret', async () => {
    const { store, requests, phone, written } = prompts()
    const asked = requests.request({ projectId: 'p1', taskId: 't1', tabId: 'tab1', name: 'OPENAI_API_KEY', reason: 'call the API', file: '.env', dir: worktree })
    const [request] = requests.list()
    const inbox = buildInbox(projects(), { statusOf: () => null, activityOf: () => null, sinceOf: () => null }, { id: 'd', name: 'Mac' }, 1,
      new Set(), () => [], () => undefined, [], undefined, phone.list())
    expect(inbox.secrets).toEqual([{ id: request.id, kind: 'value', projectId: 'p1', taskId: 't1', name: 'OPENAI_API_KEY', reason: 'call the API', file: '.env', createdAt: request.createdAt }])
    expect(await phone.answer({ requestId: request.id, answer: { kind: 'allow' } })).toMatchObject({ ok: false, code: 'bad-request' })
    expect(await phone.answer({ requestId: request.id, answer: { kind: 'value', value: 'sk-phone-123456', remember: true } })).toEqual({ ok: true })
    expect(await asked).toMatchObject({ status: 'provided', remembered: true })
    expect(written).toEqual(['.env:OPENAI_API_KEY=sk-phone-123456'])
    expect(store.list('p1')).toMatchObject([{ name: 'OPENAI_API_KEY', kind: 'value' }])
  })
})
