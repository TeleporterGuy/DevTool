import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { ProjectSecretStore } from '../src/main/secrets/project-secret-store'
import { KeyFileProvider } from '../src/main/secrets/key-provider'
import { TaskSecretDelivery, streamDeliveryId, vanishedDeliveryIds, type DeliveryTarget, type TaskDeliveryDeps } from '../src/main/secrets/task-delivery'
import { LocalGitRunner } from '../src/main/git-runner'
import { HostServices } from '../src/main/host/host-services'
import { passThroughImageCodec, plaintextSecrets } from '../src/server/server-env'
import type { IpcContext, IpcRegistrar } from '../src/main/ipc/registrar'
import { fixtureProject } from './helpers/streams-fixtures'

let dir: string
let configDir: string
let home: string
let worktree: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-delivery-'))
  configDir = path.join(dir, 'cfg')
  home = path.join(dir, 'home')
  worktree = path.join(dir, 'work')
  fs.mkdirSync(home)
  fs.mkdirSync(worktree)
  execFileSync('git', ['init', '-q'], { cwd: worktree })
})
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

function setup(overrides: Partial<TaskDeliveryDeps> = {}) {
  const store = new ProjectSecretStore(configDir, new KeyFileProvider(path.join(dir, 'keys', 'secrets.key')))
  const remembered: string[] = []
  const asked: { taskId: string; name: string; tab: string }[] = []
  let answer: (name: string) => Promise<'allowed' | 'declined' | 'timeout' | 'cancelled'> = async () => 'timeout'
  const delivery = new TaskSecretDelivery({
    configDir,
    homeDir: () => home,
    store,
    git: new LocalGitRunner(),
    remember: (name) => { remembered.push(name) },
    askApproval: (target, name) => {
      asked.push({ taskId: target.taskId, name, tab: target.promptTabId })
      return answer(name)
    },
    log: () => {},
    ...overrides
  })
  return { store, delivery, remembered, asked, answerWith: (fn: typeof answer) => { answer = fn } }
}

const target = (): DeliveryTarget => ({ projectId: 'p1', taskId: 't1', worktree, promptTabId: 'tab1' })

