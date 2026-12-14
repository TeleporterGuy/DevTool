/**
 * Moving a whole project between hosts (this Mac ↔ a DevTool server, server →
 * server; plan 2026-11-26-project-move): the pure parts the engine
 * (`src/main/host-move/`), the desktop orchestrator and the dialog share.
 *
 * The move is git-first: the target clones from the project's remote itself and
 * only what the remote lacks travels in the pack (unpushed commits as a git
 * bundle, uncommitted changes as diffs, untracked + ignored files, agent
 * sessions, the project record). The project keeps every id.
 */
import type { ProjectArchive } from './archive'
import type { Project } from './types'

/**
 * Folders and files left behind unless the user ticks them: rebuildable on the
 * target (and often platform binaries that would not run there anyway).
 */
export const MOVE_SKIP_NAMES: readonly string[] = [
  'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
  'dist', 'build', 'out', 'target', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
  '.gradle', 'DerivedData', 'coverage', '.DS_Store'
]

/** File name endings left behind like {@link MOVE_SKIP_NAMES}. */
export const MOVE_SKIP_SUFFIXES: readonly string[] = ['.log', '.pyc']

/** A single file bigger than this stays behind unless ticked (50 MiB). */
export const MOVE_FILE_CAP_BYTES = 50 * 1024 * 1024

/** Folder paths (their last two parts) left behind like {@link MOVE_SKIP_NAMES}: Ruby gems `bundle install` rebuilds. */
export const MOVE_SKIP_PATHS: readonly string[] = ['vendor/bundle']

/** A file or folder name the move leaves behind by default. */
export function isMoveSkipName(name: string): boolean {
  return MOVE_SKIP_NAMES.includes(name) || MOVE_SKIP_SUFFIXES.some(suffix => name.endsWith(suffix))
}

/**
 * The denylist entry `rel` (a POSIX path in the repo) matches, as the skipped
 * group's path: `node_modules`, `*.log`, `vendor/bundle`; null when it travels.
 * Every match of one entry is one group, so 14 `node_modules` folders are one row.
 */
export function moveSkipPattern(rel: string): string | null {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  if (MOVE_SKIP_NAMES.includes(name)) return name
  const suffix = MOVE_SKIP_SUFFIXES.find(s => name.endsWith(s))
  if (suffix) return `*${suffix}`
  return MOVE_SKIP_PATHS.find(p => rel === p || rel.endsWith(`/${p}`)) ?? null
}

function trimSeparators(p: string): string {
  return p.length > 1 ? p.replace(/[/\\]+$/, '') : p
}

/**
 * Where the project goes on the target by default: the same place relative to
 * home (`~/local/app`), or the same absolute path when it lives outside home.
 */
export function defaultMoveTarget(sourceDir: string, sourceHome: string): string {
  const dir = trimSeparators(sourceDir)
  const home = trimSeparators(sourceHome)
  if (dir === home) return '~'
  for (const sep of ['/', '\\']) {
    if (home && dir.startsWith(home + sep)) return `~/${dir.slice(home.length + 1).split(/[/\\]/).join('/')}`
  }
  return dir
}

/** A target as the dialog or {@link defaultMoveTarget} spells it (`~/x`), as an absolute path under `home`. */
export function resolveMoveTarget(target: string, home: string): string {
  const t = target.trim()
  if (t === '~') return trimSeparators(home)
  if (t.startsWith('~/')) return `${trimSeparators(home)}/${t.slice(2)}`
  return trimSeparators(t)
}

export type MoveSessionKind = 'claude' | 'pi' | 'codex'

/** A git remote of the project's repository. */
export interface MoveRemote {
  name: string
  url: string
}

/** A local branch of the project's repository, as the source sees it. */
export interface MoveBranchInfo {
  name: string
  tip: string
  /** Its upstream, e.g. `origin/main`; null when it has none. */
  upstream: string | null
  /** Commits ahead of the upstream; null without one. */
  ahead: number | null
  /** Commits on no remote at all: what the delta bundle carries for this branch. */
  unpushed: number
}

/** One staged or unstaged change (`git status` letter + path). */
export interface MoveChange {
  status: string
  path: string
}

