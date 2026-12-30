import { describe, it, expect } from 'vitest'
import { answerBeforeWake, emptyChatState, isTaskEvent, reduceChat, type ChatItem, type ChatState } from '../src/shared/claude-chat'
import { buildConversation } from '../src/renderer/components/claude-chat/turns'
import { conversationSegments } from '../src/renderer/components/claude-chat/chatFind'
import { codexHistoryRows } from '../src/main/agent-chat/codex-translate'
import { piHistoryRows } from '../src/main/agent-chat/pi-translate'
import { deliveryMessage } from '../src/main/delegation-delivery'
import { finishedTaskLine, parseTasksFinished, taskStateLabel } from '../src/shared/tasks-finished'

const delivered = deliveryMessage([
  { taskId: 'id-e', name: 'Step E', state: 'needs_you', detail: 'Autopilot handed it back: No files changed', reply: 'FAIL: step D never landed.' },
  { taskId: 'id-f', name: 'Step F', state: 'done' }
], 'abcd')

const sdkUser = (content: string, uuid?: string, extra: Record<string, unknown> = {}) => ({
  t: 'sdk' as const,
  at: 1,
  m: { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...(uuid ? { uuid } : {}), ...extra }
})

describe('tasks-finished message', () => {
  it('parses the tasks back out of what deliveryMessage writes', () => {
    expect(parseTasksFinished(delivered)).toEqual([
      { taskId: 'id-e', name: 'Step E', state: 'needs_you', detail: 'Autopilot handed it back: No files changed' },
      { taskId: 'id-f', name: 'Step F', state: 'done' }
    ])
  })

  it('leaves alone text that only reads like it', () => {
    const bare = delivered.replace(/^<devtool-tasks-finished>\n/, '').replace(/\n<\/devtool-tasks-finished>$/, '')
    expect(bare.startsWith('DevTool: 2 tasks you started have finished.')).toBe(true)
    expect(parseTasksFinished(bare)).toBeNull()
    expect(parseTasksFinished('DevTool: a task you started has finished. Or did it?')).toBeNull()
    // The tag around something else, or a task line DevTool wouldn't write.
    expect(parseTasksFinished('<devtool-tasks-finished>\nhello\n</devtool-tasks-finished>')).toBeNull()
    expect(parseTasksFinished('<devtool-tasks-finished>\n- "x" (taskId a): done.\n- whatever\n</devtool-tasks-finished>')).toBeNull()
    expect(parseTasksFinished(`Look at this: ${delivered}`)).toBeNull()
  })

  it('says states plainly', () => {
    expect(taskStateLabel('needs_you')).toBe('needs you')
    expect(taskStateLabel('exited')).toBe('agent exited')
    expect(taskStateLabel('some_new_state')).toBe('some new state')
    expect(finishedTaskLine({ taskId: 'a', name: 'Step E', state: 'needs_you', detail: 'No files changed' })).toBe('Step E · needs you · No files changed')
  })
})

describe('the chat', () => {
  it('turns a delivery message into the event row, not your message', () => {
    const items = reduceChat(emptyChatState(), sdkUser(delivered, 'u-1')).items
    expect(items).toHaveLength(1)
    const [row] = items
    expect(isTaskEvent(row)).toBe(true)
    expect(row).toMatchObject({
      kind: 'notice',
      id: 'u-1',
      tone: 'muted',
      text: 'Step E · needs you · Autopilot handed it back: No files changed\nStep F · done',
      raw: delivered
    })
    expect(row.kind === 'notice' && row.wake).toBeFalsy()
  })

  it('keeps a message you typed that starts the same way as yours', () => {
    const text = 'DevTool: a task you started has finished.\n\n- "Step E" (taskId x): needs_you.\n\nWhy did it stop?'
    const items = reduceChat(emptyChatState(), sdkUser(text, 'u-2')).items
    expect(items).toMatchObject([{ kind: 'user', id: 'u-2', text }])
  })

  it('shows the live send as the row once, when the agent echoes it back', () => {
    let state: ChatState = reduceChat(emptyChatState(), { t: 'sent', uuid: 'u-3', text: delivered, images: 0, at: 5 })
    expect(state.items).toMatchObject([{ kind: 'notice', id: 'u-3', tasks: [{ taskId: 'id-e' }, { taskId: 'id-f' }] }])
    expect(state.busy).toBe(true)
    state = reduceChat(state, sdkUser(delivered, 'u-3', { isReplay: true }))
    expect(state.items).toHaveLength(1)
    // History read again later doesn't add it twice either.
    state = reduceChat(state, { t: 'history', messages: [sdkUser(delivered, 'u-3').m] })
    expect(state.items.filter(isTaskEvent)).toHaveLength(1)
  })

  it('opens a turn of its own with the row in place of your message', () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', text: 'start the steps', images: 0 },
      { kind: 'text', id: 'm1', text: 'Started E and F.' },
      ...reduceChat(emptyChatState(), sdkUser(delivered, 'ev')).items,
      { kind: 'tool', id: 't1', name: 'Bash', label: 'git log', input: { command: 'git log' }, status: 'done' },
      { kind: 'text', id: 'm2', text: 'E needs you: step D never landed.' }
    ]
    const blocks = buildConversation(items, false)
    expect(blocks.map((b) => b.key)).toEqual(['u1', 'ev'])
    const turn = blocks[1].type === 'turn' ? blocks[1].turn : null
    expect(turn?.user).toBeUndefined()
    expect(turn?.event?.id).toBe('ev')
    expect(turn?.answer.map((i) => i.id)).toEqual(['m2'])
    expect(turn?.followUps).toEqual([])
    expect(conversationSegments(items, false, false).map((s) => s.text)).toContain('Step E · needs you · Autopilot handed it back: No files changed\nStep F · done')
    // A Stop hook's wake after it looks back no further than the row.
    expect(answerBeforeWake(items)).toBeUndefined()
  })

  it('reads it back from Codex and Pi histories as the row too', () => {
    const codex = codexHistoryRows([{ id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', id: 'cu', content: [{ type: 'text', text: delivered }] }] }])
    expect(codex.map(isTaskEvent)).toEqual([true])
    const pi = piHistoryRows([{ role: 'user', content: [{ type: 'text', text: delivered }] }])
    expect(pi.map(isTaskEvent)).toEqual([true])
    const yours = codexHistoryRows([{ id: 'turn-2', status: 'completed', items: [{ type: 'userMessage', id: 'cu2', content: [{ type: 'text', text: 'DevTool: a task you started has finished.' }] }] }])
    expect(yours).toMatchObject([{ kind: 'user' }])
  })
})
