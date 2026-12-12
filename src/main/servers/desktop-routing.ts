import type { Project, ProjectsData } from '../../shared/types'
import type { ProjectsSources } from '../../shared/projects-sources'
import type { ServersState } from '../../shared/servers'
import type { IpcContext, IpcRegistrar } from '../ipc/registrar'
import { HostRouter, LOCAL_HOST, RouteIndex, type RouterHub } from './host-router'
import { MAIN_CLIENT_ID, ServerProjects } from './server-projects'
import type { ServerEvent } from './server-hub'
import type { ChatImage } from '../../shared/claude-chat'
import type { ImageCodec } from '../mobile/chat-image'
import { fitChatImagesForLink } from './link-chat-images'
import { streamGivesTaskWorktrees } from '../../shared/streams'
import { LinkError, LinkErrorCode } from '../host/link/errors'
import { SERVER_PLAN_LIMITS_CHANNEL, SERVER_TASK_USAGE_CHANNEL } from '../../shared/servers'
import type { PlanAccount, PlanAgent } from '../../shared/plan-limits'
import { parseMachineUsage, type MachineUsage } from '../../shared/task-usage'
import { OUTPUT_STYLE_SET_CHANNEL, type OutputStyle } from '../../shared/output-style'
import { parseSecretRequests, SERVER_SECRET_REQUESTS_CHANNEL, type SecretRequest } from '../../shared/secrets'
import { SECRETS_HOST_FEATURE, type ProjectSecretsSettings } from '../../shared/project-secrets'

/** The part of ServerHub the desktop's routing uses. */
export interface RoutingHub {
  call(serverId: string, clientId: string, ch: string, args?: unknown[], options?: { focused?: boolean }): Promise<unknown>
  getState(): ServersState
  onStateChange(listener: (state: ServersState) => void): () => void
  onEvent(listener: (event: ServerEvent) => void): () => void
  /** Whether the server's last hello listed `feature`; absent (tests) means none. */
  hasFeature?(serverId: string, feature: string): boolean
}

/** The local host, as far as routing goes. */
export interface RoutedHost {
  getProjectsData(): ProjectsData
  onProjectsChanged(listener: (data: ProjectsData) => void): () => void
  /** The plan windows per login, which hold each server's too. */
  planLimits?: { setForeign(serverId: string, label: string, accounts: PlanAccount[] | null, agent?: PlanAgent): void }
  /** CPU and memory per tab, which holds each online server's too. */
  taskUsage?: { setForeign(serverId: string, label: string, usage: MachineUsage | null): void }
  /** The open `request_secret` prompts, which hold each online server's too. */
  serverSecretRequests?: { setForeign(serverId: string, list: SecretRequest[] | null): void }
  /** Settings → AI → Response style, which every server gets too. */
  outputStyle?: { get(): OutputStyle; onChange(listener: (style: OutputStyle) => void): () => void }
  /** Settings › Secrets, which every server that keeps project secrets gets too. */
  projectSecretsSettings?: { get(): ProjectSecretsSettings; onChange(listener: (settings: ProjectSecretsSettings) => void): () => void }
}

export interface DesktopRoutingDeps {
  configDir: string
  /** This desktop's windows. */
  windows: {
    send(clientId: string, channel: string, ...args: unknown[]): void
    broadcast(channel: string, ...args: unknown[]): void
  }
  log: (message: string) => void
  /** Scales a server chat's images down to fit a link message (Electron's nativeImage). */
  images?: ImageCodec
}

/**
 * Everything that makes a desktop's windows reach its DevTool servers (plan
 * step 6): the servers' projects (ServerProjects), which host each project,
 * task and tab is on (RouteIndex), and the router in front of the local host's
 * IPC handlers (HostRouter). Built before the HostServices, whose projects
 * store needs the server projects to keep their place in the local order.
 */
export class DesktopRouting {
  readonly projects: ServerProjects
  readonly index = new RouteIndex()
  readonly router: HostRouter
  private hub: RoutingHub | null = null
  private host: RoutedHost | null = null
  private online = new Set<string>()
  private serverNames = new Map<string, string>()
  /** Servers whose logins the plan limits hold. */
  private readonly planLimitServers = new Set<string>()