/**
 * Untracked or ignored files under one folder (or one file) of a repo, as the
 * preview lists them. Items the denylist or the size cap leave behind are their
 * own groups (`skipped`), so the dialog can say "Skipped node_modules (480 MB)"
 * and let the user tick one back.
 */
export interface MoveFileGroup {
  /** `<repo key>:<path>`: what {@link MoveChoices} names. */
  id: string
  /**
   * POSIX path relative to the repo: a top-level folder or file, a big folder
   * git listed deeper down, a too-large file's own path, or (denylist) the
   * pattern every match shares: `node_modules`, `*.log`.
   */
  path: string
  kind: 'untracked' | 'ignored'
  files: number
  bytes: number
  skipped?: 'denylist' | 'too-large'
  /** A denylist group: how many folders or files matched its pattern. */
  places?: number
}

/** The main folder or one worktree of the project. */
export interface MoveRepoScan {
  /** `main`, or `wt-<n>` for a worktree. */
  key: string
  /** Absolute folder on the source. */
  dir: string
  /** POSIX path of the folder relative to the main folder on the target (`''` for the main folder). */
  targetRel: string
  /** The checked-out branch; null when detached (or not a git repository). */
  branch: string | null
  /** HEAD's commit; null in a repository without commits (or not a git repository). */
  head: string | null
  staged: MoveChange[]
  unstaged: MoveChange[]
  groups: MoveFileGroup[]
}

/** An agent session the project's tabs (open or archived) refer to, found on the source. */
export interface MoveSessionInfo {
  kind: MoveSessionKind
  sessionId: string
  /** Absolute path of its file on the source. */
  file: string
  /** Its file plus Claude's sidecar folder (subagents, tool results). */
  bytes: number
}

/** The preview: what a move of the project would carry and leave behind. */
export interface MoveScan {
  projectId: string
  projectName: string
  sourceDir: string
  sourceHome: string
  /** {@link defaultMoveTarget} of the folder. */
  defaultTarget: string
  /** The folder is a git repository. Without one, the move carries its files only. */
  git: boolean
  remotes: MoveRemote[]
  /** The remote the target clones from (`origin`, else the first); null when there is none. */
  cloneRemote: MoveRemote | null
  branches: MoveBranchInfo[]
  /** Distinct commits on local branches the clone remote lacks (branches sharing commits count them once). */
  unpushedCommits?: number
  /** Entries in `git stash list` (only the newest travels, see {@link MoveManifest.stash}). */
  stashCount: number
  /** Main folder first, then each worktree. */
  repos: MoveRepoScan[]
  sessions: MoveSessionInfo[]
  /** Sessions a tab refers to whose file is not on the source. */
  missingSessions: { kind: MoveSessionKind; sessionId: string }[]
  /** Estimated pack size with the files ticked by default and a delta bundle (a full one when there is no remote). */
  deltaBytes: number
  /** Estimated size of a full bundle of the repository ("Send the repo from Y"). */
  fullBundleBytes: number
  /** Things the user should know (stale worktrees, more than one stash, …). */
  warnings: string[]
  /** How many project secrets the source keeps for it (they travel sealed, not as files). */
  secretCount?: number
  /** Why it can't move at all. Empty: it can. */
  blockers: string[]
}

/** What the user picked in the dialog. */
export interface MoveChoices {
  /** Send the whole repository instead of what the remote lacks. */
  fullBundle?: boolean
  /** Group ids ({@link MoveFileGroup.id}) to carry although skipped by default. */
  include?: string[]
  /** Group ids to leave behind although carried by default. */
  exclude?: string[]
}

/** Whether a file group travels under `choices`. */
export function isGroupChosen(group: Pick<MoveFileGroup, 'id' | 'skipped'>, choices: MoveChoices): boolean {
  if (group.skipped) return !!choices.include?.includes(group.id)
  return !choices.exclude?.includes(group.id)
}

/** A local branch as the target recreates it. */
export interface MoveBranchRef {
  name: string
  tip: string
  /** `branch.<name>.remote` / `.merge` on the source, when it tracks one. */
  upstreamRemote?: string
  upstreamMerge?: string
}

