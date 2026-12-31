import { DEFAULT_MOBILE_CONFIG, type MobileConfig } from './mobile'
import type { OutputStyle } from './output-style'
import type { Reviewer, ReviewSettings } from './review'
import type { TaskPrAlert } from './stream-pr'

export type TabType = 'terminal' | 'browser' | 'claude' | 'claude-chat' | 'codex' | 'codex-chat' | 'pi' | 'pi-chat' | 'gemini' | 'gemini-chat' | 'vibe' | 'vibe-chat' | 'diff' | 'editor' | 'notebook' | 'note'

export const AI_TAB_TYPES = ['claude', 'codex', 'pi', 'gemini', 'vibe'] as const
export type AiTabType = typeof AI_TAB_TYPES[number]

export const AI_TAB_META: Record<AiTabType, { label: string; command: string }> = {
  claude: { label: 'Claude Code', command: 'claude' },
  codex: { label: 'Codex', command: 'codex' },
  pi: { label: 'Pi', command: 'pi' },
  // Keep the persisted tab and protocol ID for existing tasks.
  gemini: { label: 'Antigravity', command: 'agy' },
  // Mistral's CLI. Its chat runs the `vibe-acp` installed beside it (`vibeAcpCommand`).
  vibe: { label: 'Vibe', command: 'vibe' }
}

/**
 * DevTool's chat view, one tab type per agent: the same CLI, login and session
 * files as the agent's terminal tab, driven from main instead of a PTY (Claude
 * through the Agent SDK, Codex through `codex app-server`, Pi through `pi --mode rpc`, Antigravity through `agy acp`,
 * Mistral Vibe through `vibe-acp`).
 */
export const CHAT_TAB_TYPES = ['claude-chat', 'codex-chat', 'pi-chat', 'gemini-chat', 'vibe-chat'] as const
export type ChatTabType = typeof CHAT_TAB_TYPES[number]

export function isChatTabType(type: TabType | string): type is ChatTabType {
  return (CHAT_TAB_TYPES as readonly string[]).includes(type)
}

/** The agent a chat tab runs. */
export function chatTabAgent(type: ChatTabType): AiTabType {
  return type === 'claude-chat' ? 'claude' : type === 'codex-chat' ? 'codex' : type === 'pi-chat' ? 'pi' : type === 'vibe-chat' ? 'vibe' : 'gemini'
}

/** The chat tab type for an agent. */
export function chatTabTypeFor(agent: AiTabType): ChatTabType {
  return `${agent}-chat`
}

/**
 * Tabs that run a coding agent: the terminal AI tabs plus the chat tabs. Status,
 * the inbox and the sidebar's activity line treat them all alike.
 */
export function isAgentTabType(type: TabType): boolean {
  return isChatTabType(type) || (AI_TAB_TYPES as readonly string[]).includes(type)
}

/** The agent behind a chat or terminal agent tab, or null for other tabs. */
export function agentOfTab(type: TabType): AiTabType | null {
  if (isChatTabType(type)) return chatTabAgent(type)
  return (AI_TAB_TYPES as readonly string[]).includes(type) ? type as AiTabType : null
}

export const CLAUDE_CHAT_LABEL = 'Claude'

/** A chat tab's title: the agent's short name. */
export const CHAT_TAB_LABEL: Record<ChatTabType, string> = { 'claude-chat': CLAUDE_CHAT_LABEL, 'codex-chat': 'Codex', 'pi-chat': 'Pi', 'gemini-chat': 'Antigravity', 'vibe-chat': 'Vibe' }

/** Which way a new agent tab opens: the terminal UI, or DevTool's chat. */
export type ClaudeView = 'terminal' | 'chat'

/** What a task is called until its first prompt names it. */
export const NEW_TASK_NAME = 'New Task'

/** The agents an empty task's prompt box can start, each as a chat or a terminal. */
export const PROMPT_BOX_AGENTS = ['claude-chat', 'claude', 'codex-chat', 'codex', 'pi-chat', 'pi', 'gemini-chat', 'gemini', 'vibe-chat', 'vibe'] as const
export type PromptBoxAgent = typeof PROMPT_BOX_AGENTS[number]

/**
 * The live state of one tab's process. Lives in shared rather than in the
 * renderer's TabStatusContext because main keeps the authoritative copy too
 * (see `src/main/tab-activity-registry.ts`) for the phone's inbox.
 */
export type TabStatusValue = 'working' | 'attention' | 'exited' | null

/** Main's status for a tab, as windows mirror it (`since` is null when main never heard of it). */
export interface HostTabStatus {
  status: TabStatusValue
  since: number | null
}

export interface Tab {
  id: string
  type: TabType
  title: string
  url?: string
  sessionId?: string
  filePath?: string
  noteId?: string
  /** Terminal spawn directory; when omitted, the task/project directory is used. */
  cwd?: string
  /** A browser tab showing a chat's Artifact page: the chat tab it came from and the published URL. */
  artifact?: { chatTabId: string; url: string; title?: string }
}

export interface ProjectNote {
  id: string
  name: string
  content: string
  createdAt: number
  updatedAt: number
}

/**
 * What one window remembers per task beyond the task itself: the file-browser
 * sidebar. The pane layout (columns, widths, active tabs) lives on the task.
 */
export interface TaskViewState {
  fileBrowserOpen?: boolean
  fileBrowserActiveTab?: FileBrowserTab
}

/**
 * Inbox triage state for a task. Every field is optional, so tasks written by older
 * builds need no migration — the whole object is simply absent.
 */
export interface TaskInboxState {
  /** Stamped when the task is switched to. Drives unread. */
  visitedAt?: number
  /** Any meaningful event: hook notification/stop, terminal bell, PTY exit. */
  eventAt?: number
  /** Question / permission / bell specifically — a subset of eventAt. */
  attentionAt?: number
  snoozedAt?: number
  /** Epoch ms wake time. Absent when snoozeUntilAttention is set. */
  snoozedUntil?: number
  snoozeUntilAttention?: boolean
  /** Manual "mark unread"; cleared on the next visit. */
  forcedUnread?: boolean
  /**
   * The start of the agent's last answer (`AgentActivity.lastAnswer`), kept so the
   * desk inbox can preview it after a restart, when live activity is gone.
   */
  preview?: string
}

/**
 * One column of a task's pane row. Never empty: a pane exists only while it holds a tab.
 * `width` is the pane's share of the row (the shares of a task's panes add up to 1).
 */
export interface TaskPane {
  tabs: Tab[]
  activeTabId: string
  width: number
}

/**
 * Where a task's landing (squash, rebase onto its stream, fast-forward the stream)
 * stopped. Persisted, so a conflict survives a restart; absent while nothing is
 * landing or after a landing went through.
 */
export interface TaskLanding {
  /**
   * `landing`: running. `conflict`: the rebase stopped in the task's worktree.
   * `blocked`: the stream's worktree refused the fast-forward (local changes).
   * `fixing`: the task's agent was asked to resolve the conflict (or, with
   * `cause: 'blocked'`, to deal with the stream's local changes).
   */
  state: 'landing' | 'conflict' | 'blocked' | 'fixing'
  /** `fixing`: what the agent was asked to fix. Absent = conflicts. */
  cause?: 'blocked'
  /**
   * What was asked for, so a stopped landing resumes the same way: `close` lands
   * and removes the worktree and branch (the task is being closed), `land` lands
   * and keeps the worktree, `update` only rebases onto the stream. Absent = `close`.
   */
  intent?: TaskLandingIntent
  /** The conflicted files (`conflict`), or the stream's files in the way (`blocked`). */
  files?: string[]
  /** `blocked`: git's error. `conflict`: set when the agent's fix ran into a stream that had moved on. */
  message?: string
  /**
   * `blocked`: how many of `files` are untracked in the stream's worktree (work
   * never committed there). DevTool can move those aside and retry.
   */
  untracked?: number
}

export type TaskLandingIntent = 'close' | 'land' | 'update'

/**
 * What a landing call (main's `TaskLandingManager`) came to.
 *  - `landed`: the stream was fast-forwarded to the task's squashed commit.
 *  - `updated`: the task's branch was rebased onto the stream's tip.
 *  - `nothing`: nothing to land, or (update) already on the stream's tip.
 *  - `conflict` / `blocked`: stopped; the same is on `Task.landing`.
 *  - `working`: refused, the task's agent is mid-turn.
 *  - `fixing`: the agent was asked to resolve the conflict.
 *  - `aborted`: the rebase was undone. `removed`: the worktree is gone.
 */
