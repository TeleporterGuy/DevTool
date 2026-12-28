// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import BrowserTab from '../src/renderer/components/BrowserTab'
import FocusPill from '../src/renderer/components/claude-chat/FocusPill'
import type { ChatItem } from '../src/shared/claude-chat'

void React

vi.mock('../src/renderer/context/AppContext', () => ({
  useApp: () => ({ updateTabUrl: vi.fn(), browserZoomFactor: 1, markTaskInteracted: vi.fn(), addTab: vi.fn(), setActiveTab: vi.fn() })
}))

const url = 'devtool-artifact://local-' + 'a'.repeat(48) + '/'
const base = { tabId: 't1', projectId: 'p1', taskId: 'k1', visible: true }
const artifact = { chatTabId: 'chat', url, title: 'Settings' }

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  ;(window as any).api = {
    chatArtifactManifest: vi.fn().mockResolvedValue([]),
    artifactPreviewLoad: vi.fn().mockResolvedValue(url)
  }
})
afterEach(() => cleanup())

it('puts an artifact’s controls in the task’s bar instead of its own', () => {
  const slot = document.body.appendChild(document.createElement('div'))
  const { container } = render(<BrowserTab {...base} artifact={artifact} barSlot={slot} />)
  expect(slot.querySelector('[aria-label="Reload"]')).not.toBeNull()
  expect(slot.textContent).toContain('Share')
  expect(container.querySelector('[aria-label="Back"], input')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
    'Back', 'Forward', expect.stringContaining('Open DevTools')
  ])
  slot.remove()
})

it('keeps the address bar of a plain page, and of an artifact with no task bar', () => {
  const slot = document.createElement('div')
  const plain = render(<BrowserTab {...base} initialUrl="https://example.com/" barSlot={slot} />)
  expect(plain.container.querySelector('input')).not.toBeNull()
  expect(slot.childElementCount).toBe(0)
  plain.unmount()
  const alone = render(<BrowserTab {...base} artifact={artifact} />)
  expect(alone.container.querySelector('[aria-label="Back"]')).not.toBeNull()
})

it('says on the pill what the agent is up to', () => {
  const reply = (id: string, text: string): ChatItem => ({ kind: 'text', id, text } as ChatItem)
  const props = { waiting: false, hasDraft: false, label: 'Claude', onOpen: vi.fn() }
  const old = [reply('1', 'Done.')]
  const { rerender } = render(<FocusPill {...props} items={old} busy={false} />)
  const pill = screen.getByTestId('focus-pill')
  expect(pill.textContent).toBe('Reply to Claude')
  rerender(<FocusPill {...props} items={old} busy />)
  expect(pill.textContent).toBe('Claude is working…')
  rerender(<FocusPill {...props} items={[...old, reply('2', 'Done.')]} busy={false} />)
  expect(pill.textContent).toBe('Claude replied')
  rerender(<FocusPill {...props} items={old} busy waiting />)
  expect(pill.textContent).toBe('Claude needs an answer')
  fireEvent.click(pill)
  expect(props.onOpen).toHaveBeenCalled()
})

it('shows the address again once a preview leaves its own site', () => {
  const slot = document.body.appendChild(document.createElement('div'))
  const preview = { chatTabId: 'chat', url: 'http://localhost:5173/', title: 'App' }
  const { container } = render(<BrowserTab {...base} initialUrl={preview.url} artifact={preview} barSlot={slot} />)
  const view = container.querySelector('webview')!
  const go = (to: string): void => {
    Object.assign(view, { getURL: () => to })
    fireEvent(view, new Event('did-navigate'))
  }
  go('http://localhost:5173/settings')
  expect(container.querySelector('input')).toBeNull()
  go('https://elsewhere.example/login')
  expect(container.querySelector('input')?.value).toBe('https://elsewhere.example/login')
  expect(slot.childElementCount).toBe(0)
  expect(container.querySelector('webview')).toBe(view)
  go('http://localhost:5173/')
  expect(container.querySelector('input')).toBeNull()
  slot.remove()
})