/** One repo folder in the pack. Entry names are paths inside the pack. */
export interface MoveManifestRepo {
  key: string
  /** Absolute folder on the source. */
  dir: string
  /** POSIX path relative to the target folder (`''` for the main folder). */
  targetRel: string
  branch: string | null
  head: string | null
  /** `git diff --binary --cached`, when non-empty. */
  stagedDiff?: string
  /** `git diff --binary`, when non-empty. */
  unstagedDiff?: string
  /** Pack folder holding the carried untracked/ignored files, when any. */
  files?: string
  fileCount: number
  /** Entries `git status --porcelain` listed on the source for what was carried (for verification). */
  statusCount: number
}

export interface MoveManifestSession {
  kind: MoveSessionKind
  sessionId: string
  /** Pack entry of the session file. */
  entry: string
  /** Pack folder of Claude's sidecar folder, when it had one. */
  sidecar?: string
  /** The file's name on the source. */
  name: string
  /** Claude/Pi: the session folder's name on the source (slug). Codex: the path relative to `CODEX_HOME`. */
  folder: string
  /** The directory the session ran in, when it says. */
  cwd: string | null
}

export const MOVE_MANIFEST_VERSION = 1

/** `manifest.json` of a pack. */
export interface MoveManifest {
  v: typeof MOVE_MANIFEST_VERSION
  moveId: string
  createdAt: number
  projectId: string
  projectName: string
  sourceDir: string
  sourceHome: string
  git: boolean
  remotes: MoveRemote[]
  /** The remote the target clones from; absent with a full bundle that has nowhere else to come from. */
  cloneRemote?: string
  fullBundle: boolean
  /** Pack entry of the git bundle; absent when the remote has every commit. */
  bundle?: string
  /** `refs/stash`'s commit, carried in the bundle. */
  stash?: string
  stashMessage?: string
  branches: MoveBranchRef[]
  repos: MoveManifestRepo[]
  sessions: MoveManifestSession[]
  /** Pack entries of the records. */
  project: string
  archive: string
  notes?: string
  /**
   * The project's secrets, sealed to the target host's X25519 key
   * (`protocol/ts/seal.ts`): only the target can open the entry. Absent when
   * the project has none or the target can't take them.
   */
  secrets?: { entry: string; count: number }
}

/** `move-pack`'s `sealTo`: the target host's long-term X25519 public key (base64url), as the desktop knows it. */
export interface MoveSealTo {
  x25519Pub: string
  /** ML-KEM-768 public key (base64url) when both endpoints support it. */
  kemPub?: string
}

/** An old absolute folder and where it goes on the target. */
export interface MovePathMap {
  from: string
  to: string
}

/** The steps of the target's apply job, in order. */
export const MOVE_APPLY_STEPS = ['unpack', 'clone', 'refs', 'checkout', 'worktrees', 'diffs', 'files', 'secrets', 'stash', 'sessions', 'rewrite', 'verify'] as const
export type MoveApplyStep = typeof MOVE_APPLY_STEPS[number]

export type MoveJobState = 'applying' | 'ready' | 'failed' | 'aborted'

/** The target's apply job (`<configDir>/moves/<moveId>/job.json`). */
export interface MoveJob {
  moveId: string
  state: MoveJobState
  /** Absolute target folder. */
  targetDir: string
  /** Steps finished, in order. */
  done: MoveApplyStep[]
  /** The step running (or that was running when the process stopped). */
  current?: MoveApplyStep
  /** The job made the target folder (it did not exist); abort removes it then, else only its contents. */
  createdTarget?: boolean
  /** Session files and folders the job wrote (abort removes them; nothing else of the agents' is touched). */
  writtenSessions: string[]
  /** Secrets the job added to this host's store (names it didn't have); abort removes them. */
  writtenSecrets?: { projectId: string; names: string[] }
  /** Folder mapping old → new, worktrees first. */
  paths?: MovePathMap[]
  error?: { step: MoveApplyStep | null; message: string }
  /** The project and archive with paths rewritten, once `rewrite` is done. */
  result?: { project: Project; archive: ProjectArchive; notes?: unknown }
  /** Problems that did not stop the move (a session left out, …). */
  warnings: string[]
  updatedAt: number
}

