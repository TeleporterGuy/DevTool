import { execFile } from 'child_process'
import os from 'os'
import type { ChatAccount, ChatLimitWindow, ChatModelLimitWindow, ChatUsage } from '../../shared/claude-chat'

/**
 * The Google login behind Antigravity's `agy` and its quota, read from
 * `agy login --status` and `agy usage --json`. Antigravity splits its quota
 * into model groups (Gemini's, and Claude's and GPT's), each with a 5-hour and
 * a weekly window. The status bar's two bars show, per window, the group
 * nearest its limit; every group's windows go in `models`, named with their
 * window. The parsing is lenient: the output belongs to whichever `agy` is
 * installed.
 */

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

/** `agy login --status`'s "Signed in as me@example.com (Google OAuth)." as a login; null when signed out. */
export function agyAccount(output: string): ChatAccount | null {
  const email = /Signed in as\s+(\S+@[^\s()]+)/i.exec(output)?.[1]?.replace(/[.,]$/, '')
  return email ? { email } : null
}

/** One bucket (`remaining_fraction` 0–1, `reset_time`) as a window in percent used. */
function bucketWindow(bucket: Json): ChatLimitWindow | undefined {
  const remaining = bucket.remaining_fraction
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return undefined
  const utilization = Math.min(100, Math.max(0, (1 - remaining) * 100))
  const resetsAt = str(bucket.reset_time)
  return { utilization, ...(resetsAt ? { resetsAt } : {}) }
}

/** The busier of two windows (the one with more used), for a bar that stands for several groups. */
function busier(a: ChatLimitWindow | undefined, b: ChatLimitWindow): ChatLimitWindow {
  return !a || b.utilization > a.utilization ? b : a
}

/** `agy usage --json`'s output as the windows the status bar shows; empty when it reports none. */
export function agyUsage(output: string): ChatUsage {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return {}
  }
  const groups = obj(obj(parsed)?.command)?.data
  const list = obj(groups)?.groups
  if (!Array.isArray(list)) return {}
  const usage: ChatUsage = {}
  const models: ChatModelLimitWindow[] = []
  for (const rawGroup of list) {
    const group = obj(rawGroup)
    const name = str(group?.name)
    if (!group || !name || !Array.isArray(group.buckets)) continue
    for (const rawBucket of group.buckets) {
      const bucket = obj(rawBucket)
      const window = bucket && bucketWindow(bucket)
      if (!bucket || !window) continue
      if (bucket.window === '5h') {
        usage.fiveHour = busier(usage.fiveHour, window)
        models.push({ name: `${name} · 5-hour`, ...window })
      } else if (bucket.window === 'weekly') {
        usage.sevenDay = busier(usage.sevenDay, window)
        models.push({ name: `${name} · weekly`, ...window })
      }
    }
  }
  if (models.length > 0) usage.models = models
  return usage
}

export interface AgyProbeOptions {
  executable: string
  env: Record<string, string | undefined>
  wrap?: (file: string, args: string[]) => { file: string; args: string[] }
  log: (message: string) => void
  timeoutMs?: number
  /** Tests swap the process: resolves with stdout, rejects on failure. */
  run?: (file: string, args: string[]) => Promise<string>
}

/**
 * One read of the login and its quota from two short-lived `agy` commands, for
 * the status bar. Neither sends a prompt, so it spends nothing. Null when there
 * is no login or no quota could be read.
 */
export async function probeAgyAccount(options: AgyProbeOptions): Promise<{ account: ChatAccount; usage: ChatUsage } | null> {
  const timeout = options.timeoutMs ?? 30_000
  const run = options.run ?? ((file: string, args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(file, args, { cwd: os.homedir(), env: options.env, timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout))
    })
  }))
  const call = (args: string[]): Promise<string> => {
    const { file, args: argv } = options.wrap ? options.wrap(options.executable, args) : { file: options.executable, args }
    return run(file, argv)
  }
  try {
    const account = agyAccount(await call(['login', '--status']))
    if (!account) return null
    const usage = agyUsage(await call(['usage', '--json']))
    return usage.fiveHour || usage.sevenDay ? { account, usage } : null
  } catch (err) {
    // Signed out (`login --status` exits 1), no such subcommand in an older agy, or a timeout.
    options.log(`agyLimits probe failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}