export type TaskLandingResult =
  | { status: 'landed' }
  | { status: 'updated' }
  | { status: 'nothing' }
  | { status: 'conflict'; files: string[] }
  | { status: 'blocked'; files: string[]; message: string; untracked?: number }
  | { status: 'working' }
  | { status: 'fixing' }
  | { status: 'aborted' }
  | { status: 'removed' }
  | { status: 'failed'; error: string }

/**
 * What landing the task would take into its stream right now, for the close
 * question: its commits the stream doesn't have, and how many paths are
 * uncommitted (DevTool's hooks file and setup leftovers not counted, as the
 * auto-commit leaves them out too).
 */
export interface TaskLandingPreview {
  commits: number
  uncommitted: number
}

/**
 * Merging a closing stream's branch into the branch it was cut from
 * (`WorkspaceConfig.baseBranch`) with a merge commit. Only committed work is
 * merged. A conflict or a blocked fast-forward changes nothing.
 */
export type StreamMergeResult =
  | { status: 'merged' }
  /** The base branch already has every commit of the stream. */
  | { status: 'nothing' }
  | { status: 'conflict'; files: string[] }
  /**
   * The base branch's checkout has local changes in files the merge touches.
   * `checkoutStreamId` is the stream working in that checkout, when one does
   * (Fix with AI starts its task there, `stream-merge-fix.ts`).
   */
  | { status: 'blocked'; files: string[]; message: string; checkout: string; checkoutStreamId?: string }
  | { status: 'failed'; error: string }

/**
 * Where a stream's branch stands against its remote (`stream-push.ts`). The
 * counts compare with the remote-tracking refs as last fetched; nothing is
 * fetched to work them out.
 */
export interface StreamPushStatus {
  /** The stream's branch: its worktree's, or what the project folder has checked out for `main`. */
  branch: string
  /** The remote a push goes to; null when the repo has none. */
  remote: string | null
  /** `origin/master`; null before the branch was ever pushed (the first push sets it). */
  upstream: string | null
  /** Commits on the branch the remote doesn't have. */
  ahead: number
  /** Commits on the upstream the branch doesn't have (as last fetched). */
  behind: number
}

/** A commit on a stream's branch that its remote doesn't have. */
export interface UnpushedCommit {
  hash: string
  subject: string
  author: string
  isoDate: string
}

/** Where a stream's branch stands, with the commits a push would send. */
export interface StreamUnpushed extends StreamPushStatus {
  /** Newest first, at most `UNPUSHED_LIMIT`; `ahead` counts them all. */
  commits: UnpushedCommit[]
}

/** Asking a project's remotes what they have (`fetchProjectRemotes`). */
export interface ProjectFetchResult {
  /** When the remotes last answered; null when they haven't since DevTool started. */
  at: number | null
  /** Why the last try failed (offline, not logged in). */
  error?: string
}

/** Pushing a stream's branch (`stream-push.ts`). Never forced. */
export type StreamPushResult =
  | { status: 'pushed'; branch: string; remote: string; upstream: string; commits: number }
  /** The remote has every commit already. */
  | { status: 'nothing'; branch: string; upstream: string }
  /** The remote has commits the branch doesn't: take them in first. */
  | { status: 'rejected'; message: string }
  /** git couldn't log in (no key, no stored credentials); it never prompts. */
  | { status: 'auth'; message: string }
  | { status: 'no-remote' }
  | { status: 'failed'; error: string }

/** Asking Claude to resolve a closing stream's merge conflict (`stream-merge-fix.ts`): the task it started. */
export type StreamMergeFixResult =
  | { ok: true; taskId: string }
  | { ok: false; error: string }

/**
 * One agent session (or one terminal) and the tabs that came with it. Lives in a
 * stream. In a worktree stream it gets a worktree of its own, on a branch off the
 * stream's, and closing it lands that branch back into the stream.
 */
export interface Task {
  id: string
  name: string
  /**
   * The name DevTool gave the task from its first prompt. While it is still the
   * task's name, main retitles the task once from the conversation, after the
   * agent's first answer (`main/task-titles.ts`), and drops this.
   */
  autoTitle?: string
  /**
   * The agent (or terminal) tab the task is about. Absent while the task has no tab
   * yet (a new task on its prompt box) or holds neither an agent nor a terminal.
   */
  mainTabId?: string
  /** One row of columns, left to right. Empty only while the task has no tab. */
  panes: TaskPane[]
  lastInteractedAt?: number
  inbox?: TaskInboxState
  /**
   * The task's own worktree (`baseBranch` = the stream's branch). Absent in the
   * project folder, before its first tab spawns, and for a task that shares its
   * stream's worktree.
   */
  workspace?: WorkspaceConfig
  /**
   * The task works in its stream's worktree, as every task did before task
   * worktrees: no worktree of its own, nothing to land. Stamped once on the tasks
   * of older worktree streams (`adoptTaskWorktrees` in streams-migration.ts).
   */
  sharesStreamWorktree?: true
  /**
   * The task gets a worktree of its own although its stream doesn't give them:
   * a `main` task started with the same-folder warning's Own worktree while
   * another agent works in the project folder. It lands back into the project
   * folder like any task worktree (`taskGetsOwnWorktree`).
   */
  ownWorktree?: true
  landing?: TaskLanding
  /**
   * The commits its landings put on its stream, oldest first (each one the
   * squashed commit the stream was fast-forwarded to). The project map marks
   * them as this task's once it is done.
   */
  landedCommits?: string[]
  /** Autopilot (desk redesign decision 7): main takes the task from its first turn to Done by itself. */
  autopilot?: TaskAutopilot
  /** Its stream's PR has a CI failure of its own (`stream-prs.ts`): the task needs you. Main's to set. */
  prAlert?: TaskPrAlert
  /**
   * Queued from the same-folder warning: the task waits (listed as snoozed) until
   * no other agent works in its folder, then main sends it `prompt`
   * (`main/queued-task-runner.ts`).
   */
  queued?: TaskQueuedStart
  /**
   * The tasks it starts after (`shared/task-plan.ts`): while it is queued it
   * waits until each has landed. Kept once it started, so a plan stays readable.
   */
  after?: TaskAfter[]
  /** Closed by dropping its work or keeping it on its branch: nothing landed, so tasks after it don't start. */
  closedUnlanded?: true
  /**
   * A draft another task's agent proposed (MCP `start_task` with `draft`): its
   * first prompt, written but not sent. It waits in the Inbox's Drafts group
   * until the user opens it, edits the prompt if needed and starts it
   * (`startDraftTask` in main); no worktree is made and no agent runs until then.
   */
  draft?: TaskDraft
  /** Proposed as a draft by another task's agent: that task, as it was named then. It is the user's task, so that agent is never woken by it. */
  proposedBy?: { taskId: string; name: string }
  /** Started by another task's agent through DevTool's MCP tools (`main/devtool-mcp.ts`): that task, as it was named then. */
  delegatedFrom?: { taskId: string; name: string; parentBranch?: string }
  /**
   * A judge of another task's Autopilot loop (`shared/loop.ts`): it works in
   * that task's folder (never a worktree of its own), scores the round through
   * MCP `submit_score`, and main closes it once it has.
   */
  judgeOf?: TaskJudgeOf
  /**
   * Forked from another task's chat at one of its agent's messages (`main/task-fork.ts`):
   * that task as it was named then, and the start of the message the conversation stops after.
   */
  forkedFrom?: TaskForkedFrom
  /** A run of one of the project's schedules (`shared/schedules.ts`): that schedule, as it was named then. */
  scheduledFrom?: { scheduleId: string; name: string }
  /**
   * A scheduled run whose agent said it found nothing new (MCP `nothing_new`):
   * main closes the task once its turn ends (`main/schedule-runner.ts`).
   */
  quietRun?: { note?: string }
  /**
   * The task's agent says everything asked of it is finished (MCP `mark_done`):
   * the row's green ✓ Finished, `summary` its preview. Only a mark: nothing
   * lands or closes. Main drops it when the agent gets another prompt
   * (`main/finished-mark.ts`). Shown through `finishedMark` (inbox-state.ts).
   */
  finished?: { at: number; summary?: string }
  /**
   * The tasks this task's agent started (`delegatedFrom` names this task on
   * each), oldest first, closed ones included: what "2 of 3 done" counts.
   */
  startedTaskIds?: string[]
}

