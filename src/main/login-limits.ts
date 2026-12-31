import type { probeAgyAccount } from './agent-chat/agy-account'
import { CodexLimitsPoller } from './codex-limits'
import type { PlanLimits } from './plan-limits'

/** Each enabled period owns its probes, including any still running when disabled. */
export class AgyLimits {
  private poller?: CodexLimitsPoller

  constructor(private readonly limits: PlanLimits, private readonly probe: () => ReturnType<typeof probeAgyAccount>) {}

  setEnabled(enabled: boolean): void {
    if (!enabled) {
      this.poller?.stop()
      this.poller = undefined
      this.limits.clearAgy()
      return
    }
    if (this.poller) return
    const poller = new CodexLimitsPoller({
      probe: async () => {
        const read = await this.probe()
        if (read !== 'signed-out') return read
        if (this.poller === poller) this.limits.clearAgy()
        return null
      },
      report: (account, usage) => this.limits.report('agy', account, usage),
      lastRead: () => this.limits.lastRead('agy'),
      intervalMs: 5 * 60_000,
      idleMs: 30 * 60_000
    })
    this.poller = poller
    poller.start()
  }
}
