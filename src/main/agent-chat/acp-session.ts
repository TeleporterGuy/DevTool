import { randomUUID } from 'crypto'
import {
  CHAT_AGENT_FEATURES,
  DEFAULT_GEMINI_MODE,
  type ChatImage,
  type ChatItem,
  type ChatPrompt,
  type ChatPromptResponse,
  type ChatSideAnswer,
  type ChatToolItem
} from '../../shared/claude-chat'
import { spawnJsonl, withContext, type AgentChatSession, type AgentSessionOptions, type JsonlChild } from './session'
import {
  acpAgentMode,
  acpAutoAllows,
  acpDevtoolMode,
  acpEffectiveMode,
  acpCommands,
  acpConfigOption,
  acpContentText,
  acpFlavor,
  acpModeIds,
  acpModels,
  acpPermissionPrompt,
  acpPickOption,
  acpPlanInput,
  acpToolRow,
  acpUsage,
  type AcpFlavor
} from './acp-translate'

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

const ACP_PROTOCOL_VERSION = 1
const LABEL = CHAT_AGENT_FEATURES.gemini.label

/** Flags the chat owns; the project's Gemini args may not override them. */
const RESERVED_FLAGS = new Set([
  '--acp', '--experimental-acp', '--prompt', '-p', '--prompt-interactive', '-i', '--resume', '-r', '--continue', '-c',
  '--conversation', '--print', '--yolo', '-y', '--approval-mode', '--output-format', '-o'
])
const RESERVED_WITH_VALUE = new Set(['--prompt', '-p', '--prompt-interactive', '-i', '--resume', '-r', '--conversation', '--print', '--approval-mode', '--output-format', '-o'])

/** The project's Gemini args without the ones that would break ACP mode or pick another session. */
export function acpExtraArgs(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const flag = arg.split('=')[0]
    if (RESERVED_FLAGS.has(flag)) {
      if (RESERVED_WITH_VALUE.has(arg)) i++
      continue
    }
    out.push(arg)
  }
  return out
}

/** How the CLI starts its ACP server. */
export function acpLaunchArgs(flavor: AcpFlavor, extraArgs: string[]): string[] {
  return flavor === 'agy' ? ['acp', ...acpExtraArgs(extraArgs)] : ['--acp', ...acpExtraArgs(extraArgs)]
}

/** An MCP server for `session/new`: ACP's HTTP shape (headers as name/value pairs). */
export interface AcpMcpServer {
  name: string
  url: string
  headers: Record<string, string>
}

export interface AcpSessionOptions extends AgentSessionOptions {
  onSessionId?: (id: string) => void
  /** DevTool's MCP server for this tab. */
  mcpServer?: AcpMcpServer | null
  /** DevTool's note to the agent: a system-prompt addition where the agent takes one, else ahead of the first message. */
  instructions?: string | null
}

interface Pending {
  resolve: (result: unknown) => void
  reject: (err: Error & { code?: number }) => void
}

interface HeldRequest {
  rpcId: number | string
  prompt: ChatPrompt
  options: unknown
}

interface Outgoing {
  uuid: string
  blocks: Json[]
}

/**
 * Gemini as a chat, over the Agent Client Protocol: one long-lived `gemini --acp`
 * (Gemini CLI) or `agy acp` (Antigravity) per tab, signed in with the user's
 * Google account the way t3code drives Antigravity (`authenticate` with
 * `oauth-personal`), so a Google AI subscription applies. A session is the
 * conversation (the agent names it; the tab keeps its id and reloads it with
 * `session/load`), a `session/prompt` is one turn, and `session/update`
 * notifications stream into rows. Permission requests become cards unless the
 * picked mode allows them.
 */
