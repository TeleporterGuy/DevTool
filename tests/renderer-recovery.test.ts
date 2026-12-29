import { describe, expect, it } from 'vitest'
import { createRendererRecovery } from '../src/main/renderer-recovery'

describe('createRendererRecovery', () => {
  it('reloads after a kill or crash, not after a clean exit', () => {
    const shouldReload = createRendererRecovery(() => 0)
    expect(shouldReload('clean-exit')).toBe(false)
    expect(shouldReload('killed')).toBe(true)
    expect(shouldReload('crashed')).toBe(true)
  })

  it('stops a crash loop, and recovers again once a minute has passed', () => {
    let now = 0
    const shouldReload = createRendererRecovery(() => now)
    expect([1, 2, 3, 4].map(() => shouldReload('crashed'))).toEqual([true, true, true, false])
    now = 60_000
    expect(shouldReload('crashed')).toBe(true)
  })
})