describe('TaskSecretDelivery', () => {
  it('respects approval, rotation, project boundaries and delivery for masked arguments', () => {
    const { store, delivery } = setup()
    const check = () => delivery.canRunMasked(target(), 'env.REGION', 'sample-region')
    store.setFile('other', 'env', '.env', 'REGION=sample-region')
    expect(check()).toBe(false)
    store.setFile('p1', 'env', '.env', 'REGION=sample-region', { confirm: true })
    expect(check()).toBe(false)
    delivery.decide('t1', 'env', true)
    expect(check()).toBe(true)
    store.setSettings({ deliver: false })
    expect(check()).toBe(false)
    store.setSettings({ deliver: true })
    store.setFile('p1', 'env', '.env', 'REGION=new-region')
    expect(check()).toBe(false)
  })

  it('gives a task its values and pointer vars, and learns them for redaction', async () => {
    const { store, delivery, remembered } = setup()
    store.setValue('p1', 'API_KEY', 'sk-live-123456789')
    store.setFile('p1', 'aws-credentials', '~/.aws/credentials', '[default]\naws_secret_access_key = abcdefghijkl\n')
    const env = await delivery.env(target())
    expect(env.API_KEY).toBe('sk-live-123456789')
    expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe(path.join(configDir, 'task-secrets', 't1', 'home', 'aws', 'credentials'))
    expect(fs.readFileSync(env.AWS_SHARED_CREDENTIALS_FILE, 'utf-8')).toContain('abcdefghijkl')
    // The real home stays untouched.
    expect(fs.existsSync(path.join(home, '.aws'))).toBe(false)
    expect(remembered).toEqual(['API_KEY', 'aws-credentials.aws_secret_access_key'])
    expect(delivery.envNow('t1')).toEqual(env)
  })

  it('makes nothing for a project without secrets, and nothing when delivery is off', async () => {
    const { store, delivery } = setup()
    expect(await delivery.env(target())).toEqual({})
    expect(fs.existsSync(path.join(configDir, 'task-secrets', 't1'))).toBe(false)
    store.setValue('p1', 'API_KEY', 'sk-live-123456789')
    delivery.changed('p1')
    expect(await delivery.env(target())).toEqual({ API_KEY: 'sk-live-123456789' })
    store.setSettings({ deliver: false })
    delivery.changed()
    expect(await delivery.env(target())).toEqual({})
  })

  it('gives a changed or new secret again, and takes a deleted one away', async () => {
    const { store, delivery } = setup()
    store.setValue('p1', 'A', 'first-value-1')
    store.setFile('p1', 'env-local', '.env.local', 'X=1\n')
    expect(await delivery.env(target())).toEqual({ A: 'first-value-1' })
    expect(fs.readFileSync(path.join(worktree, '.env.local'), 'utf-8')).toBe('X=1\n')
    store.setValue('p1', 'A', 'second-value-2')
    store.delete('p1', 'env-local')
    delivery.changed('p1')
    expect(await delivery.env(target())).toEqual({ A: 'second-value-2' })
    expect(fs.existsSync(path.join(worktree, '.env.local'))).toBe(false)
  })

  it('holds a Confirm each use secret back until the user allows it for the task', async () => {
    const { store, delivery, asked, answerWith } = setup()
    store.setValue('p1', 'OPEN', 'open-value-123')
    store.setValue('p1', 'GUARDED', 'guarded-value-123', { confirm: true })
    let allow: (outcome: 'allowed') => void = () => {}
    answerWith(() => new Promise(resolve => { allow = resolve }))
    expect(await delivery.env(target())).toEqual({ OPEN: 'open-value-123' })
    // A second process of the task doesn't ask again while the prompt is open.
    await delivery.env({ ...target(), promptTabId: 'tab2' })
    expect(asked).toEqual([{ taskId: 't1', name: 'GUARDED', tab: 'tab1' }])
    allow('allowed')
    await vi.waitFor(() => expect(delivery.envNow('t1')).toEqual({ OPEN: 'open-value-123', GUARDED: 'guarded-value-123' }))
    // Kept for the task's life, also by a host that restarted.
    const restarted = setup()
    expect(await restarted.delivery.env(target())).toMatchObject({ GUARDED: 'guarded-value-123' })
    expect(restarted.asked).toEqual([])
    // Another task asks for itself.
    await delivery.env({ ...target(), taskId: 't2' })
    expect(asked.map(a => a.taskId)).toEqual(['t1', 't2'])
  })

  it('remembers a denial, and asks nobody without a tab to ask on', async () => {
    const { store, delivery, asked, answerWith } = setup()
    store.setValue('p1', 'GUARDED', 'guarded-value-123', { confirm: true })
    answerWith(async () => 'declined')
    expect(await delivery.env(target())).toEqual({})
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 20))
    delivery.changed('p1')
    expect(await delivery.env(target())).toEqual({})
    expect(asked).toHaveLength(1)

    const { taskId: _t, promptTabId: _p, ...rest } = target()
    expect(await delivery.env({ ...rest, taskId: streamDeliveryId('s1') })).toEqual({})
    expect(asked).toHaveLength(1)
  })

  it('takes a gone task\'s secrets away and never gives them again', async () => {
    const { store, delivery } = setup()
    store.setFile('p1', 'aws-credentials', '~/.aws/credentials', '[default]\n')
    await delivery.env(target())
    const taskDir = path.join(configDir, 'task-secrets', 't1')
    expect(fs.existsSync(taskDir)).toBe(true)
    delivery.forget('t1')
    expect(fs.existsSync(taskDir)).toBe(false)
    expect(await delivery.env(target())).toEqual({})
    expect(fs.existsSync(taskDir)).toBe(false)
  })

  it('gives a task moved to another project that project\'s secrets, and asks again for a guarded one', async () => {
    const { store, delivery, asked, answerWith } = setup()
    store.setValue('p1', 'OLD', 'old-value-123')
    store.setValue('p1', 'KEY', 'guarded-one-123', { confirm: true })
    store.setValue('p2', 'KEY', 'guarded-two-123', { confirm: true })
    store.setValue('p2', 'NEW', 'new-value-123')
    await delivery.env(target())
    answerWith(async () => 'timeout')
    delivery.decide('t1', 'KEY', true)
    await vi.waitFor(() => expect(delivery.envNow('t1')).toEqual({ OLD: 'old-value-123', KEY: 'guarded-one-123' }))
    const before = asked.length
    delivery.movedProject('t1')
    expect(delivery.envNow('t1')).toEqual({})
    // The approval was for the old project's KEY, not the one of the same name here.
    expect(await delivery.env({ ...target(), projectId: 'p2' })).toEqual({ NEW: 'new-value-123' })
    expect(asked.length).toBe(before + 1)
  })

  it('drops a delivery and an approval still under way when the task moves', async () => {
    const { store, delivery, asked, answerWith } = setup()
    store.setValue('p1', 'OLD', 'old-value-123')
    store.setValue('p1', 'KEY', 'guarded-one-123', { confirm: true })
    store.setValue('p2', 'KEY', 'guarded-two-123', { confirm: true })
    store.setValue('p2', 'NEW', 'new-value-123')
    const answers: ((outcome: 'allowed') => void)[] = []
    answerWith(() => new Promise(resolve => { answers.push(resolve) }))
    await delivery.env(target())
    expect(asked).toHaveLength(1)
    delivery.changed('p1')
    const stale = delivery.env(target())
    // Let the old project's delivery get going, then move under it.
    await Promise.resolve()
    await Promise.resolve()
    delivery.movedProject('t1')
    const moved = delivery.env({ ...target(), projectId: 'p2' })
    expect(await stale).toEqual({})
    expect(await moved).toEqual({ NEW: 'new-value-123' })
    expect(asked).toHaveLength(2)
    answers[0]('allowed')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(delivery.envNow('t1')).toEqual({ NEW: 'new-value-123' })
    answers[1]('allowed')
    await vi.waitFor(() => expect(delivery.envNow('t1')).toEqual({ NEW: 'new-value-123', KEY: 'guarded-two-123' }))
  })

  it('cleans up and still delivers for the new project when the old delivery fails after the move', async () => {
    let fail: (() => void) | null = null
    let started: () => void = () => {}
    const running = new Promise<void>(resolve => { started = resolve })
    const real = new LocalGitRunner()
    const git = {
      run: (...args: Parameters<LocalGitRunner['run']>) => {
        if (fail) return real.run(...args)
        return new Promise<never>((_resolve, reject) => { fail = () => reject(new Error('disk')); started() })
      }
    } as unknown as TaskDeliveryDeps['git']
    const { store, delivery } = setup({ git })
    store.setFile('p1', 'aws-credentials', '~/.aws/credentials', '[default]\n')
    store.setFile('p1', 'env-local', '.env.local', 'X=1\n')
    store.setValue('p2', 'NEW', 'new-value-123')
    const stale = delivery.env(target()).catch(() => 'failed')
    await running
    delivery.movedProject('t1')
    const moved = delivery.env({ ...target(), projectId: 'p2' })
    fail!()
    await stale
    expect(await moved).toEqual({ NEW: 'new-value-123' })
    expect(fs.existsSync(path.join(configDir, 'task-secrets', 't1', 'home', 'aws', 'credentials'))).toBe(false)
  })

  it('sweeps what tasks that are gone left behind', async () => {
    const { store, delivery } = setup()
    store.setFile('p1', 'aws-credentials', '~/.aws/credentials', '[default]\n')
    await delivery.env(target())
    await delivery.env({ ...target(), taskId: 't2' })
    expect(delivery.sweep(['t2'])).toEqual(['t1'])
    expect(fs.readdirSync(path.join(configDir, 'task-secrets'))).toEqual(['t2'])
  })

  it('names a stream\'s own runs safely and finds vanished ids', () => {
    expect(streamDeliveryId('abc-1')).toBe('stream-abc-1')
    expect(streamDeliveryId('a/b c')).toBe('stream-a_b_c')
    expect(vanishedDeliveryIds(new Set(['a', 'b', 'c']), new Set(['b']))).toEqual(['a', 'c'])
  })
})

