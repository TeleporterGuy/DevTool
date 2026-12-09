import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import net from 'net'
import { answerForwardedTool, handleExternalMcpMessage, externalTools, type ExternalMcpDeps, type ExternalMcpServers, type ExternalStartInput } from '../src/main/external-mcp'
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
      // As the host does: the mode the call came with.
      const autopilot = input.autopilot && input.mode === 'auto'
      return { ok: true, taskId: 'new', queued: false, ownWorktree: true, autopilot, mode: input.mode }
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
    expect(started).toEqual([{ projectId: 'p2', prompt: 'Fix the build', agent: 'claude', autopilot: true, review: false, mode: 'auto' }])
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

// ---- a desktop's servers ---------------------------------------------------------------

function serverData(): ProjectsData {
  const api = fixtureProject({ id: 'sp1', name: 'Api', directory: '/srv/api', tasks: [{ id: 'st1', name: 'Server task', tabs: { left: [chatTab('st1-tab')] } }] })
  return { projects: [api] } as unknown as ProjectsData
}

/** A desktop (mode `acceptEdits`) with server `s1` (new, online) and `s2` (online, an older DevTool). */
function withServers(options: { s1Online?: boolean } = {}) {
  const desktop = fakeDeps(data(), 'acceptEdits')
  const server = fakeDeps(serverData(), 'auto')
  const calls: { serverId: string; tool: string; mode: string }[] = []
  const old = fixtureProject({ id: 'op1', name: 'Old', directory: '/srv/old', tasks: [{ id: 'ot1', name: 'Old task', tabs: { left: [chatTab('ot1-tab')] } }] })
  const foreign = [
    ...server.deps.peek().projects.map(p => ({ ...p, host: 's1' })),
    { ...old, host: 's2' }
  ]
  const hostOf = (pick: (p: (typeof foreign)[number]) => boolean) => foreign.find(pick)?.host
  const s1Online = options.s1Online ?? true
  const servers: ExternalMcpServers = {
    list: () => [
      { id: 's1', name: 'Box', online: s1Online, reachable: s1Online },
      { id: 's2', name: 'Attic', online: true, reachable: false }
    ],
    projects: () => foreign,
    hostOfProject: (projectId) => hostOf(p => p.id === projectId),
    hostOfTask: (taskId) => hostOf(p => p.streams.some(s => s.tasks.some(t => t.id === taskId))),
    call: async (serverId, tool, args, mode) => {
      calls.push({ serverId, tool, mode })
      if (serverId !== 's1') throw new Error('No handler')
      // Over the link: plain JSON both ways.
      return JSON.parse(JSON.stringify(await answerForwardedTool(tool, JSON.parse(JSON.stringify(args)), mode, server.deps)))
    }
  }
  desktop.deps.servers = () => servers
  return { desktop, server, calls }
}

