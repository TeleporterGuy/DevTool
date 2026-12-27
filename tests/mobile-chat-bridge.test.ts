import { createHash } from 'node:crypto'
import { parseChatArtifactParams } from '../protocol/ts/index.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexPermissions, CodexPermissionsChange } from '../src/shared/codex-permissions'
import { ChatBridge, CHAT_EVENT_INTERVAL_MS, type ChatPhone } from '../src/main/mobile/chat-bridge'
import type { ProjectsData, Tab, WorkspaceConfig } from '../src/shared/types'
import type { ChatItem, ChatPrompt, ChatState, ChatTask } from '../src/shared/claude-chat'
import type { AppMessage, ChatParams, ChatViewEvent } from '../protocol/ts/index.ts'
import { FakeChats } from './helpers/fake-chats'
import { fixtureProject } from './helpers/streams-fixtures'

const chatTab: Tab = { id: 'tab-chat', type: 'claude-chat', title: 'Claude', sessionId: 'sess-1' }

function projects(overrides: { hide?: boolean; tabs?: Tab[] } = {}): ProjectsData {
  return {
    projects: [fixtureProject({
      id: 'p1', name: 'api', directory: '/src/api', hideFromMobile: overrides.hide || undefined, aiToolArgs: { claude: '--verbose  --x' },
      tasks: [
        {
          id: 't1', name: 'fix', workspace: { worktreePath: '/wt/fix', relativeProjectPath: 'pkg' } as WorkspaceConfig,
          tabs: { left: overrides.tabs ?? [chatTab, { id: 'tab-term', type: 'terminal', title: 'zsh' }, { id: 'tab-new', type: 'claude-chat', title: 'New' }] },
          activeTab: { left: 'tab-chat' }
        }
      ]
    })],
    tags: [],
    projectOrder: ['p1'],
    pinnedItems: []
  }
}

function text(id: string, value: string, streaming = false): ChatItem {
  return streaming ? { kind: 'text', id, text: value, streaming: true } : { kind: 'text', id, text: value }
}