type Handler = (ctx: IpcContext, ...args: unknown[]) => unknown

describe('HostServices project secrets', () => {
  const ctx: IpcContext = { clientId: 'win:1', isFocused: () => true }

  function host() {
    const handlers = new Map<string, Handler>()
    const registrar: IpcRegistrar = {
      handle: (channel, _schema, handler) => { handlers.set(channel, handler as unknown as Handler) },
      on: () => {},
      onSync: () => {}
    }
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
    services.registerIpcHandlers(registrar)
    services.commitProjects({
      ...services.getProjectsData(),
      projects: [
        fixtureProject({ id: 'p1', name: 'P', directory: worktree, tasks: [{ id: 't1', tabs: { left: [{ id: 'tab1', type: 'terminal', title: 'T' }] } }] }),
        fixtureProject({ id: 'ssh', name: 'S', directory: '/srv', ssh: { host: 'h', port: 22, username: 'u', remoteDir: '/srv' }, tasks: [{ id: 't9', tabs: { left: [{ id: 'tab9', type: 'terminal', title: 'T' }] } }] })
      ]
    })
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args)
    return { services, call }
  }

  it('saves through the channels and gives the task its secrets with the hook env', async () => {
    const { services, call } = host()
    expect(await call('project-secrets-list', 'p1')).toEqual({ secrets: [], canSave: true, settings: { deliver: true, confirmNew: false } })
    expect(await call('project-secrets-set-value', 'p1', 'API_KEY', 'sk-live-123456789')).toMatchObject({ ok: true, secret: { name: 'API_KEY', kind: 'value' } })
    expect(await call('project-secrets-set-value', 'p1', 'lower', 'sk-live-123456789')).toMatchObject({ ok: false })
    const file = Buffer.from('[default]\n').toString('base64')
    expect(await call('project-secrets-set-file', 'p1', 'kube-config', '~/.kube/config', file, { confirm: false })).toMatchObject({ ok: true })
    const env = await services.taskEnv('tab1')
    expect(env.API_KEY).toBe('sk-live-123456789')
    expect(env.KUBECONFIG).toContain(path.join('task-secrets', 't1', 'home', 'kube', 'config'))
    // An SSH project's tasks run elsewhere: nothing here, and no channel saves for it.
    expect(await services.taskEnv('tab9')).toEqual({})
    expect(await call('project-secrets-set-value', 'ssh', 'API_KEY', 'x')).toMatchObject({ ok: false })
    expect(await call('project-secrets-list', 'ssh')).toMatchObject({ secrets: [] })

    expect(await call('project-secrets-set-confirm', 'p1', 'API_KEY', true)).toEqual({ ok: true })
    expect(await call('project-secrets-delete', 'p1', 'kube-config')).toEqual({ ok: true })
    expect(await call('project-secrets-delete', 'p1', 'kube-config')).toMatchObject({ ok: false })
    expect(await call('project-secrets-settings-set', 'local', { confirmNew: true })).toEqual({ deliver: true, confirmNew: true })
    expect(await call('project-secrets-settings-get', 'local')).toEqual({ deliver: true, confirmNew: true })
    // The task leaving the data, however it went, takes its private dir with it.
    const taskDir = path.join(configDir, 'task-secrets', 't1')
    expect(fs.existsSync(taskDir)).toBe(true)
    const data = services.getProjectsData()
    services.commitProjects({ ...data, projects: data.projects.filter(p => p.id !== 'p1') })
    expect(fs.existsSync(taskDir)).toBe(false)
    // The project's secrets go with it too.
    expect(await call('project-secrets-list', 'p1')).toMatchObject({ secrets: [] })
    expect(new ProjectSecretStore(configDir, new KeyFileProvider(path.join(dir, 'keys', 'secrets.key'))).projectIds()).toEqual([])
  })
})
