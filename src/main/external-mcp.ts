import { AI_TAB_META, AI_TAB_TYPES, isEphemeralProject, type AiTabType, type Project, type ProjectsData, type Tab, type Task } from '../shared/types'
import type { ExternalMcpMode } from '../shared/external-mcp'
import {
  bool,
  conversationTab,
  findClosedTask,
  findLiveTask,
  handleMcpRpc,
  MODEL_LIMIT,
  PROMPT_LIMIT,
  settled,
  str,
  summarize,
  ToolError,
  WAIT_DEFAULT_S,
  WAIT_MAX_S,
  waitUntilSettled,
  withReply,
  type FoundTask,
  type McpToolset,
  type StartTaskResult,
  type TaskReadDeps,
  type ToolDef
} from './devtool-mcp'
import { resolveModel, type AgentModel } from './agent-models'

/**
 * DevTool's MCP server for other apps on this computer (Settings → MCP
 * access): the tools Stem, Claude Desktop or any MCP client uses to start and
 * follow DevTool tasks. Unlike the agents' server (`devtool-mcp.ts`), whose
 * caller is one task's agent and which reaches only that task's project, this
 * one's caller is the user, through that app: it sees every project on this
 * machine and starts top-level tasks, in the permission mode Settings picks.
 * On a desktop it reaches its DevTool servers' projects too: a tool about a
 * server's project or task runs on that server (`EXTERNAL_MCP_TOOL_CHANNEL`),
 * in this desktop's mode. SSH projects are listed but can't start tasks from
 * here. The transport is `external-mcp-service.ts`.
 */

export interface ExternalStartInput {
  projectId: string
  streamId?: string
  prompt: string
  agent: AiTabType
  model?: string
  autopilot: boolean
  /** Reviewed by Codex; else as the project's settings say, when they say. */
  review: boolean
  /** The permission mode it starts in: Settings → MCP access of the desktop the call came through. */
  mode: ExternalMcpMode
}

/** A desktop's DevTool servers, as the tools reach them. */
export interface ExternalMcpServers {
  /** Every paired server: its name, and whether it answers the tools now (online, and new enough). */
  list(): { id: string; name: string; reachable: boolean; online: boolean }[]
  /** Every server's projects as this desktop last got them (`host` names the server). */
  projects(): readonly Project[]
  /** The server a project or task is on; undefined for this desktop's own or an unknown id. */
  hostOfProject(projectId: string): string | undefined
  hostOfTask(taskId: string): string | undefined
  /** Runs `EXTERNAL_MCP_TOOL_CHANNEL` on the server. */
  call(serverId: string, tool: string, args: Record<string, unknown>, mode: ExternalMcpMode): Promise<unknown>
}

export interface ExternalMcpDeps extends TaskReadDeps {
  startTask(input: ExternalStartInput): Promise<StartTaskResult>
  /** Sends `text` to the task's agent, as typing it in would. */
  sendToTask(project: Project, task: Task, tab: Tab, text: string): Promise<void>
  /** The permission mode Settings gives tasks started here. */
  mode(): ExternalMcpMode
  modelsFor?(agent: AiTabType): AgentModel[] | null
  /** A desktop's servers; absent on a server, which reaches only its own projects. */
  servers?(): ExternalMcpServers | null
}

/** A project whose tasks DevTool can start by itself: one on this machine. */
export function onThisMachine(project: Project): boolean {
  return !project.ssh && !project.host
}

function modeLine(mode: ExternalMcpMode): string {
  switch (mode) {
    case 'auto': return 'auto mode: the agent works without asking, and by default runs on Autopilot (DevTool lands its work into its stream as one commit when it finishes, then closes the task)'
    case 'acceptEdits': return 'accept-edits mode: the agent edits files freely and asks the user in DevTool before anything else; no Autopilot, so the finished task stays open for the user'
    default: return 'ask mode: the agent asks the user in DevTool before editing or running anything; no Autopilot, so the finished task stays open for the user'
  }
}

