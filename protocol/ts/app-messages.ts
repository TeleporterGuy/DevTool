import { b64uDecode, utf8Decode, utf8Encode } from './encoding.ts'
import { ProtocolError } from './errors.ts'
import { BRANCHES_LIST_OP, PROJECT_SECRETS_DELETE_OP, PROJECT_SECRETS_IMPORT_CANDIDATES_OP, PROJECT_SECRETS_IMPORT_OP, PROJECT_SECRETS_LIST_OP, PROJECT_SECRETS_SET_CONFIRM_OP, PROJECT_SECRETS_SET_FILE_OP, PROJECT_SECRETS_SET_VALUE_OP, SECRET_ANSWER_OP, CHAT_BASH_OP, CHAT_FORK_OP, CHAT_SEARCH_OP, CHAT_QUEUE_OP, CHAT_BTW_OP, CHAT_COMMANDS_OP, CHAT_ARTIFACT_OP, CHAT_IMAGE_OP, CHAT_PERMISSIONS_OP, CHAT_PERMISSIONS_UPDATE_OP, CHAT_PLUGINS_OP, CHAT_PLUGINS_CHANGE_OP, CHAT_CODEX_PERMISSIONS_OP, CHAT_CODEX_PERMISSIONS_UPDATE_OP, CHAT_SETTINGS_OP, CHAT_TASK_STOP_OP, ChatOp, PIN_SET_OP, FOLDER_UPDATE_OP, TASK_TITLES_OP, TASK_RENAME_OP, QUEUE_RUN_OP, QUEUE_UPDATE_OP, PROJECT_NEW_OP, STREAM_COMMANDS_GET_OP, STREAM_COMMANDS_SET_OP, STREAM_COMMANDS_SUGGEST_OP, STREAM_LOGS_OP, STREAM_NEW_OP, STREAM_PUSH_OP, STREAM_PUSH_STATUS_OP, STREAM_RUN_OP, TAB_CLOSE_OP, TASK_CLOSE_OP, TASK_LAND_OP, TASK_DRAFT_START_OP, TASK_WORKTREE_CANCEL_OP, TASK_NEW_OP, TASK_TRIAGE_OP, TOKENS_USAGE_OP, parseChatViewEvent, parseLimitWindow, parseModelLimitWindows, parseTaskLanding, SCHEDULE_RUN_OP, SCHEDULE_UPDATE_OP } from './chat-messages.ts'
import type { ChatViewEvent, ChatViewLimitWindow, ChatViewModelLimitWindow, ChatViewModelOption, TaskLanding } from './chat-messages.ts'
import { PushOp } from './push.ts'

/**
 * The phone ↔ desktop channel above Noise (SPEC.md §4.3, §4.4). All of it is UTF-8
 * JSON. Parsers are tolerant in the ways the spec asks for: unknown fields are dropped,
 * unknown message types come back as `null` (ignore them), and a newer desktop's extra
 * tab types or statuses don't break an older phone.
 */

/**
 * The version this build speaks (N) and the oldest it still accepts. Version 2 (streams,
 * SPEC.md §9) is a hard cutover: neither side accepts 1, so an older peer gets
 * `incompatible` and is told which side to update. Version 3 (task worktrees, §11)
 * only adds, so 2 is still accepted: a desktop answers a version 2 phone the old way.
 */
export const PROTOCOL_VERSION = 3
export const MIN_PROTOCOL_VERSION = 2

export type PairKind = 'pair' | 'resume'
export type HandshakeResult = 'ok' | 'pending' | 'rejected' | 'incompatible' | 'unknown-device'

export interface VersionInfo {
  v: number
  min: number
}

/** Noise message 1 payload (phone → desktop). */
export interface PhoneHello extends VersionInfo {
  app: string
  features: string[]
  kind: PairKind
  /** b64u pairProof; present exactly when `kind` is `pair`. */
  proof?: string
  deviceName: string
  /** b64u phone Ed25519 public key. */
  ed: string
}

/** Noise message 2 payload (desktop → phone). */
export interface DesktopHello extends VersionInfo {
  /** `devtool/<version>` from a desktop, `devtool-server/<version>` from a DevTool server (§4.3). */
  app: string
  features: string[]
  desktopName: string
  result: HandshakeResult
}

/** The app name a DevTool server puts before `/<version>` in message 2's `app` (SPEC.md §4.3). */
export const SERVER_APP_NAME = 'devtool-server'

/** Whether message 2's `app` names a DevTool server rather than a desktop (SPEC.md §4.3). */
export function isServerApp(app: string): boolean {
  return app === SERVER_APP_NAME || app.startsWith(`${SERVER_APP_NAME}/`)
}

export type InboxTabStatus = 'working' | 'attention' | 'exited' | 'idle'

/** The tab types a desktop sends; kept open (`string`) on the type so newer ones parse. */
export const INBOX_TAB_TYPES = ['claude-chat', 'claude', 'codex', 'pi', 'gemini', 'vibe', 'terminal'] as const

export interface InboxTab {
  id: string
  type: string
  title: string
  status: InboxTabStatus
  since?: number
  activity?: string
  /** What an agent tab's conversation is about: its session title, else the last prompt. */
  topic?: string
  /**
   * The tab answers `chat.*` (§6.3) although its `type` is a terminal agent's:
   * a Codex or Pi chat goes out as `codex` / `pi` so an older phone still shows it.
   */
  chat?: true
}

