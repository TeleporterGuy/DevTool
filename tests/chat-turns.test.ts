import { describe, it, expect } from 'vitest'
import { answerBeforeWake, emptyChatState, reduceChat, type ChatItem, type ChatToolItem } from '../src/shared/claude-chat'
import { buildConversation, foldedLine, followUpLine, progressSteps, summarizeWork, workedFor } from '../src/renderer/components/claude-chat/turns'

function tool(id: string, name: string, input: Record<string, unknown> = {}, extra: Partial<ChatToolItem> = {}): ChatToolItem {
  return { kind: 'tool', id, name, label: `${name} label`, input, status: 'done', ...extra }
}

const user = (id: string, text: string, at?: number): ChatItem => ({ kind: 'user', id, text, images: 0, at })
const text = (id: string, body: string, at?: number): ChatItem => ({ kind: 'text', id, text: body, at })
const thinking = (id: string, body: string, at?: number): ChatItem => ({ kind: 'thinking', id, text: body, at })

describe('buildConversation', () => {
  it('keeps the last turn open while its background work runs, then folds it', () => {
    const items: ChatItem[] = [
      user('u1', 'build it', 1000),
      tool('a', 'Bash', { command: 'xcodebuild', run_in_background: true }, { at: 2000 }),
      text('m1', 'The build runs in the background.', 3000)
    ]
    const open = buildConversation(items, false, true)
    const turn = open[0].type === 'turn' ? open[0].turn : null
    expect(turn?.live).toBe(true)
    expect(turn?.background).toBe(true)
    expect(turn?.answer.map((i) => i.id)).toEqual(['m1'])
    // Claude picks the turn back up: the same turn, live and no longer background-only.
    const resumed = buildConversation([...items, tool('b', 'Read', { file_path: '/log' }, { at: 9000 })], true, true)
    const live = resumed[0].type === 'turn' ? resumed[0].turn : null
    expect(resumed).toHaveLength(1)
    expect(live?.live).toBe(true)
    expect(live?.background).toBeUndefined()
    const done = buildConversation(items, false, false)
    expect(done[0].type === 'turn' && done[0].turn.live).toBe(false)
  })

  it('splits turns at your messages and keeps only the text after the last call as the answer', () => {
    const items: ChatItem[] = [
      user('u1', 'fix it', 1000),
      thinking('t1', 'Looking at the keyboard code', 2000),
      tool('a', 'Read', { file_path: '/x.ts' }, { at: 3000 }),
      text('m1', 'Interim note', 4000),
      tool('b', 'Edit', { file_path: '/x.ts', old_string: 'a', new_string: 'b' }, { at: 5000 }),
      text('m2', 'Fixed.', 361_000),
      user('u2', 'thanks', 400_000),
      text('m3', 'Any time.', 401_000)
    ]
    const blocks = buildConversation(items, false)
    expect(blocks.map((b) => b.key)).toEqual(['u1', 'u2'])
    const first = blocks[0].type === 'turn' ? blocks[0].turn : null
    expect(first?.answer.map((i) => i.id)).toEqual(['m2'])
    expect(first?.work.map((i) => i.id)).toEqual(['t1', 'a', 'm1', 'b'])
    expect(first?.live).toBe(false)
    expect(first && foldedLine(first)).toBe('Worked 6m · read 1 file, edited 1 file')
    const second = blocks[1].type === 'turn' ? blocks[1].turn : null
    expect(second?.work).toEqual([])
  })

  it('marks the last turn live while busy and keeps trailing notices visible', () => {
    const items: ChatItem[] = [
      user('u1', 'go'),
      tool('a', 'Bash', { command: 'ls' }, { status: 'running' }),
      { kind: 'notice', id: 'n', text: 'Interrupted', tone: 'muted' }
    ]
    const [block] = buildConversation(items, true)
    expect(block.type === 'turn' && block.turn.live).toBe(true)
    expect(block.type === 'turn' && block.turn.tail.map((n) => n.text)).toEqual(['Interrupted'])
  })

  it('adds an empty live turn when busy after a !command', () => {
    const items: ChatItem[] = [{ kind: 'bash', id: 'b1', command: 'ls' }]
    const blocks = buildConversation(items, true)
    expect(blocks.map((b) => b.type)).toEqual(['bash', 'turn'])
    expect(blocks[1].type === 'turn' && blocks[1].turn.live).toBe(true)
  })

  it('keeps the answer to your message when a hook wakes Claude after it, and folds the follow-up', () => {
    const wake: ChatItem = { kind: 'notice', id: 'w', text: 'Commit security review found: XSS in a.ts', tone: 'muted', wake: true, at: 10_000 }
    const items: ChatItem[] = [
      user('u1', 'build it', 1000),
      tool('a', 'Edit', { file_path: '/a.ts' }, { at: 2000 }),
      text('m1', 'Done: here is what changed.', 3000),
      wake,
      tool('b', 'Edit', { file_path: '/a.ts' }, { at: 11_000 }),
      text('m2', 'Fixed the XSS.', 130_000)
    ]
    const live = buildConversation(items.slice(0, 5), true)
    const during = live[0].type === 'turn' ? live[0].turn : null
    expect(live).toHaveLength(1)
    expect(during?.live).toBe(false)
    expect(during?.answer.map((i) => i.id)).toEqual(['m1'])
    expect(during?.followUps.map((f) => [f.key, f.live])).toEqual([['w', true]])

    const [block] = buildConversation(items, false)
    const turn = block.type === 'turn' ? block.turn : null
    expect(turn?.work.map((i) => i.id)).toEqual(['a'])
    expect(turn?.answer.map((i) => i.id)).toEqual(['m1'])
    expect(turn && foldedLine(turn)).toBe('Worked 2s · edited 1 file')
    const followUp = turn?.followUps[0]
    expect(followUp?.live).toBe(false)
    expect(followUp?.work.map((i) => i.id)).toEqual(['b'])
    expect(followUp?.answer.map((i) => i.id)).toEqual(['m2'])
    expect(followUp && followUpLine(followUp)).toBe('Commit security review found: XSS in a.ts · Worked 2m · edited 1 file')
  })

  it('reads a hook\'s wake as a follow-up, and a background task\'s as more of the turn', () => {
    const wake = (content: string): ChatItem[] => reduceChat(emptyChatState(), {
      t: 'sdk',
      at: 1,
      m: { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }
    }).items
    expect(wake('<task-notification>\n<summary>Commit security review found: XSS</summary>\n</task-notification>\n<system-reminder>Fix it</system-reminder>'))
      .toMatchObject([{ kind: 'notice', text: 'Commit security review found: XSS', wake: true }])
    expect(wake('<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Build done</summary>\n</task-notification>')).toEqual([])
  })

  it('splits a live turn at a hook\'s wake, which the stream only reports as a hook_response', () => {
    // As the CLI streams it: the answer, its result, the rewake hook's exit 2, then a turn nobody sent.
    const answer = (id: string, body: string) => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text: body }] }, parent_tool_use_id: null })
    const result = { type: 'result', subtype: 'success' }
    const events = [
      { type: 'user', message: { role: 'user', content: 'build it' }, parent_tool_use_id: null },
      answer('m1', 'Done: here is what changed.'),
      result,
      {
        type: 'system', subtype: 'hook_response', hook_id: 'h', hook_name: 'PostToolUse:Bash', hook_event: 'PostToolUse',
        stdout: '{"metrics":{},"rewakeSummary":"Push security review found: XSS in a.ts"}\n', stderr: '[from security-guidance]\n\nSecurity Review: …', exit_code: 2, outcome: 'error'
      },
      answer('m2', 'Fixed the XSS.'),
      result
    ]
    const state = events.reduce((s, m, i) => reduceChat(s, { t: 'sdk', at: (i + 1) * 1000, m }), emptyChatState())
    expect(state.items.map((item) => [item.kind, item.kind === 'notice' ? item.wake : undefined])).toEqual([
      ['user', undefined], ['text', undefined], ['notice', true], ['text', undefined]
    ])
    const [block] = buildConversation(state.items, false)
    const turn = block.type === 'turn' ? block.turn : null
    expect(turn?.answer.map((item) => item.kind === 'text' && item.text)).toEqual(['Done: here is what changed.'])
    expect(turn?.followUps.map((f) => f.note)).toEqual(['Push security review found: XSS in a.ts'])
    expect(turn?.followUps[0].answer.map((item) => item.kind === 'text' && item.text)).toEqual(['Fixed the XSS.'])
    expect(state.wake).toBeUndefined()
  })

  it('names the answer to your message once a hook has woken Claude after it', () => {
    const wake: ChatItem = { kind: 'notice', id: 'w', text: 'Review found: XSS', tone: 'muted', wake: true }
    const answered = [user('u0', 'old'), text('m0', 'Old answer'), user('u1', 'build it'), tool('a', 'Edit'), text('m1', 'Done.'), text('m1b', 'Details.')]
    expect(answerBeforeWake(answered)).toBeUndefined()
    expect(answerBeforeWake([...answered, wake, tool('b', 'Edit'), text('m2', 'Fixed the XSS.')])).toBe('Done.\n\nDetails.')
    expect(answerBeforeWake([...answered, wake, text('m2', 'Fixed.'), user('u2', 'next'), text('m3', 'Next answer')])).toBeUndefined()
  })

  it('drops a hook\'s wake when your message or a background task starts the next turn', () => {
    const hook = { type: 'system', subtype: 'hook_response', hook_id: 'h', hook_name: 'Stop', hook_event: 'Stop', stdout: '', stderr: 'Found: weak hash\nmore', exit_code: 2 }
    const woken = reduceChat(emptyChatState(), { t: 'sdk', at: 1, m: hook })
    expect(woken.wake).toBe('Found: weak hash')
    expect(reduceChat(woken, { t: 'sent', uuid: 'u', text: 'next', images: 0, at: 2 }).wake).toBeUndefined()
    const byTask = reduceChat(woken, { t: 'sdk', at: 2, m: { type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', summary: 'Build done' } })
    expect(byTask.wake).toBeUndefined()
    expect(reduceChat(emptyChatState(), { t: 'sdk', at: 1, m: { ...hook, exit_code: 0 } }).wake).toBeUndefined()
  })

  it('skips empty thinking blocks', () => {
    const [block] = buildConversation([user('u', 'q'), thinking('t', '  '), text('a', 'A')], false)
    expect(block.type === 'turn' && block.turn.work).toEqual([])
  })
})

describe('progressSteps', () => {
  it('turns notes into steps and each run of calls into one line', () => {
    const steps = progressSteps([
      thinking('t1', 'Found the same handling in NewTaskSheet\nmore detail', 10),
      tool('a', 'Read', {}, { at: 11 }),
      tool('b', 'Read', {}, { at: 12 }),
      text('m', 'Moving the fix into a helper', 20),
      tool('c', 'Bash', { command: 'xcodebuild' }, { status: 'running', label: 'Bash · xcodebuild', at: 21 })
    ])
    expect(steps.map((s) => s.text)).toEqual([
      'Found the same handling in NewTaskSheet',
      'Read 2 files',
      'Moving the fix into a helper',
      'Bash · xcodebuild…'
    ])
    expect(steps[3].running).toBe(true)
    expect(steps[1].at).toBe(11)
  })
})

describe('summarizeWork', () => {
  it('tells builds and tests apart from other commands', () => {
    expect(summarizeWork([
      tool('a', 'Bash', { command: 'xcodebuild -scheme DevTool build' }),
      tool('b', 'Bash', { command: 'npm run build:mac' }),
      tool('c', 'Bash', { command: 'npm test' }),
      tool('d', 'Bash', { command: 'git status' }),
      tool('e', 'TodoWrite')
    ])).toBe('built twice, ran tests, ran 1 command')
  })
})

describe('workedFor', () => {
  it('rounds to seconds, minutes, hours', () => {
    expect(workedFor(40_000)).toBe('40s')
    expect(workedFor(6 * 60_000)).toBe('6m')
    expect(workedFor(65 * 60_000)).toBe('1h 5m')
  })
})

describe('reduceChat timestamps', () => {
  it('stamps live rows with the event time', () => {
    const state = reduceChat(emptyChatState(), { t: 'sent', uuid: 'u', text: 'hi', images: 0, at: 42 })
    expect(state.items[0].at).toBe(42)
  })
})
