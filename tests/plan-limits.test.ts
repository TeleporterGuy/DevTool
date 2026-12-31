import { describe, expect, it } from 'vitest'
import { PlanLimits } from '../src/main/plan-limits'
import { accountLabel, busiestAccount, leadWindow, currentWindow, mergePlanAccounts, planAccountKey, planAccountsOf, type PlanAccount } from '../src/shared/plan-limits'
import { emptyChatState, reduceChat, type ChatEvent, type ChatState } from '../src/shared/claude-chat'

function tracker(now = 1000, ssh: Record<string, string> = {}): PlanLimits {
  return new PlanLimits({ selfLabel: 'This Mac', hostOfTab: (tabId) => ssh[tabId] ?? null, now: () => now })
}

/** Folds `event` into `state` and hands both to the tracker, as ClaudeChatManager.watch does. */
function feed(limits: PlanLimits, tabId: string, state: ChatState, event: ChatEvent): ChatState {
  const next = reduceChat(state, event)
  limits.observe(tabId, event, next)
  return next
}

const meta = (email: string, fiveHour: number, plan = 'max'): ChatEvent => ({
  t: 'meta',
  info: { account: { email, plan } },
  usage: { fiveHour: { utilization: fiveHour, resetsAt: '2026-10-31T15:00:00Z' }, sevenDay: { utilization: 30 } }
})

describe('PlanLimits', () => {
  it('keeps one entry per login, with the hosts whose tabs run on it', () => {
    const limits = tracker(1000, { remote: 'box (ssh)' })
    feed(limits, 'a', emptyChatState(), meta('me@example.com', 40))
    feed(limits, 'b', emptyChatState(), meta('me@example.com', 42))
    feed(limits, 'remote', emptyChatState(), meta('ops@example.com', 88, 'team'))
    expect(limits.accounts()).toEqual([
      { email: 'me@example.com', plan: 'max', fiveHour: { utilization: 42, resetsAt: '2026-10-31T15:00:00Z' }, sevenDay: { utilization: 30 }, readAt: 1000, hosts: ['This Mac'] },
      { email: 'ops@example.com', plan: 'team', fiveHour: { utilization: 88, resetsAt: '2026-10-31T15:00:00Z' }, sevenDay: { utilization: 30 }, readAt: 1000, hosts: ['box (ssh)'] }
    ])
  })

  it('moves a host to the login its tabs switched to', () => {
    const limits = tracker()
    feed(limits, 'a', emptyChatState(), meta('old@example.com', 10))
    feed(limits, 'a', emptyChatState(), meta('new@example.com', 20))
    expect(limits.accounts().map(a => [a.email, a.hosts])).toEqual([['new@example.com', ['This Mac']], ['old@example.com', []]])
  })

  it('ignores sessions without a claude.ai login, and other events', () => {
    const limits = tracker()
    let heard = 0
    limits.subscribe(() => { heard += 1 })
    feed(limits, 'a', emptyChatState(), { t: 'meta', usage: { fiveHour: { utilization: 5 } } })
    feed(limits, 'a', emptyChatState(), { t: 'meta', usage: { contextTokens: 5 } })
    expect(limits.accounts()).toEqual([])
    expect(heard).toBe(0)
  })

  it('tells listeners only when the numbers change', () => {
    const limits = tracker()
    let heard = 0
    limits.subscribe(() => { heard += 1 })
    const state = feed(limits, 'a', emptyChatState(), meta('me@example.com', 40))
    feed(limits, 'a', state, meta('me@example.com', 40))
    expect(heard).toBe(1)
    feed(limits, 'a', state, meta('me@example.com', 41))
    expect(heard).toBe(2)
  })

  it("names a server's own host after the server and merges its logins with this Mac's", () => {
    const limits = tracker(1000)
    feed(limits, 'a', emptyChatState(), meta('me@example.com', 40))
    limits.setForeign('srv', 'hetzner', [
      { email: 'me@example.com', plan: 'max', fiveHour: { utilization: 55 }, readAt: 2000, hosts: [''] }
    ])
    expect(limits.accounts()).toEqual([
      { email: 'me@example.com', plan: 'max', fiveHour: { utilization: 55 }, readAt: 2000, hosts: ['This Mac', 'hetzner'] }
    ])
    // A server's own list leaves its servers' out.
    expect(limits.own().map(a => a.fiveHour?.utilization)).toEqual([40])
    limits.setForeign('srv', 'hetzner', null)
    expect(limits.accounts()[0].hosts).toEqual(['This Mac'])
  })
})

