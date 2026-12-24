import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import type { ChildProcess } from 'child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  codexAccount,
  codexAuthText,
  codexLimitsUpdate,
  codexLimitsUsage,
  codexLoginStart,
  codexUsageReport,
  formatTokenCount,
  probeCodexAccount,
  recentTokens
} from '../src/main/agent-chat/codex-account'
import { CodexChatSession } from '../src/main/agent-chat/codex-session'
import { composerCommands, isCodexUsageCommand, parseLoginCommand, type ChatEvent } from '../src/shared/claude-chat'

const NOW = Date.parse('2026-12-12T12:00:00Z')
const at = (iso: string): number => Date.parse(iso) / 1000

const ACCOUNT = { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus', workspaceName: null }, requiresOpenaiAuth: true }
const LIMITS = {
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: at('2026-12-12T14:30:00Z') },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: at('2026-12-15T12:00:00Z') },
    credits: { hasCredits: true, unlimited: false, balance: '1015.1829' }
  },
  rateLimitsByLimitId: null
}

describe('codex account parsing', () => {
  it('reads a ChatGPT login, and nothing for the other ways Codex signs in', () => {
    expect(codexAccount(ACCOUNT)).toEqual({ email: 'me@example.com', plan: 'plus' })
    expect(codexAccount({ account: { type: 'chatgpt', email: 'x@y', planType: 'unknown' } })).toEqual({ email: 'x@y' })
    expect(codexAccount({ account: { type: 'chatgpt', email: null, planType: 'pro' } })).toBeNull()
    expect(codexAccount({ account: { type: 'apiKey' } })).toBeNull()
    expect(codexAccount({ account: null })).toBeNull()
    expect(codexAccount(undefined)).toBeNull()
    expect(codexAuthText({ account: null })).toMatch(/Use \/login/)
    expect(codexAuthText({ account: { type: 'apiKey' } })).toMatch(/API key/)
  })

  it('takes the windows of the codex limit, by their length', () => {
    expect(codexLimitsUsage(LIMITS)).toEqual({
      fiveHour: { utilization: 12, resetsAt: '2026-12-12T14:30:00.000Z' },
      sevenDay: { utilization: 40, resetsAt: '2026-12-15T12:00:00.000Z' }
    })
    // A plan with a weekly window only, in the per-limit view.
    const weekly = { primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: at('2026-12-18T00:00:00Z') }, secondary: null }
    expect(codexLimitsUsage({ rateLimits: { primary: null }, rateLimitsByLimitId: { codex: weekly, other: LIMITS.rateLimits } })).toEqual({
      sevenDay: { utilization: 1, resetsAt: '2026-12-18T00:00:00.000Z' }
    })
  })

  it("leaves another limit's update alone", () => {
    expect(codexLimitsUpdate({ limitId: 'codex_other', primary: { usedPercent: 90, windowDurationMins: 300 } })).toBeNull()
    expect(codexLimitsUpdate({ limitId: null, primary: { usedPercent: 9, windowDurationMins: 300 } })).toEqual({ fiveHour: { utilization: 9 } })
    expect(codexLimitsUpdate({ limitId: 'codex', secondary: { usedPercent: 3, windowDurationMins: 10080 } })).toEqual({ sevenDay: { utilization: 3 } })
  })

  it('reads what login/start hands back', () => {
    expect(codexLoginStart({ type: 'chatgpt', loginId: 'l1', authUrl: 'https://auth.openai.com/x' })).toEqual({ loginId: 'l1', url: 'https://auth.openai.com/x' })
    expect(codexLoginStart({ type: 'chatgptDeviceCode', loginId: 'l2', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'AB12-CD34' }))
      .toEqual({ loginId: 'l2', url: 'https://auth.openai.com/codex/device', code: 'AB12-CD34' })
    expect(codexLoginStart({ type: 'apiKey' })).toBeNull()
    expect(codexLoginStart({ type: 'chatgpt', loginId: 'l3' })).toBeNull()
  })

  it('sums the recent daily buckets', () => {
    const buckets = [
      { startDate: '2026-12-01', tokens: 1000 },
      { startDate: '2026-12-06', tokens: 10 },
      { startDate: '2026-12-11', tokens: 200 },
      { startDate: '2026-12-12', tokens: 3000 }
    ]
    expect(recentTokens(buckets, 1, NOW)).toBe(3000)
    expect(recentTokens(buckets, 7, NOW)).toBe(3210)
    expect(recentTokens('junk', 7, NOW)).toBeUndefined()
    expect(formatTokenCount(8_502_378_445)).toBe('8.5B')
    expect(formatTokenCount(234_703_806)).toBe('235M')
    expect(formatTokenCount(12_345)).toBe('12.3k')
    expect(formatTokenCount(950)).toBe('950')
  })

  it('writes /usage', () => {
    const usage = {
      summary: { lifetimeTokens: 8_502_378_445, peakDailyTokens: 234_703_806, currentStreakDays: 91 },
      dailyUsageBuckets: [{ startDate: '2026-12-12', tokens: 1_500_000 }, { startDate: '2026-12-10', tokens: 500_000 }]
    }
    expect(codexUsageReport({ account: ACCOUNT, rateLimits: LIMITS, usage }, NOW)).toBe([
      'ChatGPT account: me@example.com (plus plan)',
      '5-hour limit: 12% used · resets in 2h 30m',
      'Weekly limit: 40% used · resets in 3d 0h',
      'Credits: 1015.18',
      'Tokens: 1.5M today · 2M last 7 days · 8.5B all time',
      '(peak day 235M · 91-day streak)'
    ].join('\n'))
    expect(codexUsageReport({ account: { account: null } }, NOW)).toBe('Not signed in to ChatGPT. Use /login to sign in.')
    // A window whose reset has passed is unused.
    const passed = { rateLimits: { primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: at('2026-12-12T11:00:00Z') } } }
    expect(codexUsageReport({ account: ACCOUNT, rateLimits: passed }, NOW)).toContain('5-hour limit: 0% used')
  })
})

