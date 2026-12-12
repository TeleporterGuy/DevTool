import { firstLine } from '../../shared/agent-activity'
import type { ChatTask, ChatTaskStatus, ChatToolItem } from '../../shared/claude-chat'
import { codexItemRows, codexStatus } from './codex-translate'

/**
 * The work a Codex chat has running beside its turn, as the chat's task panel
 * lists it: sub-agents and background terminals.
 *
 * A sub-agent is a thread of its own. The main thread reports it as a
 * `subAgentActivity` item (started, interacted, interrupted, completed) or, in
 * older Codex versions, a `collabAgentToolCall` `spawnAgent`; its own turns and
 * items arrive on the same connection under its thread id. Each sub-agent is one
 * task and one Agent row in the timeline, whose tool calls count on that row the
 * way a Claude subagent's do. Background terminals are commands Codex left
 * running, as `thread/backgroundTerminals/list` reports them (replace semantics).
 *
 * Pure bookkeeping: the session does the I/O and emits what comes back.
 */

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export interface CodexWorkUpdate {
  tasks: ChatTask[]
  rows: ChatToolItem[]
}

/** What `stopTask` does for a task id. */
export type CodexStopTarget =
  | { kind: 'agent'; threadId: string; turnId?: string }
  | { kind: 'terminal'; processId: string }

interface Agent {
  threadId: string
  task: ChatTask
  row?: ChatToolItem
  turnId?: string
  toolIds: Set<string>
  /** Its last message: the report it gives back. */
  lastText?: string
  /** Its thread was read (or asked for) for a name and task. */
  described?: boolean
}

const AGENT_PREFIX = 'agent:'
const TERMINAL_PREFIX = 'term:'

/** `/root/explorer` → `explorer`: the name Codex gave the agent. */
export function agentPathName(path: unknown): string | undefined {
  const text = str(path)
  if (!text) return undefined
  const tail = text.replace(/\/+$/u, '').split('/').pop()
  return tail && tail !== 'root' ? tail : undefined
}

function agentStatus(status: unknown): ChatTaskStatus {
  switch (status) {
    case 'completed': return 'completed'
    case 'errored':
    case 'notFound': return 'failed'
    case 'interrupted':
    case 'shutdown': return 'stopped'
    default: return 'running'
  }
}

function rowStatus(status: ChatTaskStatus): ChatToolItem['status'] {
  switch (status) {
    case 'completed': return 'done'
    case 'failed': return 'error'
    case 'stopped': return 'done'
    default: return 'running'
  }
}

const EMPTY: CodexWorkUpdate = { tasks: [], rows: [] }

export class CodexWork {
  private readonly agents = new Map<string, Agent>()
  private readonly terminals = new Map<string, ChatTask>()
  /** Spawn rows whose agent's thread isn't known yet, by item id. */
  private readonly spawnRows = new Map<string, ChatToolItem>()

  constructor(private readonly mainThread: () => string | null) {}

  private ensureAgent(threadId: string, at: number, name?: string): Agent {
    let agent = this.agents.get(threadId)
    if (!agent) {
      agent = {
        threadId,
        toolIds: new Set(),
        task: {
          id: `${AGENT_PREFIX}${threadId}`,
          kind: 'subagent',
          description: name ?? 'Sub-agent',
          // It runs beside the turn, not inside a tool call: it can outlive the turn.
          background: true,
          status: 'running',
          startedAt: at
        }
      }
      this.agents.set(threadId, agent)
    }
    return agent
  }

  private agentRow(agent: Agent, id: string, prompt?: string): ChatToolItem {
    const input: Record<string, unknown> = { description: agent.task.description, ...(prompt ? { prompt } : {}) }
    return {
      kind: 'tool',
      id,
      name: 'Agent',
      label: `Agent · ${agent.task.description}`,
      input,
      status: rowStatus(agent.task.status)
    }
  }

  private setStatus(agent: Agent, status: ChatTaskStatus, at: number, summary?: string): void {
    const task = agent.task
    agent.task = status === 'running'
      ? { ...task, status, endedAt: undefined }
      : { ...task, status, endedAt: task.status === 'running' ? at : task.endedAt ?? at }
    if (summary) agent.task = { ...agent.task, summary }
    if (agent.row) {
      agent.row = {
        ...agent.row,
        status: rowStatus(status),
        ...(status !== 'running' && agent.lastText ? { result: agent.lastText } : {})
      }
    }
  }

  private out(agent: Agent): CodexWorkUpdate {
    return { tasks: [agent.task], rows: agent.row ? [agent.row] : [] }
  }

