import { describe, expect, it } from 'vitest'
import { emptyArchive, type ProjectArchive } from '../src/shared/archive'
import { queuedLine, queuedTasksToStart } from '../src/shared/queued-tasks'
import { taskForOtherProject, taskProjectMoveBlocker } from '../src/shared/task-project-move'
import { afterCycle, afterTask, markAfters, planMoveBlocker, resolveAfter, taskPlans } from '../src/shared/task-plan'
import { automaticReview, normalizeReview, projectReview, reviewOf, reviewersText } from '../src/shared/review'
import { findTaskInProject, singlePane, taskMoveBlocker } from '../src/shared/streams'
import { createMainStream, type Project, type Task } from '../src/shared/types'

function task(id: string, extra: Partial<Task> = {}): Task {
  return { id, name: id, panes: singlePane([{ id: `${id}-tab`, type: 'claude-chat' as const, title: 'Claude', sessionId: `${id}-s` }]), ...extra }
}
const queued = (id: string, after: string[], extra: Partial<Task> = {}): Task =>
  task(id, { queued: { prompt: `do ${id}`, at: 1 }, after: after.map(taskId => ({ taskId, name: taskId })), ...extra })
const project = (...tasks: Task[]): Project => ({ id: 'p', name: 'p', directory: '/tmp/p', streams: [createMainStream('p', tasks)] })
const archive = (...tasks: Task[]): ProjectArchive => ({
  ...emptyArchive(),
  tasks: tasks.map((t, i) => ({ task: t, streamId: 'main-p', streamName: 'main', dir: '/tmp/p', archivedAt: i + 1 }))
})
const stateOf = (p: Project, closed: ProjectArchive = emptyArchive()) => findTaskInProject(markAfters(p, () => closed), 'b')?.after?.[0].state

describe('starting after other tasks', () => {
  it('waits for the landing, not for the agent to go quiet', () => {
    expect(stateOf(project(task('a'), queued('b', ['a'])))).toBeUndefined()
    expect(stateOf(project(task('a', { landedCommits: ['c1'] }), queued('b', ['a'])))).toBe('landed')
    // Landed along the way, Autopilot still at work on it.
    expect(stateOf(project(task('a', { landedCommits: ['c1'], autopilot: { phase: 'working' } }), queued('b', ['a'])))).toBeUndefined()
  })

  it('does not count what it had landed before the link was made', () => {
    const a = task('a', { landedCommits: ['c1'] })
    const b = queued('b', [], { after: [afterTask(a)] })
    expect(stateOf(project(a, b))).toBeUndefined()
    expect(stateOf(project({ ...a, landedCommits: ['c1', 'c2'] }, b))).toBe('landed')
  })

  it('reads a closed task from the archive: landed, dropped, never started, or gone', () => {
    const p = project(queued('b', ['a']))
    expect(stateOf(p, archive(task('a', { landedCommits: ['c1'] })))).toBe('landed')
    expect(stateOf(p, archive(task('a')))).toBe('landed')
    expect(stateOf(p, archive(task('a', { closedUnlanded: true })))).toBe('closed')
    expect(stateOf(p, archive(task('a', { queued: { prompt: 'x', at: 1 } })))).toBe('closed')
    expect(stateOf(p)).toBe('removed')
  })

  it('keeps landed once seen, and takes closed back when the task reopens', () => {
    const landed = project(queued('b', ['a'], { after: [{ taskId: 'a', name: 'a', state: 'landed' }] }))
    expect(markAfters(landed, () => emptyArchive())).toBe(landed)
    const held = queued('b', ['a'], { after: [{ taskId: 'a', name: 'a', state: 'closed' }] })
    expect(stateOf(project(task('a'), held))).toBeUndefined()
  })

  it('follows a renamed task', () => {
    const marked = markAfters(project(task('a', { name: 'Settings UI' }), queued('b', ['a'])), () => emptyArchive())
    expect(queuedLine(findTaskInProject(marked, 'b')!)).toBe('Queued · starts after Settings UI')
  })

  it('starts a task only once all it waits for landed, or when told to', () => {
    const ids = (p: Project) => queuedTasksToStart(p, () => null).map(t => t.id)
    const b = queued('b', ['a', 'x'], { after: [{ taskId: 'a', name: 'a', state: 'landed' }, { taskId: 'x', name: 'x' }] })
    expect(ids(project(b))).toEqual([])
    expect(ids(project({ ...b, after: b.after!.map(l => ({ ...l, state: 'landed' as const })) }))).toEqual(['b'])
    expect(ids(project({ ...b, queued: { ...b.queued!, now: true } }))).toEqual(['b'])
  })

  it('does not wait for the folder when it gets a worktree of its own', () => {
    const busy = task('busy')
    const working = (tabId: string) => (tabId === 'busy-tab' ? 'working' as const : null)
    expect(queuedTasksToStart(project(busy, queued('b', [])), working)).toEqual([])
    expect(queuedTasksToStart(project(busy, queued('b', [], { ownWorktree: true })), working).map(t => t.id)).toEqual(['b'])
  })

  it('says what it waits for', () => {
    expect(queuedLine(queued('b', ['a', 'x']))).toBe('Queued · starts after a and x')
    expect(queuedLine(queued('b', ['a'], { after: [{ taskId: 'a', name: 'a', state: 'closed' }] }))).toBe('On hold · “a” closed without landing')
    expect(queuedLine(queued('b', []))).toContain('when the other agents here finish')
  })

  it('refuses circles, unknown tasks and ones that closed without landing', () => {
    const p = project(task('a'), queued('b', ['a']), queued('c', ['b']))
    expect(afterCycle(p, 'b', 'c')).toBe(true)
    expect(afterCycle(p, 'c', 'a')).toBe(false)
    expect(resolveAfter(p, ['c'], () => emptyArchive(), 'stream:main-p', 'b')).toMatchObject({ ok: false })
    expect(resolveAfter(p, ['nope'], () => emptyArchive(), 'stream:main-p')).toMatchObject({ ok: false })
    expect(resolveAfter(p, ['z'], () => archive(task('z', { closedUnlanded: true })), 'stream:main-p')).toMatchObject({ ok: false })
    expect(resolveAfter(p, ['z', 'c'], () => archive(task('z')), 'stream:main-p')).toEqual({ ok: true, after: [{ taskId: 'z', name: 'z', state: 'landed' }, { taskId: 'c', name: 'c' }] })
  })
})

