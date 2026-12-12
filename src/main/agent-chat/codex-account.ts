import os from 'os'
import type { ChatAccount, ChatLimitWindow, ChatUsage } from '../../shared/claude-chat'
import { codexRateLimits } from './codex-translate'
import { spawnJsonl, type JsonlChild } from './session'

/**
 * The ChatGPT login behind Codex, read over `codex app-server`'s `account/*`
 * requests: who is signed in, the plan's windows, the token-usage summary, and
 * what `account/login/start` hands back. The parsing is pure and lenient, like
 * `codex-translate.ts`: the protocol belongs to whichever `codex` is installed.
 */

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

/** `account/read`'s result as a login: a ChatGPT sign-in with its email, else null (signed out, an API key, a cloud provider). */
export function codexAccount(result: unknown): ChatAccount | null {
  const account = obj(obj(result)?.account)
  const email = str(account?.email)
  if (account?.type !== 'chatgpt' || !email) return null
  const plan = str(account.planType)
  return { email, ...(plan && plan !== 'unknown' ? { plan } : {}) }
}

/** How Codex is signed in, in words, for `/usage` when there is no ChatGPT login. */
export function codexAuthText(result: unknown): string {
  const account = obj(obj(result)?.account)
  switch (account?.type) {
    case 'chatgpt': return 'Signed in with ChatGPT.'
    case 'apiKey': return 'Signed in with an OpenAI API key: no ChatGPT plan limits.'
    case 'amazonBedrock': return 'Using Amazon Bedrock: no ChatGPT plan limits.'
    case 'gcp': return 'Using Google Cloud: no ChatGPT plan limits.'
    default: return 'Not signed in to ChatGPT. Use /login to sign in.'
  }
}

/** The snapshot of the `codex` limit: the one Codex chats draw on. Other buckets (a model's own) are left out. */
function codexSnapshot(result: unknown): unknown {
  const r = obj(result)
  return obj(r?.rateLimitsByLimitId)?.codex ?? r?.rateLimits
}

/** `account/rateLimits/read`'s result as the windows the status bar shows. */
export function codexLimitsUsage(result: unknown): ChatUsage {
  return codexRateLimits(codexSnapshot(result))
}

/**
 * `account/rateLimits/updated`'s snapshot, when it is about the `codex` limit
 * (or names none); null for another bucket's, which would overwrite the windows.
 */
export function codexLimitsUpdate(rateLimits: unknown): ChatUsage | null {
  const limitId = obj(rateLimits)?.limitId
  if (typeof limitId === 'string' && limitId && limitId !== 'codex') return null
  return codexRateLimits(rateLimits)
}

/** What `account/login/start` hands back for a ChatGPT sign-in: the page to open, and the code to enter on it for a device-code one. */
export interface CodexLoginStart {
  loginId: string
  url: string
  code?: string
}

export function codexLoginStart(result: unknown): CodexLoginStart | null {
  const r = obj(result)
  const loginId = str(r?.loginId)
  if (!r || !loginId) return null
  if (r.type === 'chatgpt') {
    const url = str(r.authUrl)
    return url ? { loginId, url } : null
  }
  if (r.type === 'chatgptDeviceCode') {
    const url = str(r.verificationUrl)
    const code = str(r.userCode)
    return url && code ? { loginId, url, code } : null
  }
  return null
}

/** "8.5B", "234.7M", "12k", "950". */
export function formatTokenCount(tokens: number): string {
  const units: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']]
  for (const [size, unit] of units) {
    if (tokens >= size) return `${+(tokens / size).toFixed(tokens >= size * 100 ? 0 : 1)}${unit}`
  }
  return String(Math.round(tokens))
}

/** Time left until `iso`, as the status bar says it: "42m", "3h 12m", "2d 5h". */
export function formatTimeLeft(iso: string, now: number): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return ''
  const minutes = Math.ceil((at - now) / 60_000)
  if (minutes <= 0) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

