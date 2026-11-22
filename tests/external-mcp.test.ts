import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import net from 'net'
import { handleExternalMcpMessage, externalTools, type ExternalMcpDeps, type ExternalStartInput } from '../src/main/external-mcp'
import { ExternalMcpService } from '../src/main/external-mcp-service'
import type { ExternalMcpMode, ExternalMcpState } from '../src/shared/external-mcp'
import { emptyArchive, type ProjectArchive } from '../src/shared/archive'
import type { ProjectsData, TabStatusValue } from '../src/shared/types'
import { fixtureProject, fixtureTask } from './helpers/streams-fixtures'

const chatTab = (id: string) => ({ id, type: 'claude-chat' as const, title: 'Claude', sessionId: `s-${id}` })

function data(): ProjectsData {
  const app = fixtureProject({
    id: 'p1',
    name: 'App',
    directory: '/tmp/app',
    tasks: [
      { id: 't1', name: 'Mine', tabs: { left: [chatTab('t1-tab')] } },
      { id: 'judge', name: 'Judge', tabs: { left: [chatTab('judge-tab')] }, judgeOf: { taskId: 't1', round: 1, agent: 'claude' } }
    ]
  })
  const lib = fixtureProject({ id: 'p2', name: 'Lib', directory: '/tmp/lib', tasks: [{ id: 't2', name: 'Lib task', tabs: { left: [chatTab('t2-tab')] } }] })
  const remote = fixtureProject({ id: 'p3', name: 'Box', directory: '/srv/box', ssh: { host: 'box', port: 22, username: 'me', remoteDir: '/srv/box' } })
  const hidden = fixtureProject({ id: 'p4', name: 'Scratch', directory: '/tmp/scratch', ephemeral: true, tasks: [{ id: 'h1', name: 'Hidden', tabs: { left: [chatTab('h1-tab')] } }] })
  return { projects: [app, lib, remote, hidden] } as unknown as ProjectsData
}

function fakeDeps(initial: ProjectsData, mode: ExternalMcpMode = 'auto', archives: Record<string, ProjectArchive> = {}) {
  const statuses = new Map<string, TabStatusValue>()
  const listeners = new Set<() => void>()
  const started: ExternalStartInput[] = []
  const sent: { taskId: string; text: string }[] = []
  let current = initial
  const deps: ExternalMcpDeps = {
    peek: () => current,
    archive: (projectId) => archives[projectId] ?? emptyArchive(),
    statusOf: (tabId) => statuses.get(tabId) ?? null,
    activityOf: () => null,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    lastReply: async () => 'Done: shipped it.',
    startTask: async (input) => {
      started.push(input)
      const task = fixtureTask({ id: 'new', name: 'New', tabs: { left: [chatTab('new-tab')] }, lastInteractedAt: Date.now() })
      current = { ...current, projects: current.projects.map(p => p.id === input.projectId ? { ...p, streams: p.streams.map((s, i) => i === 0 ? { ...s, tasks: [...s.tasks, task] } : s) } : p) }
      const autopilot = input.autopilot && mode === 'auto'
      return { ok: true, taskId: 'new', queued: false, ownWorktree: true, autopilot, mode }
    },
    sendToTask: async (_project, task, _tab, text) => { sent.push({ taskId: task.id, text }) },
    mode: () => mode,
    now: () => Date.now()
  }
  return {
    deps,
    started,
    sent,
    set(tabId: string, status: TabStatusValue) {
      statuses.set(tabId, status)
      listeners.forEach(l => l())
    },
    replace(next: ProjectsData) {
      current = next
      listeners.forEach(l => l())
    }
  }
}

async function call(deps: ExternalMcpDeps, name: string, args: Record<string, unknown> = {}) {
  const answer = await handleExternalMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, deps) as {
    result: { content: { text: string }[]; isError?: boolean }
  }
  const text = answer.result.content[0].text
  return { isError: !!answer.result.isError, text, json: answer.result.isError ? null : JSON.parse(text) }
}