/** A draft task's first prompt and how it starts (see `Task.draft`). Its agent is its chat tab's. */
export interface TaskDraft {
  prompt: string
  /** The permission mode it starts in (Claude's, or Codex's own); none for Pi. */
  mode?: string
  /** The model the chat starts on; unset keeps the agent's default. */
  model?: string
  /** Start it on Autopilot (asked for, and allowed by `mode`). */
  autopilot?: true
  /** Older data: a Codex review before landing. `reviewers` replaces it. */
  review?: true
  /** Autopilot's reviewers before landing, and how many reviews (`shared/review.ts`). */
  reviewers?: Reviewer[]
  reviewRounds?: number
  /** When it was proposed. */
  at: number
}

/** A task another one starts after (`Task.after`), as it was named then. */
export interface TaskAfter {
  taskId: string
  name: string
  /** Landings it already had when the link was made: only a later one counts. */
  landedBefore?: number
  /** As main last saw it (`markAfters`): absent while it is still at it. */
  state?: 'landed' | 'closed' | 'removed'
}

/** A queued task's first prompt, held until its folder is free (see `Task.queued`). */
export interface TaskQueuedStart {
  prompt: string
  /** The permission mode the prompt starts with (Claude's, or Codex's own). */
  mode?: string
  /** The model the chat starts on; unset keeps the agent's default. */
  model?: string
  /** When it was queued: the oldest of a folder's queued tasks starts first. */
  at: number
  /** Start it now, whoever else works there (Wake / Start now). */
  now?: true
  /** Why the last start failed; it waits for Start now instead of retrying. */
  error?: string
}

/**
 * Where an Autopilot task is (main's `AutopilotRunner` moves it on):
 *  - `working`: Claude's first turn, in auto mode.
 *  - `reviewing`: a headless agent (`reviewer`) reviews the task's diff.
 *  - `fixing`: the task's agent works on its findings; another review follows.
 *  - `judging`: a loop's judge task scores the round (`loop` only).
 *  - `landing`: landing like ✓ Done (a conflict goes to the agent first). The
 *    archived task keeps this phase: that is the Done tab's "autopilot" mark.
 *  - `stopped`: handed to you (`reason`); the task sits in Needs you until you
 *    write to it. Autopilot doesn't pick it up again.
 */
export interface TaskAutopilot {
  phase: 'working' | 'reviewing' | 'fixing' | 'judging' | 'landing' | 'stopped'
  /** A scored improvement loop instead of one Codex review (`shared/loop.ts`). */
  loop?: TaskLoop
  /** Reviewed by Codex alone (older data, the phone). `reviewers` replaces it. */
  review?: boolean
  /** Who reviews the diff before it lands, in order (`shared/review.ts`). */
  reviewers?: Reviewer[]
  /** Reviews before it is handed back with findings left. */
  reviewRounds?: number
  /** `reviewing`: the one at it now. `fixing`: whose findings. */
  reviewer?: Reviewer
  /** Reviews run so far (one goes through the reviewers until the first that finds something). */
  reviews?: number
  /** `stopped` with the reviews used up: the findings left, whole. */
  findings?: string
  /** A task with no worktree of its own: the commit its folder was on when Autopilot first saw it (what it diffs against). */
  base?: string
  /** `stopped`: one line on why ("No files changed", "Codex still has findings: …"). */
  reason?: string
  /** `stopped`: when. Writing to the task after it takes it out of Needs you. */
  stoppedAt?: number
  /** `stopped`: the phase it stopped in. A loop stopped while its worker worked picks up again when the worker does (`loopResumable`). */
  stoppedFrom?: Exclude<TaskAutopilot['phase'], 'stopped'>
}

/** An agent that scores an Autopilot loop's rounds. */
export type LoopJudge = 'codex' | 'claude'

/** What a judge task judges (`Task.judgeOf`). */
export interface TaskJudgeOf {
  /** The loop's task: the judge works in its folder. */
  taskId: string
  round: number
  agent: LoopJudge
}

/** One judge's score of one round. */
export interface LoopScore {
  judge: LoopJudge
  score: number
  findings: string
  /** It changed files in the worker's folder; DevTool put them back. */
  tampered?: true
}

/** One round of a loop: the worker's changes (checkpoint) and the scores they got. */
export interface LoopRound {
  round: number
  /** The checkpoint commit (none for round 0, the original state). */
  commit?: string
  scores: LoopScore[]
  /** Scored below the best round: the folder went back to that round's checkpoint. */
  reverted?: true
}

/** A screenshot shown with a loop's progress: a file in DevTool's loop-evidence folder. */
export interface LoopShot {
  /** The file's name in `<configDir>/loop-evidence/<taskId>/`. */
  file: string
  /** What it shows ("Settings › Models, dark"): pairs it with the same screen in other rounds. */
  caption: string
}

/** A number measured for a loop's progress ("Cold start", 1.8, "s", lower). */
export interface LoopMetric {
  name: string
  value: number
  unit?: string
  better?: 'higher' | 'lower'
}

/** What one agent showed of one round: screenshots and measurements, for the user to follow along. */
export interface LoopEvidence {
  /** 0 is the original state. */
  round: number
  by: 'worker' | LoopJudge
  shots: LoopShot[]
  metrics: LoopMetric[]
  at: number
}

/** The judge at work right now. */
export interface LoopJudging {
  agent: LoopJudge
  taskId: string
  /** What the folder was when it began (the round's checkpoint, or the base for round 0). */
  head: string
  startedAt: number
  /** Set by `submit_score`. */
  score?: number
  findings?: string
  rubric?: string
  /** Set by `submit_score` too: its screenshots (already saved) and measurements. */
  shots?: LoopShot[]
  metrics?: LoopMetric[]
  /** It ended a turn without a score and was asked once more. */
  reminded?: true
}

/**
 * An Autopilot loop (`shared/loop.ts`, `main/autopilot-loop.ts`): round 0 a
 * judge writes the rubric and scores the original state; then each round the
 * worker improves, DevTool commits a checkpoint, and the judges score it in
 * order until every one gives at least `target`, or `rounds` run out.
 */
export interface TaskLoop {
  /** The score every judge must give (1-10). */
  target: number
  /** Most worker rounds (round 0 not counted). */
  rounds: number
  /** In order: a judge is asked only once the one before it gave `target`. */
  judges: LoopJudge[]
  /** What the user asked: the worker's first prompt waits for the rubric. */
  brief: string
  /** The worker's permission mode for that first prompt. */
  mode?: string
  /** 0 while the rubric is written, then the worker's round. */
  round: number
  /** The original state's commit (set when round 0 begins): what the judges diff against. */
  base?: string
  /** The commit the folder is at between rounds: the last checkpoint, or where a reset put it. */
  head?: string
  rubric?: string
  judging?: LoopJudging
  history: LoopRound[]
  /** The best round so far (by its first judge's score): where a worse round goes back to. */
  best?: { round: number; score: number; commit: string }
  /** Screenshots and measurements per round and agent (`loop_evidence`, `submit_score`): what the user follows. */
  evidence?: LoopEvidence[]
}

/**
 * A line of work: a release (`0.5.0`) or anything else (`bugfixes`). Owns a
 * worktree, which its tasks land into, or works in the project folder when
 * `workspace` is absent.
 */
export interface Stream {
  id: string
  /** Free text, e.g. "0.5.0". */
  name: string
  /** The project's default project-folder stream; every project has exactly one. */
  isMain?: true
  workspace?: WorkspaceConfig
  /**
   * New tasks of this worktree stream get worktrees of their own. Set on every
   * worktree stream made since task worktrees (`makeStreamWithId`); an older one
   * gets it from migration, which first stamps its tasks `sharesStreamWorktree`.
   * A worktree stream without it has not been migrated yet, so none of its tasks
   * may get a worktree (`needsTaskWorktree`).
   */
  taskWorktrees?: true
  tasks: Task[]
  lastTaskId?: string
  /**
   * How many of its tasks are archived (its `Done (N)` row). The tasks
   * themselves live in `archive/<projectId>.json` (`src/shared/archive.ts`).
   */
  archivedTaskCount?: number
  /** The stream starts its next queued prompt on its own whenever none of its queue's tasks is running. */
  promptQueueAutoRun?: true
  /** The task the queue started last in this stream, while it counts as running. */
  promptQueueWatch?: { taskId: string; tabId: string }
  /**
   * This stream's own commands (`src/shared/stream-run.ts`): one named like a
   * project command replaces it here, the others add to the project's.
   */
  runCommands?: RunCommand[]
  /** Older data: one command that took the place of the project's. Read only; `runCommands` replaces it. */
  runCommand?: string
}

