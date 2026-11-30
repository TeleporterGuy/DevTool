import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RelayServer } from '../relay/src/server.ts'
import { emptyArchive } from '../src/shared/archive'
import type { MoveEndpoint, MoveHostProgress, MoveLeftover } from '../src/shared/host-move'
import { createMainStream, type Project, type ProjectsData } from '../src/shared/types'
import { diagnosticStreamKinds } from '../src/main/host/link/diagnostic-streams'
import { HostMoves } from '../src/main/host-move/host-moves'
import { ServerProjects } from '../src/main/servers/server-projects'
import { ProjectMoves, moveEndpoint, type MoveEndpointsDeps } from '../src/main/servers/project-move-job'
import { b64uEncode } from '../protocol/ts/encoding.ts'
import { openBox } from '../protocol/ts/seal.ts'
import { KeyFileProvider } from '../src/main/secrets/key-provider'
import { ProjectSecretStore } from '../src/main/secrets/project-secret-store'
import { pairByCode, startTestDesktop, startTestRelay, startTestServer, waitFor, type TestDesktop, type TestServer } from './helpers/host-link'

/**
 * Move to… end to end (plan 2026-11-26 step 4): this desktop's orchestrator
 * moves a project with a real git repository from this Mac to a server, then
 * from that server to another, through a real relay. The servers clone from
 * the project's origin (a bare repository on this disk).
 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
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
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function server(relayUrl: string): Promise<TestServer> {
  const s = await startTestServer(relayUrl, (host) => ({
    streams: new Map([...diagnosticStreamKinds(), ...host.host.moveStreamKinds()])
  }))
  cleanups.push(() => s.close())
  return s
}

async function pair(d: TestDesktop, s: TestServer): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pairByCode(d, s)
    } catch (err) {
      if (attempt >= 3 || !/refused this pairing code/.test(String(err))) throw err
      await new Promise(resolve => setTimeout(resolve, 300))
    }
  }
}

function appProject(dir: string): Project {
  const main = createMainStream('p')
  main.tasks = [{ id: 'p-t1', name: 'task', panes: [{ id: 'pane', activeTabId: 'tab-1', tabs: [{ id: 'tab-1', type: 'terminal', title: 'Shell' }] }] } as never]
  return { id: 'p', name: 'App', directory: dir, streams: [main], runCommands: [{ id: 'c-install', name: 'install', command: 'echo installed' }] }
}

describe.skipIf(process.platform === 'win32')('Move to… (real relay, real git)', { timeout: 60_000 }, () => {
  it('moves a project from this Mac to a server, then to another server, keeping its ids and its work', async () => {
    const { relay } = await startTestRelay()
    cleanups.push(() => relay.close())
    const r: RelayServer = relay
    const lab = await server(r.url)
    const cloud = await server(r.url)
    const d = startTestDesktop(r.url)
    cleanups.push(() => d.close())
    await pair(d, lab)
    await pair(d, cloud)

    // The project: pushed to its origin, plus an unpushed commit, a change and a .env.
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-move-e2e-')))
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
    const origin = path.join(root, 'origin.git')
    git(root, 'init', '-q', '--bare', '-b', 'main', origin)
    const dir = path.join(root, 'mac', 'app')
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    git(root, 'clone', '-q', origin, dir)
    git(dir, 'checkout', '-q', '-b', 'main')
    fs.writeFileSync(path.join(dir, 'README'), 'hello\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'init')
    git(dir, 'push', '-q', '-u', 'origin', 'main')
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'unpushed\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'local work')
    const tip = git(dir, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(dir, 'README'), 'hello\nchanged\n')
    fs.writeFileSync(path.join(dir, '.env'), 'X=1\n')
    // A delivered copy of a project file secret: it travels sealed, not in the clear.
    fs.writeFileSync(path.join(dir, '.env.local'), 'TOKEN=sealed-file-1\n')

    // This desktop: its projects and its own HostMoves, in the config dir the orchestrator stages in.
    const cfg = path.join(root, 'desk-cfg')
    const deskSecrets = new ProjectSecretStore(cfg, new KeyFileProvider(path.join(root, 'desk-keys', 'secrets.key')))
    deskSecrets.setValue('p', 'API_TOKEN', 'sealed-value-123', { confirm: false })
    deskSecrets.setFile('p', 'env-local', '.env.local', 'TOKEN=sealed-file-1\n', { confirm: false })
    let local: ProjectsData = { projects: [appProject(dir)], tags: [], projectOrder: ['p'], pinnedItems: [] }
    const progress = new Set<(event: MoveHostProgress) => void>()
    const hostMoves = new HostMoves({
      configDir: cfg, isServer: false,
      moveHost: () => ({ homeDir: path.join(root, 'mac'), env: cleanEnv() }),
      peek: () => local,
      commit: (next) => { local = next },
      archive: () => emptyArchive(),
      notes: () => undefined,
      forgetNotes: () => {},
      statusOf: () => null,
      subscribeStatus: () => () => {},
      liveTabs: () => [],
      stopTabs: async () => {},
      endTabs: async () => {},
      agentClis: async () => ({ clis: { claude: { found: false }, codex: { found: false }, pi: { found: false } }, platform: process.platform, checkedAt: 0 }) as never,
      progress: (event) => { for (const l of progress) l(event) },
      log: () => {},
      secrets: {
        exportProject: (projectId) => deskSecrets.exportProject(projectId),
        names: (projectId) => deskSecrets.list(projectId).map(s => s.name),
        targets: (projectId) => Object.fromEntries(deskSecrets.list(projectId).flatMap(s => s.target ? [[s.name, s.target]] : [])),
        importMoved: (projectId, list) => deskSecrets.importMoved(projectId, list),
        remove: (projectId, names) => { for (const n of names) deskSecrets.delete(projectId, n) },
        deleteProject: (projectId) => deskSecrets.deleteProject(projectId),
        open: (sealed) => openBox(sealed, d.identity.get().x25519.priv)
      }
    })
    const projects = new ServerProjects({ configDir: cfg, localProjects: () => local.projects, broadcast: () => {}, log: () => {} })
    projects.attach(d.hub)
    d.hub.onEvent((event) => { if (event.ch === 'projects-updated') projects.handleUpdate(event.serverId, event.args[0]) })
    await waitFor(() => projects.isOnline(lab.id) && projects.isOnline(cloud.id), 'servers online')
    const names: Record<string, string> = { [lab.id]: 'Lab', [cloud.id]: 'Cloud' }

    // Never two visible copies: the one the windows would see is the source's until the switch.
    const shown: string[] = []
    const visible = () => {
      const foreign = projects.foreignProjects().filter(p => p.id === 'p')
      const hosts = [...(local.projects.some(p => p.id === 'p') ? ['local'] : []), ...foreign.filter(() => !local.projects.some(p => p.id === 'p')).map(p => p.host!)]
      expect(hosts.length).toBeLessThanOrEqual(1)
      if (hosts[0] !== shown.at(-1)) shown.push(hosts[0] ?? 'none')
    }
    projects.onChange(visible)
    visible()

    const endpoints: MoveEndpointsDeps = {
      configDir: cfg,
      local: {
        moves: hostMoves,
        peek: () => local,
        commit: (next) => { local = next; projects.localChanged(); visible() },
        addArchive: () => {},
        forgetArchive: () => {},
        savedSecretCount: (projectId) => deskSecrets.list(projectId).length,
        sealKey: () => b64uEncode(d.identity.get().x25519.pub),
        startStreamRun: async () => {}
      },
      hub: d.hub,
      servers: projects,
      serverName: (id) => names[id] ?? id,
      log: () => {}
    }
    const tabsMoved = vi.fn()
    const moves = new ProjectMoves({
      configDir: cfg,
      endpoint: (e: MoveEndpoint) => moveEndpoint(endpoints, e),
      servers: () => [lab, cloud].map(s => ({ id: s.id, name: names[s.id], online: projects.isOnline(s.id) })),
      findProject: (projectId) => {
        const own = local.projects.find(p => p.id === projectId)
        if (own) return { project: own, from: { kind: 'local' } }
        const foreign = projects.foreignProjects().find(p => p.id === projectId)
        return foreign?.host ? { project: foreign, from: { kind: 'server', serverId: foreign.host } } : null
      },
      tabsMoved,
      unpin: () => {},
      adoptNotes: () => {},
      onProgress: (listener) => {
        const own = (event: MoveHostProgress) => listener({ kind: 'local' }, event)
        progress.add(own)
        const stop = d.hub.onEvent((event) => {
          if (event.ch === 'move-progress') listener({ kind: 'server', serverId: event.serverId }, event.args[0] as MoveHostProgress)
        })
        return () => { progress.delete(own); stop() }
      },
      onServersChanged: (listener) => d.hub.onStateChange(() => listener()),
      changed: () => {},
      log: () => {},
      pollMs: 100
    })
    cleanups.push(() => moves.dispose())
    moves.start()

    const targets = moves.targets('p')
    expect(targets.targets.map(t => [t.name, t.available, t.secrets])).toEqual([['Lab', true, 'travel'], ['Cloud', true, 'travel']])
    const scan = await moves.scan('p')
    expect(scan.cloneRemote?.url).toBe(origin)
    const labDir = path.join(root, 'lab', 'app')
    const probe = await moves.probe('p', { kind: 'server', serverId: lab.id }, labDir)
    expect(probe).toMatchObject({ targetDir: labDir, folderFree: true, remoteReachable: true })

    // 1. This Mac → Lab.
    const first = await moves.move('p', { kind: 'server', serverId: lab.id }, { targetPath: labDir })
    await waitFor(() => ['done', 'failed', 'paused'].includes(moves.get(first)?.state ?? ''), 'first move', 45_000)
    const done1 = moves.get(first)!
    expect(done1.error).toBeUndefined()
    expect(done1).toMatchObject({ state: 'done', fromName: 'This Mac', toName: 'Lab', warnings: [] })
    expect(done1.leftover).toMatchObject({ dir, projectId: 'p' })
    expect(local.projects).toEqual([])
    expect(local.projectOrder).toEqual(['p'])
    await waitFor(() => projects.foreignProjects().some(p => p.id === 'p' && p.host === lab.id), 'project on Lab')
    const onLab = projects.foreignProjects().find(p => p.id === 'p')!
    expect(onLab.directory).toBe(labDir)
    expect(onLab.streams[0].tasks[0].panes[0].tabs[0].id).toBe('tab-1')
    expect(git(labDir, 'rev-parse', 'HEAD')).toBe(tip)
    expect(fs.readFileSync(path.join(labDir, 'README'), 'utf8')).toBe('hello\nchanged\n')
    expect(fs.readFileSync(path.join(labDir, '.env'), 'utf8')).toBe('X=1\n')
    // The secrets went sealed to Lab's key: Lab keeps them under its own, this Mac has none left.
    // (Lab writes `.env.local` itself when the install run starts: that is delivery, not the pack.)
    const secretNames = async (serverId: string) =>
      ((await d.hub.call(serverId, 'main', 'project-secrets-list', ['p']) as { secrets: { name: string }[] }).secrets).map(s => s.name).sort()
    expect(await secretNames(lab.id)).toEqual(['API_TOKEN', 'env-local'])
    expect(deskSecrets.list('p')).toEqual([])
    // The old folder stays on this Mac, listed as a leftover; the staging is gone.
    expect(fs.existsSync(path.join(dir, '.env'))).toBe(true)
    expect(fs.existsSync(path.join(cfg, 'moves', first))).toBe(false)
    expect(tabsMoved).toHaveBeenCalledWith({ tabIds: ['tab-1'], resume: [] })
    // Install started in Lab's run dock.
    let runs: Record<string, unknown> = {}
    for (let i = 0; i < 100 && Object.keys(runs).length === 0; i++) {
      runs = (await d.hub.call(lab.id, 'main', 'stream-run-states', ['p']) as Record<string, unknown> | null) ?? {}
      if (Object.keys(runs).length === 0) await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(Object.keys(runs)).toHaveLength(1)

    // 2. Lab → Cloud.
    const cloudDir = path.join(root, 'cloud', 'app')
    const second = await moves.move('p', { kind: 'server', serverId: cloud.id }, { targetPath: cloudDir })
    await waitFor(() => ['done', 'failed', 'paused'].includes(moves.get(second)?.state ?? ''), 'second move', 45_000)
    const done2 = moves.get(second)!
    expect(done2.error).toBeUndefined()
    expect(done2).toMatchObject({ state: 'done', fromName: 'Lab', toName: 'Cloud' })
    await waitFor(() => projects.foreignProjects().some(p => p.id === 'p' && p.host === cloud.id), 'project on Cloud')
    expect(projects.hasProject(lab.id, 'p')).toBe(false)
    expect(git(cloudDir, 'rev-parse', 'HEAD')).toBe(tip)
    expect(fs.readFileSync(path.join(cloudDir, 'README'), 'utf8')).toBe('hello\nchanged\n')
    expect(fs.readFileSync(path.join(cloudDir, '.env'), 'utf8')).toBe('X=1\n')
    // Lab → Cloud: sealed by Lab to Cloud's key, through this desktop.
    expect(await secretNames(cloud.id)).toEqual(['API_TOKEN', 'env-local'])
    expect(await secretNames(lab.id)).toEqual([])
    // Lab keeps the folder as its leftover.
    const leftovers = await moves.leftovers()
    expect(leftovers.map(l => [l.hostName, l.dir])).toEqual(expect.arrayContaining([['This Mac', dir], ['Lab', labDir]]))
    const labLeft = leftovers.find(l => l.hostName === 'Lab') as MoveLeftover & { host: MoveEndpoint }
    await moves.deleteLeftover(labLeft.host, labLeft.id)
    expect(fs.existsSync(labDir)).toBe(false)

    // The project was shown on exactly one host at a time, in order.
    expect(shown).toEqual(['local', lab.id, cloud.id])
  })
})