export class AcpChatSession implements AgentChatSession {
  private child: JsonlChild | null = null
  private readonly flavor: AcpFlavor
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly held = new Map<string, HeldRequest>()
  private ready: Promise<void> | null = null
  private sessionId: string | null = null
  private agentCaps: Json = {}
  private authMethods: string[] = []
  private modeIds: string[] = []
  /** Models came as a `models` list (`session/set_model`) or a config option (its id). */
  private modelConfigId: string | null = null
  /** History replayed by `session/load`, collected instead of streamed. */
  private replay: ChatItem[] | null = null
  /** Tool calls by id: the call as merged so far, and its row. */
  private readonly tools = new Map<string, { call: Json; row: ChatToolItem }>()
  /** The text or thinking block streaming now. */
  private block: { id: string; kind: 'text' | 'thinking'; text: string } | null = null
  private blockCount = 0
  private turnActive = false
  private turnReply = ''
  private readonly queue: Outgoing[] = []
  /** DevTool's note still has to go ahead of a message (agents without a system-prompt hook). */
  private noteForFirstPrompt: string | null = null
  private mode: string
  private model: string | undefined
  private ended = false
  private closedByUs = false

  constructor(private readonly options: AcpSessionOptions) {
    this.flavor = acpFlavor(options.executable)
    this.mode = options.permissionMode ?? DEFAULT_GEMINI_MODE
    this.model = options.model
  }

  async start(): Promise<void> {
    const o = this.options
    o.onEvent({ t: 'process', state: 'starting' })
    o.onEvent({ t: 'meta', info: { agent: 'gemini', permissionMode: this.mode, modelPicked: Boolean(this.model), ...(this.model ? { model: this.model } : {}) } })
    this.child = spawnJsonl(o, acpLaunchArgs(this.flavor, o.extraArgs ?? []), {
      onRecord: (record) => this.onRecord(record),
      onExit: (error) => this.finish(error)
    })
    this.ready = this.open()
    try {
      await this.ready
    } catch (err) {
      o.log(`acpChat start error=${err instanceof Error ? err.message : String(err)}`)
      this.ended = true
      this.child?.kill()
      throw err
    }
  }