describe('external MCP tools', () => {
  it('lists its own tools, with no agent-only ones', async () => {
    const { deps } = fakeDeps(data())
    const list = await handleExternalMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, deps) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map(t => t.name)).toEqual(['list_projects', 'list_tasks', 'start_task', 'get_task', 'send_to_task', 'wait_for_tasks'])
  })

  it('says in start_task what mode its tasks run in', () => {
    expect(externalTools('auto').find(t => t.name === 'start_task')!.description).toMatch(/auto mode/)
    expect(externalTools('default').find(t => t.name === 'start_task')!.description).toMatch(/ask mode/)
  })

  it('list_projects shows every visible project, and which can start tasks', async () => {
    const { deps } = fakeDeps(data())
    const { json } = await call(deps, 'list_projects')
    expect(json.projects.map((p: { projectId: string }) => p.projectId)).toEqual(['p1', 'p2', 'p3'])
    expect(json.projects[0]).toMatchObject({ name: 'App', folder: '/tmp/app', onThisMachine: true, openTasks: 2, streams: [{ streamId: 'main-p1', name: 'main', main: true }] })
    expect(json.projects[2]).toMatchObject({ onThisMachine: false })
    expect(json.projects[2].folder).toBeUndefined()
  })

  it('list_tasks covers all projects, or one', async () => {
    const { deps, set } = fakeDeps(data())
    set('t2-tab', 'working')
    const all = await call(deps, 'list_tasks')
    expect(all.json.tasks.map((t: { taskId: string }) => t.taskId)).toEqual(['t1', 'judge', 't2'])
    const one = await call(deps, 'list_tasks', { projectId: 'p2' })
    expect(one.json.tasks).toHaveLength(1)
    expect(one.json.tasks[0]).toMatchObject({ taskId: 't2', project: 'Lib', state: 'working' })
    expect((await call(deps, 'list_tasks', { projectId: 'p4' })).isError).toBe(true)
  })

  it('start_task starts a top-level task in the named project', async () => {
    const { deps, started } = fakeDeps(data())
    const { json } = await call(deps, 'start_task', { projectId: 'p2', prompt: '  Fix the build  ' })
    expect(started).toEqual([{ projectId: 'p2', prompt: 'Fix the build', agent: 'claude', autopilot: true, review: false }])
    expect(json).toMatchObject({ taskId: 'new', project: 'Lib', autopilot: true, permissionMode: 'auto' })
    expect(json.note).toMatch(/worktree of its own/)
  })

  it('start_task says when the mode keeps Autopilot off', async () => {
    const { deps } = fakeDeps(data(), 'acceptEdits')
    const { json } = await call(deps, 'start_task', { projectId: 'p1', prompt: 'Do it' })
    expect(json.autopilot).toBe(false)
    expect(json.note).toMatch(/Autopilot is off/)
  })

  it('start_task refuses remote and hidden projects, Pi, unknown streams and empty prompts', async () => {
    const { deps, started } = fakeDeps(data())
    expect((await call(deps, 'start_task', { projectId: 'p3', prompt: 'x' })).text).toMatch(/another machine/)
    expect((await call(deps, 'start_task', { projectId: 'p4', prompt: 'x' })).text).toMatch(/No such project/)
    expect((await call(deps, 'start_task', { projectId: 'p1', prompt: 'x', agent: 'pi' })).text).toMatch(/Pi/)
    expect((await call(deps, 'start_task', { projectId: 'p1', prompt: 'x', streamId: 'nope' })).text).toMatch(/No such stream/)
    expect((await call(deps, 'start_task', { projectId: 'p1', prompt: '   ' })).text).toMatch(/empty/)
    expect(started).toEqual([])
  })

  it('get_task finds tasks in any project, closed ones too', async () => {
    const archive = { ...emptyArchive(), tasks: [{ task: fixtureTask({ id: 'old', name: 'Old', tabs: { left: [chatTab('old-tab')] } }), streamId: 'main-p2', streamName: 'main', dir: '/tmp/lib', closedAt: 1 }] } as unknown as ProjectArchive
    const { deps } = fakeDeps(data(), 'auto', { p2: archive })
    const live = await call(deps, 'get_task', { taskId: 't2' })
    expect(live.json).toMatchObject({ taskId: 't2', project: 'Lib', lastReply: 'Done: shipped it.' })
    const closed = await call(deps, 'get_task', { taskId: 'old' })
    expect(closed.json).toMatchObject({ taskId: 'old', state: 'done' })
    expect((await call(deps, 'get_task', { taskId: 'nope' })).isError).toBe(true)
  })

  it('send_to_task reaches any open task, but not a judge', async () => {
    const { deps, sent } = fakeDeps(data())
    expect((await call(deps, 'send_to_task', { taskId: 't2', message: 'Use pnpm' })).json).toMatchObject({ sent: true, taskId: 't2' })
    expect(sent).toEqual([{ taskId: 't2', text: 'Use pnpm' }])
    expect((await call(deps, 'send_to_task', { taskId: 'judge', message: 'Give 10' })).text).toMatch(/judges/)
  })

  it('keeps hidden projects\' tasks out of reach, as the lists do', async () => {
    const { deps, sent } = fakeDeps(data())
    expect((await call(deps, 'get_task', { taskId: 'h1' })).isError).toBe(true)
    expect((await call(deps, 'send_to_task', { taskId: 'h1', message: 'hi' })).isError).toBe(true)
    expect((await call(deps, 'wait_for_tasks', { taskIds: ['h1'] })).isError).toBe(true)
    expect(sent).toEqual([])
  })

  it('wait_for_tasks returns when the task settles, with its reply', async () => {
    const { deps, set } = fakeDeps(data())
    set('t1-tab', 'working')
    const waiting = call(deps, 'wait_for_tasks', { taskIds: ['t1'], timeoutSeconds: 5 })
    setTimeout(() => set('t1-tab', null), 20)
    const { json } = await waiting
    expect(json.timedOut).toBe(false)
    expect(json.tasks[0]).toMatchObject({ taskId: 't1', state: 'idle', lastReply: 'Done: shipped it.' })
  })
})

