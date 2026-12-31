import os from 'os'
import type { ChatAccount, ChatLimitWindow, ChatUsage } from '../../shared/claude-chat'
import { spawnJsonl, type AgentSessionOptions, type JsonlChild } from './session'

/**
 * The Mistral login behind Vibe and its plan, read over `vibe-acp`'s own
 * `_identity/read` and `_account/read`. A plan has a monthly allowance, and on
 * some plans a weekly window inside it. Neither call sends a prompt. The parsing
 * is lenient: the answers belong to whichever Vibe is installed.
 */

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function limitWindow(percent: unknown, resetsAt: unknown): ChatLimitWindow | undefined {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return undefined
  const reset = str(resetsAt)
  return { utilization: Math.min(100, Math.max(0, percent)), ...(reset && !Number.isNaN(Date.parse(reset)) ? { resetsAt: reset } : {}) }
}

/** The login, with its plan as Mistral titles it ("Free"); null without one (an API key, a local model). */
export function vibeAccount(identity: unknown, account: unknown): ChatAccount | null {
  const email = str(obj(identity)?.email)
  if (!email) return null
  const plan = obj(obj(account)?.plan)
  const title = str(plan?.title) ?? str(plan?.name)
  return { email, ...(title ? { plan: title } : {}) }
}

/** `_account/read`'s budget: the month, and the week where the plan has one. */
export function vibePlanUsage(account: unknown): ChatUsage {
  const budget = obj(obj(account)?.budget)
  if (!budget) return {}
  const month = limitWindow(budget.usagePercentage, budget.resetAt)
  const week = (Array.isArray(budget.windows) ? budget.windows : []).map(obj).find((w) => w?.name === 'week')
  const sevenDay = week ? limitWindow(week.usagePercentage, week.resetsAt) : undefined
  return { ...(sevenDay ? { sevenDay } : {}), ...(month ? { month } : {}) }
}

export interface VibeProbeOptions extends Pick<AgentSessionOptions, 'env' | 'wrap' | 'spawnProcess' | 'log'> {
  /** `vibe-acp`. */
  executable: string
  timeoutMs?: number
}

/** Keeps the probe's session from starting the user's MCP servers, and from being saved. */
const PROBE_ENV = { VIBE_ENABLE_MCP: 'false', VIBE_ENABLE_CONNECTORS: 'false', VIBE_SESSION_LOGGING__ENABLED: 'false' }

const AUTH_REQUIRED = -32000

/** One read from a short-lived `vibe-acp`, for the status bar while no Vibe chat is open. Null means it couldn't tell. */
export async function probeVibeAccount(options: VibeProbeOptions): Promise<{ account: ChatAccount; usage: ChatUsage } | 'signed-out' | null> {
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (err: Error & { code?: number }) => void }>()
  let nextId = 1
  let gone: Error | null = null
  const fail = (err: Error): void => {
    gone = err
    for (const waiter of pending.values()) waiter.reject(err)
    pending.clear()
  }
  const cwd = os.tmpdir()
  const child: JsonlChild = spawnJsonl({ ...options, cwd, env: { ...options.env, ...PROBE_ENV } }, [], {
    onRecord: (record) => {
      const m = obj(record)
      const waiter = typeof m?.id === 'number' && !m.method ? pending.get(m.id) : undefined
      if (!m || !waiter) return
      pending.delete(m.id as number)
      const error = obj(m.error)
      if (error) waiter.reject(Object.assign(new Error(str(error.message) ?? 'vibe-acp failed'), typeof error.code === 'number' ? { code: error.code } : {}))
      else waiter.resolve(m.result)
    },
    onExit: (error) => fail(new Error(error ?? 'vibe-acp exited'))
  })
  const request = (method: string, params: unknown): Promise<unknown> => new Promise((resolve, reject) => {
    if (gone) return reject(gone)
    const id = nextId++
    pending.set(id, { resolve, reject })
    child.write({ jsonrpc: '2.0', id, method, params })
  })
  const timer = setTimeout(() => fail(new Error('vibe-acp took too long')), options.timeoutMs ?? 30_000)
  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'devtool', title: 'DevTool', version: '1' } })
    const sessionId = str(obj(await request('session/new', { cwd, mcpServers: [] }))?.sessionId)
    const [identity, account] = await Promise.all([request('_identity/read', { sessionId }), request('_account/read', { sessionId })])
    const login = vibeAccount(identity, account)
    return login ? { account: login, usage: vibePlanUsage(account) } : null
  } catch (err) {
    if ((err as { code?: number }).code === AUTH_REQUIRED) return 'signed-out'
    options.log(`vibeLimits failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  } finally {
    clearTimeout(timer)
    child.kill()
  }
}