describe('codex commands', () => {
  it('adds /login, /logout and /usage to a Codex chat only', () => {
    const account = ['login', 'logout', 'usage']
    expect(composerCommands([], 'codex').map(c => c.name).filter(n => account.includes(n))).toEqual(account)
    const names = composerCommands([{ name: 'review', description: '' }], 'codex').map(c => c.name)
    expect(names[0]).toBe('review')
    expect(names.filter(n => n === 'review')).toHaveLength(1)
    expect(names.slice(-3)).toEqual(account)
    expect(composerCommands([], 'pi')).toEqual([])
    expect(parseLoginCommand('/login', 'codex')).toBe('chatgpt')
    expect(parseLoginCommand('/login device', 'codex')).toBe('device')
    expect(parseLoginCommand('/login sso', 'codex')).toBe('chatgpt')
    expect(parseLoginCommand('/login sso')).toBe('sso')
    expect(parseLoginCommand('/loginx', 'codex')).toBeNull()
    expect(isCodexUsageCommand(' /usage ')).toBe(true)
    expect(isCodexUsageCommand('/status')).toBe(true)
    expect(isCodexUsageCommand('/usage now')).toBe(false)
  })
})

/** A `codex app-server` stand-in: answers each request with `answer(method, params)`; null leaves it unanswered. */
function fakeAppServer(answer: (method: string, params: unknown, notify: (method: string, params: unknown) => void) => unknown) {
  const requests: Array<{ method: string; params: unknown }> = []
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: vi.fn(() => { child.emit('close', null, 'SIGTERM'); return true }) })
  const notify = (method: string, params: unknown): void => { stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`) }
  let buffer = ''
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)) as { id?: number; method?: string; params?: unknown }
      buffer = buffer.slice(newline + 1)
      if (message.id === undefined || !message.method) continue
      requests.push({ method: message.method, params: message.params })
      const result = answer(message.method, message.params, notify)
      if (result === null) continue
      if (result instanceof Error) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -1, message: result.message } })}\n`)
      else stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: result ?? {} })}\n`)
    }
  })
  return { child: child as unknown as ChildProcess, requests, notify }
}

function session(answer: Parameters<typeof fakeAppServer>[0]) {
  const server = fakeAppServer(answer)
  const events: ChatEvent[] = []
  const s = new CodexChatSession({
    cwd: '/tmp', sessionId: '', executable: 'codex', env: {},
    onEvent: (e) => events.push(e), onHook: () => {}, onPromptResolved: () => {}, onExit: () => {}, log: () => {},
    spawnProcess: () => server.child
  })
  return { session: s, events, server }
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5))

describe('CodexChatSession account', () => {
  let signedIn = false
  const answer = (method: string, params: unknown, notify: (method: string, params: unknown) => void): unknown => {
    switch (method) {
      case 'thread/start': return { thread: { id: 't1' }, cwd: '/tmp' }
      case 'model/list': return { data: [] }
      case 'account/read': return signedIn ? ACCOUNT : { account: null }
      case 'account/rateLimits/read': return signedIn ? LIMITS : new Error('codex account authentication required to read rate limits')
      case 'account/login/start': {
        const device = (params as { type: string }).type === 'chatgptDeviceCode'
        return device
          ? { type: 'chatgptDeviceCode', loginId: 'L', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'AB12-CD34' }
          : { type: 'chatgpt', loginId: 'L', authUrl: 'https://auth.openai.com/oauth' }
      }
      case 'account/login/cancel':
        setTimeout(() => notify('account/login/completed', { loginId: 'L', success: false, error: 'Login was not completed' }), 0)
        return { status: 'canceled' }
      case 'account/logout':
        signedIn = false
        setTimeout(() => notify('account/updated', { authMode: null, planType: null }), 0)
        return {}
      default: return {}
    }
  }

  it('reports the login and its windows once started, and signs in and out', async () => {
    signedIn = true
    const { session: s, events, server } = session(answer)
    await s.start()
    await tick()
    const metas = events.filter((e): e is Extract<ChatEvent, { t: 'meta' }> => e.t === 'meta')
    expect(metas.some(e => e.info?.account?.email === 'me@example.com' && e.usage?.fiveHour?.utilization === 12)).toBe(true)
    expect(server.requests.find(r => r.method === 'account/rateLimits/read')?.params).toEqual({ excludeResetCreditDetails: true })

    // /logout: the account goes, and the meta says so.
    events.length = 0
    await s.logout()
    await tick()
    expect(events.some(e => e.t === 'meta' && e.info && 'account' in e.info && e.info.account === undefined)).toBe(true)

    // /login: the page, then the completed notification signs in.
    const started: Array<[string, string | undefined]> = []
    const run = s.login('chatgpt', (url, code) => started.push([url, code]))
    await tick()
    expect(started).toEqual([['https://auth.openai.com/oauth', undefined]])
    signedIn = true
    server.notify('account/login/completed', { loginId: 'L', success: true, error: null })
    expect(await run.done).toEqual({ ok: true, output: '' })
    expect(await s.refreshAccount()).toEqual({ email: 'me@example.com', plan: 'plus' })
    s.close()
  })

  it('cancels a device-code sign-in', async () => {
    signedIn = false
    const { session: s, server } = session(answer)
    await s.start()
    const started: Array<[string, string | undefined]> = []
    const run = s.login('device', (url, code) => started.push([url, code]))
    await tick()
    expect(started).toEqual([['https://auth.openai.com/codex/device', 'AB12-CD34']])
    run.cancel()
    expect(await run.done).toEqual({ ok: false, output: 'Cancelled.' })
    await tick()
    expect(server.requests.filter(r => r.method === 'account/login/cancel')).toEqual([{ method: 'account/login/cancel', params: { loginId: 'L' } }])
    s.close()
  })

  it('gives up on a sign-in nobody finishes, and when Codex stops', async () => {
    const { session: s } = session(answer)
    await s.start()
    const timedOut = s.login('chatgpt', () => {}, 20)
    expect(await timedOut.done).toEqual({ ok: false, output: 'Sign-in timed out.' })
    const stopped = s.login('chatgpt', () => {})
    await tick()
    s.close()
    expect((await stopped.done).ok).toBe(false)
  })

  it('writes /usage from the app-server', async () => {
    signedIn = true
    const { session: s } = session((method, params, notify) => method === 'account/usage/read'
      ? { summary: { lifetimeTokens: 2000 }, dailyUsageBuckets: [] }
      : answer(method, params, notify))
    await s.start()
    const text = await s.usageReport()
    expect(text).toMatch(/^ChatGPT account: me@example.com \(plus plan\)\n5-hour limit: \d+% used/)
    expect(text).toContain('Tokens: 0 today · 0 last 7 days · 2k all time')
    s.close()
  })
})

describe('probeCodexAccount', () => {
  it('reads the login and windows from a short-lived app-server, then stops it', async () => {
    const server = fakeAppServer((method) => method === 'account/read' ? ACCOUNT : method === 'account/rateLimits/read' ? LIMITS : {})
    const read = await probeCodexAccount({ executable: 'codex', env: {}, log: () => {}, spawnProcess: () => server.child })
    expect(read).toEqual({ account: { email: 'me@example.com', plan: 'plus' }, usage: codexLimitsUsage(LIMITS) })
    expect(server.requests.map(r => r.method)).toEqual(['initialize', 'account/read', 'account/rateLimits/read'])
    expect(server.child.kill).toHaveBeenCalled()
  })

  it('is null when signed out, or when the app-server never answers', async () => {
    const out = fakeAppServer((method) => method === 'account/read' ? { account: null } : {})
    expect(await probeCodexAccount({ executable: 'codex', env: {}, log: () => {}, spawnProcess: () => out.child })).toBeNull()
    const silent = fakeAppServer(() => null)
    expect(await probeCodexAccount({ executable: 'codex', env: {}, log: () => {}, timeoutMs: 20, spawnProcess: () => silent.child })).toBeNull()
    expect(silent.child.kill).toHaveBeenCalled()
  })
})
