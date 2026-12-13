import { mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChatAccount, ChatUsage } from '../../shared/claude-chat'
import { chatEnv, limitWindow, modelLimitWindows } from './chat-session'
import { loadClaudeSdk } from './sdk'

/** Past this the probe gives up and the process is closed. */
const PROBE_TIMEOUT_MS = 30_000

/** Where the probe's `claude` runs: nothing in it, so no project's settings or CLAUDE.md are read. */
function emptyDir(): string {
  const dir = join(tmpdir(), 'devtool-claude-limits')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** A streaming input that never sends anything: the probe asks the CLI, never the model. */
function silentInput(stop: Promise<void>): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => stop.then(() => ({ value: undefined, done: true as const }))
    })
  }
}

/**
 * The claude.ai login and its plan windows, read outside any chat: one
 * short-lived `claude` through the Agent SDK, with no settings, no MCP servers
 * and no session, that is asked for its account and `/usage` and closed. No
 * prompt is sent, so it spends nothing. Null when there is no `claude`, no
 * claude.ai login (an API key has no plan windows), or no answer in time.
 */
export async function probeClaudeAccount(deps: {
  executable: string
  env: Record<string, string | undefined>
  log: (message: string) => void
  timeoutMs?: number
}): Promise<{ account: ChatAccount; usage: ChatUsage } | null> {
  let release = (): void => {}
  const stop = new Promise<void>((resolve) => { release = resolve })
  let query: Awaited<ReturnType<typeof start>> | null = null
  async function start() {
    const sdk = await loadClaudeSdk()
    return sdk.query({
      prompt: silentInput(stop),
      options: {
        cwd: emptyDir(),
        pathToClaudeCodeExecutable: deps.executable,
        env: chatEnv(deps.env),
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        stderr: () => {}
      }
    })
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.timeoutMs ?? PROBE_TIMEOUT_MS)
    timer.unref?.()
  })
  const read = (async () => {
    query = await start()
    // Drain it so the transport keeps flowing; nothing arrives without a prompt.
    void (async () => { try { for await (const _ of query!) { /* none */ } } catch { /* closed */ } })()
    const info = await query.accountInfo()
    if (!info?.email) return null
    const account: ChatAccount = { email: info.email, ...(info.subscriptionType ? { plan: info.subscriptionType } : {}) }
    const plan = await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
    const usage: ChatUsage = {}
    const fiveHour = limitWindow(plan?.rate_limits?.five_hour)
    if (fiveHour) usage.fiveHour = fiveHour
    const sevenDay = limitWindow(plan?.rate_limits?.seven_day)
    if (sevenDay) usage.sevenDay = sevenDay
    const models = modelLimitWindows(plan?.rate_limits)
    if (models) usage.models = models
    // A login without windows (an API key, or the CLI didn't say) is no plan to show.
    return usage.fiveHour || usage.sevenDay || usage.models ? { account, usage } : null
  })()
  try {
    return await Promise.race([read, timeout])
  } catch (err) {
    deps.log(`claudeLimits probe failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  } finally {
    if (timer) clearTimeout(timer)
    release()
    try { (query as { close?: () => void } | null)?.close?.() } catch { /* already gone */ }
    // A timed-out read settles later; its error is not news.
    read.catch(() => {})
  }
}
