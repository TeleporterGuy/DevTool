import { mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChatAccount, ChatModelOption, ChatUsage } from '../../shared/claude-chat'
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

interface ProbeDeps {
  executable: string
  env: Record<string, string | undefined>
  log: (message: string) => void
  timeoutMs?: number
}

/**
 * One short-lived `claude` through the Agent SDK, with no MCP servers and no
 * session, that `read` asks something and that is then closed. No prompt is
 * sent, so it spends nothing. Null when it fails or doesn't answer in time.
 */
async function probeClaude<T>(
  name: string,
  deps: ProbeDeps,
  options: Pick<Options, 'settingSources' | 'settings'>,
  read: (query: Query) => Promise<T | null>
): Promise<T | null> {
  let release = (): void => {}
  const stop = new Promise<void>((resolve) => { release = resolve })
  let query: Query | null = null
  let done = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.timeoutMs ?? PROBE_TIMEOUT_MS)
    timer.unref?.()
  })
  const reading = (async () => {
    const sdk = await loadClaudeSdk()
    if (done) return null
    const started = sdk.query({
      prompt: silentInput(stop),
      options: {
        cwd: emptyDir(),
        pathToClaudeCodeExecutable: deps.executable,
        env: chatEnv(deps.env),
        strictMcpConfig: true,
        persistSession: false,
        stderr: () => {},
        ...options
      }
    })
    query = started
    // Drain it so the transport keeps flowing; nothing arrives without a prompt.
    void (async () => { try { for await (const _ of started) { /* none */ } } catch { /* closed */ } })()
    return read(started)
  })()
  try {
    return await Promise.race([reading, timeout])
  } catch (err) {
    deps.log(`${name} probe failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  } finally {
    done = true
    if (timer) clearTimeout(timer)
    release()
    try { (query as { close?: () => void } | null)?.close?.() } catch { /* already gone */ }
    // A timed-out read settles later; its error is not news.
    reading.catch(() => {})
  }
}

/**
 * The claude.ai login and its plan windows, read outside any chat from the
 * CLI's account and `/usage`. Null when there is no claude.ai login (an API key
 * has no plan windows) or no answer in time.
 */
export function probeClaudeAccount(deps: ProbeDeps): Promise<{ account: ChatAccount; usage: ChatUsage } | null> {
  return probeClaude('claudeLimits', deps, { settingSources: [] }, async (query) => {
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
  })
}

/**
 * The models the installed `claude` offers, read outside any chat. The user's
 * settings count, as they do in a chat (they can limit the list or set the
 * default model), but their hooks don't run.
 */
export function probeClaudeModels(deps: ProbeDeps): Promise<ChatModelOption[] | null> {
  return probeClaude('claudeModels', deps, { settingSources: ['user'], settings: { disableAllHooks: true } }, (query) => query.supportedModels())
}
