// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import DeskAgentChip from '../src/renderer/components/desk/DeskAgentChip'

void React

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('shows only the current logo and opens a named, illustrated list of agents', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const onPick = vi.fn()
  const onClose = vi.fn()
  render(<DeskAgentChip agents={['codex-chat', 'claude']} agent="codex-chat" onPick={onPick} onClose={onClose} />)

  const button = screen.getByRole('button', { name: /Codex/ })
  expect(button.textContent).toBe('')
  expect(within(button).getByRole('img').getAttribute('data-agent')).toBe('codex')
  fireEvent.click(button)

  const current = screen.getByRole('menuitemradio', { name: 'Codex chat', checked: true })
  const other = screen.getByRole('menuitemradio', { name: 'Claude (terminal)' })
  expect(within(current).getByTestId('agent-icon').getAttribute('data-agent')).toBe('codex')
  expect(within(other).getByTestId('agent-icon').getAttribute('data-agent')).toBe('claude')
  fireEvent.click(other)
  expect(onPick).toHaveBeenCalledWith('claude')
  expect(onClose).toHaveBeenCalledOnce()
  expect(screen.queryByRole('menu')).toBeNull()
})