const bashPrompt: ChatPrompt = { id: 'pr1', kind: 'permission', toolName: 'Bash', input: { command: 'npm test' }, suggestions: [{ type: 'addRules' }] }
const questionPrompt: ChatPrompt = {
  id: 'pr2', kind: 'question', toolName: 'AskUserQuestion',
  input: { questions: [{ question: 'Which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }, { question: 'Tests?', multiSelect: true, options: [{ label: 'unit' }, { label: 'e2e' }] }] }
}
const planPrompt: ChatPrompt = { id: 'pr3', kind: 'plan', toolName: 'ExitPlanMode', input: { plan: '1. do it' } }

describe('ChatBridge', () => {
  let chats: FakeChats
  let data: ProjectsData
  let bridge: ChatBridge
  let phone: ChatPhone & { messages: AppMessage[] }
  let logs: string[]

  beforeEach(() => {
    vi.useFakeTimers()
    chats = new FakeChats()
    data = projects()
    logs = []
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: (m) => logs.push(m)
    })
    phone = makePhone('phone-1')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function makePhone(id: string): ChatPhone & { messages: AppMessage[] } {
    const messages: AppMessage[] = []
    return { id, messages, send: (m) => { messages.push(m); return true } }
  }

  let nextId = 1
  async function req(op: string, params: ChatParams, who = phone): Promise<AppMessage> {
    const id = nextId++
    bridge.request(who, id, op, params)
    await vi.advanceTimersByTimeAsync(0)
    const res = who.messages.find((m) => m.t === 'res' && m.id === id)
    if (!res) throw new Error(`no response to ${op}`)
    return res
  }

  function events(who = phone): ChatViewEvent[] {
    return who.messages.filter((m): m is ChatViewEvent => m.t === 'evt' && m.e === 'chat')
  }

  it('answers not-found for unknown, hidden, non-chat and never-mounted tabs', async () => {
    for (const tabId of ['nope', 'tab-term', 'tab-new']) {
      expect(await req('chat.open', { tabId })).toMatchObject({ ok: false, error: { code: 'not-found' } })
    }
    data = projects({ hide: true })
    expect(await req('chat.open', { tabId: 'tab-chat' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
    expect(chats.runtimes.size).toBe(0)
  })

  it('opens with the config a window would attach, windowed to the last 60 items', async () => {
    const items = Array.from({ length: 70 }, (_, i) => text(`i${i}`, `line ${i}`))
    chats.update('tab-chat', (s) => ({ ...s, items, pending: [bashPrompt], busy: true, turnStartedAt: 5, info: { model: 'opus' } }))
    const res = await req('chat.open', { tabId: 'tab-chat' })
    expect(res).toMatchObject({ ok: true, result: { seq: 0 } })
    const view = (res as { result: { view: { items: { id: string }[]; hasEarlier: boolean; title: string; busy: boolean; model: string; prompts: unknown[] } } }).result.view
    expect(view.items.map((i) => i.id)).toEqual(items.slice(10).map((i) => i.id))
    expect(view).toMatchObject({ hasEarlier: true, title: 'Claude', busy: true, model: 'opus' })
    expect(view.prompts).toEqual([expect.objectContaining({ kind: 'permission', id: 'pr1', summary: 'Bash · npm test', detail: 'npm test', canAlwaysAllow: true })])
    expect(events()).toEqual([])

    // A never-live chat is attached from the stored tab config.
    await req('chat.open', { tabId: 'tab-chat' })
    chats.runtimes.clear()
    data = projects({ tabs: [chatTab] })
    await req('chat.open', { tabId: 'tab-chat' })
    expect(chats.runtimes.get('tab-chat')?.config).toEqual({ cwd: '/wt/fix/pkg', sessionId: 'sess-1', projectId: 'p1', sshConfig: undefined, extraArgs: ['--verbose', '--x'] })
  })

  it('streams diffs: throttled to 4/s, prompts and status at once, seq from the open', async () => {
    chats.update('tab-chat', (s) => ({ ...s, items: [text('a', 'hi')] }))
    await req('chat.open', { tabId: 'tab-chat' })

    // Streaming text: several changes in one interval become one trailing event.
    chats.update('tab-chat', (s) => ({ ...s, items: [...s.items, text('b', 'H', true)] }))
    await vi.advanceTimersByTimeAsync(0)
    chats.update('tab-chat', (s) => ({ ...s, items: [s.items[0], text('b', 'Hello', true)] }))
    chats.update('tab-chat', (s) => ({ ...s, items: [s.items[0], text('b', 'Hello there', true)] }))
    expect(events()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(CHAT_EVENT_INTERVAL_MS)
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ seq: 1, tabId: 'tab-chat', removes: [], upserts: [{ kind: 'text', id: 'b', markdown: 'Hello there', streaming: true }], prompts: [], busy: false, process: 'idle' })

    // A prompt goes out immediately, carrying any item changes with it.
    chats.update('tab-chat', (s) => ({ ...s, items: [s.items[0], text('b', 'Hello there!')], pending: [bashPrompt], busy: true }))
    expect(events()).toHaveLength(2)
    expect(events()[1]).toMatchObject({ seq: 2, upserts: [{ id: 'b', markdown: 'Hello there!' }], busy: true, prompts: [{ id: 'pr1' }] })
    expect(events()[1].upserts[0]).not.toHaveProperty('streaming')

    // No change, no event.
    chats.update('tab-chat', (s) => ({ ...s }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(events()).toHaveLength(2)

    // /clear: everything sent is removed, the new window upserted.
    chats.update('tab-chat', (s) => ({ ...s, items: [text('z', 'fresh')] }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(events()[2]).toMatchObject({ seq: 3, removes: ['a', 'b'], upserts: [{ id: 'z' }] })

    // Re-opening continues the counter for this session.
    const res = await req('chat.open', { tabId: 'tab-chat' })
    expect(res).toMatchObject({ result: { seq: 3 } })
  })

  it('holds events that arrive while chat.open loads until after its result', async () => {
    let release!: () => void
    chats.holdListen = new Promise((resolve) => { release = resolve })
    bridge.request(phone, 99, 'chat.open', { tabId: 'tab-chat' })
    await vi.advanceTimersByTimeAsync(0)
    chats.update('tab-chat', (s) => ({ ...s, items: [text('a', 'during load')] }))
    chats.update('tab-chat', (s) => ({ ...s, pending: [bashPrompt] }))
    expect(phone.messages).toEqual([])
    chats.holdListen = null
    release()
    await vi.advanceTimersByTimeAsync(1000)
    expect(phone.messages[0]).toMatchObject({ t: 'res', id: 99, ok: true, result: { view: { items: [{ id: 'a' }], prompts: [{ id: 'pr1' }] } } })
    // The view already had everything, so nothing more to send.
    expect(events()).toEqual([])
    chats.update('tab-chat', (s) => ({ ...s, pending: [] }))
    expect(events()).toMatchObject([{ seq: 1, prompts: [] }])
  })

  it('one open chat per phone; close, drop and hiding the project stop streaming', async () => {
    data = projects({ tabs: [chatTab, { id: 'tab-2', type: 'claude-chat', title: 'Two', sessionId: 's2' }] })
    await req('chat.open', { tabId: 'tab-chat' })
    expect(chats.listenerCount('tab-chat')).toBe(1)
    await req('chat.open', { tabId: 'tab-2' })
    expect(chats.listenerCount('tab-chat')).toBe(0)
    expect(chats.listenerCount('tab-2')).toBe(1)
    chats.update('tab-chat', (s) => ({ ...s, pending: [bashPrompt] }))
    expect(events()).toEqual([])

    expect(await req('chat.close', { tabId: 'tab-2' })).toMatchObject({ ok: true, result: {} })
    expect(chats.listenerCount('tab-2')).toBe(0)

    await req('chat.open', { tabId: 'tab-2' })
    bridge.dropPhone(phone.id)
    expect(chats.listenerCount('tab-2')).toBe(0)

    await req('chat.open', { tabId: 'tab-2' })
    data = projects({ hide: true })
    bridge.projectsChanged()
    expect(chats.listenerCount('tab-2')).toBe(0)
  })

  it('a phone whose session ended gets no late result', async () => {
    let release!: () => void
    chats.holdListen = new Promise((resolve) => { release = resolve })
    bridge.request(phone, 7, 'chat.open', { tabId: 'tab-chat' })
    await vi.advanceTimersByTimeAsync(0)
    bridge.dropPhone(phone.id)
    chats.holdListen = null
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(phone.messages).toEqual([])
    expect(chats.listenerCount('tab-chat')).toBe(0)
  })

  it('maps answers exactly as the desktop cards do, and a repeat is gone', async () => {
    chats.update('tab-chat', (s) => ({ ...s, pending: [bashPrompt, questionPrompt, planPrompt] }))

    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr1', answer: { behavior: 'allow', always: true } })).toMatchObject({ ok: true })
    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr1', answer: { behavior: 'allow' } })).toMatchObject({ ok: false, error: { code: 'gone' } })

    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr2', answer: { behavior: 'answers', answers: { 'Which DB?': 'SQLite' } } }))
      .toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr2', answer: { behavior: 'allow' } })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr2', answer: { behavior: 'answers', answers: { 'Which DB?': 'SQLite', 'Tests?': 'unit, e2e' } } }))
      .toMatchObject({ ok: true })

    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr3', answer: { behavior: 'allow' } })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr3', answer: { behavior: 'deny' } })).toMatchObject({ ok: true })

    expect(chats.responses.map((r) => r.response)).toEqual([
      { behavior: 'allow', always: true },
      { behavior: 'allow', updatedInput: { ...questionPrompt.input, answers: { 'Which DB?': 'SQLite', 'Tests?': 'unit, e2e' } } },
      { behavior: 'deny', message: 'Keep planning.' }
    ])

    chats.update('tab-chat', (s) => ({ ...s, pending: [{ ...bashPrompt, id: 'pr4', suggestions: undefined }, planPrompt] }))
    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr4', answer: { behavior: 'allow', always: true } })).toMatchObject({ error: { code: 'bad-request' } })
    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr4', answer: { behavior: 'deny', message: 'use pnpm' } })).toMatchObject({ ok: true })
    expect(await req('chat.answer', { tabId: 'tab-chat', promptId: 'pr3', answer: { behavior: 'approvePlan' } })).toMatchObject({ ok: true })
    expect(chats.responses.slice(3).map((r) => r.response)).toEqual([
      { behavior: 'deny', message: 'use pnpm' },
      { behavior: 'allow', always: false, updatedInput: planPrompt.input }
    ])
  })

  it('send, interrupt, earlier and detail work without the chat open, attaching first', async () => {
    expect(await req('chat.send', { tabId: 'tab-chat', text: 'say hi' })).toMatchObject({ ok: true, result: {} })
    expect(chats.sent).toEqual([{ tabId: 'tab-chat', text: 'say hi' }])
    expect(chats.runtimes.get('tab-chat')?.config.sessionId).toBe('sess-1')
    expect(chats.listenerCount('tab-chat')).toBe(0)

    expect(await req('chat.interrupt', { tabId: 'tab-chat' })).toMatchObject({ ok: true })
    expect(chats.interrupts).toEqual(['tab-chat'])

    const long = 'x'.repeat(20000)
    chats.update('tab-chat', (s: ChatState) => ({
      ...s,
      items: [
        ...Array.from({ length: 150 }, (_, i) => text(`i${i}`, `t${i}`)),
        { kind: 'tool', id: 'tool1', name: 'Bash', label: 'npm test', input: { command: 'npm test' }, status: 'done', result: 'ok' },
        text('long', long)
      ]
    }))
    expect(await req('chat.earlier', { tabId: 'tab-chat', before: 'i120', limit: 100 })).toMatchObject({ ok: true, result: { hasEarlier: true } })
    const earlier = await req('chat.earlier', { tabId: 'tab-chat', before: 'i50' })
    expect((earlier as { result: { items: { id: string }[]; hasEarlier: boolean } }).result).toMatchObject({ hasEarlier: false })
    expect((earlier as { result: { items: unknown[] } }).result.items).toHaveLength(50)
    expect(await req('chat.earlier', { tabId: 'tab-chat', before: 'nope' })).toMatchObject({ ok: false, error: { code: 'not-found' } })

    expect(await req('chat.detail', { tabId: 'tab-chat', itemId: 'tool1' })).toMatchObject({ ok: true, result: { kind: 'tool', input: '{\n  "command": "npm test"\n}', result: 'ok' } })
    expect(await req('chat.detail', { tabId: 'tab-chat', itemId: 'long' })).toMatchObject({ ok: true, result: { kind: 'text', markdown: long } })
    expect(await req('chat.detail', { tabId: 'tab-chat', itemId: 'nope' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('chat.earlier extends the open window, so changes to those items stream too', async () => {
    chats.update('tab-chat', (s) => ({ ...s, items: Array.from({ length: 80 }, (_, i) => text(`i${i}`, `t${i}`)) }))
    await req('chat.open', { tabId: 'tab-chat' })
    // i5 is outside the window: its change is not sent.
    chats.update('tab-chat', (s) => ({ ...s, items: s.items.map((it) => (it.id === 'i5' ? text('i5', 'edited') : it)) }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(events()).toEqual([])
    await req('chat.earlier', { tabId: 'tab-chat', before: 'i20' })
    chats.update('tab-chat', (s) => ({ ...s, items: s.items.map((it) => (it.id === 'i5' ? text('i5', 'edited again') : it)) }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(events()).toMatchObject([{ upserts: [{ id: 'i5', markdown: 'edited again' }], removes: [] }])
  })

  it('starts nothing in a moving project: sends refused, a stopped chat stays stopped (§8.30)', async () => {
    const asked: string[] = []
    const reason = 'This project is moving to another host; nothing new starts in it until the move ends.'
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: () => {},
      // As HostMoves.tabStartRefusal: `always` refuses a live tab too, else only one with no process.
      startRefusal: (tabId, always) => { asked.push(`${tabId}:${always}`); return always || !chats.runtimes.has(tabId) ? reason : null }
    })
    expect(await req('chat.open', { tabId: 'tab-chat' })).toEqual({ t: 'res', id: expect.any(Number), ok: false, error: { code: 'unsupported', message: reason } })
    expect(chats.runtimes.size).toBe(0)
    chats.update('tab-chat', (s) => ({ ...s, busy: true }))
    expect(await req('chat.open', { tabId: 'tab-chat' })).toMatchObject({ ok: true })
    expect(await req('chat.interrupt', { tabId: 'tab-chat' })).toMatchObject({ ok: true })
    expect(await req('chat.send', { tabId: 'tab-chat', text: 'hi' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: reason } })
    expect(chats.sent).toEqual([])
    expect(await req('chat.close', { tabId: 'tab-chat' })).toMatchObject({ ok: true })
    expect(asked).toEqual(['tab-chat:false', 'tab-chat:false', 'tab-chat:false', 'tab-chat:true'])
  })

  it('tells the host about a phone Stop before interrupting (Autopilot hands the task back)', async () => {
    const order: string[] = []
    const interrupt = chats.interrupt.bind(chats)
    chats.interrupt = async (tabId: string) => { order.push(`interrupt:${tabId}`); await interrupt(tabId) }
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: () => {},
      onInterrupt: (tabId) => order.push(`stop:${tabId}`)
    })
    expect(await req('chat.interrupt', { tabId: 'tab-chat' })).toMatchObject({ ok: true })
    expect(order).toEqual(['stop:tab-chat', 'interrupt:tab-chat'])
  })

  it('reports the open tab per phone and announces phone sends before they happen (push, §7.6)', async () => {
    const sends: string[] = []
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: () => {},
      onPhoneSend: (phoneId, tabId) => sends.push(`${phoneId}:${tabId}:${chats.sent.length}`)
    })
    expect(bridge.openTab('phone-1')).toBeNull()
    await req('chat.open', { tabId: 'tab-chat' })
    expect(bridge.openTab('phone-1')).toBe('tab-chat')
    await req('chat.send', { tabId: 'tab-chat', text: 'hi' })
    expect(sends).toEqual(['phone-1:tab-chat:0'])
    bridge.dropPhone('phone-1')
    expect(bridge.openTab('phone-1')).toBeNull()
  })

  it('starts a task.new chat: attaches, applies the mode, then sends as the phone (§8.4)', async () => {
    const sends: string[] = []
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: () => {},
      onPhoneSend: (phoneId, tabId) => sends.push(`${phoneId}:${tabId}:${chats.modes.length}`)
    })
    await bridge.startTask('phone-1', 'tab-chat', 'Fix the login', 'plan')
    expect(chats.runtimes.get('tab-chat')?.config.sessionId).toBe('sess-1')
    expect(chats.modes).toEqual([{ tabId: 'tab-chat', mode: 'plan' }])
    expect(chats.sent).toEqual([{ tabId: 'tab-chat', text: 'Fix the login' }])
    expect(sends).toEqual(['phone-1:tab-chat:1'])

    await bridge.startTask('phone-1', 'tab-chat', 'Again')
    expect(chats.modes).toHaveLength(1)
    expect(chats.settings).toEqual([])
    await bridge.startTask('phone-1', 'tab-chat', 'On Opus', undefined, undefined, 'opus')
    expect(chats.settings).toEqual([{ tabId: 'tab-chat', model: 'opus' }])
    await expect(bridge.startTask('phone-1', 'nope', 'x')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('makes a task\'s own worktree before its chat starts, and stops on a git failure', async () => {
    // t1's stream as a new worktree stream: t1 is still to get a worktree of its own.
    data = { ...data, projects: data.projects.map(p => ({ ...p, streams: p.streams.map(s => (s.workspace ? { ...s, taskWorktrees: true as const } : s)) })) }
    const own: WorkspaceConfig = { worktreePath: '/wt/fix--task', branchName: 'fix--task', baseBranch: 'fix', relativeProjectPath: 'pkg' }
    const asked: string[] = []
    let fail = false
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: () => {},
      worktrees: {
        ensure: async (projectId, taskId) => {
          asked.push(`${projectId}:${taskId}`)
          if (fail) return { status: 'failed', error: 'git said no' }
          data = { ...data, projects: data.projects.map(p => ({ ...p, streams: p.streams.map(s => ({ ...s, tasks: s.tasks.map(t => (t.id === taskId ? { ...t, workspace: own } : t)) })) })) }
          return { status: 'ready', workspace: own }
        }
      }
    })

    fail = true
    await expect(bridge.startTask('phone-1', 'tab-chat', 'Go')).rejects.toMatchObject({ code: 'internal' })
    expect(chats.runtimes.has('tab-chat')).toBe(false)

    fail = false
    await bridge.startTask('phone-1', 'tab-chat', 'Go')
    expect(chats.runtimes.get('tab-chat')?.config.cwd).toBe('/wt/fix--task/pkg')
    // Made once: the task has its worktree from then on.
    await req('chat.open', { tabId: 'tab-chat' })
    expect(asked).toEqual(['p1:t1', 'p1:t1'])
  })

  it('sends the pickers and meter the composer shows, labelled the same way', async () => {
    const models = [
      { value: 'default', displayName: 'Default (recommended)' },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Most capable', supportedEffortLevels: ['low', 'high'] },
      { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku 4.5' }
    ]
    chats.update('tab-chat', (s) => ({
      ...s,
      models,
      info: { model: 'claude-opus-5-5', applied: { model: 'claude-opus-5-5', effort: 'high' } },
      usage: { contextTokens: 48_123.4, contextMax: 200_000, costUsd: 1.374, fiveHour: { utilization: 41.6, resetsAt: '2026-10-03T14:30:00Z' }, sevenDay: { utilization: 7 } }
    }))
    const res = await req('chat.open', { tabId: 'tab-chat' })
    const view = (res as { result: { view: Record<string, unknown> } }).result.view
    expect(view.settings).toEqual({
      modelName: 'Opus 5.5',
      models: [{ value: 'opus', label: 'Opus 5.5', description: 'Most capable' }, { value: 'haiku', label: 'Haiku 4.5' }],
      defaultEffort: 'high',
      efforts: ['low', 'high']
    })
    expect(view.usage).toEqual({
      contextTokens: 48_123, contextMax: 200_000, costCents: 137,
      fiveHour: { used: 42, resetsAt: Date.parse('2026-10-03T14:30:00Z') }, sevenDay: { used: 7 }
    })

    // A picked model reports its wire id once the session starts; the phone gets the row's value.
    chats.update('tab-chat', (s) => ({ ...s, info: { model: 'claude-haiku-4-5-20251001', modelPicked: true, effort: 'low', applied: { model: 'claude-haiku-4-5-20251001', effort: 'low' } } }))
    expect(events().at(-1)?.settings).toEqual(expect.objectContaining({ model: 'haiku', modelName: 'Haiku 4.5', effort: 'low', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }))
    expect(events().at(-1)?.settings).not.toHaveProperty('defaultEffort')
  })

  it('chat.settings applies mode, model and effort in the composer order; "" is the default', async () => {
    chats.update('tab-chat', (s) => ({ ...s, models: [{ value: 'opus', displayName: 'Opus', supportedEffortLevels: ['low', 'high'] }, { value: 'haiku', displayName: 'Haiku' }] }))
    expect(await req('chat.settings', { tabId: 'tab-chat', mode: 'plan', model: 'opus', effort: 'high' })).toMatchObject({ ok: true, result: {} })
    expect(chats.modes).toEqual([{ tabId: 'tab-chat', mode: 'plan' }])
    expect(chats.settings).toEqual([{ tabId: 'tab-chat', model: 'opus' }, { tabId: 'tab-chat', effort: 'high' }])

    expect(await req('chat.settings', { tabId: 'tab-chat', model: '', effort: '' })).toMatchObject({ ok: true })
    expect(chats.settings.slice(2)).toEqual([{ tabId: 'tab-chat', model: undefined }, { tabId: 'tab-chat', effort: undefined }])

    expect(await req('chat.settings', { tabId: 'tab-chat', model: 'gpt' })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    // Haiku lists no levels, so the fallback list applies; Opus takes only low and high.
    expect(await req('chat.settings', { tabId: 'tab-chat', model: 'opus', effort: 'max' })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await req('chat.settings', { tabId: 'nope', mode: 'plan' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('only serves completed local DevTool artifacts and skips unchanged bytes', async () => {
    const key = 'local-' + 'a'.repeat(48)
    const url = 'devtool-artifact://' + key + '/'
    const tool = { kind: 'tool', id: 'a', name: 'mcp__devtool__create_artifact', label: 'Preview',
      input: {}, status: 'done', artifact: { url, title: 'Preview' } } as const
    chats.update('tab-chat', (s) => ({ ...s, items: [
      tool,
      { ...tool, id: 'b', artifact: { url: 'http://localhost:3000/', title: 'Project' } },
      { ...tool, id: 'c', name: 'Artifact' },
      { ...tool, id: 'd', status: 'error' }
    ] }))
    let html = '<p>🌍</p>'
    const read = vi.fn(async () => ({ path: '', data: Buffer.from(html).toString('base64') }))
    bridge = new ChatBridge({
      chats, artifacts: { read }, projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: (m) => logs.push(m)
    })
    const tabId = 'tab-chat'
    const open = await req('chat.open', { tabId })
    const items = (open as { result: { view: { items: { artifact?: unknown }[] } } }).result.view.items
    expect(items.map(i => i.artifact)).toEqual([{ key, title: 'Preview' }, undefined, undefined, undefined])
    for (const itemId of ['b', 'c', 'd', 'missing']) {
      expect(await req('chat.artifact', { tabId, itemId })).toMatchObject({ ok: false, error: { code: 'not-found' } })
    }
    expect(read).not.toHaveBeenCalled()
    const known = createHash('sha256').update(html).digest('hex')
    const params = parseChatArtifactParams({ tabId, itemId: 'a', known })
    expect(() => parseChatArtifactParams({ ...params, known: 'invalid' })).toThrow()
    expect(await req('chat.artifact', params)).toMatchObject({ ok: true, result: { digest: known } })
    expect(read).toHaveBeenCalledWith(tabId, url, '')
    html = 'changed'
    expect(await req('chat.artifact', params)).toMatchObject({ ok: true, result: { data: Buffer.from(html).toString('base64') } })
  })

  it('counts tool-result images in the view and serves them with chat.image (§8.9)', async () => {
    const png = Buffer.from('png-bytes').toString('base64')
    chats.update('tab-chat', (s: ChatState) => ({
      ...s,
      items: [
        { kind: 'tool', id: 'shot', name: 'Read', label: 'Read shot.png', input: { file_path: 'shot.png' }, status: 'done', result: '', images: [{ mediaType: 'image/png', data: png }, { mediaType: 'image/jpeg', data: png }] },
        text('t1', 'Here it is')
      ]
    }))
    const open = await req('chat.open', { tabId: 'tab-chat' })
    expect((open as { result: { view: { items: unknown[] } } }).result.view.items[0]).toMatchObject({ kind: 'tool', id: 'shot', images: 2 })

    // Without a codec the op is unsupported; with one, small images go as they are.
    expect(await req('chat.image', { tabId: 'tab-chat', itemId: 'shot', index: 0 })).toMatchObject({ ok: false, error: { code: 'unsupported' } })
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: (m) => logs.push(m),
      images: { decode: () => null }
    })
    expect(await req('chat.image', { tabId: 'tab-chat', itemId: 'shot', index: 1, maxSide: 300 })).toMatchObject({ ok: true, result: { mediaType: 'image/jpeg', data: png } })
    for (const params of [{ itemId: 'shot', index: 2 }, { itemId: 't1', index: 0 }, { itemId: 'nope', index: 0 }]) {
      expect(await req('chat.image', { tabId: 'tab-chat', ...params })).toMatchObject({ ok: false, error: { code: 'not-found' } })
    }
  })

  it('lists the composer\'s / menu with chat.commands, btw and permissions first (§8.14)', async () => {
    expect(await req('chat.commands', { tabId: 'tab-chat' })).toMatchObject({ ok: true })
    expect(chats.runtimes.get('tab-chat')?.config.cwd).toBe('/wt/fix/pkg')
    chats.update('tab-chat', (s) => ({
      ...s,
      commands: [
        { name: 'compact', description: 'Summarize the conversation', argumentHint: '<instructions>' },
        { name: 'permissions', description: 'Manage permissions' },
        { name: 'config', description: 'Open config panel' },
        { name: 'review', description: '' }
      ]
    }))
    expect(await req('chat.commands', { tabId: 'tab-chat' })).toEqual(expect.objectContaining({
      ok: true,
      result: {
        commands: [
          { name: 'btw', description: 'Ask a quick side question — the answer stays out of the conversation', argumentHint: '<question>' },
          { name: 'plugins', description: 'Install, enable and remove Claude Code plugins', terminalOnly: true },
          { name: 'compact', description: 'Summarize the conversation', argumentHint: '<instructions>' },
          { name: 'permissions', description: 'Manage permissions' },
          { name: 'config', description: 'Open config panel', terminalOnly: true },
          { name: 'review' }
        ]
      }
    }))
    expect(await req('chat.commands', { tabId: 'nope' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('asks /btw side questions without sending into the chat (§8.14)', async () => {
    expect(await req('chat.btw', { tabId: 'tab-chat', question: 'why?' })).toMatchObject({ ok: true, result: { response: 'An answer' } })
    chats.sideAnswer = { response: null, synthetic: true }
    const res = await req('chat.btw', { tabId: 'tab-chat', question: 'again?' })
    expect(res).toEqual(expect.objectContaining({ ok: true, result: { response: null, synthetic: true } }))
    expect(chats.sideQuestions).toEqual([{ tabId: 'tab-chat', question: 'why?' }, { tabId: 'tab-chat', question: 'again?' }])
    expect(chats.sent).toEqual([])
    chats.askSideQuestion = async () => { throw new Error('Claude is not running.') }
    expect(await req('chat.btw', { tabId: 'tab-chat', question: 'x' })).toMatchObject({ ok: false, error: { code: 'internal', message: 'Claude is not running.' } })
  })

  it('queues or steers with chat.send\'s mode, and edits, removes or sends a queued message (§8.24)', async () => {
    expect(await req('chat.send', { tabId: 'tab-chat', text: 'later', mode: 'queue' })).toMatchObject({ ok: true })
    expect(await req('chat.send', { tabId: 'tab-chat', text: 'now', mode: 'steer' })).toMatchObject({ ok: true })
    expect(await req('chat.send', { tabId: 'tab-chat', text: 'plain' })).toMatchObject({ ok: true })
    expect(chats.sendModes).toEqual(['queue', 'steer', undefined])

    chats.queuedIds = new Set(['q1', 'q2'])
    expect(await req('chat.queue', { tabId: 'tab-chat', id: 'q1', action: 'edit', text: 'later, edited' })).toMatchObject({ ok: true, result: {} })
    expect(await req('chat.queue', { tabId: 'tab-chat', id: 'q1', action: 'send' })).toMatchObject({ ok: true })
    expect(await req('chat.queue', { tabId: 'tab-chat', id: 'q2', action: 'remove' })).toMatchObject({ ok: true })
    expect(chats.queueOps.map((o) => o.op)).toEqual([
      { op: 'edit', id: 'q1', text: 'later, edited' },
      { op: 'send', id: 'q1' },
      { op: 'remove', id: 'q2' }
    ])
    expect(await req('chat.queue', { tabId: 'tab-chat', id: 'q1', action: 'remove' })).toMatchObject({ ok: false, error: { code: 'gone' } })
    expect(await req('chat.queue', { tabId: 'nope', id: 'q1', action: 'remove' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('shows the queue in the view, its texts capped (§8.24)', async () => {
    const { viewStatus } = await import('../src/main/mobile/chat-view')
    const { emptyChatState } = await import('../src/shared/claude-chat')
    const state = { ...emptyChatState(), busy: true, queue: [{ id: 'q1', text: 'x'.repeat(20000), images: 0, at: 1 }, { id: 'q2', text: 'pic', images: 2, at: 2 }] }
    const status = viewStatus(state)
    expect(status.queue?.map((q) => q.id)).toEqual(['q1', 'q2'])
    expect(status.queue?.[0].text.length).toBe(16000)
    expect(status.queue?.[0]).not.toHaveProperty('images')
    expect(status.queue?.[1]).toEqual({ id: 'q2', text: 'pic', images: 2 })
    expect(viewStatus(emptyChatState())).not.toHaveProperty('queue')
  })

  it('runs !commands in the chat\'s shell without sending into the chat (§8.17)', async () => {
    expect(await req('chat.bash', { tabId: 'tab-chat', command: 'git status' })).toMatchObject({ ok: true, result: {} })
    expect(chats.bashCommands).toEqual([{ tabId: 'tab-chat', command: 'git status' }])
    expect(chats.sent).toEqual([])
    expect(await req('chat.bash', { tabId: 'nope', command: 'ls' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('searches the whole chat, also before the phone\'s window (§8.23)', async () => {
    const items: ChatItem[] = []
    for (let i = 0; i < 100; i++) items.push(text(`t${i}`, i % 10 === 0 ? `Needle ${i}` : `hay ${i}`))
    items.push({ kind: 'tool', id: 'tool1', name: 'Bash', label: 'Run it', input: { command: 'grep needle' }, status: 'done', result: 'needle needle' })
    chats.update('tab-chat', (s) => ({ ...s, items }))
    const res = await req('chat.search', { tabId: 'tab-chat', query: 'NEEDLE' })
    expect(res).toMatchObject({ ok: true, result: { total: 13 } })
    const { matches } = (res as { result: { matches: { itemId: string; count: number }[] } }).result
    expect(matches[0]).toEqual({ itemId: 't0', count: 1 })
    expect(matches.at(-1)).toEqual({ itemId: 'tool1', count: 3 })
    expect(await req('chat.search', { tabId: 'nope', query: 'x' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('reads and edits /permissions rules in the chat\'s folder; remote projects are unsupported (§8.14)', async () => {
    expect(await req('chat.permissions', { tabId: 'tab-chat' })).toMatchObject({ ok: false, error: { code: 'unsupported' } })
    const rules: Record<string, string[]> = { allow: ['Read'], ask: [], deny: [] }
    const calls: unknown[] = []
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: (m) => logs.push(m),
      permissions: {
        read: async (cwd) => {
          calls.push(['read', cwd])
          return [
            { kind: 'localSettings', path: `${cwd}/.claude/settings.local.json`, exists: true, allow: [...rules.allow], ask: [], deny: [...rules.deny], defaultMode: 'plan' },
            { kind: 'userSettings', path: '/home/.claude/settings.json', exists: true, allow: [], ask: [], deny: [], error: "Couldn't read it" }
          ]
        },
        update: async (cwd, kind, behavior, rule, action) => {
          calls.push(['update', cwd, kind, behavior, rule, action])
          rules[behavior] = action === 'add' ? [...rules[behavior], rule] : rules[behavior].filter((r) => r !== rule)
        }
      }
    })
    expect(await req('chat.permissions', { tabId: 'tab-chat' })).toEqual(expect.objectContaining({
      ok: true,
      result: {
        sources: [
          { kind: 'localSettings', path: '/wt/fix/pkg/.claude/settings.local.json', exists: true, allow: ['Read'], ask: [], deny: [] },
          { kind: 'userSettings', path: '/home/.claude/settings.json', exists: true, allow: [], ask: [], deny: [], error: "Couldn't read it" }
        ]
      }
    }))
    const update = await req('chat.permissions.update', { tabId: 'tab-chat', kind: 'localSettings', behavior: 'deny', rule: 'WebFetch', action: 'add' })
    expect(update).toMatchObject({ ok: true, result: { sources: [{ kind: 'localSettings', deny: ['WebFetch'] }, { kind: 'userSettings' }] } })
    expect(calls).toEqual([['read', '/wt/fix/pkg'], ['update', '/wt/fix/pkg', 'localSettings', 'deny', 'WebFetch', 'add'], ['read', '/wt/fix/pkg']])

    data.projects[0].ssh = { host: 'box', remoteDir: '/srv/api' } as NonNullable<ProjectsData['projects'][number]['ssh']>
    const remote = await req('chat.permissions', { tabId: 'tab-chat' })
    expect(remote).toMatchObject({ ok: false, error: { code: 'unsupported', message: expect.stringContaining('remote host') } })
    expect(calls).toHaveLength(3)
  })

  it('lists, searches and changes /plugins in the chat\'s folder, then reloads the session (§8.28)', async () => {
    expect(await req('chat.plugins', { tabId: 'tab-chat' })).toMatchObject({ ok: false, error: { code: 'unsupported' } })
    const calls: unknown[] = []
    let now = 1000
    const catalog = {
      installed: [
        { id: 'feature-dev@official', name: 'feature-dev', marketplace: 'official', version: '1.0.1', scope: 'user', enabled: true },
        { id: 'helper@synced', name: 'helper', marketplace: 'synced', scope: 'synced', enabled: true, notes: ['Shadowed'] }
      ],
      available: [
        { id: 'code-review@official', name: 'code-review', marketplace: 'official', description: 'x'.repeat(600), installCount: 9000 },
        { id: 'swift-lsp@official', name: 'swift-lsp', marketplace: 'official', installCount: 10 }
      ]
    }
    bridge = new ChatBridge({
      chats,
      projects: { peek: () => data },
      timers: { now: () => now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
      log: (m) => logs.push(m),
      plugins: {
        list: async (cwd) => {
          calls.push(['list', cwd])
          return catalog
        },
        change: async (cwd, action, id, scope) => {
          calls.push(['change', cwd, action, id, scope])
          if (id === 'broken@official') throw new Error('Plugin "broken" not found')
        }
      }
    })
    const all = await req('chat.plugins', { tabId: 'tab-chat' })
    expect(all).toMatchObject({ ok: true, result: { availableCount: 2 } })
    const result = (all as { result: { installed: unknown[]; available: { id: string; description?: string; installed?: true }[] } }).result
    expect(result.installed).toEqual([
      { id: 'feature-dev@official', name: 'feature-dev', marketplace: 'official', version: '1.0.1', scope: 'user', enabled: true },
      { id: 'helper@synced', name: 'helper', marketplace: 'synced', scope: 'synced', enabled: true, notes: ['Shadowed'] }
    ])
    expect(result.available.map((p) => p.id)).toEqual(['code-review@official', 'swift-lsp@official'])
    expect(result.available[0].description).toHaveLength(500)
    // A search finds an installed plugin too, marked; the list is cached meanwhile.
    expect(await req('chat.plugins', { tabId: 'tab-chat', query: 'feature' })).toMatchObject({
      ok: true, result: { available: [{ id: 'feature-dev@official', installed: true }] }
    })
    expect(calls).toEqual([['list', '/wt/fix/pkg']])

    expect(await req('chat.plugins.change', { tabId: 'tab-chat', action: 'install', pluginId: 'swift-lsp@official', scope: 'local' }))
      .toMatchObject({ ok: true, result: { reloaded: true } })
    expect(chats.pluginReloads).toEqual(['tab-chat'])
    chats.pluginReload = { reloaded: false, errorCount: 0 }
    expect(await req('chat.plugins.change', { tabId: 'tab-chat', action: 'disable', pluginId: 'helper@synced' })).toEqual(expect.objectContaining({ ok: true, result: {} }))
    chats.pluginReload = { reloaded: true, errorCount: 2 }
    expect(await req('chat.plugins.change', { tabId: 'tab-chat', action: 'enable', pluginId: 'helper@synced' }))
      .toMatchObject({ ok: true, result: { reloaded: true, pluginErrors: 2 } })
    expect(await req('chat.plugins.change', { tabId: 'tab-chat', action: 'install', pluginId: 'broken@official' }))
      .toMatchObject({ ok: false, error: { code: 'internal', message: 'Plugin "broken" not found' } })
    expect(await req('chat.plugins.change', { tabId: 'tab-chat', action: 'install', pluginId: '-y' }))
      .toMatchObject({ ok: false, error: { code: 'bad-request' } })
    // A change dropped the cache: the next list asks again.
    now += 1
    await req('chat.plugins', { tabId: 'tab-chat' })
    expect(calls.filter((c) => (c as string[])[0] === 'list')).toHaveLength(2)

    data.projects[0].ssh = { host: 'box', remoteDir: '/srv/api' } as NonNullable<ProjectsData['projects'][number]['ssh']>
    expect(await req('chat.plugins', { tabId: 'tab-chat' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: expect.stringContaining('remote host') } })
  })

  it('answers /permissions and /plugins for a Codex chat (§8.33)', async () => {
    data = projects({ tabs: [{ id: 'tab-codex', type: 'codex-chat', title: 'Codex', sessionId: 'thread-1' }] })
    const calls: unknown[] = []
    const perms: CodexPermissions = {
      mode: 'ask', reviewer: 'user', networkAccess: false, writableRoots: [], profiles: [],
      defaults: { networkAccess: false, writableRoots: [], locked: [] }, cwd: '/wt/fix/pkg'
    }
    Object.assign(chats, {
      codexPermissions: async (tabId: string) => { calls.push(['read', tabId]); return perms },
      changeCodexPermissions: async (tabId: string, change: CodexPermissionsChange) => {
        calls.push(['change', tabId, change])
        if (change.kind === 'network') perms.networkAccess = change.enabled
        return perms
      },
      codexPlugins: async () => ({ installed: [{ id: 'gh@openai-curated', name: 'GitHub', marketplace: 'openai-curated', scope: 'user', enabled: true }], available: [{ id: 'a@m', name: 'A', marketplace: 'm' }], marketplaces: [], featured: [], loadErrors: [] }),
      searchCodexPlugins: async (_tabId: string, query: string) => { calls.push(['search', query]); return [{ id: 'a@m', name: 'A', marketplace: 'm', installed: false }] },
      changeCodexPlugin: async (tabId: string, change: unknown) => { calls.push(['plugin', tabId, change]); return {} }
    })
    expect(await req('chat.codex.permissions', { tabId: 'tab-codex' })).toMatchObject({ ok: true, result: { mode: 'ask', reviewer: 'user', networkAccess: false, cwd: '/wt/fix/pkg', locked: [] } })
    expect(await req('chat.codex.permissions.update', { tabId: 'tab-codex', change: { kind: 'network', enabled: true } } as ChatParams))
      .toMatchObject({ ok: true, result: { networkAccess: true } })
    expect(await req('chat.codex.permissions.update', { tabId: 'tab-codex', change: { kind: 'mode', mode: 'yolo' } } as ChatParams))
      .toMatchObject({ ok: false, error: { code: 'bad-request' } })
    // Claude's rules don't exist for Codex, and Codex's permissions don't for Claude.
    expect(await req('chat.permissions', { tabId: 'tab-codex' })).toMatchObject({ ok: false, error: { code: 'unsupported' } })
    expect(await req('chat.plugins', { tabId: 'tab-codex', query: 'a' })).toMatchObject({
      ok: true, result: { installed: [{ id: 'gh@openai-curated', scope: 'user' }], available: [{ id: 'a@m', name: 'A' }], availableCount: 1 }
    })
    expect(await req('chat.plugins.change', { tabId: 'tab-codex', action: 'install', pluginId: 'a@m', scope: 'local' })).toMatchObject({ ok: true, result: {} })
    expect(calls).toEqual([
      ['read', 'tab-codex'],
      ['change', 'tab-codex', { kind: 'network', enabled: true }],
      ['search', 'a'],
      ['plugin', 'tab-codex', { kind: 'plugin', action: 'install', id: 'a@m' }]
    ])
  })

  it('sends the task pill\'s rows on the item throttle, and stops a task (§8.20)', async () => {
    const now = Date.now()
    const workflow: ChatTask = {
      id: 'wf1', kind: 'workflow', description: 'Review the diff', background: true, status: 'running', startedAt: now - 5000, lastTool: 'review:bugs',
      workflow: {
        phases: [{ index: 1, title: 'Review', started: true }, { index: 2, title: 'Verify', started: false }],
        agents: [{ index: 1, label: 'review:bugs', phaseIndex: 1, state: 'running', startedAt: now - 4000, lastTool: 'git diff' }]
      }
    }
    chats.update('tab-chat', (s) => ({
      ...s,
      tasks: {
        wf1: workflow,
        a1: { id: 'a1', kind: 'subagent', description: 'Look around', agentType: 'Explore', background: false, status: 'running', startedAt: now - 1000, lastTool: 'Grep' },
        // Started by a subagent: part of its work, not a row.
        n1: { id: 'n1', kind: 'shell', description: 'ls', background: false, nested: true, status: 'running', startedAt: now },
        // Finished past the linger: gone.
        old: { id: 'old', kind: 'shell', description: 'old', background: true, status: 'completed', startedAt: now - 200_000, endedAt: now - 100_000 }
      }
    }))
    const res = await req('chat.open', { tabId: 'tab-chat' })
    const view = (res as { result: { view: { tasks?: unknown[] } } }).result.view
    expect(view.tasks).toEqual([
      {
        id: 'wf1', kind: 'workflow', description: 'Review the diff', status: 'running', startedAt: now - 5000, background: true,
        workflow: {
          phases: [{ title: 'Review', started: true }, { title: 'Verify' }],
          agents: [{ label: 'review:bugs', phase: 0, state: 'running', startedAt: now - 4000, lastTool: 'git diff' }]
        }
      },
      { id: 'a1', kind: 'subagent', description: 'Look around', status: 'running', startedAt: now - 1000, agentType: 'Explore', detail: 'Grep' }
    ])

    // Progress ticks wait for the throttle, as streaming text does.
    chats.update('tab-chat', (s) => ({ ...s, tasks: { ...s.tasks, a1: { ...s.tasks.a1, lastTool: 'Read', toolUses: 2 } } }))
    expect(events()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(CHAT_EVENT_INTERVAL_MS)
    expect(events()).toHaveLength(1)
    expect(events()[0].tasks?.[1]).toMatchObject({ id: 'a1', detail: 'Read', toolUses: 2 })

    expect(await req('chat.task.stop', { tabId: 'tab-chat', taskId: 'a1' })).toMatchObject({ ok: true, result: {} })
    expect(chats.stoppedTasks).toEqual([{ tabId: 'tab-chat', taskId: 'a1' }])
    expect(await req('chat.task.stop', { tabId: 'tab-chat', taskId: 'nope' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
    // A finished task has nothing to stop.
    expect(await req('chat.task.stop', { tabId: 'tab-chat', taskId: 'old' })).toMatchObject({ ok: true })
    expect(chats.stoppedTasks).toHaveLength(1)
    chats.stopTaskResult = false
    expect(await req('chat.task.stop', { tabId: 'tab-chat', taskId: 'wf1' })).toMatchObject({ ok: false, error: { code: 'internal' } })
  })

  it('reports a failing manager call as internal', async () => {
    chats.send = async () => { throw new Error('boom') }
    expect(await req('chat.send', { tabId: 'tab-chat', text: 'x' })).toMatchObject({ ok: false, error: { code: 'internal', message: 'boom' } })
    expect(logs.some((l) => l.includes('boom'))).toBe(true)
  })
})