export interface InboxTask {
  id: string
  name: string
  /** The stream holding the task, and its name, for the `Project · Stream` line (§4.4). */
  streamId: string
  streamName: string
  /** The task's one status: the strongest of its main tab and agent tabs (§4.4). */
  status: InboxTabStatus
  /** When `status` began. */
  since?: number
  /** Short label of what the agent is doing, from the tab that sets `status`. */
  activity?: string
  lastInteractedAt?: number
  attentionAt?: number
  /** The task's last event (a hook notification or stop, a bell, an exit), for "last activity" (§4.4). */
  eventAt?: number
  /** Present while the desktop counts the task unread (§4.4). */
  unread?: true
  /** Present while a timed snooze hasn't passed at `generatedAt` (§4.4). */
  snoozedUntil?: number
  /** Present while the task is snoozed until it needs the user (§4.4). */
  snoozeUntilAttention?: true
  /** The task's own worktree branch, once it has one (version 3, §4.4). */
  branch?: string
  /** Present while the task is landing into its stream or stopped doing so (version 3, §4.4). */
  landing?: TaskLanding
  /** Lines added and removed in the task's directory (§4.4); absent when nothing changed or unknown. */
  diff?: InboxTaskDiff
  /** A run of one of the project's schedules (§4.4 `schedules`): that schedule's name. */
  scheduled?: string
  /** Its agent marked everything asked of it finished (§4.4), and nothing runs or waits on the user. */
  finished?: InboxTaskFinished
  /** A desktop that lists `task.children` (§8.26): the open task of this project that started this one. */
  parentTaskId?: string
  /** `task.children`: the tasks this one started, closed ones included. */
  children?: InboxTaskChildren
  /** `task.children`: its own agent is quiet but tasks it started still work. */
  waiting?: true
  /** `task.draft` (§8.31): a draft an agent proposed, its prompt not sent yet. */
  draft?: InboxTaskDraft
  /** `task.worktree` (§8.37): its worktree is being made, or couldn't be. */
  worktree?: InboxTaskWorktree
  tabs: InboxTab[]
}

/** Where making a task's worktree is (§8.37). */
export interface InboxTaskWorktree {
  /** `creating` (git writes the files), `setup` (the repo's setup runs) or `failed`; a newer desktop's kept as a string. */
  state: string
  /** `creating`: how much of the files is written, once git says. */
  percent?: number
  /** A cancel is on its way. */
  cancelling?: true
  /** `failed`: git's reason. */
  error?: string
}

/** The agent's Finished mark (§4.4): when, and its one line on what is finished. */
export interface InboxTaskFinished {
  at: number
  summary?: string
}

/** A draft task's first prompt and how it will start (§8.31). */
export interface InboxTaskDraft {
  /** The prompt as the agent wrote it, at most 20000 characters. */
  prompt: string
  /** The agent: `claude`, `codex` or `pi` (a newer desktop's kept as a string). */
  agent: string
  /** The model it starts on; absent: the agent's default. */
  model?: string
  /** It starts on Autopilot. */
  autopilot?: true
  /** The task whose agent proposed it, as it was named then. */
  proposedBy?: string
  /** When it was proposed. */
  at: number
}

/** How the tasks a task started stand (§8.26): `done` closed or finished, `working` still at it, `needsYou` waiting on the user. */
export interface InboxTaskChildren {
  total: number
  done: number
  working: number
  needsYou: number
}

/** A task's lines added and removed, as the desktop Inbox shows them (§4.4 `diff`). */
export interface InboxTaskDiff {
  added: number
  deleted: number
}

/** A line of work in a project (§4.4); archived streams are never sent. */
export interface InboxStream {
  id: string
  name: string
  /** The project's default stream (project folder, can't be closed). */
  main?: true
  /** Present on a worktree stream: the branch its worktree is on. */
  branch?: string
  /** `main` only: its new tasks get worktrees of their own, as a worktree stream's do (§4.4). */
  taskWorktrees?: true
  /** The stream starts its next queued prompt by itself (§4.4 `queue`). */
  queueAutoRun?: true
  /** The task its queue started last, while it still runs: the next prompt waits for it. */
  queueTaskId?: string
  /** The command line of the stream's first command (§8.19); absent when it has none. */
  runCommand?: string
  /** The first command's run since the desktop started (§8.19); absent when it hasn't run. */
  run?: InboxStreamRun
  /** Every command the stream can run, in order (`stream.run.commands`, §8.19); absent when none. */
  commands?: InboxRunCommand[]
  /** Each command's run since the desktop started (`stream.run.commands`), in the order they first ran. */
  runs?: InboxCommandRun[]
}

/** A named command a stream can run (§8.19). */
export interface InboxRunCommand {
  id: string
  name: string
  command: string
}

/** One command's run (§8.19): {@link InboxStreamRun} plus which command, as it started. */
export interface InboxCommandRun extends InboxStreamRun {
  commandId: string
  name: string
  command: string
}

/** A stream's app run (§4.4, §8.19). `exitCode` only with `exited`. */
export interface InboxStreamRun {
  status: 'running' | 'exited' | 'stopped'
  /** Unix ms. */
  startedAt: number
  endedAt?: number
  exitCode?: number
  /** The task whose own worktree it runs in (`stream.run.task`); absent in the stream's folder. */
  taskId?: string
}

/** A prompt in a project's queue (§4.4), waiting to become a task in stream `streamId`. */
export interface InboxQueuedPrompt {
  id: string
  text: string
  streamId: string
}

/** The latest run of a schedule (§4.4 `schedules`). */
export interface InboxScheduleRun {
  /** Unix ms. */
  at: number
  outcome: 'running' | 'reported' | 'quiet' | 'failed' | 'skipped'
  taskId?: string
  note?: string
}

