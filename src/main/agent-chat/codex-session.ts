import { randomUUID } from 'crypto'
import { CodexSessionManager } from '../codex-session-manager'
import {
  CHAT_AGENT_FEATURES,
  codexModePolicy,
  codexModeReviewer,
  DEFAULT_CODEX_MODE,
  type ChatAccount,
  type ChatImage,
  type ChatItem,
  type ChatPrompt,
  type ChatPromptResponse,
  type ChatSideAnswer,
  type ChatTask,
  type ChatToolItem
} from '../../shared/claude-chat'
import {
  codexGoal,
  codexImportItems,
  codexImportOutcome,
  codexSkills,
  goalNotice,
  importSummary,
  mentionedSkills,
  GOAL_STATUS_LABEL,
  type ChatGoal,
  type CodexChatOp,
  type CodexChatOpResult,
  type CodexCommand,
  type CodexImportOutcome,
  type CodexSkill
} from '../../shared/codex-commands'
import {
  applyExtrasChange,
  codexDefaultEdits,
  codexEffectivePermissions,
  codexPermissionDefaults,
  codexPermissionParams,
  codexProfiles,
  normalizeReviewer,
  type CodexEffectivePermissions,
  type CodexPermissionDefaults,
  type CodexPermissionExtras,
  type CodexPermissions,
  type CodexPermissionsChange
} from '../../shared/codex-permissions'
import { CodexWork, type CodexWorkUpdate } from './codex-tasks'
import { CodexPlugins } from './codex-plugins'
import { spawnJsonl, withContext, type AgentChatSession, type AgentSessionOptions, type JsonlChild } from './session'
import {
  autoReviewNotice,
  codexContextUsage,
  codexDefaultModel,
  codexErrorCode,
  codexErrorText,
  codexHistoryRows,
  codexItemRows,
  codexModels,
  unwrapShellCommand
} from './codex-translate'
import { codexLimitsUpdate, codexLoginStart, readCodexAccount, readCodexUsageReport } from './codex-account'
import { LOGIN_TIMEOUT_MS, type LoginRun } from '../claude-chat/auth'

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Only `-c key=value` config overrides from the project's Codex args reach
 * `app-server`: the TUI's other flags (`--search`, `-a`, a prompt) mean nothing to it.
 */
export function codexConfigArgs(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if ((arg === '-c' || arg === '--config') && args[i + 1] !== undefined) {
      out.push('-c', args[i + 1])
      i++
    } else if (arg.startsWith('--config=')) {
      out.push('-c', arg.slice('--config='.length))
    }
  }
  return out
}

/** How often background terminals are listed while some run. */
const TERMINAL_POLL_MS = 5000

type OneShotOptions = Parameters<typeof spawnJsonl>[0] & Pick<AgentSessionOptions, 'extraArgs'>

/** Read saved turns without resuming the thread or starting a replacement. */
export async function readCodexTranscript(options: OneShotOptions, threadId: string): Promise<ChatItem[]> {
  const result = await codexOneShot(options, 'thread/read', { threadId, includeTurns: true }, 15_000)
  return codexHistoryRows(obj(obj(result)?.thread)?.turns)
}

