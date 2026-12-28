// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import DeskPlant, { MAX_LEAVES } from '../src/renderer/components/desk/DeskPlant'
import { expectStamp, newlyNeedsYou, playFinished, playPaperPlane, playRaisedHand, playSurfers, setOpenTasks, setWhimsyEnabled, stampLeavingRow } from '../src/renderer/components/desk/whimsy'

void React

let reduced = false
let settle: Array<() => void> = []
const animate = vi.fn(() => {
  const animation: { finished: Promise<void>; onfinish: (() => void) | null } = { finished: Promise.resolve(), onfinish: null }
  settle.push(() => animation.onfinish?.())
  return animation
})

beforeEach(() => {
  reduced = false
  settle = []
  animate.mockClear()
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
  Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true })
  setWhimsyEnabled(true)
  setOpenTasks(new Set())
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  Reflect.deleteProperty(Element.prototype, 'animate')
  vi.unstubAllGlobals()
})

function addRow(id: string): HTMLElement {
  document.body.innerHTML = `<div><div data-testid="desk-row" data-task-id="${id}"><i data-whimsy-dot></i></div></div>`
  return document.querySelector<HTMLElement>('[data-task-id]')!
}
const ghosts = (): number => document.querySelectorAll('[data-whimsy="stamp"]').length

it('stamps the row of a task Done closed, then clears the copy away', async () => {
  const row = addRow('a')
  expectStamp('a')
  stampLeavingRow('a', row)
  row.remove()
  expect(ghosts()).toBe(1)
  expect(document.querySelector('[data-task-id], [data-testid]')).toBeNull()
  await vi.waitFor(() => expect(ghosts()).toBe(0))
  expect(animate).toHaveBeenCalledTimes(2)
})

it('leaves no stamp on a row that only moved, or that Done did not close', async () => {
  setOpenTasks(new Set(['b']))
  const moved = addRow('b')
  expectStamp('b')
  stampLeavingRow('b', moved)
  await Promise.resolve()
  stampLeavingRow('c', addRow('c'))
  expect(ghosts()).toBe(0)
  expect(animate).not.toHaveBeenCalled()
})

it('waves only for a listed task that starts to need you', () => {
  const before = { known: new Set(['a', 'b']), needsYou: new Set(['b']) }
  expect(newlyNeedsYou(before, new Set(['a', 'b', 'new']))).toEqual(['a'])
  expect(newlyNeedsYou(null, new Set(['a']))).toEqual([])
})

it('raises one hand and takes it down', () => {
  addRow('a')
  playRaisedHand(document.body, 'a')
  playRaisedHand(document.body, 'a')
  expect(document.querySelectorAll('[data-whimsy="hand"]')).toHaveLength(1)
  settle.forEach(done => done())
  expect(document.querySelector('[data-whimsy="hand"]')).toBeNull()
})

it('clears up by the clock when a covered window freezes the animations', () => {
  vi.useFakeTimers()
  try {
    const row = addRow('a')
    playRaisedHand(document.body, 'a')
    playPaperPlane(row, row)
    expect(document.querySelectorAll('[data-whimsy]')).toHaveLength(2)
    vi.runAllTimers()
    expect(document.querySelector('[data-whimsy]')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('hops once for each finish, and not for one from before the window opened', () => {
  const mark = document.createElement('span')
  const at = Date.now() + 1000
  playFinished('a', at, mark)
  playFinished('a', at, mark)
  playFinished('b', 1, mark)
  expect(animate).toHaveBeenCalledTimes(1)
})

it('plays nothing when switched off or when the system reduces motion', () => {
  const play = (): void => {
    const row = addRow('d')
    expectStamp('d')
    stampLeavingRow('d', row)
    playRaisedHand(document.body, 'd')
    playPaperPlane(row, row)
  }
  setWhimsyEnabled(false)
  play()
  setWhimsyEnabled(true)
  reduced = true
  play()
  expect(animate).not.toHaveBeenCalled()
  expect(document.querySelector('[data-whimsy]')).toBeNull()
})

it('rolls a ball over the Working icon for each working task, up to three', () => {
  document.body.innerHTML = '<svg><path/><circle/><circle/><circle/></svg>'
  const icon = document.querySelector('svg')!
  Object.assign(icon.querySelector('path')!, { getTotalLength: () => 10, getPointAtLength: (x: number) => ({ x, y: 0 }) })
  // The balls and the line.
  for (const [working, calls] of [[0, 0], [1, 2], [3, 4], [9, 4]] as const) {
    animate.mockClear()
    playSurfers(icon, working)
    expect(animate).toHaveBeenCalledTimes(calls)
  }
  animate.mockClear()
  setWhimsyEnabled(false)
  playSurfers(icon, 3)
  expect(animate).not.toHaveBeenCalled()
})

it('grows a leaf for each task done today, up to a full plant', () => {
  const leaves = (): number => document.querySelectorAll('[data-leaf]').length
  const { rerender } = render(<DeskPlant done={0} />)
  expect(leaves()).toBe(1)
  rerender(<DeskPlant done={4} />)
  expect(leaves()).toBe(4)
  // One, then only the three new ones.
  expect(animate).toHaveBeenCalledTimes(4)
  rerender(<DeskPlant done={50} />)
  expect(leaves()).toBe(MAX_LEAVES)
  animate.mockClear()
  fireEvent.click(screen.getByTestId('desk-plant'))
  expect(animate).toHaveBeenCalledTimes(MAX_LEAVES)
})