  constructor(private readonly deps: DesktopRoutingDeps) {
    this.projects = new ServerProjects({
      configDir: deps.configDir,
      localProjects: () => this.host?.getProjectsData().projects ?? [],
      broadcast: (update) => deps.windows.broadcast('projects-updated', update),
      log: deps.log
    })
    this.projects.onChange(() => this.reindex())
    this.router = new HostRouter({
      hub: () => this.routerHub(),
      index: this.index,
      windows: deps.windows,
      onProjectsUpdate: (serverId, update) => this.projects.handleUpdate(serverId, update),
      log: deps.log,
      desktop: {
        'load-projects': (_ctx, args, local) => ({ ...(local(args) as ProjectsSources), ...this.projects.sources() })
      },
      custom: {
        'save-projects': (serverId, ctx, args) =>
          this.projects.save(serverId, ctx.clientId, args[1] as { baseRevision: number; data: ProjectsData }, ctx.isFocused()),
        // Pasted screenshots can outgrow one link message: scaled here, where the codec is.
        'chat-send': (serverId, ctx, args) => this.callServer(serverId, ctx, 'chat-send', [
          args[0],
          args[1],
          deps.images ? fitChatImagesForLink(args[2] as ChatImage[] | undefined, deps.images) : args[2],
          // The send mode, only when given: a server from before it refuses a fourth argument.
          ...(args[3] !== undefined ? [args[3]] : [])
        ]),
        // The tab only picked the server; it answers by request id.
        'secret-answer': (serverId, ctx, args) => this.callServer(serverId, ctx, 'secret-answer', [args[0], args[1]])
      }
    })
    this.reindex()
  }

  /** Every server project, for the local store (its order and pins name them). */
  foreignProjects(): Project[] {
    return this.projects.foreignProjects()
  }

  /** The local data plus every server's projects: what the windows list. */
  mergedProjects(local: ProjectsData): ProjectsData {
    // A project moving to a server is foreign and local for a moment: listed once.
    const localIds = new Set(local.projects.map(p => p.id))
    return { ...local, projects: [...local.projects, ...this.projects.foreignProjects().filter(p => !localIds.has(p.id))] }
  }

  /** A server's project (known now, or seen before). */
  isServerProject(projectId: string): boolean {
    const host = this.index.hostOfProject(projectId)
    return !!host && host !== LOCAL_HOST
  }

  /** The local host's handlers, registered through the router. */
  wrap<C extends IpcContext>(ipc: IpcRegistrar<C>): IpcRegistrar<C> {
    return this.router.wrap(ipc)
  }

  attachHost(host: RoutedHost): void {
    this.host = host
    let style = host.outputStyle?.get()
    host.outputStyle?.onChange((next) => {
      if (next === style) return
      style = next
      for (const serverId of this.online) void this.pushOutputStyle(serverId)
    })
    host.projectSecretsSettings?.onChange(() => {
      for (const serverId of this.online) void this.pushSecretsSettings(serverId)
    })
    host.onProjectsChanged(() => {
      // A server's ids that collide with this desktop's are dropped from its view.
      this.projects.localChanged()
      this.reindex()
    })
    this.projects.localChanged()
    this.reindex()
  }

  attachHub(hub: RoutingHub): void {
    this.hub = hub
    hub.onEvent((event) => {
      if (event.ch === SERVER_PLAN_LIMITS_CHANNEL) {
        this.setServerPlanLimits(event.serverId, event.args[0])
        // A server that knows Codex sends its ChatGPT logins second; an older one sends none.
        if (event.args.length > 1) this.setServerPlanLimits(event.serverId, event.args[1], 'codex')
      }
      if (event.ch === SERVER_TASK_USAGE_CHANNEL) this.setServerTaskUsage(event.serverId, event.args[0])
      if (event.ch === SERVER_SECRET_REQUESTS_CHANNEL) this.setServerSecretRequests(event.serverId, event.args[0])
      this.router.deliver(event)
    })
    // ServerProjects first: a server that comes online is asked for its projects
    // before anything below, and one link answers in order, so the refreshes
    // know its tasks and tabs by the time their answers arrive.
    this.projects.attach(hub)
    hub.onStateChange((state) => this.onServersState(state))
    this.onServersState(hub.getState())
  }

  private callServer(serverId: string, ctx: IpcContext, ch: string, args: unknown[]): Promise<unknown> {
    const hub = this.hub
    if (!hub) return Promise.reject(new LinkError(LinkErrorCode.ServerOffline, 'Servers are not started yet'))
    return hub.call(serverId, ctx.clientId, ch, args, { focused: ctx.isFocused() })
  }

  private routerHub(): RouterHub | null {
    const hub = this.hub
    if (!hub) return null
    return {
      call: (serverId, clientId, ch, args, options) => hub.call(serverId, clientId, ch, args, options),
      onlineServers: () => [...this.online]
    }
  }

