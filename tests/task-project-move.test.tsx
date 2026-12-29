// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_CONFIG, mainStreamId, type Project, type ProjectsData, type WorkspaceConfig } from '../src/shared/types'
import { findTaskInProject, taskTabs } from '../src/shared/streams'
import { canTakeTaskOf, moveTaskToProjectInData, taskProjectMoveBlocker } from '../src/shared/task-project-move'
import { movedTaskIds } from '../src/main/secrets/task-delivery'
import { AppProvider, useApp } from '../src/renderer/context/AppContext'
import { TabStatusProvider } from '../src/renderer/context/TabStatusContext'
import EntityActionsHost from '../src/renderer/components/EntityActionsHost'
import { closeEntityDialog, openEntityDialog } from '../src/renderer/entityActions'
import { fixtureProject, fixtureTask } from './helpers/streams-fixtures'

void React

const OWN: WorkspaceConfig = { worktreePath: '/tmp/a/.worktrees/t1', branchName: 'master--t1', baseBranch: 'master', relativeProjectPath: '' }
const MADE: WorkspaceConfig = { worktreePath: '/tmp/b/.worktrees/t1', branchName: 'master--t1', baseBranch: 'master', relativeProjectPath: '' }
const SESSION = 'aaaaaaaa-1111-4111-8111-111111111111'

function projectA(own = true): Project {
  return fixtureProject({
    id: 'a', name: 'Alpha', directory: '/tmp/a', lastTaskId: 't1',
    tasks: [{
      id: 't1', name: 'Fix it',
      ...(own ? { ownWorkspace: OWN } : {}),
      landedCommits: ['abc'],
      tabs: { left: [{ id: 'chat', type: 'claude-chat', title: 'Claude', sessionId: SESSION }], right: [{ id: 'ed', type: 'editor', title: 'x.ts', filePath: '/tmp/a/x.ts' }] }
    }]
  })
}
const projectB = (): Project => fixtureProject({ id: 'b', name: 'Beta', directory: '/tmp/b' })

const dataOf = (projects: Project[]): ProjectsData => ({
  projects, tags: [], projectOrder: projects.map(p => p.id),
  pinnedItems: [{ type: 'task', projectId: 'a', streamId: mainStreamId('a'), taskId: 't1' }],
  taskFolders: [{ id: 'f', name: 'F', taskIds: ['t1'] }]
})

describe('moving a task between projects: rules and data', () => {
  it('offers projects on the same machine only', () => {
    const a = projectA()
    const ssh = { host: 'box', port: 22, username: 'me', remoteDir: '/r' }
    expect(canTakeTaskOf(a, projectB())).toBe(true)
    expect(canTakeTaskOf(a, a)).toBe(false)
    expect(canTakeTaskOf(a, { ...projectB(), host: 'srv' })).toBe(false)
    expect(canTakeTaskOf({ ...a, host: 'srv' }, { ...projectB(), host: 'srv' })).toBe(true)
    expect(canTakeTaskOf(a, { ...projectB(), ssh })).toBe(false)
    expect(canTakeTaskOf({ ...a, ssh }, { ...projectB(), ssh: { ...ssh, remoteDir: '/other' } })).toBe(true)
    expect(canTakeTaskOf({ ...a, ssh }, { ...projectB(), ssh: { ...ssh, username: 'you' } })).toBe(false)
    expect(canTakeTaskOf(a, { ...projectB(), ephemeral: true })).toBe(false)
    expect(canTakeTaskOf(a, { ...projectB(), shellCommand: { command: 'x' } })).toBe(false)
  })

  it('keeps subtasks and their parents together, and a landing or Autopilot task where it is', () => {
    const child = { id: 'c', delegatedFrom: { taskId: 'p', name: 'Parent' } }
    const project = fixtureProject({ id: 'a', tasks: [{ id: 'p' }, child] })
    const find = (id: string) => findTaskInProject(project, id)!
    expect(taskProjectMoveBlocker(project, find('p'))).toContain('subtasks')
    expect(taskProjectMoveBlocker(project, find('c'))).toContain('"p"')
    const orphan = fixtureProject({ id: 'a', tasks: [child] })
    expect(taskProjectMoveBlocker(orphan, findTaskInProject(orphan, 'c')!)).toBeNull()
    expect(taskProjectMoveBlocker(orphan, fixtureTask({ id: 'x', landing: { state: 'conflict' } }))).toContain('landing')
    expect(taskProjectMoveBlocker(orphan, fixtureTask({ id: 'x', autopilot: { phase: 'working' } }))).toContain('Autopilot')
    expect(taskProjectMoveBlocker(orphan, fixtureTask({ id: 'x', autopilot: { phase: 'stopped' } }))).toBeNull()
  })

  it('moves the task once, with its pin and folder, and drops what belonged to the old project', () => {
    const before = dataOf([projectA(), projectB()])
    const after = moveTaskToProjectInData(before, 'a', 't1', 'b', mainStreamId('b'))
    expect(after.projects[0].streams[0]).toMatchObject({ tasks: [] })
    expect(after.projects[0].streams[0].lastTaskId).toBeUndefined()
    const task = findTaskInProject(after.projects[1], 't1')!
    expect(task.workspace).toBeUndefined()
    expect(task.landedCommits).toBeUndefined()
    expect(taskTabs(task).map(tab => tab.id)).toEqual(['chat'])
    expect(task.mainTabId).toBe('chat')
    expect(after.pinnedItems).toEqual([{ type: 'task', projectId: 'b', streamId: mainStreamId('b'), taskId: 't1' }])
    expect(after.taskFolders).toEqual(before.taskFolders)
    // A replay after a refused save changes nothing more.
    expect(moveTaskToProjectInData(after, 'a', 't1', 'b', mainStreamId('b'))).toBe(after)
  })

  it('retires a hidden ad-hoc project it leaves empty', () => {
    const after = moveTaskToProjectInData(dataOf([{ ...projectA(), ephemeral: true }, projectB()]), 'a', 't1', 'b', 'gone')
    expect(after.projects.map(p => p.id)).toEqual(['b'])
    expect(after.projectOrder).toEqual(['b'])
    expect(after.pinnedItems).toHaveLength(1)
  })

  it('tells moved tasks from new and closed ones', () => {
    expect(movedTaskIds(new Map([['t1', 'a'], ['t2', 'a'], ['t3', 'a']]), new Map([['t1', 'b'], ['t2', 'a'], ['t4', 'b']]))).toEqual(['t1'])
  })
})