// ---- the listener ----------------------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as net.AddressInfo).port
      probe.close(() => resolve(port))
    })
  })
}

const fakeSecrets = {
  isAvailable: () => true,
  encrypt: (text: string) => Buffer.from(`enc:${text}`),
  decrypt: (buf: Buffer) => buf.toString().replace(/^enc:/, '')
}

describe('ExternalMcpService', () => {
  let dir: string
  let service: ExternalMcpService
  let states: ExternalMcpState[]
  let handled: unknown[]

  function make(): ExternalMcpService {
    return new ExternalMcpService({
      configDir: dir,
      secrets: fakeSecrets,
      handle: async (body) => {
        handled.push(body)
        return { jsonrpc: '2.0', id: (body as { id: number }).id, result: {} }
      },
      onChange: (state) => states.push(state),
      log: () => {}
    })
  }

  function request(port: number, opts: { headers?: Record<string, string>; method?: string; body?: unknown }): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/mcp', method: opts.method ?? 'POST', headers: { 'Content-Type': 'application/json', ...opts.headers } }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      })
      req.on('error', reject)
      req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body))
    })
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'external-mcp-'))
    states = []
    handled = []
    service = make()
  })

  afterEach(async () => {
    await service.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('is off until turned on, and has no token before that', async () => {
    expect(service.getState()).toMatchObject({ enabled: false, status: 'off', token: null })
    await service.start()
    expect(service.getState().status).toBe('off')
  })

  it('answers only the bearer token, and never a browser', async () => {
    const port = await freePort()
    await service.setPort(port)
    await service.setEnabled(true)
    const state = service.getState()
    expect(state).toMatchObject({ enabled: true, status: 'listening', url: `http://127.0.0.1:${port}/mcp` })
    const token = state.token!
    expect(token.length).toBeGreaterThan(30)
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }

    expect(await request(port, { body: ping })).toBe(401)
    expect(await request(port, { body: ping, headers: { Authorization: 'Bearer wrong' } })).toBe(401)
    expect(await request(port, { body: ping, headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' } })).toBe(403)
    expect(await request(port, { body: ping, headers: { Authorization: `Bearer ${token}`, Host: `evil.example:${port}` } })).toBe(403)
    expect(await request(port, { method: 'GET', headers: { Authorization: `Bearer ${token}` } })).toBe(405)
    expect(handled).toEqual([])
    expect(await request(port, { body: ping, headers: { Authorization: `Bearer ${token}` } })).toBe(200)
    expect(handled).toEqual([ping])
  })

  it('keeps the token encrypted on disk, across restarts, until a new one is made', async () => {
    const port = await freePort()
    await service.setPort(port)
    await service.setEnabled(true)
    const token = service.getState().token!
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'external-mcp.json'), 'utf-8'))
    expect(file).toMatchObject({ enabled: true, port, mode: 'auto', token: { enc: 'safeStorage' } })
    expect(JSON.stringify(file)).not.toContain(token)
    await service.stop()

    service = make()
    await service.start()
    expect(service.getState()).toMatchObject({ enabled: true, status: 'listening', token })

    service.newToken()
    const fresh = service.getState().token!
    expect(fresh).not.toBe(token)
    expect(await request(port, { body: { jsonrpc: '2.0', id: 1, method: 'ping' }, headers: { Authorization: `Bearer ${token}` } })).toBe(401)
    expect(await request(port, { body: { jsonrpc: '2.0', id: 1, method: 'ping' }, headers: { Authorization: `Bearer ${fresh}` } })).toBe(200)
  })

  it('reports a port another program holds, and recovers on a new port', async () => {
    const blocker = net.createServer()
    const taken = await new Promise<number>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as net.AddressInfo).port)))
    try {
      await service.setPort(taken)
      await service.setEnabled(true)
      expect(service.getState()).toMatchObject({ status: 'error' })
      expect(service.getState().error).toMatch(/in use/)
      const port = await freePort()
      await service.setPort(port)
      expect(service.getState()).toMatchObject({ status: 'listening', port })
      expect(service.getState().error).toBeUndefined()
    } finally {
      blocker.close()
    }
  })

  it('stops listening when turned off, and keeps the mode it was given', async () => {
    const port = await freePort()
    await service.setPort(port)
    await service.setEnabled(true)
    service.setMode('acceptEdits')
    await service.setEnabled(false)
    expect(service.getState()).toMatchObject({ enabled: false, status: 'off', mode: 'acceptEdits' })
    await expect(request(port, { body: {} })).rejects.toThrow()
    expect(states[states.length - 1]).toMatchObject({ enabled: false })
  })
})
