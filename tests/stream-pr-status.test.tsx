// @vitest-environment jsdom
import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StreamPrChip, StreamPrDetails } from '../src/renderer/components/desk/StreamPrStatus'
import type { StreamPr } from '../src/shared/stream-pr'

const pr: StreamPr = {
  repo: 'join3r/devtool', number: 9, title: 'Quota chip', url: 'https://github.com/join3r/devtool/pull/9', isDraft: false,
  head: 'me:chip', fromFork: true, baseBranch: 'master', headSha: 'h1', baseSha: 'aec13559a7e2f35a562919095bd56dc55891b009', ci: 'new', checkedAt: Date.now(),
  jobs: [
    { name: 'ubuntu', state: 'failed', url: 'https://github.com/x/job/1', failedTests: 30, newCount: 21, newFailures: Array.from({ length: 20 }, (_, i) => `a > ${i}`) },
    { name: 'macos', state: 'failed', failedTests: 5, known: true }
  ]
}

describe('a stream\'s PR on the project page', () => {
  let host: HTMLDivElement
  let root: Root
  const openExternal = vi.fn(async () => {})
  const streamPrsRefresh = vi.fn(async () => ({ prs: {} }))
  const $ = (id: string): HTMLElement => host.querySelector(`[data-testid="${id}"]`)!

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    ;(window as unknown as { api: unknown }).api = { openExternal, streamPrsRefresh, onStreamPrsChanged: () => () => {} }
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('names the PR and its result on the chip, and says whether the details are open', () => {
    const onClick = vi.fn()
    act(() => root.render(<StreamPrChip pr={pr} open={false} onClick={onClick} />))
    expect($('stream-pr-chip').textContent).toBe('PR 9 · 21 new failures')
    expect($('stream-pr-chip').getAttribute('aria-expanded')).toBe('false')
    act(() => $('stream-pr-chip').click())
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('shows both repositories, what is new, and what it was compared with', () => {
    act(() => root.render(<StreamPrDetails projectId="p1" pr={pr} />))
    const text = $('stream-pr-details').textContent!
    expect(text).toContain('me:chip → join3r/devtool master')
    expect(text).toContain('21 new of 30 failed')
    expect(text).toContain('and 1 more')
    expect(text).toContain('5 failed · all on base')
    expect(text).toContain('Compared with aec1355 · checked just now')
  })

  it('opens the PR, and asks GitHub again on Refresh', async () => {
    act(() => root.render(<StreamPrDetails projectId="p1" pr={pr} />))
    act(() => $('stream-pr-open').click())
    expect(openExternal).toHaveBeenCalledWith(pr.url)
    await act(async () => { $('stream-pr-refresh').click() })
    expect(streamPrsRefresh).toHaveBeenCalledWith('p1')
  })
})