/** Progress of a move job, for `move-progress` events. */
export interface MoveProgress {
  moveId: string
  state: MoveJobState
  step: MoveApplyStep | null
  /** Steps done of {@link MOVE_APPLY_STEPS}. */
  stepIndex: number
  steps: number
}

export function moveProgressOf(job: MoveJob): MoveProgress {
  return { moveId: job.moveId, state: job.state, step: job.current ?? null, stepIndex: job.done.length, steps: MOVE_APPLY_STEPS.length }
}

/** A source folder the project left behind (it stays on disk until deleted). */
export interface MoveLeftover {
  id: string
  projectId: string
  projectName: string
  dir: string
  /** Worktrees outside `dir` that go with it. */
  worktrees: string[]
  /** Where the project went, in words ("server Lab", "This Mac"). */
  movedTo: string
  movedAt: number
}

/** What a target needs to know before a move (`move-probe`). */
export interface MoveProbe {
  /** The target's home folder (what `~` stands for there). */
  homeDir: string
  /** The target folder, absolute. */
  targetDir: string
  /** Something is there already (a folder, or a file). */
  folderExists: boolean
  /** Missing (and its parent can take it), or an empty folder. A non-empty one blocks. */
  folderFree: boolean
  /** Why the folder can't be used, in words; absent when it can. */
  folderProblem?: string
  /** `git ls-remote` of the clone remote worked with the target's credentials; null without a remote. */
  remoteReachable: boolean | null
  remoteError?: string
  /** Free bytes on the target's disk under the folder; null when unknown. */
  freeBytes: number | null
  /** Agent CLIs found on the target. */
  agents: Partial<Record<MoveSessionKind, boolean>>
}

/** A task the source waits for before it stops the project's tabs (`move-quiesce`). */
export interface MoveWorkingTask {
  taskId: string
  name: string
}

export type MoveHostPhase =
  /** Source: waiting for working agents to finish their turn. */
  | 'waiting'
  /** Source: stopping the project's tabs. */
  | 'stopping'
  /** Source: every tab stopped; the project is frozen until released or finished. */
  | 'stopped'
  /** Source: writing the pack. */
  | 'packing'
  /** Target: receiving the pack (`done`/`total` in bytes). */
  | 'receiving'
  /** Target: the apply job (`done`/`total` in steps, `message` the step). */
  | 'applying'
  | 'ready'
  | 'failed'
  | 'aborted'

/** The `move-progress` event a host sends while it works on a move. */
export interface MoveHostProgress {
  moveId: string
  projectId?: string
  phase: MoveHostPhase
  done?: number
  total?: number
  message?: string
  /** `waiting`: the tasks still working. */
  working?: MoveWorkingTask[]
}

/** What a target has of a move's pack (`move-staged-bytes`). */
export interface MoveStagedBytes {
  /** Bytes on disk: the whole pack when `complete`, else what arrived so far. */
  bytes: number
  /** The pack arrived whole and its sha256 matched. */
  complete: boolean
  /** The sha256 the whole pack was checked against when it arrived (only when `complete`). */
  sha256?: string
}

// ---- the desktop's move jobs (plan step 4: `src/main/servers/project-move-job.ts`) ----------------

/** Where a project lives: this desktop, or one of its paired DevTool servers. */
export type MoveEndpoint = { kind: 'local' } | { kind: 'server'; serverId: string }

export function sameEndpoint(a: MoveEndpoint, b: MoveEndpoint): boolean {
  return a.kind === b.kind && (a.kind === 'local' || a.serverId === (b as { serverId: string }).serverId)
}

/** The steps of a move, in order, as the desktop runs them. */
export const PROJECT_MOVE_PHASES = ['waiting', 'packing', 'sending', 'applying', 'switching'] as const
export type ProjectMovePhase = typeof PROJECT_MOVE_PHASES[number]

