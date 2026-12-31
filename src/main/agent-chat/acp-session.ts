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
import { vibeAccount, vibePlanUsage } from './vibe-account'
import { spawnJsonl, withContext, type AgentChatSession, type AgentSessionOptions, type JsonlChild } from './session'
import {
  acpAgentMode,
  acpAutoAllows,
  acpAutoTrustDecision,
  acpDevtoolMode,
  acpEffectiveMode,
  acpCommands,
  acpConfigOption,
  acpContentText,
  acpContextBlock,
  acpFlavor,
  acpIsContextBlock,
  acpEffort,
  acpModeIds,
  acpModels,
  acpPermissionPrompt,
  acpPickOption,
  acpPlanInput,
  acpQuestionAnswer,
  acpQuestionPrompt,
  acpTrustDecision,
  acpTrustPrompt,
  acpToolRow,
  acpUsage,
  vibeChatArgs,
  type AcpQuestionField,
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
/** Vibe's error codes (`vibe/acp/exceptions.py`): the tab's id names no session; another Vibe process has it open. */
const VIBE_SESSION_NOT_FOUND = -32002
const VIBE_SESSION_OPEN_ELSEWHERE = -31011
const ACP_AUTH_REQUIRED = -32000
const JSONRPC_CANCELLED = -32800
/** Turns closer together than this share one read of the plan. */
const PLAN_READ_MS = 60_000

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

/** How the CLI starts its ACP server. `vibe-acp` is one, and takes no arguments. */
export function acpLaunchArgs(flavor: AcpFlavor, extraArgs: string[]): string[] {
  if (flavor === 'vibe') return []
  return flavor === 'agy' ? ['acp', ...acpExtraArgs(extraArgs)] : ['--acp', ...acpExtraArgs(extraArgs)]
}

/** An MCP server for `session/new`: ACP's HTTP shape (headers as name/value pairs). */
export interface AcpMcpServer {
  name: string
  url: string
  headers: Record<string, string>
}

export interface AcpSessionOptions extends AgentSessionOptions {
  /** Whose chat it is; Gemini (Gemini CLI or Antigravity, by the executable) when absent. */
  agent?: 'gemini' | 'vibe'
  /** Vibe: trust a folder that only brings AGENTS.md without asking. */
  autoTrust?: boolean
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
  /** The agent's request to answer; null for a card DevTool itself put up (folder trust). */
  rpcId: number | string | null
  prompt: ChatPrompt
  options: unknown
  /** `elicitation/create`: the form's fields, by the question they ask. */
  fields?: AcpQuestionField[]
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
 *
 * Mistral Vibe speaks it too, through `vibe-acp`. It applies its approval policy
 * itself, asks questions as ACP forms, has thinking levels, and reads a project's
 * AGENTS.md and `.vibe/` only once the user trusts the folder.
 */
export class AcpChatSession implements AgentChatSession {
  private child: JsonlChild | null = null
  private readonly flavor: AcpFlavor
  private readonly agent: 'gemini' | 'vibe'
  private readonly label: string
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
  /** Undefined: whatever the agent's own settings pick (Vibe), until it says. */
  private mode: string | undefined
  private effort: string | undefined
  /** What the session started on, for "back to the default" (Vibe). */
  private defaults: { model?: string; effort?: string } = {}
  private model: string | undefined
  private ended = false
  /** The picked mode has been set: what the agent reports from now on is the truth. */
  private settled = false
  /** Vibe's trust card is open: the first message waits, since Vibe reads the project's files when a turn starts. */
  private trustGate: Promise<void> | null = null
  private openTrustGate: () => void = () => {}
  /** Stop was pressed while a message waited at the gate: it isn't sent. */
  private dropWaiting = false
  private planReadAt = 0
  private shownMode: string | undefined
  private closedByUs = false

  constructor(private readonly options: AcpSessionOptions) {
    this.agent = options.agent ?? 'gemini'
    this.label = CHAT_AGENT_FEATURES[this.agent].label
    this.flavor = this.agent === 'vibe' ? 'vibe' : acpFlavor(options.executable)
    this.mode = options.permissionMode || (this.agent === 'vibe' ? undefined : DEFAULT_GEMINI_MODE)
    this.effort = options.effort
    this.model = options.model
  }

  async start(): Promise<void> {
    const o = this.options
    o.onEvent({ t: 'process', state: 'starting' })
    o.onEvent({ t: 'meta', info: { agent: this.agent, ...(this.mode ? { permissionMode: this.mode } : {}), modelPicked: Boolean(this.model), ...(this.model ? { model: this.model } : {}), ...(this.effort ? { effort: this.effort } : {}) } })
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
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(this.flavor === 'vibe' ? { elicitation: { form: {} } } : {}) },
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
    if (!sessionId) throw new Error(`${this.label} started no session`)
    this.sessionId = sessionId
    if (!loaded && this.options.instructions && !this.systemPromptHook()) this.noteForFirstPrompt = this.options.instructions
    if (sessionId !== o.sessionId) {
      o.onSessionId?.(sessionId)
      this.hook({ hook_event_name: 'SessionStart', session_id: sessionId })
    }

    if (this.flavor === 'vibe') {
      await this.openVibe(result, loaded)
      return
    }
    this.modeIds = acpModeIds(result)
    const { models, current } = acpModels(result)
    if (!obj(result?.models)) this.modelConfigId = str(acpConfigOption(result?.configOptions, 'model')?.id) ?? null
    o.onEvent({ t: 'process', state: 'running' })
    o.onEvent({ t: 'meta', info: { agent: this.agent, sessionId, cwd: o.cwd, applied: { model: current, effort: null } } })
    if (models.length > 0) o.onEvent({ t: 'meta', models })
    if (this.model && this.model !== current) await this.applyModel(this.model)
    await this.applyMode()
  }

  /** Vibe's session is there: show its settings, put the tab's (else the project's args') on top, ask about trust. */
  private async openVibe(result: Json | undefined, loaded: boolean): Promise<void> {
    const o = this.options
    this.modeIds = acpModeIds(result)
    this.modelConfigId = 'model'
    this.defaults = { model: str(acpConfigOption(result?.configOptions, 'model')?.currentValue), effort: acpEffort(result?.configOptions).current }
    o.onEvent({ t: 'process', state: 'running' })
    o.onEvent({ t: 'meta', info: { agent: this.agent, sessionId: this.sessionId ?? undefined, cwd: o.cwd } })
    // A reloaded session keeps what it ran on, unless the tab picked something since.
    const args = loaded ? {} : vibeChatArgs(o.extraArgs ?? [])
    this.mode = this.mode ?? args.mode
    const picked = this.mode !== undefined
    this.showVibeOptions(result?.configOptions)

    if (args.agent) await this.trySetting('agent', () => this.setOption('agent', args.agent!))
    const model = this.model ?? args.model
    if (model && model !== this.defaults.model) await this.trySetting('model', () => this.setOption('model', model))
    const effort = this.effort ?? args.effort
    if (effort) await this.trySetting('thinking level', () => this.setOption('thinking', effort))
    if (picked) await this.applyMode()
    this.settled = true

    const trust = await this.autoTrust(result?._meta) ? null : acpTrustPrompt(result?._meta)
    if (trust) {
      this.trustGate = new Promise((resolve) => { this.openTrustGate = resolve })
      this.hold({ rpcId: null, prompt: trust, options: null })
    }
    void this.readPlan()
  }

  /** True when DevTool settled the folder's trust itself; false leaves it to the card. */
  private async autoTrust(meta: unknown): Promise<boolean> {
    const decision = this.options.autoTrust ? acpAutoTrustDecision(meta) : null
    if (!decision) return false
    try {
      await this.request('_trust/decision', { sessionId: this.sessionId, decision })
    } catch (err) {
      this.options.log(`acpChat autoTrust error=${err instanceof Error ? err.message : String(err)}`)
      return false
    }
    this.options.onEvent({ t: 'notice', text: `DevTool trusted this ${decision === 'trust_repo' ? 'repository' : 'folder'} for Vibe, so it reads AGENTS.md (Settings › AI Tools).`, tone: 'muted' })
    return true
  }

  /** Vibe's login and plan, for the status bar: at the start, then after a turn at most once a minute. */
  private async readPlan(): Promise<void> {
    if (this.flavor !== 'vibe' || !this.sessionId || this.ended || Date.now() - this.planReadAt < PLAN_READ_MS) return
    this.planReadAt = Date.now()
    const params = { sessionId: this.sessionId }
    try {
      const [identity, plan] = await Promise.all([this.request('_identity/read', params), this.request('_account/read', params)])
      const account = vibeAccount(identity, plan)
      if (account) this.options.onEvent({ t: 'meta', info: { account }, usage: vibePlanUsage(plan) })
    } catch (err) {
      this.options.log(`acpChat plan error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Vibe's config options (`session/new`, `config_option_update`, a change's answer): what it really runs on now. */
  private showVibeOptions(options: unknown): void {
    if (!Array.isArray(options)) return
    const o = this.options
    const { models, current } = acpModels({ configOptions: options })
    const { current: effort } = acpEffort(options)
    o.onEvent({ t: 'meta', info: { applied: { model: current, effort: effort ?? null } } })
    if (models.length > 0) o.onEvent({ t: 'meta', models })
    const mode = str(acpConfigOption(options, 'mode')?.currentValue)
    // Before the picked mode is set, the session's own one would show for a moment.
    if (mode && (!this.mode || this.settled)) this.showMode(mode)
  }

  private showMode(mode: string): void {
    if (mode === this.mode && this.shownMode === mode) return
    this.shownMode = mode
    this.mode = mode
    this.options.onEvent({ t: 'meta', info: { permissionMode: mode } })
  }

  private async setOption(configId: string, value: string): Promise<void> {
    const result = obj(await this.request('session/set_config_option', { sessionId: this.sessionId, configId, value }))
    if (this.flavor === 'vibe') this.showVibeOptions(result?.configOptions)
  }

  /** A setting Vibe turns down (a model it doesn't offer) leaves the session on its own, and says so. */
  private async trySetting(what: string, set: () => Promise<void>): Promise<void> {
    try {
      await set()
    } catch (err) {
      this.options.onEvent({ t: 'notice', text: `Couldn't set ${this.label}'s ${what}: ${err instanceof Error ? err.message : String(err)}`, tone: 'warning' })
    }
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
      if (this.flavor === 'vibe') {
        const code = (err as { code?: number }).code
        // Its conversation is intact there: a new session would lose the tab's hold on it.
        if (code === VIBE_SESSION_OPEN_ELSEWHERE || this.ended) throw err
        if (code !== VIBE_SESSION_NOT_FOUND) {
          o.onEvent({ t: 'notice', text: `Vibe couldn't reopen this chat, so it starts a new one and no longer knows what was said before. ${err instanceof Error ? err.message : String(err)} (vibe --resume ${sessionId})`, tone: 'warning' })
        }
      }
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
    if (this.flavor === 'vibe') this.options.onEvent({ t: 'notice', text: 'Vibe needs you to sign in to Mistral. Finish in the browser window it opened, or run `vibe --setup` in a terminal.', tone: 'muted' })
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
      if (e.code !== ACP_AUTH_REQUIRED && (this.flavor === 'vibe' || !/auth/i.test(e.message))) throw err
      await this.authenticate()
      return call()
    }
  }

  // --- JSON-RPC --------------------------------------------------------------

  private request(method: string, params: unknown): Promise<unknown> {
    const child = this.child
    if (!child || this.ended) return Promise.reject(new Error(`${this.label} is not running.`))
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
        const err = new Error([str(error.message) ?? `${this.label} request failed`, detail].filter(Boolean).join(': ')) as Error & { code?: number }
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
      else if (method === '$/cancel_request') this.withdraw(obj(m.params)?.requestId)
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
        if (!this.replay || acpIsContextBlock(u.content)) return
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
        if (this.flavor === 'vibe') {
          const id = str(u.currentModeId)
          if (id && this.settled) this.showMode(id)
          return
        }
        const mode = acpDevtoolMode(str(u.currentModeId))
        // YOLO stays YOLO while the agent sits in its own ask-first mode (DevTool answers for it).
        if (mode && mode !== this.mode && !(this.mode === 'yolo' && mode === 'default')) {
          this.mode = mode
          o.onEvent({ t: 'meta', info: { permissionMode: mode } })
        }
        return
      }
      case 'config_option_update':
        if (this.flavor === 'vibe') this.showVibeOptions(u.configOptions)
        return
      case 'usage_update':
        o.onEvent({ t: 'meta', usage: acpUsage(u) })
        return
      default:
    }
  }

  // --- Agent requests ----------------------------------------------------------

  private onAgentRequest(id: number | string, method: string, p: Json): void {
    if (method === 'elicitation/create' && this.flavor === 'vibe') {
      const question = acpQuestionPrompt(`acp-${id}`, p)
      if (question) {
        this.hold({ rpcId: id, prompt: question.prompt, options: null, fields: question.fields })
        return
      }
    }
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
    if (this.flavor !== 'vibe' && acpAutoAllows(this.mode ?? DEFAULT_GEMINI_MODE, kind)) {
      const optionId = acpPickOption(p.options, true, false)
      if (optionId) {
        this.reply(id, { outcome: { outcome: 'selected', optionId } })
        return
      }
    }
    const promptId = `acp-${id}`
    const prompt = acpPermissionPrompt(promptId, merged.call, merged.row, this.flavor === 'vibe' ? p.options : undefined)
    this.hold({ rpcId: id, prompt, options: p.options })
  }

  private hold(held: HeldRequest): void {
    const { prompt } = held
    this.held.set(prompt.id, held)
    this.options.onEvent({ t: 'prompt', prompt })
    if (prompt.kind === 'question') this.hook({ hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: `${this.label} has a question` })
    else this.hook({ hook_event_name: 'PermissionRequest', tool_name: prompt.toolName, tool_input: prompt.input, tool_use_id: prompt.toolUseId })
  }

  /** The agent no longer needs an answer (it was given elsewhere, or timed out). */
  private withdraw(requestId: unknown): void {
    for (const [promptId, held] of this.held) {
      if (held.rpcId === null || held.rpcId !== requestId) continue
      this.held.delete(promptId)
      this.child?.write({ jsonrpc: '2.0', id: held.rpcId, error: { code: JSONRPC_CANCELLED, message: 'Request cancelled' } })
      this.options.onEvent({ t: 'prompt-done', id: promptId, allowed: false })
      this.options.onPromptResolved(held.prompt, false)
    }
  }

  respond(promptId: string, response: ChatPromptResponse): boolean {
    const held = this.held.get(promptId)
    if (!held) return false
    this.held.delete(promptId)
    const allowed = response.behavior === 'allow'
    const answers = obj(response.behavior === 'allow' ? response.updatedInput?.answers : undefined)
    if (held.rpcId === null) {
      void this.decideTrust(acpTrustDecision(answers))
    } else if (held.fields) {
      const content = acpQuestionAnswer(held.fields, answers)
      this.reply(held.rpcId, allowed && content ? { action: 'accept', content } : { action: 'decline' })
    } else {
      const optionId = acpPickOption(held.options, allowed, response.behavior === 'allow' && response.always === true)
      this.reply(held.rpcId, optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
    }
    this.options.onEvent({ t: 'prompt-done', id: promptId, allowed })
    this.options.onPromptResolved(held.prompt, allowed)
    return true
  }

  /** Skipping the card decides nothing: Vibe goes on without the project's files, and it asks again next time. */
  private async decideTrust(decision: string | null): Promise<void> {
    if (decision) await this.trySetting('folder trust', async () => { await this.request('_trust/decision', { sessionId: this.sessionId, decision }) })
    this.trustGate = null
    this.openTrustGate()
  }

  /** Withdraw the open cards (the turn was cancelled). The trust card is about the folder, not a turn. */
  private cancelHeld(): void {
    for (const [promptId, held] of this.held) {
      if (held.rpcId === null) continue
      this.reply(held.rpcId, held.fields ? { action: 'cancel' } : { outcome: { outcome: 'cancelled' } })
      this.held.delete(promptId)
      this.options.onEvent({ t: 'prompt-done', id: promptId, allowed: false })
      this.options.onPromptResolved(held.prompt, false)
    }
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
      if (!this.sessionId) throw new Error(`${this.label} has no session.`)
      if (this.trustGate) {
        await this.trustGate
        if (this.ended) return
        if (this.dropWaiting) {
          this.dropWaiting = false
          o.onEvent({ t: 'delivered', uuid: next.uuid })
          o.onEvent({ t: 'turn', state: 'end', interrupted: true, at: Date.now() })
          this.hook({ hook_event_name: 'Stop', session_id: this.sessionId })
          return
        }
      }
      const blocks = next.blocks
      if (this.noteForFirstPrompt) {
        // As a resource Vibe keeps it apart from what the user said (the title, a reload).
        blocks.unshift(this.flavor === 'vibe' ? acpContextBlock(this.noteForFirstPrompt) : { type: 'text', text: this.noteForFirstPrompt })
        this.noteForFirstPrompt = null
      }
      this.hook({ hook_event_name: 'UserPromptSubmit', session_id: this.sessionId })
      o.onEvent({ t: 'turn', state: 'start', at: Date.now() })
      o.onEvent({ t: 'delivered', uuid: next.uuid })
      const result = obj(await this.request('session/prompt', { sessionId: this.sessionId, prompt: blocks }))
      this.flushBlock()
      const stop = str(result?.stopReason)
      const refused = stop === 'refusal'
      o.onEvent({ t: 'turn', state: 'end', interrupted: stop === 'cancelled', ...(refused ? { error: `${this.label} refused to continue.` } : {}), at: Date.now() })
      this.hook({ hook_event_name: refused ? 'StopFailure' : 'Stop', session_id: this.sessionId, ...(refused ? { error: 'refusal', error_message: `${this.label} refused to continue.` } : {}), ...(this.turnReply ? { last_assistant_message: this.turnReply } : {}) })
    } catch (err) {
      this.flushBlock()
      if (this.ended) return
      const message = err instanceof Error ? err.message : String(err)
      o.onEvent({ t: 'notice', text: `${this.label}: ${message}`, tone: 'error' })
      o.onEvent({ t: 'turn', state: 'end', error: message, at: Date.now() })
      this.hook({ hook_event_name: 'StopFailure', session_id: this.sessionId, error: 'unknown', error_message: message })
    } finally {
      this.turnActive = false
      this.cancelHeld()
      void this.readPlan()
    }
    if (this.queue.length > 0) void this.drain()
  }

  async interrupt(): Promise<void> {
    this.options.onEvent({ t: 'interrupting' })
    this.queue.length = 0
    if (!this.sessionId || !this.turnActive) return
    if (this.trustGate) {
      this.dropWaiting = true
      this.respond('acp-trust', { behavior: 'deny' })
      return
    }
    this.notify('session/cancel', { sessionId: this.sessionId })
    this.cancelHeld()
  }

  askSideQuestion(): Promise<ChatSideAnswer> {
    return Promise.reject(new Error(`${this.label} has no side questions.`))
  }

  async stopTask(): Promise<boolean> {
    return false
  }

  async backgroundTask(): Promise<boolean> {
    return false
  }

  private async applyModel(model: string): Promise<void> {
    if (!this.sessionId) return
    if (this.modelConfigId) await this.setOption(this.modelConfigId, model)
    else await this.request('session/set_model', { sessionId: this.sessionId, modelId: model })
  }

  async setModel(model: string | undefined): Promise<void> {
    // ACP has no "back to the default": picking Default keeps the current model (Vibe: goes back to the one it started on).
    const wanted = model ?? this.defaults.model
    if (wanted) {
      try {
        await this.ready
        await this.applyModel(wanted)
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
    if (!this.sessionId || !this.mode) return
    if (this.flavor === 'vibe') {
      // `vibe-acp` answers a mode it doesn't know with success and keeps the one it has, so only a listed one is asked for.
      const wanted = this.mode
      const modeId = this.modeIds.includes(wanted) ? wanted : 'ask'
      if (modeId !== wanted) this.options.onEvent({ t: 'notice', text: `Vibe has no ${wanted} policy here, so it asks first.`, tone: 'warning' })
      await this.request('session/set_mode', { sessionId: this.sessionId, modeId })
      this.settled = true
      this.showMode(modeId)
      return
    }
    const modeId = acpAgentMode(this.mode, this.modeIds)
    const applied = modeId
      ? await this.request('session/set_mode', { sessionId: this.sessionId, modeId }).then(() => modeId, (err) => {
        this.options.log(`acpChat set_mode error=${String(err)}`)
        this.options.onEvent({ t: 'notice', text: `${this.label} didn't switch to ${modeId} mode: ${err instanceof Error ? err.message : String(err)}`, tone: 'warning' })
        return undefined
      })
      : undefined
    // A mode the agent lacks (or refused) runs as Ask: say so, rather than show (and delegate) a looser one.
    const effective = acpEffectiveMode(this.mode, applied)
    if (effective !== this.mode) {
      this.options.onEvent({ t: 'notice', text: `${this.label} has no ${this.mode} mode here, so it asks first.`, tone: 'warning' })
      this.mode = effective
      this.options.onEvent({ t: 'meta', info: { permissionMode: effective } })
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    if (this.flavor === 'vibe') {
      const before = this.shownMode
      try {
        await this.ready
        if (!mode || this.ended) return
        this.mode = mode
        await this.applyMode()
      } catch (err) {
        this.mode = before
        this.options.onEvent({ t: 'notice', text: `Couldn't switch Vibe's approval policy: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
        this.options.onEvent({ t: 'meta', info: { permissionMode: before } })
      }
      return
    }
    this.mode = mode
    this.options.onEvent({ t: 'meta', info: { permissionMode: mode } })
    await this.applyMode()
  }

  /** Vibe's thinking level; Default goes back to the one the session started on. Gemini's agents have none to set. */
  async setEffort(effort: string | undefined): Promise<void> {
    if (this.flavor !== 'vibe') return
    try {
      await this.ready
      const wanted = effort ?? this.defaults.effort
      if (wanted) await this.setOption('thinking', wanted)
    } catch (err) {
      this.options.onEvent({ t: 'notice', text: `Couldn't change the thinking level: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
      return
    }
    this.effort = effort
    this.options.onEvent({ t: 'meta', info: { effort } })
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
    for (const waiter of this.pending.values()) waiter.reject(new Error(reason ?? `${this.label} stopped.`))
    this.pending.clear()
    for (const held of this.held.values()) this.options.onPromptResolved(held.prompt, false)
    this.held.clear()
    this.openTrustGate()
    this.options.onEvent({ t: 'process', state: 'exited', at: Date.now(), ...(reason ? { error: reason } : {}) })
    this.options.onExit(reason)
  }
}