/** A prompt the desktop runs again every `every` `unit`s as a new task (§4.4 `schedules`, §8.25). */
export interface InboxSchedule {
  id: string
  name: string
  prompt: string
  /** Absent: `main`. */
  streamId?: string
  every: number
  unit: 'hour' | 'day' | 'week'
  /** Unix ms of the next run (meaningless while `paused`). */
  nextRunAt: number
  paused?: true
  lastRun?: InboxScheduleRun
}

export const SCHEDULE_UNITS = ['hour', 'day', 'week'] as const
export const SCHEDULE_RUN_OUTCOMES = ['running', 'reported', 'quiet', 'failed', 'skipped'] as const

export interface InboxProject {
  id: string
  name: string
  emoji?: string
  remote: boolean
  /** The project's open streams in sidebar order, `main` first, empty ones included. */
  streams: InboxStream[]
  /** The stream the project was last used in (the phone's default for New task). */
  lastStreamId?: string
  /** Most recent user interaction with the project, in Unix milliseconds. */
  lastUsedAt?: number
  /** Every open task, stream by stream. */
  tasks: InboxTask[]
  /** Project Home's queued prompts, first to run first; absent when the queue is empty. */
  queue?: InboxQueuedPrompt[]
  /** The project's schedules (§8.25), in the order they were made; absent when there are none. */
  schedules?: InboxSchedule[]
  /** The project's folder is gone from the desktop (moved, renamed or deleted); New task there fails (§4.4). */
  missingFolder?: true
  /** The project is moving away from this host (§8.30): nothing new starts in it until the move ends. */
  moving?: true
}

/** A move's states (§8.30), as the desktop's Inbox shows them. A receiver keeps an unknown one as a string. */
export const INBOX_MOVE_STATES = ['waiting', 'packing', 'sending', 'applying', 'switching', 'paused', 'done', 'failed', 'cancelled'] as const
export type InboxMoveState = (typeof INBOX_MOVE_STATES)[number]

/** One project move the desktop drives (§8.30 `moves`). */
export interface InboxMove {
  /** The move's id. */
  id: string
  projectId: string
  /** The project's name when the move started (it may be on neither inbox now). */
  projectName: string
  /** Host names: "This Mac" or a server's name. */
  from: string
  to: string
  /** One of {@link INBOX_MOVE_STATES}, or a newer desktop's state kept as a string. */
  state: string
  /** Whole percent of the step it is on (`sending`, `applying`). */
  percent?: number
  /** `waiting`: how many tasks are still working. */
  working?: number
  /** `paused`: why; `failed`/`cancelled`: what went wrong. One line, at most 1000 characters. */
  message?: string
  updatedAt: number
}

/**
 * One entry of the desktop's Pinned list (§4.4): a project, a stream when
 * `streamId` is set, or a task when `taskId` is set (with its `streamId`).
 */
export interface InboxPin {
  projectId: string
  streamId?: string
  taskId?: string
}

/**
 * A folder of the desktop's Inbox (§8.35), holding tasks of any project. A task
 * is in one folder at most. `taskIds` may name tasks of a DevTool server's
 * projects, which are in that server's inbox and not in this one.
 */
export interface InboxFolder {
  id: string
  name: string
  /** In the order they were filed; empty for a folder with nothing in it. */
  taskIds: string[]
  /** Folded in the desktop's column: what a phone starts from until it is opened or closed there. */
  collapsed?: true
}

/**
 * An agent the desktop's `task.new` can start (§4.4 `agents`, §8.4 `agent`):
 * `claude`, `codex`, `pi`, `agy`, or a newer one a phone keeps as a string,
 * with the modes it can start in, in the desktop picker's order ([] for none).
 */
export interface InboxAgent {
  agent: string
  modes: { value: string; label: string }[]
  /** `task.model`: the models it can start on, without a "Default" row; absent when the desktop knows none. */
  models?: ChatViewModelOption[]
  /** The label of the model it starts on when none is picked; absent when the desktop can't tell. */
  defaultModel?: string
}

export interface Inbox {
  desktop: { id: string; name: string }
  generatedAt: number
  projects: InboxProject[]
  /** The desktop sidebar's Pinned list, in its order; absent when nothing is pinned (§4.4). */
  pinned?: InboxPin[]
  /** The Inbox's folders, in their order; absent when there are none (§8.35). */
  folders?: InboxFolder[]
  /** Claude plan windows per claude.ai login, sorted by `account`; absent when none is known (§4.4). */
  limits?: InboxPlanLimit[]
  /** Codex's ChatGPT plan windows per ChatGPT login, in `limits`' shape, sorted by `account`; absent when none is known (§4.4). */
  codexLimits?: InboxPlanLimit[]
  /** The agents `task.new` can start here, the desktop's default first; absent from a desktop that only starts Claude (§4.4, §8.4). */
  agents?: InboxAgent[]
  /** Project moves the desktop drives, oldest first; absent when there are none (§8.30). */
  moves?: InboxMove[]
  /** Open secret prompts of this host's tasks, oldest first; absent when there are none (§8.32). */
  secrets?: InboxSecretRequest[]
}

/**
 * An open secret prompt (§8.32 `secrets`): `approve` waits for Allow or Deny
 * before a project secret flagged Confirm each use reaches the task; `value`
 * is an agent's `request_secret`, answered with the value.
 */