describe('PlanLimits with Codex', () => {
  const codexState = (): ChatState => reduceChat(emptyChatState(), { t: 'meta', info: { agent: 'codex' } })
  const codexMeta = (email: string, sevenDay: number): ChatEvent => ({
    t: 'meta', info: { account: { email, plan: 'plus' } }, usage: { sevenDay: { utilization: sevenDay } }
  })

  it("keeps a ChatGPT login apart from a claude.ai login with the same email", () => {
    const limits = tracker(1000)
    feed(limits, 'claude', emptyChatState(), meta('me@example.com', 40))
    feed(limits, 'codex', codexState(), codexMeta('me@example.com', 7))
    expect(limits.accounts().map(a => [a.agent, a.email, a.plan, a.hosts])).toEqual([
      [undefined, 'me@example.com', 'max', ['This Mac']],
      ['codex', 'me@example.com', 'plus', ['This Mac']]
    ])
    expect(limits.own('claude').map(a => a.agent)).toEqual([undefined])
    expect(limits.own('codex').map(a => a.sevenDay?.utilization)).toEqual([7])
    expect(limits.lastRead('codex')).toBe(1000)
    expect(limits.lastRead(undefined)).toBe(1000)
  })

  it('takes a host off its ChatGPT login when Codex signs out', () => {
    const limits = tracker(1000)
    const state = feed(limits, 'codex', codexState(), codexMeta('me@example.com', 7))
    feed(limits, 'codex', state, { t: 'meta', info: { account: undefined } })
    expect(limits.accounts()[0].hosts).toEqual([])
    expect(limits.lastRead('codex')).toBe(0)
  })

  it('ignores Pi and Gemini chats', () => {
    const limits = tracker(1000)
    const pi = reduceChat(emptyChatState(), { t: 'meta', info: { agent: 'pi' } })
    feed(limits, 'pi', pi, codexMeta('me@example.com', 7))
    expect(limits.accounts()).toEqual([])
  })

  it('takes a background read for this host', () => {
    const limits = tracker(5000)
    limits.report('codex', { email: 'me@example.com', plan: 'pro' }, { fiveHour: { utilization: 3 } })
    expect(limits.accounts()).toEqual([
      { agent: 'codex', email: 'me@example.com', plan: 'pro', fiveHour: { utilization: 3 }, readAt: 5000, hosts: ['This Mac'] }
    ])
  })

  it("keeps a server's ChatGPT logins in a list of their own", () => {
    const limits = tracker(1000)
    limits.setForeign('srv', 'hetzner', [{ email: 'me@example.com', fiveHour: { utilization: 5 }, readAt: 2000, hosts: [''] }])
    limits.setForeign('srv', 'hetzner', [{ email: 'me@example.com', sevenDay: { utilization: 9 }, readAt: 2000, hosts: [''] }], 'codex')
    expect(limits.accounts().map(a => [a.agent, a.hosts])).toEqual([[undefined, ['hetzner']], ['codex', ['hetzner']]])
    // An entry claiming to be Codex's on the Claude list is Claude's there.
    limits.setForeign('old', 'box', [{ agent: 'codex', email: 'x@y', fiveHour: { utilization: 1 }, readAt: 1, hosts: [''] }])
    expect(limits.accounts().find(a => a.email === 'x@y')?.agent).toBeUndefined()
    limits.setForeign('srv', '', null, 'codex')
    expect(limits.accounts().map(a => a.agent)).toEqual([undefined, undefined])
  })
})

describe('plan-limits helpers', () => {
  it('merges a claude.ai and a ChatGPT login with the same email as two, Claude first', () => {
    const codex: PlanAccount = { agent: 'codex', email: 'a@y', readAt: 1, hosts: ['A'] }
    const claude: PlanAccount = { email: 'b@y', readAt: 1, hosts: ['A'] }
    const sameEmail: PlanAccount = { email: 'a@y', readAt: 1, hosts: ['B'] }
    expect(mergePlanAccounts([[codex, claude], [sameEmail]])).toEqual([sameEmail, claude, codex])
    expect(planAccountsOf([codex, claude], 'codex')).toEqual([codex])
    expect(planAccountKey(codex)).toBe('codex:a@y')
  })

  it('lets the latest read win when merging', () => {
    const a: PlanAccount = { email: 'x@y', fiveHour: { utilization: 1 }, readAt: 5, hosts: ['A'] }
    const b: PlanAccount = { email: 'x@y', fiveHour: { utilization: 2 }, readAt: 3, hosts: ['B', 'A'] }
    expect(mergePlanAccounts([[a], [b]])).toEqual([{ ...a, hosts: ['A', 'B'] }])
  })

  it('shows a window past its reset as unused', () => {
    const window = { utilization: 80, resetsAt: '2026-10-31T15:00:00Z' }
    expect(currentWindow(window, Date.parse('2026-10-31T14:00:00Z'))).toBe(window)
    expect(currentWindow(window, Date.parse('2026-10-31T15:00:01Z'))).toEqual({ utilization: 0 })
    expect(currentWindow({ utilization: 3 }, 0)).toEqual({ utilization: 3 })
  })

  it('names a login by its local part unless another shares it', () => {
    const all = [{ email: 'me@a.dev' }, { email: 'me@b.dev' }, { email: 'ops@b.dev' }] as PlanAccount[]
    expect(accountLabel('ops@b.dev', all)).toBe('ops')
    expect(accountLabel('me@a.dev', all)).toBe('me@a.dev')
  })
})

