import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyArchive } from '../src/shared/archive'
import type { MoveHostProgress, MoveJob } from '../src/shared/host-move'
import { createMainStream, type Project, type ProjectsData, type TabStatusValue } from '../src/shared/types'
import { HostMoves, type HostMovesDeps } from '../src/main/host-move/host-moves'
import { MoveFreezes, QuiesceRun, workingTasks } from '../src/main/host-move/quiesce'
import { movePackFile, moveStagingDir } from '../src/main/host-move/pack'
import { listLeftovers } from '../src/main/host-move/leftovers'
import { guardMovingProjects, guardMovingTabs, registerHostMoveHandlers } from '../src/main/ipc/host-move'
import { ClientRegistry } from '../src/server/client-registry'
import { ScheduleRunner } from '../src/main/schedule-runner'
import { v } from '../src/main/ipc/validate'
import { expectMode } from './helpers/files'

/** A host's part in a project move (plan 2026-11-26 step 2): quiesce, the freeze, and the host channels. */

const tmpDirs: string[] = []
function tmp(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1'
}
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV }
  for (const name of ['CODEX_HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name]
  return env
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...cleanEnv(), HOME: cwd }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function project(id: string, dir: string, tabs: { id: string; type: string }[] = []): Project {
  const main = createMainStream(id)
  main.tasks = tabs.length > 0
    ? [{ id: `${id}-t1`, name: 'busy task', panes: [{ id: 'pane', activeTabId: tabs[0].id, tabs: tabs.map(t => ({ ...t, title: t.type })) }] } as never]
    : []
  return { id, name: id, directory: dir, streams: [main] }
}

class FakeStatuses {
  readonly statuses = new Map<string, TabStatusValue>()
  private readonly listeners = new Set<() => void>()
  get = (tabId: string): TabStatusValue => this.statuses.get(tabId) ?? null
  set(tabId: string, status: TabStatusValue): void {
    this.statuses.set(tabId, status)
    for (const l of [...this.listeners]) l()
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  get listenerCount(): number {
    return this.listeners.size
  }
}

describe('quiesce', () => {
  it('waits for working tasks, then stops every tab; force stops at once; cancel gives up', async () => {
    const statuses = new FakeStatuses()
    const p = project('p', '/x', [{ id: 'a', type: 'claude-chat' }, { id: 'b', type: 'terminal' }])
    statuses.set('a', 'working')
    expect(workingTasks(p, statuses.get)).toEqual([{ taskId: 'p-t1', name: 'busy task' }])
    const stopTabs = vi.fn(async () => {})
    const waiting: string[][] = []
    const run = new QuiesceRun({
      project: () => p, statusOf: statuses.get, subscribe: statuses.subscribe,
      liveTabs: (ids) => ids.filter(id => id === 'a'), stopTabs,
      onWaiting: (working) => waiting.push(working.map(w => w.name))
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(stopTabs).not.toHaveBeenCalled()
    expect(waiting).toEqual([['busy task']])
    // Attention (a question to the user) is not a turn in progress... but working is.
    statuses.set('a', 'attention')
    expect(await run.promise).toEqual({ stopped: ['a'] })
    expect(stopTabs).toHaveBeenCalledTimes(1)
    expect(statuses.listenerCount).toBe(0)

    statuses.set('a', 'working')
    const forced = new QuiesceRun({ project: () => p, statusOf: statuses.get, subscribe: statuses.subscribe, liveTabs: () => [], stopTabs }, false)
    await new Promise(resolve => setTimeout(resolve, 10))
    forced.force()
    await expect(forced.promise).resolves.toEqual({ stopped: [] })
    expect(stopTabs).toHaveBeenCalledTimes(2)

    const cancelled = new QuiesceRun({ project: () => p, statusOf: statuses.get, subscribe: statuses.subscribe, liveTabs: () => [], stopTabs })
    cancelled.cancel()
    await expect(cancelled.promise).rejects.toThrow(/cancelled/)
    expect(stopTabs).toHaveBeenCalledTimes(2)
  })

  it('keeps the freeze across a restart until it is released', () => {
    const dir = tmp('move-freeze-')
    const a = new MoveFreezes(dir)
    a.freeze('p1', 'm1')
    expect(() => a.freeze('p1', 'm2')).toThrow(/already moving/)
    const b = new MoveFreezes(dir)
    expect(b.moveOf('p1')).toBe('m1')
    expect(b.release('p1', 'other')).toBe(false)
    expect(b.release('p1', 'm1')).toBe(true)
    expect(new MoveFreezes(dir).isFrozen('p1')).toBe(false)
    expect(fs.existsSync(path.join(dir, 'move-frozen.json'))).toBe(false)
  })

  it('a paused project runs no due schedule and keeps it due', async () => {
    const now = Date.now()
    let data: ProjectsData = {
      projects: [{ ...project('p', '/x'), schedules: [{ id: 's', name: 'nightly', prompt: 'go', every: 1, unit: 'day', startAt: now - 1000, nextRunAt: now - 1000 }] } as Project],
      tags: [], projectOrder: [], pinnedItems: []
    }
    const startRun = vi.fn(async () => ({ ok: true as const, taskId: 't' }))
    let paused = true
    const runner = new ScheduleRunner({
      peek: () => data, commit: (next) => { data = next }, subscribe: () => () => {},
      taskState: () => 'idle' as never, blocker: () => null, startRun, closeQuietRun: async () => true,
      paused: () => paused, log: () => {}
    })
    runner.start()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(startRun).not.toHaveBeenCalled()
    expect(data.projects[0].schedules![0].nextRunAt).toBe(now - 1000)
    runner.dispose()
    paused = false
    runner.start()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(startRun).toHaveBeenCalledTimes(1)
    runner.dispose()
  })
})

/** A host with HostMoves on a ClientRegistry, as a server registers its channels. */
function testHost(configDir: string, homeDir: string, initial: Project[], isServer = true) {
  let data: ProjectsData = { projects: initial, tags: [], projectOrder: initial.map(p => p.id), pinnedItems: initial.map(p => ({ type: 'project' as const, projectId: p.id })) }
  const statuses = new FakeStatuses()
  const events: MoveHostProgress[] = []
  const live = new Set<string>()
  let notes: Record<string, unknown> = Object.fromEntries(initial.map(p => [p.id, [{ id: 'n', text: 'note' }]]))
  const deps: HostMovesDeps = {
    configDir, isServer,
    moveHost: () => ({ homeDir, env: cleanEnv() }),
    peek: () => data,
    commit: (next) => { data = next },
    archive: () => emptyArchive(),
    notes: (projectId) => notes[projectId],
    forgetNotes: (projectId) => { const { [projectId]: _gone, ...rest } = notes; notes = rest },
    statusOf: statuses.get,
    subscribeStatus: statuses.subscribe,
    liveTabs: (ids) => ids.filter(id => live.has(id)),
    stopTabs: vi.fn(async (p: Project) => { for (const id of p.streams.flatMap(s => s.tasks.flatMap(t => t.panes.flatMap(x => x.tabs.map(tab => tab.id))))) live.delete(id) }),
    endTabs: vi.fn(async () => {}),
    agentClis: async () => ({ clis: { claude: { found: true }, codex: { found: false }, pi: { found: false }, gemini: { found: false }, vibe: { found: false } }, platform: process.platform, checkedAt: 0 }),
    progress: (event) => events.push(event),
    log: () => {}
  }
  const moves = new HostMoves(deps)
  const registry = new ClientRegistry()
  const ipc = registry.createRegistrar()
  registerHostMoveHandlers(ipc, { moves: () => moves })
  registry.registerClient('link:desk:main', () => {})
  registry.registerClient('link:desk:win:1', () => {})
  const call = (ch: string, ...args: unknown[]) => registry.call('link:desk:main', ch, args)
  return { moves, registry, ipc, call, deps, statuses, events, live, data: () => data, notes: () => notes }
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('host move channels', { timeout: 60_000 }, () => {
  it('scans, quiesces, packs, applies on another host, and finishes the source without deleting its folder', async () => {
    const root = tmp('move-host-')
    const origin = path.join(root, 'origin.git')
    git(root, 'init', '-q', '--bare', '-b', 'main', origin)
    const homeA = path.join(root, 'home-a')
    const dir = path.join(homeA, 'code', 'app')
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    git(root, 'clone', '-q', origin, dir)
    git(dir, 'checkout', '-q', '-b', 'main')
    fs.writeFileSync(path.join(dir, 'README'), 'hello\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'init')
    git(dir, 'push', '-q', '-u', 'origin', 'main')
    fs.writeFileSync(path.join(dir, 'README'), 'hello\nlocal\n')
    fs.writeFileSync(path.join(dir, '.env'), 'X=1\n')

    const source = testHost(path.join(root, 'cfg-a'), homeA, [project('p', dir, [{ id: 'tab-a', type: 'claude-chat' }])])
    const homeB = path.join(root, 'home-b')
    fs.mkdirSync(homeB, { recursive: true })
    const targetHost = testHost(path.join(root, 'cfg-b'), homeB, [])

    // Windows can't call these, and bad arguments are refused.
    await expect(source.registry.call('link:desk:win:1', 'move-scan', [{ projectId: 'p' }])).rejects.toThrow(/orchestrator only/)
    await expect(source.call('move-quiesce', { projectId: 'p', moveId: '../x' })).rejects.toThrow(/move id/)

    const scan = await source.call('move-scan', { projectId: 'p' }) as { git: boolean; cloneRemote: { url: string } | null; defaultTarget: string }
    expect(scan).toMatchObject({ git: true, defaultTarget: '~/code/app' })

    // The target: a free folder, a reachable remote, an unreachable one.
    const probe = await targetHost.call('move-probe', { targetPath: scan.defaultTarget, remoteUrl: scan.cloneRemote!.url }) as Record<string, unknown>
    expect(probe).toMatchObject({ targetDir: path.join(homeB, 'code', 'app'), folderFree: true, folderExists: false, remoteReachable: true, agents: { claude: true, codex: false } })
    expect(typeof probe.freeBytes).toBe('number')
    const bad = await targetHost.call('move-probe', { targetPath: '~/code/app', remoteUrl: path.join(root, 'nope.git') }) as Record<string, unknown>
    expect(bad).toMatchObject({ remoteReachable: false })
    expect(String(bad.remoteError)).not.toBe('')
    fs.mkdirSync(path.join(homeB, 'taken'))
    fs.writeFileSync(path.join(homeB, 'taken', 'f'), '')
    expect(await targetHost.call('move-probe', { targetPath: '~/taken' })).toMatchObject({ folderFree: false, folderExists: true, remoteReachable: null })

    // Packing needs the quiesce first.
    await expect(source.call('move-pack', { moveId: 'm1', projectId: 'p', choices: {} })).rejects.toThrow(/move-quiesce/)
    source.live.add('tab-a')
    source.statuses.set('tab-a', 'working')
    const quiesced = source.call('move-quiesce', { projectId: 'p', moveId: 'm1' })
    await waitFor(() => source.events.some(e => e.phase === 'waiting'), 'waiting')
    expect(source.events.find(e => e.phase === 'waiting')).toMatchObject({ moveId: 'm1', projectId: 'p', working: [{ taskId: 'p-t1', name: 'busy task' }] })
    // Frozen while it waits: nothing new starts, a stopped tab is not started again.
    expect(source.moves.frozenReason('p')).toMatch(/moving/)
    expect(source.moves.tabStartRefusal('tab-a')).toBeNull()
    expect(source.moves.tabStartRefusal('tab-a', true)).toMatch(/moving/)
    source.statuses.set('tab-a', null)
    expect(await quiesced).toEqual({ stopped: ['tab-a'] })
    expect(source.moves.tabStartRefusal('tab-a')).toMatch(/moving/)

    const packed = await source.call('move-pack', { moveId: 'm1', projectId: 'p', choices: {} }) as { bytes: number; sha256: string }
    expect(packed.bytes).toBeGreaterThan(0)
    expectMode(moveStagingDir(path.join(root, 'cfg-a'), 'm1'), 0o700)

    // The bytes travel (here: a copy, as a Local endpoint does).
    expect(await targetHost.call('move-staged-bytes', { moveId: 'm1' })).toEqual({ bytes: 0, complete: false })
    fs.mkdirSync(moveStagingDir(path.join(root, 'cfg-b'), 'm1'), { recursive: true })
    fs.copyFileSync(movePackFile(path.join(root, 'cfg-a'), 'm1'), movePackFile(path.join(root, 'cfg-b'), 'm1'))
    expect(await targetHost.call('move-staged-bytes', { moveId: 'm1' })).toEqual({ bytes: packed.bytes, complete: true })

    // Apply answers at once and runs in the background.
    await targetHost.call('move-apply', { moveId: 'm1', targetDir: '~/code/app' })
    await waitFor(async () => (await targetHost.call('move-status', { moveId: 'm1' }) as MoveJob | null)?.state === 'ready', 'ready')
    const job = await targetHost.call('move-status', { moveId: 'm1' }) as MoveJob
    const dirB = path.join(homeB, 'code', 'app')
    expect(job.result?.project.directory).toBe(dirB)
    expect(fs.readFileSync(path.join(dirB, 'README'), 'utf8')).toBe('hello\nlocal\n')
    expect(fs.readFileSync(path.join(dirB, '.env'), 'utf8')).toBe('X=1\n')
    expect(targetHost.events.some(e => e.phase === 'applying')).toBe(true)
    expect(targetHost.events.at(-1)).toMatchObject({ moveId: 'm1', phase: 'ready' })
    // The same folder again is fine (idempotent); another one is not.
    await expect(targetHost.call('move-apply', { moveId: 'm1', targetDir: '~/elsewhere' })).rejects.toThrow(/already going/)

    // The source forgets the project but keeps its folder.
    const finished = await source.call('move-finish-source', { moveId: 'm1', projectId: 'p', movedTo: 'server Lab' }) as { leftover: { id: string; dir: string; movedTo: string } }
    expect(finished.leftover).toMatchObject({ dir, movedTo: 'server Lab' })
    expect(fs.readFileSync(path.join(dir, 'README'), 'utf8')).toBe('hello\nlocal\n')
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true)
    expect(source.data().projects).toEqual([])
    expect(source.data().projectOrder).toEqual([])
    expect(source.data().pinnedItems).toEqual([])
    expect(source.notes()).toEqual({})
    expect(source.deps.endTabs).toHaveBeenCalledTimes(1)
    expect(source.moves.frozenReason('p')).toBeNull()
    expect(fs.existsSync(moveStagingDir(path.join(root, 'cfg-a'), 'm1'))).toBe(false)
    expect(listLeftovers(path.join(root, 'cfg-a'))).toHaveLength(1)
    expect(await source.call('move-leftovers')).toEqual([expect.objectContaining({ id: finished.leftover.id, projectId: 'p' })])
    // Again: the same answer, nothing more removed.
    expect(await source.call('move-finish-source', { moveId: 'm1', projectId: 'p' })).toEqual({ leftover: expect.objectContaining({ id: finished.leftover.id }) })

    // The target's staging goes on cleanup; the old folder on Delete old folder.
    await targetHost.call('move-cleanup', { moveId: 'm1' })
    expect(fs.existsSync(moveStagingDir(path.join(root, 'cfg-b'), 'm1'))).toBe(false)
    await source.call('move-leftover-delete', { id: finished.leftover.id })
    expect(fs.existsSync(dir)).toBe(false)
    expect(await source.call('move-leftovers')).toEqual([])
  })

  it('a desktop source keeps the project\'s notes; release unfreezes and drops the staging', async () => {
    const root = tmp('move-host-')
    const dir = path.join(root, 'plain')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a')
    const host = testHost(path.join(root, 'cfg'), root, [project('p', dir), project('q', dir + '-q')], false)
    await host.call('move-quiesce', { projectId: 'p', moveId: 'm2', force: true })
    await expect(host.call('move-quiesce', { projectId: 'p', moveId: 'm3' })).rejects.toThrow(/already moving/)
    await host.call('move-pack', { moveId: 'm2', projectId: 'p', choices: {} })
    expect(await host.call('move-release', { projectId: 'p', moveId: 'm2' })).toEqual({ released: true })
    expect(host.moves.frozenReason('p')).toBeNull()
    expect(fs.existsSync(moveStagingDir(path.join(root, 'cfg'), 'm2'))).toBe(false)
    expect(host.data().projects.map(p => p.id)).toEqual(['p', 'q'])

    await host.call('move-quiesce', { projectId: 'p', moveId: 'm4', force: true })
    await host.call('move-finish-source', { moveId: 'm4', projectId: 'p', movedTo: 'x' })
    expect(fs.existsSync(path.join(dir, 'a.txt'))).toBe(true)
    expect(host.data().projects.map(p => p.id)).toEqual(['q'])
    expect(Object.keys(host.notes())).toEqual(['p', 'q'])
    // A leftover a project still uses stays.
    const other = testHost(path.join(root, 'cfg2'), root, [project('r', dir)], false)
    other.moves.freezes.freeze('r', 'm5')
    const { leftover } = await other.moves.finishSource('m5', 'r', 'x')
    other.deps.commit({ ...other.data(), projects: [project('s', dir)] })
    await expect(other.call('move-leftover-delete', { id: leftover!.id })).rejects.toThrow(/used by a project/)
    expect(fs.existsSync(dir)).toBe(true)
  })

  it('refuses to start or prompt a moving project\'s tabs through the guarded channels', async () => {
    const root = tmp('move-guard-')
    const host = testHost(path.join(root, 'cfg'), root, [project('p', root, [{ id: 'tab-1', type: 'terminal' }])])
    const guarded = guardMovingTabs(host.ipc, (tabId, always) => host.moves.tabStartRefusal(tabId, always))
    guarded.handle('pty-spawn', [v.string()], (_ctx, tabId) => `spawned ${tabId}`)
    guarded.handle('chat-send', [v.string()], (_ctx, tabId) => `sent ${tabId}`)
    guarded.handle('other', [v.string()], (_ctx, tabId) => `other ${tabId}`)
    host.registry.registerClient('win:1', () => {})
    const call = (ch: string, tabId: string) => host.registry.call('win:1', ch, [tabId])
    expect(await call('pty-spawn', 'tab-1')).toBe('spawned tab-1')
    host.moves.freezes.freeze('p', 'm1')
    await expect(call('pty-spawn', 'tab-1')).rejects.toThrow(/moving/)
    await expect(call('chat-send', 'tab-1')).rejects.toThrow(/moving/)
    expect(await call('pty-spawn', 'elsewhere')).toBe('spawned elsewhere')
    expect(await call('other', 'tab-1')).toBe('other tab-1')
    // A process still running may be watched, but takes no new prompt.
    host.live.add('tab-1')
    expect(await call('pty-spawn', 'tab-1')).toBe('spawned tab-1')
    await expect(call('chat-send', 'tab-1')).rejects.toThrow(/moving/)
    host.moves.freezes.release('p')
    expect(await call('chat-send', 'tab-1')).toBe('sent tab-1')
  })
  it('refuses a window\'s run, schedule, stream and archive changes to a moving project; Stop still works', async () => {
    const root = tmp('move-guard-projects-')
    const host = testHost(path.join(root, 'cfg'), root, [project('p', root), project('q', root)])
    const guarded = guardMovingProjects(host.ipc, (projectId) => host.moves.frozenReason(projectId))
    const any = [v.unknown, v.unknown, v.unknown, v.unknown] as const
    for (const channel of ['stream-run-control', 'schedule-update', 'workspace-create', 'archive-add-tasks', 'archive-add-stream', 'other']) {
      guarded.handle(channel, any, () => `${channel} ok`)
    }
    host.registry.registerClient('win:1', () => {})
    const call = (ch: string, ...args: unknown[]) => host.registry.call('win:1', ch, args)
    host.moves.freezes.freeze('p', 'm1')
    const refused = { ok: false, error: expect.stringMatching(/^This project is moving to another host;/) }

    expect(await call('stream-run-control', 'p', 's', 'c', 'start')).toEqual(refused)
    expect(await call('stream-run-control', 'p', 's', 'c', 'restart')).toEqual(refused)
    expect(await call('stream-run-control', 'p', 's', 'c', 'stop')).toBe('stream-run-control ok')
    expect(await call('schedule-update', 'p', { action: 'add' })).toEqual(refused)
    await expect(call('workspace-create', { projectDir: root, projectId: 'p', name: 'x', baseBranch: 'main' })).rejects.toThrow(/moving to another host/)
    await expect(call('archive-add-tasks', 'p', [])).rejects.toThrow(/moving to another host/)
    await expect(call('archive-add-stream', 'p', {})).rejects.toThrow(/moving to another host/)
    expect(await call('other', 'p')).toBe('other ok')
    // Another project, or a new stream for a folder no project owns yet, goes through.
    expect(await call('stream-run-control', 'q', 's', 'c', 'start')).toBe('stream-run-control ok')
    expect(await call('workspace-create', { projectDir: root, name: 'x', baseBranch: 'main' })).toBe('workspace-create ok')

    host.moves.freezes.release('p')
    expect(await call('schedule-update', 'p', { action: 'add' })).toBe('schedule-update ok')
    expect(await call('archive-add-tasks', 'p', [])).toBe('archive-add-tasks ok')
  })
})