/** A named command a stream can run (`src/shared/stream-run.ts`): `install`, `run`, `run (staging)`. */
export interface RunCommand {
  /** Stable across renames; a run is keyed by it. */
  id: string
  name: string
  command: string
}

export interface WorkspaceConfig {
  worktreePath: string
  branchName: string
  baseBranch: string
  relativeProjectPath: string
}

export interface WorkspaceTarget {
  projectDir: string
  projectId?: string
  sshConfig?: SshConfig
}

export interface WorkspaceListBranchesRequest extends WorkspaceTarget {}

export interface WorkspaceCreateRequest extends WorkspaceTarget {
  name: string
  baseBranch: string
  /** Names this call for `workspace-create-cancel` and its `workspace-create-progress` events (local and server projects). */
  requestId?: string
}

/** Stops a `workspace-create`: git's work is undone, or the setup stops and the worktree stays. */
export interface WorkspaceCreateCancelRequest {
  /** Whose host is making it. */
  projectId?: string
  requestId: string
}

/** How far a `workspace-create` is: git writing the files, then the repo's setup. */
export type WorkspaceCreateProgress = { step: 'files'; percent: number } | { step: 'setup' }

/**
 * `setup` commands from a repo's `.devtool/worktree.json` that did not run
 * because this exact content (`hash`) is not approved for the repo yet.
 * Show `commands`, and on a yes approve `repoKey` + `hash` and run setup again.
 */
export interface PendingWorktreeSetup {
  /** The repo's git common dir (realpath): one approval covers all its worktrees. */
  repoKey: string
  /** sha256 of the config file's bytes. */
  hash: string
  commands: string[]
}

export interface WorkspaceCreateResult {
  worktreePath: string
  branchName: string
  baseBranch: string
  relativeProjectPath: string
  /** The worktree was made, but the repo's `.devtool/worktree.json` setup failed (local only). */
  setupError?: string
  /** The worktree was made; its setup commands wait for approval (local only). */
  setupPending?: PendingWorktreeSetup
}

/**
 * Where a task's own worktree is (main's `TaskWorktreeManager`), pushed to every
 * window. No entry: nothing going on (made and set up, or not needed).
 *  - `creating`: `git worktree add`, for as long as it takes; `percent` is how
 *    much of the files git has written. Cancel undoes it.
 *  - `needs-approval`: made and recorded on the task; its setup commands wait
 *    for a yes or a skip. The task's tabs wait too.
 *  - `setup`: links, copies and approved commands. Cancel stops the commands and
 *    keeps the worktree (`setup-failed`).
 *  - `failed`: no worktree (git refused, or the user `cancelled`); the tabs can't
 *    start. Retry asks again.
 *  - `setup-failed`: made, but a setup step failed. The tabs start anyway; the
 *    task shows the error until dismissed.
 *  - `setup-offer`: made, but the repo has no `.devtool/worktree.json`, so it
 *    has no dependencies. The tabs start; the task offers DevTool's suggested
 *    config (`commands`) until answered or dismissed. `adding` while it is
 *    being added and run.
 */
export type TaskWorktreeState =
  | { phase: 'creating'; branch?: string; log?: string; percent?: number; cancelling?: true }
  | { phase: 'needs-approval'; branch: string; pending: PendingWorktreeSetup }
  | { phase: 'setup'; branch: string; log?: string; cancelling?: true }
  | { phase: 'failed'; error: string; cancelled?: true }
  | { phase: 'setup-failed'; branch: string; error: string }
  | { phase: 'setup-offer'; branch: string; commands: string[]; adding?: boolean }

/** The answer to a `setup-offer`: add the config, or never offer it for the repo again. */
export type WorktreeSetupOfferAnswer = 'add' | 'decline'

/**
 * What `ensureTaskWorktree` came to. `needs-approval` already has the worktree
 * (recorded on the task); a caller that can't ask, the phone, starts without
 * the commands and leaves the question to the desktop.
 */
export type TaskWorktreeResult =
  | { status: 'ready'; workspace: WorkspaceConfig; setupError?: string }
  | { status: 'needs-approval'; workspace: WorkspaceConfig; pending: PendingWorktreeSetup }
  /** The task works in its stream's directory: `main`, a shared or SSH worktree. */
  | { status: 'not-needed' }
  | { status: 'failed'; error: string; cancelled?: true }

/** Hints from the asking window, whose latest save may not have reached main yet. */
export interface TaskForkedFrom {
  taskId: string
  name: string
  /** The first line of the agent message the fork starts after, shortened. */
  excerpt: string
}

/** What a fork (`task-fork` IPC, the phone's `chat.fork`) came to. */
export type TaskForkResult =
  | {
    ok: true
    taskId: string
    name: string
    /** No worktree of its own (the folder isn't a git repository, or the stream has none): both agents edit the same files. */
    sharesFolder: boolean
  }
  | { ok: false; error: string }

export interface EnsureTaskWorktreeOptions {
  /** The task's name as the asking window has it (a rename may not be saved yet). */
  name?: string
  /** The stream the window has the task in; main waits until its own copy agrees. */
  streamId?: string
}

/** The answer to a {@link PendingWorktreeSetup}: run the commands (approving this content) or skip them this once. */
export type WorktreeSetupDecision = 'run' | 'skip'

/** What running a stream worktree's approved setup came to. */
export type StreamSetupResult =
  | { status: 'ok' }
  | { status: 'failed'; error: string }
  | { status: 'needs-approval'; pending: PendingWorktreeSetup }

/** Bring back an archived stream's worktree from its branch (no new branch). */
export interface WorkspaceRestoreRequest extends WorkspaceTarget {
  worktreePath: string
  branchName: string
}

/**
 * `ok`: the worktree is there again (or never went: a kept worktree is reused,
 * `reused`). A local one added again also gets the repo's setup, which can
 * come back as `setupError`/`setupPending` (as for {@link WorkspaceCreateResult}).
 * `branch-missing`: the branch was discarded, so there is nothing to check out.
 */
export type WorkspaceRestoreResult =
  | {
      status: 'ok'
      worktreePath: string
      branchName: string
      relativeProjectPath: string
      reused?: true
      setupError?: string
      setupPending?: PendingWorktreeSetup
    }
  | { status: 'branch-missing' }

export interface WorkspaceDeleteRequest extends WorkspaceTarget {
  worktreePath: string
  branchName: string
  baseBranch: string
  force?: boolean
  keepBranch?: boolean
}

/**
 * Outcome of a workspace deletion attempt. The safety checks fail *closed*:
 * - `check-failed`  a safety check could not be completed (missing base branch, git error,
 *                   timeout, unreachable host). Nothing was deleted; `force` can override.
 * - `invalid-worktree`  the recorded path is not a registered worktree of the repository, so
 *                   the recursive-delete fallback was refused. `force` does *not* override this.
 */
export type WorkspaceDeleteStatus =
  | 'ok'
  | 'uncommitted'
  | 'unmerged'
  | 'uncommitted-and-unmerged'
  | 'check-failed'
  | 'invalid-worktree'

export interface WorkspaceDeleteResult {
  status: WorkspaceDeleteStatus
  baseBranch?: string
  /** Human-readable explanation for `check-failed` / `invalid-worktree`. */
  reason?: string
}

const RENAMABLE_TAB_TYPES: readonly TabType[] = ['terminal', 'browser', 'claude', 'claude-chat', 'codex', 'codex-chat', 'pi', 'pi-chat', 'vibe', 'vibe-chat']

export function isRenamableTab(tab: Tab): boolean {
  return RENAMABLE_TAB_TYPES.includes(tab.type)
}

/** The `main` stream's id for a project. */
export function mainStreamId(projectId: string): string {
  return `main-${projectId}`
}

export const MAIN_STREAM_NAME = 'main'

export function createMainStream(projectId: string, tasks: Task[] = []): Stream {
  return { id: mainStreamId(projectId), name: MAIN_STREAM_NAME, isMain: true, tasks }
}