function windowLine(label: string, window: ChatLimitWindow | undefined, now: number): string | null {
  if (!window) return null
  const passed = window.resetsAt ? Date.parse(window.resetsAt) <= now : false
  const used = passed ? 0 : Math.round(window.utilization)
  const left = window.resetsAt && !passed ? formatTimeLeft(window.resetsAt, now) : ''
  return `${label}: ${used}% used${left ? ` · resets in ${left}` : ''}`
}

/** The tokens of the last `days` days (today included) from `account/usage/read`'s daily buckets. */
export function recentTokens(buckets: unknown, days: number, now: number): number | undefined {
  if (!Array.isArray(buckets)) return undefined
  const today = new Date(now)
  const from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (days - 1))).toISOString().slice(0, 10)
  let total = 0
  for (const raw of buckets) {
    const bucket = obj(raw)
    const start = str(bucket?.startDate)
    const tokens = num(bucket?.tokens)
    if (start && tokens !== undefined && start >= from) total += tokens
  }
  return total
}

/** What `/usage` (or `/status`) in a Codex chat says: the login and plan, its windows, credits, and token usage. */
export function codexUsageReport(input: { account: unknown; rateLimits?: unknown; usage?: unknown }, now: number): string {
  const login = codexAccount(input.account)
  if (!login) return codexAuthText(input.account)
  const lines = [`ChatGPT account: ${login.email}${login.plan ? ` (${login.plan} plan)` : ''}`]
  const workspace = str(obj(obj(input.account)?.account)?.workspaceName)
  if (workspace) lines.push(`Workspace: ${workspace}`)
  if (input.rateLimits !== undefined) {
    const windows = codexLimitsUsage(input.rateLimits)
    const five = windowLine('5-hour limit', windows.fiveHour, now)
    const week = windowLine('Weekly limit', windows.sevenDay, now)
    if (five) lines.push(five)
    if (week) lines.push(week)
    if (!five && !week) lines.push('No plan limits reported.')
    const snapshot = obj(codexSnapshot(input.rateLimits))
    const credits = obj(snapshot?.credits)
    const balance = num(credits?.balance)
    if (credits?.unlimited === true) lines.push('Credits: unlimited')
    else if (credits?.hasCredits === true && balance !== undefined) lines.push(`Credits: ${balance.toFixed(2)}`)
    if (snapshot?.rateLimitReachedType && typeof snapshot.rateLimitReachedType === 'string') lines.push(`Limit reached: ${snapshot.rateLimitReachedType}`)
  }
  const usage = obj(input.usage)
  if (usage) {
    const summary = obj(usage.summary)
    const week = recentTokens(usage.dailyUsageBuckets, 7, now)
    const today = recentTokens(usage.dailyUsageBuckets, 1, now)
    const lifetime = num(summary?.lifetimeTokens)
    const peak = num(summary?.peakDailyTokens)
    const streak = num(summary?.currentStreakDays)
    const parts = [
      today !== undefined ? `${formatTokenCount(today)} today` : '',
      week !== undefined ? `${formatTokenCount(week)} last 7 days` : '',
      lifetime !== undefined ? `${formatTokenCount(lifetime)} all time` : ''
    ].filter(Boolean)
    if (parts.length > 0) lines.push(`Tokens: ${parts.join(' · ')}`)
    const extra = [
      peak !== undefined ? `peak day ${formatTokenCount(peak)}` : '',
      streak ? `${streak}-day streak` : ''
    ].filter(Boolean)
    if (extra.length > 0) lines.push(`(${extra.join(' · ')})`)
  }
  return lines.join('\n')
}

export type CodexRequest = (method: string, params: unknown) => Promise<unknown>

