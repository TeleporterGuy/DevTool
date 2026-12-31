import type { ChatAccount, ChatEvent, ChatState, ChatUsage } from '../shared/claude-chat'
import { isDesktopPlanAgent, mergePlanAccounts, planAccountKey, planAccountsOf, type DesktopPlanAgent, type PlanAccount, type PlanAgent } from '../shared/plan-limits'

export interface PlanLimitsDeps {
  /** The status-bar label of the host a chat tab runs on (an SSH box); null for this host itself. */
  hostOfTab: (tabId: string) => string | null
  /** What this host calls itself: `This Mac` on a desktop, '' on a server (its desktop names it). */
  selfLabel: string
  now?: () => number
}

type Entry = Omit<PlanAccount, 'hosts'>

/**
 * The plan windows of every claude.ai login this host's Claude chats run on and
 * every ChatGPT login its Codex chats run on, read from their `meta` events (each
 * one carries the account with the windows) or a background read (`report`), plus
 * the lists the desktop's servers send (`setForeign`). A host counts for the login
 * its tabs last reported, so a `/login` to another account moves it.
 */
export class PlanLimits {
  /** By `planAccountKey`. */
  private readonly entries = new Map<string, Entry>()
  /** `agent:host label` → the key of the login its tabs last ran on. */
  private readonly hostLogin = new Map<string, string>()
  /** By `agent:serverId`. */
  private readonly foreign = new Map<string, PlanAccount[]>()
  private readonly listeners = new Set<() => void>()
  private lastKey = '[]'

  constructor(private readonly deps: PlanLimitsDeps) {}

  /** A chat event (ClaudeChatManager.watch): only a `meta` naming the account or carrying windows counts. */
  observe(tabId: string, event: ChatEvent, state: ChatState): void {
    if (event.t !== 'meta') return
    const agent = state.info.agent
    if (agent && agent !== 'codex' && agent !== 'vibe') return
    const host = this.deps.hostOfTab(tabId) ?? this.deps.selfLabel
    if (isDesktopPlanAgent(agent) && (!this.deps.selfLabel || host !== this.deps.selfLabel)) return
    // A Codex `/logout`: the host runs on no ChatGPT login now.
    if (agent === 'codex' && event.info && 'account' in event.info && !event.info.account) {
      if (this.hostLogin.delete(`codex:${host}`)) this.changed()
      return
    }
    if (!(event.info?.account || event.usage?.fiveHour || event.usage?.sevenDay || event.usage?.month || event.usage?.models)) return
    const account = state.info.account
    if (!account?.email) return
    this.record(agent, host, account, state.usage)
  }

  /** A login's windows read outside any chat (a short-lived `codex app-server`), for this host or `host`. */
  report(agent: PlanAgent | undefined, account: ChatAccount, usage: ChatUsage, host?: string): void {
    if (!account.email) return
    if (isDesktopPlanAgent(agent) && (!this.deps.selfLabel || (host !== undefined && host !== this.deps.selfLabel))) return
    this.record(agent, host ?? this.deps.selfLabel, account, usage)
  }

  /** Signed out, or the agent was turned off. */
  clearLogin(agent: DesktopPlanAgent): void {
    const host = `${agent}:${this.deps.selfLabel}`
    const key = this.hostLogin.get(host)
    if (!key) return
    this.hostLogin.delete(host)
    this.entries.delete(key)
    this.changed()
  }

  /** When this host last read `agent`'s windows, by chat or by `report` (ms; 0 for never). */
  lastRead(agent: PlanAgent | undefined): number {
    const key = this.hostLogin.get(`${agent ?? 'claude'}:${this.deps.selfLabel}`)
    return key ? this.entries.get(key)?.readAt ?? 0 : 0
  }

  private record(agent: PlanAgent | undefined, host: string, account: ChatAccount, usage: ChatUsage): void {
    const key = planAccountKey({ agent, email: account.email })
    const hostKey = `${agent ?? 'claude'}:${host}`
    // Antigravity and Vibe have just one desktop login each. Replace it in one notification.
    const previous = this.hostLogin.get(hostKey)
    if (isDesktopPlanAgent(agent) && previous && previous !== key) this.entries.delete(previous)
    this.hostLogin.set(hostKey, key)
    const seen = this.entries.get(key)
    const { fiveHour, sevenDay, month, models } = usage
    const entry: Entry = {
      ...(agent ? { agent } : {}),
      email: account.email,
      ...(account.plan ? { plan: account.plan } : seen?.plan ? { plan: seen.plan } : {}),
      ...(fiveHour ? { fiveHour } : seen?.fiveHour ? { fiveHour: seen.fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : seen?.sevenDay ? { sevenDay: seen.sevenDay } : {}),
      ...(month ? { month } : seen?.month ? { month: seen.month } : {}),
      ...(models ? { models } : seen?.models ? { models: seen.models } : {}),
      readAt: fiveHour || sevenDay || month || models ? (this.deps.now ?? Date.now)() : seen?.readAt ?? 0
    }
    this.entries.set(key, entry)
    this.changed()
  }

  /**
   * A server's own list of `agent`'s logins (null: forget it), its own host ('')
   * named `label`. Servers send Claude's and Codex's logins as separate lists.
   */
  setForeign(serverId: string, label: string, accounts: PlanAccount[] | null, agent?: PlanAgent): void {
    if (isDesktopPlanAgent(agent)) return
    const key = `${agent ?? 'claude'}:${serverId}`
    if (accounts) {
      this.foreign.set(key, accounts.map(a => {
        const { agent: _agent, ...rest } = a
        return { ...rest, ...(agent ? { agent } : {}), hosts: a.hosts.map(host => host || label) }
      }))
    } else {
      this.foreign.delete(key)
    }
    this.changed()
  }

  /** This host's logins only (all, or `agent`'s: `claude` for claude.ai's), as a server sends them to its desktops. */
  own(agent?: PlanAgent | 'claude'): PlanAccount[] {
    const all = mergePlanAccounts([[...this.entries.values()].map(entry => {
      const key = planAccountKey(entry)
      return { ...entry, hosts: [...this.hostLogin].filter(([, login]) => login === key).map(([host]) => host.slice(host.indexOf(':') + 1)) }
    })])
    return agent === undefined ? all : planAccountsOf(all, agent === 'claude' ? undefined : agent)
  }

  /** Every login: this host's and its servers'. Only logins whose windows were read. */
  accounts(): PlanAccount[] {
    return mergePlanAccounts([this.own(), ...this.foreign.values()]).filter(a => a.fiveHour || a.sevenDay || a.month || a.models?.length)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Listeners hear of a change in what the list says; a re-read with the same numbers is none. */
  private changed(): void {
    const key = JSON.stringify([this.own(), ...this.foreign.values()].map(list => list.map(({ readAt: _readAt, ...rest }) => rest)))
    if (key === this.lastKey) return
    this.lastKey = key
    for (const listener of this.listeners) listener()
  }
}