describe('busiestAccount', () => {
  const account = (email: string, fiveHour?: number, sevenDay?: number): PlanAccount => ({
    email,
    fiveHour: fiveHour === undefined ? undefined : { utilization: fiveHour },
    sevenDay: sevenDay === undefined ? undefined : { utilization: sevenDay },
    readAt: 0,
    hosts: []
  })

  it('picks the login nearest its 5-hour limit, else its weekly one', () => {
    expect(busiestAccount([account('a', 7), account('b', 40)], 0)?.email).toBe('b')
    expect(busiestAccount([account('a', undefined, 80), account('b', 10)], 0)?.email).toBe('a')
  })

  it('falls back to the first login before any has read a window, and none for no logins', () => {
    expect(busiestAccount([account('a'), account('b')], 0)?.email).toBe('a')
    expect(busiestAccount([], 0)).toBeUndefined()
  })
})

describe('Antigravity desktop quota', () => {
  it('replaces a busier login without dropping Claude or Codex history', () => {
    const limits = tracker()
    for (const agent of [undefined, 'codex', 'agy'] as const) {
      limits.report(agent, { email: 'old@example.com' }, { fiveHour: { utilization: 99 } })
      limits.report(agent, { email: 'new@example.com' }, { fiveHour: { utilization: 5 } })
    }
    const accounts = planAccountsOf(limits.accounts(), 'agy')
    expect(busiestAccount(accounts, 0)).toMatchObject({
      email: 'new@example.com', fiveHour: { utilization: 5 }, hosts: ['This Mac']
    })
    expect(limits.own('agy')).toHaveLength(1)
    for (const agent of [undefined, 'codex'] as const) {
      expect(planAccountsOf(limits.accounts(), agent)).toHaveLength(2)
    }
  })
})

it('takes Vibe\'s month from a chat or a probe on this desktop, and forgets it when Vibe is off', () => {
  const limits = tracker()
  const month = { utilization: 12, resetsAt: '2999-01-13T00:00:00Z' }
  limits.report('vibe', { email: 'me@example.com', plan: 'Free' }, { month })
  expect(limits.accounts()).toMatchObject([{ agent: 'vibe', email: 'me@example.com', plan: 'Free', month, hosts: ['This Mac'] }])
  expect(limits.lastRead('vibe')).toBeGreaterThan(0)
  limits.report('vibe', { email: 'me@example.com' }, { month }, 'SSH')
  expect(limits.accounts()[0].hosts).toEqual(['This Mac'])
  limits.clearLogin('vibe')
  expect(limits.accounts()).toEqual([])
})

it('leads with the fuller of Vibe\'s week and month', () => {
  const account = (week: number | undefined, month: number) => ({ agent: 'vibe' as const, email: 'a', readAt: 0, hosts: [], ...(week === undefined ? {} : { sevenDay: { utilization: week } }), month: { utilization: month } })
  expect(leadWindow(account(80, 20), 0)?.utilization).toBe(80)
  expect(leadWindow(account(10, 95), 0)?.utilization).toBe(95)
  expect(leadWindow(account(undefined, 5), 0)?.utilization).toBe(5)
})

it('rejects Antigravity from SSH hosts and servers and hides stale usage on a login-only switch', () => {
  const limits = tracker()
  const account = { email: 'old@example.com' }
  const usage = { fiveHour: { utilization: 99 } }
  limits.report('agy', account, usage, 'SSH')
  limits.setForeign('server', 'Remote', [{ ...account, ...usage, hosts: [''], readAt: 1 }], 'agy')
  expect(limits.accounts()).toEqual([])
  limits.report('agy', account, usage)
  limits.report('agy', { email: 'new@example.com' }, {})
  expect(limits.accounts()).toEqual([])
  expect(limits.lastRead('agy')).toBe(0)
})
