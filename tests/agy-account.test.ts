import { describe, expect, it, vi } from 'vitest'
import { LoginLimits } from '../src/main/login-limits'
import { PlanLimits } from '../src/main/plan-limits'
import { agyAccount, agyUsage, probeAgyAccount } from '../src/main/agent-chat/agy-account'

const USAGE = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-27T21:45:07Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-21T02:45:07Z' }
          ]
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5 },
            { id: '3p-5h', window: '5h', remaining_fraction: 1 }
          ]
        }
      ]
    }
  }
})

describe('agyAccount', () => {
  it('reads the email from login --status', () => {
    expect(agyAccount('Signed in as me@example.com (Google OAuth).\n')).toEqual({ email: 'me@example.com' })
    expect(agyAccount('Not signed in.')).toBeNull()
  })
})

describe('agyUsage', () => {
  it('takes the busiest group per window and lists every group', () => {
    const usage = agyUsage(USAGE)
    expect(usage.fiveHour).toEqual({ utilization: 75, resetsAt: '2026-12-21T02:45:07Z' })
    expect(usage.sevenDay).toEqual({ utilization: 50 })
    expect(usage.models?.map(m => m.name)).toEqual([
      'Gemini Models · weekly', 'Gemini Models · 5-hour', 'Claude and GPT models · weekly', 'Claude and GPT models · 5-hour'
    ])
    expect(usage.models?.[0]?.utilization).toBeCloseTo(10)
  })

  it('reports nothing for output it cannot read', () => {
    expect(agyUsage('not json')).toEqual({})
    expect(agyUsage('{"command":{"data":{}}}')).toEqual({})
  })
})

describe('probeAgyAccount', () => {
  it('reads the login, then its quota', async () => {
    const run = vi.fn(async (_file: string, args: string[]) => args[0] === 'login' ? 'Signed in as me@example.com (Google OAuth).' : USAGE)
    const read = await probeAgyAccount({ executable: 'agy', env: {}, log: () => {}, run })
    expect(read).toMatchObject({ account: { email: 'me@example.com' }, usage: { fiveHour: { utilization: 75 } } })
  })

  it('recognizes explicit logout on stdout or an exit-1 diagnostic', async () => {
    const run = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce('Not signed in.')
      .mockRejectedValueOnce(Object.assign(new Error('exit 1'), { code: 1, stderr: 'Not signed in.' }))
    const options = { executable: 'agy', env: {}, log: () => {}, run }
    expect(await probeAgyAccount(options)).toBe('signed-out')
    expect(await probeAgyAccount(options)).toBe('signed-out')
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('keeps a confirmed new identity even if usage fails', async () => {
    const run = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce('Signed in as new@example.com (Google OAuth).')
      .mockRejectedValueOnce(new Error('timeout'))
    expect(await probeAgyAccount({ executable: 'agy', env: {}, log: () => {}, run }))
      .toEqual({ account: { email: 'new@example.com' }, usage: {} })
  })

  it('treats a generic failure as unknown', async () => {
    const run = vi.fn(async () => { throw new Error('exit 1') })
    expect(await probeAgyAccount({ executable: 'agy', env: {}, log: () => {}, run })).toBeNull()
  })
})

describe('LoginLimits (Antigravity)', () => {
  const read = { account: { email: 'old@example.com' }, usage: { fiveHour: { utilization: 99 } } }

  it('clears subscribers on logout and disable, ignoring late probes across re-enable', async () => {
    vi.useFakeTimers()
    const limits = new PlanLimits({ selfLabel: 'Desktop', hostOfTab: () => null })
    const changed = vi.fn(() => limits.accounts())
    limits.subscribe(changed)
    let finish!: (value: typeof read) => void
    const probe = vi.fn<() => ReturnType<typeof probeAgyAccount>>()
      .mockResolvedValueOnce(read)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('signed-out')
      .mockResolvedValueOnce(read)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const agy = new LoginLimits(limits, 'agy', { probe, intervalMs: 5 * 60_000, idleMs: 30 * 60_000 })
    try {
      agy.setEnabled(true)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(limits.accounts()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(limits.accounts()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(changed).toHaveLastReturnedWith([])
      expect(limits.lastRead('agy')).toBe(0)
      agy.setEnabled(false)
      agy.setEnabled(true)
      await vi.advanceTimersByTimeAsync(20_000 + 5 * 60_000)
      expect(limits.accounts()).toHaveLength(1)
      agy.setEnabled(false)
      expect(changed).toHaveLastReturnedWith([])
      agy.setEnabled(true)
      finish(read)
      await vi.advanceTimersByTimeAsync(0)
      expect(limits.accounts()).toEqual([])
    } finally {
      agy.setEnabled(false)
      vi.useRealTimers()
    }
  })
})