export interface Project {
  id: string
  name: string
  emoji?: string
  icon?: string
  directory: string
  /** Lines of work. The first is always the `main` stream (`isMain`). */
  streams: Stream[]
  lastStreamId?: string
  /** Most recent user interaction with the project, in Unix milliseconds. */
  lastUsedAt?: number
  /** How many streams are archived (its `Done` group); they live in `archive/<projectId>.json`. */
  archivedStreamCount?: number
  ssh?: SshConfig
  /**
   * The DevTool server this project lives on (its id), when it isn't on this
   * desktop. Set by the desktop on every project of a server's slice and never
   * stored on the server; `directory` is then a path on that server.
   */
  host?: string
  tunnel?: TunnelConfig
  shellCommand?: ShellCommandConfig
  aiToolArgs?: Partial<Record<AiTabType, string>>
  /** The commands a stream can run from its folder (`src/shared/stream-run.ts`), in the order they're offered. */
  runCommands?: RunCommand[]
  /** Older data: the one command, read as a command named `run`. Read only; `runCommands` replaces it. */
  runCommand?: string
  /**
   * Conda / micromamba env name (display + fallback lookup).
   * Spawn prefers `condaEnvPrefix` when that folder is still a real env.
   */
  condaEnvName?: string
  /** Absolute conda env prefix. Unique when two installs share a name. */
  condaEnvPrefix?: string
  lifetimeStats?: { tasksCreated: number; notesCreated: number }
  tagIds?: string[]
  /**
   * A project the user never asked for: created behind the composer's "Use a
   * directory…" so a task can have a working directory without cluttering the
   * tree. Hidden from every project list, and swept away once its last real task
   * is gone. Clearing the flag promotes it to an ordinary project.
   */
  ephemeral?: true
  /** Left out of the inbox sent to paired phones — filtered before encryption. */
  hideFromMobile?: true
  /**
   * Prompts planned on Project Home, first to run first (`shared/prompt-queue.ts`).
   * One list; each stream runs the ones that go to it, and keeps its own auto-run.
   */
  promptQueue?: QueuedPrompt[]
  /** Prompts run again and again, each run a new task (`shared/schedules.ts`). */
  schedules?: Schedule[]
  /** Who reviews its tasks before Autopilot lands them (Project settings); absent: an agent that didn't write the code. */
  review?: ReviewSettings
}

export type ScheduleUnit = 'hour' | 'day' | 'week'

/** A scheduled job: `prompt`, run as a new Claude chat task every `every` `unit`s. */
export interface Schedule {
  id: string
  name: string
  prompt: string
  /** The stream its runs go to; absent (or since closed) means `main`. */
  streamId?: string
  every: number
  unit: ScheduleUnit
  /** The first run; later ones keep its wall-clock time. */
  startAt: number
  /** When it runs next (while not paused). */
  nextRunAt: number
  paused?: true
  /** Claude permission mode its runs start in; absent: the composer's last. */
  mode?: string
  createdAt: number
  /** Made by an agent through DevTool's MCP tools: that task, as it was named then. */
  createdBy?: { taskId: string; name: string }
  lastRun?: ScheduleLastRun
}

/**
 * The latest run: `running` until its agent's turn ends; then `reported` (it
 * stays in the Inbox), `quiet` (nothing new, closed by itself), or why it didn't
 * run (`failed`, `skipped` while the previous run was still at work).
 */
export interface ScheduleLastRun {
  at: number
  outcome: 'running' | 'reported' | 'quiet' | 'failed' | 'skipped'
  taskId?: string
  /** `quiet`: the agent's one line; `failed`: why. */
  note?: string
}

/** A prompt waiting on Project Home to become a task. */
export interface QueuedPrompt {
  id: string
  text: string
  /** The stream its task goes to; absent (or since closed) means `main`. */
  streamId?: string
}

/** An SSH project: DevTool reaches its directory over SSH. */
export function isRemoteProject(project: Project): boolean {
  return !!project.ssh
}

/** A project on a DevTool server (`Project.host`): its tabs, files and git run there. */
export function isServerProject(project: Project): boolean {
  return !!project.host
}

export function isEphemeralProject(project: Project): boolean {
  return !!project.ephemeral
}

/**
 * A hidden ad-hoc project is spent once it has no open task left. Archived tasks
 * and streams don't count: they live outside the project's streams, and its
 * archive file goes with it.
 */
export function isSpentEphemeralProject(project: Project): boolean {
  return isEphemeralProject(project)
    && !(project.streams ?? []).some(stream => stream.tasks.length > 0)
}

export interface SshConfig {
  host: string
  port: number
  username: string
  keyFile?: string
  /** Remote start directory. Empty means “the user’s home”; filled in on connect. */
  remoteDir: string
}

export interface TunnelConfig {
  host: string
  sourcePort: number
  destinationPort: number
}

export type TunnelStatus = 'inactive' | 'active' | 'error'

export interface TunnelState {
  status: TunnelStatus
  error?: string
}

export interface ShellCommandConfig {
  command: string
}

export function isShellCommandProject(project: Project): boolean {
  return !!project.shellCommand
}

export interface Tag {
  id: string
  name: string
}

export interface ProjectsData {
  projects: Project[]
  tags: Tag[]
  projectOrder: string[]
  pinnedItems: PinnedItem[]
  /** The Inbox column's folders, in order (`shared/task-folders.ts`). */
  taskFolders?: TaskFolder[]
}

/** A folder in the Inbox column. Its tasks stay in it whatever state they are in. */
export interface TaskFolder {
  id: string
  name: string
  /** Tasks of any project, server projects included. */
  taskIds: string[]
  collapsed?: true
}

/**
 * Every window holds a full snapshot of the shared state, so a plain "here is my
 * copy" save lets whichever IPC lands last erase the other window's change. The
 * canonical copy in main therefore carries a revision, and a save has to name the
 * revision it was derived from — a compare-and-swap. A save whose base is stale is
 * refused and handed the canonical state back so the renderer can rebase onto it.
 */
export interface RevisionEnvelope<T> {
  revision: number
  data: T
}

export type RevisionSaveResult<T> =
  | { ok: true; revision: number }
  | { ok: false; revision: number; data: T }

export type NotesRecord = Record<string, ProjectNote[]>
export type ProjectsEnvelope = RevisionEnvelope<ProjectsData>
export type ProjectsSaveResult = RevisionSaveResult<ProjectsData>
export type NotesEnvelope = RevisionEnvelope<NotesRecord>
export type NotesSaveResult = RevisionSaveResult<NotesRecord>

export type PinnedItem =
  | { type: 'project'; projectId: string }
  | { type: 'stream'; projectId: string; streamId: string }
  | { type: 'task'; projectId: string; streamId: string; taskId: string }

export function pinnedItemKey(item: PinnedItem): string {
  switch (item.type) {
    case 'project': return `project:${item.projectId}`
    case 'stream': return `stream:${item.projectId}:${item.streamId}`
    case 'task': return `task:${item.projectId}:${item.taskId}`
  }
}

/**
 * Drop pins whose target is gone, and duplicates. A task pin follows its task:
 * `streamId` is rewritten to the stream that holds the task now.
 */
export function normalizePinnedItems(items: unknown, projects: readonly Project[]): PinnedItem[] {
  if (!Array.isArray(items)) return []
  const projectById = new Map(projects.map(p => [p.id, p]))
  const seen = new Set<string>()
  const result: PinnedItem[] = []
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null) continue
    const item = raw as { type?: unknown; projectId?: unknown; streamId?: unknown; taskId?: unknown }
    if (typeof item.projectId !== 'string') continue
    const project = projectById.get(item.projectId)
    if (!project) continue
    const streams = Array.isArray(project.streams) ? project.streams : []
    let normalized: PinnedItem
    if (item.type === 'project') {
      normalized = { type: 'project', projectId: item.projectId }
    } else if (item.type === 'stream' && typeof item.streamId === 'string') {
      if (!streams.some(s => s.id === item.streamId)) continue
      normalized = { type: 'stream', projectId: item.projectId, streamId: item.streamId }
    } else if (item.type === 'task' && typeof item.taskId === 'string') {
      const taskId = item.taskId
      const stream = streams.find(s => s.tasks.some(t => t.id === taskId))
      if (!stream) continue
      normalized = { type: 'task', projectId: item.projectId, streamId: stream.id, taskId }
    } else {
      continue
    }
    const key = pinnedItemKey(normalized)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(normalized)
  }
  return result
}

