// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React, { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { MoveProbe, MoveScan, ProjectMoveTargets, ProjectMoveView } from '../src/shared/host-move'
import { DEFAULT_CONFIG, type Project, type ProjectsData, type Task } from '../src/shared/types'
import { projectTasks } from '../src/shared/streams'
import { fixtureProject } from './helpers/streams-fixtures'
import { resetProjectMovesForTests, moveFreezeText } from '../src/renderer/projectMoves'
import MoveProjectDialog from '../src/renderer/components/move/MoveProjectDialog'
import { groupLabel, skippedText } from '../src/renderer/components/move/moveText'
import ProjectMoveCard from '../src/renderer/components/move/ProjectMoveCard'
import DeskMoves from '../src/renderer/components/move/DeskMoves'
import { carryingSummary, formatBytes, moveStatus } from '../src/renderer/components/move/moveText'
import { AppProvider, useApp } from '../src/renderer/context/AppContext'
import { TabStatusProvider } from '../src/renderer/context/TabStatusContext'
import { EntityMenuPopup, type EntityMenuTarget } from '../src/renderer/components/menus/EntityMenus'

void React

const ID_A = 'a'.repeat(32)
const ID_B = 'b'.repeat(32)
const LAB = { kind: 'server' as const, serverId: ID_A }

function scanFixture(over: Partial<MoveScan> = {}): MoveScan {
  return {
    projectId: 'p1', projectName: 'Alpha', sourceDir: '/Users/me/local/alpha', sourceHome: '/Users/me', defaultTarget: '~/local/alpha',
    git: true,
    remotes: [{ name: 'origin', url: 'git@github.com:me/alpha.git' }],
    cloneRemote: { name: 'origin', url: 'git@github.com:me/alpha.git' },
    branches: [{ name: 'main', tip: 'a1', upstream: 'origin/main', ahead: 2, unpushed: 2 }],
    stashCount: 0,
    repos: [{
      key: 'main', dir: '/Users/me/local/alpha', targetRel: '', branch: 'main', head: 'a1',
      staged: [{ status: 'M', path: 'a.ts' }],
      unstaged: [{ status: 'M', path: 'a.ts' }, { status: 'M', path: 'b.ts' }, { status: 'D', path: 'c.ts' }],
      groups: [
        { id: 'main:.env', path: '.env', kind: 'ignored', files: 1, bytes: 120 },
        { id: 'main:node_modules', path: 'node_modules', kind: 'ignored', files: 5000, bytes: 480_000_000, skipped: 'denylist' }
      ]
    }],
    sessions: [{ kind: 'codex', sessionId: 's1', file: '/x.jsonl', bytes: 10 }],
    missingSessions: [],
    deltaBytes: 1_200_000,
    fullBundleBytes: 85_000_000,
    warnings: ['Only the newest stash travels.'],
    blockers: [],
    ...over
  }
}

function probeFixture(over: Partial<MoveProbe> = {}): MoveProbe {
  return {
    homeDir: '/home/me', targetDir: '/home/me/local/alpha', folderExists: false, folderFree: true,
    remoteReachable: true, freeBytes: 1e12, agents: { claude: true, codex: true }, ...over
  }
}

const targetsFixture: ProjectMoveTargets = {
  projectId: 'p1', from: { kind: 'local' }, fromName: 'This Mac', ssh: false,
  targets: [
    { target: LAB, name: 'Lab', online: true, available: true },
    { target: { kind: 'server', serverId: ID_B }, name: 'Old', online: true, available: false, reason: 'Update the server first: Old can\'t take moved projects yet.' }
  ]
}

function view(over: Partial<ProjectMoveView> = {}): ProjectMoveView {
  return {
    moveId: 'm1', projectId: 'p1', projectName: 'Alpha', from: { kind: 'local' }, to: LAB, fromName: 'This Mac', toName: 'Lab',
    state: 'waiting', phase: 'waiting', targetPath: '~/local/alpha', progress: null, working: [], forced: false, warnings: [],
    startedAt: 1, updatedAt: 1, ...over
  }
}

afterEach(() => {
  cleanup()
  resetProjectMovesForTests([])
  vi.unstubAllGlobals()
})

