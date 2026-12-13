// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import path from 'path'
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { readCodexTranscript } from '../src/main/agent-chat/codex-session'
import { ArchivedView } from '../src/renderer/components/ArchivedView'

void React
vi.mock('../src/renderer/context/AppContext', () => ({
  useApp: () => ({ projects: [{ id: 'p', name: 'Project', streams: [] }] })
}))
vi.mock('../src/renderer/hooks/archiveStore', () => ({
  useProjectArchive: () => ({
    streams: [],
    tasks: [{
      dir: '/removed-worktree',
      task: {
        id: 't', name: 'Task', mainTabId: 'main',
        panes: [{ tabs: [
          { id: 'other', type: 'claude-chat', sessionId: 'other' },
          { id: 'main', type: 'codex-chat', sessionId: 'archived' }
        ] }]
      }
    }]
  })
}))

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function openTask(archiveCodexTranscript: ReturnType<typeof vi.fn>) {
  const scrollbackLoad = vi.fn().mockResolvedValue('saved scrollback')
  vi.stubGlobal('api', { archiveCodexTranscript, scrollbackLoad })
  render(<ArchivedView target={{ kind: 'task', projectId: 'p', id: 't' }} />)
  return scrollbackLoad
}

it('reads the main Codex thread with turns and displays its conversation in Done', async () => {
  const read = vi.fn((threadId: string) => readCodexTranscript({
    executable: path.resolve('tests/helpers/fake-codex.mjs'),
    wrap: (file, args) => ({ file: process.execPath, args: [file, ...args] }),
    cwd: process.cwd(), env: process.env, log: () => {}
  }, threadId))
  const scrollback = openTask(read)
  expect(read).toHaveBeenCalledWith('archived', 'p')
  await screen.findByText('saved question')
  await screen.findByText('saved answer')
  expect(scrollback).not.toHaveBeenCalled()
})

it('falls back to the same tab’s scrollback when the thread is gone', async () => {
  const scrollback = openTask(vi.fn().mockRejectedValue(new Error('thread not found')))
  await screen.findByText('saved scrollback')
  expect(scrollback).toHaveBeenCalledWith('main')
})
