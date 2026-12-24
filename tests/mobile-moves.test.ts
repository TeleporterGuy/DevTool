import { describe, expect, it } from 'vitest'
import { MobileMoveFeed, mobileMoveOf } from '../src/main/mobile/moves'
import type { ProjectMoveView } from '../src/shared/host-move'

function view(extra: Partial<ProjectMoveView> = {}): ProjectMoveView {
  return {
    moveId: 'mv-1', projectId: 'p1', projectName: 'api', from: { kind: 'local' }, to: { kind: 'server', serverId: 's1' },
    fromName: 'This Mac', toName: 'Lab', state: 'waiting', phase: 'waiting', targetPath: '~/code/api',
    progress: null, working: [], forced: false, warnings: [], startedAt: 1, updatedAt: 2,
    ...extra
  }
}

describe('mobile project moves (SPEC.md §8.30)', () => {
  it('maps each state to the wire entry', () => {
    expect(mobileMoveOf(view({ working: [{ taskId: 't1', name: 'fix' }, { taskId: 't2', name: 'docs' }] })))
      .toEqual({ id: 'mv-1', projectId: 'p1', projectName: 'api', from: 'This Mac', to: 'Lab', state: 'waiting', working: 2, updatedAt: 2 })
    expect(mobileMoveOf(view({ state: 'sending', phase: 'sending', progress: { unit: 'bytes', done: 459, total: 1000 } })).percent).toBe(45)
    expect(mobileMoveOf(view({ state: 'applying', phase: 'applying', progress: { unit: 'steps', done: 11, total: 11 } })).percent).toBe(100)
    // No total yet: no percent; a percent only while sending or applying.
    expect('percent' in mobileMoveOf(view({ state: 'sending', phase: 'sending', progress: { unit: 'bytes', done: 0, total: 0 } }))).toBe(false)
    expect('percent' in mobileMoveOf(view({ state: 'paused', phase: 'sending', progress: { unit: 'bytes', done: 5, total: 10 } }))).toBe(false)
    expect(mobileMoveOf(view({ state: 'paused', phase: 'sending', pausedReason: 'Lab is offline.' })).message).toBe('Lab is offline.')
    const failed = mobileMoveOf(view({ state: 'failed', phase: 'applying', error: { step: 'applying', message: '\nclone failed:\nfatal: no access', rollback: 'done' } }))
    expect(failed.message).toBe('clone failed:')
    expect(mobileMoveOf(view({ state: 'cancelled', phase: 'sending', error: { step: 'sending', message: 'x'.repeat(2000), rollback: 'done' } })).message).toHaveLength(1000)
    const done = mobileMoveOf(view({ state: 'done', phase: 'switching', working: [{ taskId: 't1', name: 'fix' }] }))
    expect(done).toEqual({ id: 'mv-1', projectId: 'p1', projectName: 'api', from: 'This Mac', to: 'Lab', state: 'done', updatedAt: 2 })
  })

  it('sends nothing until a desktop attaches its moves, then leaves hidden projects out', () => {
    const feed = new MobileMoveFeed()
    let calls = 0
    const stop = feed.subscribe(() => { calls++ })
    expect(feed.peek()).toEqual([])
    feed.attach({ list: () => [view(), view({ moveId: 'mv-2', projectId: 'p2' })], hidden: (id) => id === 'p2' })
    expect(calls).toBe(1)
    expect(feed.peek().map(m => m.id)).toEqual(['mv-1'])
    feed.changed()
    expect(calls).toBe(2)
    stop()
    feed.changed()
    expect(calls).toBe(2)
  })
})
