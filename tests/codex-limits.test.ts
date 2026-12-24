import { describe, expect, it, vi } from 'vitest'
import { CodexLimitsPoller } from '../src/main/codex-limits'

describe('CodexLimitsPoller', () => {
  const read = { account: { email: 'me@example.com', plan: 'plus' }, usage: { sevenDay: { utilization: 4 } } }

  it('reads only when no chat has read the windows lately', async () => {
    let now = 1_000_000
    let last = 0
    const probe = vi.fn(async () => read)
    const report = vi.fn(() => { last = now })
    const poller = new CodexLimitsPoller({ probe, report, lastRead: () => last, now: () => now, intervalMs: 60_000 })
    await poller.tick()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(read.account, read.usage)
    now += 30_000
    await poller.tick()
    expect(probe).toHaveBeenCalledTimes(1)
    now += 60_000
    await poller.tick()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('waits longer after a look that found no ChatGPT login', async () => {
    let now = 1_000_000
    const probe = vi.fn(async () => null)
    const poller = new CodexLimitsPoller({ probe, report: () => {}, lastRead: () => 0, now: () => now, intervalMs: 60_000, idleMs: 600_000 })
    await poller.tick()
    now += 120_000
    await poller.tick()
    expect(probe).toHaveBeenCalledTimes(1)
    now += 600_000
    await poller.tick()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('runs one probe at a time, and none once stopped', async () => {
    let finish!: (value: null) => void
    const probe = vi.fn(() => new Promise<null>((resolve) => { finish = resolve }))
    const poller = new CodexLimitsPoller({ probe, report: () => {}, lastRead: () => 0 })
    const first = poller.tick()
    await poller.tick()
    expect(probe).toHaveBeenCalledTimes(1)
    finish(null)
    await first
    poller.stop()
    await poller.tick()
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('looks first after startup, then on its interval', async () => {
    vi.useFakeTimers()
    try {
      const probe = vi.fn(async () => null)
      const poller = new CodexLimitsPoller({ probe, report: () => {}, lastRead: () => 0, firstMs: 1000, intervalMs: 60_000, idleMs: 0 })
      poller.start()
      await vi.advanceTimersByTimeAsync(999)
      expect(probe).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(probe).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(probe).toHaveBeenCalledTimes(2)
      poller.stop()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