export function externalTools(mode: ExternalMcpMode): ToolDef[] {
  return [
    {
      name: 'list_projects',
      title: 'List DevTool projects',
      description: 'The user\'s DevTool projects, on this computer and on the user\'s DevTool servers (`server` names the server): each one\'s id, folder, streams (a stream is a branch line; `main` is the project folder\'s own branch) and how many tasks are open. Only projects with `canStartTasks` can start tasks from here; a server project without it is on a server that is offline or runs an older DevTool.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true }
    },
    {
      name: 'list_tasks',
      title: 'List DevTool tasks',
      description: 'Open DevTool tasks, each with its state (`starting`, `queued`, `working`, `needs_you`, `idle`, `exited`), in one project or in all of them.',
      inputSchema: {
        type: 'object',
        properties: { projectId: { type: 'string', description: 'A project from list_projects. Default: every project.' } },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true }
    },
    {
      name: 'start_task',
      title: 'Start a DevTool task',
      description:
        'Start a new task in a DevTool project: a fresh coding agent (Claude by default, or Codex) working on `prompt` in the project\'s folder or a git worktree of its own. It shows in the user\'s DevTool Inbox like any task. ' +
        'The agent sees nothing of this conversation: write the prompt as a complete brief (goal, where to look, what done means). ' +
        `Tasks started here run in ${modeLine(mode)}. ` +
        'If it would share a folder with an agent already working there, it gets its own worktree or waits its turn (state `queued`). ' +
        'Follow it with wait_for_tasks or get_task. Each task costs the user agent usage, so start one only for work worth a separate agent.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'A project from list_projects.' },
          prompt: { type: 'string', description: 'The agent\'s first message: a complete, self-contained brief.' },
          streamId: { type: 'string', description: 'A stream from list_projects. Default: the project\'s current stream.' },
          agent: { type: 'string', enum: AI_TAB_TYPES.filter(t => t !== 'pi'), description: 'The agent that does the task. Default `claude`. `codex`, `gemini` (Antigravity) and `vibe` (Mistral Vibe) need turning on in DevTool\'s Settings.' },
          model: { type: 'string', description: 'The model it starts on, as that agent names it (Claude: an alias like `opus` or `sonnet`, or a full model id; Codex: a model id or a short name DevTool resolves). Default: the agent\'s own default.' },
          autopilot: { type: 'boolean', description: 'Default true, and only in auto mode. False leaves the finished task open for the user (state `idle`) instead of landing it.' },
          codexReview: { type: 'boolean', description: 'Autopilot only, default false: a Codex review of its diff before landing, its findings sent back to the agent once.' }
        },
        required: ['projectId', 'prompt'],
        additionalProperties: false
      }
    },
    {
      name: 'get_task',
      title: 'Get a DevTool task',
      description: 'A task\'s state and its agent\'s last reply (the end of it, when long). Works for closed tasks too (state `done`).',
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'string' } },
        required: ['taskId'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: true }
    },
    {
      name: 'send_to_task',
      title: 'Message a DevTool task',
      description: 'Send a message to a task\'s agent, as if the user typed it in DevTool: an answer to its question, a correction, a follow-up. Sent while it works, it reaches the agent at its next step.',
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'string' }, message: { type: 'string' } },
        required: ['taskId', 'message'],
        additionalProperties: false
      }
    },
    {
      name: 'wait_for_tasks',
      title: 'Wait for DevTool tasks',
      description:
        'Block until tasks have settled (state `idle`, `needs_you`, `exited` or `done`), or until the timeout. Returns each task\'s state and its last reply. ' +
        'A task in `needs_you` waits on an answer: read its last reply and answer with send_to_task, or tell the user.',
      inputSchema: {
        type: 'object',
        properties: {
          taskIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
          until: { type: 'string', enum: ['all', 'any'], description: 'Default `all`: every task settled. `any`: the first one.' },
          timeoutSeconds: { type: 'number', description: `Default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S}. Call again to keep waiting.` }
        },
        required: ['taskIds'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: true }
    }
  ]
}

