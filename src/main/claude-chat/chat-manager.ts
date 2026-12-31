import type { SshConfig } from '../../shared/types'
import { codexMcpArgs, MCP_SERVER_NAME, type DevtoolMcpEndpoint } from '../devtool-mcp'
import { detectServerTasks } from './background-servers'
import {
  artifactSources,
  bashContextBlocks,
  type ArtifactSources,
  emptyChatState,
  isChatPermissionMode,
  reduceChat,
  answerBeforeWake,
  lastReplyFromItems,
  CHAT_AGENT_FEATURES,
  type ChatAgent,
  type ChatEvent,
  type ChatImage,
  type ChatLogin,
  type ChatLoginMethod,
  type ChatPrompt,
  type ChatPromptResponse,
  type ChatSideAnswer,
  type ChatSnapshot,
  type ChatState,
  isCodexUsageCommand
} from '../../shared/claude-chat'
import { randomUUID } from 'crypto'
import { ChatSendQueue, holdsSend, turnEnd, type ChatQueueOp, type ChatSendMode } from '../../shared/chat-send-queue'
import { ChatSession } from './chat-session'
import type { AgentChatSession } from '../agent-chat/session'
import { CodexChatSession } from '../agent-chat/codex-session'
import { PiChatSession } from '../agent-chat/pi-session'
import { AcpChatSession } from '../agent-chat/acp-session'
import { genuineRow, containsCommand, maskedCommand } from './masked-command'
import { redactSecrets, redactionList } from '../../shared/secrets'
import { runBash, BASH_OUTPUT_LIMIT, type BashSpawn } from './bash-mode'
import { expandArtifactCommand, isLocalArtifact } from '../../shared/artifact-preview'
import { artifactManifest, readArtifactFile } from './artifact-files'
import type { ArtifactPreviewFile } from '../../shared/artifact-preview'
import { accountFromStatus, loginArgs, loginUrlFrom, outputTail, startLogin, type LoginRun } from './auth'
import { createRemoteSpawner, type RemoteCommand } from './remote-spawn'
import { TAB_OWNER_ENV } from '../tab-processes'
import { readLocalTranscript, readRemoteTranscript, SESSION_ID_RE } from './transcript'
import { changePlugin, listPlugins } from './plugins'
import { parseCodexCommand, type CodexChatOp, type CodexChatOpResult, type CodexCommand } from '../../shared/codex-commands'
import type { AvailablePlugin, PluginAction, PluginCatalog } from '../../shared/claude-plugins'
import type { CodexPermissions, CodexPermissionsChange } from '../../shared/codex-permissions'
import type { CodexPluginCatalog, CodexPluginChange, CodexPluginChangeResult } from '../../shared/codex-plugins'

/** What a window tells main about the chat tab it mounts. */
export interface ChatTabConfig {
  /** Which agent the tab runs; absent means Claude. */
  agent?: ChatAgent
  /** Local dir, or the remote dir for an ssh project. */
  cwd: string
  sessionId: string
  projectId?: string
  sshConfig?: SshConfig
  /** The project's extra CLI args for the tab's agent, already split. */
  extraArgs?: string[]
}

export interface ChatManagerDeps {
  artifacts?: import('../local-artifacts').LocalArtifacts
  sendToClient: (clientId: string, channel: string, ...args: unknown[]) => void
  /** The local `claude` to run (Settings override, else PATH). */
  resolveLocalClaude: () => string
  /** The local `codex` / `pi` to run (Settings override, else PATH). */
  /** Settings → Vibe: trust a project that only brings AGENTS.md without asking. */
  vibeAutoTrust?: () => boolean
  /** Vibe's is `vibe-acp`. */
  resolveLocalAgent: (agent: 'codex' | 'pi' | 'gemini' | 'vibe') => string
  /** Windows: how to start a `.cmd` shim (through cmd.exe). */
  wrapSpawn?: (file: string, args: string[]) => { file: string; args: string[] }
  /** Env for a local `claude`: the login shell's, as terminal tabs get. */
  localEnv: () => Record<string, string | undefined>
  /** Make sure the project's ssh master is up. */
  ensureSsh: (projectId: string, sshConfig: SshConfig) => Promise<void>
  /** argv for a non-tty `claude` on the project's host, through the master socket. */
  remoteCommand: (projectId: string, sshConfig: SshConfig, cwd: string, claudeArgs: string[], env: Record<string, string>) => RemoteCommand
  /** How to run a `!command` for this tab: its shell, locally or on the project's host. */
  canRunMasked?: (tabId: string, name: string, value: string) => boolean
  bashSpawn: (config: ChatTabConfig, command: string, tabId: string) => BashSpawn | Promise<BashSpawn>
  /** How to run `claude <args>` outside the session (`claude auth …`), locally or on the project's host. */
  claudeSpawn: (config: ChatTabConfig, args: string[], tabId: string) => BashSpawn | Promise<BashSpawn>
  /** Run a script on the project's host and return stdout. */
  remoteExec: (projectId: string, sshConfig: SshConfig, script: string) => Promise<string>
  /** Save agent-assigned ids even when only a phone is listening. */
  onSessionId?: (tabId: string, previous: string, id: string) => void
  /** A hook payload from the session, for the status/activity pipeline. */
  onHook: (tabId: string, body: Record<string, unknown>) => void
  onPromptResolved: (tabId: string, prompt: ChatPrompt, allowed: boolean) => void
  /** The process started or ended (liveness, status). */
  onProcessChange: (tabId: string, running: boolean, error?: string) => void
  log: (message: string) => void
  /** What the tab's agent is told about where it runs (`agent-context.ts`); null for none. */
  agentContext?: (tabId: string) => string | null
  /**
   * Env for the tab's local agent (`HostServices.taskEnv`): what it lands/updates
   * its task with (`agentHookEnv`) and its project's secrets. Set on every spawn.
   */
  taskEnv?: (tabId: string) => Record<string, string> | Promise<Record<string, string>>
  /** Where the tab's agent reaches DevTool's MCP server (`devtool-mcp.ts`); null for nowhere. */
  mcpEndpoint?: (tabId: string) => DevtoolMcpEndpoint | null
  /**
   * An event with known secret values taken out (`shared/secrets.ts`), before
   * the state, the windows and the phone see it.
   */
  redact?: (event: ChatEvent, match: (name: string, value: string) => void) => ChatEvent
  /**
   * Every chat here signs in from another machine: this host is a DevTool
   * server, whose windows are on a desktop. `/login` then asks for the pasted
   * code, as for an SSH project (the CLI's browser would open on the server).
   */
  loginRemote?: boolean
  /** Open a sign-in page in this machine's browser (a desktop; a server has none). */
  openExternal?: (url: string) => void
  /**
   * `/fork` in a Codex chat: a sibling task holding its conversation so far
   * (`HostServices.forkTask`). A notice says why when it can't.
   */
  forkChat?: (tabId: string) => Promise<{ ok: true; name: string } | { ok: false; error: string }>
}