/** The login and its windows, read over a running app-server. A failed read of the windows leaves them out. */
export async function readCodexAccount(request: CodexRequest): Promise<{ account: ChatAccount | null; usage: ChatUsage }> {
  const account = codexAccount(await request('account/read', {}))
  if (!account) return { account: null, usage: {} }
  try {
    return { account, usage: codexLimitsUsage(await request('account/rateLimits/read', { excludeResetCreditDetails: true })) }
  } catch {
    return { account, usage: {} }
  }
}

/** `/usage` read over a running app-server: the login, then its windows and token usage when there is one. */
export async function readCodexUsageReport(request: CodexRequest, now: () => number = Date.now): Promise<string> {
  const account = await request('account/read', {})
  if (!codexAccount(account)) return codexAuthText(account)
  const [rateLimits, usage] = await Promise.all([
    request('account/rateLimits/read', { excludeResetCreditDetails: true }).catch(() => undefined),
    request('account/usage/read', {}).catch(() => undefined)
  ])
  return codexUsageReport({ account, rateLimits, usage }, now())
}

export interface CodexProbeOptions {
  executable: string
  env: Record<string, string | undefined>
  wrap?: (file: string, args: string[]) => { file: string; args: string[] }
  log: (message: string) => void
  timeoutMs?: number
  /** Tests swap the process. */
  spawnProcess?: Parameters<typeof spawnJsonl>[0]['spawnProcess']
}

/**
 * One read of the login and its windows from a short-lived `codex app-server`,
 * for the status bar while no Codex chat is open. Null when it can't be read.
 */
export function probeCodexAccount(options: CodexProbeOptions): Promise<{ account: ChatAccount; usage: ChatUsage } | null> {
  return new Promise((resolve) => {
    let nextId = 1
    let done = false
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()
    let child: JsonlChild | null = null
    const finish = (value: { account: ChatAccount; usage: ChatUsage } | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      for (const waiter of pending.values()) waiter.reject(new Error('Codex stopped.'))
      pending.clear()
      child?.kill()
      resolve(value)
    }
    const timer = setTimeout(() => {
      options.log('codexProbe timed out')
      finish(null)
    }, options.timeoutMs ?? 30_000)
    const request: CodexRequest = (method, params) => new Promise((resolveRequest, reject) => {
      if (done || !child) return reject(new Error('Codex is not running.'))
      const id = nextId++
      pending.set(id, { resolve: resolveRequest, reject })
      child.write({ jsonrpc: '2.0', id, method, params })
    })
    try {
      child = spawnJsonl({
        cwd: os.homedir(),
        sessionId: '',
        executable: options.executable,
        env: options.env,
        wrap: options.wrap,
        log: options.log,
        spawnProcess: options.spawnProcess,
        onEvent: () => {},
        onHook: () => {},
        onPromptResolved: () => {},
        onExit: () => {}
      }, ['app-server'], {
        onRecord: (record) => {
          const m = obj(record)
          if (!m || m.method !== undefined || typeof m.id !== 'number') return
          const waiter = pending.get(m.id)
          if (!waiter) return
          pending.delete(m.id)
          const error = obj(m.error)
          if (error) waiter.reject(new Error(str(error.message) ?? 'Codex request failed'))
          else waiter.resolve(m.result)
        },
        onExit: (error) => {
          if (!done && error) options.log(`codexProbe exit error=${JSON.stringify(error.slice(0, 300))}`)
          finish(null)
        }
      })
    } catch (err) {
      options.log(`codexProbe spawn error=${err instanceof Error ? err.message : String(err)}`)
      finish(null)
      return
    }
    void (async () => {
      try {
        await request('initialize', { clientInfo: { name: 'devtool', title: 'DevTool', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } })
        child?.write({ jsonrpc: '2.0', method: 'initialized' })
        const { account, usage } = await readCodexAccount(request)
        finish(account ? { account, usage } : null)
      } catch (err) {
        if (!done) options.log(`codexProbe error=${err instanceof Error ? err.message : String(err)}`)
        finish(null)
      }
    })()
  })
}