export interface InboxSecretRequest {
  /** What `secret.answer` names. */
  id: string
  kind: 'value' | 'approve'
  projectId: string
  taskId: string
  /** The env var (`OPENAI_API_KEY`) or, for an approval, a file secret's name. */
  name: string
  /** Why the agent needs it, in its words; an approval's says what it is. */
  reason: string
  /** `value`: where the value is written, relative to the task's folder. */
  file?: string
  /** `approve`: a file secret's target. */
  target?: string
  /** `value`: the project has a value saved under `name` (answer `saved`). */
  saved?: true
  /** `value`: false when the host can't keep the value now (Remember is off). */
  canRemember?: false
  createdAt: number
}

/** One claude.ai login's plan windows, as the desktop's hosts last read them (§4.4 `limits`). */
export interface InboxPlanLimit {
  /** The login's email. */
  account: string
  /** `max`, `pro`, `team`… as Claude Code reports it. */
  plan?: string
  fiveHour?: ChatViewLimitWindow
  sevenDay?: ChatViewLimitWindow
  /** Per-model weekly windows (Fable…), in claude.ai's order. */
  models?: ChatViewModelLimitWindow[]
}

export interface ReqMessage {
  t: 'req'
  id: number
  /** Kept as a string: an unknown op must still be answered with `unsupported`. */
  op: string
  /** Op-specific raw JSON (§6.3); absent when the req carries none. Validate with e.g. `parseChatParams`. */
  params?: unknown
}

export interface ResOkMessage {
  t: 'res'
  id: number
  ok: true
  /** Op-specific; for `inbox.get` run it through `parseInbox`. */
  result: unknown
}

export interface ResErrMessage {
  t: 'res'
  id: number
  ok: false
  error: { code: string; message: string }
}

export interface InboxEvent {
  t: 'evt'
  e: 'inbox'
  seq: number
  inbox: Inbox
}

export type PairingStatus = 'accepted' | 'rejected' | 'revoked'

export interface PairingEvent {
  t: 'evt'
  e: 'pairing'
  status: PairingStatus
}

export type ResMessage = ResOkMessage | ResErrMessage
export type EvtMessage = InboxEvent | PairingEvent | ChatViewEvent
export type AppMessage = ReqMessage | ResMessage | EvtMessage

export const AppOp = {
  InboxGet: 'inbox.get',
  ChatOpen: ChatOp.Open,
  ChatClose: ChatOp.Close,
  ChatEarlier: ChatOp.Earlier,
  ChatSend: ChatOp.Send,
  ChatAnswer: ChatOp.Answer,
  ChatInterrupt: ChatOp.Interrupt,
  ChatDetail: ChatOp.Detail,
  TaskNew: TASK_NEW_OP,
  TaskClose: TASK_CLOSE_OP,
  TabClose: TAB_CLOSE_OP,
  PinSet: PIN_SET_OP,
  FolderUpdate: FOLDER_UPDATE_OP,
  TaskTitles: TASK_TITLES_OP,
  TaskRename: TASK_RENAME_OP,
  QueueUpdate: QUEUE_UPDATE_OP,
  QueueRun: QUEUE_RUN_OP,
  ScheduleUpdate: SCHEDULE_UPDATE_OP,
  ScheduleRun: SCHEDULE_RUN_OP,
  TaskTriage: TASK_TRIAGE_OP,
  TaskLand: TASK_LAND_OP,
  TaskDraftStart: TASK_DRAFT_START_OP,
  TaskWorktreeCancel: TASK_WORKTREE_CANCEL_OP,
  ProjectSecretsList: PROJECT_SECRETS_LIST_OP,
  ProjectSecretsSetValue: PROJECT_SECRETS_SET_VALUE_OP,
  ProjectSecretsSetFile: PROJECT_SECRETS_SET_FILE_OP,
  ProjectSecretsDelete: PROJECT_SECRETS_DELETE_OP,
  ProjectSecretsSetConfirm: PROJECT_SECRETS_SET_CONFIRM_OP,
  ProjectSecretsImportCandidates: PROJECT_SECRETS_IMPORT_CANDIDATES_OP,
  ProjectSecretsImport: PROJECT_SECRETS_IMPORT_OP,
  SecretAnswer: SECRET_ANSWER_OP,
  StreamNew: STREAM_NEW_OP,
  StreamRun: STREAM_RUN_OP,
  StreamLogs: STREAM_LOGS_OP,
  StreamPushStatus: STREAM_PUSH_STATUS_OP,
  StreamPush: STREAM_PUSH_OP,
  StreamCommandsGet: STREAM_COMMANDS_GET_OP,
  StreamCommandsSet: STREAM_COMMANDS_SET_OP,
  StreamCommandsSuggest: STREAM_COMMANDS_SUGGEST_OP,
  ProjectNew: PROJECT_NEW_OP,
  BranchesList: BRANCHES_LIST_OP,
  TokensUsage: TOKENS_USAGE_OP,
  ChatSettings: CHAT_SETTINGS_OP,
  ChatArtifact: CHAT_ARTIFACT_OP,
  ChatImage: CHAT_IMAGE_OP,
  ChatCommands: CHAT_COMMANDS_OP,
  ChatBtw: CHAT_BTW_OP,
  ChatBash: CHAT_BASH_OP,
  ChatFork: CHAT_FORK_OP,
  ChatSearch: CHAT_SEARCH_OP,
  ChatQueue: CHAT_QUEUE_OP,
  ChatTaskStop: CHAT_TASK_STOP_OP,
  ChatPermissions: CHAT_PERMISSIONS_OP,
  ChatPermissionsUpdate: CHAT_PERMISSIONS_UPDATE_OP,
  ChatPlugins: CHAT_PLUGINS_OP,
  ChatPluginsChange: CHAT_PLUGINS_CHANGE_OP,
  ChatCodexPermissions: CHAT_CODEX_PERMISSIONS_OP,
  ChatCodexPermissionsUpdate: CHAT_CODEX_PERMISSIONS_UPDATE_OP,
  PushRegister: PushOp.Register,
  PushUnregister: PushOp.Unregister
} as const