  private async open(): Promise<void> {
    const o = this.options
    const init = obj(await this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'devtool', title: 'DevTool', version: '1' }
    }))
    this.agentCaps = obj(init?.agentCapabilities) ?? {}
    this.authMethods = (Array.isArray(init?.authMethods) ? init.authMethods : []).map((m) => str(obj(m)?.id)).filter((id): id is string => !!id)
    // Antigravity accepts its Google sign-in before every session (t3code does the same); Gemini CLI only on demand.
    if (this.flavor === 'agy') await this.authenticate()

    let result: Json | undefined
    let loaded = false
    if (o.sessionId) {
      result = await this.reopen(o.sessionId)
      loaded = result !== undefined
    }
    if (!result) result = await this.withAuth(() => this.request('session/new', this.sessionParams(true))).then(obj)
    const sessionId = loaded ? o.sessionId : str(result?.sessionId)
    if (!sessionId) throw new Error(`${LABEL} started no session`)
    this.sessionId = sessionId
    if (!loaded && this.options.instructions && !this.systemPromptHook()) this.noteForFirstPrompt = this.options.instructions
    if (sessionId !== o.sessionId) {
      o.onSessionId?.(sessionId)
      this.hook({ hook_event_name: 'SessionStart', session_id: sessionId })
    }

    this.modeIds = acpModeIds(result)
    const { models, current } = acpModels(result)
    if (!obj(result?.models)) this.modelConfigId = str(acpConfigOption(result?.configOptions, 'model')?.id) ?? null
    o.onEvent({ t: 'process', state: 'running' })
    o.onEvent({ t: 'meta', info: { agent: 'gemini', sessionId, cwd: o.cwd, applied: { model: current, effort: null } } })
    if (models.length > 0) o.onEvent({ t: 'meta', models })
    if (this.model && this.model !== current) await this.applyModel(this.model)
    await this.applyMode()
  }

  /** Reload a session the tab had: its history replays (`session/load`), or it just resumes. */
  private async reopen(sessionId: string): Promise<Json | undefined> {
    const o = this.options
    const canLoad = this.agentCaps.loadSession === true
    const canResume = obj(obj(this.agentCaps.sessionCapabilities)?.resume) !== undefined
    if (!canLoad && !canResume) return undefined
    try {
      if (canLoad) {
        this.replay = []
        const result = obj(await this.withAuth(() => this.request('session/load', { sessionId, ...this.sessionParams(false) }))) ?? {}
        this.flushBlock()
        const rows = this.replay
        this.replay = null
        this.tools.clear()
        if (rows.length > 0) o.onEvent({ t: 'restore', items: rows })
        return result
      }
      return obj(await this.withAuth(() => this.request('session/resume', { sessionId, ...this.sessionParams(false) }))) ?? {}
    } catch (err) {
      // A fresh tab's id names no session yet: start one.
      this.replay = null
      this.block = null
      this.tools.clear()
      o.log(`acpChat reopen failed session=${sessionId} error=${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
  }

  private systemPromptHook(): boolean {
    return this.flavor === 'agy' && obj(obj(obj(obj(this.agentCaps._meta)?.antigravity)?.systemPrompt)) !== undefined
  }

  private sessionParams(fresh: boolean): Json {
    const server = this.options.mcpServer
    const mcpCaps = obj(this.agentCaps.mcpCapabilities)
    // Antigravity takes HTTP servers without advertising them (t3code sends them too).
    const http = server && (mcpCaps?.http === true || this.flavor === 'agy')
    return {
      cwd: this.options.cwd,
      mcpServers: http ? [{ type: 'http', name: server.name, url: server.url, headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })) }] : [],
      ...(fresh && this.options.instructions && this.systemPromptHook() ? { _meta: { antigravity: { systemPrompt: { append: this.options.instructions } } } } : {})
    }
  }

  /** Sign in with the Google account (`oauth-personal`), the subscription login; else the first method on offer. */
  private async authenticate(): Promise<void> {
    const methodId = this.authMethods.includes('oauth-personal') || this.flavor === 'agy' ? 'oauth-personal' : this.authMethods[0]
    if (!methodId) return
    try {
      await this.request('authenticate', { methodId })
    } catch (err) {
      if (this.flavor !== 'agy') throw err
      this.options.log(`acpChat authenticate error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Run a session call; when the agent says sign-in is needed, sign in once and retry. */
  private async withAuth<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (err) {
      const e = err as Error & { code?: number }
      if (e.code !== -32000 && !/auth/i.test(e.message)) throw err
      await this.authenticate()
      return call()
    }
  }

  // --- JSON-RPC --------------------------------------------------------------

  private request(method: string, params: unknown): Promise<unknown> {
    const child = this.child
    if (!child || this.ended) return Promise.reject(new Error(`${LABEL} is not running.`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      child.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  private notify(method: string, params: unknown): void {
    this.child?.write({ jsonrpc: '2.0', method, params })
  }

  private reply(id: number | string, result: unknown): void {
    this.child?.write({ jsonrpc: '2.0', id, result })
  }

  private onRecord(record: unknown): void {
    const m = obj(record)
    if (!m) return
    const method = str(m.method)
    const id = m.id as number | string | undefined
    if (!method && id !== undefined) {
      const waiter = this.pending.get(id as number)
      if (!waiter) return
      this.pending.delete(id as number)
      const error = obj(m.error)
      if (error) {
        const detail = str(obj(error.data)?.details) ?? (typeof error.data === 'string' ? error.data : undefined)
        const err = new Error([str(error.message) ?? `${LABEL} request failed`, detail].filter(Boolean).join(': ')) as Error & { code?: number }
        if (typeof error.code === 'number') err.code = error.code
        waiter.reject(err)
      } else {
        waiter.resolve(m.result)
      }
      return
    }
    if (!method) return
    try {
      if (id !== undefined) this.onAgentRequest(id, method, obj(m.params) ?? {})
      else if (method === 'session/update') this.onUpdate(obj(m.params) ?? {})
    } catch (err) {
      this.options.log(`acpChat handler method=${method} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private hook(body: Record<string, unknown>): void {
    try { this.options.onHook(body) } catch { /* status is best-effort */ }
  }

  // --- Updates ---------------------------------------------------------------

  private emit(row: ChatItem): void {
    if (this.replay) {
      const at = this.replay.findIndex((r) => r.id === row.id)
      if (at >= 0) this.replay[at] = row
      else this.replay.push(row)
      return
    }
    this.options.onEvent({ t: 'item', item: row, at: Date.now() })
  }

  /** Close the streaming block: its final row replaces the deltas. */
  private flushBlock(): void {
    const block = this.block
    if (!block) return
    this.block = null
    if (!block.text.trim()) return
    if (block.kind === 'text') this.turnReply = block.text
    this.emit({ kind: block.kind, id: block.id, text: block.text })
  }

  private stream(kind: 'text' | 'thinking', text: string): void {
    if (!text) return
    if (!this.block || this.block.kind !== kind) {
      this.flushBlock()
      this.block = { id: `acp-${this.sessionId ?? 'new'}-${Date.now()}-${this.blockCount++}`, kind, text: '' }
    }
    this.block.text += text
    if (!this.replay) this.options.onEvent({ t: 'delta', id: this.block.id, kind, text, at: Date.now() })
  }

  private onUpdate(p: Json): void {
    if (this.sessionId && p.sessionId !== undefined && p.sessionId !== this.sessionId && !this.replay) return
    const u = obj(p.update)
    if (!u) return
    const o = this.options
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        this.stream('text', acpContentText(u.content))
        return
      case 'agent_thought_chunk':
        this.stream('thinking', acpContentText(u.content))
        return
      case 'user_message_chunk': {
        // Only a replay tells us what the user said; live, the `sent` row is ours.
        if (!this.replay) return
        this.flushBlock()
        const text = acpContentText(u.content)
        const last = this.replay[this.replay.length - 1]
        if (last?.kind === 'user') this.replay[this.replay.length - 1] = { ...last, text: last.text + text }
        else if (text || obj(u.content)?.type === 'image') this.replay.push({ kind: 'user', id: `acp-user-${this.replay.length}`, text, images: obj(u.content)?.type === 'image' ? 1 : 0 })
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        const id = str(u.toolCallId)
        if (!id) return
        this.flushBlock()
        const prev = this.tools.get(id)
        const next = acpToolRow(u, prev)
        this.tools.set(id, next)
        this.emit(next.row)
        if (this.replay) return
        if (!prev) this.hook({ hook_event_name: 'PreToolUse', tool_name: next.row.name, tool_input: next.row.input, tool_use_id: id })
        else if ((next.row.status === 'done' || next.row.status === 'error') && prev.row.status !== next.row.status) {
          this.hook({ hook_event_name: next.row.status === 'error' ? 'PostToolUseFailure' : 'PostToolUse', tool_name: next.row.name, tool_input: next.row.input, tool_use_id: id })
        }
        return
      }
      case 'plan': {
        this.flushBlock()
        const input = acpPlanInput(u.entries)
        const id = `acp-plan-${this.sessionId ?? ''}`
        this.emit({ kind: 'tool', id, name: 'TodoWrite', label: 'Plan', input, status: 'done' })
        return
      }
      case 'available_commands_update':
        o.onEvent({ t: 'meta', commands: acpCommands(u.availableCommands) })
        return
      case 'current_mode_update': {
        const mode = acpDevtoolMode(str(u.currentModeId))
        // YOLO stays YOLO while the agent sits in its own ask-first mode (DevTool answers for it).
        if (mode && mode !== this.mode && !(this.mode === 'yolo' && mode === 'default')) {
          this.mode = mode
          o.onEvent({ t: 'meta', info: { permissionMode: mode } })
        }
        return
      }
      case 'usage_update':
        o.onEvent({ t: 'meta', usage: acpUsage(u) })
        return
      default:
    }
  }

  // --- Agent requests ----------------------------------------------------------

  private onAgentRequest(id: number | string, method: string, p: Json): void {
    if (method !== 'session/request_permission') {
      // We advertise no file system or terminal: the agent does those itself.
      this.child?.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `DevTool does not handle ${method}` } })
      return
    }
    const toolCall = obj(p.toolCall) ?? {}
    const toolId = str(toolCall.toolCallId)
    const known = toolId ? this.tools.get(toolId) : undefined
    const merged = acpToolRow(toolCall, known)
    const kind = str(merged.call.kind)
    if (acpAutoAllows(this.mode, kind)) {
      const optionId = acpPickOption(p.options, true, false)
      if (optionId) {
        this.reply(id, { outcome: { outcome: 'selected', optionId } })
        return
      }
    }
    const promptId = `acp-${id}`
    const prompt = acpPermissionPrompt(promptId, merged.call, merged.row)
    this.held.set(promptId, { rpcId: id, prompt, options: p.options })
    this.options.onEvent({ t: 'prompt', prompt })
    this.hook({ hook_event_name: 'PermissionRequest', tool_name: prompt.toolName, tool_input: prompt.input, tool_use_id: prompt.toolUseId })
  }

  respond(promptId: string, response: ChatPromptResponse): boolean {
    const held = this.held.get(promptId)
    if (!held) return false
    this.held.delete(promptId)
    const allowed = response.behavior === 'allow'
    const optionId = acpPickOption(held.options, allowed, response.behavior === 'allow' && response.always === true)
    this.reply(held.rpcId, optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
    this.options.onEvent({ t: 'prompt-done', id: promptId, allowed })
    this.options.onPromptResolved(held.prompt, allowed)
    return true
  }

  /** Withdraw the open cards (the turn was cancelled). */
  private cancelHeld(): void {
    for (const [promptId, held] of this.held) {
      this.reply(held.rpcId, { outcome: { outcome: 'cancelled' } })
      this.options.onEvent({ t: 'prompt-done', id: promptId, allowed: false })
      this.options.onPromptResolved(held.prompt, false)
    }
    this.held.clear()
  }

  // --- AgentChatSession --------------------------------------------------------

  send(text: string, images: ChatImage[] = [], context: string[] = []): string {
    const uuid = randomUUID()
    this.options.onEvent({ t: 'sent', uuid, text, images: images.length, ...(images.length > 0 ? { pictures: images } : {}), at: Date.now() })
    const allowImages = obj(this.agentCaps.promptCapabilities)?.image !== false
    const blocks: Json[] = [
      { type: 'text', text: withContext(text, context) },
      ...(allowImages ? images.map((image) => ({ type: 'image', data: image.data, mimeType: image.mediaType })) : [])
    ]
    // ACP has no steering: a message sent mid-turn goes once the turn ends.
    this.queue.push({ uuid, blocks })
    if (!this.turnActive) void this.drain()
    return uuid
  }

  private async drain(): Promise<void> {
    if (this.turnActive) return
    const next = this.queue.shift()
    if (!next) return
    this.turnActive = true
    this.turnReply = ''
    const o = this.options
    try {
      await this.ready
      if (!this.sessionId) throw new Error(`${LABEL} has no session.`)
      const blocks = next.blocks
      if (this.noteForFirstPrompt) {
        blocks.unshift({ type: 'text', text: this.noteForFirstPrompt })
        this.noteForFirstPrompt = null
      }
      this.hook({ hook_event_name: 'UserPromptSubmit', session_id: this.sessionId })
      o.onEvent({ t: 'turn', state: 'start', at: Date.now() })
      o.onEvent({ t: 'delivered', uuid: next.uuid })
      const result = obj(await this.request('session/prompt', { sessionId: this.sessionId, prompt: blocks }))
      this.flushBlock()
      const stop = str(result?.stopReason)
      const refused = stop === 'refusal'
      o.onEvent({ t: 'turn', state: 'end', interrupted: stop === 'cancelled', ...(refused ? { error: `${LABEL} refused to continue.` } : {}), at: Date.now() })
      this.hook({ hook_event_name: refused ? 'StopFailure' : 'Stop', session_id: this.sessionId, ...(refused ? { error: 'refusal', error_message: `${LABEL} refused to continue.` } : {}), ...(this.turnReply ? { last_assistant_message: this.turnReply } : {}) })
    } catch (err) {
      this.flushBlock()
      if (this.ended) return
      const message = err instanceof Error ? err.message : String(err)
      o.onEvent({ t: 'notice', text: `${LABEL}: ${message}`, tone: 'error' })
      o.onEvent({ t: 'turn', state: 'end', error: message, at: Date.now() })
      this.hook({ hook_event_name: 'StopFailure', session_id: this.sessionId, error: 'unknown', error_message: message })
    } finally {
      this.turnActive = false
      this.cancelHeld()
    }
    if (this.queue.length > 0) void this.drain()
  }

  async interrupt(): Promise<void> {
    this.options.onEvent({ t: 'interrupting' })
    this.queue.length = 0
    if (!this.sessionId || !this.turnActive) return
    this.notify('session/cancel', { sessionId: this.sessionId })
    this.cancelHeld()
  }

  askSideQuestion(): Promise<ChatSideAnswer> {
    return Promise.reject(new Error(`${LABEL} has no side questions.`))
  }

  async stopTask(): Promise<boolean> {
    return false
  }

  async backgroundTask(): Promise<boolean> {
    return false
  }

  private async applyModel(model: string): Promise<void> {
    if (!this.sessionId) return
    if (this.modelConfigId) await this.request('session/set_config_option', { sessionId: this.sessionId, configId: this.modelConfigId, value: model })
    else await this.request('session/set_model', { sessionId: this.sessionId, modelId: model })
  }

  async setModel(model: string | undefined): Promise<void> {
    // ACP has no "back to the default": picking Default keeps the current model.
    if (model) {
      try {
        await this.ready
        await this.applyModel(model)
      } catch (err) {
        this.options.onEvent({ t: 'notice', text: `Couldn't switch model: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
        return
      }
    }
    this.model = model
    this.options.onEvent({ t: 'meta', info: { model, modelPicked: model !== undefined } })
  }

  /** The agent's own mode for DevTool's, where it lists one (DevTool answers permissions for the rest). */
  private async applyMode(): Promise<void> {
    if (!this.sessionId) return
    const modeId = acpAgentMode(this.mode, this.modeIds)
    const applied = modeId
      ? await this.request('session/set_mode', { sessionId: this.sessionId, modeId }).then(() => modeId, (err) => {
        this.options.log(`acpChat set_mode error=${String(err)}`)
        this.options.onEvent({ t: 'notice', text: `${LABEL} didn't switch to ${modeId} mode: ${err instanceof Error ? err.message : String(err)}`, tone: 'warning' })
        return undefined
      })
      : undefined
    // A mode the agent lacks (or refused) runs as Ask: say so, rather than show (and delegate) a looser one.
    const effective = acpEffectiveMode(this.mode, applied)
    if (effective !== this.mode) {
      this.options.onEvent({ t: 'notice', text: `${LABEL} has no ${this.mode} mode here, so it asks first.`, tone: 'warning' })
      this.mode = effective
      this.options.onEvent({ t: 'meta', info: { permissionMode: effective } })
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.mode = mode
    this.options.onEvent({ t: 'meta', info: { permissionMode: mode } })
    await this.applyMode()
  }

  async setEffort(): Promise<void> {
    // ACP has no thinking level DevTool knows how to set.
  }

  isEnded(): boolean {
    return this.ended
  }

  close(): void {
    if (this.ended) return
    this.closedByUs = true
    this.child?.kill()
    this.finish()
  }

  private finish(error?: string): void {
    if (this.ended) return
    this.ended = true
    const reason = this.closedByUs ? undefined : error
    for (const waiter of this.pending.values()) waiter.reject(new Error(reason ?? `${LABEL} stopped.`))
    this.pending.clear()
    for (const held of this.held.values()) this.options.onPromptResolved(held.prompt, false)
    this.held.clear()
    this.options.onEvent({ t: 'process', state: 'exited', at: Date.now(), ...(reason ? { error: reason } : {}) })
    this.options.onExit(reason)
  }
}
