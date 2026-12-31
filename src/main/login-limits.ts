import type { ChatAccount, ChatUsage } from '../shared/claude-chat'
import type { DesktopPlanAgent } from '../shared/plan-limits'
import { CodexLimitsPoller } from './codex-limits'
import type { PlanLimits } from './plan-limits'

export interface LoginLimitsOptions {
  probe: () => Promise<{ account: ChatAccount; usage: ChatUsage } | 'signed-out' | null>
  intervalMs: number
  idleMs: number
}

/**
 * The status bar's plan windows of an agent with one login on this desktop
 * (Antigravity, Vibe), read now and then while the agent is on. Each enabled
 * period owns its probes, including any still running when disabled.
 */
export class LoginLimits {
  private poller?: CodexLimitsPoller

  constructor(private readonly limits: PlanLimits, private readonly agent: DesktopPlanAgent, private readonly options: LoginLimitsOptions) {}

  setEnabled(enabled: boolean): void {
    if (!enabled) {
      this.poller?.stop()
      this.poller = undefined
      this.limits.clearLogin(this.agent)
      return
    }
    if (this.poller) return
    const poller = new CodexLimitsPoller({
      probe: async () => {
        const read = await this.options.probe()
        if (read !== 'signed-out') return read
        if (this.poller === poller) this.limits.clearLogin(this.agent)
        return null
      },
      report: (account, usage) => this.limits.report(this.agent, account, usage),
      lastRead: () => this.limits.lastRead(this.agent),
      intervalMs: this.options.intervalMs,
      idleMs: this.options.idleMs
    })
    this.poller = poller
    poller.start()
  }
}