export interface TagPruneOptions {
  /** Projects stored elsewhere (a desktop's server projects): their tags count as used. */
  foreignProjects?: readonly Project[]
  /** Keep every project's tag ids, known or not: a server's store, whose desktops own the tags. */
  keepUnknownTagIds?: boolean
}

/**
 * Drop tags no project uses, and tag ids whose tag is gone. A server project's
 * tag ids are left alone: tags belong to each desktop, so a server project can
 * carry another desktop's ids, which this one ignores on display.
 */
export function pruneUnusedTags(data: ProjectsData, options: TagPruneOptions = {}): ProjectsData {
  const usedTagIds = new Set<string>()
  for (const project of [...data.projects, ...(options.foreignProjects ?? [])]) {
    for (const tagId of project.tagIds ?? []) {
      usedTagIds.add(tagId)
    }
  }
  const tags = (data.tags ?? []).filter(tag => usedTagIds.has(tag.id))
  const tagIds = new Set(tags.map(t => t.id))
  const projects = data.projects.map(project => (options.keepUnknownTagIds || isServerProject(project))
    ? project
    : { ...project, tagIds: (project.tagIds ?? []).filter(id => tagIds.has(id)) })
  return { ...data, tags, projects }
}

/** The project's tag ids this desktop knows (a server project may carry another desktop's). */
export function knownTagIds(project: Project, tags: readonly Tag[]): string[] {
  const known = new Set(tags.map(tag => tag.id))
  return (project.tagIds ?? []).filter(id => known.has(id))
}

export interface AppConfig {
  fontFamily: string
  fontSize: number
  theme: 'system' | 'dark' | 'light'
  /** Settings → Appearance → Interface size: the window's zoom factor (1 = 100%). Terminal and editor fonts zoom on their own. */
  uiScale: number
  terminalTheme: 'system' | 'dark' | 'light'
  terminalColorScheme: TerminalColorScheme
  /**
   * Unix: login-shell path. Empty uses `$SHELL`.
   * Windows + Git Bash: optional `bash.exe` path. Empty auto-detects Git for Windows.
   */
  defaultShell: string
  /**
   * Kept so old config.json still loads. Always coerced to Git Bash.
   * PowerShell and Command Prompt are not product surfaces on this fork.
   */
  windowsTerminal: WindowsTerminal
  /**
   * Folder of a portable Node zip (contains `node.exe` / `node`).
   * Prepended to PATH for new local terminal and Pi tabs. Empty means do not prepend.
   */
  portableNodeDir: string
  /** Settings → Projects folder: where "New project…" makes a folder and runs `git init`. Empty until picked. */
  projectsDir: string
  copyOnSelect: boolean
  editorFontFamily: string
  editorFontSize: number
  editorWordWrap: EditorWordWrap
  editorLineNumbers: EditorLineNumbers
  editorRenderWhitespace: EditorRenderWhitespace
  editorMinimap: boolean
  editorTabSize: number
  diffRenderSideBySide: boolean
  diffIgnoreTrimWhitespace: boolean
  /** App-wide list of external IDEs. Empty until the user adds or Detects them. */
  externalEditors: ExternalEditorsConfig
  enableClaude: boolean
  enableCodex: boolean
  enablePi: boolean
  enableGemini: boolean
  enableVibe: boolean
  /** Absolute path or command name. Empty uses the default (`claude` / `codex` / `pi` / `gemini` / `vibe`). */
  claudeCommand: string
  codexCommand: string
  piCommand: string
  geminiCommand: string
  vibeCommand: string
  /** Trust a project for Vibe without asking when all it brings is AGENTS.md; `.vibe/` and `.agents/`, which can run commands, still ask. */
  vibeAutoTrust: boolean
  lazyLoadClaude: boolean
  /** Hold off system sleep while any agent tab is working (the display may still sleep). */
  keepAwakeWhileWorking: boolean
  /**
   * Settings → Inbox: closed tasks and streams older than this many days are
   * deleted for good from the Done lists (`pruneArchive`). 0 keeps them all.
   */
  doneRetentionDays: number
  /** Settings → Updates: look for a newer release at launch and every few hours (packaged builds). */
  autoCheckUpdates: boolean
  /** New Claude tabs (task auto-open, the tab bar's ✦) open as a terminal or a chat. */
  claudeDefaultView: ClaudeView
  /** The same for new Codex, Pi, Antigravity and Vibe tabs. */
  codexDefaultView: ClaudeView
  piDefaultView: ClaudeView
  geminiDefaultView: ClaudeView
  vibeDefaultView: ClaudeView
  lastProjectId: string | null
  lastTaskId: string | null
  /** The inbox column's rows by status (Needs you, Answered…), or under a heading per project. */
  inboxLayout: 'flat' | 'grouped'
  /** An inbox row: project above the title, or everything on one line. */
  inboxRow: 'project-first' | 'one-line'
  /** A project's tile beside its name in the sidebar and the task header. */
  showProjectIcons: boolean
  /** Settings → Inbox: the desk's short playful animations (`desk/whimsy.ts`). */
  whimsy: boolean
  /**
   * Settings → Inbox: new projects give main's new tasks worktrees of their own
   * (`setMainTaskWorktrees`). Flipping it applies to every project once; Project
   * Settings can change one afterwards.
   */
  mainTaskWorktrees: boolean
  /**
   * The first-run question about {@link mainTaskWorktrees} was answered. False
   * only on a fresh install (`Storage.loadConfig` with no config.json and no
   * projects.json); existing configs without the key count as asked.
   */
  mainTaskWorktreesAsked: boolean
  /**
   * Settings → Inbox: a new worktree runs its repo's `.devtool/worktree.json`
   * setup commands without asking, and a repo without one gets DevTool's
   * suggested config added on its own. Off asks first, per config content.
   */
  autoWorktreeSetup: boolean
  /** The agent an empty task's prompt box preselects: the last one a prompt was sent to. */
  promptBoxAgent: PromptBoxAgent
  /** The permission mode the prompt box last started Claude with; '' leaves Claude's own default. */
  promptBoxMode: string
  /** The Antigravity mode (GEMINI_CHAT_MODES) the prompt boxes last started Antigravity in; '' is its own default. */
  promptBoxGeminiMode: string
  /** The Vibe approval policy (VIBE_CHAT_MODES) the prompt boxes last started Vibe in; '' is what its own settings pick. */
  promptBoxVibeMode: string
  /** The Codex mode (CODEX_CHAT_MODES) the prompt boxes last started Codex in; '' is its own default (Ask with reviewer). */
  promptBoxCodexMode: string
  /** The Codex model, effort and Fast the prompt boxes last started Codex on; '' and false are Codex's own defaults. */
  promptBoxCodexModel: string
  promptBoxCodexEffort: string
  promptBoxCodexFast: boolean
  /** Settings → AI: the agent the sidebar's quick task (and the ⌘K bar) starts. */
  deskAgent: PromptBoxAgent
  /** Settings → AI: a quick task fired on Autopilot (⌘↵) has Codex review it before it lands. */
  autopilotReview: boolean
  /** Settings → AI: sending a prompt leaves the task, so the window goes empty for the next one. */
  leaveTaskOnSend: boolean
  /**
   * Settings → AI → Response style: how every agent writes its answers
   * (`shared/output-style.ts`). App-wide; a desktop sends it to its servers.
   */
  outputStyle: OutputStyle
  /**
   * Settings → Mobile. Owned by main's `mobile-*` IPC: `save-config` ignores it so a
   * window's stale copy cannot flip it back.
   */
  mobile?: MobileConfig
  /**
   * Settings › Hosts: SSH boxes and custom shells added without a project yet
   * (`src/renderer/hosts.ts`). Hosts a project already uses are listed from the
   * projects themselves; this only keeps the ones that would otherwise vanish.
   */
  hosts?: SavedHost[]
}

/** A host kept in Settings › Hosts: an SSH box, or a shell command that opens one. */
export type SavedHost =
  | { kind: 'ssh'; host: string; port: number; username: string; keyFile?: string }
  | { kind: 'shell'; name: string; command: string }

