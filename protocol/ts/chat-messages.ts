import { ProtocolError } from './errors.ts'

/**
 * M2 chat (SPEC.md §6.2–§6.4): the chat view model the phone renders, the `chat.*`
 * ops' params and results, and the `evt chat` diff. Parsers are tolerant the same way
 * as M1's: unknown fields are dropped, `null` optional fields are absent, and an item
 * or prompt of a kind this build doesn't know comes back as `kind: 'unknown'` (shown
 * as "Needs a newer app") instead of failing the whole message.
 */

export const ChatOp = {
  Open: 'chat.open',
  Close: 'chat.close',
  Earlier: 'chat.earlier',
  Send: 'chat.send',
  Answer: 'chat.answer',
  Interrupt: 'chat.interrupt',
  Detail: 'chat.detail'
} as const
export type ChatOpName = (typeof ChatOp)[keyof typeof ChatOp]
export const CHAT_OPS: readonly string[] = Object.values(ChatOp)

/**
 * `task.new` (SPEC.md §8.4): a new task in one of a project's streams (absent: the
 * stream the project was last used in), with one claude-chat tab that starts on
 * `prompt`. It names no tab, so it has parsers of its own. (It replaced `chat.new`,
 * §8.2, which is retired.)
 */
export const TASK_NEW_OP = 'task.new'
/** The handshake feature (§8.1) a desktop lists when it answers `task.new`. */
export const TASK_NEW_FEATURE = 'task.new'
/** The permission modes `task.new` may start Claude in (§8.4). */
export const TASK_NEW_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const
export type TaskNewMode = (typeof TASK_NEW_MODES)[number]

/**
 * The handshake feature (§8.1) a desktop lists when `task.new` takes `agent`
 * and its inbox lists `agents` (§4.4): the phone picks who does the task.
 */
export const TASK_AGENT_FEATURE = 'task.agent'
/** The agents `task.new` may start (§8.4), each with the modes it may start in. */
export const TASK_NEW_AGENT_MODES = {
  claude: TASK_NEW_MODES,
  codex: ['read-only', 'ask', 'ask-review', 'auto', 'full-access'],
  gemini: ['default', 'autoEdit', 'auto', 'plan', 'yolo'],
  vibe: ['ask', 'accept-edits', 'smart-approve', 'auto-approve'],
  pi: []
} as const satisfies Record<string, readonly string[]>
export type TaskNewAgent = keyof typeof TASK_NEW_AGENT_MODES
export const TASK_NEW_AGENTS = Object.keys(TASK_NEW_AGENT_MODES) as TaskNewAgent[]

/** The modes `chat.settings` may switch to (§8.5): Claude's, a Codex chat's presets, and a Vibe chat's policies. */
export const CHAT_SETTINGS_MODES = [...TASK_NEW_MODES, 'read-only', 'ask', 'ask-review', 'full-access', 'accept-edits', 'smart-approve', 'auto-approve'] as const
export type ChatSettingsMode = (typeof CHAT_SETTINGS_MODES)[number]

/**
 * The handshake feature (§8.1) a desktop lists when `chat.send` and `task.new`
 * take `images`: pictures sent with the message, as the desktop composer
 * attaches them.
 */
export const SEND_IMAGES_FEATURE = 'send.images'

/** A picture a phone sends with a message (§6.3, §8.4). */
export interface SentImage { mediaType: string; data: string }
/**
 * The handshake feature (§8.1) a desktop lists when `task.new` takes `start`:
 * what a task does when another agent already works in its folder.
 */
export const TASK_BUSY_FEATURE = 'task.busy'

/**
 * The handshake feature (§8.1) a desktop lists when `task.new` takes
 * `streamFolder`: the task works in its stream's folder although the stream
 * gives task worktrees.
 */
export const TASK_FOLDER_FEATURE = 'task.folder'

/**
 * The handshake feature (§8.1) a desktop lists when `task.new` takes `model`
 * and its inbox's `agents` list `models` (§4.4).
 */
export const TASK_MODEL_FEATURE = 'task.model'

/**
 * `task.new`'s `start` (§8.4): `queue` waits until no other agent works in the
 * task's folder, `worktree` gives a `main` task a worktree of its own with
 * main's task worktrees off. Absent, the task starts in its stream's folder now.
 */
export const TASK_NEW_STARTS = ['queue', 'worktree'] as const
export type TaskNewStart = (typeof TASK_NEW_STARTS)[number]

export interface TaskNewParams {
  projectId: string
  streamId?: string
  prompt: string
  /** `task.agent`: who does the task (absent: Claude). */
  agent?: TaskNewAgent
  /** One of the agent's modes ({@link TASK_NEW_AGENT_MODES}); absent: the agent's own default. */
  mode?: string
  /** `task.model`: one of the agent's `models` (§4.4); absent: the desktop's default for the agent. */
  model?: string
  images?: SentImage[]
  start?: TaskNewStart
  /** `task.folder`: no worktree of its own; the task works in its stream's folder. */
  streamFolder?: true
}
export interface TaskNewResult { taskId: string; tabId: string }

/**
 * `task.close` (SPEC.md §8.7): archive a task to its stream's Done row, as the
 * desktop sidebar's Close task does. A working agent or unsaved editor is reported
 * instead, until the phone resends with the matching flag.
 */
export const TASK_CLOSE_OP = 'task.close'
/** The handshake feature (§8.1) a desktop lists when it answers `task.close`. */
export const TASK_CLOSE_FEATURE = 'task.close'
/**
 * The handshake feature (§8.1) a desktop lists when `task.close` takes `ask` and
 * `mode`: the desktop's close question and its Keep branch and Discard (§8.7).
 */
export const TASK_CLOSE_CHOICE_FEATURE = 'task.close.choice'
/** Why `task.close` left a task open (§8.7), in the order the desktop checks. */
export const TASK_CLOSE_BLOCKERS = ['working', 'unsaved'] as const
export type TaskCloseBlocker = (typeof TASK_CLOSE_BLOCKERS)[number]
/**
 * How a task with a worktree of its own closes (§8.7): `land` lands it into its
 * stream, `keep` keeps its branch without landing, `discard` deletes the branch
 * and its uncommitted work.
 */
export const TASK_CLOSE_MODES = ['land', 'keep', 'discard'] as const
export type TaskCloseMode = (typeof TASK_CLOSE_MODES)[number]

export interface TaskCloseParams {
  taskId: string
  stopWorking?: boolean
  discardUnsaved?: boolean
  /** Answer with the desktop's close question instead of landing straight away. */
  ask?: boolean
  mode?: TaskCloseMode
  /**
   * `task.children` (§8.26): what happens to the tasks it started that still
   * work. `stop` stops and closes them all (nothing lands); `keep`, or absent,
   * leaves them running as top-level tasks.
   */
  children?: TaskCloseChildren
}
export const TASK_CLOSE_CHILDREN = ['stop', 'keep'] as const
export type TaskCloseChildren = typeof TASK_CLOSE_CHILDREN[number]
/**
 * Tasks started by another task (SPEC.md §8.26): `parentTaskId`, `children` and
 * `waiting` on inbox tasks, and `children` on `task.close`.
 */
export const TASK_CHILDREN_FEATURE = 'task.children'
/**
 * The desktop's close question for a task with a worktree of its own (§8.7):
 * what landing would take, and why Land & close can't run now when it can't.
 */
export interface TaskCloseQuestion { message: string; landBlocked?: string }
/**
 * `landing` (version 3): a task with a worktree of its own didn't land into its
 * stream, so it stays open with that landing state (§8.7, §8.15). `question`
 * answers `ask`.
 */
export type TaskCloseResult =
  | { closed: true }
  | { closed: false; blocker: TaskCloseBlocker }
  | { closed: false; landing: TaskLanding }
  | { closed: false; question: TaskCloseQuestion }

/**
 * A task's landing into its stream (SPEC.md §4.4 `landing`, version 3): running, or
 * stopped on a conflict or on the stream's local changes, or with the task's agent
 * asked to fix the conflict. `state` stays an open string, so a newer desktop's
 * state still parses; the phone offers no buttons for one it doesn't know.
 */
export const TASK_LANDING_STATES = ['landing', 'conflict', 'blocked', 'fixing'] as const
/** What the landing was asked for: `close` (the default), `land` (keep the task open), `update` (rebase only). */
export const TASK_LANDING_INTENTS = ['close', 'land', 'update'] as const
export type TaskLandingIntent = (typeof TASK_LANDING_INTENTS)[number]
/** Caps on the wire: the first `files`, and git's `message`. */
export const TaskLandingLimits = { files: 20, message: 1000 } as const

export interface TaskLanding {
  state: string
  intent?: TaskLandingIntent
  /** The conflicted files (`conflict`, `fixing`) or the stream's files in the way (`blocked`), the first 20. */
  files?: string[]
  /** How many there are in all; present with `files`. */
  fileCount?: number
  /** Git's reason (`blocked`), at most 1000 characters. */
  message?: string
  /** `blocked`: how many of the files in the way are untracked in the stream's worktree, which `set-aside` moves away. */
  untracked?: number
}

/**
 * `task.land` (SPEC.md §8.15): a stopped landing's buttons. `fix-with-agent` asks the
 * task's agent to resolve the conflict, `abort` undoes the rebase (the task stays
 * open), `retry` picks the landing up again, `set-aside` moves a blocked landing's
 * untracked files out of the stream's worktree first.
 */
export const TASK_LAND_OP = 'task.land'
/** The handshake feature (§8.1) a desktop lists when it answers `task.land` and sends `landing` and a task's `branch` (§4.4). */
export const TASK_LAND_FEATURE = 'task.land'
export const TASK_LAND_ACTIONS = ['fix-with-agent', 'abort', 'retry', 'set-aside'] as const
export type TaskLandAction = (typeof TASK_LAND_ACTIONS)[number]
/** What a `task.land` came to (§8.15). */
export const TASK_LAND_STATUSES = ['landed', 'updated', 'nothing', 'aborted', 'fixing', 'conflict', 'blocked', 'working'] as const
export type TaskLandStatus = (typeof TASK_LAND_STATUSES)[number]

export interface TaskLandParams { taskId: string; action: TaskLandAction }
export interface TaskLandResult {
  status: TaskLandStatus
  /** The landing finished a close: the task moved to its stream's Done row. */
  closed?: true
  /** The task's landing now (`fixing`, `conflict`, `blocked`). */
  landing?: TaskLanding
}

/**
 * `task.draft.start` (SPEC.md §8.31): start a draft task (`draft` on its inbox task)
 * with `prompt`, the draft's as the user left it.
 */
export const TASK_DRAFT_START_OP = 'task.draft.start'
/** The handshake feature (§8.1) a desktop lists when it sends `draft` (§4.4) and answers `task.draft.start`. */
export const TASK_DRAFT_FEATURE = 'task.draft'
/** The longest prompt `task.draft.start` takes. */
export const TASK_DRAFT_PROMPT_LIMIT = 20000

export interface TaskDraftStartParams { taskId: string; prompt: string }

/** Stops making a task's worktree, or its setup (SPEC.md §8.37). Its result is `{}`. */
export const TASK_WORKTREE_CANCEL_OP = 'task.worktree.cancel'
/** The handshake feature (§8.1) a desktop lists when it sends `worktree` (§4.4) and answers `task.worktree.cancel`. */
export const TASK_WORKTREE_FEATURE = 'task.worktree'

export interface TaskWorktreeCancelParams { taskId: string }

/**
 * Project secrets (SPEC.md §8.32): the named values and files a project's host
 * gives every task of the project. The phone edits them write-only: names,
 * kinds, targets and flags come back, never a value.
 */
export const PROJECT_SECRETS_LIST_OP = 'project.secrets.list'
export const PROJECT_SECRETS_SET_VALUE_OP = 'project.secrets.setValue'
export const PROJECT_SECRETS_SET_FILE_OP = 'project.secrets.setFile'
export const PROJECT_SECRETS_DELETE_OP = 'project.secrets.delete'
export const PROJECT_SECRETS_SET_CONFIRM_OP = 'project.secrets.setConfirm'
export const PROJECT_SECRETS_IMPORT_CANDIDATES_OP = 'project.secrets.importCandidates'
export const PROJECT_SECRETS_IMPORT_OP = 'project.secrets.import'
/** The handshake feature (§8.1) a host lists when it answers the seven. */
export const PROJECT_SECRETS_FEATURE = 'project.secrets'

/**
 * `secret.answer` (SPEC.md §8.32): the phone answers an open secret prompt the
 * inbox lists (`secrets`): Allow or Deny a Confirm each use secret, or type
 * the value an agent's `request_secret` asks for.
 */
export const SECRET_ANSWER_OP = 'secret.answer'
/** The handshake feature (§8.1) a host lists when its inbox carries `secrets` and it answers `secret.answer`. */
export const SECRET_ANSWER_FEATURE = 'secret.answer'

export const ProjectSecretLimits = {
  /** A value secret's bytes (UTF-16 code units on the wire). */
  value: 64 * 1024,
  /** A file secret's bytes, before base64. */
  file: 1024 * 1024,
  /** A name: an env var (`OPENAI_API_KEY`) or a file's slug (`aws-credentials`). */
  name: 128,
  /** A file's target path. */
  target: 1024,
  /** Picks per import. */
  picks: 200
} as const

export interface ProjectSecretsParams { projectId: string }
/** One secret as the phone sees it: everything but the value. */
export interface ProjectSecretEntry {
  name: string
  kind: 'value' | 'file'
  /** A file's target: `~/.aws/credentials` or `config/master.key`. */
  target?: string
  /** Confirm each use. */
  confirm: boolean
  size: number
  savedAt: number
  savedBy?: string
}
export interface ProjectSecretsListResult {
  secrets: ProjectSecretEntry[]
  /** The host can encrypt secrets now. */
  canSave: boolean
  /** The host's switches; read-only on the phone. */
  settings: { deliver: boolean; confirmNew: boolean }
}
export interface ProjectSecretsSetValueParams { projectId: string; name: string; value: string; confirm?: boolean }
/** `content` is the file, base64 (standard alphabet). */
export interface ProjectSecretsSetFileParams { projectId: string; name: string; target: string; content: string; confirm?: boolean }
export interface ProjectSecretsSetResult { secret: ProjectSecretEntry }
export interface ProjectSecretsDeleteParams { projectId: string; name: string }
export interface ProjectSecretsSetConfirmParams { projectId: string; name: string; confirm: boolean }
export interface ProjectSecretImportCandidateEntry { path: string; target: string; name: string; size: number; tooBig: boolean }
export interface ProjectSecretsImportCandidatesResult { candidates: ProjectSecretImportCandidateEntry[] }
export interface ProjectSecretsImportParams { projectId: string; picks: Array<{ target: string; name?: string }> }
export interface ProjectSecretsImportResult { imported: ProjectSecretEntry[]; errors: Array<{ target: string; error: string }> }

export type SecretAnswerReply =
  | { kind: 'allow' }
  | { kind: 'decline' }
  /** The value the project already has saved under that name (the request's `saved`). */
  | { kind: 'saved' }
  /** `remember` (default true) keeps it as a project secret on the host. */
  | { kind: 'value'; value: string; remember: boolean }
