import { describe, expect, it, vi } from 'vitest'
import { TaskTitles, conversationDigest, saidInChat, saidInTranscript, type TaskTitlesDeps } from '../src/main/task-titles'
import { markAutoTitle, parseTaskTitles, renameTaskIfStill, settleAutoTitle } from '../src/shared/task-name'
import type { ChatItem } from '../src/shared/claude-chat'
import { createMainStream, type ProjectsData, type Tab, type Task } from '../src/shared/types'

const tab: Tab = { id: 'tab', type: 'claude-chat', title: 'Claude', sessionId: 's1' }
const data = (over: Partial<Task> = {}): ProjectsData => ({
  projects: [{ id: 'p', name: 'p', directory: '/p', streams: [createMainStream('p', [{ id: 't', name: 'Old', panes: [{ id: 'pane', tabs: [tab], activeTabId: 'tab', size: 1 }] as unknown as Task['panes'], mainTabId: 'tab', ...over }])] }],
  tags: [], projectOrder: ['p'], pinnedItems: []
})
const taskOf = (d: ProjectsData): Task => d.projects[0].streams[0].tasks[0]
const user = (text: string): ChatItem => ({ kind: 'user', id: text, text, images: 0 })
const agent = (text: string): ChatItem => ({ kind: 'text', id: text, text })

function setup(initial: ProjectsData, over: Partial<TaskTitlesDeps> = {}) {
  let store = initial
  const deps: TaskTitlesDeps = {
    peek: () => store,
    commit: (next) => { store = next },
    chatItems: () => [user('Fix it'), agent('The relay drops on sleep. The key is hunter2.')],
    transcript: async () => [],
    activityOf: () => undefined,
    redact: (text) => text.replaceAll('hunter2', '***'),
    suggest: vi.fn(async () => ['Relay drops on sleep']),
    improve: vi.fn(async () => 'Relay drops on sleep'),
    log: () => {},
    ...over
  }
  return { titles: new TaskTitles(deps), deps, task: () => taskOf(store) }
}

describe('parseTaskTitles', () => {
  it('reads one title a line, without numbering, repeats or the current one', () => {
    expect(parseTaskTitles('1. Relay reconnect\n- "Mac sleep drops relay"\n\nrelay reconnect\nOld\n2) Wake fix\nFourth', 'old'))
      .toEqual(['Relay reconnect', 'Mac sleep drops relay', 'Wake fix'])
  })
})

describe('the automatic title mark', () => {
  it('follows the first title and goes with the retitle', () => {
    const named = renameTaskIfStill(markAutoTitle(data(), 't', 'Old'), 't', 'Old', 'First title')
    expect(taskOf(named)).toMatchObject({ name: 'First title', autoTitle: 'First title' })
    const settled = taskOf(settleAutoTitle(named, 't', 'Better title'))
    expect(settled.name).toBe('Better title')
    expect(settled).not.toHaveProperty('autoTitle')
  })

  it('never replaces a name chosen by hand', () => {
    const settled = taskOf(settleAutoTitle(data({ name: 'Mine', autoTitle: 'Old' }), 't', 'Better title'))
    expect(settled.name).toBe('Mine')
  })
})

describe('conversationDigest', () => {
  it('keeps the first request and the newest messages', () => {
    const said = [{ who: 'user' as const, text: 'First' }, ...Array.from({ length: 40 }, (_, i) => ({ who: 'agent' as const, text: `${i} ${'x'.repeat(900)}` }))]
    const digest = conversationDigest(said)
    expect(digest.startsWith('User: First\n\n[…]')).toBe(true)
    expect(digest).toContain('Agent: 39 ')
    expect(digest).not.toContain('Agent: 5 ')
    expect(digest.length).toBeLessThan(10_000)
  })

  it('leaves out tools, sub-agents and notes typed by nobody', () => {
    expect(saidInTranscript([
      { type: 'user', message: { content: 'Do it' } },
      { type: 'user', message: { content: '<task-notification>done</task-notification>' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }, { type: 'text', text: 'Done.' }] } },
      { type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'text', text: 'sub' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'out' }] } }
    ])).toEqual([{ who: 'user', text: 'Do it' }, { who: 'agent', text: 'Done.' }])
    expect(saidInChat([user('Hi'), { kind: 'thinking', id: 'x', text: 'hm' }, agent('Hello')])).toHaveLength(2)
  })
})