/** `claude auth login` turning down a pasted code (it then waits for another). */
const LOGIN_REJECTED_RE = /invalid|error|fail|expired/i

/**
 * A non-window subscriber (the mobile bridge): called after every event, with the
 * state already folded. `state` is the runtime's own (treat it as read-only).
 */
export type ChatListener = (seq: number, event: ChatEvent, state: ChatState) => void

/** Every chat's events, whether or not anything attached (the mobile push emitter). */
export type ChatWatcher = (tabId: string, event: ChatEvent, state: ChatState) => void

interface ChatRuntime {
  tabId: string
  config: ChatTabConfig
  state: ChatState
  seq: number
  /** Clients (windows) mounting the tab. */
  masked: Map<string, string | null>
  genuine: WeakSet<ChatState['items'][number]>
  review?: { clientId: string; token: string; row: ChatState['items'][number]; command: string; expires: number }
  attached: Set<string>
  listeners: Set<ChatListener>
  session: AgentChatSession | null
  starting?: Promise<void>
  /** History loaded (or being loaded); later attaches wait on it. */
  ready: Promise<void>
  /** The transcript exists on disk, so a (re)start resumes rather than creates. */
  hasTranscript: boolean
  model?: string
  permissionMode?: string
  effort?: string
  /** Codex: the service tier (Fast) its turns ask for. */
  serviceTier?: string
  /** Finished `!command`s whose output goes to Claude with the next message. */
  bashContext: { id: string; blocks: string[] }[]
  /** Messages sent with `queue` mid-turn, waiting for the turn to end. */
  queue: ChatSendQueue
  /** `/login` running `claude auth login`. */
  loginRun?: LoginRun
  /** Its output so far, and how long that was when the last code went in. */
  loginOutput?: () => string
  loginMark?: number
}

/**
 * Chat tabs' processes, owned by main like PTYs: one per tab, shared by every
 * window that mounts it, kept running while the tab is hidden or its window is
 * gone, and ended only when the tab is closed, converted or the app quits.
 *
 * Main keeps each tab's folded {@link ChatState}; `attach` returns it as a
 * snapshot tagged with a sequence number, and every later event goes out with
 * the next one, so a window can apply events without ever double-counting.
 */
export class ClaudeChatManager {
  private readonly runtimes = new Map<string, ChatRuntime>()
  private readonly watchers = new Set<ChatWatcher>()

  constructor(private readonly deps: ChatManagerDeps) {}

  async attach(clientId: string, tabId: string, config: ChatTabConfig): Promise<ChatSnapshot> {
    const runtime = this.runtimeFor(tabId, config)
    runtime.attached.add(clientId)
    return this.ready(runtime)
  }

  /**
   * Attach a non-window subscriber, the way a window attaches: the runtime is created
   * from `config` (loading history, starting the process) if the tab has none yet.
   * The listener sees every event from now on; call the returned function to stop.
   * Removing the last listener never stops the process, as a window detaching doesn't.
   */
  async listen(tabId: string, config: ChatTabConfig, listener: ChatListener): Promise<{ snapshot: ChatSnapshot; stop: () => void }> {
    const runtime = this.runtimeFor(tabId, config)
    runtime.listeners.add(listener)
    const stop = (): void => {
      runtime.listeners.delete(listener)
    }
    try {
      return { snapshot: await this.ready(runtime), stop }
    } catch (err) {
      stop()
      throw err
    }
  }

  /** The folded state so far, or null when the tab has no runtime. */
  /** See every chat's events from now on; call the returned function to stop. */
  watch(watcher: ChatWatcher): () => void {
    this.watchers.add(watcher)
    return () => { this.watchers.delete(watcher) }
  }

  snapshot(tabId: string): ChatSnapshot | null {
    const runtime = this.runtimes.get(tabId)
    return runtime ? { seq: runtime.seq, state: runtime.state } : null
  }

  private runtimeFor(tabId: string, config: ChatTabConfig): ChatRuntime {
    let runtime = this.runtimes.get(tabId)
    if (!runtime) {
      runtime = this.createRuntime(tabId, config)
    } else if (runtime.session === null || runtime.session.isEnded()) {
      // A dead process is restarted on the next send; keep config fresh for it.
      runtime.config = config
    }
    return runtime
  }

  private async ready(runtime: ChatRuntime): Promise<ChatSnapshot> {
    await runtime.ready
    if (!runtime.session || runtime.session.isEnded()) {
      if (runtime.state.process === 'idle') void this.startSession(runtime)
    }
    return { seq: runtime.seq, state: runtime.state }
  }

  // Never look up a name in the global store. Only the desktop attached to
  // this chat may reveal a value actually masked here. Ambiguous names stay hidden.
  revealSecret(clientId: string, tabId: string, name: string): string | null {
    const runtime = this.runtimes.get(tabId)
    return runtime?.attached.has(clientId) ? runtime.masked.get(name) ?? null : null
  }

  detach(clientId: string, tabId: string): void {
    const runtime = this.runtimes.get(tabId)
    runtime?.attached.delete(clientId)
    if (runtime?.review?.clientId === clientId) delete runtime.review
  }

  detachClient(clientId: string): void {
    for (const runtime of this.runtimes.values()) this.detach(clientId, runtime.tabId)
  }

  /** The agent's last reply in full, from the live timeline; null when the tab has no runtime. */
  lastReply(tabId: string): string | null {
    const runtime = this.runtimes.get(tabId)
    return runtime ? lastReplyFromItems(runtime.state.items) : null
  }

  attachedClients(tabId: string): Set<string> | undefined {
    return this.runtimes.get(tabId)?.attached
  }

  has(tabId: string): boolean {
    return this.runtimes.has(tabId)
  }

  liveTabIds(): string[] {
    const ids: string[] = []
    for (const runtime of this.runtimes.values()) {
      if (runtime.session && !runtime.session.isEnded()) ids.push(runtime.tabId)
    }
    return ids
  }