const INSTRUCTIONS =
  'DevTool is the user\'s desktop app for coding agents: projects, each with streams (branch lines), each with tasks (one agent each, usually in a git worktree of its own). ' +
  'These tools start tasks, follow them and message their agents, so you can hand coding work to DevTool and collect the result. ' +
  'Start with list_projects to find the project, then start_task with a complete brief, then wait_for_tasks.'

/** A visible project: hidden ad-hoc ones (`ephemeral`) are DevTool's own. */
function visibleProjects(data: ProjectsData): Project[] {
  return data.projects.filter(p => !isEphemeralProject(p))
}

/** A task in any visible project, open or closed: hidden ad-hoc projects' tasks are out of reach, as in the lists. */
function findAnyTask(data: ProjectsData, deps: Pick<TaskReadDeps, 'archive'>, taskId: string): FoundTask | null {
  const live = findLiveTask(data, taskId)
  if (live) return isEphemeralProject(live.project) ? null : live
  for (const project of visibleProjects(data)) {
    const closed = findClosedTask(data, deps, taskId, project.id)
    if (closed) return closed
  }
  return null
}

function findProject(data: ProjectsData, projectId: string): Project {
  const project = visibleProjects(data).find(p => p.id === projectId)
  if (!project) throw new ToolError('No such project. list_projects names them.')
  return project
}