/**
 * Where a move is: one of {@link PROJECT_MOVE_PHASES} while it runs, `paused`
 * (a host went offline, DevTool quit, or the transfer broke: Resume / Cancel),
 * or how it ended.
 */
export type ProjectMoveState = ProjectMovePhase | 'paused' | 'done' | 'failed' | 'cancelled'

/** What became of the target's half-made copy (and the source's freeze) after a failure or a cancel. */
export type MoveRollback =
  /** Nothing to undo. */
  | 'none'
  /** The target's copy is gone and the source runs again. */
  | 'done'
  /** A host was offline: it gets undone when it is back. */
  | 'pending'
  /** Undoing failed; `message` says what is left. */
  | 'failed'

/** One move as the windows see it (`project-moves-state`, `project-moves-changed`). */
export interface ProjectMoveView {
  moveId: string
  projectId: string
  projectName: string
  from: MoveEndpoint
  to: MoveEndpoint
  /** "This Mac" or the server's name. */
  fromName: string
  toName: string
  state: ProjectMoveState
  /** The step it is on, or was on when it paused, failed or was cancelled; `switching` once done. */
  phase: ProjectMovePhase
  /** The target folder as asked (`~/…` or absolute). */
  targetPath: string
  /** Bytes while `sending` (both legs, pull and push, added up), steps while `applying`; null otherwise. */
  progress: { unit: 'bytes' | 'steps'; done: number; total: number } | null
  /** `waiting`: the tasks still working. */
  working: MoveWorkingTask[]
  /** "Stop now" was asked. */
  forced: boolean
  /** `paused`: why, in words. */
  pausedReason?: string
  /** `failed`/`cancelled`: the step, the error, and what was undone. */
  error?: { step: ProjectMovePhase; message: string; rollback: MoveRollback; rollbackError?: string }
  /** Things the user should know that did not stop the move. */
  warnings: string[]
  /** `done`: the source's old folder, until deleted. */
  leftover?: MoveLeftover | null
  /** An SSH project moving onto its machine's server: metadata only, no data moves. */
  ssh?: boolean
  /**
   * `done` on this Mac: the project's `install` command, which a move never
   * runs here by itself. The done notice offers it ("Run install", showing
   * `command`); running it is `stream-run-control [projectId, streamId, commandId, 'start']`.
   */
  installCommand?: { streamId: string; commandId: string; name: string; command: string }
  startedAt: number
  updatedAt: number
}

/** A place a project can move to (`project-move-targets`). */
export interface ProjectMoveTarget {
  target: MoveEndpoint
  name: string
  online: boolean
  /** It can take the project now; else `reason` says why not ("Update the server first"). */
  available: boolean
  reason?: string
  /** What happens to the project's secrets going there: sealed along, or left behind (an older host). */
  secrets?: 'travel' | 'stay'
}

/** `project-move-targets`: where the project is and where it can go. */
export interface ProjectMoveTargets {
  projectId: string
  /** Where it lives now. */
  from: MoveEndpoint
  fromName: string
  /** An SSH project: it can only move onto the server on its machine (the old Move to a DevTool server path). */
  ssh: boolean
  /** Why it can't move at all (already moving, a shell project…); the targets are then all unavailable. */
  blocker?: string
  targets: ProjectMoveTarget[]
}

/** `project-move-start`'s options. */
export interface ProjectMoveStartOptions {
  /** `~/…` or absolute, on the target. Ignored for an SSH project. */
  targetPath?: string
  choices?: MoveChoices
  /** Send the whole repository instead of what its remote lacks. */
  fullBundle?: boolean
}

/** A leftover folder with the host that has it (`move-leftovers`). */
export interface MoveLeftoverEntry extends MoveLeftover {
  host: MoveEndpoint
  hostName: string
}

/** `move-public-key`: the host's own SSH key, for "Set up git access". */
export interface MovePublicKey {
  publicKey: string
  /** The `.pub` file it came from. */
  file: string
  /** DevTool just made it (there was none). */
  created: boolean
}

/** `move-result`'s answer: one slice of `JSON.stringify(job.result)`. */
export interface MoveResultPart {
  /** Characters of the whole JSON text. */
  total: number
  text: string
}
