import { describe, expect, it, vi } from 'vitest'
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
    expect(read?.account).toEqual({ email: 'me@example.com' })
    expect(read?.usage.fiveHour?.utilization).toBe(75)
  })

  it('is null when signed out', async () => {
    const run = vi.fn(async () => { throw new Error('exit 1') })
    expect(await probeAgyAccount({ executable: 'agy', env: {}, log: () => {}, run })).toBeNull()
  })
})
