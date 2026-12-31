import type { ChatLimitWindow, ChatModelLimitWindow } from './claude-chat'

/**
 * Claude plan limits per account, app-wide rather than per task: every host
 * (this desktop, its SSH boxes, its DevTool servers) reports the windows of
 * the claude.ai login its Claude tabs run on, and logins shared by several
 * hosts show once.
 */

/** Whose plan a login is: absent for a claude.ai login, `codex` for a ChatGPT one (Codex chats), `agy` for Antigravity's Google one, `vibe` for Mistral Vibe's. */
export type PlanAgent = 'codex' | 'agy' | 'vibe'

/** The agents with one login, this desktop's: their servers' and SSH hosts' are not read. */
export type DesktopPlanAgent = Exclude<PlanAgent, 'codex'>

export function isDesktopPlanAgent(agent: PlanAgent | undefined): agent is DesktopPlanAgent {
  return agent === 'agy' || agent === 'vibe'
}

/** One claude.ai (or ChatGPT) login's plan windows, as the hosts that use it last read them. */
export interface PlanAccount {
  /** Absent: a claude.ai login (older hosts send only those). `codex`: a ChatGPT login. `agy`: Antigravity's Google login. `vibe`: Vibe's Mistral login. */
  agent?: PlanAgent
  email: string
  /** `max`, `pro`, `team`… as the CLI reports it (`plus`, `pro`… for ChatGPT). */
  plan?: string
  fiveHour?: ChatLimitWindow
  sevenDay?: ChatLimitWindow
  /** Vibe: the monthly allowance (its weekly window is inside it). */
  month?: ChatLimitWindow
  /** Per-model weekly windows (Fable…); for Antigravity, each model group's windows, named with their window. */
  models?: ChatModelLimitWindow[]
  /** When a host last read the windows (ms). */
  readAt: number
  /** The hosts whose Claude tabs last ran on this login, by their status-bar label. */
  hosts: string[]
}

/**
 * Several hosts' lists as one, sorted by email: per login the latest read's
 * windows win and the hosts add up.
 */
export function mergePlanAccounts(lists: ReadonlyArray<readonly PlanAccount[]>): PlanAccount[] {
  const byKey = new Map<string, PlanAccount>()
  for (const list of lists) {
    for (const account of list) {
      const key = planAccountKey(account)
      const seen = byKey.get(key)
      if (!seen) {
        byKey.set(key, { ...account, hosts: [...account.hosts] })
        continue
      }
      const hosts = [...seen.hosts, ...account.hosts.filter(host => !seen.hosts.includes(host))]
      byKey.set(key, account.readAt > seen.readAt ? { ...account, hosts } : { ...seen, hosts })
    }
  }
  // Claude's logins first, then Antigravity's, ChatGPT's and Mistral's; by email within each.
  return [...byKey.values()].sort((a, b) => (a.agent ?? '').localeCompare(b.agent ?? '') || a.email.localeCompare(b.email))
}

/** What tells two logins apart: the same email can be a claude.ai and a ChatGPT login. */
export function planAccountKey(account: Pick<PlanAccount, 'agent' | 'email'>): string {
  return account.agent ? `${account.agent}:${account.email}` : account.email
}

/** The logins of one agent: Claude's (`undefined`) or Codex's. */
export function planAccountsOf(accounts: readonly PlanAccount[], agent: PlanAgent | undefined): PlanAccount[] {
  return accounts.filter(account => account.agent === agent)
}

/** A window as it stands at `now`: once its reset has passed, none of the new one is used yet. */
export function currentWindow(window: ChatLimitWindow | undefined, now: number): ChatLimitWindow | undefined {
  if (!window?.resetsAt) return window
  const at = Date.parse(window.resetsAt)
  return Number.isNaN(at) || at > now ? window : { utilization: 0 }
}

/** What a chip calls the account: the part before `@`, or the whole email when another account shares it. */
export function accountLabel(email: string, all: readonly PlanAccount[]): string {
  const short = email.split('@')[0] || email
  const clash = all.some(other => other.email !== email && (other.email.split('@')[0] || other.email) === short)
  return clash ? email : short
}

/** The window that stops work first: the 5-hour one, else the weekly one; Vibe's week or month, whichever is fuller. */
export function leadWindow(account: PlanAccount, now: number): ChatLimitWindow | undefined {
  const week = currentWindow(account.sevenDay, now)
  const month = currentWindow(account.month, now)
  return currentWindow(account.fiveHour, now) ?? (week && month ? (month.utilization > week.utilization ? month : week) : week ?? month)
}

/** The login closest to its limit, for the status bar's one Claude chip; the first one when none has read a window yet. */
export function busiestAccount(accounts: readonly PlanAccount[], now: number): PlanAccount | undefined {
  let best: PlanAccount | undefined
  let bestUsed = -1
  for (const account of accounts) {
    const used = leadWindow(account, now)?.utilization ?? -1
    if (!best || used > bestUsed) {
      best = account
      bestUsed = used
    }
  }
  return best
}