describe('external MCP tools on a desktop with servers', () => {
  it('list_projects adds every server\'s projects, saying which server and whether tasks can start', async () => {
    const { desktop } = withServers()
    const { json } = await call(desktop.deps, 'list_projects')
    expect(json.projects.map((p: { projectId: string }) => p.projectId)).toEqual(['p1', 'p2', 'p3', 'sp1', 'op1'])
    expect(json.projects[0]).toMatchObject({ projectId: 'p1', canStartTasks: true, onThisMachine: true })
    expect(json.projects[0].server).toBeUndefined()
    expect(json.projects[2]).toMatchObject({ projectId: 'p3', canStartTasks: false })
    expect(json.projects[3]).toMatchObject({ projectId: 'sp1', server: 'Box', folder: '/srv/api', onThisMachine: false, canStartTasks: true, openTasks: 1 })
    expect(json.projects[4]).toMatchObject({ projectId: 'op1', server: 'Attic', canStartTasks: false, openTasks: 1 })
    expect(json.projects[4].note).toMatch(/older DevTool/)
  })

  it('lists an offline server\'s projects from the last copy', async () => {
    const { desktop, calls } = withServers({ s1Online: false })
    const { json } = await call(desktop.deps, 'list_projects')
    expect(json.projects.find((p: { projectId: string }) => p.projectId === 'sp1')).toMatchObject({ server: 'Box', canStartTasks: false, note: 'Its server is offline.' })
    expect(calls).toEqual([])
    expect((await call(desktop.deps, 'get_task', { taskId: 'st1' })).text).toMatch(/Box, which is offline/)
  })

  it('list_tasks covers the servers\' tasks, with their states there', async () => {
    const { desktop, server } = withServers()
    server.set('st1-tab', 'working')
    const all = await call(desktop.deps, 'list_tasks')
    expect(all.json.tasks.map((t: { taskId: string }) => t.taskId)).toEqual(['t1', 'judge', 't2', 'st1'])
    expect(all.json.tasks[3]).toMatchObject({ taskId: 'st1', project: 'Api', server: 'Box', state: 'working' })
    expect(all.json.note).toMatch(/Attic/)
    const one = await call(desktop.deps, 'list_tasks', { projectId: 'sp1' })
    expect(one.json.tasks).toEqual([expect.objectContaining({ taskId: 'st1', server: 'Box' })])
    expect((await call(desktop.deps, 'list_tasks', { projectId: 'op1' })).text).toMatch(/older DevTool/)
  })

  it('start_task starts it on the project\'s server, in this desktop\'s mode', async () => {
    const { desktop, server, calls } = withServers()
    const { json } = await call(desktop.deps, 'start_task', { projectId: 'sp1', prompt: 'Fix the API' })
    expect(server.started).toEqual([expect.objectContaining({ projectId: 'sp1', prompt: 'Fix the API', mode: 'acceptEdits' })])
    expect(desktop.started).toEqual([])
    expect(json).toMatchObject({ taskId: 'new', project: 'Api', server: 'Box', autopilot: false })
    expect(calls.at(-1)).toEqual({ serverId: 's1', tool: 'start_task', mode: 'acceptEdits' })
  })

  it('get_task and send_to_task reach a server\'s task, and a closed one it alone knows', async () => {
    const { desktop, server } = withServers()
    const archive = { ...emptyArchive(), tasks: [{ task: fixtureTask({ id: 'gone', name: 'Gone', tabs: { left: [chatTab('gone-tab')] } }), streamId: 'main-sp1', streamName: 'main', dir: '/srv/api', closedAt: 1 }] } as unknown as ProjectArchive
    server.deps.archive = (projectId) => (projectId === 'sp1' ? archive : emptyArchive())
    expect((await call(desktop.deps, 'get_task', { taskId: 'st1' })).json).toMatchObject({ taskId: 'st1', server: 'Box', lastReply: 'Done: shipped it.' })
    expect((await call(desktop.deps, 'get_task', { taskId: 'gone' })).json).toMatchObject({ taskId: 'gone', state: 'done', server: 'Box' })
    expect((await call(desktop.deps, 'send_to_task', { taskId: 'st1', message: 'Use Go' })).json).toMatchObject({ sent: true, server: 'Box' })
    expect(server.sent).toEqual([{ taskId: 'st1', text: 'Use Go' }])
    expect(desktop.sent).toEqual([])
    expect((await call(desktop.deps, 'get_task', { taskId: 'nope' })).isError).toBe(true)
  })

  it('wait_for_tasks waits on tasks here and on a server together', async () => {
    const { desktop, server } = withServers()
    desktop.set('t1-tab', 'working')
    server.set('st1-tab', 'working')
    const any = call(desktop.deps, 'wait_for_tasks', { taskIds: ['t1', 'st1'], until: 'any', timeoutSeconds: 5 })
    setTimeout(() => server.set('st1-tab', null), 20)
    const first = (await any).json
    expect(first.timedOut).toBe(false)
    expect(first.tasks).toEqual([
      expect.objectContaining({ taskId: 't1', state: 'working' }),
      expect.objectContaining({ taskId: 'st1', state: 'idle', server: 'Box', lastReply: 'Done: shipped it.' })
    ])
    server.set('st1-tab', 'working')
    const all = call(desktop.deps, 'wait_for_tasks', { taskIds: ['st1', 't1'], timeoutSeconds: 5 })
    setTimeout(() => server.set('st1-tab', null), 20)
    setTimeout(() => desktop.set('t1-tab', null), 60)
    const both = (await all).json
    expect(both.timedOut).toBe(false)
    expect(both.tasks.map((t: { taskId: string; state: string }) => [t.taskId, t.state])).toEqual([['st1', 'idle'], ['t1', 'idle']])
    const short = (await call(desktop.deps, 'wait_for_tasks', { taskIds: ['t1', 'st1'], timeoutSeconds: 0.05 }))
    expect(short.json.timedOut).toBe(false)
    server.set('st1-tab', 'working')
    expect((await call(desktop.deps, 'wait_for_tasks', { taskIds: ['t1', 'st1'], timeoutSeconds: 0.05 })).json.timedOut).toBe(true)
  })

  it('a server answers only the tools there are, on its own projects', async () => {
    const { server } = withServers()
    expect(await answerForwardedTool('nope', {}, 'auto', server.deps)).toEqual({ ok: false, error: 'Unknown tool: nope' })
    expect(await answerForwardedTool('get_task', { taskId: 't1' }, 'auto', server.deps)).toMatchObject({ ok: false })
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