  private onServersState(state: ServersState): void {
    const now = new Set(state.servers.filter(s => s.state === 'online').map(s => s.id))
    const came = [...now].filter(id => !this.online.has(id))
    const went = [...this.online].filter(id => !now.has(id))
    this.online = now
    // A server that is away shows no numbers rather than its last ones.
    for (const serverId of went) this.host?.taskUsage?.setForeign(serverId, '', null)
    // Its prompts can't be answered while it is away; it still holds them, and they come back with it.
    for (const serverId of went) this.host?.serverSecretRequests?.setForeign(serverId, null)
    this.serverNames = new Map(state.servers.map(s => [s.id, s.name || `server ${s.id.slice(0, 6)}`]))
    for (const serverId of came) {
      void this.refreshActivity(serverId)
      void this.refreshWorktreeStates(serverId)
      void this.refreshPlanLimits(serverId)
      void this.refreshTaskUsage(serverId)
      void this.refreshSecretRequests(serverId)
      void this.pushOutputStyle(serverId)
      void this.pushSecretsSettings(serverId)
    }
    // An offline server's logins stay as last read; an unpaired one's go.
    for (const serverId of [...this.planLimitServers]) {
      if (this.serverNames.has(serverId)) continue
      this.planLimitServers.delete(serverId)
      this.host?.planLimits?.setForeign(serverId, '', null)
      this.host?.planLimits?.setForeign(serverId, '', null, 'codex')
    }
  }

  /** A server's own logins of `agent` (its push or its answer), named for the status bar as the server is. */
  private setServerPlanLimits(serverId: string, value: unknown, agent?: PlanAgent): void {
    if (!Array.isArray(value)) return
    const accounts = value.filter((a): a is PlanAccount =>
      typeof a === 'object' && a !== null && typeof a.email === 'string' && a.email !== '' && Array.isArray(a.hosts))
    this.planLimitServers.add(serverId)
    this.host?.planLimits?.setForeign(serverId, this.serverNames.get(serverId) ?? `server ${serverId.slice(0, 6)}`, accounts, agent)
  }

  /** A server's own machine (its push or its answer); only while it is online. */
  private setServerTaskUsage(serverId: string, value: unknown): void {
    const usage = parseMachineUsage(value)
    if (!usage || !this.online.has(serverId)) return
    this.host?.taskUsage?.setForeign(serverId, this.serverNames.get(serverId) ?? `server ${serverId.slice(0, 6)}`, usage)
  }

  /** A server's open `request_secret` prompts (its push or its answer); only its own tabs', only while online. */
  private setServerSecretRequests(serverId: string, value: unknown): void {
    if (!this.online.has(serverId)) return
    const list: SecretRequest[] = []
    for (const request of parseSecretRequests(value)) {
      if (!this.index.tabOf(request.tabId, serverId)) continue
      // The project and task come from where the tab is in that server's own data,
      // never from the server's word: a prompt must not show on a local task.
      const owner = this.serverTabOwner(serverId, request.tabId)
      if (owner) list.push({ ...request, projectId: owner.projectId, taskId: owner.taskId })
    }
    this.host?.serverSecretRequests?.setForeign(serverId, list)
  }

  /** The project and task a server's tab is in, from that server's projects. */
  private serverTabOwner(serverId: string, tabId: string): { projectId: string; taskId: string } | null {
    for (const project of this.projects.foreignProjects()) {
      if (project.host !== serverId || !this.index.projectOf(project.id, serverId)) continue
      for (const stream of project.streams) {
        for (const task of stream.tasks) {
          if (!this.index.taskOf(task.id, serverId)) continue
          if (task.panes.some(pane => pane.tabs.some(tab => tab.id === tabId))) return { projectId: project.id, taskId: task.id }
        }
      }
    }
    return null
  }