/** One tool, on this host's own projects only. */
async function callLocalTool(name: string, args: Record<string, unknown>, deps: ExternalMcpDeps, signal?: AbortSignal): Promise<unknown> {
  const now = deps.now?.() ?? Date.now()
  const data = deps.peek()

  switch (name) {
    case 'list_projects':
      return {
        projects: visibleProjects(data).map(project => ({
          projectId: project.id,
          name: project.name,
          ...(onThisMachine(project) ? { folder: project.directory } : {}),
          onThisMachine: onThisMachine(project),
          canStartTasks: onThisMachine(project),
          streams: (project.streams ?? []).map(stream => ({
            streamId: stream.id,
            name: stream.name,
            ...(stream.isMain ? { main: true } : {}),
            ...(stream.workspace ? { branch: stream.workspace.branchName } : {})
          })),
          openTasks: (project.streams ?? []).reduce((n, stream) => n + stream.tasks.length, 0)
        }))
      }

    case 'list_tasks': {
      const projectId = str(args, 'projectId')
      const projects = projectId ? [findProject(data, projectId)] : visibleProjects(data)
      return {
        tasks: projects.flatMap(project => (project.streams ?? []).flatMap(stream =>
          stream.tasks.map(task => summarize({ kind: 'live', project, stream, task }, deps, now))))
      }
    }

    case 'start_task': {
      const project = findProject(data, str(args, 'projectId', true))
      if (!onThisMachine(project)) throw new ToolError('That project runs on another machine; DevTool starts tasks from here only in projects on this one.')
      const prompt = str(args, 'prompt', true).trim()
      if (!prompt) throw new ToolError('`prompt` is empty.')
      if (prompt.length > PROMPT_LIMIT) throw new ToolError(`\`prompt\` is longer than ${PROMPT_LIMIT} characters.`)
      const streamId = str(args, 'streamId')
      if (streamId && !project.streams.some(s => s.id === streamId)) throw new ToolError('No such stream in that project. list_projects names them.')
      const agentArg = str(args, 'agent') ?? 'claude'
      // Pi asks no permissions at all, which no mode here can hand out.
      if (agentArg === 'pi') throw new ToolError('Pi tasks can\'t be started from here: Pi asks no permissions. Use `claude` or `codex`.')
      if (!(AI_TAB_TYPES as readonly string[]).includes(agentArg)) throw new ToolError('`agent` must be `claude` or `codex`.')
      const agent = agentArg as AiTabType
      const asked = str(args, 'model')?.trim() || undefined
      if (asked && (asked.length > MODEL_LIMIT || /[\s\0]/.test(asked))) throw new ToolError('`model` must be one model name, with no spaces.')
      const known = asked ? deps.modelsFor?.(agent) ?? null : null
      const resolved = asked && known ? resolveModel(asked, known, AI_TAB_META[agent].label) : null
      if (resolved && !resolved.ok) throw new ToolError(resolved.error)
      const model = resolved?.ok ? resolved.model : asked
      const wantsAutopilot = bool(args, 'autopilot', true)
      const result = await deps.startTask({
        projectId: project.id,
        ...(streamId ? { streamId } : {}),
        prompt,
        agent,
        ...(model ? { model } : {}),
        autopilot: wantsAutopilot,
        review: bool(args, 'codexReview', false),
        mode: deps.mode()
      })
      if (!result.ok) throw new ToolError(result.error)
      const found = findLiveTask(deps.peek(), result.taskId)
      const notes = [
        resolved?.ok && resolved.note ? resolved.note : '',
        result.ownWorktree ? 'It works in a git worktree of its own.' : '',
        result.queued ? 'Another agent works in its folder, so it waits its turn (state `queued`).' : '',
        !result.autopilot && wantsAutopilot
          ? 'Autopilot is off: DevTool\'s Settings → MCP access gives tasks started here a stricter mode than auto. The finished task stays open for the user.'
          : ''
      ].filter(Boolean)
      return {
        ...(found ? summarize(found, deps, deps.now?.() ?? Date.now()) : { taskId: result.taskId }),
        agent,
        ...(model ? { model } : {}),
        autopilot: result.autopilot,
        ...(result.mode ? { permissionMode: result.mode } : {}),
        ...(notes.length > 0 ? { note: notes.join(' ') } : {})
      }
    }

    case 'get_task': {
      const found = findAnyTask(data, deps, str(args, 'taskId', true))
      if (!found) throw new ToolError('No such task. list_tasks names the open ones.')
      return withReply(summarize(found, deps, now), found, deps)
    }

    case 'send_to_task': {
      const message = str(args, 'message', true)
      if (!message.trim()) throw new ToolError('`message` is empty.')
      if (message.length > PROMPT_LIMIT) throw new ToolError(`\`message\` is longer than ${PROMPT_LIMIT} characters.`)
      const found = findAnyTask(data, deps, str(args, 'taskId', true))
      if (!found) throw new ToolError('No such task.')
      if (found.kind === 'closed') throw new ToolError('That task is closed.')
      // A loop's judges score a worker for DevTool; nobody steers them.
      if (found.task.judgeOf) throw new ToolError('That task judges another task\'s work for DevTool; it can\'t be messaged.')
      if (found.task.queued) throw new ToolError('That task has not started yet (it is queued). Wait for it first.')
      const tab = conversationTab(found.task)
      if (!tab) throw new ToolError('That task has no agent to send to.')
      await deps.sendToTask(found.project, found.task, tab, message)
      return { sent: true, ...summarize(found, deps, deps.now?.() ?? Date.now()) }
    }

    case 'wait_for_tasks': {
      const raw = args.taskIds
      if (!Array.isArray(raw) || raw.length === 0 || !raw.every(id => typeof id === 'string')) throw new ToolError('`taskIds` must be a list of task ids.')
      const taskIds = [...new Set(raw as string[])].slice(0, 50)
      const until = args.until === 'any' ? 'any' : 'all'
      const timeout = typeof args.timeoutSeconds === 'number' && args.timeoutSeconds > 0
        ? Math.min(args.timeoutSeconds, WAIT_MAX_S)
        : WAIT_DEFAULT_S
      for (const taskId of taskIds) {
        if (!findAnyTask(data, deps, taskId)) throw new ToolError(`No such task: ${taskId}`)
      }
      // A task that leaves the open list has closed: it counts as settled.
      const timedOut = !(await waitUntilSettled(taskIds, until, timeout * 1000, deps, signal))
      const after = deps.peek()
      const tasks = await Promise.all(taskIds.map(async taskId => {
        const found = findAnyTask(after, deps, taskId)
        if (!found) return { taskId, state: 'gone', detail: 'Deleted' }
        const summary = summarize(found, deps, deps.now?.() ?? Date.now())
        return settled(summary.state) ? withReply(summary, found, deps) : summary
      }))
      return { timedOut, tasks }
    }

    default:
      throw new ToolError(`Unknown tool: ${name}`)
  }
}

