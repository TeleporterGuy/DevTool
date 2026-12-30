// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMainStream, type DeskScope, type PinnedItem, type Project } from '../src/shared/types'

const app = vi.hoisted(() => ({
  projects: [] as unknown[], pinnedItems: [] as unknown[], effectiveTheme: 'dark',
  desk: { scope: null as unknown }, updateDesk: vi.fn(), selectProjectHome: vi.fn(), switchToTask: vi.fn()
}))
const doneActions = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('../src/renderer/context/AppContext', () => ({ useApp: () => app }))
vi.mock('../src/renderer/context/TabStatusContext', () => ({ useAllTabStatuses: () => ({}), useAllTabStatusSince: () => ({}) }))
vi.mock('../src/renderer/components/sidebar/doneActions', () => ({ useDoneRowActions: () => doneActions }))

import ProjectSwitcher, { switcherProjects } from '../src/renderer/components/ProjectSwitcher'
import { StreamPushButton, UnpushedDetails } from '../src/renderer/components/desk/StreamPushState'
import { remoteStateParts } from '../src/renderer/streamPush'

const project = (id: string, name: string): Project => ({ id, name, directory: `/tmp/${id}`, streams: [createMainStream(id, [])] })
const all = [project('a', 'Alpha'), project('b', 'Beta'), project('c', 'Gamma')]
const pinned: PinnedItem[] = [{ type: 'project', projectId: 'c' }]

beforeEach(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  vi.clearAllMocks()
  app.projects = all
  app.pinnedItems = pinned
  app.desk = { scope: null }
})
afterEach(cleanup)

describe('ProjectSwitcher', () => {
  const open = (currentId = 'c') => {
    const onClose = vi.fn()
    render(<ProjectSwitcher anchor={{ x: 0, y: 50 }} currentId={currentId} onClose={onClose} />)
    return onClose
  }

  it('lists pinned projects first and narrows by name', () => {
    expect(switcherProjects(all, pinned, '').map(p => p.id)).toEqual(['c', 'a', 'b'])
    expect(switcherProjects(all, pinned, 'bet').map(p => p.id)).toEqual(['b'])
    expect(switcherProjects(all, pinned, 'zzz')).toEqual([])
  })

  it('opens the picked project and leaves an Inbox of all projects alone', () => {
    const onClose = open()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'beta' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    expect(app.selectProjectHome).toHaveBeenCalledWith('b')
    expect(app.updateDesk).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('takes a narrowed Inbox along', () => {
    app.desk = { scope: { projectId: 'c' } satisfies DeskScope }
    open()
    fireEvent.click(screen.getByText('Alpha'))
    expect(app.updateDesk).toHaveBeenCalledWith({ scope: { projectId: 'a' } })
    expect(app.selectProjectHome).toHaveBeenCalledWith('a')
  })

  it('starts on another project than the open one and closes on Escape', () => {
    const onClose = open()
    expect(screen.getByRole('option', { selected: true }).textContent).toContain('Alpha')
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })
})

describe('a stream\'s push state', () => {
  const state = { branch: 'master', remote: 'origin', upstream: 'origin/master', ahead: 2, behind: 0, commits: [
    { hash: 'aaaaaaaa1', subject: 'Second', author: 'me', isoDate: '2026-12-01T10:00:00Z' },
    { hash: 'bbbbbbbb1', subject: 'First', author: 'me', isoDate: '2026-12-01T09:00:00Z' }
  ] }

  it('says where the branch stands', () => {
    expect(remoteStateParts(state)).toEqual({ unpushed: '2 not pushed to origin/master', rest: null })
    expect(remoteStateParts({ ...state, behind: 1 })).toEqual({ unpushed: '2 not pushed to origin/master', rest: '1 behind' })
    expect(remoteStateParts({ ...state, ahead: 0 })).toEqual({ unpushed: null, rest: 'even with origin/master' })
    expect(remoteStateParts({ ...state, ahead: 0, behind: 3 })).toEqual({ unpushed: null, rest: '3 behind origin/master' })
    expect(remoteStateParts({ ...state, upstream: null })).toEqual({ unpushed: '2 not pushed, new on origin', rest: null })
    expect(remoteStateParts({ ...state, remote: null, upstream: null })).toEqual({ unpushed: null, rest: null })
  })

  it('offers Push only with something to push, and not over a remote that moved on', async () => {
    const streamPush = vi.fn().mockResolvedValue({ status: 'pushed', branch: 'master', remote: 'origin', upstream: 'origin/master', commits: 2 })
    ;(window as unknown as { api: unknown }).api = { streamPush }
    const button = (s: typeof state) => <StreamPushButton project={all[0]} streamId="s" state={s} pushing={false} />
    const { rerender } = render(button({ ...state, ahead: 0, commits: [] }))
    expect(screen.queryByTestId('map-stream-push-s')).toBeNull()
    rerender(button({ ...state, behind: 1 }))
    expect((screen.getByTestId('map-stream-push-s') as HTMLButtonElement).disabled).toBe(true)
    rerender(button(state))
    fireEvent.click(screen.getByTestId('map-stream-push-s'))
    await waitFor(() => expect(streamPush).toHaveBeenCalledWith('a', 's'))
  })

  it('lists the commits with the task that landed each', () => {
    const task = { id: 't', name: 'Fix the bar', panes: [] } as never
    const check = { result: { at: null, error: "Couldn't reach origin" }, checking: false, check: vi.fn() }
    render(<UnpushedDetails project={all[0]} state={state} landed={new Map([['aaaaaaaa1', { task, done: true }]])} check={check} now={Date.now()} />)
    expect(screen.getAllByTestId('stream-unpushed-commit').map(row => row.textContent)).toEqual([expect.stringContaining('Second'), expect.stringContaining('First')])
    expect(screen.getByText(/Couldn't reach origin/)).toBeTruthy()
    fireEvent.click(screen.getByText('Fix the bar'))
    expect(doneActions.open).toHaveBeenCalledWith({ projectId: 'a', kind: 'task', id: 't' })
    fireEvent.click(screen.getByTestId('stream-unpushed-check'))
    expect(check.check).toHaveBeenCalled()
  })
})