describe('move words', () => {
  it('sums up what travels, and follows the ticks', () => {
    const scan = scanFixture()
    expect(carryingSummary(scan, {})).toBe('Carrying over: 3 uncommitted files, 2 unpushed commits, .env, 1 agent chat — 1.2 MB')
    expect(carryingSummary(scan, { exclude: ['main:.env'], include: ['main:node_modules'] }))
      .toBe('Carrying over: 3 uncommitted files, 2 unpushed commits, node_modules/, 1 agent chat — 481 MB')
    expect(carryingSummary(scan, { fullBundle: true })).toContain('the whole repository')
    expect(formatBytes(480_000_000)).toBe('480 MB')
  })

  it('reads each phase of a move', () => {
    expect(moveStatus(view({ working: [{ taskId: 't1', name: 'Fix' }, { taskId: 't2', name: 'Docs' }] })).title).toBe('Moving to Lab — waiting for 2 tasks')
    expect(moveStatus(view({ state: 'sending', phase: 'sending', progress: { unit: 'bytes', done: 45, total: 100 } })).title).toBe('Moving to Lab — sending 45%')
    expect(moveStatus(view({ state: 'applying', phase: 'applying', progress: { unit: 'steps', done: 3, total: 11 } })).title).toBe('Setting up on Lab…')
    expect(moveStatus(view({ state: 'paused', phase: 'sending', pausedReason: 'Lab is offline.' })).detail).toContain('Lab is offline.')
    const failed = moveStatus(view({ state: 'failed', phase: 'applying', error: { step: 'applying', message: 'git clone failed', rollback: 'done' } }))
    expect(failed.title).toBe('Move to Lab failed')
    expect(failed.detail).toBe('git clone failed. Nothing changed: the project stays on This Mac.')
    expect(moveStatus(view({ state: 'done', phase: 'switching' })).title).toBe('Moved to Lab')
  })
})

describe('move file rows', () => {
  it('names a denylist pattern once with how many places matched, and sums what stays behind in one line', () => {
    const modules = { id: 'main:ignored:node_modules', path: 'node_modules', kind: 'ignored' as const, files: 900, bytes: 300_000_000, skipped: 'denylist' as const, places: 14 }
    const logs = { id: 'main:ignored:*.log', path: '*.log', kind: 'ignored' as const, files: 135, bytes: 1024, skipped: 'denylist' as const, places: 135 }
    const bundle = { id: 'main:ignored:vendor/bundle', path: 'vendor/bundle', kind: 'ignored' as const, files: 9, bytes: 2048, skipped: 'denylist' as const, places: 1 }
    const build = { id: 'main:ignored:build', path: 'build', kind: 'ignored' as const, files: 4, bytes: 512, skipped: 'denylist' as const, places: 2 }
    expect(groupLabel(modules)).toBe('node_modules/ ×14')
    expect(groupLabel(logs)).toBe('*.log ×135')
    expect(groupLabel(bundle)).toBe('vendor/bundle/')
    expect(skippedText([logs, modules, bundle, build], 'Lab')).toBe('Skipped node_modules/ ×14, vendor/bundle/, *.log ×135 and 1 more (300 MB) — rebuild on Lab')
    expect(skippedText([], 'Lab')).toBeNull()
  })
})