export interface SecretAnswerParams { requestId: string; answer: SecretAnswerReply }

/** `tab.close` (SPEC.md §8.8): close one agent or terminal tab of a task. */
export const TAB_CLOSE_OP = 'tab.close'
/** The handshake feature (§8.1) a desktop lists when it answers `tab.close`. */
export const TAB_CLOSE_FEATURE = 'tab.close'

export interface TabCloseParams { tabId: string }

/**
 * `pin.set` (SPEC.md §8.10): pin or unpin a project, a stream when `streamId` is
 * set, or a task when `taskId` is set, in the desktop sidebar's Pinned list.
 */
export const PIN_SET_OP = 'pin.set'
/** The handshake feature (§8.1) a desktop lists when it answers `pin.set` and sends `pinned`. */
export const PIN_FEATURE = 'pin'

export interface PinSetParams { projectId: string; streamId?: string; taskId?: string; pinned: boolean }

/** `folder.update` (SPEC.md §8.35): one edit to the Inbox's folders. */
export const FOLDER_UPDATE_OP = 'folder.update'
/** The handshake feature (§8.1) a desktop lists when it answers `folder.update` and sends `folders`. */
export const FOLDERS_FEATURE = 'folders'
/** Longest folder name, in UTF-16 code units, after trimming and collapsing whitespace. */
export const FOLDER_NAME_LIMIT = 60
/** Most tasks one `add` files. */
export const FOLDER_ADD_TASKS_LIMIT = 100

export type FolderUpdateParams =
  /** A new folder at the end of the list, with `taskIds` moved into it. */
  | { action: 'add'; name: string; taskIds?: string[] }
  | { action: 'rename'; folderId: string; name: string }
  /** The folder goes; its tasks stay, back in the Inbox's groups. */
  | { action: 'remove'; folderId: string }
  /** Moves a task into `folderId`, out of the one it was in; without `folderId`, out of any. */
  | { action: 'file'; taskId: string; folderId?: string }

/** `folderId` is the folder the edit was about; absent for a `file` out of any folder. */
export interface FolderUpdateResult { folderId?: string }

/** `task.titles` and `task.rename` (SPEC.md §8.36): titles to pick from, and giving the task one. */
export const TASK_TITLES_OP = 'task.titles'
export const TASK_RENAME_OP = 'task.rename'
/** The handshake feature (§8.1) a desktop lists when it answers both. */
export const TASK_TITLES_FEATURE = 'task.titles'
/** Longest task name `task.rename` takes, in UTF-16 code units, after trimming and collapsing whitespace. */
export const TASK_RENAME_LIMIT = 200

export interface TaskTitlesParams { taskId: string }
/** Best first, at least one, none of them the task's name. */
export interface TaskTitlesResult { titles: string[] }
export interface TaskRenameParams { taskId: string; name: string }

/**
 * `task.triage` (SPEC.md §8.11): the desktop inbox's Mark read, Mark unread, Snooze
 * and Unsnooze, for one task.
 */
export const TASK_TRIAGE_OP = 'task.triage'
/** The handshake feature (§8.1) a desktop lists when it answers `task.triage` and sends the triage fields (§4.4). */
export const TASK_TRIAGE_FEATURE = 'task.triage'
export const TASK_TRIAGE_ACTIONS = ['read', 'unread', 'snooze', 'unsnooze'] as const
export type TaskTriageAction = (typeof TASK_TRIAGE_ACTIONS)[number]

/** A `snooze` carries exactly one of `until` and `untilAttention`; the other actions carry neither. */
export interface TaskTriageParams { taskId: string; action: TaskTriageAction; until?: number; untilAttention?: true }

/**
 * `stream.new` (SPEC.md §8.12): a new stream at the end of a project's list, as the
 * desktop's New stream dialog makes it: on a new worktree (`worktree: true`, branch
 * `branch` forked from `baseBranch`) or in the project folder.
 */
export const STREAM_NEW_OP = 'stream.new'
/** The handshake feature (§8.1) a desktop lists when it answers `stream.new`. */
export const STREAM_NEW_FEATURE = 'stream.new'

/**
 * `project.new` (SPEC.md §8.18): the desktop's + → New project…: a folder named
 * `name` in its projects folder, `git init` in it, and a project for it.
 */
export const PROJECT_NEW_OP = 'project.new'
/** The handshake feature (§8.1) a desktop lists when it answers `project.new`. */
export const PROJECT_NEW_FEATURE = 'project.new'

export interface ProjectNewParams { name: string }
export interface ProjectNewResult { projectId: string }

/**
 * `stream.run` and `stream.logs` (SPEC.md §8.19): a stream's app run, as the desktop's
 * Run / Stop / Restart and its logs view. The stream's `runCommand` and `run` (§4.4)
 * say whether it has one and how it is doing.
 */
export const STREAM_RUN_OP = 'stream.run'
export const STREAM_LOGS_OP = 'stream.logs'
/** The handshake feature (§8.1) a desktop lists when it answers `stream.run` and `stream.logs` and sends the run fields. */
export const STREAM_RUN_FEATURE = 'stream.run'
/** The handshake feature (§8.1) a desktop lists when `stream.run` takes `taskId` and a `run` carries it. */
export const STREAM_RUN_TASK_FEATURE = 'stream.run.task'
/** The handshake feature (§8.1) a desktop lists when streams carry `commands` and `runs`, and `stream.run` and `stream.logs` take `commandId`. */
export const STREAM_RUN_COMMANDS_FEATURE = 'stream.run.commands'
export const STREAM_RUN_ACTIONS = ['start', 'stop', 'restart'] as const
export type StreamRunAction = (typeof STREAM_RUN_ACTIONS)[number]

/**
 * `commandId`: which of the stream's commands (§8.19); absent means its first.
 * `taskId` (`start`, `restart`): run in that task's own worktree.
 */
export interface StreamRunParams { projectId: string; streamId: string; action: StreamRunAction; commandId?: string; taskId?: string }
export interface StreamLogsParams { projectId: string; streamId: string; commandId?: string }
/** The run's output, terminal escapes stripped, at most {@link ChatLimits.runLogs} characters from its end. */
export interface StreamLogsResult { text: string; truncated?: true }

/**
 * `stream.push.status` and `stream.push` (SPEC.md §8.29): pushing a stream's
 * branch to its remote, as the desktop stream menu's Push. Never forced.
 */
export const STREAM_PUSH_STATUS_OP = 'stream.push.status'
export const STREAM_PUSH_OP = 'stream.push'
/** The handshake feature (§8.1) a desktop lists when it answers both. */
export const STREAM_PUSH_FEATURE = 'stream.push'
export interface StreamPushParams { projectId: string; streamId: string }
/**
 * Where the stream's branch stands, against the remote-tracking refs as last
 * fetched. `remote` absent: the repo has none (nothing to push to). `upstream`
 * absent: the branch was never pushed.
 */
export interface StreamPushStatusResult { branch: string; remote?: string; upstream?: string; ahead: number; behind: number }
export const STREAM_PUSH_STATUSES = ['pushed', 'nothing', 'rejected', 'auth', 'no-remote', 'failed'] as const
export type StreamPushStatusValue = (typeof STREAM_PUSH_STATUSES)[number]
/** `message` is a line to show as it is; `upstream` comes with `pushed` and `nothing`, `commits` with `pushed`. */
export interface StreamPushResult { status: StreamPushStatusValue; message: string; upstream?: string; commits?: number }

/**
 * `stream.commands.get`, `.set` and `.suggest` (SPEC.md §8.21): the commands a
 * project or a stream runs (§8.19), as Project settings and a stream's Commands…
 * edit them, and Suggest with Claude. No `streamId` means the project's own list.
 */
export const STREAM_COMMANDS_GET_OP = 'stream.commands.get'
export const STREAM_COMMANDS_SET_OP = 'stream.commands.set'
export const STREAM_COMMANDS_SUGGEST_OP = 'stream.commands.suggest'
/** The handshake feature (§8.1) a desktop lists when it answers the three. */
export const STREAM_COMMANDS_FEATURE = 'stream.commands'

/** A saved command (§8.19): `id` is what runs are keyed by. */
export interface StreamCommand { id: string; name: string; command: string }
/** `stream.commands.get` and `stream.commands.suggest` params. */
export interface StreamCommandsParams { projectId: string; streamId?: string }
/** `inherited`: with `streamId`, the project's commands; absent when there are none. */
export interface StreamCommandsResult { commands: StreamCommand[]; inherited?: StreamCommand[] }
/** `id` keeps a command already in that list; without one it gets a fresh id. */
export interface StreamCommandsSetParams { projectId: string; streamId?: string; commands: Array<{ id?: string; name: string; command: string }> }
/** What Claude suggests; nothing is saved. */
export interface StreamCommandsSuggestResult { commands: Array<{ name: string; command: string }> }

/** `branch` and `baseBranch` are only kept with `worktree: true`. */
export interface StreamNewParams { projectId: string; name: string; worktree: boolean; branch?: string; baseBranch?: string }
export interface StreamNewResult { streamId: string }

/**
 * `queue.update` and `queue.run` (SPEC.md §8.16): Project Home's prompt queue. The
 * phone adds, edits, removes and reorders queued prompts, switches a stream's
 * auto-run, and starts one now as a new Claude chat task.
 */
export const QUEUE_UPDATE_OP = 'queue.update'
export const QUEUE_RUN_OP = 'queue.run'
/** The handshake feature (§8.1) a desktop lists when it answers both and sends `queue` (§4.4). */
export const QUEUE_FEATURE = 'queue'
export const QUEUE_ACTIONS = ['add', 'edit', 'remove', 'move', 'auto-run'] as const
export type QueueAction = (typeof QUEUE_ACTIONS)[number]

/**
 * Each action keeps only its own fields: `add` text and streamId?, `edit` itemId and
 * text, `remove` itemId, `move` itemId and toIndex, `auto-run` streamId and on.
 */
export type QueueUpdateParams =
  | { projectId: string; action: 'add'; text: string; streamId?: string }
  | { projectId: string; action: 'edit'; itemId: string; text: string }
  | { projectId: string; action: 'remove'; itemId: string }
  | { projectId: string; action: 'move'; itemId: string; toIndex: number }
  | { projectId: string; action: 'auto-run'; streamId: string; on: boolean }
/** `itemId` only answers `add`: the new prompt's id. */
export interface QueueUpdateResult { itemId?: string }
export interface QueueRunParams { projectId: string; itemId: string }
export interface QueueRunResult { taskId: string }

/**
 * `schedule.update` and `schedule.run` (SPEC.md §8.25): a project's schedules,
 * prompts the desktop runs again every hour, day or week as a new task.
 */
export const SCHEDULE_UPDATE_OP = 'schedule.update'
export const SCHEDULE_RUN_OP = 'schedule.run'
/** The handshake feature (§8.1) a desktop lists when it answers both and sends `schedules` (§4.4). */
export const SCHEDULES_FEATURE = 'schedules'

/**
 * Project moves (SPEC.md §8.30): the handshake feature a host lists when its inbox
 * carries `moving` on a project moving away and, on a desktop, the `moves` it drives.
 * Status only: a phone starts no move.
 */
export const PROJECT_MOVE_FEATURE = 'project.move'
export const SCHEDULE_ACTIONS = ['add', 'edit', 'pause', 'remove'] as const
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number]
export const SCHEDULE_UPDATE_UNITS = ['hour', 'day', 'week'] as const

/**
 * `add` needs name, prompt, every and unit (streamId? and startAt? optional);
 * `edit` scheduleId and any of name, prompt, every, unit, streamId (null: `main`),
 * startAt; `pause` scheduleId and paused; `remove` scheduleId.
 */
export interface ScheduleUpdateParams {
  projectId: string
  action: ScheduleAction
  scheduleId?: string
  name?: string
  prompt?: string
  every?: number
  unit?: (typeof SCHEDULE_UPDATE_UNITS)[number]
  streamId?: string | null
  startAt?: number
  paused?: boolean
}
export interface ScheduleUpdateResult { scheduleId: string }
export interface ScheduleRunParams { projectId: string; scheduleId: string }
export interface ScheduleRunResult { taskId: string }

/**
 * `branches.list` (SPEC.md §8.13): a project's local branches, for the New stream
 * sheet's From picker, and the one the desktop's dialog picks first.
 */
export const BRANCHES_LIST_OP = 'branches.list'
/** The handshake feature (§8.1) a desktop lists when it answers `branches.list`. */
export const BRANCHES_LIST_FEATURE = 'branches.list'

export interface BranchesListParams { projectId: string }
export interface BranchesListResult { branches: string[]; defaultBase: string }

/**
 * `tokens.usage` (SPEC.md §8.22): the tokens the agents spent per project, read from
 * their session files on the desktop, by day, agent and model, as the desktop's Tokens
 * card and Token usage window show them.
 */
export const TOKENS_USAGE_OP = 'tokens.usage'
/** The handshake feature (§8.1) a desktop lists when it answers `tokens.usage`. */
export const TOKENS_USAGE_FEATURE = 'tokens.usage'
/** The agents a desktop counts today; a phone shows any other `agent` as it came. */
export const TOKEN_AGENTS = ['claude', 'codex', 'pi', 'gemini'] as const
/** Days before this many (counting `today`) are summed into one row per agent and model (§8.22). */
export const TOKENS_USAGE_DAILY_DAYS = 30