  /** A server came (back) online: prompts it opened meanwhile. It pushes only changes. */
  private async refreshSecretRequests(serverId: string): Promise<void> {
    const hub = this.hub
    if (!hub) return
    try {
      this.setServerSecretRequests(serverId, await hub.call(serverId, MAIN_CLIENT_ID, 'secret-requests-get'))
    } catch (err) {
      this.deps.log(`servers secretRequestsRefresh server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * The response style is the user's, not a project's: a server's agents write
   * the way this desktop's do. Sent when the server comes (back) online and on
   * every change; the server keeps it, so its scheduled tasks use it too.
   */
  private async pushOutputStyle(serverId: string): Promise<void> {
    const hub = this.hub
    const style = this.host?.outputStyle?.get()
    if (!hub || !style) return
    try {
      await hub.call(serverId, MAIN_CLIENT_ID, OUTPUT_STYLE_SET_CHANNEL, [style])
    } catch (err) {
      // An older server has no such channel: its agents keep their own style.
      this.deps.log(`servers outputStylePush server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Settings › Secrets are the user's: this desktop's values are the truth and a
   * server keeps a copy (its scheduled tasks start without the desktop). Sent when
   * the server comes (back) online and on every change, to servers that keep secrets.
   */
  private async pushSecretsSettings(serverId: string): Promise<void> {
    const hub = this.hub
    const settings = this.host?.projectSecretsSettings?.get()
    if (!hub || !settings || !hub.hasFeature?.(serverId, SECRETS_HOST_FEATURE)) return
    try {
      await hub.call(serverId, MAIN_CLIENT_ID, 'project-secrets-settings-set', [serverId, settings])
    } catch (err) {
      this.deps.log(`servers secretsSettingsPush server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** A server came (back) online: what its tabs run now. It pushes only changes. */
  private async refreshTaskUsage(serverId: string): Promise<void> {
    const hub = this.hub
    if (!hub) return
    try {
      this.setServerTaskUsage(serverId, await hub.call(serverId, MAIN_CLIENT_ID, 'task-usage-get'))
    } catch (err) {
      // An older server has no such channel: its tasks show no numbers.
      this.deps.log(`servers taskUsageRefresh server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** A server came (back) online: its logins' windows may have moved on meanwhile. */
  private async refreshPlanLimits(serverId: string): Promise<void> {
    const hub = this.hub
    if (!hub) return
    try {
      this.setServerPlanLimits(serverId, await hub.call(serverId, MAIN_CLIENT_ID, 'plan-limits-get'))
    } catch (err) {
      // An older server has no such channel: it shows no logins.
      this.deps.log(`servers planLimitsRefresh server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      this.setServerPlanLimits(serverId, await hub.call(serverId, MAIN_CLIENT_ID, 'codex-limits-get'), 'codex')
    } catch (err) {
      // A server older than Codex's logins: it shows none.
      this.deps.log(`servers codexLimitsRefresh server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * A server came (back) online: its tasks' worktree states (a setup waiting
   * for approval, one being made) go to the windows again, and whatever they
   * still show from before that the server no longer has is cleared: a window
   * opened while it was away, or a server that restarted (held setups live in
   * its memory only), would otherwise wait on a prompt nobody can answer.
   */
  private async refreshWorktreeStates(serverId: string): Promise<void> {
    const hub = this.hub
    if (!hub) return
    try {
      const answer = await hub.call(serverId, MAIN_CLIENT_ID, 'task-worktree-states')
      const states = typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? answer as Record<string, unknown> : {}
      for (const [taskId, state] of Object.entries(states)) {
        // Only its own tasks: a server can't put a prompt on a local task.
        if (this.index.taskOf(taskId, serverId)) this.deps.windows.broadcast('task-worktree-state', taskId, state)
      }
      for (const taskId of this.worktreeTaskIds(serverId)) {
        if (!(taskId in states)) this.deps.windows.broadcast('task-worktree-state', taskId, null)
      }
    } catch (err) {
      this.deps.log(`servers worktreeStatesRefresh server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** The server's tasks that can have a worktree of their own (a window may show a state for them). */
  private worktreeTaskIds(serverId: string): string[] {
    const ids: string[] = []
    for (const project of this.projects.foreignProjects()) {
      if (project.host !== serverId) continue
      for (const stream of project.streams) {
        // Main with its task worktrees turned off again: only the tasks that got one meanwhile.
        const gives = streamGivesTaskWorktrees(stream)
        if (!gives && !stream.isMain) continue
        for (const task of stream.tasks) {
          if ((gives || task.workspace || task.ownWorktree) && !task.sharesStreamWorktree && this.index.taskOf(task.id, serverId)) ids.push(task.id)
        }
      }
    }
    return ids
  }

  /**
   * A server came (back) online: its agents' activity and statuses may have moved
   * on while the link was down, so the windows get them again, tab by tab.
   */
  private async refreshActivity(serverId: string): Promise<void> {
    const hub = this.hub
    if (!hub) return
    try {
      const activity = await hub.call(serverId, MAIN_CLIENT_ID, 'get-agent-activity') as Record<string, unknown> | null
      for (const [tabId, entry] of Object.entries(activity ?? {})) {
        // Only its own tabs: a server can't set what a local tab shows.
        if (this.index.tabOf(tabId, serverId)) this.deps.windows.broadcast('agent-activity', tabId, entry)
      }
      const statuses = await hub.call(serverId, MAIN_CLIENT_ID, 'get-tab-statuses') as Record<string, unknown> | null
      for (const [tabId, entry] of Object.entries(statuses ?? {})) {
        if (this.index.tabOf(tabId, serverId)) this.deps.windows.broadcast('tab-host-status', tabId, entry)
      }
    } catch (err) {
      this.deps.log(`servers activityRefresh server=${serverId} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private reindex(): void {
    this.index.update([...(this.host?.getProjectsData().projects ?? []), ...this.projects.foreignProjects()])
  }
}
