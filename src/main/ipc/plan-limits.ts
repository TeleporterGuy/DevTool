import type { IpcRegistrar } from './registrar'
import type { PlanAccount } from '../../shared/plan-limits'

export interface PlanLimitsIpcDeps {
  accounts: () => PlanAccount[]
  /** A server's ChatGPT logins (Codex), which it keeps out of `plan-limits-get` for desktops that know only Claude's. */
  codexAccounts?: () => PlanAccount[]
}

/**
 * Plan windows per claude.ai login, and per ChatGPT login for Codex (the status
 * bar); changes come as `plan-limits-changed`.
 */
export function registerPlanLimitsHandlers(ipc: IpcRegistrar, deps: PlanLimitsIpcDeps): void {
  ipc.handle('plan-limits-get', [], () => deps.accounts())
  ipc.handle('codex-limits-get', [], () => deps.codexAccounts?.() ?? deps.accounts().filter(account => account.agent === 'codex'))
}
