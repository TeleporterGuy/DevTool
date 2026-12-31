// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyArchive, type ProjectArchive } from '../src/shared/archive'
import { singlePane } from '../src/shared/streams'
import { createMainStream, type Project, type Task } from '../src/shared/types'

const app = vi.hoisted(() => ({
  config: { enableClaude: true, enableCodex: true, enablePi: false, enableGemini: false },
  switchToTask: vi.fn(), unsnoozeTask: vi.fn(), archiveTask: vi.fn()
}))
const store = vi.hoisted(() => ({ archive: null as unknown }))
vi.mock('../src/renderer/context/AppContext', () => ({ useApp: () => app }))
vi.mock('../src/renderer/hooks/archiveStore', () => ({ useProjectArchive: () => store.archive }))

import { PlansCard, ReviewStoppedBar } from '../src/renderer/components/desk/DeskPlans'
import ReviewPicker from '../src/renderer/components/desk/ReviewPicker'

const task = (id: string, extra: Partial<Task> = {}): Task =>
  ({ id, name: id, panes: singlePane([{ id: `${id}-tab`, type: 'claude-chat' as const, title: 'Claude', sessionId: `${id}-s` }]), ...extra })
const project = (...tasks: Task[]): Project => ({ id: 'p', name: 'p', directory: '/tmp/p', streams: [createMainStream('p', tasks)] })
const card = (p: Project) => render(<PlansCard project={p} statuses={{}} statusSince={{}} now={0} />)

const from = { delegatedFrom: { taskId: 'boss', name: 'Billing' } }
const plan = project(
  task('boss', { name: 'Billing' }),
  task('settings', { ...from, after: [{ taskId: 'api', name: 'api', state: 'landed' }], autopilot: { phase: 'reviewing', reviewers: ['codex'], reviewer: 'codex', reviews: 1 } }),
  task('emails', { ...from, after: [{ taskId: 'settings', name: 'settings' }], queued: { prompt: 'Send emails', at: 1 }, autopilot: { phase: 'working', reviewers: ['codex'] } })
)

describe('PlansCard', () => {
  const api = { planStepAdd: vi.fn(), planStepEdit: vi.fn(), taskReviewAgain: vi.fn() }
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: typeof api }).api = api
    api.planStepAdd.mockResolvedValue({ ok: true, taskId: 'n' })
    api.planStepEdit.mockResolvedValue({ ok: true, taskId: 'emails' })
    api.taskReviewAgain.mockResolvedValue({ ok: true })
    store.archive = { ...emptyArchive(), tasks: [{ task: task('api', { ...from, landedCommits: ['c'] }), streamId: 'main-p', streamName: 'main', dir: '/tmp/p', archivedAt: 1 }] } satisfies ProjectArchive
  })
  afterEach(cleanup)

  it('lists the steps in order with where each is', () => {
    card(plan)
    const rows = screen.getAllByTestId(/^plan-step-/)
    expect(rows.map(row => row.textContent)).toEqual([
      expect.stringContaining('landed'),
      expect.stringContaining('Codex reviewing (2 of 3)'),
      expect.stringContaining('after settings')
    ])
    expect(screen.getByText('1 of 3 done')).toBeTruthy()
  })

  it('starts, edits and cancels only a step that has not started', async () => {
    card(plan)
    fireEvent.click(screen.getByText('Start now'))
    expect(app.unsnoozeTask).toHaveBeenCalledWith('p', 'emails')
    fireEvent.click(screen.getByText('Edit'))
    const prompt = screen.getByTestId('plan-step-prompt')
    expect((prompt as HTMLTextAreaElement).value).toBe('Send emails')
    fireEvent.change(prompt, { target: { value: 'Send fewer emails' } })
    fireEvent.click(screen.getByTestId('review-by-claude'))
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => expect(api.planStepEdit).toHaveBeenCalledWith('p', 'emails', {
      prompt: 'Send fewer emails', after: ['settings'], review: { reviewers: ['codex', 'claude'], rounds: 3 }
    }))
  })

  it('adds a step after the last one, reviewed as the project says unless picked', async () => {
    card(plan)
    fireEvent.click(screen.getByText('Add step'))
    fireEvent.change(screen.getByTestId('plan-step-prompt'), { target: { value: 'Write docs' } })
    fireEvent.click(screen.getAllByText('Add step').at(-1)!)
    await waitFor(() => expect(api.planStepAdd).toHaveBeenCalledWith('p', { prompt: 'Write docs', after: ['emails'], agent: 'claude' }))
  })

  it('says a finished step still has to land', () => {
    card(project(task('a', { finished: { at: 1 } }), task('b', { after: [{ taskId: 'a', name: 'a' }], queued: { prompt: 'x', at: 1 } })))
    expect(screen.getByText('finished: Done lands it')).toBeTruthy()
  })

  it('says why a step is on hold and lets it start anyway', () => {
    card(project(task('b', { after: [{ taskId: 'a', name: 'a', state: 'closed' }], queued: { prompt: 'x', at: 1 } })))
    expect(screen.getByText('“a” closed without landing')).toBeTruthy()
    expect(screen.getByText('Start anyway')).toBeTruthy()
  })

  it('offers more reviews over a task stopped with findings, and only then', async () => {
    const stopped = task('t', { autopilot: { phase: 'stopped', reviewers: ['codex'], reviews: 3, findings: '- a bug' } })
    const { rerender } = render(<ReviewStoppedBar project={plan} task={stopped} />)
    fireEvent.click(screen.getByText('Show findings'))
    expect(screen.getByText('- a bug')).toBeTruthy()
    fireEvent.click(screen.getByTestId('desk-review-again'))
    await waitFor(() => expect(api.taskReviewAgain).toHaveBeenCalledWith('p', 't'))
    rerender(<ReviewStoppedBar project={plan} task={task('t', { autopilot: { phase: 'stopped', reason: 'You stopped it' } })} />)
    expect(screen.queryByTestId('desk-review-stopped')).toBeNull()
  })
})

describe('ReviewPicker', () => {
  afterEach(cleanup)
  it('keeps the order picked, the user last, and shows one since turned off', () => {
    const onChange = vi.fn()
    render(<ReviewPicker value={{ reviewers: ['pi', 'you'], rounds: 3 }} agents={['claude', 'codex']} onChange={onChange} />)
    expect(screen.getByTestId('review-by-pi').textContent).toContain('Pi (off)')
    fireEvent.click(screen.getByTestId('review-by-claude'))
    expect(onChange).toHaveBeenCalledWith({ reviewers: ['pi', 'claude', 'you'], rounds: 3 })
  })
})