/** How long one forwarded wait runs before the desktop asks again: a lost link or a cancel costs at most this. */
export const REMOTE_WAIT_CHUNK_S = 30

type Rec = Record<string, unknown>
const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)
const recs = (value: unknown): Rec[] => (Array.isArray(value) ? value.filter(isRec) : [])

/** Where a task or project is: this host (`null`) or a server. */
type Where = { serverId: string; name: string } | null

/**
 * One tool, wherever its project or task is: this host's own, or a server's,
 * run there over the link. Lists cover this host and every reachable server.
 */
async function callExternalTool(name: string, args: Rec, deps: ExternalMcpDeps, signal?: AbortSignal): Promise<unknown> {
  const servers = deps.servers?.() ?? null
  if (!servers || servers.list().length === 0) return callLocalTool(name, args, deps, signal)
  const remote = new RemoteTools(servers, deps)

  switch (name) {
    case 'list_projects': {
      const local = await callLocalTool(name, args, deps, signal) as { projects: Rec[] }
      return { projects: [...local.projects, ...(await remote.projects())] }
    }

    case 'list_tasks': {
      const projectId = str(args, 'projectId')
      if (projectId) {
        const where = remote.whereProject(projectId)
        return where ? remote.run(where, name, args) : callLocalTool(name, args, deps, signal)
      }
      const local = await callLocalTool(name, args, deps, signal) as { tasks: Rec[] }
      const failed: string[] = []
      const answers = await Promise.all(remote.reachable().map(async where => {
        try {
          return recs((await remote.run(where, name, {}) as Rec).tasks)
        } catch {
          failed.push(where.name)
          return []
        }
      }))
      const unreachable = [...servers.list().filter(s => !s.reachable).map(s => s.name), ...failed]
      return {
        tasks: [...local.tasks, ...answers.flat()],
        ...(unreachable.length > 0 ? { note: `Tasks on ${unreachable.join(', ')} are not listed: offline, not answering, or an older DevTool there.` } : {})
      }
    }

    case 'start_task': {
      const where = remote.whereProject(str(args, 'projectId', true))
      return where ? remote.run(where, name, args) : callLocalTool(name, args, deps, signal)
    }

    case 'get_task':
    case 'send_to_task': {
      const where = await remote.whereTask(str(args, 'taskId', true))
      return where ? remote.run(where, name, args) : callLocalTool(name, args, deps, signal)
    }

    case 'wait_for_tasks':
      return remote.wait(args, signal)

    default:
      return callLocalTool(name, args, deps, signal)
  }
}

/** The servers' side of one tool call. */
class RemoteTools {
  private readonly names: Map<string, { name: string; reachable: boolean; online: boolean }>

  constructor(private readonly servers: ExternalMcpServers, private readonly deps: ExternalMcpDeps) {
    this.names = new Map(servers.list().map(s => [s.id, s]))
  }

  reachable(): { serverId: string; name: string }[] {
    return [...this.names].filter(([, s]) => s.reachable).map(([serverId, s]) => ({ serverId, name: s.name }))
  }

