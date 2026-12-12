import type { ChatAccount, ChatUsage } from '../shared/claude-chat'

export interface CodexLimitsPollerDeps {
  /** One read from a short-lived `codex app-server`; null when there is no ChatGPT login or no `codex`. */
  probe: () => Promise<{ account: ChatAccount; usage: ChatUsage } | null>
  /** Hand a read to the plan limits (`PlanLimits.report`). */
  report: (account: ChatAccount, usage: ChatUsage) => void
  /** When this host last read Codex's windows, by a chat or a probe (ms; 0 for never). */
  lastRead: () => number
  now?: () => number
  /** How often to look (default 15 minutes). */
  intervalMs?: number
  /** After a probe that found no login (no `codex`, signed out, an API key): wait this long (default 2 hours). */
  idleMs?: number
  /** The first look, after startup settles (default 20 seconds). */
  firstMs?: number
}

/**
 * Keeps the status bar's Codex chip current while no Codex chat is open: every
 * so often, unless a chat has read the windows lately, one short-lived
 * `codex app-server` reads the login and its windows and exits. Cheap on
 * purpose: one process every quarter hour at most, and rarely once a look
 * found no ChatGPT login.
 */
export class CodexLimitsPoller {
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private stopped = false
  private idleUntil = 0

  constructor(private readonly deps: CodexLimitsPollerDeps) {}

  start(): void {
    this.stopped = false
    this.schedule(this.deps.firstMs ?? 20_000)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** One look now (a test, or the schedule): reads only when the windows are stale. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return
    const now = (this.deps.now ?? Date.now)()
    const interval = this.deps.intervalMs ?? 15 * 60_000
    // A chat read them lately, or the last look found no login.
    if (now - this.deps.lastRead() < interval - 5_000 || now < this.idleUntil) return
    this.running = true
    try {
      const read = await this.deps.probe()
      if (this.stopped) return
      if (read) this.deps.report(read.account, read.usage)
      else this.idleUntil = (this.deps.now ?? Date.now)() + (this.deps.idleMs ?? 2 * 60 * 60_000)
    } finally {
      this.running = false
    }
  }

  private schedule(delay: number): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick().finally(() => this.schedule(this.deps.intervalMs ?? 15 * 60_000))
    }, delay)
    this.timer.unref?.()
  }
}
