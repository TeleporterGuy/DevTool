// @vitest-environment jsdom
import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OpenPrList from '../src/renderer/components/desk/OpenPrList'
import { StreamPrChip, StreamPrDetails } from '../src/renderer/components/desk/StreamPrStatus'
import type { ProjectPrs, StreamPr } from '../src/shared/stream-pr'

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
  const streamPrsCompare = vi.fn(async () => ({ prs: {} }))
  const $ = (id: string): HTMLElement => host.querySelector(`[data-testid="${id}"]`)!

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    ;(window as unknown as { api: unknown }).api = { openExternal, streamPrsRefresh, streamPrsCompare, onStreamPrsChanged: () => () => {} }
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

  const page = (states: Record<string, ProjectPrs>) => act(async () => root.render(
    <OpenPrList projectId="p1" projects={[{ id: 'p1', name: 'Fork' }, { id: 'p2', name: 'Upstream' }]} states={states} streamName={() => 'main'} headCls="" now={Date.now()} />
  ))
  const list = (all: StreamPr[] | undefined, more = false) => page({ p1: { prs: { s1: pr }, all, repo: 'join3r/devtool', ...(more ? { more: ['join3r/devtool'] } : {}) } })
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="open-pr-row"]')]

  it('lists every open PR in a box that scrolls, naming the stream of those that have one', async () => {
    await list([{ ...pr, mine: true, author: 'me' }, { ...pr, number: 12, title: 'Theirs', author: 'zoe', ci: 'passed', jobs: [] }], true)
    expect($('open-prs-title').textContent).toBe('Open pull requests · 2+')
    expect($('open-prs-list').className).toContain('overflow-y-auto')
    expect(rows().map(row => row.textContent)).toEqual([expect.stringMatching(/PR 9Quota chipmainyou21 new failures/), expect.stringMatching(/PR 12TheirszoeCI passed/)])
  })

  it('opens one PR\'s details, comparing its failures if nobody did yet', async () => {
    await list([{ ...pr, ci: 'unknown', uncompared: true }])
    expect(streamPrsCompare).not.toHaveBeenCalled()
    await act(async () => rows()[0].click())
    expect($('stream-pr-details')).toBeTruthy()
    expect(streamPrsCompare).toHaveBeenCalledExactlyOnceWith('p1', 'join3r/devtool#9')
  })

  it('keeps other repositories\' PRs behind a chip that names their project', async () => {
    const all = [{ ...pr, mine: true }, { ...pr, number: 12, ci: 'passed' as const, jobs: [] }]
    await page({ p1: { prs: {}, all, repo: 'me/devtool' }, p2: { prs: { s2: pr }, all, repo: 'join3r/devtool' } })
    expect($('open-prs-title').textContent).toBe('No open pull requests')
    expect(rows()).toHaveLength(0)
    const chips = () => [...host.querySelectorAll<HTMLElement>('[data-testid="other-prs-chip"]')]
    expect(chips().map(chip => chip.textContent)).toEqual(['Upstream2'])
    expect(chips()[0].title).toContain('Yours: PR 9, 21 new failures')
    await act(async () => { chips()[0].click() })
    expect($('other-prs-list').querySelectorAll('[data-testid="open-pr-row"]')).toHaveLength(2)
    await act(async () => { chips()[0].click() })
    expect(rows()).toHaveLength(0)
  })

  it('says there are none only once GitHub answered', async () => {
    await list(undefined)
    expect($('open-prs')).toBeNull()
    await list([])
    expect($('open-prs').textContent).toBe('No open pull requests')
  })
})