/** `res.error.code` values (M1 + §6.3). Unknown codes from a newer peer are still strings. */
export const AppErrorCode = {
  Unsupported: 'unsupported',
  BadRequest: 'bad-request',
  NotAuthorized: 'not-authorized',
  Internal: 'internal',
  /** Unknown tab or item, a hidden project's tab, or a tab that isn't claude-chat. */
  NotFound: 'not-found',
  /** The prompt was already answered (or never existed). */
  Gone: 'gone'
} as const

const PAIR_KINDS: readonly string[] = ['pair', 'resume']
const RESULTS: readonly string[] = ['ok', 'pending', 'rejected', 'incompatible', 'unknown-device']
const STATUSES: readonly string[] = ['working', 'attention', 'exited', 'idle']
const PAIRING_STATUSES: readonly string[] = ['accepted', 'rejected', 'revoked']

type Obj = Record<string, unknown>

function fail(message: string): never {
  throw new ProtocolError(message)
}

function obj(value: unknown, what: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${what} must be an object`)
  return value as Obj
}

function arr(o: Obj, key: string): unknown[] {
  const value = o[key]
  if (!Array.isArray(value)) fail(`${key} must be an array`)
  return value
}

function str(o: Obj, key: string): string {
  const value = o[key]
  if (typeof value !== 'string') fail(`${key} must be a string`)
  return value
}

function int(o: Obj, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(`${key} must be a non-negative integer`)
  return value
}

/** Optional fields: absent and `null` both mean "not set". */
function optInt(o: Obj, key: string): number | undefined {
  return o[key] === undefined || o[key] === null ? undefined : int(o, key)
}

function optStr(o: Obj, key: string): string | undefined {
  return o[key] === undefined || o[key] === null ? undefined : str(o, key)
}

function oneOf<T extends string>(o: Obj, key: string, allowed: readonly string[]): T {
  const value = str(o, key)
  if (!allowed.includes(value)) fail(`${key} has an unknown value`)
  return value as T
}

function b64u32(o: Obj, key: string): string {
  const value = str(o, key)
  let length: number
  try {
    length = b64uDecode(value).length
  } catch {
    fail(`${key} must be base64url`)
  }
  if (length !== 32) fail(`${key} must be 32 bytes`)
  return value
}

/** Accepts the raw JSON text or its UTF-8 bytes (what comes out of Noise). */
function parseJson(input: string | Uint8Array): Obj {
  const text = typeof input === 'string' ? input : utf8Decode(input)
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (err) {
    throw new ProtocolError('payload is not JSON', { cause: err })
  }
  return obj(value, 'payload')
}

function features(o: Obj): string[] {
  if (o.features === undefined) return []
  return arr(o, 'features').filter((f): f is string => typeof f === 'string')
}

function versionOf(o: Obj): VersionInfo {
  const v = int(o, 'v')
  const min = int(o, 'min')
  if (v < 1 || min < 1 || min > v) fail('invalid protocol version range')
  return { v, min }
}

/**
 * Just `{ v, min }` from a handshake payload. The desktop negotiates on this before
 * `parsePhoneHello`, so a phone speaking a future shape still gets a clean `incompatible`.
 */
export function parseHelloVersion(input: string | Uint8Array): VersionInfo {
  return versionOf(parseJson(input))
}

export function parsePhoneHello(input: string | Uint8Array): PhoneHello {
  const o = parseJson(input)
  const hello: PhoneHello = {
    ...versionOf(o),
    app: str(o, 'app'),
    features: features(o),
    kind: oneOf<PairKind>(o, 'kind', PAIR_KINDS),
    deviceName: str(o, 'deviceName'),
    ed: b64u32(o, 'ed')
  }
  if (hello.kind === 'pair') hello.proof = b64u32(o, 'proof')
  return hello
}

/** An unknown `result` throws: the phone can only treat it as a failed handshake anyway. */
export function parseDesktopHello(input: string | Uint8Array): DesktopHello {
  const o = parseJson(input)
  return {
    ...versionOf(o),
    app: str(o, 'app'),
    features: features(o),
    desktopName: str(o, 'desktopName'),
    result: oneOf<HandshakeResult>(o, 'result', RESULTS)
  }
}

function parseTab(value: unknown): InboxTab {
  const o = obj(value, 'tab')
  const tab: InboxTab = {
    id: str(o, 'id'),
    type: str(o, 'type'),
    title: str(o, 'title'),
    status: parseStatus(o)
  }
  const since = optInt(o, 'since')
  if (since !== undefined) tab.since = since
  const activity = optStr(o, 'activity')
  if (activity !== undefined) tab.activity = activity
  const topic = optStr(o, 'topic')
  if (topic !== undefined) tab.topic = topic
  if (o.chat === true) tab.chat = true
  return tab
}

function parseStatus(o: Obj): InboxTabStatus {
  const status = str(o, 'status')
  // A status this build doesn't know is shown as idle rather than dropping the row.
  return STATUSES.includes(status) ? (status as InboxTabStatus) : 'idle'
}

function parseTask(value: unknown): InboxTask {
  const o = obj(value, 'task')
  const task: InboxTask = {
    id: str(o, 'id'),
    name: str(o, 'name'),
    streamId: str(o, 'streamId'),
    streamName: str(o, 'streamName'),
    status: parseStatus(o),
    tabs: arr(o, 'tabs').map(parseTab)
  }
  const since = optInt(o, 'since')
  if (since !== undefined) task.since = since
  const activity = optStr(o, 'activity')
  if (activity !== undefined) task.activity = activity
  const lastInteractedAt = optInt(o, 'lastInteractedAt')
  if (lastInteractedAt !== undefined) task.lastInteractedAt = lastInteractedAt
  const attentionAt = optInt(o, 'attentionAt')
  if (attentionAt !== undefined) task.attentionAt = attentionAt
  const eventAt = optInt(o, 'eventAt')
  if (eventAt !== undefined) task.eventAt = eventAt
  if (o.unread === true) task.unread = true
  const snoozedUntil = optInt(o, 'snoozedUntil')
  if (snoozedUntil !== undefined) task.snoozedUntil = snoozedUntil
  if (o.snoozeUntilAttention === true) task.snoozeUntilAttention = true
  const branch = optStr(o, 'branch')
  if (branch !== undefined) task.branch = branch
  if (o.landing !== undefined && o.landing !== null) task.landing = parseTaskLanding(o.landing)
  const scheduled = optStr(o, 'scheduled')
  if (scheduled !== undefined) task.scheduled = scheduled
  if (o.finished !== undefined && o.finished !== null) {
    const f = obj(o.finished, 'finished')
    const summary = optStr(f, 'summary')
    task.finished = { at: int(f, 'at'), ...(summary !== undefined ? { summary } : {}) }
  }
  const parentTaskId = optStr(o, 'parentTaskId')
  if (parentTaskId !== undefined) task.parentTaskId = parentTaskId
  if (o.children !== undefined && o.children !== null) {
    const c = obj(o.children, 'children')
    task.children = { total: int(c, 'total'), done: int(c, 'done'), working: int(c, 'working'), needsYou: int(c, 'needsYou') }
  }
  if (o.waiting === true) task.waiting = true
  if (o.draft !== undefined && o.draft !== null) {
    const d = obj(o.draft, 'draft')
    const draft: InboxTaskDraft = { prompt: str(d, 'prompt'), agent: str(d, 'agent'), at: int(d, 'at') }
    const model = optStr(d, 'model')
    if (model !== undefined) draft.model = model
    if (d.autopilot === true) draft.autopilot = true
    const proposedBy = optStr(d, 'proposedBy')
    if (proposedBy !== undefined) draft.proposedBy = proposedBy
    task.draft = draft
  }
  if (o.worktree !== undefined && o.worktree !== null) {
    const w = obj(o.worktree, 'worktree')
    const worktree: InboxTaskWorktree = { state: str(w, 'state') }
    const percent = optInt(w, 'percent')
    if (percent !== undefined) worktree.percent = percent
    if (w.cancelling === true) worktree.cancelling = true
    const error = optStr(w, 'error')
    if (error !== undefined) worktree.error = error
    task.worktree = worktree
  }
  return task
}

function parseStream(value: unknown): InboxStream {
  const o = obj(value, 'stream')
  const stream: InboxStream = { id: str(o, 'id'), name: str(o, 'name') }
  if (o.main === true) stream.main = true
  const branch = optStr(o, 'branch')
  if (branch !== undefined) stream.branch = branch
  if (o.queueAutoRun === true) stream.queueAutoRun = true
  const queueTaskId = optStr(o, 'queueTaskId')
  if (queueTaskId !== undefined) stream.queueTaskId = queueTaskId
  const runCommand = optStr(o, 'runCommand')
  if (runCommand !== undefined) stream.runCommand = runCommand
  // A status from a newer desktop: no run to show, rather than no inbox.
  if (o.run !== undefined && o.run !== null && !unknownRunStatus(o.run)) {
    stream.run = parseStreamRun(o.run)
  }
  if (o.commands !== undefined && o.commands !== null) {
    stream.commands = arr(o, 'commands').map((value) => {
      const c = obj(value, 'command')
      return { id: str(c, 'id'), name: str(c, 'name'), command: str(c, 'command') }
    })
  }
  if (o.runs !== undefined && o.runs !== null) {
    stream.runs = arr(o, 'runs').filter((value) => !unknownRunStatus(value)).map((value) => {
      const r = obj(value, 'run')
      return { ...parseStreamRun(r), commandId: str(r, 'commandId'), name: str(r, 'name'), command: str(r, 'command') }
    })
  }
  return stream
}

function unknownRunStatus(value: unknown): boolean {
  return isObj(value) && typeof value.status === 'string' && !RUN_STATUSES.includes(value.status)
}

const RUN_STATUSES: readonly string[] = ['running', 'exited', 'stopped']

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseStreamRun(value: unknown): InboxStreamRun {
  const o = obj(value, 'run')
  const run: InboxStreamRun = { status: oneOf(o, 'status', RUN_STATUSES), startedAt: int(o, 'startedAt') }
  const endedAt = optInt(o, 'endedAt')
  if (endedAt !== undefined) run.endedAt = endedAt
  const exitCode = o.exitCode
  if (exitCode !== undefined && exitCode !== null) {
    if (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode)) fail('exitCode must be an integer')
    run.exitCode = exitCode
  }
  const taskId = optStr(o, 'taskId')
  if (taskId) run.taskId = taskId
  return run
}

function parseQueuedPrompt(value: unknown): InboxQueuedPrompt {
  const o = obj(value, 'queued prompt')
  return { id: str(o, 'id'), text: str(o, 'text'), streamId: str(o, 'streamId') }
}

function parseSchedule(value: unknown): InboxSchedule | null {
  const o = obj(value, 'schedule')
  // A unit from a newer desktop: leave that schedule out rather than the inbox.
  if (typeof o.unit === 'string' && !(SCHEDULE_UNITS as readonly string[]).includes(o.unit)) return null
  const schedule: InboxSchedule = {
    id: str(o, 'id'),
    name: str(o, 'name'),
    prompt: str(o, 'prompt'),
    every: int(o, 'every'),
    unit: oneOf(o, 'unit', SCHEDULE_UNITS),
    nextRunAt: int(o, 'nextRunAt')
  }
  if (schedule.every < 1) fail('every must be at least 1')
  const streamId = optStr(o, 'streamId')
  if (streamId !== undefined) schedule.streamId = streamId
  if (o.paused === true) schedule.paused = true
  if (o.lastRun !== undefined && o.lastRun !== null) {
    const r = obj(o.lastRun, 'lastRun')
    if (typeof r.outcome !== 'string' || (SCHEDULE_RUN_OUTCOMES as readonly string[]).includes(r.outcome)) {
      const run: InboxScheduleRun = { at: int(r, 'at'), outcome: oneOf(r, 'outcome', SCHEDULE_RUN_OUTCOMES) }
      const taskId = optStr(r, 'taskId')
      if (taskId !== undefined) run.taskId = taskId
      const note = optStr(r, 'note')
      if (note !== undefined) run.note = note
      schedule.lastRun = run
    }
  }
  return schedule
}

function parseProject(value: unknown): InboxProject {
  const o = obj(value, 'project')
  const project: InboxProject = {
    id: str(o, 'id'),
    name: str(o, 'name'),
    remote: o.remote === true,
    streams: arr(o, 'streams').map(parseStream),
    tasks: arr(o, 'tasks').map(parseTask)
  }
  const emoji = optStr(o, 'emoji')
  if (emoji !== undefined) project.emoji = emoji
  const lastUsedAt = optInt(o, 'lastUsedAt')
  if (lastUsedAt !== undefined) project.lastUsedAt = lastUsedAt
  const lastStreamId = optStr(o, 'lastStreamId')
  if (lastStreamId !== undefined) project.lastStreamId = lastStreamId
  if (o.queue !== undefined && o.queue !== null) {
    const queue = arr(o, 'queue').map(parseQueuedPrompt)
    if (queue.length > 0) project.queue = queue
  }
  if (o.schedules !== undefined && o.schedules !== null) {
    const schedules = arr(o, 'schedules').map(parseSchedule).filter((s): s is InboxSchedule => s !== null)
    if (schedules.length > 0) project.schedules = schedules
  }
  if (o.missingFolder === true) project.missingFolder = true
  if (o.moving === true) project.moving = true
  return project
}

function parseMove(value: unknown): InboxMove {
  const o = obj(value, 'move')
  const move: InboxMove = {
    id: str(o, 'id'),
    projectId: str(o, 'projectId'),
    projectName: str(o, 'projectName'),
    from: str(o, 'from'),
    to: str(o, 'to'),
    state: str(o, 'state'),
    updatedAt: int(o, 'updatedAt')
  }
  const percent = optInt(o, 'percent')
  if (percent !== undefined) move.percent = Math.min(percent, 100)
  const working = optInt(o, 'working')
  if (working !== undefined && working > 0) move.working = working
  const message = optStr(o, 'message')
  if (message !== undefined && message !== '') move.message = message
  return move
}

function parseSecretRequest(value: unknown): InboxSecretRequest {
  const o = obj(value, 'secret')
  const kind = str(o, 'kind') === 'approve' ? 'approve' as const : 'value' as const
  const request: InboxSecretRequest = {
    id: str(o, 'id'),
    kind,
    projectId: str(o, 'projectId'),
    taskId: str(o, 'taskId'),
    name: str(o, 'name'),
    reason: optStr(o, 'reason') ?? '',
    createdAt: int(o, 'createdAt')
  }
  const file = optStr(o, 'file')
  if (file) request.file = file
  const target = optStr(o, 'target')
  if (target) request.target = target
  if (o.saved === true) request.saved = true
  if (o.canRemember === false) request.canRemember = false
  return request
}

function parsePin(value: unknown): InboxPin {
  const o = obj(value, 'pin')
  const pin: InboxPin = { projectId: str(o, 'projectId') }
  const streamId = optStr(o, 'streamId')
  if (streamId !== undefined) pin.streamId = streamId
  const taskId = optStr(o, 'taskId')
  if (taskId !== undefined) pin.taskId = taskId
  return pin
}

function parseFolder(value: unknown): InboxFolder {
  const o = obj(value, 'folder')
  const folder: InboxFolder = {
    id: str(o, 'id'),
    name: str(o, 'name'),
    taskIds: arr(o, 'taskIds').map((id) => (typeof id === 'string' ? id : fail('folder.taskIds must be strings')))
  }
  if (o.collapsed === true) folder.collapsed = true
  return folder
}

function parsePlanLimit(value: unknown): InboxPlanLimit {
  const o = obj(value, 'limit')
  const account = str(o, 'account')
  if (account === '') fail('limit.account is empty')
  const limit: InboxPlanLimit = { account }
  const plan = optStr(o, 'plan')
  if (plan !== undefined) limit.plan = plan
  if (o.fiveHour !== undefined && o.fiveHour !== null) limit.fiveHour = parseLimitWindow(o.fiveHour)
  if (o.sevenDay !== undefined && o.sevenDay !== null) limit.sevenDay = parseLimitWindow(o.sevenDay)
  if (o.models !== undefined && o.models !== null) limit.models = parseModelLimitWindows(o.models)
  return limit
}

function parseAgent(value: unknown): InboxAgent {
  const o = obj(value, 'agent')
  const agent = str(o, 'agent')
  if (agent === '') fail('agent.agent is empty')
  const modes = arr(o, 'modes').map((mode) => {
    const m = obj(mode, 'mode')
    return { value: str(m, 'value'), label: str(m, 'label') }
  })
  const out: InboxAgent = { agent, modes }
  if (o.models !== undefined && o.models !== null) {
    const models = arr(o, 'models').map((model) => {
      const m = obj(model, 'model')
      const description = optStr(m, 'description')
      return { value: str(m, 'value'), label: str(m, 'label'), ...(description !== undefined ? { description } : {}) }
    })
    if (models.length > 0) out.models = models
  }
  const defaultModel = optStr(o, 'defaultModel')
  if (defaultModel) out.defaultModel = defaultModel
  return out
}

/** Validates an `Inbox` value (already-parsed JSON, e.g. `res.result` or `evt.inbox`). */
export function parseInbox(value: unknown): Inbox {
  const o = obj(value, 'inbox')
  const desktop = obj(o.desktop, 'desktop')
  const inbox: Inbox = {
    desktop: { id: str(desktop, 'id'), name: str(desktop, 'name') },
    generatedAt: int(o, 'generatedAt'),
    projects: arr(o, 'projects').map(parseProject)
  }
  if (o.pinned !== undefined && o.pinned !== null) {
    const pinned = arr(o, 'pinned').map(parsePin)
    if (pinned.length > 0) inbox.pinned = pinned
  }
  if (o.folders !== undefined && o.folders !== null) {
    const folders = arr(o, 'folders').map(parseFolder)
    if (folders.length > 0) inbox.folders = folders
  }
  if (o.limits !== undefined && o.limits !== null) {
    const limits = arr(o, 'limits').map(parsePlanLimit)
    if (limits.length > 0) inbox.limits = limits
  }
  if (o.codexLimits !== undefined && o.codexLimits !== null) {
    const codexLimits = arr(o, 'codexLimits').map(parsePlanLimit)
    if (codexLimits.length > 0) inbox.codexLimits = codexLimits
  }
  if (o.agents !== undefined && o.agents !== null) {
    const agents = arr(o, 'agents').map(parseAgent)
    if (agents.length > 0) inbox.agents = agents
  }
  if (o.moves !== undefined && o.moves !== null) {
    const moves = arr(o, 'moves').map(parseMove)
    if (moves.length > 0) inbox.moves = moves
  }
  if (o.secrets !== undefined && o.secrets !== null) {
    const secrets = arr(o, 'secrets').map(parseSecretRequest)
    if (secrets.length > 0) inbox.secrets = secrets
  }
  return inbox
}

/**
 * Parses one decrypted transport message. Returns `null` for a message this build
 * doesn't know (unknown `t`, or `evt` with an unknown `e`), which the caller ignores.
 * A `req` with an unknown `op` parses normally; answer it with `unsupported`.
 * Throws ProtocolError when a known message is malformed.
 */
export function parseAppMessage(input: string | Uint8Array): AppMessage | null {
  const o = parseJson(input)
  switch (o.t) {
    case 'req': {
      const req: ReqMessage = { t: 'req', id: int(o, 'id'), op: str(o, 'op') }
      if (o.params !== undefined && o.params !== null) req.params = o.params
      return req
    }
    case 'res': {
      const id = int(o, 'id')
      if (o.ok === true) return { t: 'res', id, ok: true, result: o.result ?? null }
      if (o.ok === false) {
        const error = obj(o.error, 'error')
        return { t: 'res', id, ok: false, error: { code: str(error, 'code'), message: optStr(error, 'message') ?? '' } }
      }
      return fail('ok must be a boolean')
    }
    case 'evt':
      switch (o.e) {
        case 'inbox':
          return { t: 'evt', e: 'inbox', seq: int(o, 'seq'), inbox: parseInbox(o.inbox) }
        case 'pairing':
          return { t: 'evt', e: 'pairing', status: oneOf<PairingStatus>(o, 'status', PAIRING_STATUSES) }
        case 'chat':
          return parseChatViewEvent(o)
        default:
          return null
      }
    default:
      return null
  }
}

/** Handshake payloads and app messages all go out as compact UTF-8 JSON. */
export function encodeJson(value: PhoneHello | DesktopHello | AppMessage): Uint8Array {
  return utf8Encode(JSON.stringify(value))
}

export type VersionNegotiation =
  | { ok: true; version: number }
  /** `update` names the side that is too old ("Update DevTool" vs "Update the app"). */
  | { ok: false; update: 'local' | 'remote' }

/** §4.3: chosen = min(v); incompatible when chosen < max(min). */
export function negotiateVersion(local: VersionInfo, remote: VersionInfo): VersionNegotiation {
  const version = Math.min(local.v, remote.v)
  if (version >= Math.max(local.min, remote.min)) return { ok: true, version }
  return { ok: false, update: local.v < remote.min ? 'local' : 'remote' }
}
