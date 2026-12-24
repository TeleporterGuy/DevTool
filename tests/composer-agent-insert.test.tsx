// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { addSelection } from '../src/renderer/components/artifactSelections'
import Composer from '../src/renderer/components/claude-chat/Composer'
import { queueAgentInsert } from '../src/renderer/agentLink/linkToAgent'

void React

const noop = (): void => {}

function renderComposer(tabId = 'chat-1', onSend = noop, agent: 'claude' | 'codex' = 'claude', onSetMode = noop) {
  return render(
    <Composer
      agent={agent}
      busy={false}
      info={{} as any}
      models={[]}
      commands={[]}
      loadFiles={async () => []}
      onSend={onSend}
      onSideQuestion={noop}
      onBash={noop}
      onPermissions={noop}
      onPlugins={noop}
      onLogin={noop}
      onLogout={noop}
      onStop={noop}
      onSetModel={noop}
      onSetMode={onSetMode}
      onSetEffort={noop}
      onOpenInTerminal={noop}
      focusSignal={false}
      tabId={tabId}
    />
  )
}

function textarea(): HTMLTextAreaElement {
  return screen.getByRole('textbox') as HTMLTextAreaElement
}

async function insert(tabId: string, text: string): Promise<void> {
  await act(async () => {
    queueAgentInsert(tabId, text)
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
  })
}

afterEach(() => cleanup())

it('shows Ask with reviewer as the Codex default and offers plain Ask separately', () => {
  const setMode = vi.fn()
  renderComposer('codex-chat', noop, 'codex', setMode)
  fireEvent.click(screen.getByText('Ask with reviewer'))
  fireEvent.click(screen.getByText('Ask'))
  expect(setMode).toHaveBeenCalledWith('ask')
})

describe('Composer agent links', () => {
  it('keeps choices editable and sends them only with explicit submission', () => {
    const send = vi.fn()
    renderComposer('artifact-chat', send)
    fireEvent.change(textarea(), { target: { value: 'Use the colors from B' } })
    act(() => {
      const choice = { title: 'Settings', group: 'Layout', source: 'one' }
      addSelection('artifact-chat', { ...choice, label: 'C' })
      addSelection('artifact-chat', { ...choice, label: 'A' })
      addSelection('artifact-chat', { ...choice, group: 'Style', label: 'Modern' })
    })
    expect(screen.queryByLabelText('Remove C')).toBeNull()
    fireEvent.click(screen.getByLabelText('Remove Modern'))
    expect(send).not.toHaveBeenCalled()
    fireEvent.keyDown(textarea(), { key: 'Enter' })
    expect(send.mock.calls[0][0]).toBe('[Artifact "Settings" · Layout] A\nUse the colors from B')
    expect(screen.queryByLabelText('Remove A')).toBeNull()
  })

  it('inserts a link into an empty draft and focuses it', async () => {
    renderComposer()
    await insert('chat-1', '@src/foo.ts (lines 1-2) ')
    expect(textarea().value).toBe('@src/foo.ts (lines 1-2) ')
    expect(document.activeElement).toBe(textarea())
    expect(textarea().selectionStart).toBe('@src/foo.ts (lines 1-2) '.length)
  })

  it('inserts at the caret, with a space so it does not touch a word', async () => {
    renderComposer()
    fireEvent.change(textarea(), { target: { value: 'look at' } })
    textarea().setSelectionRange(7, 7)
    await insert('chat-1', '@a.ts ')
    expect(textarea().value).toBe('look at @a.ts ')
  })

  it('ignores links addressed to another tab', async () => {
    renderComposer()
    await insert('chat-2', '@a.ts ')
    expect(textarea().value).toBe('')
  })
})