describe('TaskTitles', () => {
  it('offers titles from the conversation, secrets masked', async () => {
    const { titles, deps } = setup(data())
    expect(await titles.choices('p', 't')).toEqual({ ok: true, titles: ['Relay drops on sleep'] })
    expect(deps.suggest).toHaveBeenCalledWith('Old', 'User: Fix it\n\nAgent: The relay drops on sleep. The key is ***.', 'claude')
  })

  it('uses the conversation’s agent for choices and the first answer', async () => {
    const initial = data({ autoTitle: 'Old' })
    taskOf(initial).panes[0].tabs = [{ ...tab, type: 'codex-chat' }]
    const { titles, deps } = setup(initial)
    await titles.choices('p', 't')
    await titles.turnEnded('tab')
    expect(deps.suggest).toHaveBeenCalledWith('Old', expect.any(String), 'codex')
    expect(deps.improve).toHaveBeenCalledWith('Old', expect.any(String), 'codex')
  })

  it('masks a secret that a cut would split', async () => {
    // The first message is cut at 2000 characters, later ones at 700.
    const { titles, deps } = setup(data(), {
      chatItems: () => [user(`${'a'.repeat(1996)}hunter2 ${'b'.repeat(50)}`), agent(`${'c'.repeat(696)}hunter2 ${'d'.repeat(50)}`)]
    })
    await titles.choices('p', 't')
    const sent = vi.mocked(deps.suggest).mock.calls[0][1]
    expect(sent).not.toContain('hun')
    expect(sent.match(/\*\*\*/g)).toHaveLength(2)
  })

  it('reads the transcript when the chat is not running, and says why it cannot', async () => {
    const { titles, deps } = setup(data(), { chatItems: () => null, transcript: async () => [{ type: 'user', message: { content: 'From disk' } }] })
    await titles.choices('p', 't')
    expect(deps.suggest).toHaveBeenCalledWith('Old', 'User: From disk', 'claude')
    expect(await setup(data(), { chatItems: () => [] }).titles.choices('p', 't')).toMatchObject({ ok: false })
    expect(await titles.choices('p', 'gone')).toMatchObject({ ok: false })
  })

  it('retitles once after the first answer', async () => {
    const { titles, deps, task } = setup(data({ autoTitle: 'Old' }))
    await Promise.all([titles.turnEnded('tab'), titles.turnEnded('tab')])
    await titles.turnEnded('tab')
    expect(deps.improve).toHaveBeenCalledTimes(1)
    expect(task().name).toBe('Relay drops on sleep')
  })

  it('leaves named tasks alone, and waits for an answer', async () => {
    const named = setup(data())
    await named.titles.turnEnded('tab')
    expect(named.deps.improve).not.toHaveBeenCalled()
    const unanswered = setup(data({ autoTitle: 'Old' }), { chatItems: () => [user('Fix it')] })
    await unanswered.titles.turnEnded('tab')
    expect(unanswered.deps.improve).not.toHaveBeenCalled()
    expect(unanswered.task().autoTitle).toBe('Old')
  })

  it('a rename while the title is being made wins', async () => {
    let store = data({ autoTitle: 'Old' })
    const { titles } = setup(store, {
      peek: () => store,
      commit: (next) => { store = next },
      improve: async () => { store = data({ name: 'Mine' }); return 'Better' }
    })
    await titles.turnEnded('tab')
    expect(taskOf(store).name).toBe('Mine')
  })
})