/** One request to a fresh `codex app-server`, which then exits. */
export async function codexOneShot(options: OneShotOptions, method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
  let nextId = 1
  const pending = new Map<number, Pending>()
  let failed: string | undefined
  let exited!: () => void
  const exit = new Promise<void>((resolve) => { exited = resolve })
  const child = spawnJsonl(options, ['app-server', ...codexConfigArgs(options.extraArgs ?? [])], {
    onRecord: (record) => {
      const m = obj(record)
      if (!m || m.method !== undefined || typeof m.id !== 'number') return
      const waiter = pending.get(m.id)
      if (!waiter) return
      pending.delete(m.id)
      const error = obj(m.error)
      if (error) waiter.reject(new Error(str(error.message) ?? 'Codex request failed'))
      else waiter.resolve(m.result)
    },
    onExit: (error) => {
      failed = error ?? 'Codex stopped.'
      for (const waiter of pending.values()) waiter.reject(new Error(failed))
      pending.clear()
      exited()
    }
  })
  const request = (m: string, p: unknown): Promise<unknown> => {
    if (failed) return Promise.reject(new Error(failed))
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      child.write({ jsonrpc: '2.0', id, method: m, params: p })
    })
  }
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      (async () => {
        await request('initialize', { clientInfo: { name: 'devtool', title: 'DevTool', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } })
        child.write({ jsonrpc: '2.0', method: 'initialized' })
        return request(method, params)
      })(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Codex took too long to answer ${method}.`)), timeoutMs) })
    ])
  } finally {
    clearTimeout(timer)
    child.kill()
    // Until it has exited it still holds the threads it touched.
    await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 5000))])
  }
}

interface HeldRequest {
  rpcId: number | string
  prompt: ChatPrompt
  /** What the request was: decides the reply's shape. */
  type: 'command' | 'file' | 'legacy' | 'question'
  /** Question ids by question text (the card answers by text). */
  questionIds?: Record<string, string>
}

interface Pending {
  resolve: (result: unknown) => void
  reject: (err: Error) => void
}

/**
 * Codex as a chat: one long-lived `codex app-server` per tab, driven over its
 * JSON-RPC stdio protocol. A thread is the conversation (the tab's `sessionId`
 * is its id, the same id the terminal tab resumes), a turn is one exchange, and
 * every item Codex reports becomes a row through `codexItemRows`. Approvals are
 * server requests held open until a window answers them, like Claude's
 * `canUseTool`.
 */
export class CodexChatSession implements AgentChatSession {
  private child: JsonlChild | null = null
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly held = new Map<string, HeldRequest>()
  private threadId: string | null = null
  private ready: Promise<void> | null = null
  private activeTurn: string | null = null
  /** A turn was asked for and hasn't reported `turn/started` yet. */
  private turnStarting = false
  /** Command output so far, by item id (deltas arrive before the item completes). */
  private readonly output = new Map<string, string>()
  /** Rows by item id, so approvals can show what they are about. */
  private readonly rows = new Map<string, ChatToolItem>()
  /** The turn's last reply text and last error, for the Stop/StopFailure hook. */
  private turnReply: string | undefined
  private turnError: string | undefined
  private model: string | undefined
  private effort: string | undefined
  /** Asked for by DevTool (Fast); undefined leaves Codex's config. */
  private serviceTier: string | undefined
  private mode: string
  /** Who answers approvals (`approvalsReviewer`), as Codex last reported it. */
  private reviewer: string | undefined
  private goal: ChatGoal | null = null
  /** `skills/list`, until `skills/changed` says it is stale. */
  private skills: CodexSkill[] | null = null
  /** The last `externalAgentConfig/detect` items, which `/import` picks from by index. */
  private importCandidates: unknown[] = []
  /** Imports finished, and imports waited on, by import id (either can come first). */
  private readonly importsDone = new Map<string, CodexImportOutcome>()
  private readonly importWaiters = new Map<string, (outcome: CodexImportOutcome) => void>()
  /** The running turn's last reply row: where a fork can cut once the turn is over. */
  private lastReply: ChatItem | undefined
  /** The running turn's review findings, which Codex repeats as an agent message. */
  private reviewText: string | undefined
  private ended = false
  private closedByUs = false
  /** A `/login` waiting on `account/login/completed`. */
  private loginWaiter: ((params: Json | null) => void) | null = null
  /** Sub-agents and background terminals: the task panel's rows. */
  private readonly work = new CodexWork(() => this.threadId)
  private terminalTimer: ReturnType<typeof setTimeout> | null = null
  private reportedAgents = '[]'
  /** `/permissions` beyond the mode: reviewer, network, extra folders, profile. */
  private extras: CodexPermissionExtras = { networkAccess: false, writableRoots: [] }
  private permissionDefaults: CodexPermissionDefaults | null = null
  private effective: CodexEffectivePermissions | undefined
  private pluginManager: CodexPlugins | null = null

  constructor(private readonly options: AgentSessionOptions & { tabId?: string; onSessionId?: (id: string) => void }) {
    this.model = options.model
    this.effort = options.effort
    this.serviceTier = options.serviceTier
    this.mode = options.permissionMode || DEFAULT_CODEX_MODE
    this.extras.reviewer = codexModeReviewer(this.mode) ?? (options.autoReview ? 'auto_review' : 'user')
  }

  async start(): Promise<void> {
    const o = this.options
    o.onEvent({ t: 'process', state: 'starting' })
    o.onEvent({ t: 'meta', info: { agent: 'codex', permissionMode: this.mode, modelPicked: Boolean(this.model), ...(this.model ? { model: this.model } : {}), ...(this.effort ? { effort: this.effort } : {}), ...(this.serviceTier ? { serviceTier: this.serviceTier } : {}) } })
    this.child = spawnJsonl(o, ['app-server', ...codexConfigArgs(o.extraArgs ?? [])], {
      onRecord: (record) => this.onRecord(record),
      onExit: (error) => this.finish(error)
    })
    this.ready = this.open()
    try {
      await this.ready
    } catch (err) {
      // The manager reports a failed start; the dying process must not report it again.
      this.options.log(`codexChat start error=${err instanceof Error ? err.message : String(err)}`)
      this.ended = true
      this.child?.kill()
      throw err
    }
  }

  private async open(): Promise<void> {
    const o = this.options
    await this.request('initialize', {
      clientInfo: { name: 'devtool', title: 'DevTool', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false }
    })
    this.notify('initialized')
    await this.loadPermissionDefaults()
    const policy = codexModePolicy(this.mode)
    const settings = {
      cwd: o.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
      ...(this.model ? { model: this.model } : {}),
      ...(this.serviceTier ? { serviceTier: this.serviceTier } : {}),
      approvalsReviewer: this.extras.reviewer
    }
    const openThread = async (method: string, params: Json): Promise<Json | undefined> => {
      try {
        return obj(await this.request(method, params))
      } catch (err) {
        if (params.approvalsReviewer !== 'auto_review' || !/reviewer|auto.review/i.test(String(err))) throw err
        this.notice('Auto-review is unavailable. Codex will ask you for approval.', 'warning')
        settings.approvalsReviewer = 'user'
        return obj(await this.request(method, { ...params, approvalsReviewer: 'user' }))
      }
    }
    let result: Json | undefined
    let resumed = false
    if (o.sessionId) {
      try {
        result = await openThread('thread/resume', { threadId: o.sessionId, ...settings })
        resumed = true
      } catch (err) {
        // Older phone-only tabs kept their random UUID even after Codex assigned
        // a real thread. Only recover a missing placeholder, never a transient failure.
        if (!/no rollout found|thread not found/i.test(String(err))) throw err
        if (o.tabId && /^[a-f0-9]{8}-[a-f0-9]{4}-4/i.test(o.sessionId)) {
          const recovered = await new CodexSessionManager(o.env.CODEX_HOME).findChatThread(o.cwd, o.tabId)
          if (recovered) {
            result = await openThread('thread/resume', { threadId: recovered, ...settings })
            if (!result) throw err
            resumed = true
            o.log(`codexChat recovered tab=${o.tabId} thread=${recovered}`)
          }
        }
      }
    }
    if (!result) result = await openThread('thread/start', settings)
    const thread = obj(result?.thread)
    const threadId = str(thread?.id)
    if (!threadId) throw new Error('Codex started no thread')
    this.threadId = threadId
    this.effective = codexEffectivePermissions(result)
    if (threadId !== o.sessionId) {
      o.onSessionId?.(threadId)
      try { o.onHook({ hook_event_name: 'SessionStart', session_id: threadId }) } catch { /* status is best-effort */ }
    }
    if (resumed) {
      const rows = codexHistoryRows(thread?.turns)
      if (rows.length > 0) o.onEvent({ t: 'restore', items: rows })
    }
    this.syncReviewer(normalizeReviewer(result?.approvalsReviewer) ?? settings.approvalsReviewer ?? 'user')
    o.onEvent({ t: 'process', state: 'running' })
    o.onEvent({
      t: 'meta',
      info: {
        agent: 'codex',
        sessionId: threadId,
        cwd: str(result?.cwd) ?? o.cwd,
        // Codex's config may ask for a tier of its own (Fast shows as on).
        ...(!this.serviceTier && str(result?.serviceTier) ? { serviceTier: str(result?.serviceTier) } : {}),
        applied: { model: str(result?.model), effort: str(result?.reasoningEffort) ?? null }
      }
    })
    void this.loadModels()
    void this.loadAccount()
    if (resumed) void this.loadGoal()
  }

  /** The ChatGPT login and its windows (the status bar's Codex chip); again whenever the login changes. */
  private async loadAccount(): Promise<void> {
    try {
      await this.refreshAccount()
    } catch (err) {
      this.options.log(`codexChat account error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Read the login and its windows now, report them as `meta`, and return the login (null: none). */
  async refreshAccount(): Promise<ChatAccount | null> {
    const { account, usage } = await readCodexAccount((method, params) => this.request(method, params))
    this.options.onEvent({ t: 'meta', info: { account: account ?? undefined }, ...(Object.keys(usage).length > 0 ? { usage } : {}) })
    return account
  }

  private async loadModels(): Promise<void> {
    try {
      const result = obj(await this.request('model/list', {}))
      const models = codexModels(result?.data)
      const fallback = codexDefaultModel(result?.data)
      this.options.onEvent({ t: 'meta', models })
      if (fallback.model) this.options.onEvent({ t: 'meta', info: { applied: { model: fallback.model, effort: fallback.effort ?? null } } })
    } catch {
      // The picker falls back to free text.
    }
  }

  private async loadGoal(): Promise<void> {
    try {
      const result = obj(await this.request('thread/goal/get', { threadId: this.threadId }))
      this.setGoal(codexGoal(result?.goal) ?? null)
    } catch {
      // No goal to show.
    }
  }

  private setGoal(goal: ChatGoal | null): void {
    const before = this.goal
    this.goal = goal
    this.options.onEvent({ t: 'meta', info: { goal } })
    // A goal that stops on its own says so in the timeline (the phone shows no banner).
    if (goal && before && before.objective === goal.objective && before.status !== goal.status && goal.status !== 'active' && goal.status !== 'paused') {
      this.options.onEvent({ t: 'notice', text: `Goal ${GOAL_STATUS_LABEL[goal.status].toLowerCase()}: ${goal.objective}`, tone: goal.status === 'complete' ? 'muted' : 'warning' })
    }
  }

  // --- JSON-RPC --------------------------------------------------------------

  private request(method: string, params: unknown): Promise<unknown> {
    const child = this.child
    if (!child || this.ended) return Promise.reject(new Error('Codex is not running.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      child.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  private notify(method: string, params?: unknown): void {
    this.child?.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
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
      if (error) waiter.reject(new Error(str(error.message) ?? 'Codex request failed'))
      else waiter.resolve(m.result)
      return
    }
    if (!method) return
    try {
      if (id !== undefined) this.onServerRequest(id, method, obj(m.params) ?? {})
      else this.onNotification(method, obj(m.params) ?? {})
    } catch (err) {
      this.options.log(`codexChat handler method=${method} error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // --- Events ----------------------------------------------------------------

  private emitRows(rows: ChatItem[]): void {
    for (const row of rows) {
      if (row.kind === 'tool') this.rows.set(row.id, row)
      this.options.onEvent({ t: 'item', item: row, at: Date.now() })
    }
  }

  private hook(body: Record<string, unknown>): void {
    try { this.options.onHook(body) } catch { /* status is best-effort */ }
  }

  private onNotification(method: string, p: Json): void {
    const o = this.options
    if (p.threadId !== undefined && this.threadId && p.threadId !== this.threadId) {
      // A sub-agent's own thread: it counts on its task and row, not in the timeline.
      this.applyWork(this.work.child(method, p, Date.now()))
      return
    }
    switch (method) {
      case 'thread/started':
        this.applyWork(this.work.child(method, p, Date.now()))
        return
      case 'turn/started': {
        this.activeTurn = str(obj(p.turn)?.id) ?? null
        this.turnStarting = false
        o.onEvent({ t: 'turn', state: 'start', at: Date.now() })
        return
      }
      case 'turn/completed': {
        const turn = obj(p.turn)
        const turnId = str(turn?.id)
        // The turn's last reply is where a fork can cut now.
        if (this.lastReply?.kind === 'text' && turnId) this.emitRows([{ ...this.lastReply, uuid: turnId }])
        this.lastReply = undefined
        this.reviewText = undefined
        this.activeTurn = null
        this.turnStarting = false
        this.output.clear()
        const status = str(turn?.status)
        const turnError = obj(turn?.error)
        const raw = str(turnError?.message)
        const error = raw ? codexErrorText(raw) : this.turnError
        const reply = this.turnReply
        this.turnReply = undefined
        this.turnError = undefined
        o.onEvent({ t: 'turn', state: 'end', interrupted: status === 'interrupted', ...(status === 'failed' ? { error: error ?? 'The turn failed.' } : {}), at: Date.now() })
        // What it left running shows in the task panel.
        this.pollTerminals(300)
        if (status === 'failed') {
          this.hook({ hook_event_name: 'StopFailure', session_id: this.threadId, error: codexErrorCode(turnError?.codexErrorInfo), error_message: error ?? 'The turn failed.', ...(reply ? { last_assistant_message: reply } : {}) })
        } else {
          this.hook({ hook_event_name: 'Stop', session_id: this.threadId, ...(reply ? { last_assistant_message: reply } : {}) })
        }
        return
      }
      case 'item/started':
      case 'item/completed': {
        const item = obj(p.item)
        if (!item) return
        if (item.type === 'userMessage') {
          if (method === 'item/started') o.onEvent({ t: 'delivered', ...(str(item.clientId) ? { uuid: str(item.clientId) } : {}) })
          return
        }
        // An empty message starting is what its deltas will fill.
        if (method === 'item/started' && (item.type === 'agentMessage' || item.type === 'reasoning')) return
        if (item.type === 'exitedReviewMode' && method === 'item/completed') this.reviewText = str(item.review)?.trim()
        else if (item.type === 'agentMessage' && this.reviewText && str(item.text)?.trim() === this.reviewText) return
        const work = this.work.mainItem(item, Date.now())
        if (work) {
          this.applyWork(work)
          return
        }
        // A command still running a while later may be one Codex keeps in the background.
        if (method === 'item/started' && item.type === 'commandExecution') this.pollTerminals(3000)
        const itemId = str(item.id)
        if (method === 'item/completed' && item.type === 'commandExecution' && itemId && !item.aggregatedOutput && this.output.has(itemId)) {
          item.aggregatedOutput = this.output.get(itemId)
        }
        const rows = codexItemRows(item)
        if (method === 'item/completed' && item.type === 'agentMessage') {
          const text = str(item.text)?.trim()
          if (text) this.turnReply = text
          if (rows[0]?.kind === 'text') this.lastReply = rows[0]
        }
        if (method === 'item/completed' && item.type === 'exitedReviewMode' && rows[0]?.kind === 'text') {
          this.turnReply = rows[0].text
          this.lastReply = rows[0]
        }
        this.emitRows(rows)
        for (const row of rows) {
          if (row.kind !== 'tool') continue
          if (method === 'item/started') this.hook({ hook_event_name: 'PreToolUse', tool_name: row.name, tool_input: row.input, tool_use_id: row.id })
          else this.hook({ hook_event_name: row.status === 'error' ? 'PostToolUseFailure' : 'PostToolUse', tool_name: row.name, tool_input: row.input, tool_use_id: row.id })
        }
        if (itemId && method === 'item/completed') this.output.delete(itemId)
        return
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta': {
        const itemId = str(p.itemId)
        const delta = str(p.delta)
        if (itemId && delta) o.onEvent({ t: 'delta', id: itemId, kind: 'text', text: delta, at: Date.now() })
        return
      }
      case 'item/reasoning/summaryTextDelta': {
        const itemId = str(p.itemId)
        const delta = str(p.delta)
        if (itemId && delta) o.onEvent({ t: 'delta', id: itemId, kind: 'thinking', text: delta, at: Date.now() })
        return
      }
      case 'item/reasoning/summaryPartAdded': {
        const itemId = str(p.itemId)
        if (itemId && this.output.has(`r:${itemId}`)) o.onEvent({ t: 'delta', id: itemId, kind: 'thinking', text: '\n\n', at: Date.now() })
        if (itemId) this.output.set(`r:${itemId}`, '')
        return
      }
      case 'item/commandExecution/outputDelta': {
        const itemId = str(p.itemId)
        const delta = str(p.delta)
        if (!itemId || !delta) return
        const text = ((this.output.get(itemId) ?? '') + delta).slice(-20_000)
        this.output.set(itemId, text)
        const row = this.rows.get(itemId)
        if (row) this.emitRows([{ ...row, result: text }])
        return
      }
      case 'thread/tokenUsage/updated':
        o.onEvent({ t: 'meta', usage: codexContextUsage(p.tokenUsage) })
        return
      case 'account/rateLimits/updated': {
        const usage = codexLimitsUpdate(p.rateLimits)
        if (usage) o.onEvent({ t: 'meta', usage })
        return
      }
      case 'account/updated':
        void this.loadAccount()
        return
      case 'account/login/completed':
        this.loginWaiter?.(p)
        return
      case 'error': {
        const raw = str(obj(p.error)?.message)
        if (!raw) return
        const message = codexErrorText(raw)
        if (p.willRetry !== true) this.turnError = message
        o.onEvent({ t: 'notice', text: p.willRetry === true ? `${message} — retrying` : message, tone: p.willRetry === true ? 'warning' : 'error' })
        return
      }
      case 'thread/goal/updated': {
        const goal = codexGoal(p.goal)
        if (goal) this.setGoal(goal)
        return
      }
      case 'thread/goal/cleared':
        this.setGoal(null)
        return
      case 'thread/settings/updated': {
        this.effective = codexEffectivePermissions(p.threadSettings)
        const reviewer = normalizeReviewer(this.effective.reviewer)
        if (reviewer && reviewer !== this.reviewer) this.syncReviewer(reviewer)
        return
      }
      case 'item/autoApprovalReview/completed': {
        const notice = autoReviewNotice(p)
        if (notice) o.onEvent({ t: 'notice', ...notice })
        return
      }
      case 'skills/changed':
        this.skills = null
        return
      case 'externalAgentConfig/import/completed': {
        const importId = str(p.importId)
        if (!importId) return
        const outcome = codexImportOutcome(p.itemTypeResults)
        const waiter = this.importWaiters.get(importId)
        if (waiter) {
          this.importWaiters.delete(importId)
          waiter(outcome)
        } else {
          this.importsDone.set(importId, outcome)
        }
        return
      }
      case 'model/rerouted': {
        const to = str(p.toModel) ?? str(p.model)
        if (to) o.onEvent({ t: 'notice', text: `Codex switched to ${to}`, tone: 'muted' })
        return
      }
      case 'serverRequest/resolved': {
        // Answered or withdrawn on Codex's side (the turn ended): the card goes.
        const requestId = p.requestId as number | string | undefined
        for (const [promptId, held] of this.held) {
          if (held.rpcId !== requestId) continue
          this.held.delete(promptId)
          o.onEvent({ t: 'prompt-done', id: promptId, allowed: false })
          o.onPromptResolved(held.prompt, false)
        }
        return
      }
      default:
        return
    }
  }

  private onServerRequest(id: number | string, method: string, p: Json): void {
    const promptId = `codex-${id}`
    const itemId = str(p.itemId) ?? str(p.callId)
    let held: HeldRequest
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'execCommandApproval': {
        const raw = str(p.command) ?? (Array.isArray(p.command) ? p.command.join(' ') : '')
        held = {
          rpcId: id,
          type: method === 'execCommandApproval' ? 'legacy' : 'command',
          prompt: {
            id: promptId,
            kind: 'permission',
            toolName: 'Bash',
            ...(itemId ? { toolUseId: itemId } : {}),
            input: { command: unwrapShellCommand(raw) },
            ...(str(p.reason) ? { reason: str(p.reason) } : {})
          }
        }
        break
      }
      case 'item/fileChange/requestApproval':
      case 'applyPatchApproval': {
        const row = itemId ? this.rows.get(itemId) : undefined
        held = {
          rpcId: id,
          type: method === 'applyPatchApproval' ? 'legacy' : 'file',
          prompt: {
            id: promptId,
            kind: 'permission',
            toolName: row?.name ?? 'Edit',
            ...(itemId ? { toolUseId: itemId } : {}),
            input: row?.input ?? {},
            ...(str(p.reason) ? { reason: str(p.reason) } : {}),
            ...(str(p.grantRoot) ? { blockedPath: str(p.grantRoot) } : {})
          }
        }
        break
      }
      case 'item/tool/requestUserInput': {
        const questions = Array.isArray(p.questions) ? p.questions.map(obj).filter((q): q is Json => !!q) : []
        const questionIds: Record<string, string> = {}
        for (const q of questions) questionIds[str(q.question) ?? ''] = str(q.id) ?? ''
        held = {
          rpcId: id,
          type: 'question',
          questionIds,
          prompt: {
            id: promptId,
            kind: 'question',
            toolName: 'AskUserQuestion',
            input: {
              questions: questions.map((q) => ({
                question: str(q.question) ?? '',
                header: str(q.header),
                multiSelect: false,
                options: Array.isArray(q.options) ? q.options.map(obj).filter(Boolean).map((option) => ({ label: str(option?.label) ?? '', description: str(option?.description) })) : []
              }))
            }
          }
        }
        break
      }
      default:
        this.child?.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `DevTool does not handle ${method}` } })
        return
    }
    this.held.set(promptId, held)
    this.options.onEvent({ t: 'prompt', prompt: held.prompt })
    if (held.prompt.kind === 'permission') {
      this.hook({ hook_event_name: 'PermissionRequest', tool_name: held.prompt.toolName, tool_input: held.prompt.input, tool_use_id: held.prompt.toolUseId })
    } else {
      this.hook({ hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: 'Codex has a question' })
    }
  }

  // --- AgentChatSession --------------------------------------------------------

  send(text: string, images: ChatImage[] = [], context: string[] = []): string {
    const uuid = randomUUID()
    this.options.onEvent({ t: 'sent', uuid, text, images: images.length, ...(images.length > 0 ? { pictures: images } : {}), at: Date.now() })
    const input: Json[] = [
      { type: 'text', text: withContext(text, context), text_elements: [] },
      ...images.map((image) => ({ type: 'image', url: `data:${image.mediaType};base64,${image.data}` }))
    ]
    void this.deliver(uuid, input)
    return uuid
  }

  private async deliver(uuid: string, input: Json[]): Promise<void> {
    try {
      await this.ready
      if (!this.threadId) throw new Error('Codex has no thread.')
      // `$skill` mentions go along as skill inputs, as Codex's own composer sends them.
      const text = str(input[0]?.text) ?? ''
      if (text.includes('$')) {
        const skills = await this.loadSkills().catch(() => [])
        for (const skill of mentionedSkills(text, skills)) input.push({ type: 'skill', name: skill.name, path: skill.path })
      }
      if (this.activeTurn) {
        try {
          await this.request('turn/steer', { threadId: this.threadId, input, expectedTurnId: this.activeTurn, clientUserMessageId: uuid })
          return
        } catch {
          // The turn ended meanwhile: this message starts the next one.
        }
      }
      const startsTurn = !this.turnStarting
      this.turnStarting = true
      if (startsTurn) this.hook({ hook_event_name: 'UserPromptSubmit', session_id: this.threadId })
      await this.request('turn/start', {
        threadId: this.threadId,
        input,
        clientUserMessageId: uuid,
        ...codexPermissionParams(this.mode, this.options.cwd, this.extras),
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        ...(this.serviceTier ? { serviceTier: this.serviceTier } : {})
      })
    } catch (err) {
      this.turnStarting = false
      if (this.ended) return
      const message = err instanceof Error ? err.message : String(err)
      this.options.onEvent({ t: 'notice', text: `Couldn't send to Codex: ${message}`, tone: 'error' })
      this.options.onEvent({ t: 'turn', state: 'end', at: Date.now() })
      this.hook({ hook_event_name: 'Stop', session_id: this.threadId })
    }
  }

  // --- Commands (`codex-commands.ts`) ---------------------------------------------

  private notice(text: string, tone: 'muted' | 'warning' | 'error' = 'muted'): void {
    this.options.onEvent({ t: 'notice', text, tone })
  }

  async command(command: CodexCommand): Promise<{ permissionMode?: string } | void> {
    await this.ready
    const threadId = this.threadId
    if (!threadId) throw new Error('Codex has no thread.')
    switch (command.name) {
      case 'compact':
        this.notice('Compacting the conversation…')
        await this.request('thread/compact/start', { threadId })
        return
      case 'review':
        await this.request('review/start', {
          threadId,
          target: command.instructions ? { type: 'custom', instructions: command.instructions } : { type: 'uncommittedChanges' }
        })
        return
      case 'goal': {
        if (command.action === 'show') {
          await this.loadGoal()
          this.notice(goalNotice(this.goal))
          return
        }
        if (command.action === 'clear') {
          const result = obj(await this.request('thread/goal/clear', { threadId }))
          this.setGoal(null)
          this.notice(result?.cleared === false ? 'There was no goal to clear.' : 'Goal cleared.')
          return
        }
        if (command.action !== 'set' && !this.goal) await this.loadGoal()
        if (command.action !== 'set' && !this.goal) {
          this.notice(goalNotice(null))
          return
        }
        const params = command.action === 'set'
          ? { threadId, origin: 'user', objective: command.objective, status: 'active' }
          : { threadId, origin: 'user', status: command.action === 'pause' ? 'paused' : 'active' }
        const result = obj(await this.request('thread/goal/set', params))
        const goal = codexGoal(result?.goal)
        if (goal) this.setGoal(goal)
        this.notice(command.action === 'set' ? `Goal set: ${command.objective}` : command.action === 'pause' ? 'Goal paused.' : 'Goal resumed.')
        return
      }
      case 'auto':
        // A reviewer needs on-request approvals. Leave Read only's sandbox intact.
        if (codexModePolicy(this.mode).approvalPolicy === 'never') {
          await this.setPermissionMode('ask-review')
          return
        }
        return this.toggleAutoReview(this.mode === 'ask')

      default:
        throw new Error(`/${command.name} runs on the desktop only.`)
    }
  }

  /**
   * Auto-review on or off. When Codex has no reviewer for this account, `fallback`
   * switches the chat to Auto mode instead (an explicit `/auto` from Ask);
   * otherwise the failure is reported and the mode stays.
   */
  private async toggleAutoReview(fallback: boolean): Promise<{ permissionMode?: string } | void> {
    const on = this.reviewer === undefined || this.reviewer === 'user'
    const reviewer = on ? 'auto_review' : 'user'
    try {
      await this.request('thread/settings/update', { threadId: this.threadId, approvalsReviewer: reviewer })
    } catch (err) {
      if (!on || !fallback) throw err
      this.options.log(`codexChat auto-review unavailable error=${err instanceof Error ? err.message : String(err)}`)
      await this.setPermissionMode('auto')
      this.notice('Auto-review isn\'t available here, so the chat switched to Auto: Codex works in the project folder without asking. Shift+Tab or the mode menu switches back.', 'warning')
      return { permissionMode: 'auto' }
    }
    this.syncReviewer(reviewer)
    this.notice(on
      ? "Auto-review on: Codex's reviewer agent approves or denies requests instead of asking you."
      : 'Auto-review off: Codex asks you before it goes outside the sandbox.')
  }

  /**
   * The fork is made by a second, short-lived `app-server`: a thread stays
   * held by the process that made it ("already has an active writer"), and the
   * fork's own tab has to resume it in its own process.
   */
  async forkThread(lastTurnId?: string): Promise<string> {
    await this.ready
    if (!this.threadId) throw new Error('Codex has no thread.')
    const result = obj(await codexOneShot(this.options, 'thread/fork', { threadId: this.threadId, excludeTurns: true, ...(lastTurnId ? { lastTurnId } : {}) }))
    const forkId = str(obj(result?.thread)?.id)
    if (!forkId) throw new Error('Codex made no fork.')
    return forkId
  }

  private async loadSkills(): Promise<CodexSkill[]> {
    if (this.skills) return this.skills
    const result = obj(await this.request('skills/list', { cwds: [this.options.cwd] }))
    this.skills = codexSkills(result?.data)
    return this.skills
  }

  async codexOp(op: CodexChatOp): Promise<CodexChatOpResult> {
    await this.ready
    switch (op.op) {
      case 'skills':
        this.skills = null
        return { op: 'skills', skills: await this.loadSkills() }
      case 'skill-enable':
        await this.request('skills/config/write', { path: op.path, enabled: op.enabled })
        this.skills = null
        return { op: 'skill-enable' }
      case 'import-detect': {
        const result = obj(await this.request('externalAgentConfig/detect', { includeHome: true, cwds: [this.options.cwd] }))
        this.importCandidates = Array.isArray(result?.items) ? result.items : []
        return { op: 'import-detect', items: codexImportItems(this.importCandidates) }
      }
      case 'import': {
        const migrationItems = [...new Set(op.indexes)].map((i) => this.importCandidates[i]).filter(Boolean)
        if (migrationItems.length === 0) throw new Error('Nothing picked to import.')
        const result = obj(await this.request('externalAgentConfig/import', { migrationItems }))
        const importId = str(result?.importId)
        if (!importId) throw new Error('Codex started no import.')
        const outcome = await this.importOutcome(importId)
        const summary = importSummary(outcome)
        this.notice(summary, outcome.types.some((t) => t.failures.length > 0) ? 'warning' : 'muted')
        this.skills = null
        return { op: 'import', outcome, summary }
      }
    }
  }

  private importOutcome(importId: string): Promise<CodexImportOutcome> {
    const done = this.importsDone.get(importId)
    if (done) {
      this.importsDone.delete(importId)
      return Promise.resolve(done)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.importWaiters.delete(importId)
        reject(new Error('The import is still running; Codex will finish it in the background.'))
      }, 10 * 60_000)
      this.importWaiters.set(importId, (outcome) => {
        clearTimeout(timer)
        resolve(outcome)
      })
    })
  }

  async interrupt(): Promise<void> {
    this.options.onEvent({ t: 'interrupting' })
    if (!this.threadId || !this.activeTurn) return
    await this.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurn })
      .catch((err) => this.options.log(`codexChat interrupt error=${String(err)}`))
  }

  askSideQuestion(): Promise<ChatSideAnswer> {
    return Promise.reject(new Error(`${CHAT_AGENT_FEATURES.codex.label} has no side questions.`))
  }

  /** Stop a sub-agent (interrupt its turn) or a background terminal. */
  async stopTask(taskId: string): Promise<boolean> {
    const target = this.work.stopTarget(taskId)
    const failed = (reason: string): false => {
      this.options.onEvent({ t: 'notice', text: `Couldn't stop the task: ${reason}`, tone: 'warning' })
      return false
    }
    if (!target) return failed('Codex no longer lists it.')
    try {
      if (target.kind === 'agent') {
        if (target.turnId) await this.request('turn/interrupt', { threadId: target.threadId, turnId: target.turnId })
        // An interrupted command keeps running as the agent's background terminal: end those too.
        const threadId = target.threadId
        const clean = (): Promise<unknown> => this.request('thread/backgroundTerminals/clean', { threadId }).catch(() => undefined)
        await clean()
        setTimeout(() => { void clean() }, 1000).unref?.()
        return true
      }
      const result = obj(await this.request('thread/backgroundTerminals/terminate', { threadId: this.threadId, processId: target.processId }))
      if (result?.terminated === false) return failed('it had already ended.')
      const stopped = this.work.terminalStopped(target.processId, Date.now())
      if (stopped) this.emitTask(stopped)
      return true
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err))
    }
  }

  async backgroundTask(): Promise<boolean> {
    return false
  }

  respond(promptId: string, response: ChatPromptResponse): boolean {
    const held = this.held.get(promptId)
    if (!held) return false
    this.held.delete(promptId)
    const allowed = response.behavior === 'allow'
    if (held.type === 'question') {
      const answers: Record<string, { answers: string[] }> = {}
      const given = obj(response.behavior === 'allow' ? response.updatedInput?.answers : undefined) ?? {}
      for (const [question, answer] of Object.entries(given)) {
        const questionId = held.questionIds?.[question]
        if (questionId && typeof answer === 'string') answers[questionId] = { answers: answer.split(', ').filter(Boolean) }
      }
      this.reply(held.rpcId, { answers })
    } else if (held.type === 'legacy') {
      this.reply(held.rpcId, { decision: allowed ? (response.always ? 'approved_for_session' : 'approved') : 'denied' })
    } else {
      this.reply(held.rpcId, { decision: allowed ? (response.always ? 'acceptForSession' : 'accept') : 'decline' })
    }
    this.options.onEvent({ t: 'prompt-done', id: promptId, allowed })
    this.options.onPromptResolved(held.prompt, allowed)
    // "Allow, turn on auto-review": the card's Auto offer, as `/auto` turns it on.
    if (allowed && response.behavior === 'allow' && response.mode === 'auto' && (this.reviewer ?? 'user') === 'user') {
      void this.toggleAutoReview(false).catch((err) => this.notice(`Couldn't turn on auto-review: ${err instanceof Error ? err.message : String(err)}`, 'error'))
    }
    return true
  }

  async setModel(model: string | undefined): Promise<void> {
    this.model = model
    this.options.onEvent({ t: 'meta', info: { model, modelPicked: model !== undefined } })
  }

  /** Fast on or off: for later turns, and for the running one where Codex takes it. */
  async setServiceTier(tier: string | undefined): Promise<void> {
    this.serviceTier = tier
    this.options.onEvent({ t: 'meta', info: { serviceTier: tier } })
    if (!this.threadId || this.ended) return
    const serviceTier = tier ?? null
    await this.request('thread/settings/update', { threadId: this.threadId, serviceTier })
      .catch((err) => this.options.log(`codexChat serviceTier error=${String(err)}`))
    if (this.activeTurn) {
      await this.request('turn/settings/update', { threadId: this.threadId, turnId: this.activeTurn, serviceTier })
        .catch((err) => this.options.log(`codexChat turn serviceTier error=${String(err)}`))
    }
  }

  /** Keep the picker in sync with /auto, approval cards and /permissions. */
  private syncReviewer(reviewer: 'auto_review' | 'user'): void {
    this.reviewer = reviewer
    this.extras.reviewer = reviewer
    const autoReview = reviewer === 'auto_review'
    if (codexModeReviewer(this.mode)) this.mode = autoReview ? 'ask-review' : 'ask'
    this.options.onEvent({ t: 'meta', info: { permissionMode: this.mode, autoReview } })
  }

  async setPermissionMode(mode: string): Promise<void> {
    await this.ready
    this.mode = mode
    this.syncReviewer(codexModeReviewer(mode) ?? 'user')
    await this.applyThreadPermissions()
  }

  async setEffort(effort: string | undefined): Promise<void> {
    this.effort = effort
    this.options.onEvent({ t: 'meta', info: { effort } })
  }

  /**
   * `/login`: a ChatGPT sign-in through app-server. `onStart` gets the page to
   * open (and, for a device-code sign-in, the code to enter there); `done`
   * settles on `account/login/completed`. The new login takes effect in this
   * process at once (`account/updated` re-reads it).
   */
  login(method: 'chatgpt' | 'device', onStart: (url: string, code?: string) => void, timeoutMs = LOGIN_TIMEOUT_MS): LoginRun {
    let loginId: string | undefined
    let settle!: (result: { ok: boolean; output: string }) => void
    let settled = false
    const done = new Promise<{ ok: boolean; output: string }>((resolve) => { settle = resolve })
    const finish = (ok: boolean, output: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (this.loginWaiter === waiter) this.loginWaiter = null
      settle({ ok, output })
    }
    const cancel = (why = 'Cancelled.'): void => {
      if (settled) return
      if (loginId) void this.request('account/login/cancel', { loginId }).catch(() => {})
      finish(false, why)
    }
    const waiter = (params: Json | null): void => {
      if (params && loginId && str(params.loginId) && params.loginId !== loginId) return
      finish(params?.success === true, str(params?.error) ?? (params ? '' : 'Codex stopped.'))
    }
    this.loginWaiter?.(null)
    this.loginWaiter = waiter
    const timer = setTimeout(() => cancel('Sign-in timed out.'), timeoutMs)
    void (async () => {
      try {
        await this.ready
        const start = codexLoginStart(await this.request('account/login/start', { type: method === 'device' ? 'chatgptDeviceCode' : 'chatgpt' }))
        if (!start) throw new Error('Codex offered no ChatGPT sign-in.')
        loginId = start.loginId
        if (settled) {
          void this.request('account/login/cancel', { loginId }).catch(() => {})
          return
        }
        onStart(start.url, start.code)
      } catch (err) {
        finish(false, err instanceof Error ? err.message : String(err))
      }
    })()
    return { submitCode: () => {}, cancel: () => cancel(), done }
  }

  /** `/logout`: sign Codex out of ChatGPT (every Codex on this machine shares the login). */
  async logout(): Promise<void> {
    await this.ready
    await this.request('account/logout', undefined)
  }

  /** `/usage`: the login, its windows and token usage, as text. */
  async usageReport(): Promise<string> {
    await this.ready
    return readCodexUsageReport((method, params) => this.request(method, params))
  }

  isEnded(): boolean {
    return this.ended
  }

  // --- Running work (sub-agents, background terminals) -------------------------

  private emitTask(task: ChatTask): void {
    this.options.onEvent({ t: 'task', task, at: Date.now() })
  }

  private applyWork(update: CodexWorkUpdate | null): void {
    if (!update) return
    if (update.rows.length > 0) this.emitRows(update.rows)
    for (const task of update.tasks) this.emitTask(task)
    for (const threadId of this.work.takeUndescribed()) void this.describeAgent(threadId)
    this.reportAgents()
  }

  /** A sub-agent's thread names it and says what it was asked. */
  private async describeAgent(threadId: string): Promise<void> {
    try {
      const thread = obj(obj(await this.request('thread/read', { threadId }))?.thread)
      if (thread) this.applyWork(this.work.describe(threadId, thread))
    } catch {
      // It keeps the name from its path.
    }
  }

  /** Running sub-agents keep the chat working after its turn, as Claude's background agents do. */
  private reportAgents(): void {
    const tasks = this.work.runningAgents()
    const key = JSON.stringify(tasks)
    if (key === this.reportedAgents) return
    this.reportedAgents = key
    this.hook({ hook_event_name: 'DevtoolBackgroundTasks', count: tasks.length, tasks })
  }

  /** List the background terminals in `delay` ms, and every few seconds while some run. */
  private pollTerminals(delay: number): void {
    if (this.ended || !this.threadId) return
    if (this.terminalTimer) clearTimeout(this.terminalTimer)
    this.terminalTimer = setTimeout(() => {
      this.terminalTimer = null
      void this.listTerminals()
    }, delay)
    this.terminalTimer.unref?.()
  }

  private async listTerminals(): Promise<void> {
    if (this.ended || !this.threadId) return
    try {
      const result = obj(await this.request('thread/backgroundTerminals/list', { threadId: this.threadId }))
      for (const task of this.work.terminalsLevel(result?.data, Date.now())) this.emitTask(task)
    } catch {
      // An older Codex without background terminals: nothing to list.
      return
    }
    if (this.work.hasRunningTerminals()) this.pollTerminals(TERMINAL_POLL_MS)
  }

  // --- /permissions ----------------------------------------------------------

  private async loadPermissionDefaults(): Promise<CodexPermissionDefaults> {
    try {
      const defaults = codexPermissionDefaults(await this.request('config/read', { includeLayers: true, cwd: this.options.cwd }))
      if (!this.permissionDefaults) this.extras = { ...this.extras, networkAccess: defaults.networkAccess, writableRoots: defaults.writableRoots }
      this.permissionDefaults = defaults
    } catch (err) {
      this.options.log(`codexChat config/read error=${err instanceof Error ? err.message : String(err)}`)
      this.permissionDefaults ??= { networkAccess: false, writableRoots: [], locked: [] }
    }
    return this.permissionDefaults
  }

  /** The thread takes the permissions now, not only from the next turn. */
  private async applyThreadPermissions(): Promise<void> {
    if (!this.threadId || this.ended) return
    try {
      await this.ready
      await this.request('thread/settings/update', { threadId: this.threadId, ...codexPermissionParams(this.mode, this.options.cwd, this.extras) })
    } catch (err) {
      if (this.mode === 'ask-review' && /reviewer|auto.review/i.test(String(err))) {
        this.syncReviewer('user')
        this.notice('Auto-review is unavailable. Codex will ask you for approval.', 'warning')
        return this.applyThreadPermissions()
      }
      this.options.log(`codexChat thread/settings/update error=${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** What `/permissions` shows: this chat's settings, what the thread reports, and the config defaults. */
  async codexPermissions(): Promise<CodexPermissions> {
    await this.ready
    const [defaults, profiles] = await Promise.all([
      this.loadPermissionDefaults(),
      this.request('permissionProfile/list', { cwd: this.options.cwd }).then(codexProfiles).catch(() => [])
    ])
    return {
      mode: this.mode,
      reviewer: normalizeReviewer(this.reviewer) ?? this.extras.reviewer ?? defaults.reviewer ?? 'user',
      networkAccess: this.extras.networkAccess,
      writableRoots: this.extras.writableRoots,
      ...(this.extras.profile ? { profile: this.extras.profile } : {}),
      profiles,
      ...(this.effective ? { effective: this.effective } : {}),
      defaults,
      cwd: this.options.cwd
    }
  }

  async changeCodexPermissions(change: CodexPermissionsChange): Promise<CodexPermissions> {
    await this.ready
    if (change.kind === 'mode') {
      await this.setPermissionMode(change.mode)
    } else if (change.kind === 'reviewer' && codexModeReviewer(this.mode)) {
      await this.setPermissionMode(change.reviewer === 'auto_review' ? 'ask-review' : 'ask')
    } else if (change.kind === 'save-defaults') {
      const current = await this.codexPermissions()
      await this.request('config/batchWrite', { edits: codexDefaultEdits(this.extras, current.reviewer) })
      this.permissionDefaults = null
    } else {
      const next = applyExtrasChange(this.extras, change)
      if (next) {
        this.extras = next
        await this.applyThreadPermissions()
      }
      if (change.kind === 'reviewer' && change.reviewer !== this.reviewer) {
        this.syncReviewer(change.reviewer)
      }
    }
    return this.codexPermissions()
  }

  // --- /plugins ----------------------------------------------------------------

  /** The chat's plugin manager, over its own app-server. */
  async codexPlugins(): Promise<CodexPlugins> {
    await this.ready
    this.pluginManager ??= new CodexPlugins((method, params) => this.request(method, params), this.options.cwd)
    return this.pluginManager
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
    if (this.terminalTimer) clearTimeout(this.terminalTimer)
    this.terminalTimer = null
    this.work.clear()
    const reason = this.closedByUs ? undefined : error
    for (const waiter of this.pending.values()) waiter.reject(new Error(reason ?? 'Codex stopped.'))
    this.pending.clear()
    for (const held of this.held.values()) this.options.onPromptResolved(held.prompt, false)
    this.held.clear()
    this.loginWaiter?.(null)
    this.options.onEvent({ t: 'process', state: 'exited', at: Date.now(), ...(reason ? { error: reason } : {}) })
    this.options.onExit(reason)
  }
}