describe('where the steps land', () => {
  const child = { delegatedFrom: { taskId: 'boss', name: 'Boss', parentBranch: 'main--boss' } }

  it('only takes tasks that land where the new one starts from', () => {
    const p = project(task('boss'), task('sibling', child), task('loose'))
    const into = (ids: string[], target: string) => resolveAfter(p, ids, () => archive(task('done', { ...child, landedCommits: ['c'] })), target).ok
    expect(into(['sibling', 'done'], 'branch:main--boss')).toBe(true)
    expect(into(['loose'], 'branch:main--boss')).toBe(false)
    expect(into(['sibling'], 'stream:main-p')).toBe(false)
    expect(into(['done'], 'stream:main-p')).toBe(false)
    expect(into(['loose', 'boss'], 'stream:main-p')).toBe(true)
  })

  it('keeps a task a step waits for, and the waiting step, where they are', () => {
    const p = project(task('a'), queued('b', ['a']))
    const other = { id: 's2', name: '2', tasks: [] }
    for (const id of ['a', 'b']) {
      const t = findTaskInProject(p, id)!
      expect(taskProjectMoveBlocker(p, t)).toBeTruthy()
      expect(taskMoveBlocker(t, p.streams[0], other)).toBe(planMoveBlocker(p, t))
    }
    const landed = project(task('a'), queued('b', ['a'], { after: [{ taskId: 'a', name: 'a', state: 'landed' }] }))
    expect(planMoveBlocker(landed, findTaskInProject(landed, 'a')!)).toBeNull()
  })

  it('drops the plan of a task that goes to another project', () => {
    expect(taskForOtherProject(task('b', { after: [{ taskId: 'a', name: 'a', state: 'landed' }], closedUnlanded: true }))).toEqual(task('b'))
  })
})

describe('taskPlans', () => {
  it('puts the steps in order under the task that made them, closed ones included', () => {
    const from = { delegatedFrom: { taskId: 'boss', name: 'Billing' } }
    const p = project(task('boss', { name: 'Billing' }), queued('d', ['c'], from), queued('c', ['b'], from), task('b', { ...from, after: [{ taskId: 'a', name: 'a', state: 'landed' }] }), task('loose'))
    const plans = taskPlans(p, archive(task('a', { ...from, landedCommits: ['c1'] })))
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ id: 'boss', name: 'Billing' })
    expect(plans[0].steps.map(s => [s.task.id, !!s.done])).toEqual([['a', true], ['b', false], ['c', false], ['d', false]])
  })

  it('leaves out finished plans and tasks nobody put in order', () => {
    const from = { delegatedFrom: { taskId: 'boss', name: 'Boss' } }
    expect(taskPlans(project(task('boss'), task('x', from), task('y', from)), null)).toEqual([])
    expect(taskPlans(project(task('boss')), archive(task('a'), task('b', { after: [{ taskId: 'a', name: 'a', state: 'landed' }] })))).toEqual([])
  })
})

describe('review settings', () => {
  it('picks an agent that did not write the code, else its author', () => {
    expect(automaticReview('claude', ['claude', 'codex']).reviewers).toEqual(['codex'])
    expect(automaticReview('codex', ['claude', 'codex']).reviewers).toEqual(['claude'])
    expect(automaticReview('claude', ['claude']).reviewers).toEqual(['claude'])
    expect(automaticReview('claude', []).reviewers).toEqual(['claude'])
  })

  it('takes the project\'s over that, an empty list included', () => {
    expect(projectReview({ review: { reviewers: [], rounds: 3 } }, 'claude', ['codex']).reviewers).toEqual([])
    expect(projectReview({}, 'claude', ['codex']).reviewers).toEqual(['codex'])
  })

  it('cleans what it is given: known ones once, you last, sane rounds', () => {
    expect(normalizeReview({ reviewers: ['you', 'codex', 'x', 'codex'], rounds: 99 })).toEqual({ reviewers: ['codex', 'you'], rounds: 10 })
    expect(reviewOf({ review: true })).toEqual({ reviewers: ['codex'], rounds: 3 })
    expect(reviewersText(['codex', 'claude', 'you'])).toBe('Codex, then Claude, then you')
  })
})