/** One configured editor used to open the local project folder. */
export interface ExternalEditor {
  id: string
  name: string
  /** Absolute path preferred; a command name on PATH is also accepted. */
  command: string
  /** Extra CLI flags, split on whitespace. The folder is always appended last. */
  extraArgs: string
}

export interface ExternalEditorsConfig {
  editors: ExternalEditor[]
  defaultId: string | null
}

/** A task (or some of its tabs) main removed on its own (a phone's close), and the tabs that went. */
export interface TaskRemoval {
  projectId: string
  taskId: string
  tabIds: string[]
}

/** Interactive Windows tabs are Git Bash only. Legacy `powershell` / `cmd` values coerce here. */
export type WindowsTerminal = 'git-bash'

export function coerceWindowsTerminal(_value: unknown): WindowsTerminal {
  return 'git-bash'
}

export type TerminalColorScheme =
  | 'auto'
  | 'solarized-dark'
  | 'solarized-light'
  | 'one-dark'
  | 'dracula'
  | 'monokai'
  | 'classic'

export type EditorWordWrap = 'off' | 'on' | 'bounded'

export type EditorLineNumbers = 'off' | 'on' | 'relative' | 'interval'

export type EditorRenderWhitespace = 'none' | 'boundary' | 'selection' | 'trailing' | 'all'

export type FileBrowserTab = 'files' | 'git' | 'notes'

export interface DirectoryEntry {
  name: string
  type: 'file' | 'directory'
  relativePath: string
}

export type GitFileStatus = 'A' | 'M' | 'D' | 'R' | 'U' | '?'

export interface GitStatusEntry {
  relativePath: string
  status: GitFileStatus
  /** For rename/copy entries: the path the file came from. */
  origPath?: string
}

/**
 * Every path a git operation must touch for a status entry. Rename/copy
 * entries need the original path too — unstaging only the new path would leave
 * the old one deleted in the index.
 */
export function gitEntryPaths(entry: GitStatusEntry): string[] {
  return entry.origPath ? [entry.relativePath, entry.origPath] : [entry.relativePath]
}

export interface GitDiffSummary {
  added: number
  deleted: number
  /** Files changed, untracked ones included; only a task's summary counts them (`readTaskDiffSummary`). */
  files?: number
}

/** One repository inside a project: the root (`path: ''`) or a nested checkout. */
export interface GitRepoStatus {
  /** Project-relative, `/`-separated; `''` for the project root. */
  path: string
  staged: GitStatusEntry[]
  unstaged: GitStatusEntry[]
  untracked: GitStatusEntry[]
  /** Set when the panel declined to run git in this repo, and why. */
  skipped?: string
}

/**
 * Every entry path is project-relative, nested repos included. The flat lists
 * merge all repos (file tree colouring, the toolbar summary); `repos` keeps
 * them apart for the git panel.
 */
export interface GitStatusResult {
  staged: GitStatusEntry[]
  unstaged: GitStatusEntry[]
  untracked: GitStatusEntry[]
  summary: GitDiffSummary
  repos: GitRepoStatus[]
}

export interface GitPostureLastCommit {
  sha: string
  subject: string
  author: string
  isoDate: string
}

export interface GitPostureResult {
  isGitRepo: boolean
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  dirtyCount: number
  lastCommit: GitPostureLastCommit | null
}

export interface CommitHistoryResult {
  commits: string[]
}

/** One commit of the project screen's branch graph (`git-branch-graph`). */
export interface GitGraphCommit {
  hash: string
  /** First parent first, as git lists them. Parents past the limit are listed too. */
  parents: string[]
  subject: string
  author: string
  isoDate: string
}

/**
 * The project's branches as a graph, newest first in topological order: the
 * project folder's checked-out branch and the branches asked for (its streams'
 * and tasks'), the ones that exist.
 */
export interface GitBranchGraph {
  commits: GitGraphCommit[]
  /** Each of those branches → its tip commit. */
  tips: Record<string, string>
  /** The project folder's checked-out branch; null when detached or not a repo. */
  head: string | null
  /** More commits than were asked for. */
  more: boolean
  /** Of `commits`, those no remote has (as last fetched). Left out for a repo with no remote. */
  unpushed?: string[]
  /** Where each branch's remote copy stands; a branch never pushed has none. */
  remotes?: Record<string, GitRemoteTip>
}

export interface GitRemoteTip {
  /** `origin/master`. */
  ref: string
  /** The remote branch's own tip, as last fetched. */
  tip: string
  /** The newest commit both have: everything up to it is pushed. Null when they share none. */
  pushed: string | null
}

export interface GitOperationResult {
  success: boolean
  message: string
}

export interface WindowViewState {
  selectedProjectId: string | null
  selectedTaskId: string | null
  expandedProjectIds: string[]
  /**
   * Streams opened or closed by hand (chevron), by stream id. A stream not listed
   * follows the auto-collapse setting.
   */
  streamExpansion?: Record<string, boolean>
  taskStates: Record<string, TaskViewState>
  fileBrowserOpen: boolean
  fileBrowserWidth: number
  fileBrowserActiveTab: FileBrowserTab
  sidebarWidth: number
  sidebarTab: SidebarTab
  /** The desk layout's column (absent until this window first used it). */
  desk?: DeskViewState
}

export type SidebarTab = 'projects' | 'inbox'

/** Which list the desk column shows. */
export type DeskTab = 'inbox' | 'working' | 'snoozed' | 'done'

/** What the desk column narrows to: everything, a project, or one of its streams. */
export interface DeskScope {
  projectId: string
  streamId?: string
}

export interface DeskViewState {
  width?: number
  tab?: DeskTab
  /** Null or absent: all projects. */
  scope?: DeskScope | null
}

export function cloneDeskViewState(desk: DeskViewState): DeskViewState {
  return {
    ...(desk.width !== undefined ? { width: desk.width } : {}),
    ...(desk.tab ? { tab: desk.tab } : {}),
    ...(desk.scope ? { scope: { ...desk.scope } } : {})
  }
}

const DESK_TABS: readonly DeskTab[] = ['inbox', 'working', 'snoozed', 'done']

/** A stored desk state with anything malformed dropped, and a scope whose project or stream is gone cleared. */
export function normalizeDeskViewState(value: unknown, projects: readonly Project[]): DeskViewState | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as { width?: unknown; tab?: unknown; scope?: unknown }
  const desk: DeskViewState = {}
  if (typeof raw.width === 'number' && Number.isFinite(raw.width)) desk.width = raw.width
  if (typeof raw.tab === 'string' && (DESK_TABS as readonly string[]).includes(raw.tab)) desk.tab = raw.tab as DeskTab
  const scope = raw.scope as { projectId?: unknown; streamId?: unknown } | null | undefined
  if (scope && typeof scope.projectId === 'string') {
    const project = projects.find(p => p.id === scope.projectId)
    if (project) {
      const streamId = typeof scope.streamId === 'string' && project.streams.some(s => s.id === scope.streamId) ? scope.streamId : undefined
      desk.scope = { projectId: project.id, ...(streamId ? { streamId } : {}) }
    }
  }
  return desk
}

export interface WindowGeometry {
  x: number
  y: number
  width: number
  height: number
  isMaximized: boolean
}

export interface PersistedWindowState {
  geometry: WindowGeometry
  viewState: WindowViewState
}

export interface WindowSessionState {
  windows: PersistedWindowState[]
}

