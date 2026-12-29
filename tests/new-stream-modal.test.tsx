// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import NewStreamModal from '../src/renderer/components/NewStreamModal'
import type { WorkspaceCreateProgress, WorkspaceCreateRequest, WorkspaceCreateResult } from '../src/shared/types'
import { fixtureProject } from './helpers/streams-fixtures'

let progress: ((id: string, update: WorkspaceCreateProgress) => void) | null = null
let settle: { resolve: (result: WorkspaceCreateResult) => void; reject: (err: Error) => void }

const api = {
  workspaceListBranches: vi.fn(async () => ['master']),
  workspaceCreate: vi.fn((_request: WorkspaceCreateRequest) => new Promise<WorkspaceCreateResult>((resolve, reject) => { settle = { resolve, reject } })),
  workspaceCreateCancel: vi.fn(async () => true),
  onWorkspaceCreateProgress: vi.fn((callback: typeof progress) => {
    progress = callback
    return () => { progress = null }
  })
}

const project = fixtureProject({ id: 'p1', name: 'App', directory: '/tmp/repo', streams: [] })

async function submit(): Promise<{ onCreate: ReturnType<typeof vi.fn>; requestId: string }> {
  const onCreate = vi.fn()
  render(<NewStreamModal project={project} onCreate={onCreate} onClose={() => {}} />)
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Stream name'), { target: { value: 'fixes' } })
  await act(async () => { fireEvent.click(screen.getByText('Create stream')) })
  return { onCreate, requestId: api.workspaceCreate.mock.calls[0][0].requestId! }
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(window, { api })
})
afterEach(cleanup)

describe('NewStreamModal', () => {
  it('shows progress of its own create, and Cancel goes back to the form', async () => {
    const { onCreate, requestId } = await submit()
    act(() => progress!('someone-else', { step: 'files', percent: 90 }))
    expect(screen.queryByRole('progressbar')).toBeNull()
    act(() => progress!(requestId, { step: 'files', percent: 30 }))
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30')

    await act(async () => { fireEvent.click(screen.getByText('Cancel')) })
    expect(api.workspaceCreateCancel).toHaveBeenCalledWith({ projectId: 'p1', requestId })
    await act(async () => { settle.reject(new Error('Cancelled')) })
    expect(screen.getByText('Create stream')).toBeTruthy()
    expect(screen.queryByText('Cancelled')).toBeNull()
    expect(onCreate).not.toHaveBeenCalled()
    expect(progress).toBeNull()
  })

  it('offers to skip the setup, and still makes the stream', async () => {
    const { onCreate, requestId } = await submit()
    act(() => progress!(requestId, { step: 'setup' }))
    await act(async () => { fireEvent.click(screen.getByText('Skip the setup')) })
    vi.spyOn(window, 'alert').mockImplementation(() => {})
    await act(async () => { settle.resolve({ worktreePath: '/tmp/repo/.worktrees/fixes', branchName: 'fixes', baseBranch: 'master', relativeProjectPath: '', setupError: 'The setup was stopped' }) })
    expect(onCreate).toHaveBeenCalledWith('fixes', expect.objectContaining({ branchName: 'fixes' }), undefined)
  })
})