/** Absent `projectId`: every project the phone sees. */
export interface TokensUsageParams { projectId?: string }
/** One day's tokens of one agent and model; `day` is `YYYY-MM-DD` on the desktop's clock. */
export interface TokensUsageRow {
  day: string
  agent: string
  model: string
  /** Fresh input, not read from the prompt cache. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}
/** `unavailable`: the desktop can't read this project's sessions (SSH, shell command); `rows` is empty then. */
export interface TokensUsageProject { projectId: string; rows: TokensUsageRow[]; unavailable?: true }
export interface TokensUsageResult {
  /** The desktop's own day (`YYYY-MM-DD`): ranges count back from it. */
  today: string
  /** When the desktop last read the session files (unix ms). */
  scannedAt: number
  projects: TokensUsageProject[]
}

/**
 * `chat.settings` (SPEC.md §8.5): change an open chat's permission mode, model or
 * effort, as the desktop composer's pickers do. An absent field stays as it is; an
 * empty `model` or `effort` goes back to Claude's settings default.
 */
export const CHAT_SETTINGS_OP = 'chat.settings'
/** The handshake feature (§8.1) a desktop lists when it answers `chat.settings`. */
export const CHAT_SETTINGS_FEATURE = 'chat.settings'

/**
 * The handshake feature a desktop lists when `chat.settings` takes `fast` and the
 * chat view's `settings` carries it (Codex's Fast speed tier).
 */
export const CHAT_FAST_FEATURE = 'chat.fast'

export interface ChatSettingsParams { tabId: string; mode?: ChatSettingsMode; model?: string; effort?: string; fast?: boolean }

/** Self-contained DevTool HTML, fetched by transcript item (§8.34). */
export const CHAT_ARTIFACT_OP = 'chat.artifact'
export interface ChatArtifactParams { tabId: string; itemId: string; known?: string }

export function parseChatArtifactParams(params: unknown): ChatArtifactParams {
  const o = obj(params, 'params')
  const known = optStr(o, 'known')
  if (known !== undefined && !/^[a-f0-9]{64}$/.test(known)) fail('invalid artifact digest')
  return { tabId: str(o, 'tabId'), itemId: str(o, 'itemId'), ...(known ? { known } : {}) }
}

/**
 * `chat.image` (SPEC.md §8.9): one image a tool result carried (a Read of a PNG, a
 * browser screenshot), downscaled by the desktop to fit `maxSide` and one message.
 */
export const CHAT_IMAGE_OP = 'chat.image'
/** The handshake feature (§8.1) a desktop lists when it answers `chat.image` and counts `tool.images`. */
export const CHAT_IMAGE_FEATURE = 'chat.image'
/** The handshake feature a desktop lists when `chat.image` also serves a user item's own attached images. */
export const CHAT_IMAGE_USER_FEATURE = 'chat.image.user'
/** The image types `chat.image` answers with. */
export const CHAT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

export interface ChatImageParams { tabId: string; itemId: string; index: number; maxSide?: number }
export interface ChatImageResult { mediaType: string; data: string }

/**
 * The composer's `/` menu (SPEC.md §8.14): `chat.commands` lists Claude Code's
 * commands and skills, `chat.btw` asks a side question, and `chat.permissions` /
 * `chat.permissions.update` read and edit the allow, ask and deny rules. One feature
 * covers all four.
 */
export const CHAT_COMMANDS_OP = 'chat.commands'
export const CHAT_BTW_OP = 'chat.btw'
export const CHAT_PERMISSIONS_OP = 'chat.permissions'
export const CHAT_PERMISSIONS_UPDATE_OP = 'chat.permissions.update'
/** The handshake feature (§8.1) a desktop lists when it answers the four ops above. */
export const CHAT_COMMANDS_FEATURE = 'chat.commands'

export interface ChatCommandEntry {
  name: string
  description?: string
  argumentHint?: string
  /** Only works in the terminal UI; the phone lists it greyed out. */
  terminalOnly?: true
  /** Runs in the desktop's own composer (a dialog); sent with `terminalOnly`, which older phones read. */
  desktopOnly?: true
}
export interface ChatCommandsResult { commands: ChatCommandEntry[] }

export interface ChatBtwParams { tabId: string; question: string }

/**
 * `!command` in the composer (SPEC.md §8.17): the desktop runs it in the chat's
 * shell, as its own composer's bash mode does, and hands command and output to
 * Claude with the next message.
 */
export const CHAT_BASH_OP = 'chat.bash'
/** The handshake feature (§8.1) a desktop lists when it answers `chat.bash`. */
export const CHAT_BASH_FEATURE = 'chat.bash'

export interface ChatBashParams { tabId: string; command: string }

/**
 * Fork a chat at one of its agent's messages (SPEC.md §8.27): the desktop makes
 * a sibling task, idle, whose conversation stops after that message and whose
 * worktree starts from the task's files as they are now. The phone stays where it is.
 */
export const CHAT_FORK_OP = 'chat.fork'
/** The handshake feature (§8.1) a desktop lists when it answers `chat.fork` and marks `forkable` text items. */
export const CHAT_FORK_FEATURE = 'chat.fork'

export interface ChatForkParams { tabId: string; itemId: string }
export interface ChatForkResult {
  taskId: string
  name: string
  /** The fork has no worktree of its own: both agents edit the same folder. */
  sharesFolder?: true
}

/**
 * `/plugins` (SPEC.md §8.28): `chat.plugins` lists the Claude Code plugins installed
 * for the chat's folder and searches the marketplaces, and `chat.plugins.change`
 * installs, removes, enables or disables one and reloads the chat's plugins.
 */
export const CHAT_PLUGINS_OP = 'chat.plugins'
export const CHAT_PLUGINS_CHANGE_OP = 'chat.plugins.change'
/** The handshake feature (§8.1) a desktop lists when it answers the two ops above. */
export const CHAT_PLUGINS_FEATURE = 'chat.plugins'
export const CHAT_PLUGIN_ACTIONS = ['install', 'uninstall', 'enable', 'disable'] as const
export type ChatPluginAction = (typeof CHAT_PLUGIN_ACTIONS)[number]
/** The scopes a plugin can be installed in. Installed plugins can also be in others (`managed`, `synced`). */
export const CHAT_PLUGIN_SCOPES = ['user', 'project', 'local'] as const
export type ChatPluginScope = (typeof CHAT_PLUGIN_SCOPES)[number]

export interface ChatPluginsParams { tabId: string; query?: string }
export interface ChatInstalledPlugin {
  /** `name@marketplace`. */
  id: string
  name: string
  marketplace: string
  version?: string
  /** One of {@link CHAT_PLUGIN_SCOPES}, or one the phone cannot change. */
  scope: string
  enabled: boolean
  notes?: string[]
}
export interface ChatAvailablePlugin {
  id: string
  name: string
  marketplace: string
  description?: string
  installCount?: number
  installed?: true
}
export interface ChatPluginsResult {
  installed: ChatInstalledPlugin[]
  /** The best matches for `query`, or the most installed without one; at most {@link ChatLimits.pluginMatches}. */
  available: ChatAvailablePlugin[]
  /** All the marketplace plugins there are, before the search. */
  availableCount: number
}
export interface ChatPluginsChangeParams {
  tabId: string
  action: ChatPluginAction
  pluginId: string
  scope?: ChatPluginScope
}
export interface ChatPluginsChangeResult {
  /** The chat's running session loaded the change; absent: it applies from the next message. */
  reloaded?: true
  /** Plugins that failed to load in that reload. */
  pluginErrors?: number
}

/**
 * The handshake feature (§8.1) a desktop lists when `chat.plugins` and
 * `chat.plugins.change` also answer for a Codex chat (SPEC.md §8.33): Codex's own
 * plugins, in the same shapes.
 */
export const CHAT_PLUGINS_CODEX_FEATURE = 'chat.plugins.codex'

/**
 * `/permissions` in a Codex chat (SPEC.md §8.33): the chat's mode, who reviews
 * Codex's approval requests, and the workspace sandbox's network access and
 * extra writable folders. Changes apply to the running thread.
 */
export const CHAT_CODEX_PERMISSIONS_OP = 'chat.codex.permissions'
export const CHAT_CODEX_PERMISSIONS_UPDATE_OP = 'chat.codex.permissions.update'
/** The handshake feature (§8.1) a desktop lists when it answers the two ops above. */
export const CHAT_CODEX_PERMISSIONS_FEATURE = 'chat.codex.permissions'
export const CHAT_CODEX_REVIEWERS = ['user', 'auto_review'] as const
export type ChatCodexReviewer = (typeof CHAT_CODEX_REVIEWERS)[number]

export interface ChatCodexProfile { id: string; description?: string; allowed: boolean }
export interface ChatCodexPermissionsResult {
  /** The chat's mode (one of `chat.settings`' Codex modes). */
  mode: string
  reviewer: ChatCodexReviewer
  networkAccess: boolean
  /** Folders writable besides `cwd`, absolute. */
  writableRoots: string[]
  /** The chat's folder: always writable in the workspace sandbox. */
  cwd: string
  /** A named profile in use instead of the mode's sandbox. */
  profile?: string
  profiles: ChatCodexProfile[]
  /** Settings an admin fixes (`approvals_reviewer`, `sandbox_workspace_write.network_access`, `sandbox_workspace_write.writable_roots`). */
  locked: string[]
  /** What Codex reports the thread runs with, as one line to show. */
  summary?: string
  /** The config file "save as default" writes. */
  configPath?: string
}
export type ChatCodexPermissionsChange =
  | { kind: 'mode'; mode: string }
  | { kind: 'reviewer'; reviewer: ChatCodexReviewer }
  | { kind: 'network'; enabled: boolean }
  | { kind: 'writable-root'; path: string; action: 'add' | 'remove' }
  | { kind: 'profile'; profile: string | null }
  | { kind: 'save-defaults' }
export interface ChatCodexPermissionsUpdateParams { tabId: string; change: ChatCodexPermissionsChange }

/**
 * Find in a chat thread (SPEC.md §8.23): the desktop searches every item of the
 * chat, not only the phone's window, and says which items match and how often.
 */
export const CHAT_SEARCH_OP = 'chat.search'
/** The handshake feature (§8.1) a desktop lists when it answers `chat.search`. */
export const CHAT_SEARCH_FEATURE = 'chat.search'

export interface ChatSearchParams { tabId: string; query: string }
export interface ChatSearchHit { itemId: string; count: number }
export interface ChatSearchResult {
  /** Matching items, oldest first; the newest {@link ChatLimits.searchItems} when more match. */
  matches: ChatSearchHit[]
  /** Every match in the chat, also those in items left out of `matches`. */
  total: number
}

/**
 * Queue or steer (SPEC.md §8.24): `chat.send`'s `mode` picks what a message sent
 * mid-turn does, the view's `queue` lists the messages waiting for the turn to end,
 * and `chat.queue` edits, removes or sends one of them now.
 */
export const CHAT_QUEUE_OP = 'chat.queue'
/** The handshake feature (§8.1) a desktop lists when it takes `mode` and answers `chat.queue`. */
export const CHAT_QUEUE_FEATURE = 'chat.queue'
export const CHAT_SEND_MODES = ['queue', 'steer'] as const
export type ChatSendModeName = (typeof CHAT_SEND_MODES)[number]
export const CHAT_QUEUE_ACTIONS = ['edit', 'remove', 'send'] as const
export type ChatQueueAction = (typeof CHAT_QUEUE_ACTIONS)[number]

/** `text` only with `edit`. */
export interface ChatQueueParams { tabId: string; id: string; action: ChatQueueAction; text?: string }

/** One message waiting for the turn to end. */
export interface ChatViewQueued {
  id: string
  /** Capped at {@link ChatLimits.text}. */
  text: string
  /** Pictures that go with it; absent = none. */
  images?: number
}

/**
 * Work Claude runs beside the turn (SPEC.md §8.20): the view's `tasks`, and
 * `chat.task.stop` to stop one, as the desktop's task pill does.
 */
export const CHAT_TASK_STOP_OP = 'chat.task.stop'
/** The handshake feature (§8.1) a desktop lists when it sends `tasks` and answers `chat.task.stop`. */
export const CHAT_TASKS_FEATURE = 'chat.tasks'

export interface ChatTaskStopParams { tabId: string; taskId: string }
export interface ChatBtwResult {
  /** Null when Claude had nothing to say (the question was cancelled). */
  response: string | null
  /** The CLI made the answer up itself (an error or refusal), not the model. */
  synthetic?: true
}

/** The settings files Claude reads permission rules from, most specific first. */
export const CHAT_PERMISSION_KINDS = ['localSettings', 'projectSettings', 'userSettings'] as const
export type ChatPermissionKind = (typeof CHAT_PERMISSION_KINDS)[number]
export const CHAT_PERMISSION_BEHAVIORS = ['allow', 'ask', 'deny'] as const
export type ChatPermissionBehavior = (typeof CHAT_PERMISSION_BEHAVIORS)[number]
export const CHAT_PERMISSION_ACTIONS = ['add', 'remove'] as const
export type ChatPermissionAction = (typeof CHAT_PERMISSION_ACTIONS)[number]

export interface ChatPermissionSource {
  kind: ChatPermissionKind
  /** The settings file, absolute, on the desktop. */
  path: string
  exists: boolean
  allow: string[]
  ask: string[]
  deny: string[]
  /** It exists but couldn't be read; it isn't edited. */
  error?: string
}
export interface ChatPermissionsResult { sources: ChatPermissionSource[] }
export interface ChatPermissionsUpdateParams {
  tabId: string
  kind: ChatPermissionKind
  behavior: ChatPermissionBehavior
  rule: string
  action: ChatPermissionAction
}

/** Caps from §6.2–§6.4. */
export const ChatLimits = {
  /** `text.markdown` / `user.text` in the view; longer ones end in "…" and come through `chat.detail`. */
  text: 16000,
  /** `thinking.preview`. */
  thinkingPreview: 300,
  /** `permission.detail`. */
  permissionDetail: 4000,
  /** `chat.detail` input / result, each. */
  detail: 200000,
  /** `chat.send` text. */
  send: 32000,
  /** Items `chat.open` returns. */
  window: 60,
  /** Largest (and default) `chat.earlier` limit. */
  earlier: 100,
  /** `evt chat` per subscription per second. */
  eventsPerSecond: 4,
  /** `tool.images`: images kept per tool result. */
  toolImages: 4,
  /** `chat.image` `maxSide` bounds and default, in pixels. */
  imageMinSide: 64,
  imageMaxSide: 4096,
  imageDefaultSide: 2048,
  /** `chat.image` base64 `data`, so the result fits one message (§6.1). */
  imageData: 3_000_000,
  /** `chat.send` / `task.new` images: how many, and their base64 `data` in total, so the req fits one message (§6.1). */
  sentImages: 4,
  sentImageData: 3_000_000,
  /** `chat.btw` question (§8.14). */
  btwQuestion: 20_000,
  /** `project.new` name (§8.18): it becomes a folder name. */
  projectName: 255,
  /** `chat.bash` command (§8.17), as `chat.send`'s text. */
  bashCommand: 32000,
  /** `chat.search` query (§8.23). */
  searchQuery: 200,
  /** `chat.search` result: the most matching items listed. */
  searchItems: 5000,
  /** `chat.permissions.update` rule (§8.14). */
  permissionRule: 2000,
  /** `chat.plugins` (§8.28): the search, the matches listed, and each one's description. */
  pluginQuery: 200,
  pluginMatches: 50,
  pluginDescription: 500,
  /** `chat.plugins.change` plugin id (§8.28). */
  pluginId: 300,
  /** A queued prompt's text (§8.16), as `chat.send`'s. */
  queueText: 32000,
  /** A schedule's name and prompt (§8.25). */
  scheduleName: 120,
  schedulePrompt: 32000,
  /** `stream.logs` text (§8.19): the end of the run's output. */
  runLogs: 200_000,
  /** `stream.commands.set` (§8.21): commands per list, and each one's name and command line. */
  streamCommands: 20,
  commandName: 60,
  commandLine: 2000,
  /** `tasks` in the view (§8.20), and the agents listed per workflow. */
  tasks: 20,
  workflowAgents: 100,
  /** A task's `description`, `command` and `detail`, and a workflow agent's `label` and `lastTool`. */
  taskText: 300
} as const

export type ChatViewToolStatus = 'pending' | 'running' | 'waiting' | 'done' | 'error' | 'denied'
export type ChatViewTone = 'muted' | 'warning' | 'error'
export type ChatViewProcess = 'idle' | 'starting' | 'running' | 'exited'

export interface ChatViewUserItem { kind: 'user'; id: string; text: string; images?: number; queued?: true; failed?: true }
/** `forkable`: `chat.fork` can start a fork after this message (§8.27). */
export interface ChatViewTextItem { kind: 'text'; id: string; markdown: string; streaming?: true; forkable?: true }
export interface ChatViewThinkingItem { kind: 'thinking'; id: string; preview: string; streaming?: true }
export interface ChatViewToolItem {
  kind: 'tool'
  id: string
  name: string
  summary: string
  status: ChatViewToolStatus
  hasDetail: boolean
  childCount?: number
  lastChild?: string
  artifact?: { key: string; title: string }
  /** Images the result carried, 1–4; fetched one at a time with `chat.image`. */
  images?: number
}
export interface ChatViewNoticeItem { kind: 'notice'; id: string; text: string; tone: ChatViewTone }
/** An item kind from a newer desktop: keep its place, show "Needs a newer app". */
export interface ChatViewUnknownItem { kind: 'unknown'; id: string; unknownKind: string }

export type ChatViewItem =
  | ChatViewUserItem
  | ChatViewTextItem
  | ChatViewThinkingItem
  | ChatViewToolItem
  | ChatViewNoticeItem
  | ChatViewUnknownItem

export interface ChatViewQuestionOption { label: string; description?: string }
export interface ChatViewQuestion { question: string; header?: string; multiSelect: boolean; options: ChatViewQuestionOption[] }

export interface ChatViewPermissionPrompt {
  kind: 'permission'
  id: string
  toolName: string
  title: string
  summary: string
  detail?: string
  canAlwaysAllow: boolean
  agent?: true
}
export interface ChatViewQuestionPrompt { kind: 'question'; id: string; questions: ChatViewQuestion[] }
export interface ChatViewPlanPrompt { kind: 'plan'; id: string; markdown: string }
export interface ChatViewUnknownPrompt { kind: 'unknown'; id: string; unknownKind: string }

export type ChatViewPrompt = ChatViewPermissionPrompt | ChatViewQuestionPrompt | ChatViewPlanPrompt | ChatViewUnknownPrompt

/** One row of the model picker. */
export interface ChatViewModelOption { value: string; label: string; description?: string }

/** The composer's model and effort pickers (§6.2). */
export interface ChatViewSettings {
  /** The model picked in this chat (a `models` value); absent = Claude's settings default. */
  model?: string
  /** What the session runs, by name ("Opus 5.5"), once known. */
  modelName?: string
  /** Pickable models, without a "Default" row: the phone adds that. */
  models: ChatViewModelOption[]
  /** The effort picked in this chat; absent = the default. */
  effort?: string
  /** The effort the default resolves to, once known. */
  defaultEffort?: string
  /** The effort levels the current model takes. */
  efforts: string[]
  /** The picker's name when it isn't "Effort" (Pi: "Thinking"). */
  effortLabel?: string
  /**
   * Codex's Fast switch (§8.5, desktops that list `chat.fast`): present when the
   * model the chat runs has a Fast tier, true while the chat asks for it.
   */
  fast?: boolean
  /**
   * The mode picker's rows, when the agent's differ from Claude's (`task.new`'s);
   * an empty list means the agent has no modes (Pi). Absent: Claude's.
   */
  modes?: ChatViewModeOption[]
}

/** One row of the mode picker. */
export interface ChatViewModeOption { value: string; label: string; description?: string }

/** One plan rate-limit window. */
export interface ChatViewLimitWindow {
  /** Percent used, 0–100. */
  used: number
  /** Unix ms. */
  resetsAt?: number
}

/** A plan's weekly window for one model (Fable…), named as claude.ai labels it. */
export interface ChatViewModelLimitWindow extends ChatViewLimitWindow {
  name: string
}

/** The composer's meter (§6.2); each part appears once the desktop has read it. */
export interface ChatViewUsage {
  contextTokens?: number
  contextMax?: number
  /** Session cost at API list prices, in US cents. */
  costCents?: number
  /** claude.ai plan windows; absent for API-key sessions. */
  fiveHour?: ChatViewLimitWindow
  sevenDay?: ChatViewLimitWindow
  /** Per-model weekly windows (Fable…), in claude.ai's order; absent when the plan has none. */
  models?: ChatViewModelLimitWindow[]
}

export type ChatViewTaskKind = 'subagent' | 'shell' | 'workflow' | 'monitor' | 'mcp' | 'hook' | 'other'
export type ChatViewTaskStatus = 'running' | 'completed' | 'failed' | 'stopped'
export type ChatViewWorkflowAgentState = 'queued' | 'running' | 'done' | 'failed' | 'skipped'

export interface ChatViewWorkflowPhase { title: string; detail?: string; started?: true }

export interface ChatViewWorkflowAgent {
  label: string
  /** Index into the workflow's `phases`. */
  phase?: number
  state: ChatViewWorkflowAgentState
  /** Unix ms. */
  startedAt?: number
  durationMs?: number
  tokens?: number
  lastTool?: string
  /** Above 1 when the script retried it. */
  attempt?: number
}

export interface ChatViewWorkflow {
  phases: ChatViewWorkflowPhase[]
  agents: ChatViewWorkflowAgent[]
  /** Agents left out of `agents` (finished ones first), past {@link ChatLimits.workflowAgents}. */
  moreAgents?: number
}

/** One row of the task list (§8.20). */
export interface ChatViewTask {
  id: string
  kind: ChatViewTaskKind
  description: string
  status: ChatViewTaskStatus
  /** Unix ms. */
  startedAt?: number
  endedAt?: number
  background?: true
  command?: string
  agentType?: string
  /** One line: the task's own summary, or the tool it is running. */
  detail?: string
  toolUses?: number
  tokens?: number
  workflow?: ChatViewWorkflow
}

/** The session-level fields `ChatView` and `evt chat` share. */
export interface ChatViewStatus {
  busy: boolean
  turnStartedAt?: number
  process: ChatViewProcess
  processError?: string
  permissionMode?: string
  model?: string
  settings?: ChatViewSettings
  usage?: ChatViewUsage
  /** Running tasks and ones finished in the last minute (§8.20); absent = none. */
  tasks?: ChatViewTask[]
  /** Messages waiting for the turn to end, oldest first (§8.24); absent = none. */
  queue?: ChatViewQueued[]
}

export interface ChatView extends ChatViewStatus {
  tabId: string
  title: string
  /** The agent running the chat (`codex`, `pi`); absent = Claude. */
  agent?: string
  /** Oldest → newest; the last {@link ChatLimits.window} items at `chat.open`. */
  items: ChatViewItem[]
  hasEarlier: boolean
  prompts: ChatViewPrompt[]
}

export interface ChatViewEvent extends ChatViewStatus {
  t: 'evt'
  e: 'chat'
  tabId: string
  seq: number
  upserts: ChatViewItem[]
  removes: string[]
  /** Always the full open-prompt list. */
  prompts: ChatViewPrompt[]
}

// ---- ops ------------------------------------------------------------------------

export interface ChatTabParams { tabId: string }
export interface ChatEarlierParams { tabId: string; before: string; limit?: number }
export interface ChatSendParams { tabId: string; text: string; images?: SentImage[]; mode?: ChatSendModeName }
export interface ChatDetailParams { tabId: string; itemId: string }

export type ChatAnswer =
  | { behavior: 'allow'; always?: true }
  | { behavior: 'deny'; message?: string }
  /** Question prompts: question text → the chosen label(s), multi-select joined with ", ". */
  | { behavior: 'answers'; answers: Record<string, string> }
  | { behavior: 'approvePlan' }

export interface ChatAnswerParams { tabId: string; promptId: string; answer: ChatAnswer }

export type ChatParams =
  | ChatArtifactParams
  | ChatTabParams
  | ChatEarlierParams
  | ChatSendParams
  | ChatDetailParams
  | ChatAnswerParams
  | ChatSettingsParams
  | ChatImageParams
  | ChatBtwParams
  | ChatBashParams
  | ChatSearchParams
  | ChatQueueParams
  | ChatTaskStopParams
  | ChatPermissionsUpdateParams
  | ChatPluginsParams
  | ChatPluginsChangeParams
  | ChatCodexPermissionsUpdateParams

export interface ChatOpenResult { seq: number; view: ChatView }
export interface ChatEarlierResult { items: ChatViewItem[]; hasEarlier: boolean }
export type ChatDetailResult =
  | { kind: 'tool'; input: string; result?: string }
  | { kind: 'text'; markdown: string }
/** chat.close / send / answer / interrupt. */
export type ChatEmptyResult = Record<string, never>
export type ChatResult = ChatOpenResult | ChatEarlierResult | ChatDetailResult | ChatEmptyResult

// ---- parsing ----------------------------------------------------------------------

type Obj = Record<string, unknown>

function fail(message: string): never {
  throw new ProtocolError(message)
}

function obj(value: unknown, what: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${what} must be an object`)
  return value as Obj
}

function absent(o: Obj, key: string): boolean {
  return o[key] === undefined || o[key] === null
}

function str(o: Obj, key: string): string {
  const value = o[key]
  if (typeof value !== 'string') fail(`${key} must be a string`)
  return value
}

function optStr(o: Obj, key: string): string | undefined {
  return absent(o, key) ? undefined : str(o, key)
}

function int(o: Obj, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(`${key} must be a non-negative integer`)
  return value
}

function optInt(o: Obj, key: string): number | undefined {
  return absent(o, key) ? undefined : int(o, key)
}

function bool(o: Obj, key: string): boolean {
  const value = o[key]
  if (typeof value !== 'boolean') fail(`${key} must be a boolean`)
  return value
}

/** Flags that are either `true` or absent on the wire; anything else counts as absent. */
function flag(o: Obj, key: string): boolean {
  return o[key] === true
}

function arr(o: Obj, key: string): unknown[] {
  const value = o[key]
  if (!Array.isArray(value)) fail(`${key} must be an array`)
  return value
}

/** An open enum: a value this build doesn't know becomes `fallback`. */
function soft<T extends string>(o: Obj, key: string, allowed: readonly string[], fallback: T): T {
  const value = str(o, key)
  return (allowed.includes(value) ? value : fallback) as T
}

const TOOL_STATUSES: readonly string[] = ['pending', 'running', 'waiting', 'done', 'error', 'denied']
const TONES: readonly string[] = ['muted', 'warning', 'error']
const PROCESSES: readonly string[] = ['idle', 'starting', 'running', 'exited']

/**
 * One transcript item. Unknown kinds come back as `{ kind: 'unknown', id, unknownKind }`;
 * a known kind with a wrong-typed field throws. An unknown tool `status` reads as
 * `pending`, an unknown notice `tone` as `muted`.
 */
export function parseChatViewItem(value: unknown): ChatViewItem {
  const o = obj(value, 'item')
  const kind = str(o, 'kind')
  const id = str(o, 'id')
  switch (kind) {
    case 'user': {
      const item: ChatViewUserItem = { kind, id, text: str(o, 'text') }
      const images = optInt(o, 'images')
      if (images !== undefined && images > 0) item.images = images
      if (flag(o, 'queued')) item.queued = true
      if (flag(o, 'failed')) item.failed = true
      return item
    }
    case 'text': {
      const item: ChatViewTextItem = { kind, id, markdown: str(o, 'markdown') }
      if (flag(o, 'streaming')) item.streaming = true
      if (flag(o, 'forkable')) item.forkable = true
      return item
    }
    case 'thinking': {
      const item: ChatViewThinkingItem = { kind, id, preview: str(o, 'preview') }
      if (flag(o, 'streaming')) item.streaming = true
      return item
    }
    case 'tool': {
      const item: ChatViewToolItem = {
        kind,
        id,
        name: str(o, 'name'),
        summary: str(o, 'summary'),
        status: soft<ChatViewToolStatus>(o, 'status', TOOL_STATUSES, 'pending'),
        hasDetail: bool(o, 'hasDetail')
      }
      if (!absent(o, 'artifact')) {
        const a = obj(o.artifact, 'artifact')
        item.artifact = { key: str(a, 'key'), title: str(a, 'title') }
      }
      const childCount = optInt(o, 'childCount')
      if (childCount !== undefined) item.childCount = childCount
      const lastChild = optStr(o, 'lastChild')
      if (lastChild !== undefined) item.lastChild = lastChild
      const images = optInt(o, 'images')
      if (images !== undefined && images > 0) item.images = images
      return item
    }
    case 'notice':
      return { kind, id, text: str(o, 'text'), tone: soft<ChatViewTone>(o, 'tone', TONES, 'muted') }
    default:
      return { kind: 'unknown', id, unknownKind: kind }
  }
}

function parseQuestion(value: unknown): ChatViewQuestion {
  const o = obj(value, 'question')
  const question: ChatViewQuestion = {
    question: str(o, 'question'),
    multiSelect: o.multiSelect === true,
    options: arr(o, 'options').map((raw) => {
      const opt = obj(raw, 'option')
      const option: ChatViewQuestionOption = { label: str(opt, 'label') }
      const description = optStr(opt, 'description')
      if (description !== undefined) option.description = description
      return option
    })
  }
  const header = optStr(o, 'header')
  if (header !== undefined) question.header = header
  return question
}

/** One open prompt. Unknown kinds come back as `{ kind: 'unknown', id, unknownKind }`. */
export function parseChatViewPrompt(value: unknown): ChatViewPrompt {
  const o = obj(value, 'prompt')
  const kind = str(o, 'kind')
  const id = str(o, 'id')
  switch (kind) {
    case 'permission': {
      const prompt: ChatViewPermissionPrompt = {
        kind,
        id,
        toolName: str(o, 'toolName'),
        title: str(o, 'title'),
        summary: str(o, 'summary'),
        canAlwaysAllow: o.canAlwaysAllow === true
      }
      const detail = optStr(o, 'detail')
      if (detail !== undefined) prompt.detail = detail
      if (flag(o, 'agent')) prompt.agent = true
      return prompt
    }
    case 'question':
      return { kind, id, questions: arr(o, 'questions').map(parseQuestion) }
    case 'plan':
      return { kind, id, markdown: str(o, 'markdown') }
    default:
      return { kind: 'unknown', id, unknownKind: kind }
  }
}

function strings(o: Obj, key: string): string[] {
  return arr(o, key).map((value) => {
    if (typeof value !== 'string') fail(`${key} must hold strings`)
    return value
  })
}

/** Keys in a fixed order, as {@link withStatus} does. */
function parseSettings(value: unknown): ChatViewSettings {
  const o = obj(value, 'settings')
  const model = optStr(o, 'model')
  const modelName = optStr(o, 'modelName')
  const effort = optStr(o, 'effort')
  const defaultEffort = optStr(o, 'defaultEffort')
  const effortLabel = optStr(o, 'effortLabel')
  const fast = absent(o, 'fast') ? undefined : bool(o, 'fast')
  return {
    ...(model !== undefined ? { model } : {}),
    ...(modelName !== undefined ? { modelName } : {}),
    models: arr(o, 'models').map((raw) => {
      const m = obj(raw, 'model')
      const description = optStr(m, 'description')
      return { value: str(m, 'value'), label: str(m, 'label'), ...(description !== undefined ? { description } : {}) }
    }),
    ...(effort !== undefined ? { effort } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    efforts: strings(o, 'efforts'),
    ...(effortLabel !== undefined ? { effortLabel } : {}),
    ...(fast !== undefined ? { fast } : {}),
    ...(absent(o, 'modes') ? {} : {
      modes: arr(o, 'modes').map((raw) => {
        const m = obj(raw, 'mode')
        const description = optStr(m, 'description')
        return { value: str(m, 'value'), label: str(m, 'label'), ...(description !== undefined ? { description } : {}) }
      })
    })
  }
}

export function parseLimitWindow(value: unknown): ChatViewLimitWindow {
  const o = obj(value, 'limit')
  const window: ChatViewLimitWindow = { used: int(o, 'used') }
  const resetsAt = optInt(o, 'resetsAt')
  if (resetsAt !== undefined) window.resetsAt = resetsAt
  return window
}

/** A `models` list (§6.2, §4.4): each entry a limit window with a non-empty `name`. */
export function parseModelLimitWindows(value: unknown): ChatViewModelLimitWindow[] {
  if (!Array.isArray(value)) fail('models must be an array')
  return value.map((raw) => {
    const o = obj(raw, 'model limit')
    const name = str(o, 'name')
    if (name === '') fail('model limit name is empty')
    return { name, ...parseLimitWindow(o) }
  })
}

function parseUsage(value: unknown): ChatViewUsage {
  const o = obj(value, 'usage')
  const usage: ChatViewUsage = {}
  for (const key of ['contextTokens', 'contextMax', 'costCents'] as const) {
    const v = optInt(o, key)
    if (v !== undefined) usage[key] = v
  }
  if (!absent(o, 'fiveHour')) usage.fiveHour = parseLimitWindow(o.fiveHour)
  if (!absent(o, 'sevenDay')) usage.sevenDay = parseLimitWindow(o.sevenDay)
  if (!absent(o, 'models')) usage.models = parseModelLimitWindows(o.models)
  return usage
}

const TASK_KINDS: readonly string[] = ['subagent', 'shell', 'workflow', 'monitor', 'mcp', 'hook', 'other']
const TASK_STATUSES: readonly string[] = ['running', 'completed', 'failed', 'stopped']
const WORKFLOW_AGENT_STATES: readonly string[] = ['queued', 'running', 'done', 'failed', 'skipped']

function parseWorkflow(value: unknown): ChatViewWorkflow {
  const o = obj(value, 'workflow')
  const phases = arr(o, 'phases').map((raw): ChatViewWorkflowPhase => {
    const p = obj(raw, 'phase')
    const detail = optStr(p, 'detail')
    return { title: str(p, 'title'), ...(detail !== undefined ? { detail } : {}), ...(flag(p, 'started') ? { started: true as const } : {}) }
  })
  const agents = arr(o, 'agents').map((raw): ChatViewWorkflowAgent => {
    const a = obj(raw, 'agent')
    const phase = optInt(a, 'phase')
    const startedAt = optInt(a, 'startedAt')
    const durationMs = optInt(a, 'durationMs')
    const tokens = optInt(a, 'tokens')
    const lastTool = optStr(a, 'lastTool')
    const attempt = optInt(a, 'attempt')
    const agent: ChatViewWorkflowAgent = {
      label: str(a, 'label'),
      ...(phase !== undefined ? { phase } : {}),
      state: soft<ChatViewWorkflowAgentState>(a, 'state', WORKFLOW_AGENT_STATES, 'running'),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(lastTool !== undefined ? { lastTool } : {}),
      ...(attempt !== undefined ? { attempt } : {})
    }
    return agent
  })
  const workflow: ChatViewWorkflow = { phases, agents }
  const moreAgents = optInt(o, 'moreAgents')
  if (moreAgents !== undefined && moreAgents > 0) workflow.moreAgents = moreAgents
  return workflow
}

/** One task row. An unknown `kind` reads as `other`, an unknown `status` as `running`. */
function parseTask(value: unknown): ChatViewTask {
  const o = obj(value, 'task')
  const task = {
    id: str(o, 'id'),
    kind: soft<ChatViewTaskKind>(o, 'kind', TASK_KINDS, 'other'),
    description: str(o, 'description'),
    status: soft<ChatViewTaskStatus>(o, 'status', TASK_STATUSES, 'running')
  } as ChatViewTask
  for (const key of ['startedAt', 'endedAt'] as const) {
    const v = optInt(o, key)
    if (v !== undefined) task[key] = v
  }
  if (flag(o, 'background')) task.background = true
  for (const key of ['command', 'agentType', 'detail'] as const) {
    const v = optStr(o, key)
    if (v !== undefined) task[key] = v
  }
  for (const key of ['toolUses', 'tokens'] as const) {
    const v = optInt(o, key)
    if (v !== undefined) task[key] = v
  }
  if (!absent(o, 'workflow')) task.workflow = parseWorkflow(o.workflow)
  return task
}

function parseQueued(value: unknown): ChatViewQueued {
  const o = obj(value, 'queued message')
  const queued: ChatViewQueued = { id: str(o, 'id'), text: str(o, 'text') }
  const images = optInt(o, 'images')
  if (images !== undefined && images > 0) queued.images = images
  return queued
}

function parseStatus(o: Obj): ChatViewStatus {
  const status: ChatViewStatus = { busy: bool(o, 'busy'), process: soft<ChatViewProcess>(o, 'process', PROCESSES, 'idle') }
  const turnStartedAt = optInt(o, 'turnStartedAt')
  if (turnStartedAt !== undefined) status.turnStartedAt = turnStartedAt
  const processError = optStr(o, 'processError')
  if (processError !== undefined) status.processError = processError
  const permissionMode = optStr(o, 'permissionMode')
  if (permissionMode !== undefined) status.permissionMode = permissionMode
  const model = optStr(o, 'model')
  if (model !== undefined) status.model = model
  if (!absent(o, 'settings')) status.settings = parseSettings(o.settings)
  if (!absent(o, 'usage')) status.usage = parseUsage(o.usage)
  if (!absent(o, 'tasks')) {
    const tasks = arr(o, 'tasks').map(parseTask)
    if (tasks.length > 0) status.tasks = tasks
  }
  if (!absent(o, 'queue')) {
    const queue = arr(o, 'queue').map(parseQueued)
    if (queue.length > 0) status.queue = queue
  }
  return status
}

/** Keys in a fixed order so parsed values compare equal as JSON text too. */
function withStatus<T extends object>(head: T, status: ChatViewStatus): T & ChatViewStatus {
  return {
    ...head,
    busy: status.busy,
    ...(status.turnStartedAt !== undefined ? { turnStartedAt: status.turnStartedAt } : {}),
    process: status.process,
    ...(status.processError !== undefined ? { processError: status.processError } : {}),
    ...(status.permissionMode !== undefined ? { permissionMode: status.permissionMode } : {}),
    ...(status.model !== undefined ? { model: status.model } : {}),
    ...(status.settings !== undefined ? { settings: status.settings } : {}),
    ...(status.usage !== undefined ? { usage: status.usage } : {}),
    ...(status.tasks !== undefined ? { tasks: status.tasks } : {}),
    ...(status.queue !== undefined ? { queue: status.queue } : {})
  }
}

export function parseChatView(value: unknown): ChatView {
  const o = obj(value, 'view')
  const status = parseStatus(o)
  const agent = optStr(o, 'agent')
  const view = withStatus({ tabId: str(o, 'tabId'), title: str(o, 'title'), ...(agent !== undefined ? { agent } : {}) }, status)
  return {
    ...view,
    items: arr(o, 'items').map(parseChatViewItem),
    hasEarlier: bool(o, 'hasEarlier'),
    prompts: arr(o, 'prompts').map(parseChatViewPrompt)
  }
}

/** The body of `{ t:'evt', e:'chat', … }` (already-parsed JSON). */
export function parseChatViewEvent(value: unknown): ChatViewEvent {
  const o = obj(value, 'event')
  const status = parseStatus(o)
  const head = withStatus({ t: 'evt' as const, e: 'chat' as const, tabId: str(o, 'tabId'), seq: int(o, 'seq') }, status)
  return {
    ...head,
    upserts: arr(o, 'upserts').map(parseChatViewItem),
    removes: arr(o, 'removes').map((id) => {
      if (typeof id !== 'string') fail('removes must hold strings')
      return id
    }),
    prompts: arr(o, 'prompts').map(parseChatViewPrompt)
  }
}

function parseAnswer(value: unknown): ChatAnswer {
  const o = obj(value, 'answer')
  switch (o.behavior) {
    case 'allow':
      return o.always === true ? { behavior: 'allow', always: true } : { behavior: 'allow' }
    case 'deny': {
      const message = optStr(o, 'message')
      return message !== undefined ? { behavior: 'deny', message } : { behavior: 'deny' }
    }
    case 'answers': {
      const raw = obj(o.answers, 'answers')
      const answers: Record<string, string> = {}
      for (const [question, answer] of Object.entries(raw)) {
        if (typeof answer !== 'string') fail('answers must map questions to strings')
        answers[question] = answer
      }
      return { behavior: 'answers', answers }
    }
    case 'approvePlan':
      return { behavior: 'approvePlan' }
    default:
      return fail('answer.behavior has an unknown value')
  }
}

/**
 * The `params` of a `chat.*` req (the desktop's side). Throws ProtocolError — answer
 * `bad-request` — when they are missing or malformed, including a `chat.send` text
 * over {@link ChatLimits.send} characters. `chat.earlier`'s `limit` is clamped to
 * {@link ChatLimits.earlier}. Returns null for an op that isn't a chat op.
 */
export function parseChatParams(op: string, params: unknown): ChatParams | null {
  if (!CHAT_OPS.includes(op)) return null
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  switch (op as ChatOpName) {
    case ChatOp.Open:
    case ChatOp.Close:
    case ChatOp.Interrupt:
      return { tabId }
    case ChatOp.Earlier: {
      const before = str(o, 'before')
      const limit = optInt(o, 'limit')
      if (limit === 0) fail('limit must be positive')
      return limit === undefined ? { tabId, before } : { tabId, before, limit: Math.min(limit, ChatLimits.earlier) }
    }
    case ChatOp.Send: {
      const text = str(o, 'text')
      if (text.length > ChatLimits.send) fail(`text over ${ChatLimits.send} characters`)
      if (!text.trim()) fail('text is empty')
      const images = sentImages(o)
      const mode = optStr(o, 'mode')
      if (mode !== undefined && !(CHAT_SEND_MODES as readonly string[]).includes(mode)) fail(`unknown mode ${mode}`)
      return {
        tabId,
        text,
        ...(images ? { images } : {}),
        ...(mode !== undefined ? { mode: mode as ChatSendModeName } : {})
      }
    }
    case ChatOp.Answer:
      return { tabId, promptId: str(o, 'promptId'), answer: parseAnswer(o.answer) }
    case ChatOp.Detail:
      return { tabId, itemId: str(o, 'itemId') }
  }
}

/**
 * `task.new` params (the desktop's side). Throws ProtocolError — `bad-request` — on
 * a missing `projectId`, a blank prompt or one over {@link ChatLimits.send}
 * characters, a `mode` outside {@link TASK_NEW_MODES}, a blank `model`, or `images` that aren't
 * {@link CHAT_IMAGE_TYPES} or go over {@link ChatLimits.sentImages} /
 * {@link ChatLimits.sentImageData}, a `start` outside {@link TASK_NEW_STARTS},
 * `start: queue` with images (pictures don't wait in the queue), or
 * `streamFolder` with `start: worktree`.
 */
export function parseTaskNewParams(params: unknown): TaskNewParams {
  const o = obj(params, 'params')
  const projectId = str(o, 'projectId')
  const prompt = str(o, 'prompt')
  if (prompt.length > ChatLimits.send) fail(`prompt over ${ChatLimits.send} characters`)
  if (!prompt.trim()) fail('prompt is empty')
  const out: TaskNewParams = { projectId, prompt }
  const streamId = optStr(o, 'streamId')
  if (streamId !== undefined) out.streamId = streamId
  const agent = optStr(o, 'agent')
  if (agent !== undefined) {
    if (!(TASK_NEW_AGENTS as string[]).includes(agent)) fail(`unknown agent ${agent}`)
    out.agent = agent as TaskNewAgent
  }
  const mode = optStr(o, 'mode')
  if (mode !== undefined) {
    if (!(TASK_NEW_AGENT_MODES[out.agent ?? 'claude'] as readonly string[]).includes(mode)) fail(`unknown mode ${mode} for ${out.agent ?? 'claude'}`)
    out.mode = mode
  }
  const model = optStr(o, 'model')
  if (model !== undefined) {
    if (!model.trim()) fail('model is empty')
    out.model = model
  }
  const images = sentImages(o)
  if (images) out.images = images
  const start = optStr(o, 'start')
  if (start !== undefined) {
    if (!(TASK_NEW_STARTS as readonly string[]).includes(start)) fail(`unknown start ${start}`)
    if (start === 'queue' && images) fail('a queued task takes no images')
    out.start = start as TaskNewStart
  }
  if (flag(o, 'streamFolder')) {
    if (out.start === 'worktree') fail('a task in its stream folder takes no worktree of its own')
    out.streamFolder = true
  }
  return out
}

/**
 * `images` of `chat.send` and `task.new`: undefined when absent or empty. Throws on
 * a type outside {@link CHAT_IMAGE_TYPES}, empty `data`, or more than the limits.
 */
function sentImages(o: Obj): SentImage[] | undefined {
  if (absent(o, 'images')) return undefined
  const images = arr(o, 'images').map((value) => {
    const image = obj(value, 'image')
    const mediaType = str(image, 'mediaType')
    if (!(CHAT_IMAGE_TYPES as readonly string[]).includes(mediaType)) fail(`unknown mediaType ${mediaType}`)
    const data = str(image, 'data')
    if (!data) fail('image data is empty')
    return { mediaType, data }
  })
  if (images.length > ChatLimits.sentImages) fail(`more than ${ChatLimits.sentImages} images`)
  if (images.reduce((sum, image) => sum + image.data.length, 0) > ChatLimits.sentImageData) {
    fail(`images over ${ChatLimits.sentImageData} characters`)
  }
  return images.length > 0 ? images : undefined
}

/**
 * `task.close` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `taskId` or a `mode` outside {@link TASK_CLOSE_MODES}.
 */
export function parseTaskCloseParams(params: unknown): TaskCloseParams {
  const o = obj(params, 'params')
  const out: TaskCloseParams = { taskId: str(o, 'taskId') }
  if (flag(o, 'stopWorking')) out.stopWorking = true
  if (flag(o, 'discardUnsaved')) out.discardUnsaved = true
  if (flag(o, 'ask')) out.ask = true
  const children = optStr(o, 'children')
  if (children !== undefined) {
    if (!(TASK_CLOSE_CHILDREN as readonly string[]).includes(children)) fail(`unknown children ${children}`)
    out.children = children as TaskCloseChildren
  }
  const mode = optStr(o, 'mode')
  if (mode !== undefined) {
    if (!(TASK_CLOSE_MODES as readonly string[]).includes(mode)) fail(`unknown mode ${mode}`)
    out.mode = mode as TaskCloseMode
  }
  return out
}

/**
 * `task.close` result (the phone's side). A blocker outside {@link TASK_CLOSE_BLOCKERS}
 * throws. `closed: false` with a `landing` is a task that didn't land (version 3),
 * with a `question` the desktop's close question (`ask`).
 */
export function parseTaskCloseResult(value: unknown): TaskCloseResult {
  const o = obj(value, 'result')
  if (bool(o, 'closed')) return { closed: true }
  if (!absent(o, 'landing')) return { closed: false, landing: parseTaskLanding(o.landing) }
  if (!absent(o, 'question')) {
    const q = obj(o.question, 'question')
    const question: TaskCloseQuestion = { message: str(q, 'message') }
    const landBlocked = optStr(q, 'landBlocked')
    if (landBlocked !== undefined) question.landBlocked = landBlocked
    return { closed: false, question }
  }
  const blocker = str(o, 'blocker')
  if (!(TASK_CLOSE_BLOCKERS as readonly string[]).includes(blocker)) fail(`unknown blocker ${blocker}`)
  return { closed: false, blocker: blocker as TaskCloseBlocker }
}

/** `tab.close` params (the desktop's side). */
export function parseTabCloseParams(params: unknown): TabCloseParams {
  return { tabId: str(obj(params, 'params'), 'tabId') }
}

/** `pin.set` params (the desktop's side). Throws ProtocolError — `bad-request` — on a missing `projectId` or `pinned`. */
export function parsePinSetParams(params: unknown): PinSetParams {
  const o = obj(params, 'params')
  const out: PinSetParams = { projectId: str(o, 'projectId'), pinned: bool(o, 'pinned') }
  const streamId = optStr(o, 'streamId')
  if (streamId !== undefined) out.streamId = streamId
  const taskId = optStr(o, 'taskId')
  if (taskId !== undefined) out.taskId = taskId
  return out
}

/** A name on one line: trimmed, runs of whitespace one space, not blank and at most `limit` long. */
function nameLine(o: Obj, limit: number): string {
  const name = str(o, 'name').replace(/\s+/g, ' ').trim()
  if (!name) fail('name is empty')
  if (name.length > limit) fail(`name over ${limit} characters`)
  return name
}

/**
 * `folder.update` params (the desktop's side). Throws ProtocolError — `bad-request` — on an
 * unknown `action`, a missing id, or a blank or overlong `name`. Fields of other actions are dropped.
 */
export function parseFolderUpdateParams(params: unknown): FolderUpdateParams {
  const o = obj(params, 'params')
  const id = (key: string): string => str(o, key) || fail(`${key} is empty`)
  const action = str(o, 'action')
  switch (action) {
    case 'add': {
      const out: FolderUpdateParams = { action, name: nameLine(o, FOLDER_NAME_LIMIT) }
      if (absent(o, 'taskIds')) return out
      const taskIds = [...new Set(arr(o, 'taskIds').map((value) => (typeof value === 'string' && value ? value : fail('taskIds must be task ids'))))]
      if (taskIds.length > FOLDER_ADD_TASKS_LIMIT) fail(`more than ${FOLDER_ADD_TASKS_LIMIT} taskIds`)
      if (taskIds.length > 0) out.taskIds = taskIds
      return out
    }
    case 'rename':
      return { action, folderId: id('folderId'), name: nameLine(o, FOLDER_NAME_LIMIT) }
    case 'remove':
      return { action, folderId: id('folderId') }
    case 'file':
      return absent(o, 'folderId') ? { action, taskId: id('taskId') } : { action, taskId: id('taskId'), folderId: id('folderId') }
    default:
      return fail(`unknown action ${action}`)
  }
}

export function parseFolderUpdateResult(result: unknown): FolderUpdateResult {
  const folderId = optStr(obj(result, 'result'), 'folderId')
  return folderId === undefined ? {} : { folderId }
}

export function parseTaskTitlesParams(params: unknown): TaskTitlesParams {
  return { taskId: str(obj(params, 'params'), 'taskId') }
}

export function parseTaskTitlesResult(result: unknown): TaskTitlesResult {
  const titles = arr(obj(result, 'result'), 'titles').map((title) => (typeof title === 'string' ? title : fail('titles must be strings')))
  if (titles.length === 0) fail('titles is empty')
  return { titles }
}

export function parseTaskRenameParams(params: unknown): TaskRenameParams {
  const o = obj(params, 'params')
  return { taskId: str(o, 'taskId'), name: nameLine(o, TASK_RENAME_LIMIT) }
}

/**
 * `task.triage` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `taskId`, an unknown `action`, or a `snooze` without exactly one of `until`
 * and `untilAttention: true`. Other actions drop both.
 */
export function parseTaskTriageParams(params: unknown): TaskTriageParams {
  const o = obj(params, 'params')
  const taskId = str(o, 'taskId')
  const action = str(o, 'action')
  if (!(TASK_TRIAGE_ACTIONS as readonly string[]).includes(action)) fail(`unknown action ${action}`)
  const out: TaskTriageParams = { taskId, action: action as TaskTriageAction }
  if (action !== 'snooze') return out
  const until = optInt(o, 'until')
  const untilAttention = flag(o, 'untilAttention')
  if ((until !== undefined) === untilAttention) fail('snooze needs exactly one of until and untilAttention')
  if (until !== undefined) out.until = until
  else out.untilAttention = true
  return out
}

/**
 * A task's `landing` (§4.4, version 3), on a wire task or in a `task.close` /
 * `task.land` result. `state` is kept as sent (an open string); an unknown `intent`
 * is dropped (it reads as `close`).
 */
export function parseTaskLanding(value: unknown): TaskLanding {
  const o = obj(value, 'landing')
  const landing: TaskLanding = { state: str(o, 'state') }
  const intent = optStr(o, 'intent')
  if (intent !== undefined && (TASK_LANDING_INTENTS as readonly string[]).includes(intent)) landing.intent = intent as TaskLandingIntent
  if (!absent(o, 'files')) {
    const files = strings(o, 'files')
    if (files.length > 0) landing.files = files
  }
  const fileCount = optInt(o, 'fileCount')
  if (fileCount !== undefined) landing.fileCount = fileCount
  const message = optStr(o, 'message')
  if (message !== undefined) landing.message = message
  const untracked = optInt(o, 'untracked')
  if (untracked !== undefined && untracked > 0) landing.untracked = untracked
  return landing
}

/** `task.land` params (the desktop's side). Throws ProtocolError — `bad-request` — on a missing `taskId` or an unknown `action`. */
export function parseTaskLandParams(params: unknown): TaskLandParams {
  const o = obj(params, 'params')
  return { taskId: str(o, 'taskId'), action: oneOf(o, 'action', TASK_LAND_ACTIONS) }
}

/** `task.worktree.cancel` params (the desktop's side). */
export function parseTaskWorktreeCancelParams(params: unknown): TaskWorktreeCancelParams {
  return { taskId: str(obj(params, 'params'), 'taskId') }
}

/** `task.draft.start` params (the desktop's side): an empty or overlong prompt is malformed. */
export function parseTaskDraftStartParams(params: unknown): TaskDraftStartParams {
  const o = obj(params, 'params')
  const prompt = str(o, 'prompt')
  if (!prompt.trim()) fail('prompt must not be empty')
  if (prompt.length > TASK_DRAFT_PROMPT_LIMIT) fail(`prompt must be at most ${TASK_DRAFT_PROMPT_LIMIT} characters`)
  return { taskId: str(o, 'taskId'), prompt }
}

function secretName(o: Obj): string {
  const name = str(o, 'name')
  if (!name) fail('name is empty')
  if (name.length > ProjectSecretLimits.name) fail(`name over ${ProjectSecretLimits.name} characters`)
  return name
}

function secretConfirm(o: Obj, out: { confirm?: boolean }): void {
  if (!absent(o, 'confirm')) out.confirm = bool(o, 'confirm')
}

/** `project.secrets.list` and `.importCandidates` params (the host's side). */
export function parseProjectSecretsParams(params: unknown): ProjectSecretsParams {
  return { projectId: str(obj(params, 'params'), 'projectId') }
}

/**
 * `project.secrets.setValue` params (the host's side). Throws ProtocolError on an
 * empty or too-long name, or an empty value over {@link ProjectSecretLimits.value}.
 * Whether the name is one the host takes is the host's answer (`bad-request`).
 */
export function parseProjectSecretsSetValueParams(params: unknown): ProjectSecretsSetValueParams {
  const o = obj(params, 'params')
  const value = str(o, 'value')
  if (!value) fail('value is empty')
  if (value.length > ProjectSecretLimits.value) fail(`value over ${ProjectSecretLimits.value} characters`)
  const out: ProjectSecretsSetValueParams = { projectId: str(o, 'projectId'), name: secretName(o), value }
  secretConfirm(o, out)
  return out
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

/** `project.secrets.setFile` params (the host's side): `content` base64 of at most {@link ProjectSecretLimits.file} bytes. */
export function parseProjectSecretsSetFileParams(params: unknown): ProjectSecretsSetFileParams {
  const o = obj(params, 'params')
  const target = str(o, 'target').trim()
  if (!target) fail('target is empty')
  if (target.length > ProjectSecretLimits.target) fail(`target over ${ProjectSecretLimits.target} characters`)
  const content = str(o, 'content')
  if (content.length % 4 !== 0 || !BASE64_RE.test(content)) fail('content must be base64')
  if (content.length > Math.ceil(ProjectSecretLimits.file / 3) * 4) fail(`content over ${ProjectSecretLimits.file} bytes`)
  const out: ProjectSecretsSetFileParams = { projectId: str(o, 'projectId'), name: secretName(o), target, content }
  secretConfirm(o, out)
  return out
}

/** `project.secrets.delete` params (the host's side). */
export function parseProjectSecretsDeleteParams(params: unknown): ProjectSecretsDeleteParams {
  const o = obj(params, 'params')
  return { projectId: str(o, 'projectId'), name: secretName(o) }
}

/** `project.secrets.setConfirm` params (the host's side). */
export function parseProjectSecretsSetConfirmParams(params: unknown): ProjectSecretsSetConfirmParams {
  const o = obj(params, 'params')
  return { projectId: str(o, 'projectId'), name: secretName(o), confirm: bool(o, 'confirm') }
}

/** `project.secrets.import` params (the host's side): 1 to {@link ProjectSecretLimits.picks} picks. */
export function parseProjectSecretsImportParams(params: unknown): ProjectSecretsImportParams {
  const o = obj(params, 'params')
  const list = arr(o, 'picks')
  if (list.length === 0) fail('picks is empty')
  if (list.length > ProjectSecretLimits.picks) fail(`more than ${ProjectSecretLimits.picks} picks`)
  const picks = list.map((value) => {
    const p = obj(value, 'pick')
    const target = str(p, 'target')
    if (!target || target.length > ProjectSecretLimits.target) fail('target is empty or too long')
    if (absent(p, 'name')) return { target }
    return { target, name: secretName(p) }
  })
  return { projectId: str(o, 'projectId'), picks }
}

/** `secret.answer` params (the host's side). A value answer's `remember` defaults to true. */
export function parseSecretAnswerParams(params: unknown): SecretAnswerParams {
  const o = obj(params, 'params')
  const requestId = str(o, 'requestId')
  if (!requestId) fail('requestId is empty')
  const a = obj(o.answer, 'answer')
  const kind = oneOf(a, 'kind', ['allow', 'decline', 'saved', 'value'] as const)
  if (kind !== 'value') return { requestId, answer: { kind } }
  const value = str(a, 'value')
  if (!value) fail('value is empty')
  if (value.length > ProjectSecretLimits.value) fail(`value over ${ProjectSecretLimits.value} characters`)
  return { requestId, answer: { kind, value, remember: absent(a, 'remember') ? true : bool(a, 'remember') } }
}

/** `task.land` result (the phone's side). A status outside {@link TASK_LAND_STATUSES} throws. */
export function parseTaskLandResult(value: unknown): TaskLandResult {
  const o = obj(value, 'result')
  const result: TaskLandResult = { status: oneOf(o, 'status', TASK_LAND_STATUSES) }
  if (flag(o, 'closed')) result.closed = true
  if (!absent(o, 'landing')) result.landing = parseTaskLanding(o.landing)
  return result
}

/**
 * `chat.settings` params (the desktop's side). Throws ProtocolError — `bad-request` —
 * on a missing `tabId`, no field to change, or a `mode` outside {@link CHAT_SETTINGS_MODES}.
 */
export function parseChatSettingsParams(params: unknown): ChatSettingsParams {
  const o = obj(params, 'params')
  const out: ChatSettingsParams = { tabId: str(o, 'tabId') }
  const mode = optStr(o, 'mode')
  if (mode !== undefined) {
    if (!(CHAT_SETTINGS_MODES as readonly string[]).includes(mode)) fail(`unknown mode ${mode}`)
    out.mode = mode as ChatSettingsMode
  }
  const model = optStr(o, 'model')
  if (model !== undefined) out.model = model
  const effort = optStr(o, 'effort')
  if (effort !== undefined) out.effort = effort
  if (!absent(o, 'fast')) out.fast = bool(o, 'fast')
  if (out.mode === undefined && out.model === undefined && out.effort === undefined && out.fast === undefined) fail('nothing to change')
  return out
}

/**
 * `chat.image` params (the desktop's side). Throws ProtocolError — `bad-request` — on
 * a missing `tabId`, `itemId` or `index`. `maxSide` is clamped to
 * {@link ChatLimits.imageMinSide}…{@link ChatLimits.imageMaxSide}.
 */
export function parseChatImageParams(params: unknown): ChatImageParams {
  const o = obj(params, 'params')
  const out: ChatImageParams = { tabId: str(o, 'tabId'), itemId: str(o, 'itemId'), index: int(o, 'index') }
  const maxSide = optInt(o, 'maxSide')
  if (maxSide !== undefined) out.maxSide = Math.min(ChatLimits.imageMaxSide, Math.max(ChatLimits.imageMinSide, maxSide))
  return out
}

/** `chat.image` result (the phone's side). A `mediaType` outside {@link CHAT_IMAGE_TYPES} or empty `data` throws. */
export function parseChatImageResult(value: unknown): ChatImageResult {
  const o = obj(value, 'result')
  const mediaType = str(o, 'mediaType')
  if (!(CHAT_IMAGE_TYPES as readonly string[]).includes(mediaType)) fail(`unknown mediaType ${mediaType}`)
  const data = str(o, 'data')
  if (!data) fail('data is empty')
  return { mediaType, data }
}

/** `chat.commands` and `chat.permissions` params (the desktop's side): just `tabId`. */
export function parseChatCommandsParams(params: unknown): ChatTabParams {
  return { tabId: str(obj(params, 'params'), 'tabId') }
}

export const parseChatPermissionsParams = parseChatCommandsParams

/** `chat.commands` result (the phone's side). `terminalOnly` other than `true` is absent. */
export function parseChatCommandsResult(value: unknown): ChatCommandsResult {
  const o = obj(value, 'result')
  return {
    commands: arr(o, 'commands').map((raw) => {
      const c = obj(raw, 'command')
      const command: ChatCommandEntry = { name: str(c, 'name') }
      const description = optStr(c, 'description')
      if (description !== undefined) command.description = description
      const argumentHint = optStr(c, 'argumentHint')
      if (argumentHint !== undefined) command.argumentHint = argumentHint
      if (flag(c, 'terminalOnly')) command.terminalOnly = true
      if (flag(c, 'desktopOnly')) command.desktopOnly = true
      return command
    })
  }
}

/**
 * `chat.btw` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `tabId`, or a blank question or one over {@link ChatLimits.btwQuestion} characters.
 */
export function parseChatBtwParams(params: unknown): ChatBtwParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const question = str(o, 'question')
  if (question.length > ChatLimits.btwQuestion) fail(`question over ${ChatLimits.btwQuestion} characters`)
  if (!question.trim()) fail('question is empty')
  return { tabId, question }
}

/** `chat.btw` result (the phone's side). `response` is a string or `null`; absent reads as `null`. */
export function parseChatBtwResult(value: unknown): ChatBtwResult {
  const o = obj(value, 'result')
  const result: ChatBtwResult = { response: optStr(o, 'response') ?? null }
  if (flag(o, 'synthetic')) result.synthetic = true
  return result
}

/**
 * `chat.bash` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `tabId`, or a blank command or one over {@link ChatLimits.bashCommand} characters.
 */
export function parseChatBashParams(params: unknown): ChatBashParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const command = str(o, 'command')
  if (command.length > ChatLimits.bashCommand) fail(`command over ${ChatLimits.bashCommand} characters`)
  if (!command.trim()) fail('command is empty')
  return { tabId, command }
}

/** `chat.fork` params (the desktop's side). Throws ProtocolError — `bad-request` — on a missing `tabId` or `itemId`. */
export function parseChatForkParams(params: unknown): ChatForkParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const itemId = str(o, 'itemId')
  if (!tabId || !itemId) fail('tabId and itemId must not be empty')
  return { tabId, itemId }
}

/** `chat.fork` result (the phone's side). */
export function parseChatForkResult(value: unknown): ChatForkResult {
  const o = obj(value, 'result')
  const result: ChatForkResult = { taskId: str(o, 'taskId'), name: str(o, 'name') }
  if (flag(o, 'sharesFolder')) result.sharesFolder = true
  return result
}

/**
 * `chat.search` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `tabId`, or a blank query or one over {@link ChatLimits.searchQuery} characters.
 */
export function parseChatSearchParams(params: unknown): ChatSearchParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const query = str(o, 'query')
  if (query.length > ChatLimits.searchQuery) fail(`query over ${ChatLimits.searchQuery} characters`)
  if (!query.trim()) fail('query is empty')
  return { tabId, query }
}

/** `chat.search` result (the phone's side). A hit's `count` is at least 1. */
export function parseChatSearchResult(value: unknown): ChatSearchResult {
  const o = obj(value, 'result')
  const matches = arr(o, 'matches').map((raw) => {
    const hit = obj(raw, 'match')
    const count = int(hit, 'count')
    if (count < 1) fail('count must be at least 1')
    return { itemId: str(hit, 'itemId'), count }
  })
  return { matches, total: int(o, 'total') }
}

/** `chat.task.stop` params (the desktop's side). Throws ProtocolError — `bad-request` — on a missing field. */
export function parseChatTaskStopParams(params: unknown): ChatTaskStopParams {
  const o = obj(params, 'params')
  return { tabId: str(o, 'tabId'), taskId: str(o, 'taskId') }
}

/**
 * `chat.queue` params (the desktop's side). Throws ProtocolError — `bad-request` — on
 * a missing `tabId` or `id`, an unknown `action`, or an `edit` whose `text` is
 * missing, blank or over {@link ChatLimits.send} characters.
 */
export function parseChatQueueParams(params: unknown): ChatQueueParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const id = str(o, 'id')
  const action = oneOf(o, 'action', CHAT_QUEUE_ACTIONS)
  if (action !== 'edit') return { tabId, id, action }
  const text = str(o, 'text')
  if (text.length > ChatLimits.send) fail(`text over ${ChatLimits.send} characters`)
  if (!text.trim()) fail('text is empty')
  return { tabId, id, action, text }
}

function oneOf<T extends string>(o: Obj, key: string, allowed: readonly T[]): T {
  const value = str(o, key)
  if (!(allowed as readonly string[]).includes(value)) fail(`unknown ${key} ${value}`)
  return value as T
}

/**
 * `chat.permissions.update` params (the desktop's side). Throws ProtocolError —
 * `bad-request` — on a missing `tabId`, an unknown `kind`, `behavior` or `action`, or
 * a blank rule or one over {@link ChatLimits.permissionRule} characters.
 */
export function parseChatPermissionsUpdateParams(params: unknown): ChatPermissionsUpdateParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const kind = oneOf(o, 'kind', CHAT_PERMISSION_KINDS)
  const behavior = oneOf(o, 'behavior', CHAT_PERMISSION_BEHAVIORS)
  const rule = str(o, 'rule')
  if (rule.length > ChatLimits.permissionRule) fail(`rule over ${ChatLimits.permissionRule} characters`)
  if (!rule.trim()) fail('rule is empty')
  return { tabId, kind, behavior, rule, action: oneOf(o, 'action', CHAT_PERMISSION_ACTIONS) }
}

/**
 * `chat.permissions` and `chat.permissions.update` result (the phone's side). A source
 * of a kind this build doesn't know is skipped.
 */
export function parseChatPermissionsResult(value: unknown): ChatPermissionsResult {
  const o = obj(value, 'result')
  const sources: ChatPermissionSource[] = []
  for (const raw of arr(o, 'sources')) {
    const s = obj(raw, 'source')
    const kind = str(s, 'kind')
    if (!(CHAT_PERMISSION_KINDS as readonly string[]).includes(kind)) continue
    const source: ChatPermissionSource = {
      kind: kind as ChatPermissionKind,
      path: str(s, 'path'),
      exists: bool(s, 'exists'),
      allow: strings(s, 'allow'),
      ask: strings(s, 'ask'),
      deny: strings(s, 'deny')
    }
    const error = optStr(s, 'error')
    if (error !== undefined) source.error = error
    sources.push(source)
  }
  return { sources }
}

/**
 * `chat.plugins` params (the desktop's side). Throws ProtocolError — `bad-request` — on
 * a missing `tabId` or a `query` over {@link ChatLimits.pluginQuery} characters. A blank
 * `query` is absent.
 */
export function parseChatPluginsParams(params: unknown): ChatPluginsParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const query = optStr(o, 'query')
  if (query !== undefined && query.length > ChatLimits.pluginQuery) fail(`query over ${ChatLimits.pluginQuery} characters`)
  return query?.trim() ? { tabId, query } : { tabId }
}

/** `chat.plugins` result (the phone's side). `installed` other than `true` is absent. */
export function parseChatPluginsResult(value: unknown): ChatPluginsResult {
  const o = obj(value, 'result')
  const installed = arr(o, 'installed').map((raw): ChatInstalledPlugin => {
    const p = obj(raw, 'plugin')
    const plugin: ChatInstalledPlugin = {
      id: str(p, 'id'), name: str(p, 'name'), marketplace: str(p, 'marketplace'), scope: str(p, 'scope'), enabled: bool(p, 'enabled')
    }
    const version = optStr(p, 'version')
    if (version !== undefined) plugin.version = version
    if (!absent(p, 'notes')) {
      const notes = strings(p, 'notes')
      if (notes.length > 0) plugin.notes = notes
    }
    return plugin
  })
  const available = arr(o, 'available').map((raw): ChatAvailablePlugin => {
    const p = obj(raw, 'plugin')
    const plugin: ChatAvailablePlugin = { id: str(p, 'id'), name: str(p, 'name'), marketplace: str(p, 'marketplace') }
    const description = optStr(p, 'description')
    if (description !== undefined) plugin.description = description
    const installCount = optInt(p, 'installCount')
    if (installCount !== undefined) plugin.installCount = installCount
    if (flag(p, 'installed')) plugin.installed = true
    return plugin
  })
  return { installed, available, availableCount: int(o, 'availableCount') }
}

/**
 * `chat.plugins.change` params (the desktop's side). Throws ProtocolError — `bad-request` —
 * on a missing `tabId`, an unknown `action` or `scope`, or an empty `pluginId` or one over
 * {@link ChatLimits.pluginId} characters.
 */
export function parseChatPluginsChangeParams(params: unknown): ChatPluginsChangeParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const action = oneOf(o, 'action', CHAT_PLUGIN_ACTIONS)
  const pluginId = str(o, 'pluginId')
  if (!pluginId) fail('pluginId is empty')
  if (pluginId.length > ChatLimits.pluginId) fail(`pluginId over ${ChatLimits.pluginId} characters`)
  const out: ChatPluginsChangeParams = { tabId, action, pluginId }
  if (!absent(o, 'scope')) out.scope = oneOf(o, 'scope', CHAT_PLUGIN_SCOPES)
  return out
}

/** `chat.plugins.change` result (the phone's side). `reloaded` other than `true` is absent. */
export function parseChatPluginsChangeResult(value: unknown): ChatPluginsChangeResult {
  const o = obj(value, 'result')
  const out: ChatPluginsChangeResult = {}
  if (flag(o, 'reloaded')) out.reloaded = true
  const errors = optInt(o, 'pluginErrors')
  if (errors !== undefined) out.pluginErrors = errors
  return out
}

/** `chat.codex.permissions` params (the desktop's side): only `tabId`. */
export const parseChatCodexPermissionsParams = parseChatCommandsParams

/**
 * `chat.codex.permissions.update` params (the desktop's side). Throws ProtocolError —
 * `bad-request` — on a missing `tabId`, an unknown change `kind`, `reviewer` or
 * `action`, or a folder that is blank or over 4096 characters.
 */
export function parseChatCodexPermissionsUpdateParams(params: unknown): ChatCodexPermissionsUpdateParams {
  const o = obj(params, 'params')
  const tabId = str(o, 'tabId')
  const c = obj(o.change, 'change')
  const kind = str(c, 'kind')
  switch (kind) {
    case 'mode': {
      const mode = str(c, 'mode')
      if (!mode) fail('mode is empty')
      return { tabId, change: { kind, mode } }
    }
    case 'reviewer':
      return { tabId, change: { kind, reviewer: oneOf(c, 'reviewer', CHAT_CODEX_REVIEWERS) } }
    case 'network':
      return { tabId, change: { kind, enabled: bool(c, 'enabled') } }
    case 'writable-root': {
      const path = str(c, 'path')
      if (!path.trim()) fail('path is empty')
      if (path.length > 4096) fail('path over 4096 characters')
      return { tabId, change: { kind, path, action: oneOf(c, 'action', CHAT_PERMISSION_ACTIONS) } }
    }
    case 'profile': {
      if (c.profile === null || absent(c, 'profile')) return { tabId, change: { kind, profile: null } }
      const profile = str(c, 'profile')
      if (profile.length > 200) fail('profile over 200 characters')
      return { tabId, change: { kind, profile } }
    }
    case 'save-defaults':
      return { tabId, change: { kind } }
    default:
      return fail(`unknown change kind ${kind}`)
  }
}

/** `chat.codex.permissions` and `.update` result (the phone's side). An unknown `reviewer` reads as `user`. */
export function parseChatCodexPermissionsResult(value: unknown): ChatCodexPermissionsResult {
  const o = obj(value, 'result')
  const reviewer = str(o, 'reviewer')
  const out: ChatCodexPermissionsResult = {
    mode: str(o, 'mode'),
    reviewer: (CHAT_CODEX_REVIEWERS as readonly string[]).includes(reviewer) ? reviewer as ChatCodexReviewer : 'user',
    networkAccess: bool(o, 'networkAccess'),
    writableRoots: strings(o, 'writableRoots'),
    cwd: str(o, 'cwd'),
    profiles: arr(o, 'profiles').map((raw): ChatCodexProfile => {
      const p = obj(raw, 'profile')
      const profile: ChatCodexProfile = { id: str(p, 'id'), allowed: bool(p, 'allowed') }
      const description = optStr(p, 'description')
      if (description !== undefined) profile.description = description
      return profile
    }),
    locked: absent(o, 'locked') ? [] : strings(o, 'locked')
  }
  const profile = optStr(o, 'profile')
  if (profile !== undefined) out.profile = profile
  const summary = optStr(o, 'summary')
  if (summary !== undefined) out.summary = summary
  const configPath = optStr(o, 'configPath')
  if (configPath !== undefined) out.configPath = configPath
  return out
}

/** `task.new` result (the phone's side). */
export function parseTaskNewResult(value: unknown): TaskNewResult {
  const o = obj(value, 'result')
  return { taskId: str(o, 'taskId'), tabId: str(o, 'tabId') }
}

/**
 * `stream.new` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `projectId`, a blank `name`, a `worktree` that isn't a boolean, or a blank
 * `branch` or `baseBranch` with `worktree: true`. `name` and `branch` come back
 * trimmed; without a worktree `branch` and `baseBranch` are dropped.
 */
export function parseStreamNewParams(params: unknown): StreamNewParams {
  const o = obj(params, 'params')
  const projectId = str(o, 'projectId')
  const name = str(o, 'name').trim()
  if (!name) fail('name is empty')
  const worktree = bool(o, 'worktree')
  const out: StreamNewParams = { projectId, name, worktree }
  if (!worktree) return out
  const branch = optStr(o, 'branch')?.trim()
  if (branch !== undefined) {
    if (!branch) fail('branch is empty')
    out.branch = branch
  }
  const baseBranch = optStr(o, 'baseBranch')
  if (baseBranch !== undefined) {
    if (!baseBranch.trim()) fail('baseBranch is empty')
    out.baseBranch = baseBranch
  }
  return out
}

/** `stream.new` result (the phone's side). */
export function parseStreamNewResult(value: unknown): StreamNewResult {
  return { streamId: str(obj(value, 'result'), 'streamId') }
}

/**
 * `project.new` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * blank `name` or one over {@link ChatLimits.projectName} characters. `name` comes back
 * trimmed; whether it makes a valid folder name is the desktop's call.
 */
export function parseProjectNewParams(params: unknown): ProjectNewParams {
  const name = str(obj(params, 'params'), 'name').trim()
  if (!name) fail('name is empty')
  if (name.length > ChatLimits.projectName) fail(`name over ${ChatLimits.projectName} characters`)
  return { name }
}

/**
 * `stream.run` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `projectId` or `streamId`, an unknown `action`, or a `commandId` or `taskId`
 * that isn't a non-empty string.
 */
export function parseStreamRunParams(params: unknown): StreamRunParams {
  const o = obj(params, 'params')
  const out: StreamRunParams = { projectId: str(o, 'projectId'), streamId: str(o, 'streamId'), action: oneOf(o, 'action', STREAM_RUN_ACTIONS) }
  const commandId = optNonEmpty(o, 'commandId')
  if (commandId !== undefined) out.commandId = commandId
  const taskId = optNonEmpty(o, 'taskId')
  if (taskId !== undefined) out.taskId = taskId
  return out
}

/**
 * `stream.logs` params (the desktop's side). Throws ProtocolError — `bad-request` — on a
 * missing `projectId` or `streamId`, or an empty `commandId`.
 */
export function parseStreamLogsParams(params: unknown): StreamLogsParams {
  const o = obj(params, 'params')
  const out: StreamLogsParams = { projectId: str(o, 'projectId'), streamId: str(o, 'streamId') }
  const commandId = optNonEmpty(o, 'commandId')
  if (commandId !== undefined) out.commandId = commandId
  return out
}

function optNonEmpty(o: Obj, key: string): string | undefined {
  const value = optStr(o, key)
  if (value === '') fail(`${key} is empty`)
  return value
}

/** `stream.logs` result (the phone's side). */
export function parseStreamLogsResult(value: unknown): StreamLogsResult {
  const o = obj(value, 'result')
  const out: StreamLogsResult = { text: str(o, 'text') }
  if (o.truncated === true) out.truncated = true
  return out
}

/**
 * `stream.push.status` and `stream.push` params (the desktop's side).
 * Throws ProtocolError — `bad-request` — on a missing `projectId` or `streamId`.
 */
export function parseStreamPushParams(params: unknown): StreamPushParams {
  const o = obj(params, 'params')
  return { projectId: str(o, 'projectId'), streamId: str(o, 'streamId') }
}

/** `stream.push.status` result (the phone's side). An empty `remote` or `upstream` is absent. */
export function parseStreamPushStatusResult(value: unknown): StreamPushStatusResult {
  const o = obj(value, 'result')
  const out: StreamPushStatusResult = { branch: str(o, 'branch'), ahead: int(o, 'ahead'), behind: int(o, 'behind') }
  const remote = optStr(o, 'remote')
  if (remote) out.remote = remote
  const upstream = optStr(o, 'upstream')
  if (upstream) out.upstream = upstream
  return out
}

/** `stream.push` result (the phone's side). An unknown `status` is malformed. */
export function parseStreamPushResult(value: unknown): StreamPushResult {
  const o = obj(value, 'result')
  const status = str(o, 'status')
  if (!(STREAM_PUSH_STATUSES as readonly string[]).includes(status)) fail(`unknown status ${status}`)
  const out: StreamPushResult = { status: status as StreamPushStatusValue, message: str(o, 'message') }
  const upstream = optStr(o, 'upstream')
  if (upstream) out.upstream = upstream
  if (o.commits !== undefined) out.commits = int(o, 'commits')
  return out
}

/**
 * `stream.commands.get` and `stream.commands.suggest` params (the desktop's side).
 * Throws ProtocolError — `bad-request` — on a missing `projectId` or an empty `streamId`.
 */
export function parseStreamCommandsParams(params: unknown): StreamCommandsParams {
  const o = obj(params, 'params')
  const out: StreamCommandsParams = { projectId: str(o, 'projectId') }
  const streamId = optNonEmpty(o, 'streamId')
  if (streamId !== undefined) out.streamId = streamId
  return out
}

function parseStreamCommand(value: unknown): StreamCommand {
  const o = obj(value, 'command')
  return { id: str(o, 'id'), name: str(o, 'name'), command: str(o, 'command') }
}

/** `stream.commands.get` result (the phone's side). An empty `inherited` is absent. */
export function parseStreamCommandsResult(value: unknown): StreamCommandsResult {
  const o = obj(value, 'result')
  const out: StreamCommandsResult = { commands: arr(o, 'commands').map(parseStreamCommand) }
  if (!absent(o, 'inherited')) {
    const inherited = arr(o, 'inherited').map(parseStreamCommand)
    if (inherited.length > 0) out.inherited = inherited
  }
  return out
}

/**
 * `stream.commands.set` params (the desktop's side). Throws ProtocolError —
 * `bad-request` — on a missing `projectId`, an empty `streamId` or `id`, a blank
 * name or command, one over {@link ChatLimits.commandName} or
 * {@link ChatLimits.commandLine} characters, more than {@link ChatLimits.streamCommands}
 * commands, or two names that are the same ignoring case. Names and commands come
 * back trimmed.
 */
export function parseStreamCommandsSetParams(params: unknown): StreamCommandsSetParams {
  const o = obj(params, 'params')
  const list = arr(o, 'commands')
  if (list.length > ChatLimits.streamCommands) fail(`more than ${ChatLimits.streamCommands} commands`)
  const seen = new Set<string>()
  const commands = list.map((value) => {
    const c = obj(value, 'command')
    const name = str(c, 'name').trim()
    const command = str(c, 'command').trim()
    if (!name) fail('name is empty')
    if (!command) fail('command is empty')
    if (name.length > ChatLimits.commandName) fail(`name over ${ChatLimits.commandName} characters`)
    if (command.length > ChatLimits.commandLine) fail(`command over ${ChatLimits.commandLine} characters`)
    const key = name.toLowerCase()
    if (seen.has(key)) fail(`two commands are named "${name}"`)
    seen.add(key)
    const id = optNonEmpty(c, 'id')
    return id !== undefined ? { id, name, command } : { name, command }
  })
  const out: StreamCommandsSetParams = { projectId: str(o, 'projectId'), commands }
  const streamId = optNonEmpty(o, 'streamId')
  if (streamId !== undefined) out.streamId = streamId
  return out
}

/** `stream.commands.suggest` result (the phone's side). */
export function parseStreamCommandsSuggestResult(value: unknown): StreamCommandsSuggestResult {
  const o = obj(value, 'result')
  return {
    commands: arr(o, 'commands').map((item) => {
      const c = obj(item, 'command')
      return { name: str(c, 'name'), command: str(c, 'command') }
    })
  }
}

/** `project.new` result (the phone's side). */
export function parseProjectNewResult(value: unknown): ProjectNewResult {
  return { projectId: str(obj(value, 'result'), 'projectId') }
}

/** A queued prompt's text: not blank, at most {@link ChatLimits.queueText} characters, trimmed. */
function queueText(o: Obj): string {
  const text = str(o, 'text').trim()
  if (!text) fail('text is empty')
  if (text.length > ChatLimits.queueText) fail(`text over ${ChatLimits.queueText} characters`)
  return text
}

/**
 * `queue.update` params (the desktop's side). Throws ProtocolError — `bad-request` — on
 * a missing `projectId`, an unknown `action`, or a field the action needs missing or
 * malformed (a blank or too-long `text` among them). Fields the action doesn't use are
 * dropped.
 */
export function parseQueueUpdateParams(params: unknown): QueueUpdateParams {
  const o = obj(params, 'params')
  const projectId = str(o, 'projectId')
  const action = oneOf(o, 'action', QUEUE_ACTIONS)
  switch (action) {
    case 'add': {
      const out: QueueUpdateParams = { projectId, action, text: queueText(o) }
      const streamId = optStr(o, 'streamId')
      if (streamId !== undefined) out.streamId = streamId
      return out
    }
    case 'edit':
      return { projectId, action, itemId: str(o, 'itemId'), text: queueText(o) }
    case 'remove':
      return { projectId, action, itemId: str(o, 'itemId') }
    case 'move':
      return { projectId, action, itemId: str(o, 'itemId'), toIndex: int(o, 'toIndex') }
    case 'auto-run':
      return { projectId, action, streamId: str(o, 'streamId'), on: bool(o, 'on') }
  }
}

/** `queue.update` result (the phone's side). */
export function parseQueueUpdateResult(value: unknown): QueueUpdateResult {
  const o = obj(value, 'result')
  const itemId = optStr(o, 'itemId')
  return itemId === undefined ? {} : { itemId }
}

/** `queue.run` params (the desktop's side). Throws ProtocolError on a missing `projectId` or `itemId`. */
export function parseQueueRunParams(params: unknown): QueueRunParams {
  const o = obj(params, 'params')
  return { projectId: str(o, 'projectId'), itemId: str(o, 'itemId') }
}

/** `queue.run` result (the phone's side). */
export function parseQueueRunResult(value: unknown): QueueRunResult {
  return { taskId: str(obj(value, 'result'), 'taskId') }
}

function scheduleText(o: Obj, key: string, limit: number): string {
  const text = str(o, key).trim()
  if (!text) fail(`${key} is empty`)
  if (text.length > limit) fail(`${key} over ${limit} characters`)
  return text
}

/**
 * `schedule.update` params (the desktop's side). Throws ProtocolError — `bad-request` —
 * on a missing `projectId`, an unknown `action`, or a field the action needs missing
 * or malformed. Fields the action doesn't use are dropped.
 */
export function parseScheduleUpdateParams(params: unknown): ScheduleUpdateParams {
  const o = obj(params, 'params')
  const projectId = str(o, 'projectId')
  const action = oneOf(o, 'action', SCHEDULE_ACTIONS)
  const out: ScheduleUpdateParams = { projectId, action }
  const every = (): void => {
    const n = int(o, 'every')
    if (n < 1) fail('every must be at least 1')
    out.every = n
  }
  const startAt = (): void => {
    const at = optInt(o, 'startAt')
    if (at !== undefined) {
      if (at <= 0) fail('startAt must be a time')
      out.startAt = at
    }
  }
  switch (action) {
    case 'add': {
      out.name = scheduleText(o, 'name', ChatLimits.scheduleName)
      out.prompt = scheduleText(o, 'prompt', ChatLimits.schedulePrompt)
      every()
      out.unit = oneOf(o, 'unit', SCHEDULE_UPDATE_UNITS)
      const streamId = optStr(o, 'streamId')
      if (streamId !== undefined) out.streamId = streamId
      startAt()
      return out
    }
    case 'edit': {
      out.scheduleId = str(o, 'scheduleId')
      if (o.name !== undefined && o.name !== null) out.name = scheduleText(o, 'name', ChatLimits.scheduleName)
      if (o.prompt !== undefined && o.prompt !== null) out.prompt = scheduleText(o, 'prompt', ChatLimits.schedulePrompt)
      if (o.every !== undefined && o.every !== null) every()
      if (o.unit !== undefined && o.unit !== null) out.unit = oneOf(o, 'unit', SCHEDULE_UPDATE_UNITS)
      if (o.streamId === null) out.streamId = null
      else if (o.streamId !== undefined) out.streamId = str(o, 'streamId')
      startAt()
      return out
    }
    case 'pause':
      out.scheduleId = str(o, 'scheduleId')
      out.paused = bool(o, 'paused')
      return out
    case 'remove':
      out.scheduleId = str(o, 'scheduleId')
      return out
  }
}

/** `schedule.update` result (the phone's side). */
export function parseScheduleUpdateResult(value: unknown): ScheduleUpdateResult {
  return { scheduleId: str(obj(value, 'result'), 'scheduleId') }
}

/** `schedule.run` params (the desktop's side). Throws ProtocolError on a missing `projectId` or `scheduleId`. */
export function parseScheduleRunParams(params: unknown): ScheduleRunParams {
  const o = obj(params, 'params')
  return { projectId: str(o, 'projectId'), scheduleId: str(o, 'scheduleId') }
}

/** `schedule.run` result (the phone's side). */
export function parseScheduleRunResult(value: unknown): ScheduleRunResult {
  return { taskId: str(obj(value, 'result'), 'taskId') }
}

/** `branches.list` params (the desktop's side). Throws ProtocolError on a missing `projectId`. */
export function parseBranchesListParams(params: unknown): BranchesListParams {
  return { projectId: str(obj(params, 'params'), 'projectId') }
}

/** `branches.list` result (the phone's side). A branch that isn't a string throws. */
export function parseBranchesListResult(value: unknown): BranchesListResult {
  const o = obj(value, 'result')
  const branches = arr(o, 'branches').map((branch) => {
    if (typeof branch !== 'string') fail('branches must be strings')
    return branch
  })
  return { branches, defaultBase: str(o, 'defaultBase') }
}

/** `tokens.usage` params (the desktop's side). Throws ProtocolError on an empty `projectId`. */
export function parseTokensUsageParams(params: unknown): TokensUsageParams {
  const projectId = optNonEmpty(obj(params, 'params'), 'projectId')
  return projectId === undefined ? {} : { projectId }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

function day(o: Obj, key: string): string {
  const value = str(o, key)
  if (!DAY_RE.test(value)) fail(`${key} must be YYYY-MM-DD`)
  return value
}

function parseTokensUsageRow(value: unknown): TokensUsageRow {
  const o = obj(value, 'row')
  return {
    day: day(o, 'day'),
    agent: str(o, 'agent'),
    model: str(o, 'model'),
    input: int(o, 'input'),
    output: int(o, 'output'),
    cacheRead: int(o, 'cacheRead'),
    cacheWrite: int(o, 'cacheWrite')
  }
}

/** `tokens.usage` result (the phone's side). A day that isn't `YYYY-MM-DD`, or a missing or negative count, throws. */
export function parseTokensUsageResult(value: unknown): TokensUsageResult {
  const o = obj(value, 'result')
  const projects = arr(o, 'projects').map((entry): TokensUsageProject => {
    const p = obj(entry, 'project')
    const out: TokensUsageProject = { projectId: str(p, 'projectId'), rows: arr(p, 'rows').map(parseTokensUsageRow) }
    if (flag(p, 'unavailable')) out.unavailable = true
    return out
  })
  return { today: day(o, 'today'), scannedAt: int(o, 'scannedAt'), projects }
}

export function parseChatOpenResult(value: unknown): ChatOpenResult {
  const o = obj(value, 'result')
  return { seq: int(o, 'seq'), view: parseChatView(o.view) }
}

export function parseChatEarlierResult(value: unknown): ChatEarlierResult {
  const o = obj(value, 'result')
  return { items: arr(o, 'items').map(parseChatViewItem), hasEarlier: bool(o, 'hasEarlier') }
}

export function parseChatDetailResult(value: unknown): ChatDetailResult {
  const o = obj(value, 'result')
  switch (o.kind) {
    case 'tool': {
      const input = str(o, 'input')
      const result = optStr(o, 'result')
      return result !== undefined ? { kind: 'tool', input, result } : { kind: 'tool', input }
    }
    case 'text':
      return { kind: 'text', markdown: str(o, 'markdown') }
    default:
      return fail('detail kind has an unknown value')
  }
}

/**
 * A `res.result` for a chat op (the phone's side). `chat.close`, `send`, `answer` and
 * `interrupt` answer `{}`; anything they carry is ignored. Returns null for a non-chat op.
 */
export function parseChatResult(op: string, value: unknown): ChatResult | null {
  switch (op) {
    case ChatOp.Open:
      return parseChatOpenResult(value)
    case ChatOp.Earlier:
      return parseChatEarlierResult(value)
    case ChatOp.Detail:
      return parseChatDetailResult(value)
    case ChatOp.Close:
    case ChatOp.Send:
    case ChatOp.Answer:
    case ChatOp.Interrupt:
      obj(value, 'result')
      return {}
    default:
      return null
  }
}

/** Cuts `text` to `limit` characters, ending in "…" when it had to (§6.2). */
export function capText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  // Don't split a surrogate pair.
  let end = limit - 1
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return { text: `${text.slice(0, end)}…`, truncated: true }
}
