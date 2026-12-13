// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import Timeline from '../src/renderer/components/claude-chat/Timeline'
import { chatFileLink } from '../src/shared/chat-file-link'

void React
afterEach(cleanup)

it.each([false, true])('opens local Markdown table links without navigating chat (folded %s)', (folded) => {
  const onOpenLink = vi.fn()
  const text = `[Comparison](file:///private/tmp/compare.html)

| Desktop | Mobile |
| --- | --- |
| [**Screenshot**](file:///private/tmp/chat%20light.png) | [Menu](/tmp/menu.jpg) |`
  render(<Timeline items={[{ kind: 'text', id: '1', text }]} busy={false} compacting={false} waiting={false} onOpenLink={onOpenLink} folded={folded} />)
  expect(screen.getByRole('link', { name: 'Screenshot' }).closest('td')).toBeTruthy()
  for (const label of ['Screenshot', 'Menu', 'Comparison']) {
    expect(fireEvent.click(screen.getByText(label))).toBe(false)
  }
  expect(onOpenLink.mock.calls).toEqual([
    ['file:///private/tmp/chat%20light.png'], ['file:///tmp/menu.jpg'], ['file:///private/tmp/compare.html']
  ])
})

it.each(['file://server/share/x.png', '//server/x.png', 'file:////server/x.png', 'file:///%5Cserver/x.png',
  'file:///tmp/x.command', 'file:///tmp/x.svg', 'file:///tmp/%zz.png', 'javascript:alert(1)', 'https://example.com/x.png'
])('rejects %s as a local preview', (href) => {
  expect(chatFileLink(href)).toBeNull()
})