  /**
   * A main-thread item about sub-agents. Null for any other item, so the
   * session draws it as usual; an empty update when it's handled with nothing new.
   */
  mainItem(item: Json, at: number): CodexWorkUpdate | null {
    const id = str(item.id)
    if (!id) return null
    if (item.type === 'subAgentActivity') {
      const threadId = str(item.agentThreadId)
      if (!threadId) return EMPTY
      const agent = this.ensureAgent(threadId, at, agentPathName(item.agentPath))
      switch (item.kind) {
        case 'started':
          if (!agent.row) {
            agent.row = this.agentRow(agent, id)
            agent.task = { ...agent.task, toolUseId: id }
          }
          if (agent.task.status !== 'running' && agent.turnId) this.setStatus(agent, 'running', at)
          return this.out(agent)
        case 'interacted':
          // Sent more work: its next turn reports running.
          return EMPTY
        case 'interrupted':
          this.setStatus(agent, 'stopped', at)
          return this.out(agent)
        case 'completed':
          this.setStatus(agent, 'completed', at)
          return this.out(agent)
        default:
          return EMPTY
      }
    }
    if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
      const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter((t): t is string => typeof t === 'string') : []
      const prompt = str(item.prompt)
      if (receivers.length === 0) {
        // Not spawned yet: the row waits for its thread.
        const row = this.spawnRows.get(id) ?? codexItemRows(item).find((r): r is ChatToolItem => r.kind === 'tool')
        if (!row) return EMPTY
        const next = { ...row, status: codexStatus(item.status) === 'error' ? 'error' as const : 'running' as const }
        this.spawnRows.set(id, next)
        return { tasks: [], rows: [next] }
      }
      this.spawnRows.delete(id)
      const states = obj(item.agentsStates) ?? {}
      const update: CodexWorkUpdate = { tasks: [], rows: [] }
      receivers.forEach((threadId, index) => {
        const agent = this.ensureAgent(threadId, at)
        if (!agent.row) {
          agent.row = this.agentRow(agent, index === 0 ? id : `${id}:${index}`, prompt)
          agent.task = { ...agent.task, toolUseId: agent.row.id }
        }
        const state = obj(states[threadId])
        if (state) {
          const status = agentStatus(state.status)
          if (status !== 'running' && str(state.message)) agent.lastText = str(state.message)
          this.setStatus(agent, status, at)
        }
        update.tasks.push(agent.task)
        if (agent.row) update.rows.push(agent.row)
      })
      return update
    }
    return null
  }

  /** Whether `threadId` is one of this chat's sub-agents. */
  isAgent(threadId: string): boolean {
    return this.agents.has(threadId)
  }

  /**
   * A notification for another thread than the main one. `thread/started` with
   * the main thread as parent announces a sub-agent; anything else counts only
   * for one already known (Codex's own reviewer threads stay out).
   */
  child(method: string, p: Json, at: number): CodexWorkUpdate | null {
    if (method === 'thread/started') {
      const thread = obj(p.thread)
      const threadId = str(thread?.id)
      const main = this.mainThread()
      if (!thread || !threadId || !main || thread.parentThreadId !== main || obj(thread.source)?.internal !== undefined) return null
      const agent = this.ensureAgent(threadId, at)
      return this.describe(threadId, thread) ?? this.out(agent)
    }
    const threadId = str(p.threadId)
    const agent = threadId ? this.agents.get(threadId) : undefined
    if (!agent) return null
    switch (method) {
      case 'turn/started':
        agent.turnId = str(obj(p.turn)?.id)
        this.setStatus(agent, 'running', at)
        return this.out(agent)
      case 'turn/completed': {
        const turn = obj(p.turn)
        agent.turnId = undefined
        const status = turn?.status === 'interrupted' ? 'stopped' : turn?.status === 'failed' ? 'failed' : 'completed'
        const error = str(obj(turn?.error)?.message)
        this.setStatus(agent, status, at, status === 'failed' && error ? firstLine(error, 200) : undefined)
        return this.out(agent)
      }
      case 'item/started':
      case 'item/completed': {
        const item = obj(p.item)
        if (!item) return null
        if (item.type === 'agentMessage' && method === 'item/completed') {
          const text = str(item.text)?.trim()
          if (!text) return null
          agent.lastText = text
          agent.task = { ...agent.task, summary: firstLine(text, 200) }
          return { tasks: [agent.task], rows: [] }
        }
        const tools = codexItemRows(item).filter((row): row is ChatToolItem => row.kind === 'tool')
        let changed = false
        for (const tool of tools) {
          if (agent.toolIds.has(tool.id)) continue
          agent.toolIds.add(tool.id)
          agent.task = { ...agent.task, toolUses: agent.toolIds.size, lastTool: tool.label }
          changed = true
        }
        if (!changed) return null
        if (agent.row) agent.row = { ...agent.row, childCount: agent.toolIds.size, ...(agent.task.lastTool ? { lastChild: agent.task.lastTool } : {}) }
        return this.out(agent)
      }
      case 'thread/tokenUsage/updated': {
        const total = obj(obj(p.tokenUsage)?.total)
        const tokens = typeof total?.totalTokens === 'number' ? total.totalTokens : undefined
        if (tokens === undefined || tokens === agent.task.tokens) return null
        agent.task = { ...agent.task, tokens }
        return { tasks: [agent.task], rows: [] }
      }
      default:
        return null
    }
  }

  /** Sub-agents whose thread hasn't been read for a name and task yet; each is listed once. */
  takeUndescribed(): string[] {
    const out: string[] = []
    for (const agent of this.agents.values()) {
      if (agent.described) continue
      agent.described = true
      out.push(agent.threadId)
    }
    return out
  }

  /** A sub-agent's thread (`thread/read`, `thread/started`): its nickname, role and first message. */
  describe(threadId: string, thread: Json): CodexWorkUpdate | null {
    const agent = this.agents.get(threadId)
    if (!agent) return null
    agent.described = true
    const nickname = str(thread.agentNickname)
    const role = str(thread.agentRole)
    const preview = str(thread.preview)
    const description = nickname ?? (agent.task.description === 'Sub-agent' && preview ? firstLine(preview, 80) : agent.task.description)
    agent.task = { ...agent.task, description: description ?? agent.task.description, ...(role ? { agentType: role } : {}) }
    if (agent.row) {
      agent.row = {
        ...agent.row,
        label: `Agent · ${agent.task.description}`,
        input: { ...agent.row.input, description: agent.task.description, ...(preview && !agent.row.input.prompt ? { prompt: preview } : {}), ...(role ? { subagent_type: role } : {}) }
      }
    }
    return this.out(agent)
  }

  /** The background terminals alive now (`thread/backgroundTerminals/list`'s `data`): new ones run, gone ones are done. */
  terminalsLevel(data: unknown, at: number): ChatTask[] {
    const live = new Map<string, Json>()
    for (const raw of Array.isArray(data) ? data : []) {
      const entry = obj(raw)
      const processId = str(entry?.processId)
      if (entry && processId) live.set(processId, entry)
    }
    const changed: ChatTask[] = []
    for (const [processId, task] of this.terminals) {
      if (live.has(processId) || task.status !== 'running') continue
      const done: ChatTask = { ...task, status: 'completed', endedAt: at }
      this.terminals.set(processId, done)
      changed.push(done)
    }
    for (const [processId, entry] of live) {
      const existing = this.terminals.get(processId)
      if (existing?.status === 'running') continue
      const command = str(entry.command) ?? 'Command'
      const task: ChatTask = {
        id: `${TERMINAL_PREFIX}${processId}`,
        ...(str(entry.itemId) ? { toolUseId: str(entry.itemId) } : {}),
        kind: 'shell',
        description: firstLine(command, 120) ?? command,
        command,
        background: true,
        status: 'running',
        startedAt: existing?.startedAt ?? at
      }
      this.terminals.set(processId, task)
      changed.push(task)
    }
    return changed
  }

  /** A terminal was stopped from here. */
  terminalStopped(processId: string, at: number): ChatTask | null {
    const task = this.terminals.get(processId)
    if (!task || task.status !== 'running') return null
    const stopped: ChatTask = { ...task, status: 'stopped', endedAt: at }
    this.terminals.set(processId, stopped)
    return stopped
  }

  hasRunningTerminals(): boolean {
    return [...this.terminals.values()].some((t) => t.status === 'running')
  }

  stopTarget(taskId: string): CodexStopTarget | undefined {
    if (taskId.startsWith(AGENT_PREFIX)) {
      const agent = this.agents.get(taskId.slice(AGENT_PREFIX.length))
      return agent ? { kind: 'agent', threadId: agent.threadId, ...(agent.turnId ? { turnId: agent.turnId } : {}) } : undefined
    }
    if (taskId.startsWith(TERMINAL_PREFIX)) {
      const processId = taskId.slice(TERMINAL_PREFIX.length)
      return this.terminals.has(processId) ? { kind: 'terminal', processId } : undefined
    }
    return undefined
  }

  /** Running sub-agents, for the activity count (terminals may be servers: they don't hold the chat working). */
  runningAgents(): { id: string; type: string; description: string }[] {
    return [...this.agents.values()]
      .filter((a) => a.task.status === 'running')
      .map((a) => ({ id: a.task.id, type: 'local_agent', description: a.task.description }))
  }

  /** The process ended: nothing it ran survives. */
  clear(): void {
    this.agents.clear()
    this.terminals.clear()
    this.spawnRows.clear()
  }
}
