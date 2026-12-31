// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Timeline from '../src/renderer/components/claude-chat/Timeline'
import { emptyChatState, reduceChat } from '../src/shared/claude-chat'
import { deliveryMessage } from '../src/main/delegation-delivery'

void React

afterEach(cleanup)

const raw = deliveryMessage([
  { taskId: 'open-one', name: 'Step E', state: 'needs_you', detail: 'No files changed', reply: 'FAIL: step D never landed.' },
  { taskId: 'closed-one', name: 'Step F', state: 'done' }
], 'abcd')
const items = reduceChat(emptyChatState(), { t: 'sent', uuid: 'ev', text: raw, images: 0 }).items

describe('task event row', () => {
  it.each([false, true])('shows one line per task, opens the open ones, and folds the message (folded %s)', (folded) => {
    const opened = vi.fn()
    const openTask = (id: string) => id === 'open-one' ? () => opened(id) : undefined
    const { container } = render(<Timeline items={items} busy={false} compacting={false} waiting={false} onOpenLink={() => {}} folded={folded} openTask={openTask} />)
    const row = screen.getByTestId('chat-task-event')
    expect(row.textContent).toContain('Step E · needs you · No files changed')
    expect(row.textContent).toContain('Step F · done')
    expect(container.querySelector('.bg-user-msg')).toBeNull()
    expect(row.textContent).not.toContain('taskId')
    fireEvent.click(screen.getByRole('button', { name: 'Step E' }))
    expect(opened).toHaveBeenCalledWith('open-one')
    expect(screen.queryByRole('button', { name: 'Step F' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Message sent to/ }))
    expect(row.textContent).toContain('[reply-abcd] FAIL: step D never landed. [/reply-abcd]')
  })
})