describe('Move to… dialog', () => {
  const api = {
    projectMoveTargets: vi.fn(),
    projectMoveScan: vi.fn(),
    projectMoveProbe: vi.fn(),
    projectMoveStart: vi.fn(),
    projectMovePublicKey: vi.fn(),
    clipboardWriteText: vi.fn(),
    pickDirectory: vi.fn()
  }
  const onClose = vi.fn()

  beforeEach(() => {
    for (const fn of Object.values(api)) fn.mockReset()
    onClose.mockReset()
    api.projectMoveTargets.mockResolvedValue(targetsFixture)
    api.projectMoveScan.mockResolvedValue(scanFixture())
    api.projectMoveProbe.mockResolvedValue(probeFixture())
    api.projectMoveStart.mockResolvedValue({ moveId: 'm1' })
    api.projectMovePublicKey.mockResolvedValue({ publicKey: 'ssh-ed25519 AAAAkey lab', file: '/home/me/.ssh/id_ed25519.pub', created: false })
    api.clipboardWriteText.mockResolvedValue(undefined)
    ;(window as unknown as { api: typeof api }).api = api
  })

  const project = (): Project => fixtureProject({ id: 'p1', name: 'Alpha', directory: '/Users/me/local/alpha' })
  const moveButton = (): HTMLButtonElement => screen.getByRole('button', { name: /^(Move to Lab|Move|Starting…)$/ }) as HTMLButtonElement

  it('lists where it can go, previews what travels, and starts with the ticks', async () => {
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    const old = await screen.findByTestId(`move-target-server:${ID_B}`)
    expect((old as HTMLButtonElement).disabled).toBe(true)
    expect(old.textContent).toContain('Update the server first')
    expect(screen.getByTestId(`move-target-server:${ID_A}`).getAttribute('aria-checked')).toBe('true')

    expect((await screen.findByTestId('move-summary')).textContent).toBe('Carrying over: 3 uncommitted files, 2 unpushed commits, .env, 1 agent chat — 1.2 MB')
    expect(screen.getByTestId('move-skipped').textContent).toBe('Skipped node_modules/ (480 MB) — rebuild on Lab')
    expect(screen.getByTestId('move-warning').textContent).toBe('Only the newest stash travels.')
    expect((screen.getByTestId('move-path') as HTMLInputElement).value).toBe('~/local/alpha')

    // The target checks the folder once typing rests, with the scan's default.
    await waitFor(() => expect(api.projectMoveProbe).toHaveBeenCalledWith('p1', LAB, '~/local/alpha'))
    expect((await screen.findByTestId('move-folder-ok')).textContent).toBe('It goes to /home/me/local/alpha.')
    expect(screen.getByTestId('move-remote-ok').textContent).toBe('Lab clones it from origin.')

    // Tick node_modules back in: the summary and the skipped line follow.
    fireEvent.click(screen.getByTestId('move-files-toggle'))
    fireEvent.click(within(screen.getByTestId('move-files')).getByLabelText('node_modules/'))
    expect(screen.getByTestId('move-summary').textContent).toContain('node_modules/')
    expect(screen.queryByTestId('move-skipped')).toBeNull()

    await waitFor(() => expect(moveButton().disabled).toBe(false))
    fireEvent.click(moveButton())
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(api.projectMoveStart).toHaveBeenCalledWith('p1', LAB, { targetPath: '~/local/alpha', choices: { include: ['main:node_modules'] } })
  })

  it('says the project\'s secrets travel encrypted, or stay behind for an older target', async () => {
    api.projectMoveScan.mockResolvedValue(scanFixture({ secretCount: 3 }))
    api.projectMoveTargets.mockResolvedValue({ ...targetsFixture, targets: [{ ...targetsFixture.targets[0], secrets: 'travel' }] })
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    expect((await screen.findByTestId('move-secrets')).textContent).toBe('The project\'s 3 secrets travel encrypted: only Lab can open them.')
    cleanup()

    api.projectMoveScan.mockResolvedValue(scanFixture({ secretCount: 1 }))
    api.projectMoveTargets.mockResolvedValue({ ...targetsFixture, targets: [{ ...targetsFixture.targets[0], secrets: 'stay' }] })
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    expect((await screen.findByTestId('move-secrets')).textContent).toBe('The project\'s secret stays on This Mac: Lab needs an update to take it.')
  })

  it('blocks a folder that is in use until another one is picked', async () => {
    api.projectMoveProbe.mockImplementation(async (_p: string, _t: unknown, path: string) => path === '~/local/alpha'
      ? probeFixture({ folderExists: true, folderFree: false, folderProblem: '/home/me/local/alpha has files in it.' })
      : probeFixture({ targetDir: '/home/me/elsewhere' }))
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    expect((await screen.findByTestId('move-folder-problem')).textContent).toBe('/home/me/local/alpha has files in it. Choose another folder.')
    expect(moveButton().disabled).toBe(true)

    fireEvent.change(screen.getByTestId('move-path'), { target: { value: '~/elsewhere' } })
    expect(await screen.findByTestId('move-folder-ok')).toBeTruthy()
    expect(api.projectMoveProbe).toHaveBeenLastCalledWith('p1', LAB, '~/elsewhere')
    await waitFor(() => expect(moveButton().disabled).toBe(false))
  })

  it('says "Choose another folder" once when the host already said it', async () => {
    api.projectMoveProbe.mockResolvedValue(probeFixture({ folderExists: true, folderFree: false, folderProblem: '/home/me/local/alpha is not empty. Choose another folder.' }))
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    expect((await screen.findByTestId('move-folder-problem')).textContent).toBe('/home/me/local/alpha is not empty. Choose another folder.')
  })

  it('offers sending the repo or setting up git access when the target cannot reach the remote', async () => {
    let reachable = false
    api.projectMoveProbe.mockImplementation(async () => probeFixture(reachable ? {} : { remoteReachable: false, remoteError: 'Permission denied (publickey).' }))
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    const access = await screen.findByTestId('move-git-access')
    expect(access.textContent).toContain('Lab can\'t reach git@github.com:me/alpha.git')
    expect(screen.getByTestId('move-git-send').textContent).toContain('Send the repo from This Mac (85 MB)')
    expect(screen.getByTestId('move-git-send').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('move-summary').textContent).toContain('the whole repository')

    // Set up git access: the target's key, Copy, and Check again.
    fireEvent.click(screen.getByTestId('move-git-access-option'))
    expect((await screen.findByTestId('move-key-text')).textContent).toBe('ssh-ed25519 AAAAkey lab')
    expect(api.projectMovePublicKey).toHaveBeenCalledWith(LAB)
    expect(moveButton().disabled).toBe(true)
    fireEvent.click(screen.getByTestId('move-key-copy'))
    expect(api.clipboardWriteText).toHaveBeenCalledWith('ssh-ed25519 AAAAkey lab')

    reachable = true
    const calls = api.projectMoveProbe.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(api.projectMoveProbe.mock.calls.length).toBe(calls + 1))
    expect(await screen.findByTestId('move-remote-ok')).toBeTruthy()
    await waitFor(() => expect(moveButton().disabled).toBe(false))
    fireEvent.click(moveButton())
    await waitFor(() => expect(api.projectMoveStart).toHaveBeenCalledWith('p1', LAB, { targetPath: '~/local/alpha', choices: {} }))
  })

  it('sends the whole repository when that is the pick', async () => {
    api.projectMoveProbe.mockResolvedValue(probeFixture({ remoteReachable: false }))
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    await screen.findByTestId('move-git-access')
    await waitFor(() => expect(moveButton().disabled).toBe(false))
    fireEvent.click(moveButton())
    await waitFor(() => expect(api.projectMoveStart).toHaveBeenCalledWith('p1', LAB, { targetPath: '~/local/alpha', choices: {}, fullBundle: true }))
  })

  it('says the move waits for working tasks, and notes agents the target lacks', async () => {
    api.projectMoveProbe.mockResolvedValue(probeFixture({ agents: { claude: true, codex: false } }))
    render(<MoveProjectDialog project={project()} workingTasks={2} onClose={onClose} />)
    expect(screen.getByTestId('move-working').textContent).toBe('2 tasks are working — the move waits for them to finish their turn.')
    expect((await screen.findByTestId('move-agents-note')).textContent).toContain('Lab has no Codex yet')
  })

  it('shows why it cannot start', async () => {
    api.projectMoveStart.mockRejectedValue(new Error("Error invoking remote method 'project-move-start': Error: Lab already has this project."))
    render(<MoveProjectDialog project={project()} onClose={onClose} />)
    await screen.findByTestId('move-folder-ok')
    await waitFor(() => expect(moveButton().disabled).toBe(false))
    fireEvent.click(moveButton())
    expect((await screen.findByTestId('move-start-error')).textContent).toBe('Lab already has this project.')
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('move state over the project', () => {
  const api = {
    projectMoveStopNow: vi.fn(),
    projectMoveResume: vi.fn(),
    projectMoveCancel: vi.fn(),
    projectMoveDismiss: vi.fn(),
    projectMoveLeftoverDelete: vi.fn(),
    streamRunControl: vi.fn()
  }

  beforeEach(() => {
    for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue(undefined)
    api.streamRunControl.mockResolvedValue({ ok: true })
    ;(window as unknown as { api: typeof api }).api = api
    vi.stubGlobal('confirm', vi.fn(() => true))
  })

  const card = (move: ProjectMoveView) => render(<ProjectMoveCard move={move} theme="dark" />)

  it('waits for working tasks, with Stop now and Cancel', async () => {
    card(view({ working: [{ taskId: 't1', name: 'Fix login' }] }))
    expect(screen.getByTestId('project-move-title').textContent).toBe('Moving to Lab — waiting for 1 task')
    expect(screen.getByTestId('project-move-detail').textContent).toBe('Fix login finishes its turn first.')
    fireEvent.click(screen.getByTestId('project-move-stop-now'))
    expect(api.projectMoveStopNow).toHaveBeenCalledWith('m1')
    fireEvent.click(screen.getByTestId('project-move-cancel'))
    await waitFor(() => expect(api.projectMoveCancel).toHaveBeenCalledWith('m1'))
    expect(screen.queryByTestId('project-move-dismiss')).toBeNull()
  })

  it('shows sending as a percentage and setting up on the target', () => {
    const { rerender } = card(view({ state: 'sending', phase: 'sending', progress: { unit: 'bytes', done: 450_000, total: 1_000_000 } }))
    expect(screen.getByTestId('project-move-title').textContent).toBe('Moving to Lab — sending 45%')
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('45')
    rerender(<ProjectMoveCard move={view({ state: 'applying', phase: 'applying', progress: { unit: 'steps', done: 4, total: 11 } })} theme="dark" />)
    expect(screen.getByTestId('project-move-title').textContent).toBe('Setting up on Lab…')
    expect(screen.queryByTestId('project-move-stop-now')).toBeNull()
  })

  it('resumes or cancels a paused move', () => {
    card(view({ state: 'paused', phase: 'sending', pausedReason: 'Lab is offline.' }))
    expect(screen.getByTestId('project-move-title').textContent).toBe('Move to Lab paused')
    fireEvent.click(screen.getByTestId('project-move-resume'))
    expect(api.projectMoveResume).toHaveBeenCalledWith('m1')
    expect(screen.getByTestId('project-move-cancel')).toBeTruthy()
  })

  it('says why a move failed and what was undone, until dismissed', () => {
    card(view({ state: 'failed', phase: 'applying', error: { step: 'applying', message: 'git clone failed', rollback: 'pending' } }))
    expect(screen.getByTestId('project-move-title').textContent).toBe('Move to Lab failed')
    expect(screen.getByTestId('project-move-detail').textContent).toContain('goes once it is back online')
    expect(screen.queryByTestId('project-move-cancel')).toBeNull()
    fireEvent.click(screen.getByTestId('project-move-dismiss'))
    expect(api.projectMoveDismiss).toHaveBeenCalledWith('m1')
  })

  it('offers Delete old folder and Run install once done, with its warnings', async () => {
    const leftover = { id: 'l1', projectId: 'p1', projectName: 'Alpha', dir: '/Users/me/local/alpha', worktrees: [], movedTo: 'This Mac', movedAt: 1 }
    card(view({
      from: LAB, to: { kind: 'local' }, fromName: 'Lab', toName: 'This Mac', state: 'done', phase: 'switching', leftover,
      warnings: ['2 remembered secrets stay on Lab.'],
      installCommand: { streamId: 's-main', commandId: 'c1', name: 'install', command: 'npm ci' }
    }))
    expect(screen.getByTestId('project-move-title').textContent).toBe('Moved to This Mac')
    expect(screen.getByTestId('project-move-warnings').textContent).toBe('2 remembered secrets stay on Lab.')
    expect(screen.getByTestId('project-move-install-command').textContent).toBe('npm ci')

    fireEvent.click(screen.getByTestId('project-move-run-install'))
    await waitFor(() => expect(api.streamRunControl).toHaveBeenCalledWith('p1', 's-main', 'c1', 'start'))
    expect(screen.queryByTestId('project-move-run-install')).toBeNull()

    fireEvent.click(screen.getByTestId('project-move-delete-old'))
    await waitFor(() => expect(api.projectMoveLeftoverDelete).toHaveBeenCalledWith(LAB, 'l1'))
    await waitFor(() => expect(screen.queryByTestId('project-move-delete-old')).toBeNull())
    expect(screen.getByTestId('project-move-dismiss')).toBeTruthy()
  })

  it('lists every move in the Inbox, project name first, and only the scoped one', () => {
    resetProjectMovesForTests([view(), view({ moveId: 'm2', projectId: 'p2', projectName: 'Beta', state: 'done', phase: 'switching' })])
    const projects = [fixtureProject({ id: 'p1', name: 'Alpha' }), fixtureProject({ id: 'p2', name: 'Beta' })]
    const { rerender } = render(<DeskMoves projects={projects} theme="dark" />)
    const cards = screen.getAllByTestId('project-move-card')
    expect(cards).toHaveLength(2)
    expect(cards[0].textContent).toMatch(/Alpha · Moving to Lab/)
    rerender(<DeskMoves projects={projects} scopeProjectId="p2" theme="dark" />)
    expect(screen.getAllByTestId('project-move-card')).toHaveLength(1)
    expect(screen.getByTestId('project-move-card').textContent).toMatch(/Beta · Moved to Lab/)
  })
})

describe('a moving project takes no new work', () => {
  let saved: ProjectsData[]

  beforeEach(() => {
    saved = []
    const work: Task = { id: 't1', name: 'Fix the thing', panes: [] }
    const projects = [fixtureProject({ id: 'p1', name: 'Alpha', directory: '/tmp/alpha', tasks: [work] })]
    const known: Record<string, unknown> = {
      loadProjects: vi.fn().mockResolvedValue({ local: { revision: 0, data: { projects, tags: [], projectOrder: ['p1'], pinnedItems: [] } } }),
      loadConfig: vi.fn().mockResolvedValue({ ...DEFAULT_CONFIG }),
      notesLoad: vi.fn().mockResolvedValue({ revision: 0, data: {} }),
      saveProjects: vi.fn().mockImplementation((_source: string, payload: { data: ProjectsData }) => {
        saved.push(payload.data)
        return Promise.resolve({ ok: true, revision: saved.length })
      }),
      getNativeTheme: vi.fn().mockResolvedValue('dark'),
      sshStatus: vi.fn().mockResolvedValue('disconnected'),
      getAgentActivity: vi.fn().mockResolvedValue({}),
      streamPrsGet: vi.fn().mockResolvedValue({ prs: {} })
    }
    ;(window as unknown as { api: unknown }).api = new Proxy(known, {
      get(target, prop: string) {
        if (prop in target) return target[prop]
        const fn = prop.startsWith('on') ? vi.fn(() => () => {}) : vi.fn(() => Promise.resolve(undefined))
        target[prop] = fn
        return fn
      }
    })
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  })

  function Harness(): React.ReactElement {
    const { projects, addTask } = useApp()
    const [menu, setMenu] = useState<EntityMenuTarget | null>(null)
    return (
      <>
        <span data-testid="loaded">{projects.length}</span>
        <button data-testid="open-menu" onClick={() => setMenu({ x: 0, y: 0, kind: 'project', projectId: 'p1' })}>menu</button>
        <button data-testid="add-task" onClick={() => addTask('p1', 'Sneaky')}>add</button>
        <EntityMenuPopup menu={menu} onClose={() => setMenu(null)} />
      </>
    )
  }

  const renderHarness = () => render(<TabStatusProvider><AppProvider><Harness /></AppProvider></TabStatusProvider>)

  it('greys New task and Move to… in its menu with the reason', async () => {
    resetProjectMovesForTests([view({ state: 'sending', phase: 'sending' })])
    renderHarness()
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('1'))
    fireEvent.click(screen.getByTestId('open-menu'))
    const menu = await screen.findByTestId('project-menu')
    const newTask = within(menu).getByRole('button', { name: /^New task/ }) as HTMLButtonElement
    expect(newTask.disabled).toBe(true)
    expect(newTask.textContent).toContain('Moving to Lab')
    expect((within(menu).getByTestId('project-menu-move') as HTMLButtonElement).disabled).toBe(true)
  })

  it('refuses a task added any other way, and takes them again once the move is over', async () => {
    resetProjectMovesForTests([view()])
    expect(moveFreezeText('p1')).toBe('Moving to Lab')
    renderHarness()
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('1'))
    fireEvent.click(screen.getByTestId('add-task'))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(saved.some(data => projectTasks(data.projects[0]).some(task => task.name === 'Sneaky'))).toBe(false)

    act(() => resetProjectMovesForTests([view({ state: 'cancelled', phase: 'waiting', error: { step: 'waiting', message: 'Cancelled', rollback: 'done' } })]))
    fireEvent.click(screen.getByTestId('add-task'))
    await waitFor(() => expect(saved.some(data => projectTasks(data.projects[0]).some(task => task.name === 'Sneaky'))).toBe(true))
  })
})