  /** The tool on the server: its answer, each project and task in it marked with the server's name. */
  async run(where: { serverId: string; name: string }, tool: string, args: Rec): Promise<unknown> {
    const server = this.names.get(where.serverId)
    if (!server?.online) throw new ToolError(`That is on the DevTool server ${where.name}, which is offline.`)
    if (!server.reachable) throw new ToolError(`That is on the DevTool server ${where.name}, which runs an older DevTool. Update it in DevTool's Settings › Hosts.`)
    let answer: unknown
    try {
      answer = await this.servers.call(where.serverId, tool, args, this.deps.mode())
    } catch (err) {
      throw new ToolError(`The DevTool server ${where.name} did not answer: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!isRec(answer)) throw new ToolError(`The DevTool server ${where.name} gave no answer.`)
    if (answer.ok !== true) throw new ToolError(typeof answer.error === 'string' ? answer.error : `The DevTool server ${where.name} refused.`)
    return marked(answer.result, where.name)
  }

  /** Every server's projects: from the server when it answers, else from this desktop's last copy (no tasks can start). */
  async projects(): Promise<Rec[]> {
    const local = new Set(visibleProjects(this.deps.peek()).map(p => p.id))
    const lists = await Promise.all([...this.names].map(async ([serverId, s]) => {
      if (s.reachable) {
        try {
          const answer = await this.run({ serverId, name: s.name }, 'list_projects', {}) as Rec
          return recs(answer.projects).filter(p => !local.has(String(p.projectId)))
        } catch {
          // Listed below from the last copy.
        }
      }
      return this.servers.projects()
        .filter(p => p.host === serverId && !local.has(p.id) && !isEphemeralProject(p))
        .map(p => ({
          projectId: p.id,
          name: p.name,
          server: s.name,
          onThisMachine: false,
          canStartTasks: false,
          note: s.online ? 'Its server runs an older DevTool: update it to see and start its tasks here.' : 'Its server is offline.',
          streams: (p.streams ?? []).map(stream => ({ streamId: stream.id, name: stream.name, ...(stream.isMain ? { main: true } : {}) })),
          openTasks: (p.streams ?? []).reduce((n, stream) => n + stream.tasks.length, 0)
        }))
    }))
    return lists.flat()
  }

  whereProject(projectId: string): Where {
    if (visibleProjects(this.deps.peek()).some(p => p.id === projectId)) return null
    const serverId = this.servers.hostOfProject(projectId)
    return serverId ? this.at(serverId) : null
  }

  /** The host a task is on: known from the projects, this host's own (open or closed), or a server that knows it (a closed one). */
  async whereTask(taskId: string): Promise<Where> {
    const serverId = this.servers.hostOfTask(taskId)
    if (serverId) return this.at(serverId)
    if (findAnyTask(this.deps.peek(), this.deps, taskId)) return null
    for (const where of this.reachable()) {
      try {
        await this.run(where, 'get_task', { taskId })
        return where
      } catch {
        // Not that one's.
      }
    }
    return null
  }

  private at(serverId: string): { serverId: string; name: string } {
    return { serverId, name: this.names.get(serverId)?.name ?? `server ${serverId.slice(0, 6)}` }
  }

  /**
   * wait_for_tasks across hosts: each host waits on its own tasks (a server in
   * chunks, so a lost link or a cancelled call ends it soon), the answers merged
   * in the order asked. `any` ends with the first host whose task settled; the
   * others then report where theirs are now.
   */
  async wait(args: Rec, signal?: AbortSignal): Promise<unknown> {
    const raw = args.taskIds
    if (!Array.isArray(raw) || raw.length === 0 || !raw.every(id => typeof id === 'string')) throw new ToolError('`taskIds` must be a list of task ids.')
    const taskIds = [...new Set(raw as string[])].slice(0, 50)
    const until = args.until === 'any' ? 'any' : 'all'
    const timeout = typeof args.timeoutSeconds === 'number' && args.timeoutSeconds > 0
      ? Math.min(args.timeoutSeconds, WAIT_MAX_S)
      : WAIT_DEFAULT_S
    const groups = new Map<string, { where: Where; ids: string[] }>()
    for (const taskId of taskIds) {
      const where = await this.whereTask(taskId)
      if (!where && !findAnyTask(this.deps.peek(), this.deps, taskId)) throw new ToolError(`No such task: ${taskId}`)
      const key = where?.serverId ?? ''
      const group = groups.get(key) ?? { where, ids: [] }
      group.ids.push(taskId)
      groups.set(key, group)
    }
    const only = [...groups.values()]
    if (only.length === 1 && only[0].where === null) return callLocalTool('wait_for_tasks', args, this.deps, signal)

    const deadline = Date.now() + timeout * 1000
    const stop = new AbortController()
    const onAbort = (): void => stop.abort()
    signal?.addEventListener('abort', onAbort)
    const waitGroup = async (where: Where, ids: string[]): Promise<{ timedOut: boolean; tasks: Rec[] }> => {
      for (;;) {
        const left = Math.max(0.001, (deadline - Date.now()) / 1000)
        const chunk = where ? Math.min(left, REMOTE_WAIT_CHUNK_S) : left
        const callArgs = { taskIds: ids, until, timeoutSeconds: chunk }
        const answer = (where ? await this.run(where, 'wait_for_tasks', callArgs) : await callLocalTool('wait_for_tasks', callArgs, this.deps, stop.signal)) as Rec
        const done = answer.timedOut !== true
        if (done || chunk >= left || stop.signal.aborted) return { timedOut: !done, tasks: recs(answer.tasks) }
      }
    }
    // Where a group's tasks are now, without waiting.
    const now = async (where: Where, ids: string[]): Promise<Rec[]> => {
      const callArgs = { taskIds: ids, until: 'all', timeoutSeconds: 0.001 }
      const answer = (where ? await this.run(where, 'wait_for_tasks', callArgs) : await callLocalTool('wait_for_tasks', callArgs, this.deps)) as Rec
      return recs(answer.tasks)
    }
    try {
      let timedOut: boolean
      let tasks: Rec[]
      if (until === 'all') {
        const answers = await Promise.all(only.map(g => waitGroup(g.where, g.ids)))
        timedOut = answers.some(a => a.timedOut)
        tasks = answers.flatMap(a => a.tasks)
      } else {
        const first = await new Promise<{ index: number; timedOut: boolean; tasks: Rec[] }>((resolve, reject) => {
          let left = only.length
          let lastTimedOut: { index: number; timedOut: boolean; tasks: Rec[] } | null = null
          only.forEach((g, index) => {
            waitGroup(g.where, g.ids).then(answer => {
              if (!answer.timedOut) resolve({ index, ...answer })
              else lastTimedOut = { index, ...answer }
            }, reject).finally(() => {
              left--
              if (left === 0 && lastTimedOut) resolve(lastTimedOut)
            })
          })
        })
        stop.abort()
        timedOut = first.timedOut
        const rest = await Promise.all(only.map((g, index) => (index === first.index ? Promise.resolve(first.tasks) : now(g.where, g.ids))))
        tasks = rest.flat()
      }
      const byId = new Map(tasks.map(t => [String(t.taskId), t]))
      return { timedOut, tasks: taskIds.map(taskId => byId.get(taskId) ?? { taskId, state: 'gone', detail: 'Deleted' }) }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** A server's answer: every project and task in it says which server it is on. */
function marked(result: unknown, server: string): unknown {
  if (!isRec(result)) return result
  const mark = (item: Rec): Rec => ({ ...item, server, ...('onThisMachine' in item ? { onThisMachine: false } : {}) })
  const out: Rec = 'taskId' in result || 'projectId' in result ? mark(result) : { ...result }
  if (Array.isArray(result.projects)) out.projects = recs(result.projects).map(mark)
  if (Array.isArray(result.tasks)) out.tasks = recs(result.tasks).map(mark)
  return out
}

/**
 * A desktop's call on this server (`EXTERNAL_MCP_TOOL_CHANNEL`): the tool on
 * this host's own projects, in the desktop's mode. Refusals come back as data,
 * so the desktop can pass their words on.
 */
export async function answerForwardedTool(tool: string, args: Rec, mode: ExternalMcpMode, deps: ExternalMcpDeps): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  if (!externalTools(mode).some(t => t.name === tool)) return { ok: false, error: `Unknown tool: ${tool}` }
  try {
    return { ok: true, result: await callLocalTool(tool, args, { ...deps, mode: () => mode, servers: () => null }) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function externalToolset(deps: ExternalMcpDeps): McpToolset {
  return {
    tools: externalTools(deps.mode()),
    instructions: INSTRUCTIONS,
    call: (name, args, signal) => callExternalTool(name, args, deps, signal)
  }
}

/** One POST to the external endpoint, from a client that showed the token. */
export function handleExternalMcpMessage(body: unknown, deps: ExternalMcpDeps, signal?: AbortSignal): Promise<unknown> {
  return handleMcpRpc(body, externalToolset(deps), signal)
}