  /**
   * Send a message. Mid-turn, `mode` picks what it does: `steer` (the default, and
   * what older callers get) hands it to the running turn now; `queue` holds it
   * until the turn ends, then sends it as the next message.
   */
  async send(tabId: string, text: string, images: ChatImage[] = [], mode?: ChatSendMode): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('chat tab not attached')
    await runtime.ready
    if (!runtime.config.agent || runtime.config.agent === 'claude' || runtime.config.agent === 'codex') text = expandArtifactCommand(text)
    if (runtime.config.agent === 'codex' && images.length === 0 && isCodexUsageCommand(text)) return this.codexUsage(runtime)
    // A Codex `/` command runs now, mid-turn too; it is no message.
    const command = runtime.config.agent === 'codex' && images.length === 0 ? parseCodexCommand(text) : null
    if (command) return this.runCodexCommand(runtime, command)
    if (holdsSend(mode, runtime.state)) {
      if (!runtime.queue.add(text, images, Date.now())) throw new Error('The queue is full. Send or remove a queued message first.')
      this.emitQueue(runtime)
      return
    }
    await this.sendNow(runtime, text, images)
  }

  private async runCodexCommand(runtime: ChatRuntime, command: CodexCommand): Promise<void> {
    const fail = (err: unknown): void => {
      this.emit(runtime, { t: 'notice', text: `/${command.name} failed: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
    }
    if (command.name === 'skills' || command.name === 'import') {
      this.emit(runtime, { t: 'notice', text: `/${command.name} works in DevTool's desktop composer.`, tone: 'warning' })
      return
    }
    if (command.name === 'fork') {
      if (!this.deps.forkChat) return fail(new Error('This DevTool can\'t fork chats.'))
      this.emit(runtime, { t: 'notice', text: 'Forking this conversation…', tone: 'muted' })
      const forked = await this.deps.forkChat(runtime.tabId).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }))
      if (forked.ok) this.emit(runtime, { t: 'notice', text: `Forked into “${forked.name}”.`, tone: 'muted' })
      else fail(new Error(forked.error))
      return
    }
    try {
      if (!runtime.session || runtime.session.isEnded()) await this.startSession(runtime)
      if (!runtime.session?.command) throw new Error('Codex is not running.')
      const outcome = await runtime.session.command(command)
      if (outcome?.permissionMode) runtime.permissionMode = outcome.permissionMode
    } catch (err) {
      fail(err)
    }
  }

  /** `/skills` and `/import` in a Codex chat. Starts the process when it isn't running. */
  async codexOp(tabId: string, op: CodexChatOp): Promise<CodexChatOpResult> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('chat tab not attached')
    await runtime.ready
    if (!runtime.session || runtime.session.isEnded()) await this.startSession(runtime)
    if (!runtime.session?.codexOp) throw new Error('Only Codex chats have this.')
    return runtime.session.codexOp(op)
  }

  /** A Codex chat's thread forked through `lastTurnId` (all of it when absent): the new thread's id. */
  async forkCodexThread(tabId: string, lastTurnId?: string): Promise<string> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('Open the chat, then fork it.')
    await runtime.ready
    if (!runtime.session || runtime.session.isEnded()) await this.startSession(runtime)
    if (!runtime.session?.forkThread) throw new Error('Only Codex chats fork this way.')
    return runtime.session.forkThread(lastTurnId)
  }

  /** Edit, remove, or send now one queued message. False when it is no longer queued. */
  async queueOp(tabId: string, op: ChatQueueOp): Promise<boolean> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return false
    switch (op.op) {
      case 'edit': {
        if (!runtime.queue.edit(op.id, op.text)) return false
        this.emitQueue(runtime)
        return true
      }
      case 'remove': {
        if (!runtime.queue.take(op.id)) return false
        this.emitQueue(runtime)
        return true
      }
      case 'send': {
        const entry = runtime.queue.take(op.id)
        if (!entry) return false
        this.emitQueue(runtime)
        await runtime.ready
        await this.sendNow(runtime, entry.text, entry.images)
        return true
      }
    }
  }

  /** The turn ran to its end: the oldest queued message goes out as the next one. */
  private sendQueued(runtime: ChatRuntime): void {
    if (this.runtimes.get(runtime.tabId) !== runtime || runtime.state.busy) return
    const entry = runtime.queue.shift()
    if (!entry) return
    this.emitQueue(runtime)
    this.deps.log(`chatQueueSend tab=${runtime.tabId} left=${runtime.queue.size}`)
    void this.sendNow(runtime, entry.text, entry.images).catch((err: unknown) => {
      if (this.runtimes.get(runtime.tabId) !== runtime) return
      this.emit(runtime, { t: 'notice', text: `Couldn't send a queued message: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
    })
  }

  private emitQueue(runtime: ChatRuntime): void {
    this.emit(runtime, { t: 'queue', items: runtime.queue.view() })
  }

  private async sendNow(runtime: ChatRuntime, text: string, images: ChatImage[]): Promise<void> {
    if (!runtime.session || runtime.session.isEnded()) await this.startSession(runtime)
    if (!runtime.session) return
    const context = runtime.bashContext
    runtime.bashContext = []
    runtime.session.send(text, images, context.flatMap((entry) => entry.blocks))
    if (context.length > 0) this.emit(runtime, { t: 'bash-sent', ids: context.map((entry) => entry.id) })
    runtime.hasTranscript = true
  }

  reviewMasked(clientId: string, tabId: string, itemId: string, command: string): string {
    const runtime = this.runtimes.get(tabId)
    const row = runtime?.state.items.find(item => item.id === itemId)
    if (!runtime?.attached.has(clientId) || row?.kind !== 'text' || row.streaming ||
        !runtime.genuine.has(row) || !containsCommand(row.text, command)) {
      throw new Error('Cannot verify this masked code block. Reopen the original conversation and try again.')
    }
    if (runtime.config.sshConfig) throw new Error('Masked commands are unavailable over SSH.')
    this.resolveMasked(runtime, command)
    const token = randomUUID()
    runtime.review = { clientId, token, row, command, expires: Date.now() + 60_000 }
    return token
  }

  private resolveMasked(runtime: ChatRuntime, command: string) {
    return maskedCommand(command, name => {
      const value = runtime.masked.get(name)
      return value && this.deps.canRunMasked?.(runtime.tabId, name, value) ? value : null
    })
  }

  async runReviewed(clientId: string, tabId: string, token: string): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    const review = runtime?.review
    const expired = new Error('Command review expired. Click Run again.')
    if (!runtime || !review || review.clientId !== clientId || review.token !== token) throw expired
    delete runtime.review
    const valid = (): boolean => this.runtimes.get(tabId) === runtime && runtime.attached.has(clientId) &&
      !runtime.config.sshConfig && runtime.state.items.includes(review.row) && review.expires > Date.now()
    if (!valid()) throw expired
    const { command } = review
    const { cwd, env } = await this.deps.bashSpawn(runtime.config, command, tabId)
    if (!valid()) throw expired
    const { file, args, secrets } = this.resolveMasked(runtime, command)
    const id = `bash-${randomUUID()}`
    this.emit(runtime, { t: 'bash', id, command, at: Date.now() })
    const result = await runBash({ file, args, cwd, env })
    if (this.runtimes.get(tabId) !== runtime) return
    const list = redactionList(Array.from(secrets, ([name, value]) => ({ name, value })))
    const clean = (s: string): string => s.length >= BASH_OUTPUT_LIMIT ? '[Truncated output hidden]' : redactSecrets(s, list)
    const done: ChatEvent = { t: 'bash-done', id, stdout: clean(result.stdout), stderr: clean(result.stderr), exitCode: result.exitCode }
    const safe = this.deps.redact?.(done, () => {}) ?? done
    if (safe.t !== 'bash-done') return
    runtime.bashContext.push({ id, blocks: bashContextBlocks(command, safe.stdout, safe.stderr, result.exitCode) })
    this.emit(runtime, safe)
  }

  /**
   * `!command`: run it in the project's shell, show it in the timeline, and hand
   * command and output to Claude with the next message — the CLI's bash mode, which
   * doesn't start a turn of its own.
   */
  async runBash(tabId: string, command: string): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('chat tab not attached')
    if (command.includes('[secret ')) throw new Error('Use Run on the original code block to review masked values.')
    await runtime.ready
    const id = `bash-${randomUUID()}`
    this.emit(runtime, { t: 'bash', id, command, at: Date.now() })
    const { config } = runtime
    if (config.sshConfig && config.projectId) {
      try {
        await this.deps.ensureSsh(config.projectId, config.sshConfig)
      } catch (err) {
        this.emit(runtime, { t: 'bash-done', id, stdout: '', stderr: err instanceof Error ? err.message : String(err), exitCode: null })
        return
      }
    }
    const result = await runBash(await this.deps.bashSpawn(config, command, tabId))
    this.deps.log(`chatBash tab=${tabId} exit=${result.exitCode}`)
    if (this.runtimes.get(tabId) !== runtime) return
    runtime.bashContext.push({ id, blocks: bashContextBlocks(command, result.stdout, result.stderr, result.exitCode) })
    this.emit(runtime, { t: 'bash-done', id, ...result })
  }

  /**
   * `/login`: run `claude auth login` where this tab's `claude` runs, show its
   * progress as the tab's `login`, then restart an idle process so it signs in
   * with the new account. A second `/login` replaces the first.
   */
  async login(tabId: string, method: ChatLoginMethod): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('chat tab not attached')
    await runtime.ready
    if (runtime.config.agent === 'codex') return this.codexLogin(runtime, method)
    if (!this.claudeOnly(runtime, '/login')) return
    this.endLogin(runtime)
    const { config } = runtime
    const remote = this.deps.loginRemote === true || !!(config.sshConfig && config.projectId)
    const login: ChatLogin = { status: 'running', method, ...(remote ? { remote: true } : {}) }
    this.emit(runtime, { t: 'login', login })
    if (config.sshConfig && config.projectId) {
      try {
        await this.deps.ensureSsh(config.projectId, config.sshConfig)
      } catch (err) {
        this.emit(runtime, { t: 'login', login: { ...login, status: 'failed', error: err instanceof Error ? err.message : String(err) } })
        return
      }
    }
    // What the CLI has printed so far, and how much of it was there when a code went in.
    let output = ''
    const update = (patch: Partial<ChatLogin>): void => {
      const current = runtime.state.login
      if (current) this.emit(runtime, { t: 'login', login: { ...current, ...patch } })
    }
    const run: LoginRun = startLogin(await this.deps.claudeSpawn(config, loginArgs(method), tabId), (text) => {
      output = text
      if (runtime.loginRun !== run) return
      const current = runtime.state.login
      if (!current) return
      if (!current.url) {
        const url = loginUrlFrom(text)
        if (url) update({ url })
        return
      }
      // A bad code: the CLI says so and waits for another.
      const reply = current.status === 'verifying' ? text.slice(runtime.loginMark ?? text.length) : ''
      if (LOGIN_REJECTED_RE.test(reply)) update({ status: 'running', error: outputTail(reply, 2) })
    })
    runtime.loginRun = run
    runtime.loginOutput = () => output
    const result = await run.done
    this.deps.log(`chatLogin tab=${tabId} method=${method} ok=${result.ok}`)
    if (runtime.loginRun !== run || this.runtimes.get(tabId) !== runtime) return
    runtime.loginRun = undefined
    if (!result.ok) {
      update({ status: 'failed', error: outputTail(result.output) || 'Sign-in failed.' })
      return
    }
    const status = await runBash(await this.deps.claudeSpawn(config, ['auth', 'status', '--json'], tabId))
    if (this.runtimes.get(tabId) !== runtime) return
    const account = accountFromStatus(status.stdout)
    const { error: _error, ...done } = runtime.state.login ?? login
    this.emit(runtime, { t: 'login', login: { ...done, status: 'done', ...(account ? { account } : {}) } })
    this.restartForAuth(runtime)
  }

  /** The code the sign-in page showed, for a running `/login`. */
  submitLoginCode(tabId: string, code: string): void {
    const runtime = this.runtimes.get(tabId)
    const login = runtime?.state.login
    if (!runtime?.loginRun || !login || login.status !== 'running') return
    runtime.loginMark = runtime.loginOutput?.().length
    runtime.loginRun.submitCode(code)
    const { error: _error, ...rest } = login
    this.emit(runtime, { t: 'login', login: { ...rest, status: 'verifying' } })
  }

  /** Stop a running `/login`, or dismiss a finished one. */
  dismissLogin(tabId: string): void {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return
    this.endLogin(runtime)
    this.emit(runtime, { t: 'login', login: null })
  }

  /** `/logout`: `claude auth logout` where this tab's `claude` runs. */
  async logout(tabId: string): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('chat tab not attached')
    await runtime.ready
    if (runtime.config.agent === 'codex') return this.codexLogout(runtime)
    if (!this.claudeOnly(runtime, '/logout')) return
    this.endLogin(runtime)
    if (runtime.state.login) this.emit(runtime, { t: 'login', login: null })
    const { config } = runtime
    if (config.sshConfig && config.projectId) await this.deps.ensureSsh(config.projectId, config.sshConfig)
    const result = await runBash(await this.deps.claudeSpawn(config, ['auth', 'logout'], tabId))
    this.deps.log(`chatLogout tab=${tabId} exit=${result.exitCode}`)
    if (this.runtimes.get(tabId) !== runtime) return
    if (result.exitCode !== 0) {
      this.emit(runtime, { t: 'notice', text: `Couldn't sign out: ${outputTail(result.stderr || result.stdout) || 'claude auth logout failed.'}`, tone: 'error' })
      return
    }
    this.emit(runtime, { t: 'notice', text: 'Signed out. Use /login to sign in again.', tone: 'muted' })
    this.restartForAuth(runtime)
  }

  /** The tab's running Codex app-server, started if need be; null (and a notice) when it won't start. */
  private async codexSession(runtime: ChatRuntime): Promise<CodexChatSession | null> {
    if (!runtime.session || runtime.session.isEnded()) await this.startSession(runtime)
    const session = runtime.session
    return session instanceof CodexChatSession && !session.isEnded() ? session : null
  }

  /**
   * Codex's `/login`: a ChatGPT sign-in through the tab's app-server. Locally the
   * browser opens on the sign-in page and Codex finishes when it comes back; on a
   * server (whose browser is elsewhere) it is a device code to enter on a page.
   */
  private async codexLogin(runtime: ChatRuntime, picked: ChatLoginMethod): Promise<void> {
    this.endLogin(runtime)
    const method = picked === 'device' || this.deps.loginRemote === true ? 'device' : 'chatgpt'
    const login: ChatLogin = { status: 'running', method, ...(this.deps.loginRemote === true ? { remote: true } : {}) }
    this.emit(runtime, { t: 'login', login })
    const session = await this.codexSession(runtime)
    if (this.runtimes.get(runtime.tabId) !== runtime || runtime.state.login?.method !== method) return
    if (!session) {
      this.emit(runtime, { t: 'login', login: { ...login, status: 'failed', error: 'Codex is not running.' } })
      return
    }
    const run = session.login(method, (url, code) => {
      const current = runtime.state.login
      if (runtime.loginRun !== run || !current) return
      this.emit(runtime, { t: 'login', login: { ...current, url, ...(code ? { code } : {}) } })
      if (method === 'chatgpt') this.deps.openExternal?.(url)
    })
    runtime.loginRun = run
    const result = await run.done
    this.deps.log(`chatLogin tab=${runtime.tabId} agent=codex method=${method} ok=${result.ok}`)
    if (runtime.loginRun !== run || this.runtimes.get(runtime.tabId) !== runtime) return
    runtime.loginRun = undefined
    const current = runtime.state.login ?? login
    if (!result.ok) {
      this.emit(runtime, { t: 'login', login: { ...current, status: 'failed', error: result.output || 'Sign-in failed.' } })
      return
    }
    const { error: _error, code: _code, ...rest } = current
    const account = (await session.refreshAccount().catch(() => null))?.email
    if (runtime.loginRun !== undefined || this.runtimes.get(runtime.tabId) !== runtime || !runtime.state.login) return
    this.emit(runtime, { t: 'login', login: { ...rest, status: 'done', ...(account ? { account } : {}) } })
  }

  /** Codex's `/logout`: sign app-server out of ChatGPT. */
  private async codexLogout(runtime: ChatRuntime): Promise<void> {
    this.endLogin(runtime)
    if (runtime.state.login) this.emit(runtime, { t: 'login', login: null })
    const session = await this.codexSession(runtime)
    try {
      if (!session) throw new Error('Codex is not running.')
      await session.logout()
    } catch (err) {
      this.emit(runtime, { t: 'notice', text: `Couldn't sign out: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
      return
    }
    this.deps.log(`chatLogout tab=${runtime.tabId} agent=codex`)
    this.emit(runtime, { t: 'notice', text: 'Signed out of ChatGPT. Use /login to sign in again.', tone: 'muted' })
  }

  /** Codex's `/usage` (or `/status`): the login, its plan windows and token usage, as a notice. */
  private async codexUsage(runtime: ChatRuntime): Promise<void> {
    const session = await this.codexSession(runtime)
    let text: string
    let tone: 'muted' | 'error' = 'muted'
    try {
      if (!session) throw new Error('Codex is not running.')
      text = await session.usageReport()
    } catch (err) {
      text = `Couldn't read your ChatGPT usage: ${err instanceof Error ? err.message : String(err)}`
      tone = 'error'
    }
    if (this.runtimes.get(runtime.tabId) === runtime) this.emit(runtime, { t: 'notice', text, tone })
  }

  /** Claude's own commands in another agent's chat: say so instead of running `claude`. */
  private claudeOnly(runtime: ChatRuntime, command: string): boolean {
    const agent = runtime.config.agent ?? 'claude'
    if (agent === 'claude') return true
    this.emit(runtime, { t: 'notice', text: `${command} is a Claude command; ${CHAT_AGENT_FEATURES[agent].label} signs in from its own terminal.`, tone: 'warning' })
    return false
  }

  private endLogin(runtime: ChatRuntime): void {
    const run = runtime.loginRun
    runtime.loginRun = undefined
    runtime.loginOutput = undefined
    runtime.loginMark = undefined
    run?.cancel()
  }

  /**
   * A running `claude` keeps the credentials it started with: restart it, resuming
   * the conversation. Mid-turn it is left alone; the next process picks them up.
   */
  private restartForAuth(runtime: ChatRuntime): void {
    if (!runtime.session || runtime.session.isEnded() || runtime.state.busy) return
    runtime.session.close()
    void this.startSession(runtime)
  }

  async interrupt(tabId: string): Promise<void> {
    await this.runtimes.get(tabId)?.session?.interrupt()
  }

  /** The published paths of an artifact's local copy ('' is the page), for a window showing it. */
  artifactManifest(tabId: string, url: string): string[] {
    if (isLocalArtifact(url)) return ['']
    return artifactManifest(this.artifactSources(tabId, url))
  }

  /** One file of an artifact's local copy, read where the chat runs. */
  async artifactFile(tabId: string, url: string, published: string): Promise<ArtifactPreviewFile> {
    if (isLocalArtifact(url) && this.deps.artifacts) return this.deps.artifacts.read(tabId, url, published)
    const sources = this.artifactSources(tabId, url)
    const { config } = this.runtimes.get(tabId)!
    const { sshConfig, projectId } = config
    return readArtifactFile(sources, published, {
      cwd: config.cwd,
      ...(sshConfig && projectId
        ? { remoteExec: async (script: string) => {
          await this.deps.ensureSsh(projectId, sshConfig)
          return this.deps.remoteExec(projectId, sshConfig, script)
        } }
        : {})
    })
  }

  private artifactSources(tabId: string, url: string): ArtifactSources {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('Open the chat this artifact came from, then try again.')
    const sources = artifactSources(runtime.state.items, url)
    if (sources instanceof Error) throw sources
    return sources
  }

  /** `/btw`. Starts (resuming) the process when it isn't running, like a send does. */
  async askSideQuestion(tabId: string, question: string): Promise<ChatSideAnswer> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('chat tab not attached')
    await runtime.ready
    if (!runtime.session || runtime.session.isEnded()) await this.startSession(runtime)
    if (!runtime.session) throw new Error('Claude is not running.')
    return runtime.session.askSideQuestion(question)
  }

  /** Stop one of the tab's tasks. False (with a notice in the timeline) when it couldn't. */
  async stopTask(tabId: string, taskId: string): Promise<boolean> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return false
    if (!runtime.session || runtime.session.isEnded()) {
      this.emit(runtime, { t: 'notice', text: "Couldn't stop the task: Claude is not running.", tone: 'warning' })
      return false
    }
    return runtime.session.stopTask(taskId)
  }

  /** Send the foreground task a tool call started to the background. */
  async backgroundTask(tabId: string, toolUseId: string): Promise<boolean> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return false
    if (!runtime.session || runtime.session.isEnded()) {
      this.emit(runtime, { t: 'notice', text: "Couldn't send the task to the background: Claude is not running.", tone: 'warning' })
      return false
    }
    return runtime.session.backgroundTask(toolUseId)
  }

  respond(tabId: string, promptId: string, response: ChatPromptResponse): boolean {
    const runtime = this.runtimes.get(tabId)
    const answered = runtime?.session?.respond(promptId, response) ?? false
    // A restarted process keeps the mode the answer switched to (Codex's Auto offer turns on auto-review instead).
    if (answered && runtime && (runtime.config.agent ?? 'claude') === 'claude' && response.behavior === 'allow' && isChatPermissionMode(response.mode)) runtime.permissionMode = response.mode
    return answered
  }

  async setModel(tabId: string, model: string | undefined): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return
    runtime.model = model
    if (runtime.session && !runtime.session.isEnded()) await runtime.session.setModel(model)
    else this.emit(runtime, { t: 'meta', info: { model, modelPicked: model !== undefined } })
  }

  async setPermissionMode(tabId: string, mode: string): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return
    runtime.permissionMode = mode
    if (runtime.session && !runtime.session.isEnded()) await runtime.session.setPermissionMode(mode)
    else this.emit(runtime, { t: 'meta', info: { permissionMode: mode } })
  }

  async setEffort(tabId: string, effort: string | undefined): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return
    runtime.effort = effort
    if (runtime.session && !runtime.session.isEnded()) await runtime.session.setEffort(effort)
    else this.emit(runtime, { t: 'meta', info: { effort } })
  }

  /** Codex's Fast: the service tier its turns ask for, live when it is running. */
  async setServiceTier(tabId: string, tier: string | undefined): Promise<void> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return
    runtime.serviceTier = tier
    if (runtime.session?.setServiceTier && !runtime.session.isEnded()) await runtime.session.setServiceTier(tier)
    else this.emit(runtime, { t: 'meta', info: { serviceTier: tier } })
  }

  /** `/plugins`: what the user's own `claude` has installed and can install, seen from `cwd`. */
  listPlugins(cwd: string): Promise<PluginCatalog> {
    return listPlugins(this.pluginCli(), cwd)
  }

  changePlugin(cwd: string, action: PluginAction, id: string, scope?: string): Promise<void> {
    return changePlugin(this.pluginCli(), cwd, action, id, scope)
  }

  /** Load the changed plugins into the tab's running session. */
  async reloadPlugins(tabId: string): Promise<{ reloaded: boolean; errorCount: number }> {
    const session = this.runtimes.get(tabId)?.session
    // Codex and Pi chats have no Claude plugins.
    if (!(session instanceof ChatSession) || session.isEnded()) return { reloaded: false, errorCount: 0 }
    return session.reloadPlugins()
  }

  /** The tab's running Codex session, started (resuming) when it isn't running, as a send would. */
  private async codexTabSession(tabId: string): Promise<CodexChatSession> {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) throw new Error('chat tab not attached')
    await runtime.ready
    if (runtime.config.agent !== 'codex') throw new Error('This is not a Codex chat.')
    if (!runtime.session || runtime.session.isEnded()) await this.startSession(runtime)
    if (!(runtime.session instanceof CodexChatSession)) throw new Error('Codex is not running.')
    return runtime.session
  }

  /** A Codex chat's `/permissions`: its sandbox, approvals and reviewer. */
  async codexPermissions(tabId: string): Promise<CodexPermissions> {
    return (await this.codexTabSession(tabId)).codexPermissions()
  }

  async changeCodexPermissions(tabId: string, change: CodexPermissionsChange): Promise<CodexPermissions> {
    const runtime = this.runtimes.get(tabId)
    const result = await (await this.codexTabSession(tabId)).changeCodexPermissions(change)
    // A restarted process keeps the mode.
    if (runtime) runtime.permissionMode = result.mode
    return result
  }

  /** A Codex chat's `/plugins`: installed plugins, the local marketplaces and their plugins. */
  async codexPlugins(tabId: string, fresh = false): Promise<CodexPluginCatalog> {
    return (await (await this.codexTabSession(tabId)).codexPlugins()).catalog(fresh)
  }

  async searchCodexPlugins(tabId: string, query: string, limit?: number): Promise<(AvailablePlugin & { installed: boolean })[]> {
    return (await (await this.codexTabSession(tabId)).codexPlugins()).search(query, limit)
  }

  async changeCodexPlugin(tabId: string, change: CodexPluginChange): Promise<CodexPluginChangeResult> {
    return (await (await this.codexTabSession(tabId)).codexPlugins()).change(change)
  }

  private pluginCli(): { executable: () => string; env: () => Record<string, string | undefined> } {
    return { executable: () => this.deps.resolveLocalClaude(), env: () => this.deps.localEnv() }
  }

  /** End the process but keep the timeline (e.g. before the tab turns into a terminal). */
  stop(tabId: string): void {
    this.runtimes.get(tabId)?.session?.close()
  }

  /** A line of DevTool's own in the tab's chat (a project secret it couldn't deliver); false when the tab has no chat here. */
  notice(tabId: string, text: string, tone: 'muted' | 'warning' | 'error' = 'warning'): boolean {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return false
    this.emit(runtime, { t: 'notice', text, tone })
    return true
  }

  /** The tab is gone: end the process and forget everything. */
  close(tabId: string): void {
    const runtime = this.runtimes.get(tabId)
    if (!runtime) return
    this.endLogin(runtime)
    runtime.session?.close()
    this.runtimes.delete(tabId)
  }

  closeAll(): void {
    for (const tabId of [...this.runtimes.keys()]) this.close(tabId)
  }

  private createRuntime(tabId: string, config: ChatTabConfig): ChatRuntime {
    const runtime: ChatRuntime = {
      tabId,
      config,
      state: emptyChatState(),
      seq: 0,
      masked: new Map(),
      genuine: new WeakSet(),
      attached: new Set(),
      listeners: new Set(),
      session: null,
      ready: Promise.resolve(),
      hasTranscript: false,
      bashContext: [],
      queue: new ChatSendQueue(() => `q-${randomUUID()}`)
    }
    runtime.ready = this.loadHistory(runtime)
    this.runtimes.set(tabId, runtime)
    return runtime
  }

  private async loadHistory(runtime: ChatRuntime): Promise<void> {
    const { sessionId, cwd, projectId, sshConfig } = runtime.config
    // Codex and Pi read their own history back when their session starts.
    if ((runtime.config.agent ?? 'claude') !== 'claude') return
    if (!SESSION_ID_RE.test(sessionId)) return
    try {
      let messages: unknown[]
      if (sshConfig && projectId) {
        await this.deps.ensureSsh(projectId, sshConfig)
        messages = await readRemoteTranscript(sessionId, (script) => this.deps.remoteExec(projectId, sshConfig, script))
      } else {
        messages = await readLocalTranscript(sessionId, cwd)
      }
      runtime.hasTranscript = messages.length > 0
      if (messages.length > 0) this.emit(runtime, { t: 'history', messages })
      this.deps.log(`chatHistory tab=${runtime.tabId} messages=${messages.length}`)
    } catch (err) {
      this.deps.log(`chatHistory tab=${runtime.tabId} error=${err instanceof Error ? err.message : String(err)}`)
      this.emit(runtime, { t: 'notice', text: `Couldn't load this conversation's history: ${err instanceof Error ? err.message : String(err)}`, tone: 'warning' })
    }
  }

  private async startSession(runtime: ChatRuntime): Promise<void> {
    if (runtime.session && !runtime.session.isEnded()) return
    // A listener starts the process without waiting. Until taskEnv or SSH
    // resolves there is no session yet for the first send to find.
    if (runtime.starting) return runtime.starting
    runtime.starting = this.launchSession(runtime)
    try {
      await runtime.starting
    } finally {
      runtime.starting = undefined
    }
  }

  private async launchSession(runtime: ChatRuntime): Promise<void> {
    const agent = runtime.config.agent ?? 'claude'
    if (agent !== 'claude') return this.startAgentSession(runtime, agent)
    const { tabId, config } = runtime
    const remote = config.sshConfig && config.projectId ? { projectId: config.projectId, sshConfig: config.sshConfig } : null
    let session: ChatSession | null = null
    const onEvent = (event: ChatEvent): void => {
      if (runtime.session !== session) return
      this.emit(runtime, event)
    }

    let spawn: ConstructorParameters<typeof ChatSession>[0]['spawn']
    let env: Record<string, string | undefined>
    let executable: string
    if (remote) {
      // The ssh master may be reconnecting; one attempt, then the send fails visibly.
      await this.deps.ensureSsh(remote.projectId, remote.sshConfig)
      env = { ...process.env }
      executable = 'claude'
      spawn = createRemoteSpawner(
        (claudeArgs, addedEnv) => this.deps.remoteCommand(remote.projectId, remote.sshConfig, config.cwd, claudeArgs, addedEnv),
        env,
        {
          onStderr: (text) => session?.captureStderr(text),
          onDropped: (line) => this.deps.log(`chatRemote dropped tab=${tabId} line=${JSON.stringify(line.slice(0, 200))}`),
          onSpawn: (command) => this.deps.log(`chatRemote spawn tab=${tabId} file=${command.file}`)
        }
      )
    } else {
      env = { ...this.deps.localEnv(), ...(await this.deps.taskEnv?.(tabId)), [TAB_OWNER_ENV]: tabId }
      executable = this.deps.resolveLocalClaude()
    }

    if (this.runtimes.get(tabId) !== runtime) return
    session = new ChatSession({
      cwd: config.cwd,
      sessionId: config.sessionId,
      resume: runtime.hasTranscript,
      executable,
      env,
      extraArgs: config.extraArgs,
      model: runtime.model,
      permissionMode: runtime.permissionMode,
      effort: runtime.effort,
      appendSystemPrompt: this.deps.agentContext?.(tabId) ?? undefined,
      // The agent runs on the project's host over SSH, which can't reach this one's MCP server.
      mcp: remote ? null : this.deps.mcpEndpoint?.(tabId) ?? null,
      spawn,
      // A remote session's processes are on the other machine.
      ...(remote ? {} : { detectServers: () => detectServerTasks(config.sessionId) }),
      onEvent,
      onHook: (body) => {
        if (runtime.session !== session) return
        // A hook's follow-up (a security review's fixes) ends on its own message: the answer stays yours.
        const answer = body.hook_event_name === 'Stop' ? answerBeforeWake(runtime.state.items) : undefined
        this.deps.onHook(tabId, answer ? { ...body, last_assistant_message: answer } : body)
      },
      onPromptResolved: (prompt, allowed) => {
        if (runtime.session === session) this.deps.onPromptResolved(tabId, prompt, allowed)
      },
      onExit: (error) => {
        if (runtime.session !== session) return
        this.deps.log(`chatExit tab=${tabId}${error ? ` error=${JSON.stringify(error.slice(0, 300))}` : ''}`)
        this.deps.onProcessChange(tabId, false, error)
      },
      log: this.deps.log
    })
    runtime.session = session
    this.deps.log(`chatStart tab=${tabId} resume=${runtime.hasTranscript} remote=${remote ? 'yes' : 'no'} exe=${executable}`)
    this.deps.onProcessChange(tabId, true)
    try {
      await session.start()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.emit(runtime, { t: 'process', state: 'exited', at: Date.now(), error: `Couldn't start Claude: ${message}` })
      runtime.session = null
      this.deps.onProcessChange(tabId, false, message)
    }
  }

  /** A Codex, Pi, Gemini or Vibe chat: local, or on the DevTool server this host is. SSH projects use the terminal tab. */
  private async startAgentSession(runtime: ChatRuntime, agent: 'codex' | 'pi' | 'gemini' | 'vibe'): Promise<void> {
    const { tabId, config } = runtime
    const label = CHAT_AGENT_FEATURES[agent].label
    if (config.sshConfig && config.projectId) {
      this.emit(runtime, { t: 'process', state: 'exited', at: Date.now(), error: `${label} chat isn't available for SSH projects yet. Open ${label} in a terminal tab instead.` })
      return
    }
    let session: AgentChatSession | null = null
    const taskEnv = await this.deps.taskEnv?.(tabId)
    if (this.runtimes.get(tabId) !== runtime) return
    const mcp = this.deps.mcpEndpoint?.(tabId) ?? null
    const context = this.deps.agentContext?.(tabId) ?? null
    const options = {
      cwd: config.cwd,
      sessionId: config.sessionId,
      executable: this.deps.resolveLocalAgent(agent),
      env: { ...this.deps.localEnv(), ...taskEnv, [TAB_OWNER_ENV]: tabId },
      // Gemini and Vibe take DevTool's MCP server and note over ACP, not as flags.
      extraArgs: agent === 'gemini' || agent === 'vibe' ? config.extraArgs : agentExtraArgs(agent, mcp, context, config.extraArgs),
      mcpServer: mcp ? { name: MCP_SERVER_NAME, url: mcp.url, headers: mcp.headers } : null,
      instructions: context,
      model: runtime.model,
      permissionMode: runtime.permissionMode,
      effort: runtime.effort,
      serviceTier: runtime.serviceTier,
      // A restart keeps the reviewer `/auto` picked.
      autoReview: runtime.state.info.autoReview,
      wrap: this.deps.wrapSpawn,
      onEvent: (event: ChatEvent): void => {
        if (runtime.session === session) this.emit(runtime, event)
      },
      onHook: (body: Record<string, unknown>): void => {
        if (runtime.session === session) this.deps.onHook(tabId, body)
      },
      onPromptResolved: (prompt: ChatPrompt, allowed: boolean): void => {
        if (runtime.session === session) this.deps.onPromptResolved(tabId, prompt, allowed)
      },
      onExit: (error?: string): void => {
        if (runtime.session !== session) return
        this.deps.log(`chatExit tab=${tabId} agent=${agent}${error ? ` error=${JSON.stringify(error.slice(0, 300))}` : ''}`)
        this.deps.onProcessChange(tabId, false, error)
      },
      tabId,
      // A new thread: a restart resumes it, not the id the tab was made with.
      onSessionId: (id: string): void => {
        if (runtime.session !== session) return
        runtime.config = { ...runtime.config, sessionId: id }
        this.deps.onSessionId?.(tabId, config.sessionId, id)
      },
      log: this.deps.log
    }
    session = agent === 'codex' ? new CodexChatSession(options) : agent === 'gemini' || agent === 'vibe' ? new AcpChatSession({ ...options, agent, autoTrust: this.deps.vibeAutoTrust?.() ?? false }) : new PiChatSession(options)
    runtime.session = session
    this.deps.log(`chatStart tab=${tabId} agent=${agent} exe=${options.executable}`)
    this.deps.onProcessChange(tabId, true)
    try {
      await session.start()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (runtime.state.process !== 'exited') this.emit(runtime, { t: 'process', state: 'exited', at: Date.now(), error: `Couldn't start ${label}: ${message}` })
      runtime.session = null
      this.deps.onProcessChange(tabId, false, message)
    }
  }

  private emit(runtime: ChatRuntime, raw: ChatEvent): void {
    const event = this.deps.redact ? this.deps.redact(raw, (name, value) => {
      const prior = runtime.masked.get(name)
      runtime.masked.set(name, prior === undefined || prior === value ? value : null)
    }) : raw
    const prev = runtime.state
    runtime.state = reduceChat(prev, event)
    if (event !== raw && runtime.state.items !== prev.items) {
      // The unredacted fold is ephemeral. Only the identity of verified rows survives.
      const original = reduceChat(prev, raw)
      runtime.state.items.forEach((row, i) => {
        if (row !== prev.items[i] && genuineRow(row, original.items[i], runtime.masked)) runtime.genuine.add(row)
      })
    }
    if (runtime.config.agent === 'codex' && event.t === 'meta' && event.info?.permissionMode) runtime.permissionMode = event.info.permissionMode
    // After this event has gone out everywhere, so the queued send's own events follow it.
    if (runtime.queue.size > 0 && turnEnd(prev, runtime.state, event) === 'done') {
      setTimeout(() => this.sendQueued(runtime), 0)
    }
    runtime.seq += 1
    for (const clientId of runtime.attached) {
      this.deps.sendToClient(clientId, 'chat-event', runtime.tabId, runtime.seq, event)
    }
    for (const listener of runtime.listeners) {
      try {
        listener(runtime.seq, event, runtime.state)
      } catch (err) {
        this.deps.log(`chatListener tab=${runtime.tabId} error=${err instanceof Error ? err.message : String(err)}`)
      }
    }
    for (const watcher of this.watchers) {
      try {
        watcher(runtime.tabId, event, runtime.state)
      } catch (err) {
        this.deps.log(`chatWatcher tab=${runtime.tabId} error=${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

/**
 * A Codex or Pi chat's args, DevTool's ahead of the project's own: for Codex its
 * MCP server and DevTool's note as developer instructions (a TOML string; JSON's
 * escapes are TOML's), for Pi the note appended to its system prompt. The note
 * is left out on Windows, where an agent's `.cmd` shim runs under cmd.exe, which
 * would reinterpret it.
 */
export function agentExtraArgs(agent: 'codex' | 'pi', mcp: DevtoolMcpEndpoint | null, context: string | null, extraArgs: string[] | undefined, platform: string = process.platform): string[] | undefined {
  const note = platform !== 'win32' ? context : null
  const ours = agent === 'codex'
    ? [...(mcp ? codexMcpArgs(mcp) : []), ...(note ? ['-c', `developer_instructions=${JSON.stringify(note)}`] : [])]
    : note ? ['--append-system-prompt', note] : []
  return ours.length > 0 ? [...ours, ...(extraArgs ?? [])] : extraArgs
}