describe('Move to project… in a window', () => {
  let projects: Project[]
  let api: Record<string, any>
  let app: ReturnType<typeof useApp>
  let calls: string[]

  beforeEach(() => {
    calls = []
    projects = [projectA(), projectB()]
    const log = (name: string, value: unknown) => vi.fn(() => { calls.push(name); return Promise.resolve(value) })
    const known: Record<string, any> = {
      loadProjects: vi.fn(async () => ({ local: { revision: 0, data: dataOf(projects) } })),
      loadConfig: vi.fn(async () => ({ ...DEFAULT_CONFIG })),
      notesLoad: vi.fn(async () => ({ revision: 0, data: {} })),
      saveProjects: vi.fn(async () => ({ ok: true, revision: 1 })),
      getNativeTheme: vi.fn(async () => 'dark'),
      sshStatus: vi.fn(async () => 'disconnected'),
      missingProjectDirs: vi.fn(async () => []),
      taskLandingPreview: vi.fn(async () => ({ commits: 0, uncommitted: 0 })),
      taskWorktreeRelease: log('release', { status: 'removed' }),
      restartTabs: log('restart', undefined),
      taskWorktreeEnsure: log('ensure', { status: 'ready', workspace: MADE }),
      taskMovePrepare: log('sessions', { dirsExist: [] })
    }
    api = new Proxy(known, {
      get(target, prop: string) {
        if (!(prop in target)) target[prop] = prop.startsWith('on') ? vi.fn(() => () => {}) : vi.fn(() => Promise.resolve(undefined))
        return target[prop]
      }
    })
    ;(window as any).api = api
    vi.spyOn(window, 'alert').mockImplementation(() => {})
  })
  afterEach(() => { closeEntityDialog(); cleanup(); vi.restoreAllMocks() })

  function Probe(): null { app = useApp(); return null }

  async function open(): Promise<void> {
    render(<TabStatusProvider><AppProvider><Probe /><EntityActionsHost /></AppProvider></TabStatusProvider>)
    await waitFor(() => expect(app.projects).toHaveLength(2))
    act(() => { app.switchToTask('a', 't1') })
    act(() => { openEntityDialog({ kind: 'move-task', projectId: 'a', taskId: 't1' }) })
  }
  const moveButton = () => screen.getByRole('button', { name: 'Move' }) as HTMLButtonElement

  it('removes the empty worktree, moves the task, and carries its session to the new worktree', async () => {
    await open()
    fireEvent.click(await screen.findByTestId('move-task-to-b'))
    await waitFor(() => expect(moveButton().disabled).toBe(false))
    await act(async () => { fireEvent.click(moveButton()) })
    await waitFor(() => expect(calls).toEqual(['release', 'restart', 'ensure', 'sessions']))
    expect(api.taskWorktreeEnsure).toHaveBeenCalledWith('b', 't1', { name: 'Fix it', streamId: mainStreamId('b') })
    expect(api.taskMovePrepare).toHaveBeenCalledWith(OWN.worktreePath, MADE.worktreePath, [{ kind: 'claude', sessionId: SESSION }], [], 'a', undefined)
    expect(findTaskInProject(app.projects[1], 't1')).toBeTruthy()
    // The window stays on the task.
    expect([app.selectedProjectId, app.selectedTaskId]).toEqual(['b', 't1'])
  })

  it('carries the session to the project folder when the task gets no worktree there', async () => {
    projects = [projectA(false), projectB()]
    api.taskWorktreeEnsure.mockImplementation(async () => ({ status: 'not-needed' }))
    await open()
    await act(async () => { await app.moveTaskToProject('a', 't1', 'b', mainStreamId('b')) })
    expect(api.taskWorktreeRelease).not.toHaveBeenCalled()
    expect(api.taskMovePrepare).toHaveBeenCalledWith('/tmp/a', '/tmp/b', [{ kind: 'claude', sessionId: SESSION }], [], 'a', undefined)
  })

  it('says why a task with work in its worktree stays', async () => {
    api.taskLandingPreview.mockImplementation(async () => ({ commits: 2, uncommitted: 1 }))
    await open()
    expect((await screen.findByTestId('move-task-blocker')).textContent).toContain('2 commits and 1 uncommitted change')
    expect(moveButton().disabled).toBe(true)
  })

  it('stays put when main finds work after all', async () => {
    api.taskWorktreeRelease.mockImplementation(async () => ({ status: 'failed', error: 'has work' }))
    await open()
    let moved = true
    await act(async () => { moved = await app.moveTaskToProject('a', 't1', 'b', mainStreamId('b')) })
    expect(moved).toBe(false)
    expect(findTaskInProject(app.projects[0], 't1')).toBeTruthy()
    expect(api.restartTabs).not.toHaveBeenCalled()
  })
})