export const DEFAULT_CONFIG: AppConfig = {
  fontFamily: 'monospace',
  fontSize: 14,
  theme: 'system',
  uiScale: 1,
  terminalTheme: 'system',
  terminalColorScheme: 'auto',
  defaultShell: '',
  windowsTerminal: 'git-bash',
  portableNodeDir: '',
  projectsDir: '',
  copyOnSelect: false,
  editorFontFamily: 'monospace',
  editorFontSize: 14,
  editorWordWrap: 'off',
  editorLineNumbers: 'on',
  editorRenderWhitespace: 'selection',
  editorMinimap: false,
  editorTabSize: 4,
  diffRenderSideBySide: true,
  diffIgnoreTrimWhitespace: true,
  enableClaude: false,
  enableCodex: false,
  enablePi: false,
  enableGemini: false,
  enableVibe: false,
  claudeCommand: '',
  codexCommand: '',
  piCommand: '',
  geminiCommand: '',
  vibeCommand: '',
  vibeAutoTrust: true,
  lazyLoadClaude: true,
  keepAwakeWhileWorking: true,
  doneRetentionDays: 30,
  autoCheckUpdates: true,
  claudeDefaultView: 'chat',
  codexDefaultView: 'chat',
  piDefaultView: 'chat',
  geminiDefaultView: 'chat',
  vibeDefaultView: 'chat',
  lastProjectId: null,
  lastTaskId: null,
  inboxLayout: 'flat',
  inboxRow: 'project-first',
  showProjectIcons: false,
  whimsy: true,
  mainTaskWorktrees: false,
  mainTaskWorktreesAsked: true,
  autoWorktreeSetup: true,
  promptBoxAgent: 'claude-chat',
  promptBoxMode: '',
  promptBoxGeminiMode: '',
  promptBoxVibeMode: '',
  promptBoxCodexMode: '',
  promptBoxCodexModel: '',
  promptBoxCodexEffort: '',
  promptBoxCodexFast: false,
  deskAgent: 'claude-chat',
  autopilotReview: false,
  leaveTaskOnSend: true,
  outputStyle: 'standard',
  externalEditors: { editors: [], defaultId: null },
  mobile: { ...DEFAULT_MOBILE_CONFIG },
  hosts: []
}

/** A task's default view: nothing remembered yet, so the window's own sidebar shows. */
export function createTaskViewState(_task?: Task): TaskViewState {
  return {}
}

/** A detached copy holding only the known fields (stored states may carry legacy ones). */
export function cloneTaskViewState(state: TaskViewState): TaskViewState {
  return {
    ...(state.fileBrowserOpen !== undefined ? { fileBrowserOpen: state.fileBrowserOpen } : {}),
    ...(state.fileBrowserActiveTab !== undefined ? { fileBrowserActiveTab: state.fileBrowserActiveTab } : {})
  }
}

export function createDefaultWindowViewState(): WindowViewState {
  return {
    selectedProjectId: null,
    selectedTaskId: null,
    expandedProjectIds: [],
    taskStates: {},
    fileBrowserOpen: false,
    fileBrowserWidth: 250,
    fileBrowserActiveTab: 'files',
    sidebarWidth: 240,
    sidebarTab: 'projects'
  }
}

export function cloneWindowViewState(state: WindowViewState): WindowViewState {
  return {
    selectedProjectId: state.selectedProjectId,
    selectedTaskId: state.selectedTaskId,
    expandedProjectIds: [...state.expandedProjectIds],
    ...(state.streamExpansion ? { streamExpansion: { ...state.streamExpansion } } : {}),
    taskStates: Object.fromEntries(
      Object.entries(state.taskStates).map(([taskId, taskState]) => [
        taskId,
        cloneTaskViewState(taskState)
      ])
    ),
    fileBrowserOpen: state.fileBrowserOpen,
    fileBrowserWidth: state.fileBrowserWidth,
    fileBrowserActiveTab: state.fileBrowserActiveTab,
    sidebarWidth: state.sidebarWidth,
    sidebarTab: state.sidebarTab,
    ...(state.desk ? { desk: cloneDeskViewState(state.desk) } : {})
  }
}

export function cloneWindowGeometry(geometry: WindowGeometry): WindowGeometry {
  return {
    x: geometry.x,
    y: geometry.y,
    width: geometry.width,
    height: geometry.height,
    isMaximized: geometry.isMaximized
  }
}

export function clonePersistedWindowState(state: PersistedWindowState): PersistedWindowState {
  return {
    geometry: cloneWindowGeometry(state.geometry),
    viewState: cloneWindowViewState(state.viewState)
  }
}

export function createDefaultWindowSessionState(): WindowSessionState {
  return { windows: [] }
}

export function resolveStoredSelection(projects: Project[], config: AppConfig): Pick<WindowViewState, 'selectedProjectId' | 'selectedTaskId'> {
  if (!config.lastProjectId) {
    return { selectedProjectId: null, selectedTaskId: null }
  }

  const project = projects.find((candidate) => candidate.id === config.lastProjectId)
  if (!project) {
    return { selectedProjectId: null, selectedTaskId: null }
  }

  // No remembered task means the window was on the project's Home page; a stale
  // one falls back to the task the project was last left on.
  const tasks = project.streams.flatMap(stream => stream.tasks)
  const streamLastTaskId = project.streams.find(stream => stream.id === project.lastStreamId)?.lastTaskId
  const exists = (id: string | null | undefined): id is string => !!id && tasks.some((task) => task.id === id)
  const taskId = config.lastTaskId === null
    ? null
    : exists(config.lastTaskId)
      ? config.lastTaskId
      : exists(streamLastTaskId) ? streamLastTaskId : null

  return {
    selectedProjectId: project.id,
    selectedTaskId: taskId
  }
}

export function reconcileTaskViewState(_task: Task, state?: TaskViewState): TaskViewState {
  return state ? cloneTaskViewState(state) : createTaskViewState()
}

export function reconcileWindowViewState(
  state: WindowViewState,
  projects: Project[]
): WindowViewState {
  const projectById = new Map(projects.map(project => [project.id, project]))
  const selectedProject = state.selectedProjectId ? projectById.get(state.selectedProjectId) ?? null : null
  const selectedTask = selectedProject && state.selectedTaskId
    ? selectedProject.streams.flatMap(stream => stream.tasks).find(task => task.id === state.selectedTaskId) ?? null
    : null

  const taskStates: Record<string, TaskViewState> = {}
  for (const project of projects) {
    for (const task of project.streams.flatMap(stream => stream.tasks)) {
      const nextState = state.taskStates[task.id]
      if (nextState) {
        taskStates[task.id] = reconcileTaskViewState(task, nextState)
      }
    }
  }

  const expandedProjectIds = (state.expandedProjectIds ?? []).filter(id => projectById.has(id))
  const streamIds = new Set(projects.flatMap(project => project.streams.map(stream => stream.id)))
  const streamExpansion = Object.fromEntries(
    Object.entries(state.streamExpansion ?? {}).filter(([id, open]) => streamIds.has(id) && typeof open === 'boolean')
  )

  return {
    selectedProjectId: selectedProject?.id ?? null,
    selectedTaskId: selectedTask?.id ?? null,
    expandedProjectIds,
    ...(Object.keys(streamExpansion).length > 0 ? { streamExpansion } : {}),
    taskStates,
    fileBrowserOpen: state.fileBrowserOpen ?? false,
    fileBrowserWidth: state.fileBrowserWidth ?? 250,
    fileBrowserActiveTab: state.fileBrowserActiveTab ?? 'files',
    sidebarWidth: state.sidebarWidth ?? 240,
    // only normalise unrecognised values — buildWindowViewState already applied the configured default
    sidebarTab: state.sidebarTab === 'inbox' || state.sidebarTab === 'projects' ? state.sidebarTab : 'projects',
    ...(state.desk ? { desk: normalizeDeskViewState(state.desk, projects) } : {})
  }
}

export function buildWindowViewState(
  projects: Project[],
  config: AppConfig,
  seed?: Partial<WindowViewState> | null
): WindowViewState {
  const storedSelection = resolveStoredSelection(projects, config)
  const taskStates: Record<string, TaskViewState> = {}
  if (seed?.taskStates) {
    for (const [taskId, taskState] of Object.entries(seed.taskStates)) {
      taskStates[taskId] = cloneTaskViewState(taskState)
    }
  }

  const selectedProjectId = seed?.selectedProjectId ?? storedSelection.selectedProjectId
  const selectedTaskId = seed?.selectedTaskId ?? storedSelection.selectedTaskId

  const expandedProjectIds = seed?.expandedProjectIds
    ? [...seed.expandedProjectIds]
    : (selectedProjectId ? [selectedProjectId] : [])

  return reconcileWindowViewState({
    selectedProjectId,
    selectedTaskId,
    expandedProjectIds,
    ...(seed?.streamExpansion ? { streamExpansion: { ...seed.streamExpansion } } : {}),
    taskStates,
    fileBrowserOpen: seed?.fileBrowserOpen ?? false,
    fileBrowserWidth: seed?.fileBrowserWidth ?? 250,
    fileBrowserActiveTab: seed?.fileBrowserActiveTab ?? 'files',
    sidebarWidth: seed?.sidebarWidth ?? 240,
    sidebarTab: seed?.sidebarTab ?? 'inbox',
    ...(seed?.desk ? { desk: cloneDeskViewState(seed.desk) } : {})
  }, projects)
}
