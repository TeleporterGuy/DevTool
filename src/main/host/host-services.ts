import os from 'os'
import { DelegationDelivery } from '../delegation-delivery'
import { delegationTree, openDescendants, waitingOnChildren } from '../../shared/delegation'
import { randomUUID } from 'crypto'
import path from 'path'
import { existsSync } from 'fs'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { Storage } from '../storage'
import { ScrollbackStorage } from '../scrollback-storage'
import { ArchiveStorage } from '../archive-storage'
import { PtyManager } from '../pty-manager'
import { PtySessions } from '../pty-sessions'
import { StreamRuns } from '../stream-runs'
import { findStreamRunCommand, plainRunLog, streamRunCommands } from '../../shared/stream-run'
import { isVisibleOnMobile } from '../mobile/inbox'
import { resolveLocalTerminalSpawn } from '../resolve-local-terminal'
import { HookServer, MCP_PATH } from '../hook-server'
import { HookInjector, hookEndpointFor } from '../hook-injector'
import { agentContextForTab, agentHookEnv } from '../agent-context'
import { LocalArtifacts } from '../local-artifacts'
import { ClaudeChatManager } from '../claude-chat/chat-manager'
import { SshConnectionManager } from '../ssh-connection-manager'
import { CodexSessionManager } from '../codex-session-manager'
import { RemoteWorkspaceManager } from '../remote-workspace-manager'
import { WorkspaceManager } from '../workspace-manager'
import { AutoSetupApprovals, FileSetupApprovals } from '../worktree-setup-approvals'
import { TaskWorktreeManager } from '../task-worktree'
import { deleteForkedSession, forkClaudeSession, forkExcerpt, forkTaskName, moveForkedSession } from '../task-fork'
import { registerTaskForkHandlers } from '../ipc/task-fork'
import { registerTaskDraftHandlers } from '../ipc/task-draft'
import { patchTabInTask } from '../../shared/panes'
import { recordSetupArtifacts, TaskLandingManager } from '../task-landing'
import { mergeStream } from '../stream-merge'
import { fetchProjectRemotes, pushStream, streamPushStatus, streamUnpushed } from '../stream-push'
import { streamPushMessage } from '../../shared/stream-push'
import { startStreamMergeFix, startStreamMergeUnblock, type StreamMergeFixDeps } from '../stream-merge-fix'
import { LocalGitRunner } from '../git-runner'
import { MissingFolderWatch, ProjectDirError, appendNewProject, createProjectDir } from '../project-dirs'
import { registerProjectDirsHandlers } from '../ipc/project-dirs'
import { checkProjectRename, renameProject, type ProjectRenameDeps } from '../project-rename'
import { moveAgentHistory } from '../agent-history-move'
import { freedesktopTrash } from '../trash'
import { bracketedPaste } from '../pty-paste'
import { NotesStorage } from '../notes-storage'
import { RevisionStore } from '../revision-store'
import { FinishedMarks } from '../finished-mark'
import { TabActivityRegistry } from '../tab-activity-registry'
import { KeyInterrupts } from '../key-interrupts'
import { TerminalStatusTracker } from '../terminal-status-tracker'
import { SleepBlocker } from '../sleep-blocker'
import type { ActivityUpdate } from '../../shared/agent-activity'
import { reapTabProcesses } from '../tab-processes'
import { tearDownTabs, tearDownTaskTabs, type TaskTeardownTargets } from '../task-teardown'
import { PaletteFrecencyStorage } from '../palette-frecency-storage'
import { agentCommandOverride, conptySpawnArgv, resolveAgentCommand, vibeAcpCommand } from '../resolve-agent-command'
import { findGitBashExe, getShellEnv, resolveShellEnv, setPortableNodeDir } from '../shell-env'
import { PI_EXTENSION_RESOURCE } from '../pi-extension-injector'
import type { IpcRegistrar } from '../ipc/registrar'
import { allowedLocalRoots, resolveAllowedDirectory } from '../ipc/path-allowlist'
import { registerAppStateHandlers } from '../ipc/app-state'
import { registerSshHandlers } from '../ipc/ssh'
import { registerAgentHandlers } from '../ipc/agents'
import { registerTerminalHandlers } from '../ipc/terminals'
import { registerStreamRunHandlers } from '../ipc/stream-runs'
import { createWorkspace, listWorkspaceBranches, registerWorkspaceHandlers } from '../ipc/workspaces'
import { registerArchiveHandlers } from '../ipc/archive'
import { readLocalTranscript, readRemoteTranscript } from '../claude-chat/transcript'
import { readPermissionSettings, updatePermissionRule } from '../claude-chat/permission-settings'
import { registerFileBrowserHandlers } from '../ipc/file-browser'
import { registerGitHandlers } from '../ipc/git'
import { TaskDiffWatch } from '../task-diff-watch'
import { PlanLimits } from '../plan-limits'
import { CodexLimitsPoller } from '../codex-limits'
import { readCodexTranscript } from '../agent-chat/codex-session'
import { probeCodexAccount } from '../agent-chat/codex-account'
import { probeClaudeAccount, probeClaudeModels } from '../claude-chat/claude-account'
import { LoginLimits } from '../login-limits'
import { probeVibeAccount } from '../agent-chat/vibe-account'
import { probeAgyAccount } from '../agent-chat/agy-account'
import { registerPlanLimitsHandlers } from '../ipc/plan-limits'
import { ClaudeModels } from '../claude-models'
import { ClaudeModelsRefresher } from '../claude-models-refresher'
import { registerClaudeModelsHandlers } from '../ipc/claude-models'
import { registerTaskUsageHandlers } from '../ipc/task-usage'
import { registerOutputStyleHandlers } from '../ipc/output-style'
import { outputStyleNote, type OutputStyle } from '../../shared/output-style'
import { TaskUsage } from '../task-usage'
import { registerNotebookHandlers } from '../ipc/notebooks'
import { registerHostFsHandlers } from '../ipc/host-fs'
import { registerHostAgentHandlers } from '../ipc/host-agents'
import { registerHostSshHandlers } from '../ipc/host-ssh'
import { MOVE_PROGRESS_EVENT, guardMovingProjects, guardMovingTabs, registerHostMoveHandlers } from '../ipc/host-move'
import { HostMoves } from '../host-move/host-moves'
import { MobileMoveFeed } from '../mobile/moves'
import { moveStreamKinds } from './link/move-streams'
import type { StreamHandler } from './link/stream'
import { detectAgentClis } from '../agent-clis'
import { agentOfTab, AI_TAB_TYPES, CHAT_TAB_LABEL, chatTabAgent, chatTabTypeFor, isAgentTabType, isChatTabType, isRemoteProject, isShellCommandProject, type AiTabType, type TaskForkResult } from '../../shared/types'
import {
  archiveTasksInData, archivedTabIds, archivedTaskEntry, doneRetentionCutoff, pruneArchive, syncArchiveCounts, vanishedProjectIds, withArchivedStream,
  withArchivedTasks, type ProjectArchive
} from '../../shared/archive'
import type { MoveHostProgress } from '../../shared/host-move'
import {
  NOTEBOOK_ERROR_REMOTE,
  NOTEBOOK_ERROR_SHELL_PROJECT,
  resolveNotebookKernelCondaEnv,
  type NotebookKernelCondaOverride
} from '../../shared/notebook'
import { notebookAllowedCwdRoots, resolveNotebookKernelCwd } from '../notebook-cwd'
import { listCondaEnvs, listCondaEnvsForNotebookKernel, resolveProjectCondaEnv } from '../conda-env'
import { NOTEBOOK_KERNEL_HELPER_RESOURCE, NotebookKernelManager } from '../notebook-kernel'
import type { CondaEnvInfo } from '../../shared/conda'
import { registerHostMobileHandlers, registerMobileHandlers } from '../ipc/mobile'
import { registerExternalMcpHandlers, registerForwardedMcpHandler } from '../ipc/external-mcp'
import { ExternalMcpService } from '../external-mcp-service'
import { answerForwardedTool, handleExternalMcpMessage, type ExternalMcpDeps, type ExternalMcpServers, type ExternalStartInput } from '../external-mcp'
import { registerTaskWorktreeHandlers } from '../ipc/task-worktrees'
import { registerTaskLandingHandlers } from '../ipc/task-landing'
import { registerPromptQueueHandlers } from '../ipc/prompt-queue'
import { registerScheduleHandlers } from '../ipc/schedules'
import { ScheduleRunner } from '../schedule-runner'
import { applyScheduleOp, scheduleRequestToOp, scheduleStreamId, type ScheduleRunResult, type ScheduleUpdateRequest } from '../../shared/schedules'
import { PromptQueueRunner } from '../prompt-queue-runner'
import { QueuedTaskRunner } from '../queued-task-runner'
import { AutopilotRunner } from '../autopilot'
import type { StartJudgeInput } from '../autopilot-loop'
import { JUDGE_LABEL } from '../../shared/loop'
import { runAgentReview, wholeDiff } from '../agent-review'
import { registerTaskPlanHandlers } from '../ipc/task-plan'
import { autopilotReview, enabledAgents, normalizeReview, projectReview, reviewerLabel, reviewOf, type ReviewSettings } from '../../shared/review'
import { landsIn, resolveAfter, taskLandsIn, type PlanStepEdit, type PlanStepRequest, type PlanStepResult } from '../../shared/task-plan'
import { agentCommandFor, findAgentCli } from '../agent-clis'
import { featureUnavailableReason } from '../../shared/project-features'
import { canHaveMainTaskWorktrees, currentStreamId, findMainStream, findStreamOfTask, findTaskInProject, streamTakesLandings, mapProjectTasks, mapTaskInProject, projectTasks, removeTaskFromProject, streamDirectory, streamGivesTaskWorktrees, taskDirectory, taskTabs, taskWorktreesSupported } from '../../shared/streams'
import { projectRunCommands } from '../../shared/stream-run'
import { chatTabConfig } from '../../shared/chat-tab-config'
import { MobileService } from '../mobile/mobile-service'
import { PairingsStore } from '../mobile/pairings-store'
import { IdentityStore } from '../mobile/identity'
import { createInvite } from '../mobile/invite'
import { RelayClient } from '../mobile/relay-client'
import { RelayMux } from './link/relay-mux'
import { createNoiseChannelFactory } from '../mobile/channel'
import { ChatBridge } from '../mobile/chat-bridge'
import { viewModels } from '../mobile/chat-view'
import { PushEmitter } from '../mobile/push-emitter'
import { createStream, listProjectBranches, type StreamGit } from '../mobile/new-stream'
import { addChatTaskToProject, addTaskWithChat, answerWithin, taskBackToDraft, type NewTaskExtra } from '../mobile/new-task'
import { queuedTaskTab } from '../../shared/queued-tasks'
import { ProjectSecretStore, secretRedactions } from '../secrets/project-secret-store'
import { openMoveBox } from '../../../protocol/ts/seal.ts'
import { moveKemKey } from '../../../protocol/ts/hybrid.ts'
import { SafeStorageKeyProvider } from '../secrets/key-provider'
import { TaskSecretDelivery, movedTaskIds, streamDeliveryId, vanishedDeliveryIds, type DeliveryTarget } from '../secrets/task-delivery'
import { importCandidates, listImportCandidates } from '../secrets/import-candidates'
import { SecretRequests, type SecretOutcome } from '../secrets/secret-requests'
import { checkSecretFile, writeSecretFile } from '../secrets/secret-file'
import { registerSecretHandlers } from '../ipc/secrets'
import { registerProjectSecretHandlers, type ProjectSecretsIpcDeps } from '../ipc/project-secrets'
import type { ProjectSecretInfo, ProjectSecretsSettings } from '../../shared/project-secrets'
import { redactDeep, redactSecrets, SERVER_SECRET_REQUESTS_CHANNEL, type SecretRequest } from '../../shared/secrets'
import { agentModeFor, delegatedPermissions, delegatedMode, handleMcpMessage, liveTaskState, lastReplyFromTranscript, type RequestSecretInput, type DevtoolMcpDeps, type DevtoolMcpEndpoint, type StartTaskInput, type StartTaskResult } from '../devtool-mcp'
import { autopilotActive, autopilotSupported, stoppedAutopilot } from '../../shared/autopilot'
import { statusTabs, taskStatus } from '../../shared/inbox-state'
import { HOOK_TAB_ID_HEADER, HOOK_TOKEN_HEADER } from '../../shared/hook-protocol'
import { improveTaskTitle, suggestTaskName, suggestTaskTitles, type TaskNamerDeps } from '../task-namer'
import { TaskTitles } from '../task-titles'
import { suggestRunCommands, type RunCommandSuggestResult, type SuggestedRunCommand } from '../run-command-suggester'
import { markAutoTitle, renameTaskIfStill, shouldSuggestTaskName } from '../../shared/task-name'
import { registerTaskNameHandlers } from '../ipc/task-names'
import { registerTokenUsageHandlers } from '../ipc/token-usage'
import { registerStreamPrsHandlers } from '../ipc/stream-prs'
import { GhCli } from '../gh-runner'
import { StreamPrs, syncPrAlerts } from '../stream-prs'
import { TokenUsageIndex } from '../token-usage-index'
import { readCodexModelOptions, readCodexModels, type AgentModel } from '../agent-models'
import { codexEffortFor, codexStartTier } from '../../shared/codex-options'
import { CHAT_PERMISSION_MODES, CODEX_CHAT_MODES, GEMINI_CHAT_MODES, VIBE_CHAT_MODES, type ChatModelOption } from '../../shared/claude-chat'
import type { TokenUsageReport } from '../../shared/token-usage'
import { closeTask, findClosableTab, landTask, removeTabFromData } from '../mobile/close-task'
import { setPinInData } from '../mobile/pin'
import { triageTaskInData } from '../mobile/triage'
import { mobileFolders, updateFoldersInData } from '../mobile/folders'
import { mobileTaskTitles, renameTaskInData } from '../mobile/task-titles'
import { queuedPromptForRun, updateQueueInData } from '../mobile/queue'
import { scheduleForRun, updateScheduleInData } from '../mobile/schedules'
import { tokensUsage } from '../mobile/token-usage'
import { savedRunCommands, setStreamCommandsInData, streamCommandsInData, streamCommandsPlace } from '../mobile/stream-commands'
import { mobileProjectSecrets, mobileSecretRequests } from '../mobile/project-secrets'
import {
  AppErrorCode,
  BRANCHES_LIST_FEATURE,
  CHAT_BASH_FEATURE,
  CHAT_FORK_FEATURE,
  CHAT_PLUGINS_FEATURE,
  CHAT_PLUGINS_CODEX_FEATURE,
  CHAT_CODEX_PERMISSIONS_FEATURE,
  CHAT_SEARCH_FEATURE,
  CHAT_QUEUE_FEATURE,
  CHAT_TASKS_FEATURE,
  CHAT_COMMANDS_FEATURE,
  CHAT_ARTIFACT_OP,
  CHAT_IMAGE_FEATURE,
  CHAT_IMAGE_USER_FEATURE,
  SEND_IMAGES_FEATURE,
  TASK_BUSY_FEATURE,
  TASK_FOLDER_FEATURE,
  TASK_AGENT_FEATURE,
  TASK_MODEL_FEATURE,
  type InboxAgent,
  type TaskNewAgent,
  CHAT_SETTINGS_FEATURE,
  CHAT_FAST_FEATURE,
  PIN_FEATURE,
  FOLDERS_FEATURE,
  TASK_TITLES_FEATURE,
  STREAM_NEW_FEATURE,
  STREAM_RUN_FEATURE,
  STREAM_RUN_TASK_FEATURE,
  STREAM_RUN_COMMANDS_FEATURE,
  STREAM_PUSH_FEATURE,
  STREAM_COMMANDS_FEATURE,
  ChatLimits,
  PROJECT_NEW_FEATURE,
  TAB_CLOSE_FEATURE,
  TASK_CLOSE_FEATURE,
  TASK_CLOSE_CHOICE_FEATURE,
  TASK_LAND_FEATURE,
  TASK_NEW_FEATURE,
  TASK_TRIAGE_FEATURE,
  QUEUE_FEATURE,
  SCHEDULES_FEATURE,
  PROJECT_MOVE_FEATURE,
  PROJECT_SECRETS_FEATURE,
  SECRET_ANSWER_FEATURE,
  TOKENS_USAGE_FEATURE,
  TASK_CHILDREN_FEATURE,
  TASK_DRAFT_FEATURE,
  TASK_WORKTREE_FEATURE,
  SERVER_APP_NAME
} from '../../../protocol/ts/index.ts'
import { normalizeMobileConfig, normalizeRelayUrl, type MobileConfig } from '../../shared/mobile'
import { SERVER_MOBILE_STATE_CHANNEL, SERVER_PLAN_LIMITS_CHANNEL, SERVER_TASK_USAGE_CHANNEL } from '../../shared/servers'
import { LOCAL_SOURCE } from '../../shared/projects-sources'
import type {
  AppConfig,
  Project,
  ProjectsData,
  Schedule,
  SshConfig,
  Tab,
  Task,
  TunnelConfig,
  WorkspaceDeleteRequest,
  WorkspaceDeleteResult,
  NotesRecord,
  HostTabStatus,
  TabStatusValue,
  StreamPushResult,
  ProjectFetchResult,
  Stream,
  TaskAfter,
  TaskDraft,
  TaskQueuedStart
} from '../../shared/types'
import type { ClientHub } from './client-hub'
import { LoopEvidenceStore } from '../loop-evidence'
import { v } from '../ipc/validate'
import type { HostEnv } from './host-env'

const execFileAsync = promisify(execFile)

/** Settings → Keep done tasks: first sweep a minute after launch, then every six hours. */
const DONE_PRUNE_FIRST_MS = 60_000
const DONE_PRUNE_EVERY_MS = 6 * 60 * 60_000

/** Whether `dir` is inside a git checkout: a `.git` in it or above it. */
function insideGitRepo(dir: string): boolean {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (existsSync(path.join(at, '.git'))) return true
    if (path.dirname(at) === at) return false
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export interface HostServicesOptions {
  env: HostEnv
  clients: ClientHub
  /**
   * Who this host is on the relay: a desktop, or a DevTool server (SPEC.md §3.8).
   * Phones and the host link share that one socket and identity.
   */
  relayRole?: 'desktop' | 'server'
  /**
   * Main archived a task on its own (a phone's close, a landing): the desktop
   * drops it from the window view states it persists.
   */
  onTaskArchived?: (taskId: string) => void
  /** How this host's projects.json is kept (see `ProjectsNormalizeOptions`). */
  projects?: {
    /** A desktop's server projects: its local order and pins may name them. */
    foreign?: () => readonly Project[]
    /** A server keeps tag ids only its desktops know. */
    keepUnknownTagIds?: boolean
    /** The first revision (a server starts from the clock; see RevisionStore). */
    initialRevision?: number
  }
  /**
   * Who works out the status of tabs without hooks (shells, Codex): the windows
   * showing them (a desktop, `report-tab-status`), or the host itself from their
   * PTY output (a server, so it has statuses with no window attached).
   */
  terminalStatus?: 'windows' | 'host'
  /**
   * This host's clients are all on other machines (a DevTool server): a chat's
   * `/login` can't finish in a browser here, so it asks for the pasted code.
   */
  remoteClients?: boolean
  /**
   * A DevTool server's phones (plan step 10): the relay they reach it on and the
   * name they see come from the server's own `server.json`, not the Mobile
   * setting. With `relayRole: 'server'` its handshake says `devtool-server/<version>`
   * (SPEC.md §4.3), its phone state goes to its desktops on
   * `server-mobile-state-changed`, and a phone's `task.new` needs no Claude switch.
   */
  phones?: {
    relayUrl: () => string
    name: () => string
  }
}

/**
 * The host side of main: projects and notes, terminals, agents and chats, hooks,
 * SSH, worktrees and landing, notebooks and phones, and the IPC handlers in front
 * of them. Windows are reached only through the {@link ClientHub} and the process
 * only through the {@link HostEnv}, so this runs without Electron.
 */
export class HostServices {
  readonly storage: Storage
  private readonly scrollbackStorage: ScrollbackStorage
  private readonly archiveStorage: ArchiveStorage
  private readonly notesStorage: NotesStorage
  private readonly paletteFrecencyStorage: PaletteFrecencyStorage
  private readonly tokenUsage: TokenUsageIndex
  private readonly ptyManager = new PtyManager()
  /** CPU and memory per tab, for the desk: a desktop's own and its servers'; a server sends its own. */
  readonly taskUsage = new TaskUsage({
    ptyRoots: () => this.ptyManager.pids(),
    localLabel: process.platform === 'darwin' ? 'This Mac' : 'This computer',
    onChange: () => {
      if (this.isServer) this.clients.broadcast(SERVER_TASK_USAGE_CHANNEL, this.taskUsage.own())
      else this.clients.broadcast('task-usage-changed', this.taskUsage.snapshot())
    }
  })
  /** Native notebook tabs' Jupyter kernels, one per tab. */
  private readonly notebookKernels: NotebookKernelManager
  /** tabId -> token of a kernel start still awaiting its conda lookup. */
  private readonly pendingNotebookStarts = new Map<string, number>()
  private notebookStartCounter = 0
  private readonly hookServer = new HookServer((message) => this.logDebug(message))
  private readonly codexSessionManager = new CodexSessionManager()
  private readonly workspaceManager: WorkspaceManager
  private readonly remoteWorkspaceManager = new RemoteWorkspaceManager()
  private readonly ptySessions: PtySessions
  private readonly streamRuns: StreamRuns
  private streamRunsUnsub: (() => void) | null = null
  /** Esc in a Claude terminal tab, standing in for the Stop the CLI skips. */
  private readonly keyInterrupts = new KeyInterrupts()
  /** Main's authoritative view of what every tab's agent is doing. */
  private readonly activityRegistry = new TabActivityRegistry()
  private readonly finishedMarks = new FinishedMarks({
    peek: () => this.projectsStore.peek(),
    commit: (data) => { this.commitProjects(data) },
    statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
    sinceOf: (tabId) => this.activityRegistry.getSince(tabId)
  })
  private readonly sleepBlocker: SleepBlocker
  /** Tabs with an unsaved editor buffer, per client — a task holding one is not swept. */
  private readonly dirtyTabsByClient = new Map<string, Set<string>>()
  /** Which client last reported each hook-less tab's status (`report-tab-status`). */
  private readonly statusReporters = new Map<string, string>()
  /** The last status `tab-host-status` sent per tab. */
  private readonly sentTabStatuses = new Map<string, TabStatusValue>()
  private hookInjector!: HookInjector
  sshManager!: SshConnectionManager
  private readonly artifacts: LocalArtifacts
  /** Claude chat tabs' processes — the Agent SDK counterpart of `ptySessions`. */
  private chatManager!: ClaudeChatManager
  /** Phones: relay connection, pairing and the inbox they see. Dormant while Mobile is off. */
  private mobileService!: MobileService
  /** Settings → MCP access: DevTool's MCP server for other apps on this computer. A desktop's only. */
  private readonly externalMcp: ExternalMcpService | null
  /** A desktop's DevTool servers, which its MCP access reaches too (set once they start). */
  private externalMcpServers: ExternalMcpServers | null = null
  /**
   * This host's keys (`<configDir>/mobile/identity.json`), for phones and the host
   * link alike. Loaded on first use: on macOS safeStorage can raise a Keychain prompt.
   */
  readonly identity: IdentityStore
  /** The one relay socket, shared by the phones and the host link (servers or desktops). */
  readonly relay: RelayMux
  private readonly relayClient: RelayClient
  private readonly configListeners = new Set<(config: AppConfig) => void>()
  private readonly secretsSettingsListeners = new Set<(settings: ProjectSecretsSettings) => void>()
  /** The phone's inbox: this host's own open secret prompts changed. */
  private readonly secretRequestListeners = new Set<() => void>()
  private started = false
  private readonly projectsStore: RevisionStore<ProjectsData>
  /** Tasks' own worktrees, made just before their first spawn. */
  private readonly taskWorktrees: TaskWorktreeManager
  private readonly taskWorktreeListeners = new Set<() => void>()
  /** Tasks' worktrees landing back into their streams. */
  private readonly taskLanding: TaskLandingManager
  private readonly gitRunner = new LocalGitRunner()
  /** The open PR of each stream's branch and its CI, read with this host's `gh` login. */
  private readonly streamPrs = new StreamPrs({
    peek: () => this.projectsStore.peek(),
    git: this.gitRunner,
    gh: new GhCli({ executable: () => findAgentCli('gh', getShellEnv()), env: () => getShellEnv() }),
    onChange: (projectId, state) => this.clients.broadcast('stream-prs-changed', projectId, state),
    onChecked: (projectId, checked) => {
      const data = this.projectsStore.peek()
      const next = syncPrAlerts(data, projectId, checked, Date.now())
      if (next !== data) this.commitProjects(next)
    },
    paused: (projectId) => this.moves.freezes.isFrozen(projectId),
    log: (message) => this.logDebug(message)
  })
  private streamPrsUnsub: (() => void) | null = null
  /** Projects' secrets on this host, encrypted with its key (`<configDir>/project-secrets.json`). */
  private readonly projectSecrets: ProjectSecretStore
  /** Hands each task its project's secrets before its processes start (`secrets/task-delivery.ts`). */
  private readonly taskSecrets: TaskSecretDelivery
  /** Autopilot loops' screenshots (`<configDir>/loop-evidence`). */
  private readonly loopEvidence: LoopEvidenceStore
  /** Open `request_secret` prompts, and the values given this run (for redaction). */
  private readonly secretRequests: SecretRequests
  /** Each online server's open prompts (DesktopRouting), shown with this desktop's own. */
  private readonly foreignSecretRequests = new Map<string, SecretRequest[]>()
  /** What DesktopRouting tells about its servers' `request_secret` prompts. */
  readonly serverSecretRequests = {
    setForeign: (serverId: string, list: SecretRequest[] | null): void => {
      if (list && list.length > 0) this.foreignSecretRequests.set(serverId, list)
      else if (!this.foreignSecretRequests.delete(serverId)) return
      this.broadcastSecretRequests()
    }
  }
  /** A desktop's server projects, which its folders may name (none on a server). */
  private readonly foreignProjects: () => readonly Project[]
  /** Local projects whose folder is gone, for the phone's inbox (SPEC.md §4.4). */
  private readonly missingFolders = new MissingFolderWatch(() => this.projectsStore.peek().projects)
  private missingFoldersUnsub: (() => void) | null = null
  /** Settings → Keep done tasks: the sweep that runs a while after launch and then every few hours. */
  private donePruneTimer: ReturnType<typeof setTimeout> | null = null
  /** Tasks' lines added and removed, for the phone's inbox (SPEC.md §4.4 `diff`), counted while a phone is connected. */
  private readonly taskDiffs = new TaskDiffWatch(
    () => this.projectsStore.peek().projects,
    () => this.mobileService?.hasPairedPhone() ?? false
  )
  private readonly promptQueue: PromptQueueRunner
  private readonly queuedTasks: QueuedTaskRunner
  /** Projects' schedules (`shared/schedules.ts`). */
  private readonly schedules: ScheduleRunner
  /** Moving projects to and from other hosts (`host-move/`), and the freeze on those moving away. */
  readonly moves: HostMoves
  /** The moves a desktop drives, for its phones (SPEC.md §8.30); the desktop attaches its orchestrator. */
  readonly mobileMoves = new MobileMoveFeed()
  /** This host's own `move-progress`, for a desktop's move orchestrator (a server's goes over the link). */
  private readonly moveProgressListeners = new Set<(event: MoveHostProgress) => void>()
  /** Autopilot tasks, from their first turn to Done (desk redesign decision 7). */
  private readonly autopilot: AutopilotRunner
  private readonly delegation: DelegationDelivery
  private readonly taskTitles: TaskTitles
  private readonly notesStore: RevisionStore<NotesRecord>
  private config: AppConfig
  private readonly env: HostEnv
  private readonly clients: ClientHub
  private readonly onTaskArchived: (taskId: string) => void
  private readonly remoteClients: boolean
  /** A DevTool server's host (relay role `server`), not a desktop's own. */
  private readonly isServer: boolean
  private readonly phones: HostServicesOptions['phones']
  /** Plan windows per claude.ai login, for the status bar and the phone's inbox; a desktop adds its servers'. */
  readonly planLimits: PlanLimits
  /** Reads the ChatGPT login's windows now and then while no Codex chat does. */
  private readonly codexLimits: CodexLimitsPoller
  /** Reads the claude.ai login's windows now and then while no Claude chat does. */
  private readonly claudeLimits: CodexLimitsPoller
  /** Reads Antigravity's quota now and then: no chat reports it, so this is its only source. */
  private readonly agyLimits: LoginLimits
  /** Vibe's plan while no chat of it is open; an open one reads it after its turns. */
  private readonly vibeLimits: LoginLimits
  /** The models Claude Code last offered, for the New task box's model chip. */
  private readonly claudeModels: ClaudeModels
  /** Rereads that list at startup and when the installed `claude` changes. */
  private readonly claudeModelsRefresher: ClaudeModelsRefresher
  private readonly geminiModels: ClaudeModels
  private readonly vibeModels: ClaudeModels
  /** What a Codex chat last listed, for when its models cache can't be read. */
  private readonly codexModels: ClaudeModels

  constructor({ env, clients, onTaskArchived, relayRole, projects, terminalStatus, remoteClients, phones }: HostServicesOptions) {
    this.env = env
    this.clients = clients
    this.remoteClients = remoteClients === true
    this.isServer = relayRole === 'server'
    this.phones = phones
    this.planLimits = new PlanLimits({
      // A server's own chats are named by its desktop, which knows what it calls it.
      selfLabel: this.isServer ? '' : 'This Mac',
      hostOfTab: (tabId) => this.sshHostOfTab(tabId)
    })
    this.codexLimits = new CodexLimitsPoller({
      probe: async () => {
        const executable = findAgentCli(agentCommandOverride('codex', this.config).trim() || 'codex', getShellEnv())
        if (!executable) return null
        return probeCodexAccount({
          executable,
          env: getShellEnv(),
          wrap: (file, args) => conptySpawnArgv(file, args, { env: getShellEnv() }),
          log: (message) => this.logDebug(message)
        })
      },
      report: (account, usage) => this.planLimits.report('codex', account, usage),
      lastRead: () => this.planLimits.lastRead('codex')
    })
    // Codex can be the agent in use while Claude's plan still runs: its windows
    // show on the phone and in the status bar without a Claude chat open.
    this.claudeLimits = new CodexLimitsPoller({
      probe: async () => {
        if (!this.isServer && !this.config.enableClaude) return null
        const executable = findAgentCli(agentCommandOverride('claude', this.config).trim() || 'claude', getShellEnv())
        if (!executable) return null
        return probeClaudeAccount({ executable, env: getShellEnv(), log: (message) => this.logDebug(message) })
      },
      report: (account, usage) => this.planLimits.report(undefined, account, usage),
      lastRead: () => this.planLimits.lastRead(undefined)
    })
    // Desktop only: a server sends its desktop Claude's and Codex's logins, not Antigravity's.
    this.agyLimits = new LoginLimits(this.planLimits, 'agy', { intervalMs: 5 * 60_000, idleMs: 30 * 60_000, probe: async () => {
      const executable = findAgentCli(agentCommandOverride('agy', this.config).trim() || 'agy', getShellEnv())
      if (!executable) return null
      return probeAgyAccount({
        executable,
        env: getShellEnv(),
        wrap: (file, args) => conptySpawnArgv(file, args, { env: getShellEnv() }),
        log: (message) => this.logDebug(message)
      })
    } })
    this.vibeLimits = new LoginLimits(this.planLimits, 'vibe', { intervalMs: 15 * 60_000, idleMs: 30 * 60_000, probe: async () => {
      const executable = findAgentCli(vibeAcpCommand(agentCommandFor('vibe', this.config)), getShellEnv())
      if (!executable) return null
      return probeVibeAccount({
        executable,
        env: getShellEnv(),
        wrap: (file, args) => conptySpawnArgv(file, args, { env: getShellEnv() }),
        log: (message) => this.logDebug(message)
      })
    } })
    this.onTaskArchived = onTaskArchived ?? (() => {})
    const configDir = env.configDir
    this.claudeModels = new ClaudeModels(path.join(configDir, 'claude-models.json'))
    this.claudeModelsRefresher = new ClaudeModelsRefresher({
      executable: () => {
        if (!this.isServer && !this.config.enableClaude) return null
        return findAgentCli(agentCommandOverride('claude', this.config).trim() || 'claude', getShellEnv())
      },
      probe: (executable) => probeClaudeModels({ executable, env: getShellEnv(), log: (message) => this.logDebug(message) }),
      report: (models) => this.claudeModels.set(models)
    })
    this.geminiModels = new ClaudeModels(path.join(configDir, 'gemini-models.json'), 'gemini')
    this.vibeModels = new ClaudeModels(path.join(configDir, 'vibe-models.json'), 'vibe')
    this.codexModels = new ClaudeModels(path.join(configDir, 'codex-models.json'), 'codex')
    const identity = new IdentityStore(path.join(configDir, 'mobile'), env.secrets, (message) => this.logDebug(message))
    this.identity = identity
    this.projectSecrets = new ProjectSecretStore(
      configDir,
      env.projectSecretKeys ?? new SafeStorageKeyProvider(env.secrets),
      (message) => this.logDebug(message)
    )
    this.artifacts = new LocalArtifacts(path.join(configDir, 'artifacts'))
    this.loopEvidence = new LoopEvidenceStore(path.join(configDir, 'loop-evidence'))
    this.externalMcp = this.isServer
      ? null
      : new ExternalMcpService({
          configDir,
          secrets: env.secrets,
          handle: (body, signal) => handleExternalMcpMessage(body, this.externalMcpDeps(), signal),
          onChange: (state) => this.clients.broadcast('external-mcp-state-changed', state),
          log: (message) => this.logDebug(message)
        })
    this.secretRequests = new SecretRequests({
      store: this.projectSecrets,
      write: (dir, file, name, value) => writeSecretFile(dir, file, name, value, this.gitRunner),
      // A server's windows are its desktops: they fold its prompts into their own.
      onChange: (list) => {
        if (this.isServer) this.clients.broadcast(SERVER_SECRET_REQUESTS_CHANNEL, list)
        else this.broadcastSecretRequests()
        for (const listener of [...this.secretRequestListeners]) listener()
      },
      // The tab waits on you: its status and the Inbox say so, as for a permission prompt.
      // An approval doesn't stop the agent: it shows in the banner and the Inbox row only.
      onOpen: (request) => {
        if (request.kind !== 'approve') this.handleHook('activity', request.tabId, { hook_event_name: 'DevtoolSecretRequested', tool_use_id: `secret:${request.id}`, name: request.name })
      },
      onClose: (request) => {
        if (request.kind !== 'approve') this.handleHook('activity', request.tabId, { hook_event_name: 'DevtoolPromptResolved', tool_use_id: `secret:${request.id}` })
      },
      // Remembered from request_secret: every task of the project gets it from now on.
      onSaved: (projectId) => this.taskSecrets.changed(projectId),
      log: (message) => this.logDebug(message)
    })
    this.taskSecrets = new TaskSecretDelivery({
      configDir,
      homeDir: () => os.homedir(),
      store: this.projectSecrets,
      git: this.gitRunner,
      remember: (name, value) => this.secretRequests.remember(name, value),
      askApproval: (target, name) => {
        const secret = this.projectSecrets.list(target.projectId).find(s => s.name === name)
        return this.secretRequests.approve({
          projectId: target.projectId,
          taskId: target.taskId,
          tabId: target.promptTabId,
          name,
          ...(secret?.target ? { target: secret.target } : {})
        })
      },
      onConflicts: (target, conflicts) => {
        // Said where the task's agent reads it: in its chat, when it has one here.
        const text = `DevTool couldn't give this task ${conflicts.map(c => `${c.name}${c.path ? ` (${c.path})` : ''}: ${c.reason}`).join('; ')}.`
        for (const tabId of this.tabsOfDeliveryTarget(target)) this.chatManager?.notice(tabId, text)
      },
      log: (message) => this.logDebug(message)
    })
    this.relayClient = new RelayClient({
      role: relayRole ?? 'desktop',
      // Servers need binary frames; phones keep getting JSON from the relay.
      binary: true,
      ed25519: () => identity.get().ed25519,
      deviceId: () => identity.get().id,
      log: (message) => this.logDebug(`relay ${message}`)
    })
    this.relay = new RelayMux(this.relayClient, (message) => this.logDebug(message))
    this.foreignProjects = () => projects?.foreign?.() ?? []
    this.storage = new Storage(configDir, {
      projectsNormalize: () => ({
        foreignProjects: this.foreignProjects(),
        keepUnknownTagIds: projects?.keepUnknownTagIds
      })
    })
    this.scrollbackStorage = new ScrollbackStorage(path.join(configDir, 'scrollback'))
    this.archiveStorage = new ArchiveStorage(path.join(configDir, 'archive'))
    this.notesStorage = new NotesStorage(configDir)
    this.paletteFrecencyStorage = new PaletteFrecencyStorage(configDir)
    this.tokenUsage = new TokenUsageIndex(path.join(configDir, 'token-usage.json'), undefined, (message) => this.logDebug(message))
    this.notebookKernels = new NotebookKernelManager({ helperPath: env.resourcePath(NOTEBOOK_KERNEL_HELPER_RESOURCE) })
    this.workspaceManager = new WorkspaceManager({
      approvals: new AutoSetupApprovals(new FileSetupApprovals(configDir), () => this.autoWorktreeSetup())
    })

    this.storage.backupProjectsOnStartup()
    this.projectsStore = new RevisionStore<ProjectsData>({
      initial: this.storage.loadProjects(),
      normalize: (data) => this.storage.normalizeProjects(data),
      persist: (data) => this.storage.saveProjects(data),
      broadcast: (envelope) => this.clients.broadcast('projects-updated', { source: LOCAL_SOURCE, ...envelope }),
      initialRevision: projects?.initialRevision
    })
    // Notes only gained a canonical copy in main when they gained a revision: before
    // that `notes-save` proxied straight to disk, which is why note changes never
    // reached the other windows at all.
    this.notesStore = new RevisionStore<NotesRecord>({
      initial: this.notesStorage.load(),
      persist: (data) => this.notesStorage.save(data),
      broadcast: (envelope) => this.clients.broadcast('notes-updated', envelope)
    })
    const gitRunner = this.gitRunner
    this.taskWorktrees = new TaskWorktreeManager({
      projects: {
        peek: () => this.projectsStore.peek(),
        commit: (data) => { this.commitProjects(data) },
        subscribe: (listener) => this.projectsStore.subscribe(() => listener())
      },
      git: this.workspaceManager,
      onState: (taskId, state) => {
        this.clients.broadcast('task-worktree-state', taskId, state)
        for (const listener of this.taskWorktreeListeners) listener()
      },
      log: (message) => this.logDebug(message),
      recordSetupArtifacts: (worktreeRoot) => recordSetupArtifacts(gitRunner, worktreeRoot),
      // Made just below; only asked once something calls ensure.
      isLanding: (taskId) => this.taskLanding.isBusy(taskId),
      autoSetup: () => this.autoWorktreeSetup(),
      streamFolderBusy: (projectId, streamId) => this.streamFolderBusy(projectId, streamId)
    })
    this.taskLanding = new TaskLandingManager({
      projects: {
        peek: () => this.projectsStore.peek(),
        commit: (data) => { this.commitProjects(data) }
      },
      runner: gitRunner,
      git: this.workspaceManager,
      activity: this.activityRegistry,
      sendToAgent: (project, task, tab, text) => this.sendToAgentTab(project, task, tab, text),
      forgetWorktree: (taskId) => this.taskWorktrees.forget(taskId),
      stopTabs: (project, task) => this.stopTaskTabs(project, task),
      // Every close a landing finishes is archived here, whoever asked for it (a
      // window, a phone, the agent that fixed a conflict).
      archiveTask: async (projectId, taskId, closed, dir) => {
        const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
        const task = findTaskInProject(project, taskId)
        if (project && task) await this.archiveTaskFromMain(project, task, { task: closed, dir })
      },
      onState: (taskId, landing) => this.clients.broadcast('task-landing-state', taskId, landing),
      onResumed: (projectId, taskId, intent, result) => this.autopilot.landingResumed(projectId, taskId, intent, result),
      setAsideDir: path.join(configDir, 'set-aside'),
      // A moving project's worktrees stay as they were packed (windows, phones and agents alike).
      refusal: (projectId) => this.moves.frozenReason(projectId),
      log: (message) => this.logDebug(message)
    })
    this.autopilot = new AutopilotRunner({
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      subscribeProjects: (listener) => this.projectsStore.subscribe(() => listener()),
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      activityOf: (tabId) => this.activityRegistry.getActivity(tabId),
      subscribe: (listener) => this.activityRegistry.subscribe(listener),
      runner: gitRunner,
      review: (agent, cwd, ask) => runAgentReview(agent, cwd, ask, {
        // Turned off since the review was chosen: it can't be asked.
        executable: (cli) => (this.reviewAgents().includes(cli) ? findAgentCli(agentCommandFor(cli, this.config), getShellEnv()) : null),
        env: () => getShellEnv(),
        wrap: (file, args) => conptySpawnArgv(file, args, { env: getShellEnv() }),
        diff: (dir, base) => wholeDiff(gitRunner, dir, base),
        log: (message) => this.logDebug(message)
      }),
      sendToAgent: (project, task, tab, text) => this.sendToAgentTab(project, task, tab, text),
      landing: this.taskLanding,
      archiveTask: (project, task) => this.archiveTaskFromMain(project, task),
      // A parent waiting for tasks it started lands after they finish: their message wakes it.
      waitingOnChildren: (taskId) => {
        for (const project of this.projectsStore.peek().projects) {
          const task = findTaskInProject(project, taskId)
          if (task) return waitingOnChildren(delegationTree([project]), task, (tabId) => this.activityRegistry.getStatus(tabId)) > 0
        }
        return false
      },
      loop: {
        ensureWorktree: async (projectId, taskId) => {
          const result = await this.taskWorktrees.ensureTaskWorktree(projectId, taskId)
          return result.status === 'failed' ? { ok: false, error: result.error } : { ok: true }
        },
        startJudge: (input) => this.startLoopJudge(input),
        closeJudge: (project, judge) => this.archiveTaskFromMain(project, judge),
        sendFirstPrompt: (projectId, taskId, tabId, prompt, mode) => this.sendFirstChatPrompt(projectId, taskId, tabId, prompt, mode),
        lastReply: async (project, task, tab) =>
          (await this.fullLastReply(tab, taskDirectory(project, task))) ?? this.activityRegistry.getActivity(tab.id)?.lastAnswer ?? null
      },
      log: (message) => this.logDebug(message)
    })
    this.taskTitles = new TaskTitles({
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      chatItems: (tabId) => this.chatManager.snapshot(tabId)?.state.items ?? null,
      transcript: readLocalTranscript,
      activityOf: (tabId) => this.activityRegistry.getActivity(tabId),
      redact: (text) => redactDeep(text, this.secretRequests.redactionList()),
      suggest: (current, conversation, agent) => suggestTaskTitles(current, conversation, this.taskNamerDeps(agent)),
      improve: (current, conversation, agent) => improveTaskTitle(current, conversation, this.taskNamerDeps(agent)),
      log: (message) => this.logDebug(message)
    })
    this.delegation = new DelegationDelivery({
      peek: () => this.projectsStore.peek(),
      archive: (projectId) => this.archiveStorage.load(projectId),
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      activityOf: (tabId) => this.activityRegistry.getActivity(tabId),
      subscribe: (listener) => {
        const stops = [this.activityRegistry.subscribe(() => listener()), this.projectsStore.subscribe(() => listener())]
        return () => { for (const stop of stops) stop() }
      },
      send: (project, task, tab, text) => this.sendToAgentTab(project, task, tab, text),
      lastReply: (tab, dir) => this.fullLastReply(tab, dir),
      isLanding: (taskId) => this.taskLanding.isBusy(taskId),
      log: (message) => this.logDebug(message)
    })
    this.promptQueue = new PromptQueueRunner({
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      subscribeProjects: (listener) => this.projectsStore.subscribe(() => listener()),
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      subscribe: (listener) => this.activityRegistry.subscribe(listener),
      blocker: (project) => this.chatTaskBlocker(project),
      ensureWorktree: async (projectId, taskId) => {
        const result = await this.taskWorktrees.ensureTaskWorktree(projectId, taskId)
        return result.status === 'failed' ? { ok: false, error: result.error } : { ok: true }
      },
      nameTask: (projectId, taskId, prompt) => { this.nameTaskInBackground(projectId, taskId, prompt) },
      sendFirstPrompt: (projectId, taskId, tabId, prompt) => this.sendFirstChatPrompt(projectId, taskId, tabId, prompt),
      log: (message) => this.logDebug(message)
    })
    this.queuedTasks = new QueuedTaskRunner({
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      archive: (projectId) => this.archiveStorage.load(projectId),
      subscribeProjects: (listener) => this.projectsStore.subscribe(() => listener()),
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      subscribe: (listener) => this.activityRegistry.subscribe(listener),
      blocker: (project) => this.chatTaskBlocker(project),
      paused: (projectId) => this.moves.freezes.isFrozen(projectId),
      ensureWorktree: async (projectId, taskId) => {
        const result = await this.taskWorktrees.ensureTaskWorktree(projectId, taskId)
        return result.status === 'failed' ? { ok: false, error: result.error } : { ok: true }
      },
      recutIfStale: (projectId, taskId, commits) => this.taskWorktrees.recutIfStale(projectId, taskId, commits),
      sendFirstPrompt: (projectId, taskId, tabId, prompt, mode, model) => this.sendFirstChatPrompt(projectId, taskId, tabId, prompt, mode, model),
      log: (message) => this.logDebug(message)
    })
    this.schedules = new ScheduleRunner({
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      subscribe: (listener) => {
        const stops = [this.activityRegistry.subscribe(() => listener()), this.projectsStore.subscribe(() => listener())]
        return () => { for (const stop of stops) stop() }
      },
      taskState: (task) => liveTaskState(task, {
        statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
        activityOf: (tabId) => this.activityRegistry.getActivity(tabId)
      }, Date.now()).state,
      blocker: (project) => this.chatTaskBlocker(project),
      startRun: (project, schedule, now) => this.startScheduledRun(project, schedule, now),
      closeQuietRun: (project, task) => this.closeQuietRun(project, task),
      // A project moving away runs nothing; its due runs fire on the target.
      paused: (projectId) => this.moves.freezes.isFrozen(projectId),
      log: (message) => this.logDebug(message)
    })
    this.moves = new HostMoves({
      configDir,
      isServer: this.isServer,
      moveHost: () => ({ homeDir: os.homedir(), env: getShellEnv() }),
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      archive: (projectId) => this.archiveStorage.load(projectId),
      notes: (projectId) => this.notesStore.peek()[projectId],
      forgetNotes: (projectId) => {
        const notes = this.notesStore.peek()
        if (!(projectId in notes)) return
        const { [projectId]: _gone, ...rest } = notes
        this.notesStore.commit(rest)
      },
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      subscribeStatus: (listener) => this.activityRegistry.subscribe(() => listener()),
      liveTabs: (tabIds) => this.liveTabs(tabIds),
      stopTabs: async (project) => {
        for (const stream of project.streams) {
          for (const task of stream.tasks) await this.stopTaskTabs(project, task)
        }
      },
      endTabs: (project) => this.endProjectTabs(project),
      agentClis: () => detectAgentClis({ env: getShellEnv(), config: this.config }),
      progress: (event) => {
        this.clients.broadcast(MOVE_PROGRESS_EVENT, event)
        for (const listener of [...this.moveProgressListeners]) listener(event)
      },
      secrets: {
        exportProject: (projectId) => this.projectSecrets.exportProject(projectId),
        names: (projectId) => this.projectSecrets.list(projectId).map(s => s.name),
        targets: (projectId) => Object.fromEntries(this.projectSecrets.list(projectId).flatMap(s => s.target ? [[s.name, s.target]] : [])),
        importMoved: (projectId, list) => {
          const result = this.projectSecrets.importMoved(projectId, list)
          for (const secret of list) for (const { name, value } of secretRedactions(secret)) this.secretRequests.remember(name, value)
          this.taskSecrets.changed(projectId)
          return result
        },
        remove: (projectId, names) => {
          for (const name of names) this.projectSecrets.delete(projectId, name)
          this.taskSecrets.changed(projectId)
        },
        deleteProject: (projectId) => {
          this.projectSecrets.deleteProject(projectId)
          this.taskSecrets.changed(projectId)
        },
        kemPublicKey: () => moveKemKey(identity.get().ed25519.priv).publicKey,
        open: (sealed) => openMoveBox(sealed, identity.get().x25519.priv, identity.get().ed25519.priv)
      },
      log: (message) => this.logDebug(message)
    })
    this.forgetArchivesOfVanishedProjects()
    this.forgetSecretsOfVanishedTasks()
    this.config = this.storage.loadConfig()
    this.scheduleDonePrune(DONE_PRUNE_FIRST_MS)
    setPortableNodeDir(this.config.portableNodeDir)
    this.sleepBlocker = new SleepBlocker(
      env.powerSave,
      () => this.activityRegistry.getSnapshot(),
      () => this.config.keepAwakeWhileWorking !== false,
      (message) => this.logDebug(message)
    )
    this.activityRegistry.subscribe(() => this.sleepBlocker.update())
    this.activityRegistry.subscribe((tabId) => this.broadcastTabStatus(tabId))
    this.activityRegistry.subscribe((tabId) => this.finishedMarks.statusChanged(tabId))
    this.ptySessions = new PtySessions({
      ptyManager: this.ptyManager,
      scrollbackStorage: this.scrollbackStorage,
      activityRegistry: this.activityRegistry,
      sshManager: () => this.sshManager,
      hookInjector: () => this.hookInjector,
      hookPort: () => this.hookServer.getPort(),
      hookToken: () => this.hookServer.getToken(),
      getConfig: () => this.config,
      broadcastAgentActivity: (tabId) => this.broadcastAgentActivity(tabId),
      sendToClient: (clientId, channel, ...args) => this.clients.send(clientId, channel, ...args),
      log: (message) => this.logDebug(message),
      piExtensionPath: () => env.resourcePath(PI_EXTENSION_RESOURCE),
      agentContext: (tabId) => this.agentContext(tabId),
      agentEnv: (tabId) => this.agentEnv(tabId),
      secretEnv: (tabId) => this.secretEnvNow(tabId),
      mcpEndpoint: (tabId) => this.mcpEndpoint(tabId),
      condaEnvForProject: (projectId) => this.condaEnvForLocalProject(projectId),
      onAgentReport: (tabId, endpoint, body) => this.handleHook(endpoint, tabId, body),
      onKill: (tabId) => this.shutdownNotebookKernel(tabId),
      onExit: (tabId, exitCode) => this.streamRuns.handleExit(tabId, exitCode),
      onInterruptKey: (tabId) => {
        this.keyInterrupts.pressed(tabId, this.activityRegistry.getStatus(tabId), () => {
          this.logDebug(`interruptKey tab=${tabId}`)
          this.handleHook('stopped', tabId, { hook_event_name: 'Stop' })
        })
      },
      terminalStatus: terminalStatus === 'host' ? this.hostTerminalStatus() : undefined
    })
    this.streamRuns = new StreamRuns({
      ptys: this.ptySessions,
      projects: () => this.projectsStore.peek(),
      localShell: () => resolveLocalTerminalSpawn(this.config).file,
      ensureSsh: (projectId, sshConfig) => this.ensureSshConnected(projectId, sshConfig),
      runEnv: (project, stream, task) => this.streamRunEnv(project, stream, task),
      onState: (projectId, streamId, commandId, state) => this.clients.broadcast('stream-run-state', projectId, streamId, commandId, state),
      log: (message) => this.logDebug(message)
    })
  }

  /** The terminal status heuristics run here, feeding the activity registry like a window's reports. */
  private hostTerminalStatus(): { output: (tabId: string, data: string) => void; forget: (tabId: string) => void } {
    const tracker = new TerminalStatusTracker({
      getStatus: (tabId) => this.activityRegistry.getStatus(tabId),
      report: (tabId, status) => this.activityRegistry.reported(tabId, status)
    })
    return {
      output: (tabId, data) => tracker.output(tabId, data),
      forget: (tabId) => tracker.forget(tabId)
    }
  }

  /**
   * The one write path for canonical projects state from inside main (a phone's
   * and anything after it). Going through here is what bumps the revision and tells
   * the windows, so a main-side deletion cannot be resurrected by a stale renderer.
   */
  commitProjects(next: ProjectsData): ProjectsData {
    return this.projectsStore.commit(next).data
  }

  getProjectsData(): ProjectsData {
    return this.projectsStore.peek()
  }

  /** After every commit of this host's projects (a desktop's router re-indexes them). */
  onProjectsChanged(listener: (data: ProjectsData) => void): () => void {
    return this.projectsStore.subscribe(listener)
  }

  getConfig(): AppConfig {
    return this.config
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true

    await this.hookServer.start()
    this.logDebug(`start hookPort=${this.hookServer.getPort()}`)
    this.hookInjector = new HookInjector(this.hookServer.getPort(), this.hookServer.getToken())
    this.sshManager = new SshConnectionManager(path.join(this.env.configDir, 'ssh'), this.hookServer.getPort())
    this.notebookKernels.onEvent((tabId, event) => {
      this.clients.broadcast('notebook-kernel-event', tabId, event)
    })
    this.chatManager = this.createChatManager()
    this.chatManager.watch((tabId, event) => { if (event.t === 'sent') this.finishedMarks.sent(tabId) })
    this.chatManager.watch((tabId, event, state) => this.planLimits.observe(tabId, event, state))
    this.chatManager.watch((tabId, event, state) => this.claudeModels.observe(tabId, event, state))
    this.claudeModels.subscribe(() => this.clients.broadcast('claude-models-changed', this.claudeModels.list()))
    this.chatManager.watch((tabId, event, state) => this.geminiModels.observe(tabId, event, state))
    this.geminiModels.subscribe(() => this.clients.broadcast('gemini-models-changed', this.geminiModels.list()))
    this.chatManager.watch((tabId, event, state) => this.vibeModels.observe(tabId, event, state))
    this.vibeModels.subscribe(() => this.clients.broadcast('vibe-models-changed', this.vibeModels.list()))
    this.chatManager.watch((tabId, event, state) => this.codexModels.observe(tabId, event, state))
    this.codexModels.subscribe(() => this.clients.broadcast('codex-models-changed', this.codexModelOptions()))
    this.planLimits.subscribe(() => {
      // A server's Claude logins first (all an older desktop reads), its ChatGPT ones second.
      if (this.isServer) this.clients.broadcast(SERVER_PLAN_LIMITS_CHANNEL, this.planLimits.own('claude'), this.planLimits.own('codex'))
      else this.clients.broadcast('plan-limits-changed', this.planLimits.accounts())
    })
    this.codexLimits.start()
    this.claudeLimits.start()
    this.claudeModelsRefresher.start()
    this.agyLimits.setEnabled(!this.isServer && this.config.enableGemini)
    this.vibeLimits.setEnabled(!this.isServer && this.config.enableVibe)
    this.mobileService = this.createMobileService()
    this.registerEventForwarders()
    void this.taskLanding.reconcile()
    this.promptQueue.start()
    this.queuedTasks.start()
    this.schedules.start()
    this.moves.resumeInterrupted()
    this.taskUsage.start()
    this.autopilot.start()
    this.delegation.start()
    this.missingFolders.start()
    this.taskDiffs.start()
    this.missingFoldersUnsub = this.projectsStore.subscribe(() => { void this.missingFolders.refresh() })
    this.streamRunsUnsub = this.projectsStore.subscribe(() => this.streamRuns.reconcile())
    this.streamPrs.start()
    this.streamPrsUnsub = this.watchTurnsForPrs()
    this.mobileService.start()
    void this.externalMcp?.start()
    this.startTaskSecrets()
  }

  private createMobileService(): MobileService {
    const mobileDir = path.join(this.env.configDir, 'mobile')
    const log = (message: string) => this.logDebug(message)
    // Loaded on first use (Mobile on, or a pairing started), never at startup:
    // safeStorage can raise a Keychain prompt on macOS.
    const identity = this.identity
    const hostName = () => this.phones?.name() || os.hostname().replace(/\.local$/, '')
    const desktopName = () => this.mobileConfig().desktopName?.trim() || hostName()
    // The emitter and the service need each other: it sends through the service, and
    // the bridge (inside the service's deps) tells it which turns a phone started.
    let service: MobileService | null = null
    let bridge: ChatBridge | null = null
    const push = new PushEmitter({
      chats: this.chatManager,
      projects: { peek: () => this.projectsStore.peek() },
      targets: () => service?.pushTargets() ?? [],
      openTab: (phoneId) => bridge?.openTab(phoneId) ?? null,
      send: (phoneId, data) => service?.sendPush(phoneId, data) ?? Promise.resolve('not-sent'),
      desktopId: () => identity.peekId(),
      now: () => Date.now(),
      log
    })
    bridge = new ChatBridge({
      chats: this.chatManager,
      projects: { peek: () => this.projectsStore.peek() },
      timers: {
        now: () => Date.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
      },
      log,
      onPhoneSend: (phoneId, tabId) => push.phoneSent(phoneId, tabId),
      onInterrupt: (tabId) => this.autopilot.interrupted(tabId),
      startRefusal: (tabId, always) => this.moves.tabStartRefusal(tabId, always),
      worktrees: { ensure: (projectId, taskId) => this.taskWorktrees.ensureTaskWorktree(projectId, taskId) },
      artifacts: this.artifacts,
      images: this.env.images,
      // The same folder check as the chat tab's /permissions IPC.
      permissions: {
        read: async (cwd) => readPermissionSettings(await this.resolveAllowedDirectory(cwd)),
        update: async (cwd, kind, behavior, rule, action) =>
          updatePermissionRule(await this.resolveAllowedDirectory(cwd), kind, behavior, rule, action)
      },
      // The same folder check as the chat tab's /plugins IPC.
      plugins: {
        list: async (cwd) => this.chatManager.listPlugins(await this.resolveAllowedDirectory(cwd)),
        change: async (cwd, action, id, scope) => this.chatManager.changePlugin(await this.resolveAllowedDirectory(cwd), action, id, scope)
      }
    })
    push.start()
    service = new MobileService({
      getConfig: () => this.mobileConfig(),
      saveConfig: (mobile) => this.applyConfig({ mobile }),
      projects: {
        peek: () => this.projectsStore.peek(),
        subscribe: (listener) => this.projectsStore.subscribe(() => listener())
      },
      activity: this.activityRegistry,
      pairings: new PairingsStore(mobileDir, log),
      getDesktopId: () => identity.peekId(),
      defaultDesktopName: hostName,
      createTransport: () => this.relay.mobileTransport(),
      channels: createNoiseChannelFactory({
        staticKey: () => identity.get().x25519,
        signingSeed: () => identity.get().ed25519.priv,
        // A phone shows a server as one (SPEC.md §4.3).
        app: `${this.isServer ? SERVER_APP_NAME : 'devtool'}/${this.env.appVersion}`,
        desktopName,
        features: () => [TASK_NEW_FEATURE, CHAT_SETTINGS_FEATURE, CHAT_FAST_FEATURE, TASK_CLOSE_FEATURE, TASK_CLOSE_CHOICE_FEATURE, TAB_CLOSE_FEATURE, CHAT_ARTIFACT_OP, CHAT_IMAGE_FEATURE, CHAT_IMAGE_USER_FEATURE, PIN_FEATURE, FOLDERS_FEATURE, TASK_TITLES_FEATURE, TASK_TRIAGE_FEATURE, STREAM_NEW_FEATURE, PROJECT_NEW_FEATURE, BRANCHES_LIST_FEATURE, CHAT_COMMANDS_FEATURE, TASK_LAND_FEATURE, SEND_IMAGES_FEATURE, TASK_BUSY_FEATURE, TASK_FOLDER_FEATURE, TASK_AGENT_FEATURE, TASK_MODEL_FEATURE, QUEUE_FEATURE, CHAT_BASH_FEATURE, CHAT_QUEUE_FEATURE, CHAT_SEARCH_FEATURE, STREAM_RUN_FEATURE, STREAM_RUN_TASK_FEATURE, STREAM_RUN_COMMANDS_FEATURE, STREAM_PUSH_FEATURE, STREAM_COMMANDS_FEATURE, CHAT_TASKS_FEATURE, TOKENS_USAGE_FEATURE, SCHEDULES_FEATURE, TASK_CHILDREN_FEATURE, TASK_DRAFT_FEATURE, TASK_WORKTREE_FEATURE, CHAT_FORK_FEATURE, CHAT_PLUGINS_FEATURE, CHAT_PLUGINS_CODEX_FEATURE, CHAT_CODEX_PERMISSIONS_FEATURE, PROJECT_MOVE_FEATURE, PROJECT_SECRETS_FEATURE, SECRET_ANSWER_FEATURE],
        log
      }),
      createInvite: (options) => createInvite(identity.get(), options),
      // A server's own state is not a desktop's Settings › Mobile: its desktops show it under Servers.
      broadcastState: (state) => this.clients.broadcast(this.isServer ? SERVER_MOBILE_STATE_CHANNEL : 'mobile-state-changed', state),
      log,
      chat: bridge,
      newTask: async (phoneId, { projectId, streamId, prompt, agent = 'claude', mode, model, images, start, streamFolder }) => {
        // A server has no Claude switch: its desktops' settings are theirs.
        if (agent === 'claude' && !this.isServer && !this.config.enableClaude) {
          return { ok: false, code: AppErrorCode.Unsupported, message: 'Claude is turned off on this desktop' }
        }
        if (agent !== 'claude' && !this.mobileAgents().some(a => a.agent === agent)) {
          return { ok: false, code: AppErrorCode.Unsupported, message: `${CHAT_TAB_LABEL[chatTabTypeFor(agent)]} is turned off on this desktop` }
        }
        // As chat.settings checks it: a list the phone had before the models changed.
        const models = model ? viewModels(this.agentModels(agent)) : []
        if (models.length > 0 && !models.some(m => m.value === model)) {
          return { ok: false, code: AppErrorCode.BadRequest, message: `This desktop no longer offers the model ${model}` }
        }
        if (this.missingFolders.peek().has(projectId)) {
          return { ok: false, code: AppErrorCode.Unsupported, message: 'This project\'s folder is gone. Point it at its new place in DevTool\'s Project settings.' }
        }
        const moving = this.moves.frozenReason(projectId)
        if (moving) return { ok: false, code: AppErrorCode.Unsupported, message: moving }
        const added = addTaskWithChat(this.projectsStore.peek(), projectId, prompt, streamId, undefined, undefined, { start, mode, model, streamFolder, agent })
        if (!added.ok) return added
        this.commitProjects(added.data)
        this.nameTaskInBackground(projectId, added.taskId, prompt)
        // Queued: it waits, snoozed, and the queue runner sends the prompt (and
        // makes its worktree, if any) once no other agent works in its folder.
        if (start === 'queue') return { ok: true, taskId: added.taskId, tabId: added.tabId }
        const started = { ok: true as const, taskId: added.taskId, tabId: added.tabId }
        return answerWithin(async (answered) => {
          // In a worktree stream the chat starts in the task's own worktree. Setup
          // commands awaiting approval don't hold it up: that question is the desktop's.
          const worktree = await this.taskWorktrees.ensureTaskWorktree(projectId, added.taskId)
          if (worktree.status === 'failed') {
            const data = this.projectsStore.peek()
            // Nothing ran in it yet. A phone still waiting gets the error, so the
            // task goes again; one already told it started finds the prompt as a draft.
            this.commitProjects(answered()
              ? taskBackToDraft(data, projectId, added.taskId, { prompt, ...(mode ? { mode } : {}), ...(model ? { model } : {}), at: Date.now() })
              : { ...data, projects: data.projects.map(p => (p.id === projectId ? removeTaskFromProject(p, added.taskId) : p)) })
            log(`task.new worktree task=${added.taskId} late=${answered()} error=${worktree.error}`)
            return { ok: false, code: AppErrorCode.Internal, message: `Couldn't create the task's worktree: ${worktree.error}` }
          }
          // The task exists from here on, so a failed start is logged rather than
          // reported: the phone opens the chat either way and sees its state there,
          // where a retry of task.new would only make a second task.
          try {
            // Another agent starts as the desktop's prompt boxes last started it (Codex's model, effort and Fast too).
            if (agent !== 'claude') await this.applyChatStartSettings(projectId, added.taskId, added.tabId, mode, model)
            const claude = agent === 'claude'
            await bridge.startTask(phoneId, added.tabId, prompt, claude ? mode : undefined, images, claude ? model : undefined)
          } catch (err) {
            log(`task.new start tab=${added.tabId} error=${err instanceof Error ? err.message : String(err)}`)
          }
          return started
        }, () => started)
      },
      closeTask: (params, phone) => closeTask({
        peek: () => this.projectsStore.peek(),
        dirtyTabIds: () => this.getDirtyTabIds(),
        statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
        removeTask: (project, task) => this.archiveTaskFromMain(project, task),
        // A task with its own worktree lands, as the sidebar's Close does.
        landing: this.taskLanding,
        stopTabs: (project, task) => this.stopTaskTabs(project, task),
        closeChildren: (projectId, taskId, action) => this.closeChildTasks(projectId, taskId, action)
      }, params, phone),
      landTask: (params) => landTask({ peek: () => this.projectsStore.peek(), landing: this.taskLanding }, params),
      startDraft: async ({ taskId, prompt }) => {
        const project = this.projectsStore.peek().projects.find(p => isVisibleOnMobile(p) && findTaskInProject(p, taskId)?.draft)
        if (!project) return { ok: false, code: AppErrorCode.NotFound, message: 'No such draft.' }
        // A start that fails after the answer leaves the draft as it was, with the reason in `worktree` (§8.37).
        const started = await answerWithin(() => this.startDraftTask(project.id, taskId, prompt), () => ({ ok: true as const }))
        return started.ok ? { ok: true } : { ok: false, code: AppErrorCode.Internal, message: started.error }
      },
      forkChat: async ({ tabId, itemId }) => {
        const owner = this.projectsStore.peek().projects.flatMap(p => p.streams.flatMap(st => st.tasks.map(t => ({ p, t }))))
          .find(({ t }) => taskTabs(t).some(tab => tab.id === tabId))
        if (!owner) return { ok: false, code: AppErrorCode.NotFound, message: 'No such chat.' }
        const item = this.chatManager.snapshot(tabId)?.state.items.find(i => i.id === itemId)
        if (!item || item.kind !== 'text' || !item.uuid) return { ok: false, code: AppErrorCode.NotFound, message: 'That message can\'t be forked from.' }
        const forked = await this.forkTask(owner.p.id, owner.t.id, tabId, item.uuid)
        if (!forked.ok) return { ok: false, code: AppErrorCode.Internal, message: forked.error }
        return { ok: true, result: { taskId: forked.taskId, name: forked.name, ...(forked.sharesFolder ? { sharesFolder: true as const } : {}) } }
      },
      closeTab: async (tabId) => {
        const found = findClosableTab(this.projectsStore.peek(), tabId)
        if (!found) return { ok: false, code: AppErrorCode.NotFound, message: 'No such tab. A task\'s own agent or terminal closes with the task.' }
        await this.removeTabFromMain(found.project, found.task, found.tab)
        return { ok: true }
      },
      setPin: (params) => {
        const outcome = setPinInData(this.projectsStore.peek(), params)
        if (!outcome.ok) return outcome
        if (outcome.changed) this.commitProjects(outcome.data)
        return { ok: true }
      },
      folders: {
        list: () => mobileFolders(this.projectsStore.peek(), this.foreignProjects()),
        update: (params) => {
          const outcome = updateFoldersInData(this.projectsStore.peek(), params, this.foreignProjects(), randomUUID())
          if (!outcome.ok) return outcome
          if (outcome.changed) this.commitProjects(outcome.data)
          return { ok: true, result: outcome.folderId !== undefined ? { folderId: outcome.folderId } : {} }
        }
      },
      taskTitles: {
        choices: (params) => mobileTaskTitles({
          peek: () => this.projectsStore.peek(),
          claudeOff: () => !this.isServer && !this.config.enableClaude,
          choices: (projectId, taskId) => this.taskTitles.choices(projectId, taskId)
        }, params),
        rename: (params) => {
          const outcome = renameTaskInData(this.projectsStore.peek(), params)
          if (!outcome.ok) return outcome
          if (outcome.changed) this.commitProjects(outcome.data)
          return { ok: true }
        }
      },
      triageTask: (params) => {
        const outcome = triageTaskInData(this.projectsStore.peek(), params, Date.now())
        if (!outcome.ok) return outcome
        if (outcome.changed) this.commitProjects(outcome.data)
        return { ok: true }
      },
      updateQueue: (params) => {
        const outcome = updateQueueInData(this.projectsStore.peek(), params)
        if (!outcome.ok) return outcome
        if (outcome.changed) this.commitProjects(outcome.data)
        return outcome.itemId !== undefined ? { ok: true, itemId: outcome.itemId } : { ok: true }
      },
      runQueued: async (params) => {
        const checked = queuedPromptForRun(this.projectsStore.peek(), params)
        if (!checked.ok) return checked
        // The runner's refusals (Claude off, a start in flight, the worktree) are messages to show.
        const result = await this.promptQueue.run(params.projectId, params.itemId)
        return result.ok ? result : { ok: false, code: AppErrorCode.Internal, message: result.error }
      },
      updateSchedule: (params) => {
        const outcome = updateScheduleInData(this.projectsStore.peek(), params)
        if (!outcome.ok) return outcome
        this.commitProjects(outcome.data)
        return { ok: true, scheduleId: outcome.scheduleId }
      },
      runSchedule: async (params) => {
        const checked = scheduleForRun(this.projectsStore.peek(), params)
        if (!checked.ok) return checked
        const result = await this.runScheduleNow(params.projectId, params.scheduleId)
        return result.ok ? result : { ok: false, code: AppErrorCode.Internal, message: result.error }
      },
      missingFolders: this.missingFolders,
      projectMoves: {
        moving: () => new Set(this.moves.freezes.list().map(f => f.projectId)),
        list: () => this.mobileMoves.peek(),
        subscribe: (listener) => {
          const stops = [this.moves.freezes.onChange(listener), this.mobileMoves.subscribe(listener)]
          return () => { for (const stop of stops) stop() }
        }
      },
      taskDiffs: this.taskDiffs,
      taskWorktrees: {
        stateOf: (taskId) => this.taskWorktrees.stateOf(taskId),
        cancel: (taskId) => this.taskWorktrees.cancel(taskId),
        subscribe: (listener) => {
          this.taskWorktreeListeners.add(listener)
          return () => { this.taskWorktreeListeners.delete(listener) }
        }
      },
      planLimits: { peek: () => this.planLimits.accounts(), subscribe: (listener) => this.planLimits.subscribe(listener) },
      agents: { peek: () => this.mobileAgents(), subscribe: (listener) => {
        const stops = [this.onConfigChanged(() => listener()), ...[this.claudeModels, this.geminiModels, this.vibeModels, this.codexModels].map(models => models.subscribe(listener))]
        return () => { for (const stop of stops) stop() }
      } },
      newProject: async ({ name }) => {
        let directory: string
        try {
          directory = await createProjectDir(this.projectsDir(), name, this.gitRunner)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          if (!(err instanceof ProjectDirError) || err.kind === 'failed') return { ok: false, code: AppErrorCode.Internal, message }
          return { ok: false, code: err.kind === 'no-projects-dir' ? AppErrorCode.Unsupported : AppErrorCode.BadRequest, message }
        }
        const projectId = randomUUID()
        this.commitProjects(appendNewProject(this.projectsStore.peek(), projectId, name.trim(), directory, !!this.config.mainTaskWorktrees))
        return { ok: true, projectId }
      },
      newStream: (params) => createStream({
        ...this.streamGit(),
        peek: () => this.projectsStore.peek(),
        commit: (data) => this.commitProjects(data)
      }, params),
      tokensUsage: (params) => tokensUsage({
        peek: () => this.projectsStore.peek(),
        usage: (projectId) => this.projectTokenUsage(projectId)
      }, params),
      listBranches: (projectId) => listProjectBranches({
        ...this.streamGit(),
        peek: () => this.projectsStore.peek()
      }, projectId),
      // The same deps as the windows' project-secrets-* channels: values go in, never out.
      projectSecrets: mobileProjectSecrets(() => this.projectsStore.peek(), this.projectSecretsIpcDeps()),
      secretRequests: mobileSecretRequests(() => this.projectsStore.peek(), {
        list: () => this.secretRequests.list(),
        subscribe: (listener) => {
          this.secretRequestListeners.add(listener)
          return () => { this.secretRequestListeners.delete(listener) }
        },
        answer: (id, answer) => this.secretRequests.answer(id, answer)
      }),
      streamCommands: {
        get: (params) => streamCommandsInData(this.projectsStore.peek(), params),
        set: (params) => {
          const outcome = setStreamCommandsInData(this.projectsStore.peek(), params)
          if (!outcome.ok) return outcome
          if (outcome.changed) this.commitProjects(outcome.data)
          return { ok: true }
        },
        suggest: async ({ projectId, streamId }) => {
          const place = streamCommandsPlace(this.projectsStore.peek(), projectId, streamId)
          if (!place.ok) return place
          if (!this.isServer && !this.config.enableClaude) {
            return { ok: false, code: AppErrorCode.Unsupported, message: 'Claude is turned off on this desktop' }
          }
          if (isRemoteProject(place.project)) {
            return { ok: false, code: AppErrorCode.Unsupported, message: 'Suggest with Claude isn\'t available for SSH projects yet.' }
          }
          const current = savedRunCommands(place.project, place.stream).map(({ name, command }) => ({ name, command }))
          const outcome = await this.suggestRunCommands(projectId, streamId, current)
          return outcome.ok
            ? { ok: true, result: { commands: outcome.commands } }
            : { ok: false, code: AppErrorCode.Internal, message: outcome.error }
        }
      },
      streamPush: {
        status: async ({ projectId, streamId }) => {
          const project = this.mobilePushableProject(projectId, streamId)
          if (typeof project === 'object') return project
          const status = await streamPushStatus({ projects: this.projectsStore, runner: this.gitRunner }, projectId, streamId)
          if (!status) return { ok: false, code: AppErrorCode.Unsupported, message: 'This stream\'s folder is not on a git branch' }
          return {
            ok: true,
            result: {
              branch: status.branch,
              ...(status.remote ? { remote: status.remote } : {}),
              ...(status.upstream ? { upstream: status.upstream } : {}),
              ahead: status.ahead,
              behind: status.behind
            }
          }
        },
        push: async ({ projectId, streamId }) => {
          const project = this.mobilePushableProject(projectId, streamId)
          if (typeof project === 'object') return project
          const result = await this.pushStream(projectId, streamId)
          return {
            ok: true,
            result: {
              status: result.status,
              message: streamPushMessage(result),
              ...(result.status === 'pushed' || result.status === 'nothing' ? { upstream: result.upstream } : {}),
              ...(result.status === 'pushed' ? { commits: result.commits } : {})
            }
          }
        }
      },
      streamRuns: {
        states: (streamId) => this.streamRuns.statesOfStream(streamId),
        subscribe: (listener) => this.streamRuns.subscribe(listener),
        control: async ({ projectId, streamId, action, commandId, taskId }) => {
          if (!this.mobileStreamExists(projectId, streamId)) return { ok: false, code: AppErrorCode.NotFound, message: 'No such stream' }
          if (taskId && !this.mobileStreamHasTask(projectId, streamId, taskId)) return { ok: false, code: AppErrorCode.NotFound, message: 'No such task' }
          // A moving project runs nothing new; a run can still be stopped (§8.30).
          const moving = action === 'stop' ? null : this.moves.frozenReason(projectId)
          if (moving) return { ok: false, code: AppErrorCode.Unsupported, message: moving }
          const id = commandId ?? this.mobileRunCommandId(projectId, streamId)
          // A command that was removed while it ran can still be stopped.
          if (!id || (action !== 'stop' && !this.mobileStreamHasCommand(projectId, streamId, id))) {
            return { ok: false, code: AppErrorCode.NotFound, message: 'No such command' }
          }
          const outcome = await this.streamRuns.control(projectId, streamId, id, action, taskId)
          return outcome.ok ? outcome : { ok: false, code: AppErrorCode.Internal, message: outcome.error }
        },
        logs: ({ projectId, streamId, commandId }) => {
          if (!this.mobileStreamExists(projectId, streamId)) return { ok: false, code: AppErrorCode.NotFound, message: 'No such stream' }
          const id = commandId ?? this.mobileRunCommandId(projectId, streamId)
          const text = id ? plainRunLog(this.streamRuns.logs(streamId, id)) : ''
          return text.length > ChatLimits.runLogs
            ? { ok: true, result: { text: text.slice(-ChatLimits.runLogs), truncated: true } }
            : { ok: true, result: { text } }
        }
      }
    })
    return service
  }

  /** The Mobile setting; a server's phones take the relay and name from its own settings. */
  /** A stream the phone may see: open, in a project that isn't hidden from it. */
  private mobileStreamExists(projectId: string, streamId: string): boolean {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    return !!project && isVisibleOnMobile(project) && project.streams.some(s => s.id === streamId)
  }

  /** `stream.push` and `.status`: an error to answer, or true when the stream can be pushed from here. */
  private mobilePushableProject(projectId: string, streamId: string): true | { ok: false; code: string; message: string } {
    if (!this.mobileStreamExists(projectId, streamId)) return { ok: false, code: AppErrorCode.NotFound, message: 'No such stream' }
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    if (!project || isShellCommandProject(project) || project.ssh) {
      return { ok: false, code: AppErrorCode.Unsupported, message: 'Pushing isn\'t available for this project' }
    }
    return true
  }

  /** The command a `stream.run` or `stream.logs` without `commandId` means: the stream's first, else its first run's. */
  private mobileRunCommandId(projectId: string, streamId: string): string | undefined {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    const stream = project?.streams.find(s => s.id === streamId)
    const first = project ? streamRunCommands(project, stream)[0] : undefined
    return first?.id ?? this.streamRuns.statesOfStream(streamId)[0]?.commandId
  }

  private mobileStreamHasCommand(projectId: string, streamId: string, commandId: string): boolean {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    return !!project && !!findStreamRunCommand(project, project.streams.find(s => s.id === streamId), commandId)
  }

  private mobileStreamHasTask(projectId: string, streamId: string, taskId: string): boolean {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    return !!project?.streams.find(s => s.id === streamId)?.tasks.some(t => t.id === taskId)
  }

  private mobileConfig(): MobileConfig {
    const config = normalizeMobileConfig(this.config.mobile)
    if (!this.phones) return config
    const name = this.phones.name()
    return { ...config, relayUrl: normalizeRelayUrl(this.phones.relayUrl()), ...(name ? { desktopName: name } : {}) }
  }

  /** This host's phones: pairing, Accept and Reject, the paired list (a server's CLI and its desktops drive it). */
  get mobile(): MobileService {
    return this.mobileService
  }

  /**
   * Unpairs every phone (a server deleting its data takes its identity with it,
   * so the relay's pairs would be useless). Answers how many there were.
   */
  revokeAllPhones(): number {
    const phones = this.mobileService.getState().devices
    for (const phone of phones) {
      try {
        this.mobileService.revoke(phone.id)
      } catch (err) {
        this.logDebug(`revokeAllPhones phone=${phone.id} error=${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return phones.length
  }

  /**
   * A client went away (a window closed). Its unsaved buffers went with it;
   * leaving them behind would block a phone's close of their tasks forever.
   */
  detachClient(clientId: string): void {
    this.dirtyTabsByClient.delete(clientId)
    for (const [tabId, reporter] of this.statusReporters) {
      if (reporter !== clientId) continue
      this.statusReporters.delete(tabId)
      this.activityRegistry.unreported(tabId)
    }
    this.chatManager.detachClient(clientId)
    this.ptySessions.detachClient(clientId)
  }

  private getDirtyTabIds(): string[] {
    const ids = new Set<string>()
    for (const tabIds of this.dirtyTabsByClient.values()) {
      for (const tabId of tabIds) ids.add(tabId)
    }
    return [...ids]
  }

  /**
   * Archive a task on main's own behalf (a phone's `task.close`), doing here every
   * piece of teardown a window does when it closes one — the PTYs (which outlive a
   * hidden tab), the hook injections and the activity entries. The scrollback
   * stays, for Reopen. A renderer only tears down tabs it has mounted, so nothing
   * here may be left to the broadcast; the broadcast covers only what is
   * renderer-local (xterm instances, per-window status entries, view state).
   * A landing's close passes `closed`: the task as it left its worktree, and
   * the directory its sessions ran in.
   */
  private async archiveTaskFromMain(project: Project, task: Task, closed?: { task: Task; dir: string }): Promise<void> {
    const found = archivedTaskEntry(project, task.id, Date.now())
    const entry = found && closed ? { ...found, task: closed.task, dir: closed.dir } : found
    const tabIds = await tearDownTaskTabs(project, task, { ...this.teardownTargets(), deleteScrollback: () => {} })

    // Sent before the state commit, and on the same ordered channel: a window that
    // learns the task is gone first unmounts its tabs, and the components that own
    // the xterm instances and status entries would no longer be listening.
    this.clients.broadcast('tasks-removed', { projectId: project.id, taskId: task.id, tabIds })

    // The file first, then the data: a crash in between leaves the task in both
    // (the archive view hides it), never in neither.
    const data = this.projectsStore.peek()
    const next = archiveTasksInData(data, project.id, [task.id])
    const retired = !next.projects.some(candidate => candidate.id === project.id)
    if (entry && !retired) {
      this.archiveStorage.update(project.id, archive => withArchivedTasks(archive, [entry]))
      this.clients.broadcast('archive-changed', project.id)
    }
    this.commitProjects(next)

    this.onTaskArchived(task.id)
  }

  /**
   * A project that leaves the data (deleted, or a spent hidden one swept away)
   * takes its archive with it, and the scrollback of the archived tabs: its Done
   * rows are unreachable from then on.
   */
  private forgetArchivesOfVanishedProjects(): void {
    let before = this.projectsStore.peek().projects
    this.projectsStore.subscribe((data) => {
      const gone = vanishedProjectIds(before, data.projects)
      before = data.projects
      for (const projectId of gone) {
        try {
          for (const tabId of archivedTabIds(this.archiveStorage.load(projectId))) this.scrollbackStorage.delete(tabId)
          this.archiveStorage.delete(projectId)
        } catch (err) {
          this.logDebug(`archiveForget projectId=${projectId} error=${err instanceof Error ? err.message : String(err)}`)
        }
        try {
          // Its secrets go with it, unless it moved to another host: they work
          // again if it comes back (moves carry them sealed from step 4 on).
          if (!this.moves.freezes.isFrozen(projectId)) this.projectSecrets.deleteProject(projectId)
        } catch (err) {
          this.logDebug(`secretsForget projectId=${projectId} error=${err instanceof Error ? err.message : String(err)}`)
        }
      }
    })
  }

  private scheduleDonePrune(delay: number): void {
    if (this.donePruneTimer) clearTimeout(this.donePruneTimer)
    this.donePruneTimer = setTimeout(() => {
      this.pruneDoneTasks()
      this.scheduleDonePrune(DONE_PRUNE_EVERY_MS)
    }, delay)
    this.donePruneTimer.unref?.()
  }

  /**
   * Settings → Keep done tasks: delete for good the archived tasks and streams
   * closed longer ago than that, with their scrollback, and bring the `Done (N)`
   * counts in line. The agents' own session files are not touched.
   */
  private pruneDoneTasks(): void {
    const cutoff = doneRetentionCutoff(this.config.doneRetentionDays, Date.now())
    if (cutoff === null) return
    const pruned: { projectId: string; archive: ProjectArchive }[] = []
    for (const project of this.projectsStore.peek().projects) {
      try {
        const before = this.archiveStorage.load(project.id)
        const after = pruneArchive(before, cutoff)
        if (after === before) continue
        this.archiveStorage.update(project.id, archive => pruneArchive(archive, cutoff))
        const kept = new Set(archivedTabIds(after))
        for (const tabId of archivedTabIds(before)) if (!kept.has(tabId)) this.scrollbackStorage.delete(tabId)
        pruned.push({ projectId: project.id, archive: after })
        this.clients.broadcast('archive-changed', project.id)
      } catch (err) {
        this.logDebug(`donePrune projectId=${project.id} error=${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (pruned.length === 0) return
    const data = this.projectsStore.peek()
    const next = pruned.reduce((acc, { projectId, archive }) => syncArchiveCounts(acc, projectId, archive), data)
    if (next !== data) this.commitProjects(next)
    this.logDebug(`donePrune projects=${pruned.length} olderThanDays=${this.config.doneRetentionDays}`)
  }

  /**
   * Push a stream's branch (`stream-push.ts`), for the stream menu and the
   * phone. Windows hear `stream-pushed` so their unpushed counts refresh.
   */
  async pushStream(projectId: string, streamId: string): Promise<StreamPushResult> {
    const result = await pushStream({
      projects: this.projectsStore,
      runner: this.gitRunner,
      log: (message) => this.logDebug(message)
    }, projectId, streamId)
    this.clients.broadcast('stream-pushed', projectId, streamId)
    if (result.status === 'pushed') this.streamPrs.pushed(projectId)
    return result
  }

  /** Fetch the project's remotes (`fetchProjectRemotes`); a fetch that ran refreshes the windows' unpushed counts like a push. */
  private async fetchRemotes(projectId: string, force: boolean): Promise<ProjectFetchResult> {
    const { ran, ...result } = await fetchProjectRemotes({
      projects: this.projectsStore,
      runner: this.gitRunner,
      log: (message) => this.logDebug(message)
    }, projectId, force)
    if (ran && !result.error) {
      for (const stream of this.projectsStore.peek().projects.find(p => p.id === projectId)?.streams ?? []) {
        this.clients.broadcast('stream-pushed', projectId, stream.id)
      }
    }
    return result
  }

  /** An agent that just ended its turn may have pushed or opened a PR: its project's are looked up again. */
  private watchTurnsForPrs(): () => void {
    const working = new Set<string>()
    return this.activityRegistry.subscribe((tabId) => {
      if (this.activityRegistry.getStatus(tabId) === 'working') working.add(tabId)
      else if (working.delete(tabId)) {
        const project = this.projectsStore.peek().projects.find(candidate =>
          projectTasks(candidate).some(task => taskTabs(task).some(tab => tab.id === tabId && isAgentTabType(tab.type))))
        if (project) this.streamPrs.turnEnded(project.id)
      }
    })
  }

  /**
   * End a task's processes before its worktree is removed (a landing's close):
   * the teardown archiving does, keeping the scrollback. Windows can't delete a
   * folder a process still runs in, so there they get a moment to exit.
   */
  private async stopTaskTabs(project: Project, task: Task): Promise<void> {
    const tabIds = await tearDownTaskTabs(project, task, { ...this.teardownTargets(), deleteScrollback: () => {} })
    if (process.platform === 'win32' && tabIds.length > 0) await new Promise(resolve => setTimeout(resolve, 500))
  }

  /** A project's archive on this host (Move to a DevTool server copies it to the server's). */
  archiveOf(projectId: string): ProjectArchive {
    return this.archiveStorage.load(projectId)
  }

  /** A moved project's archive arriving here (before the project itself): added to whatever is there. */
  addArchive(projectId: string, archive: ProjectArchive): void {
    this.archiveStorage.update(projectId, (current) => {
      let next = current
      for (const entry of archive.streams) next = withArchivedStream(next, entry)
      return withArchivedTasks(next, archive.tasks)
    })
    this.clients.broadcast('archive-changed', projectId)
  }

  /** A moved project's archive that never got its project (the move rolled back). */
  forgetArchive(projectId: string): void {
    if (this.projectsStore.peek().projects.some(p => p.id === projectId)) return
    for (const tabId of archivedTabIds(this.archiveStorage.load(projectId))) this.scrollbackStorage.delete(tabId)
    this.archiveStorage.delete(projectId)
  }

  /** The project's notes here, or undefined. */
  notesOf(projectId: string): unknown {
    return this.notesStore.peek()[projectId]
  }

  /** A moved project's notes, kept only when this host has none of its own for it. */
  adoptNotes(projectId: string, notes: unknown): boolean {
    const current = this.notesStore.peek()
    if (!Array.isArray(notes) || notes.length === 0 || projectId in current) return false
    this.notesStore.commit({ ...current, [projectId]: notes as NotesRecord[string] })
    return true
  }

  /** How many secrets the project has here. */
  savedSecretCount(projectId: string): number {
    return this.projectSecrets.list(projectId).length
  }

  /** Starts one of a stream's named commands in its run dock (as the stream's Run menu does). */
  startStreamRun(projectId: string, streamId: string, commandId: string): Promise<unknown> {
    return this.streamRuns.control(projectId, streamId, commandId, 'start')
  }

  /** Every `move-progress` of this host's own HostMoves. */
  onMoveProgress(listener: (event: MoveHostProgress) => void): () => void {
    this.moveProgressListeners.add(listener)
    return () => { this.moveProgressListeners.delete(listener) }
  }

  /** Of these tabs, the ones whose process (a PTY or a chat) runs here. */
  liveTabs(tabIds: readonly string[]): string[] {
    const live = new Set([...this.ptySessions.liveTabIds(), ...this.chatManager.liveTabIds()])
    return tabIds.filter(tabId => live.has(tabId))
  }

  /**
   * An SSH project leaves for a DevTool server: every tab's process ends here
   * without a word to the windows (they dropped their copies already), its
   * scrollback and activity go, and Claude's hooks leave the remote settings
   * while the project's SSH connection is still up. The server injects its own.
   */
  async endProjectTabs(project: Project): Promise<void> {
    const targets = this.teardownTargets()
    for (const stream of project.streams) {
      for (const task of stream.tasks) await tearDownTaskTabs(project, task, targets)
    }
    const ssh = project.ssh
    if (!ssh) return
    // Injections a tab's directory no longer names (it moved, or the dir was computed differently).
    for (const dir of this.hookInjector.remoteReleaseAll(project.id)) {
      if (this.sshManager.getStatus(project.id) !== 'connected') break
      try {
        await execFileAsync(this.sshManager.getSshCommand(), [
          '-S', this.sshManager.getSocketPath(project.id),
          `${ssh.username}@${ssh.host}`,
          this.hookInjector.buildRemoteCleanupScript(dir)
        ], { timeout: 5000 })
      } catch {
        // Best effort, as for one tab: the server's own injection replaces stale hooks.
      }
    }
  }

  /** What a window does for the tabs it closes, done by main for tabs no window may be showing. */
  private teardownTargets(): TaskTeardownTargets {
    return {
      killPty: (tabId) => {
        this.ptySessions.discard(tabId)
        this.chatManager.close(tabId)
        void reapTabProcesses(tabId, (message) => this.logDebug(message))
      },
      deleteScrollback: (tabId) => this.scrollbackStorage.delete(tabId),
      forgetActivity: (tabId) => {
        this.statusReporters.delete(tabId)
        this.keyInterrupts.forget(tabId)
        this.activityRegistry.remove(tabId)
        this.secretRequests.cancelTab(tabId)
        this.broadcastAgentActivity(tabId)
      },
      releaseHooks: (owner, dir, tabId) => owner.ssh
        ? this.cleanupRemoteHooks(owner.id, owner.ssh, dir, tabId)
        : this.hookInjector.cleanup(dir, tabId)
    }
  }

  /**
   * Close one tab on main's own behalf (the phone's `tab.close`): the same teardown
   * as {@link archiveTaskFromMain}, for one tab (a closed tab's scrollback goes), with the task left in place.
   */
  private async removeTabFromMain(project: Project, task: Task, tab: Tab): Promise<void> {
    const tabIds = await tearDownTabs(project, task, [tab], this.teardownTargets())
    // Before the commit, for the same reason as `tasks-removed`.
    this.clients.broadcast('tabs-removed', { projectId: project.id, taskId: task.id, tabIds })
    this.commitProjects(removeTabFromData(this.projectsStore.peek(), task.id, tab.id))
  }

  /**
   * Type a prompt into an agent tab and submit it, from main (a landing's
   * "Ask agent to fix"): a chat tab gets its runtime started if no window has
   * it; a terminal agent gets it pasted (bracketed, as a window's link insert
   * does, control characters replaced) and Enter a beat later. A terminal agent must be running already.
   */
  /** Why main can't start a Claude chat task in the project now (queue, stream merge fix), or null. */
  /** Resolve with AI / Fix with AI on a closing stream's merge (`stream-merge-fix.ts`). */
  private streamMergeFixDeps(): StreamMergeFixDeps {
    return {
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      blocker: (project) => this.chatTaskBlocker(project),
      sendFirstPrompt: (projectId, taskId, tabId, prompt) => this.sendFirstChatPrompt(projectId, taskId, tabId, prompt),
      log: (message) => this.logDebug(message)
    }
  }

  private chatTaskBlocker(project: Project): string | null {
    const moving = this.moves.frozenReason(project.id)
    if (moving) return moving
    if (isShellCommandProject(project)) return 'A shell-command project runs one command, not Claude.'
    // A server has no Claude switch: its desktops' settings are theirs.
    if (!this.isServer && !this.config.enableClaude) return 'Claude is turned off in Settings.'
    return featureUnavailableReason(project, 'chat')
  }

  /** A chat task main just added: start its runtime and send the first prompt, no window needed. */
  private async sendFirstChatPrompt(projectId: string, taskId: string, tabId: string, prompt: string, permissionMode?: string, model?: string): Promise<void> {
    const { project, task, tab } = await this.applyChatStartSettings(projectId, taskId, tabId, permissionMode, model)
    await this.sendToAgentTab(project, task, tab, prompt)
  }

  /**
   * A chat task main just added, before its first prompt: its mode (else the one
   * the prompt boxes last used for its agent), and for Codex the model, effort
   * and Fast they last picked.
   */
  private async applyChatStartSettings(projectId: string, taskId: string, tabId: string, permissionMode?: string, model?: string): Promise<{ project: Project; task: Task; tab: Tab }> {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    const task = findTaskInProject(project, taskId)
    const tab = task ? taskTabs(task).find(t => t.id === tabId) : undefined
    if (!project || !task || !tab) throw new Error('The task is gone')
    // The permission mode the New task composer last used for this agent, as a window's first prompt carries it.
    const mode = permissionMode ?? (tab.type === 'claude-chat' ? this.config.promptBoxMode : tab.type === 'gemini-chat' ? this.config.promptBoxGeminiMode : tab.type === 'codex-chat' ? this.config.promptBoxCodexMode : tab.type === 'vibe-chat' ? this.config.promptBoxVibeMode : undefined)
    // Pi has no permission modes.
    const setMode = mode && tab.type !== 'pi-chat'
    // Codex also starts on the model, effort and Fast the prompt boxes last picked.
    const codex = tab.type === 'codex-chat' ? this.codexStartPicks(model) : {}
    const startModel = model ?? codex.model
    if ((setMode || startModel || codex.effort || codex.serviceTier) && tab.sessionId && isChatTabType(tab.type)) {
      if (!this.chatManager.snapshot(tab.id)) {
        const { stop } = await this.chatManager.listen(tab.id, chatTabConfig(project, task, tab.sessionId, chatTabAgent(tab.type)), () => {})
        stop()
      }
      if (setMode) await this.chatManager.setPermissionMode(tab.id, mode)
      if (startModel) await this.chatManager.setModel(tab.id, startModel)
      if (codex.effort) await this.chatManager.setEffort(tab.id, codex.effort)
      if (codex.serviceTier) await this.chatManager.setServiceTier(tab.id, codex.serviceTier)
    }
    return { project, task, tab }
  }

  private agentEnabled(agent: AiTabType): boolean {
    if (this.isServer) return true
    switch (agent) {
      case 'claude': return this.config.enableClaude
      case 'codex': return this.config.enableCodex
      case 'pi': return this.config.enablePi
      case 'gemini': return this.config.enableGemini
      case 'vibe': return this.config.enableVibe
    }
  }

  /**
   * The agents a phone's New task can start here (§4.4 `agents`): the one the
   * prompt boxes last started first, then the others turned on. A server has no
   * switches, so it offers the ones whose CLI it finds.
   */
  private mobileAgents(): InboxAgent[] {
    const all: TaskNewAgent[] = ['claude', 'codex', 'gemini', 'vibe', 'pi']
    const on = (agent: TaskNewAgent): boolean => {
      if (this.isServer) return agent === 'claude' || !!findAgentCli(agentCommandFor(agent, this.config), getShellEnv())
      return this.agentEnabled(agent)
    }
    const last = this.config.promptBoxAgent.replace(/-chat$/, '') as TaskNewAgent
    const ordered = all.includes(last) ? [last, ...all.filter(a => a !== last)] : all
    const modes = (agent: TaskNewAgent): InboxAgent['modes'] => {
      const list = agent === 'claude' ? CHAT_PERMISSION_MODES : agent === 'codex' ? CODEX_CHAT_MODES : agent === 'gemini' ? GEMINI_CHAT_MODES : agent === 'vibe' ? VIBE_CHAT_MODES : []
      return list.map(({ value, label }) => ({ value, label }))
    }
    const agents = ordered.filter(on).map((agent): InboxAgent => {
      const models = viewModels(this.agentModels(agent))
      // Only Codex's picks are remembered here; the other CLIs settle their default themselves.
      const remembered = agent === 'codex' ? models.find(m => m.value === this.config.promptBoxCodexModel)?.label : undefined
      return { agent, modes: modes(agent), ...(models.length > 0 ? { models } : {}), ...(remembered ? { defaultModel: remembered } : {}) }
    })
    // Only Claude, and no models to pick: an older inbox says as much without the field.
    return agents.length === 1 && agents[0].agent === 'claude' && !agents[0].models ? [] : agents
  }

  /** The models an agent last offered on this machine; empty where DevTool can't tell (Pi, or no chat of it yet). */
  private agentModels(agent: AiTabType): ChatModelOption[] {
    if (agent === 'claude') return this.claudeModels.list()
    if (agent === 'codex') return this.codexModelOptions()
    return agent === 'gemini' ? this.geminiModels.list() : agent === 'vibe' ? this.vibeModels.list() : []
  }

  /** The Codex picks a task started without a window takes: the remembered ones, a named model winning over the remembered one. */
  private codexStartPicks(named: string | undefined): { model?: string; effort?: string; serviceTier?: string } {
    const models = this.codexModelOptions()
    const model = named ?? (this.config.promptBoxCodexModel || undefined)
    const effort = codexEffortFor(models, model, this.config.promptBoxCodexEffort) || undefined
    const serviceTier = codexStartTier(models, model, this.config.promptBoxCodexFast)
    return { ...(named ? {} : model ? { model } : {}), ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}) }
  }

  private async sendToAgentTab(project: Project, task: Task, tab: Tab, text: string): Promise<void> {
    if (isChatTabType(tab.type)) {
      if (!tab.sessionId) throw new Error('Open the task\'s chat once, then ask again')
      if (!this.chatManager.snapshot(tab.id)) {
        const { stop } = await this.chatManager.listen(tab.id, chatTabConfig(project, task, tab.sessionId, chatTabAgent(tab.type)), () => {})
        stop()
      }
      await this.chatManager.send(tab.id, text)
      return
    }
    if (!this.ptySessions.writeFromMain(tab.id, bracketedPaste(text))) {
      throw new Error('The task\'s agent is not running. Open the task, then ask again.')
    }
    setTimeout(() => this.ptySessions.writeFromMain(tab.id, '\r'), 150)
  }

  /** Run a shell script on a remote project's host over its control socket; resolves its stdout. */
  private async remoteExec(projectId: string, sshConfig: SshConfig, script: string): Promise<string> {
    const { stdout } = await execFileAsync(this.sshManager.getSshCommand(), [
      '-S', this.sshManager.getSocketPath(projectId),
      `${sshConfig.username}@${sshConfig.host}`,
      script
    ], { timeout: 30_000, maxBuffer: 512 * 1024 * 1024 })
    return stdout
  }

  /** Runs after every config change (the desktop's server hub follows the relay URL). */
  /** No tab is working: a server may restart into an update without cutting a turn short. */
  isIdle(): boolean {
    return !Object.values(this.activityRegistry.getSnapshot()).some((status) => status === 'working')
  }

  /** Any tab's activity changed (status, since or activity). */
  onActivityChange(listener: () => void): () => void {
    return this.activityRegistry.subscribe(() => listener())
  }

  /** Settings → AI → Response style, for a desktop's routing to send to its servers. */
  readonly outputStyle = {
    get: (): OutputStyle => this.config.outputStyle,
    onChange: (listener: (style: OutputStyle) => void): (() => void) => this.onConfigChanged((config) => listener(config.outputStyle))
  }

  /** Settings › Secrets on this host, for a desktop's routing to send to its servers (this desktop's values win). */
  readonly projectSecretsSettings = {
    get: (): ProjectSecretsSettings => this.projectSecrets.settings(),
    onChange: (listener: (settings: ProjectSecretsSettings) => void): (() => void) => {
      this.secretsSettingsListeners.add(listener)
      return () => { this.secretsSettingsListeners.delete(listener) }
    }
  }

  onConfigChanged(listener: (config: AppConfig) => void): () => void {
    this.configListeners.add(listener)
    return () => { this.configListeners.delete(listener) }
  }

  /**
   * Flow control for a congested host link: hold a terminal tab's output back
   * (the PTY stops being read) until `holder` releases it. False for no live tab.
   */
  holdTerminalOutput(tabId: string, holder: string): boolean {
    return this.ptySessions.holdOutput(tabId, holder)
  }

  releaseTerminalOutput(tabId: string, holder: string): void {
    this.ptySessions.releaseOutput(tabId, holder)
  }

  terminalOutputHeldBy(holder: string): string[] {
    return this.ptySessions.heldBy(holder)
  }

  /** The `move-pack` and `move-unpack` stream kinds on this host's staging (protocol/SERVER.md §14). */
  moveStreamKinds(): Map<string, StreamHandler> {
    return moveStreamKinds({
      configDir: this.env.configDir,
      onReceiving: (moveId, done, total) => this.clients.broadcast(MOVE_PROGRESS_EVENT, { moveId, phase: 'receiving', done, total }),
      log: (message) => this.logDebug(message)
    })
  }

  /** Every tab's status as this host has it (hooks, reports, or its own terminal heuristics). */
  tabStatuses(): Record<string, TabStatusValue> {
    return this.activityRegistry.getSnapshot()
  }

  async shutdown(): Promise<void> {
    if (this.donePruneTimer) clearTimeout(this.donePruneTimer)
    this.mobileService?.stop()
    await this.externalMcp?.stop()
    this.taskUsage.stop()
    this.codexLimits.stop()
    this.claudeLimits.stop()
    this.claudeModelsRefresher.stop()
    this.agyLimits.setEnabled(false)
    this.vibeLimits.setEnabled(false)
    this.missingFoldersUnsub?.()
    this.missingFolders.stop()
    this.taskDiffs.stop()
    this.streamRunsUnsub?.()
    this.streamPrsUnsub?.()
    this.streamPrs.stop()
    this.promptQueue.dispose()
    this.queuedTasks.dispose()
    this.schedules.dispose()
    this.moves.dispose()
    this.autopilot.dispose()
    this.delegation.stop()
    this.ptySessions.saveAllScrollback()
    this.ptySessions.killAll()
    this.notebookKernels.shutdownAll()
    this.chatManager.closeAll()
    this.sleepBlocker.release()
    this.hookInjector.cleanupAll()
    await this.hookServer.stop()
    await this.sshManager.disconnectAll().catch(() => {})
    this.relayClient.close()
  }

  /** The status-bar label of the SSH box a chat tab runs on; null when it runs on this host. */
  private sshHostOfTab(tabId: string): string | null {
    for (const project of this.projectsStore.peek().projects) {
      if (!project.ssh) continue
      for (const stream of project.streams) {
        for (const task of stream.tasks) {
          if (taskTabs(task).some(tab => tab.id === tabId)) return `${project.ssh.host} (ssh)`
        }
      }
    }
    return null
  }

  private registerEventForwarders(): void {
    for (const endpoint of ['session-start', 'working', 'stopped', 'notification', 'activity']) {
      this.hookServer.on(endpoint, (tabId: string, body: Record<string, unknown>) => this.handleHook(endpoint, tabId, body))
    }
    this.hookServer.setResponder((endpoint, tabId, body) => this.answerHook(endpoint, tabId, body))
    this.hookServer.setMcpHandler((tabId, body, signal) => handleMcpMessage(body, { tabId }, this.mcpDeps(), signal))

    // The desktop adds its own listener for the browser tabs' SOCKS routing.
    this.sshManager.on('status-changed', (projectId: string, status: string) => {
      this.logDebug(`sshStatus projectId=${projectId} status=${status}`)
      this.clients.broadcast('ssh-status-changed', projectId, status)
    })

    this.sshManager.on('tunnel-status-changed', (projectId: string, status: string, error?: string) => {
      this.logDebug(`tunnelStatus projectId=${projectId} status=${status}${error ? ` error=${error}` : ''}`)
      this.clients.broadcast('ssh-tunnel-status-changed', projectId, status, error)
    })
  }

  /**
   * Where the agent in `tabId` reaches DevTool's MCP server (`devtool-mcp.ts`),
   * or null: outside a project task, and for SSH projects, whose agents run on
   * another machine.
   */
  mcpEndpoint(tabId: string): DevtoolMcpEndpoint | null {
    if (!this.hookServer.isReady()) return null
    for (const project of this.projectsStore.peek().projects) {
      if (!project.streams?.some(stream => stream.tasks.some(task => taskTabs(task).some(tab => tab.id === tabId)))) continue
      if (project.ssh) return null
      return {
        url: `http://127.0.0.1:${this.hookServer.getPort()}${MCP_PATH}`,
        headers: { [HOOK_TAB_ID_HEADER]: tabId, [HOOK_TOKEN_HEADER]: this.hookServer.tabToken(tabId) }
      }
    }
    return null
  }

  private mcpDeps(): DevtoolMcpDeps {
    return {
      peek: () => this.projectsStore.peek(),
      archive: (projectId) => this.archiveStorage.load(projectId),
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      activityOf: (tabId) => this.activityRegistry.getActivity(tabId),
      subscribe: (listener) => {
        const stops = [this.activityRegistry.subscribe(() => listener()), this.projectsStore.subscribe(() => listener())]
        return () => { for (const stop of stops) stop() }
      },
      startTask: (input) => this.startTaskForAgent(input),
      createStream: async (input) => {
        try {
          const outcome = await createStream({
            ...this.streamGit(),
            peek: () => this.projectsStore.peek(),
            commit: (data) => this.commitProjects(data),
            canSee: () => true
          }, input)
          return outcome.ok ? { ok: true, streamId: outcome.streamId, ...(outcome.setup ? { setup: outcome.setup } : {}) } : { ok: false, error: outcome.message }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      },
      commit: (data) => { this.commitProjects(data) },
      callerMode: (tabId) => this.callerPermissionMode(tabId),
      newId: () => randomUUID(),
      sendToTask: (project, task, tab, text) => this.sendToAgentTab(project, task, tab, text),
      lastReply: (tab, dir) => this.fullLastReply(tab, dir),
      requestSecret: (input, signal) => this.requestSecretForAgent(input, signal),
      redact: (text) => redactSecrets(text, this.secretRequests.redactionList()),
      reported: (taskIds) => this.delegation.reported(taskIds),
      landTask: (tabId, endpoint, summary) => this.landForAgent(endpoint, tabId, summary),
      modelsFor: (agent) => this.modelsFor(agent),
      artifacts: this.artifacts,
      saveLoopShots: (taskId, round, by, shots, base) => this.loopEvidence.save(taskId, round, by, shots, base)
    }
  }

  /** Codex's models for the prompt boxes: its models cache (fresh each time), else what a Codex chat last listed. */
  private codexModelOptions(): ChatModelOption[] {
    return readCodexModelOptions() ?? this.codexModels.list()
  }

  /** The models start_task checks a named one against: Codex's cache, the list Antigravity or Vibe last offered; null where DevTool can't tell. */
  private modelsFor(agent: AiTabType): AgentModel[] | null {
    if (agent === 'codex') return readCodexModels()
    if (agent === 'gemini' || agent === 'vibe') {
      const models = this.agentModels(agent).map(m => ({ id: m.value }))
      return models.length > 0 ? models : null
    }
    return null
  }

  /** What Settings → MCP access's tools (`external-mcp.ts`) reach: the same task reads as an agent's, all projects. */
  private externalMcpDeps(): ExternalMcpDeps {
    return {
      peek: () => this.projectsStore.peek(),
      archive: (projectId) => this.archiveStorage.load(projectId),
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      activityOf: (tabId) => this.activityRegistry.getActivity(tabId),
      subscribe: (listener) => {
        const stops = [this.activityRegistry.subscribe(() => listener()), this.projectsStore.subscribe(() => listener())]
        return () => { for (const stop of stops) stop() }
      },
      lastReply: (tab, dir) => this.fullLastReply(tab, dir),
      redact: (text) => redactSecrets(text, this.secretRequests.redactionList()),
      startTask: (input) => this.startTaskForExternal(input),
      sendToTask: (project, task, tab, text) => this.sendToAgentTab(project, task, tab, text),
      mode: () => this.externalMcp?.getMode() ?? 'default',
      modelsFor: (agent) => this.modelsFor(agent),
      servers: () => this.externalMcpServers
    }
  }

  /** A desktop's servers, for Settings → MCP access to list and reach their projects. */
  setExternalMcpServers(servers: ExternalMcpServers): void {
    this.externalMcpServers = servers
  }

  /**
   * `start_task` from another app (Settings → MCP access): a top-level task, as
   * the phone's New task makes, in the mode Settings gives such tasks, on
   * Autopilot only when that mode is auto.
   */
  private async startTaskForExternal(input: ExternalStartInput): Promise<StartTaskResult> {
    const project = this.projectsStore.peek().projects.find(p => p.id === input.projectId)
    if (!project) return { ok: false, error: 'No such project.' }
    if (input.agent === 'pi') return { ok: false, error: 'Pi tasks can\'t be started from here.' }
    // The desktop's Settings → MCP access, also when it forwarded the call to this server.
    const claudeMode = input.mode
    const mode = agentModeFor(input.agent, claudeMode)
    const autopilot = input.autopilot && claudeMode === 'auto' && autopilotSupported(project)
    const started = await this.startChatTaskFromMain({
      project,
      streamId: input.streamId,
      prompt: input.prompt,
      agent: input.agent,
      mode,
      model: input.model,
      decorate: task => (autopilot ? { ...task, autopilot: { phase: 'working' as const, ...autopilotReview(input.review ? normalizeReview({ reviewers: ['codex'] }) : project.review ? normalizeReview(project.review) : null) } } : task),
      log: `externalMcpStartTask agent=${input.agent} model=${input.model ?? '-'} mode=${mode ?? '-'} autopilot=${autopilot}`
    })
    if (!started.ok) return started
    return { ...started, autopilot, ...(mode ? { mode } : {}) }
  }

  /** Project settings › Secrets on this host (`ipc/project-secrets.ts`). Every change reaches the tasks' next processes. */
  private projectSecretsIpcDeps(): ProjectSecretsIpcDeps {
    const store = this.projectSecrets
    const local = (projectId: string): Project | undefined => {
      const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
      return project && !project.ssh && !project.host ? project : undefined
    }
    const saved = (projectId: string, info: ProjectSecretInfo): ProjectSecretInfo => {
      // Known for redaction from the moment it is saved, not only once a task gets it.
      const secret = store.get(projectId, info.name)
      if (secret) for (const { name, value } of secretRedactions(secret)) this.secretRequests.remember(name, value)
      this.taskSecrets.changed(projectId)
      return info
    }
    const importContext = (projectId: string) => {
      const project = local(projectId)
      if (!project) throw new Error('Import works for projects on this host only.')
      return { homeDir: os.homedir(), projectDir: project.directory, git: this.gitRunner }
    }
    return {
      // SSH projects keep request_secret only: their tasks run on another machine.
      projectExists: (projectId) => !!local(projectId),
      list: (projectId) => store.list(projectId),
      canSave: () => store.canSave(),
      settings: () => store.settings(),
      setSettings: (patch) => {
        const next = store.setSettings(patch)
        this.taskSecrets.changed()
        for (const listener of [...this.secretsSettingsListeners]) listener(next)
        return next
      },
      setValue: (projectId, name, value, confirm) => saved(projectId, store.setValue(projectId, name, value, { confirm, anyCase: store.has(projectId, name) })),
      setFile: (projectId, name, target, content, confirm) => saved(projectId, store.setFile(projectId, name, target, content, { confirm })),
      delete: (projectId, name) => {
        const gone = store.delete(projectId, name)
        if (gone) this.taskSecrets.changed(projectId)
        return gone
      },
      sensitivity: (projectId, name, change) => {
        if (!change) return store.sensitivity(projectId, name)
        const before = store.get(projectId, name)
        const rows = store.sensitivity(projectId, name, change)
        this.secretRequests.refreshSensitivity(before ? secretRedactions(before) : [])
        return rows
      },
      setConfirm: (projectId, name, confirm) => {
        const done = store.setConfirm(projectId, name, confirm)
        if (done) this.taskSecrets.changed(projectId)
        return done
      },
      importCandidates: (projectId) => listImportCandidates(importContext(projectId)),
      importPicks: async (projectId, picks) => {
        const result = await importCandidates(store, projectId, picks, importContext(projectId))
        for (const info of result.imported) saved(projectId, info)
        return result
      }
    }
  }

  /** The open prompts every window lists: this desktop's own and its servers'. */
  private allSecretRequests(): SecretRequest[] {
    const own = this.secretRequests.list()
    if (this.foreignSecretRequests.size === 0) return own
    return [...own, ...[...this.foreignSecretRequests.values()].flat()].sort((a, b) => a.createdAt - b.createdAt)
  }

  private broadcastSecretRequests(): void {
    this.clients.broadcast('secret-requests-changed', this.allSecretRequests())
  }

  /**
   * `request_secret` (`devtool-mcp.ts`): a masked prompt in the windows (the
   * task's view and the Inbox), answered into a file in the task's folder.
   * On a DevTool server the windows are its desktops' (they show the prompt and
   * send the answer back over the link). Remember (on by default) saves the value
   * as a project secret on this host, desktop or server, so every task of the
   * project gets it from then on. SSH projects are refused: the file would be on
   * another machine (as is a server's project seen from its desktop, whose agent
   * asks its server).
   */
  private async requestSecretForAgent(input: RequestSecretInput, signal?: AbortSignal): Promise<SecretOutcome | { status: 'error'; error: string }> {
    const { project, task } = input
    if (project.ssh || project.host) return { status: 'error', error: 'DevTool asks for secrets only for projects on this machine.' }
    const dir = taskDirectory(project, task)
    const problem = await checkSecretFile(dir, input.file, this.gitRunner)
    if (problem) return { status: 'error', error: problem }
    return this.secretRequests.request({
      projectId: project.id,
      taskId: task.id,
      tabId: input.tabId,
      name: input.name,
      reason: input.reason,
      file: input.file,
      dir
    }, signal)
  }

  /**
   * `start_task` (`devtool-mcp.ts`): a chat task an agent starts, the way
   * the phone's New task does (no window needed), on Autopilot unless asked not
   * to. Two agents in one folder edit the same files, so a task that would start
   * where another agent works gets a worktree of its own when it can, and
   * otherwise waits its turn.
   */
  private async startTaskForAgent(input: StartTaskInput): Promise<StartTaskResult> {
    const data = this.projectsStore.peek()
    const project = data.projects.find(p => p.id === input.projectId)
    if (!project) return { ok: false, error: 'No such project.' }
    const callerType = data.projects.flatMap(p => p.streams).flatMap(st => st.tasks).flatMap(t => taskTabs(t)).find(t => t.id === input.callerTabId)?.type
    const permissions = delegatedPermissions(callerType, this.callerPermissionMode(input.callerTabId), input.agent)
    if (!permissions) {
      return { ok: false, error: 'Pi asks no permissions, so only an agent that runs with none either (Claude bypassing permissions, Codex full access, Antigravity YOLO, Vibe auto-approve) can start a Pi task.' }
    }
    const { mode, allowsAutopilot } = permissions
    const parent = project.streams.find(s => s.id === input.streamId)?.tasks.find(t => t.id === input.from.taskId)
    const parentBranch = !input.draft ? parent?.workspace?.branchName : undefined
    if (parentBranch && parent && (parent.landing || this.taskLanding.isBusy(parent.id))) {
      return { ok: false, error: 'Wait for the parent task to finish landing or updating before starting a subtask.' }
    }
    // A delegated run may auto-land only into its parent. Drafts are started by the user.
    const autopilot = !!(input.draft || parentBranch) && input.autopilot && allowsAutopilot && autopilotSupported(project)
    const missing = this.reviewProblem(input.review)
    if (missing) return { ok: false, error: missing }
    const review = autopilotReview(input.review ?? projectReview(project, input.agent, this.reviewAgents()))
    const delegatedFrom = parentBranch ? { ...input.from, parentBranch } : input.from
    const links = resolveAfter(project, input.after ?? [], () => this.archiveStorage.load(project.id), landsIn({ delegatedFrom }, input.streamId ?? currentStreamId(project) ?? ''))
    if (!links.ok) return links
    if (input.draft) {
      if (links.after.length > 0) return { ok: false, error: 'A draft waits for the user, so it can\'t also start after other tasks.' }
      const drafted = this.addDraftTask({
        project,
        streamId: input.streamId,
        agent: input.agent,
        draft: {
          prompt: input.prompt,
          ...(mode ? { mode } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(autopilot ? { autopilot: true as const } : {}),
          ...(autopilot ? review : {}),
          at: Date.now()
        },
        from: input.from,
        log: `mcpDraftTask from=${input.from.taskId} agent=${input.agent} model=${input.model ?? '-'} mode=${mode ?? '-'} autopilot=${autopilot}`
      })
      if (!drafted.ok) return drafted
      return { ok: true, taskId: drafted.taskId, queued: false, ownWorktree: false, autopilot, draft: true, ...(mode ? { mode } : {}) }
    }
    const started = await this.startChatTaskFromMain({
      project,
      streamId: input.streamId,
      prompt: input.prompt,
      agent: input.agent,
      mode,
      model: input.model,
      after: links.after,
      decorate: task => ({
        ...task,
        ...(autopilot ? { autopilot: { phase: 'working' as const, ...review } } : {}),
        delegatedFrom,
        ...(parentBranch ? { ownWorktree: true as const } : {})
      }),
      // The parent keeps count of what it started, closed ones too ("2 of 3 done").
      decorateProject: (p, taskId) => mapTaskInProject(p, input.from.taskId, parent => ({ ...parent, startedTaskIds: [...(parent.startedTaskIds ?? []), taskId] })),
      log: `mcpStartTask from=${input.from.taskId} agent=${input.agent} model=${input.model ?? '-'} mode=${mode ?? '-'} autopilot=${autopilot}`
    })
    if (!started.ok) return started
    return { ...started, autopilot, ...(mode ? { mode } : {}) }
  }

  /**
   * Where a task about to start in `stream` goes when it would share a folder
   * with an agent at work there: a `main` task gets a worktree of its own when
   * the project allows, any other waits its turn (`Task.queued`, holding
   * `start`). Undefined: it starts where it is.
   */
  private startPlacement(project: Project, stream: Stream | undefined, start: TaskQueuedStart, exceptTaskId?: string): NewTaskExtra | undefined {
    if (streamGivesTaskWorktrees(stream) && taskWorktreesSupported(project)) return undefined
    const dir = streamDirectory(project, stream)
    const busy = project.streams.flatMap(s => s.tasks).some(task => {
      if (task.id === exceptTaskId || taskDirectory(project, task) !== dir) return false
      if (autopilotActive(task)) return true
      const statuses: Record<string, TabStatusValue> = {}
      for (const tab of statusTabs(task)) statuses[tab.id] = this.activityRegistry.getStatus(tab.id)
      const status = taskStatus(task, statuses)
      return status === 'working' || status === 'attention'
    })
    if (!busy) return undefined
    return (stream ?? findMainStream(project))?.isMain && canHaveMainTaskWorktrees(project)
      ? { ownWorktree: true }
      : { queued: { prompt: start.prompt, ...(start.mode ? { mode: start.mode } : {}), ...(start.model ? { model: start.model } : {}), at: start.at } }
  }

  /**
   * A task that starts after others: queued, and on `main` with a worktree of
   * its own when it can have one, so that it lands like the ones before it and
   * doesn't wait for whoever works in the project folder.
   */
  private plannedPlacement(project: Project, stream: Stream | undefined, start: TaskQueuedStart): NewTaskExtra {
    const target = stream ?? findMainStream(project)
    const own = !!target?.isMain && !streamGivesTaskWorktrees(target) && canHaveMainTaskWorktrees(project) && insideGitRepo(project.directory)
    return { queued: start, ...(own ? { ownWorktree: true as const } : {}) }
  }

  /** The agents that can review here: turned on in Settings (a server has no switches), with their CLI installed. */
  private reviewAgents(): AiTabType[] {
    const on = this.isServer ? [...AI_TAB_TYPES] : enabledAgents(this.config)
    return on.filter(agent => findAgentCli(agentCommandFor(agent, this.config), getShellEnv()) !== null)
  }

  /** Why the reviewers asked for can't all review here, or null. */
  private reviewProblem(review: ReviewSettings | undefined): string | null {
    const there = this.reviewAgents()
    const missing = review?.reviewers.find(reviewer => reviewer !== 'you' && !there.includes(reviewer))
    return missing ? `${reviewerLabel(missing)} can't review here: it is turned off in DevTool's Settings or not installed.` : null
  }

  /** The Plan card's New step (`ipc/task-plan.ts`): an Autopilot task the user queues after others, under the task that made their plan. */
  async addPlanStep(projectId: string, req: PlanStepRequest): Promise<PlanStepResult> {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    if (!project) return { ok: false, error: 'No such project.' }
    const prompt = req.prompt.trim()
    if (!prompt) return { ok: false, error: 'The prompt is empty.' }
    if (req.after.length === 0) return { ok: false, error: 'Pick the task it starts after.' }
    if (!autopilotSupported(project)) return { ok: false, error: 'Plans run only in projects on this machine.' }
    const missing = this.reviewProblem(req.review)
    if (missing) return { ok: false, error: missing }
    const archive = (): ProjectArchive => this.archiveStorage.load(projectId)
    // It joins the plan of the task before it: the same stream, or the same parent's branch.
    const last = req.after[req.after.length - 1]
    const target = taskLandsIn(project, last, archive)
    if (!target) return { ok: false, error: 'The task it starts after is gone.' }
    const links = resolveAfter(project, req.after, archive, target)
    if (!links.ok) return links
    const open = findTaskInProject(project, last)
    const closed = open ? undefined : archive().tasks.find(entry => entry.task.id === last)
    const from = (open ?? closed?.task)?.delegatedFrom
    const parent = from ? findTaskInProject(project, from.taskId) : undefined
    const parentBranch = from?.parentBranch
    if (parentBranch && parent?.workspace?.branchName !== parentBranch) return { ok: false, error: `"${from.name}" is closed, and its steps land into its branch. Reopen it, or add the step after another task.` }
    const agent = req.agent ?? 'claude'
    const review = autopilotReview(req.review ?? projectReview(project, agent, this.reviewAgents()))
    return this.startChatTaskFromMain({
      project,
      // Where what it builds on lands.
      streamId: findStreamOfTask(project, last)?.id ?? project.streams.find(stream => stream.id === closed?.streamId)?.id,
      prompt,
      agent,
      mode: agentModeFor(agent, 'auto'),
      after: links.after,
      decorate: task => ({
        ...task,
        autopilot: { phase: 'working' as const, ...review },
        ...(parent ? { delegatedFrom: { taskId: parent.id, name: parent.name, ...(parentBranch ? { parentBranch } : {}) } } : {}),
        ...(parentBranch ? { ownWorktree: true as const } : {})
      }),
      ...(parent
        ? { decorateProject: (p: Project, taskId: string) => mapTaskInProject(p, parent.id, t => ({ ...t, startedTaskIds: [...(t.startedTaskIds ?? []), taskId] })) }
        : {}),
      log: `planStep after=${req.after.join(',')} agent=${agent}`
    })
  }

  /** The Plan card's Edit, for a step still queued. */
  editPlanStep(projectId: string, taskId: string, edit: PlanStepEdit): PlanStepResult {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    const task = findTaskInProject(project, taskId)
    if (!project || !task) return { ok: false, error: 'The task is gone.' }
    if (!task.queued) return { ok: false, error: 'It has started already.' }
    const prompt = edit.prompt?.trim()
    if (prompt === '') return { ok: false, error: 'The prompt is empty.' }
    const missing = this.reviewProblem(edit.review)
    if (missing) return { ok: false, error: missing }
    let after = task.after
    if (edit.after) {
      const links = resolveAfter(project, edit.after, () => this.archiveStorage.load(projectId), landsIn(task, findStreamOfTask(project, taskId)?.id ?? ''), taskId)
      if (!links.ok) return links
      after = links.after
    }
    const data = this.projectsStore.peek()
    this.commitProjects({
      ...data,
      projects: data.projects.map(p => p.id !== projectId ? p : mapTaskInProject(p, taskId, t => {
        if (!t.queued) return t
        const { after: _after, ...rest } = t
        const { error: _error, ...queued } = t.queued
        const { reviewers: _reviewers, reviewRounds: _rounds, review: _review, ...autopilot } = t.autopilot ?? { phase: 'working' as const }
        return {
          ...rest,
          ...(after?.length ? { after } : {}),
          queued: { ...queued, ...(prompt ? { prompt } : {}) },
          ...(t.autopilot ? { autopilot: edit.review ? { ...autopilot, ...autopilotReview(edit.review) } : t.autopilot } : {})
        }
      }))
    })
    return { ok: true, taskId }
  }

  /**
   * A draft task (an agent's `start_task` with `draft`): a chat task holding its
   * first prompt (`Task.draft`), with no worktree and nothing sent. The user
   * starts it (`startDraftTask`). It is theirs, so its proposer is only named
   * (`proposedBy`), never woken by it, and doesn't count it among what it started.
   */
  private addDraftTask(opts: {
    project: Project
    streamId?: string
    agent: AiTabType
    draft: TaskDraft
    from: { taskId: string; name: string }
    log: string
  }): { ok: true; taskId: string } | { ok: false; error: string } {
    const data = this.projectsStore.peek()
    const project = data.projects.find(p => p.id === opts.project.id)
    if (!project) return { ok: false, error: 'No such project.' }
    if (project.ssh || project.host) return { ok: false, error: 'That project runs on another machine; DevTool starts tasks by itself only in projects on this one.' }
    const blocked = this.agentTaskBlocker(project, opts.agent)
    if (blocked) return { ok: false, error: blocked }
    const streamId = opts.streamId ?? currentStreamId(project)
    const added = addChatTaskToProject(data, project, opts.draft.prompt, streamId, undefined, opts.draft.at, undefined, opts.agent)
    this.commitProjects({
      ...added.data,
      projects: added.data.projects.map(p => p.id !== project.id ? p : mapTaskInProject(p, added.taskId, task => ({
        ...task,
        draft: opts.draft,
        proposedBy: opts.from
      })))
    })
    this.nameTaskInBackground(project.id, added.taskId, opts.draft.prompt)
    this.logDebug(`${opts.log} project=${project.id} task=${added.taskId}`)
    return { ok: true, taskId: added.taskId }
  }

  /**
   * The user starts a draft task with `prompt` (the draft's, as they edited it):
   * the draft goes, Autopilot comes on when the draft asked for it, and the task
   * starts as an agent's would: in a worktree of its own when it gets one, else
   * where it is, or queued behind an agent already at work in its folder.
   */
  async startDraftTask(projectId: string, taskId: string, prompt: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const text = prompt.trim()
    if (!text) return { ok: false, error: 'The prompt is empty.' }
    const data = this.projectsStore.peek()
    const project = data.projects.find(p => p.id === projectId)
    const task = findTaskInProject(project, taskId)
    if (!project || !task) return { ok: false, error: 'The task is gone.' }
    const draft = task.draft
    if (!draft) return { ok: false, error: 'That task is not a draft.' }
    const tab = queuedTaskTab(task)
    if (!tab) return { ok: false, error: 'The draft has no chat to start.' }
    if (project.ssh || project.host) return { ok: false, error: 'That project runs on another machine; DevTool starts tasks by itself only in projects on this one.' }
    if (!isChatTabType(tab.type)) return { ok: false, error: 'The draft has no chat to start.' }
    const agent = chatTabAgent(tab.type)
    const blocked = this.agentTaskBlocker(project, agent)
    if (blocked) return { ok: false, error: blocked }
    if (this.missingFolders.peek().has(project.id)) return { ok: false, error: 'That project\'s folder is gone.' }
    const stream = findStreamOfTask(project, taskId)
    const now = Date.now()
    const extra = this.startPlacement(project, stream, { prompt: text, mode: draft.mode, model: draft.model, at: now }, taskId)
    const autopilot = !!draft.autopilot && autopilotSupported(project)
    this.commitProjects({
      ...data,
      projects: data.projects.map(p => p.id !== projectId ? p : mapTaskInProject(p, taskId, t => {
        const { draft: _draft, ...rest } = t
        return {
          ...rest,
          lastInteractedAt: now,
          ...(extra?.ownWorktree ? { ownWorktree: true as const } : {}),
          ...(extra?.queued ? { queued: extra.queued } : {}),
          ...(autopilot ? { autopilot: { phase: 'working' as const, ...autopilotReview(reviewOf(draft)) } } : {})
        }
      }))
    })
    this.logDebug(`startDraftTask project=${projectId} task=${taskId} agent=${agent} start=${extra?.queued ? 'queue' : extra?.ownWorktree ? 'worktree' : 'here'} edited=${text !== draft.prompt.trim()}`)
    // Queued: the queue runner sends the prompt (and makes any worktree) once its folder is free.
    if (extra?.queued) return { ok: true }
    const worktree = await this.taskWorktrees.ensureTaskWorktree(projectId, taskId)
    if (worktree.status === 'failed') {
      // Back to a draft, so the prompt isn't lost and Start can be tried again.
      this.commitProjects(taskBackToDraft(this.projectsStore.peek(), projectId, taskId, { ...draft, prompt: text }))
      return { ok: false, error: `Couldn't create the task's worktree: ${worktree.error}` }
    }
    try {
      await this.sendFirstChatPrompt(projectId, taskId, tab.id, text, draft.mode, draft.model)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      this.logDebug(`startDraftTask start tab=${tab.id} error=${error}`)
      // Nothing reached the agent: back to a draft, so the prompt isn't lost and Start can be tried again.
      this.commitProjects(taskBackToDraft(this.projectsStore.peek(), projectId, taskId, { ...draft, prompt: text }))
      return { ok: false, error }
    }
    return { ok: true }
  }

  /**
   * A chat task main starts on its own (an agent's `start_task`, a schedule's
   * run), the way the phone's New task does (no window needed). Two agents in
   * one folder edit the same files, so a task that would start where another
   * agent works gets a worktree of its own when it can, and otherwise waits its turn.
   */
  private async startChatTaskFromMain(opts: {
    project: Project
    streamId?: string
    prompt: string
    agent: AiTabType
    mode: string | undefined
    model?: string
    /** Defaults to the prompt's first line, with background naming for top-level tasks. */
    name?: string
    decorate?: (task: Task) => Task
    /** The project as committed with the new task (`taskId`): what else changes with it. */
    decorateProject?: (project: Project, taskId: string) => Project
    /** Tasks it starts after: it is queued until they landed (`shared/task-plan.ts`). */
    after?: TaskAfter[]
    /** Start in the task's folder whoever works there (a loop's judge, which takes turns with its worker). */
    here?: boolean
    log: string
  }): Promise<{ ok: true; taskId: string; queued: boolean; ownWorktree: boolean } | { ok: false; error: string }> {
    const data = this.projectsStore.peek()
    const project = data.projects.find(p => p.id === opts.project.id)
    if (!project) return { ok: false, error: 'No such project.' }
    if (project.ssh || project.host) return { ok: false, error: 'That project runs on another machine; DevTool starts tasks by itself only in projects on this one.' }
    const blocked = this.agentTaskBlocker(project, opts.agent)
    if (blocked) return { ok: false, error: blocked }
    if (this.missingFolders.peek().has(project.id)) return { ok: false, error: 'That project\'s folder is gone.' }
    const streamId = opts.streamId ?? currentStreamId(project)
    const stream = project.streams.find(s => s.id === streamId)

    const now = Date.now()
    const start: TaskQueuedStart = { prompt: opts.prompt, ...(opts.mode ? { mode: opts.mode } : {}), ...(opts.model ? { model: opts.model } : {}), at: now }
    const after = opts.after ?? []
    const extra: NewTaskExtra | undefined = opts.here ? undefined
      : after.length > 0 ? this.plannedPlacement(project, stream, start)
      : this.startPlacement(project, stream, start)
    const added = addChatTaskToProject(data, project, opts.prompt, streamId, undefined, now, extra, opts.agent)
    this.commitProjects({
      ...added.data,
      projects: added.data.projects.map(p => {
        if (p.id !== project.id) return p
        const withTask = mapTaskInProject(p, added.taskId, task => {
          const named: Task = { ...task, ...(opts.name ? { name: opts.name } : {}), ...(after.length > 0 ? { after } : {}) }
          return opts.decorate ? opts.decorate(named) : named
        })
        return opts.decorateProject ? opts.decorateProject(withTask, added.taskId) : withTask
      })
    })
    if (!opts.name) this.nameTaskInBackground(project.id, added.taskId, opts.prompt)
    this.logDebug(`${opts.log} project=${project.id} task=${added.taskId} start=${extra?.queued ? 'queue' : extra?.ownWorktree ? 'worktree' : 'here'}`)
    const result = { ok: true as const, taskId: added.taskId, queued: !!extra?.queued, ownWorktree: !!extra?.ownWorktree }
    // Queued: the queue runner sends the prompt (and makes any worktree) once its folder is free.
    if (extra?.queued) return result

    const worktree = await this.taskWorktrees.ensureTaskWorktree(project.id, added.taskId)
    if (worktree.status === 'failed') {
      const after = this.projectsStore.peek()
      this.commitProjects({ ...after, projects: after.projects.map(p => (p.id === project.id ? removeTaskFromProject(p, added.taskId) : p)) })
      return { ok: false, error: `Couldn't create the task's worktree: ${worktree.error}` }
    }
    // The task exists from here on: a failed start shows in its chat, and a retry would make a second task.
    try {
      await this.sendFirstChatPrompt(project.id, added.taskId, added.tabId, opts.prompt, opts.mode, opts.model)
    } catch (err) {
      this.logDebug(`${opts.log} start tab=${added.tabId} error=${err instanceof Error ? err.message : String(err)}`)
    }
    return result
  }

  /**
   * Fork the Claude chat `tabId` of `taskId` after its agent's message
   * `messageUuid` (`task-fork.ts`): a sibling task, idle, named "<task> (fork)",
   * with the conversation up to that message, a worktree of its own starting
   * from the task's files as they are now (shared folder when it can't have
   * one), and the chat's model, mode and effort. The original is left alone.
   */
  /** `messageUuid` null: the whole conversation (a Codex chat's `/fork`). */
  async forkTask(projectId: string, taskId: string, tabId: string, messageUuid: string | null): Promise<TaskForkResult> {
    const data = this.projectsStore.peek()
    const project = data.projects.find(p => p.id === projectId)
    const task = findTaskInProject(project, taskId)
    const tab = task ? taskTabs(task).find(t => t.id === tabId) : undefined
    if (!project || !task || !tab) return { ok: false, error: 'The task is gone.' }
    if ((tab.type !== 'claude-chat' && tab.type !== 'codex-chat') || !tab.sessionId) return { ok: false, error: 'Only Claude and Codex chats can be forked.' }
    const agent = chatTabAgent(tab.type)
    if (project.ssh || project.host) return { ok: false, error: 'Forking works for projects on this machine only.' }
    if (agent === 'claude' && messageUuid === null) return { ok: false, error: 'Pick the message to fork from.' }
    const blocked = agent === 'claude' ? this.chatTaskBlocker(project) : this.agentTaskBlocker(project, agent)
    if (blocked) return { ok: false, error: blocked }
    if (this.missingFolders.peek().has(project.id)) return { ok: false, error: 'That project\'s folder is gone.' }
    const stream = findStreamOfTask(project, taskId)
    if (!stream) return { ok: false, error: 'The task is gone.' }

    const sourceDir = taskDirectory(project, task)
    const source = this.chatManager.snapshot(tab.id)?.state
    // A Codex turn's replies share its id: the fork cuts after the last of them.
    const message = source?.items.findLast(item => item.kind === 'text' && (messageUuid === null || item.uuid === messageUuid))
    const name = forkTaskName(task.name, project)
    let sessionId: string
    // A Codex thread lives in Codex's own store, wherever the fork's worktree is.
    const deleteForked = (id: string): void => { if (agent === 'claude') deleteForkedSession(id) }
    try {
      sessionId = agent === 'claude'
        ? await forkClaudeSession(tab.sessionId, sourceDir, messageUuid ?? '', name)
        : await this.chatManager.forkCodexThread(tab.id, messageUuid ?? undefined)
    } catch (err) {
      return { ok: false, error: `Couldn't fork the conversation: ${err instanceof Error ? err.message : String(err)}` }
    }

    // Main tasks share the project folder unless they ask for a worktree; a fork always asks.
    const ownWorktree = stream.isMain && !streamGivesTaskWorktrees(stream) && canHaveMainTaskWorktrees(project)
    const now = Date.now()
    const latest = this.projectsStore.peek()
    const latestProject = latest.projects.find(p => p.id === projectId)
    if (!latestProject) {
      deleteForked(sessionId)
      return { ok: false, error: 'The project is gone.' }
    }
    const added = addChatTaskToProject(latest, latestProject, name, stream.id, undefined, now, ownWorktree ? { ownWorktree: true } : undefined, agent)
    this.taskWorktrees.forkFrom(added.taskId, sourceDir)
    this.commitProjects({
      ...added.data,
      projects: added.data.projects.map(p => p.id !== projectId ? p : mapTaskInProject(p, added.taskId, t => ({
        ...patchTabInTask(t, added.tabId, { sessionId }),
        name,
        forkedFrom: { taskId: task.id, name: task.name, excerpt: message?.kind === 'text' ? forkExcerpt(message.text) : '' }
      })))
    })

    const worktree = await this.taskWorktrees.ensureTaskWorktree(projectId, added.taskId)
    this.taskWorktrees.forgetFork(added.taskId)
    const removeFork = (): void => {
      const after = this.projectsStore.peek()
      this.commitProjects({ ...after, projects: after.projects.map(p => (p.id === projectId ? removeTaskFromProject(p, added.taskId) : p)) })
      deleteForked(sessionId)
    }
    if (worktree.status === 'failed') {
      removeFork()
      return { ok: false, error: `Couldn't create the fork's worktree: ${worktree.error}` }
    }
    const nowProject = this.projectsStore.peek().projects.find(p => p.id === projectId)
    const forked = findTaskInProject(nowProject, added.taskId)
    if (!nowProject || !forked) {
      deleteForked(sessionId)
      return { ok: false, error: 'The fork was closed while it was being made.' }
    }
    const targetDir = taskDirectory(nowProject, forked)
    try {
      if (agent === 'claude') moveForkedSession(sessionId, sourceDir, targetDir)
    } catch (err) {
      removeFork()
      return { ok: false, error: `Couldn't fork the conversation: ${err instanceof Error ? err.message : String(err)}` }
    }

    // The original chat's settings, on the fork's runtime (kept until its tab closes).
    const info = source?.info
    try {
      const { stop } = await this.chatManager.listen(added.tabId, chatTabConfig(nowProject, forked, sessionId, agent), () => {})
      stop()
      if (info?.permissionMode) await this.chatManager.setPermissionMode(added.tabId, info.permissionMode)
      if (info?.modelPicked && info.model) await this.chatManager.setModel(added.tabId, info.model)
      if (info?.effort) await this.chatManager.setEffort(added.tabId, info.effort)
    } catch (err) {
      this.logDebug(`forkTask settings tab=${added.tabId} error=${err instanceof Error ? err.message : String(err)}`)
    }
    const sharesFolder = !forked.workspace
    this.logDebug(`forkTask project=${projectId} from=${taskId} task=${added.taskId} at=${messageUuid} worktree=${forked.workspace?.branchName ?? 'shared'}`)
    return { ok: true, taskId: added.taskId, name, sharesFolder }
  }

  /**
   * A judge of an Autopilot loop (`autopilot-loop.ts`): a chat task under the
   * loop's task, working in its folder. Nobody is there to answer its
   * questions, so it works without asking, but never with more rights than the
   * worker: Claude in the worker's mode, Codex in its sandboxed auto preset.
   */
  private async startLoopJudge(input: StartJudgeInput): Promise<{ ok: true; taskId: string } | { ok: false; error: string }> {
    const { project, worker, agent, round, prompt } = input
    const label = JUDGE_LABEL[agent]
    const started = await this.startChatTaskFromMain({
      project,
      streamId: findStreamOfTask(project, worker.id)?.id,
      prompt,
      agent: agent === 'codex' ? 'codex' : 'claude',
      // Never looser than the worker: Claude in the worker's mode, Codex in its sandboxed auto preset.
      mode: agent === 'codex' ? 'auto' : delegatedMode(worker.autopilot?.loop?.mode ?? 'auto'),
      name: round === 0 ? `${label} writes the rubric` : `${label} judges round ${round}`,
      here: true,
      decorate: task => ({
        ...task,
        judgeOf: { taskId: worker.id, round, agent },
        delegatedFrom: { taskId: worker.id, name: worker.name }
      }),
      log: `loopJudge worker=${worker.id} agent=${agent} round=${round}`
    })
    return started.ok ? { ok: true, taskId: started.taskId } : started
  }

  /** Why an agent can't start a `agent` chat task in `project`, or null. */
  private agentTaskBlocker(project: Project, agent: AiTabType): string | null {
    if (agent === 'claude') return this.chatTaskBlocker(project)
    const moving = this.moves.frozenReason(project.id)
    if (moving) return moving
    if (isShellCommandProject(project)) return 'A shell-command project runs one command, not agents.'
    if (!this.isServer && agent === 'codex' && !this.config.enableCodex) return 'Codex is turned off in DevTool\'s Settings.'
    if (!this.isServer && agent === 'pi' && !this.config.enablePi) return 'Pi is turned off in DevTool\'s Settings.'
    if (!this.isServer && agent === 'gemini' && !this.config.enableGemini) return 'Antigravity is turned off in DevTool\'s Settings.'
    if (!this.isServer && agent === 'vibe' && !this.config.enableVibe) return 'Vibe is turned off in DevTool\'s Settings.'
    return featureUnavailableReason(project, 'chat')
  }

  /** A schedule's run (`schedule-runner.ts`): a new task named after the schedule and the day. */
  private async startScheduledRun(project: Project, schedule: Schedule, now: number): Promise<ScheduleRunResult> {
    const day = new Date(now).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    const result = await this.startChatTaskFromMain({
      project,
      streamId: scheduleStreamId(project, schedule),
      prompt: schedule.prompt,
      agent: 'claude',
      // Nobody watches a run: without a mode of its own it starts in auto, as a new chat does.
      mode: schedule.mode ?? 'auto',
      name: `${schedule.name} · ${day}`,
      decorate: task => ({ ...task, scheduledFrom: { scheduleId: schedule.id, name: schedule.name } }),
      log: `scheduleRun schedule=${schedule.id}`
    })
    return result.ok ? { ok: true, taskId: result.taskId } : result
  }

  /**
   * A run whose agent found nothing new: closed. A run in a worktree of its own
   * closes only when that worktree holds nothing to land; work nobody has seen
   * never lands by itself, so such a run stays open in the Inbox instead.
   */
  private async closeQuietRun(project: Project, task: Task): Promise<boolean> {
    if (task.workspace) {
      const preview = await this.taskLanding.preview(project.id, task.id)
      if (!preview || preview.commits > 0 || preview.uncommitted > 0) return false
      const result = await this.taskLanding.landTask(project.id, task.id)
      // Nothing to land: main archived it once the worktree went.
      return result.status === 'nothing' || result.status === 'landed'
    }
    await this.archiveTaskFromMain(project, task)
    return true
  }

  /** A window's or the phone's schedule edit, checked and saved. */
  updateSchedule(projectId: string, req: ScheduleUpdateRequest): { ok: true; scheduleId: string } | { ok: false; code: string; error: string } {
    const data = this.projectsStore.peek()
    const project = data.projects.find(p => p.id === projectId)
    if (!project) return { ok: false, code: 'not-found', error: 'No such project.' }
    const outcome = scheduleRequestToOp(project, req, randomUUID, Date.now())
    if (!outcome.ok) return { ok: false, code: outcome.code, error: outcome.message }
    this.commitProjects({ ...data, projects: data.projects.map(p => (p.id === projectId ? applyScheduleOp(p, outcome.op) : p)) })
    return { ok: true, scheduleId: outcome.scheduleId }
  }

  runScheduleNow(projectId: string, scheduleId: string): Promise<ScheduleRunResult> {
    return this.schedules.runNow(projectId, scheduleId)
  }

  /**
   * Closing a task that started others (the close question's answer): `keep`
   * leaves them running (they become top-level tasks once it is gone);
   * `stop` stops and closes every open task under it, grandchildren first,
   * without landing: a task with a worktree of its own keeps its branch with
   * its work committed. Either way the closing task gets no more wake-up
   * messages. Resolves how many tasks were stopped.
   */
  async closeChildTasks(projectId: string, taskId: string, action: 'stop' | 'keep'): Promise<number> {
    this.delegation.suppress(taskId)
    if (action === 'keep') return 0
    const start = this.projectsStore.peek().projects.find(p => p.id === projectId)
    if (!start) return 0
    // Those still waiting to start come off the queue first: closing one task mustn't start the next.
    const under = new Set(openDescendants(delegationTree([start]), taskId))
    const held = this.projectsStore.peek()
    this.commitProjects({
      ...held,
      projects: held.projects.map(p => (p.id !== projectId ? p : mapProjectTasks(p, task => {
        if (!task.queued || !under.has(task.id)) return task
        const { queued: _queued, ...rest } = task
        return { ...rest, closedUnlanded: true as const }
      })))
    })
    let stopped = 0
    for (const id of openDescendants(delegationTree([start]), taskId)) {
      this.delegation.suppress(id)
      const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
      const task = findTaskInProject(project, id)
      if (!project || !task) continue
      // Off Autopilot first, so a stopped turn isn't landed.
      if (task.autopilot && task.autopilot.phase !== 'stopped') {
        const data = this.projectsStore.peek()
        this.commitProjects({
          ...data,
          projects: data.projects.map(p => (p.id === projectId ? mapTaskInProject(p, id, t => ({ ...t, autopilot: stoppedAutopilot(t.autopilot!, 'Stopped with the task that started it', Date.now()) })) : p))
        })
      }
      try {
        const latest = findTaskInProject(this.projectsStore.peek().projects.find(p => p.id === projectId), id)
        if (!latest) continue
        if (taskWorktreesSupported(project) && latest.workspace && streamTakesLandings(findStreamOfTask(project, id))) {
          await this.stopTaskTabs(project, latest)
          const result = await this.taskLanding.closeWorktree(projectId, id, 'keep')
          if (result.status !== 'removed') {
            const again = findTaskInProject(this.projectsStore.peek().projects.find(p => p.id === projectId), id)
            if (again) await this.archiveTaskFromMain(project, again)
          }
        } else {
          await this.archiveTaskFromMain(project, latest)
        }
        stopped++
      } catch (err) {
        this.logDebug(`closeChildTasks task=${id} error=${err instanceof Error ? err.message : String(err)}`)
      }
    }
    this.logDebug(`closeChildTasks parent=${taskId} stopped=${stopped}`)
    return stopped
  }

  /** The permission mode a chat tab's agent runs in now; null for a terminal tab, whose mode main can't see. */
  /**
   * An agent tab's last reply in full: a Claude chat's from its transcript (it
   * survives a restart), any other chat's from its live timeline.
   */
  private async fullLastReply(tab: Tab, dir: string): Promise<string | null> {
    if (tab.type === 'claude-chat' && tab.sessionId) {
      const fromTranscript = lastReplyFromTranscript(await readLocalTranscript(tab.sessionId, dir))
      if (fromTranscript) return fromTranscript
    }
    return isChatTabType(tab.type) ? this.chatManager.lastReply(tab.id) : null
  }

  private callerPermissionMode(tabId: string): string | null {
    return this.chatManager.snapshot(tabId)?.state.info.permissionMode ?? null
  }

  /**
   * What DevTool tells the agent in `tabId`: where it runs (`agent-context.ts`,
   * project tasks only) and the response style. Null when there is neither.
   */
  agentContext(tabId: string): string | null {
    const context = agentContextForTab(this.projectsStore.peek().projects, tabId, this.hookServer.isReady())
    // Settings → AI → Response style: every agent, in a project task or not.
    const style = outputStyleNote(this.config.outputStyle)
    return [context, style].filter(Boolean).join('\n\n') || null
  }

  /**
   * The env the agent in `tabId` lands and updates its task with (the note's
   * command reads it): set on every spawn, so a restarted DevTool's new port and
   * token reach a resumed session. Empty outside a local project task.
   */
  agentEnv(tabId: string): Record<string, string> {
    if (!this.hookServer.isReady()) return {}
    for (const project of this.projectsStore.peek().projects) {
      if (!project.streams?.some(stream => stream.tasks.some(task => taskTabs(task).some(tab => tab.id === tabId)))) continue
      return project.ssh ? {} : agentHookEnv(this.hookServer.getPort(), this.hookServer.tabToken(tabId))
    }
    return {}
  }

  /**
   * Every env var a local process of the tab's task gets from DevTool: its
   * project's secrets (`secrets/task-delivery.ts`, made ready first) and the hook
   * env ({@link agentEnv}), which wins a clash. Empty outside a task of a local project.
   */
  async taskEnv(tabId: string): Promise<Record<string, string>> {
    return { ...(await this.secretEnvOfTab(tabId)), ...this.agentEnv(tabId) }
  }

  /** The tab's task's project secrets as env vars, made ready first; {} for an SSH project or no task. */
  private async secretEnvOfTab(tabId: string): Promise<Record<string, string>> {
    const target = this.deliveryTargetOfTab(tabId)
    if (!target) return {}
    try {
      return await this.taskSecrets.env(target)
    } catch (err) {
      this.logDebug(`taskSecrets env tab=${tabId} error=${err instanceof Error ? err.message : String(err)}`)
      return {}
    }
  }

  /** What a task's processes get for its project's secrets, for a spawn that can't wait (a PTY's, prepared by `pty-spawn`). */
  private secretEnvNow(tabId: string): Record<string, string> {
    const target = this.deliveryTargetOfTab(tabId)
    return target ? this.taskSecrets.envNow(target.taskId) : {}
  }

  /** The task a tab is in, as delivery sees it; null for an SSH project's, or a tab in no task. */
  private deliveryTargetOfTab(tabId: string): DeliveryTarget | null {
    for (const project of this.projectsStore.peek().projects) {
      for (const stream of project.streams ?? []) {
        const task = stream.tasks.find(candidate => taskTabs(candidate).some(tab => tab.id === tabId))
        if (!task) continue
        return this.deliveryTargetOf(project, task, tabId)
      }
    }
    return null
  }

  private deliveryTargetOf(project: Project, task: Task, promptTabId?: string): DeliveryTarget | null {
    // SSH projects keep request_secret only: their processes run on another machine. A server's
    // project seen from its desktop runs there too, with the server's own delivery.
    if (project.ssh || project.host || isShellCommandProject(project)) return null
    const tabs = taskTabs(task)
    const promptTab = promptTabId && tabs.some(tab => tab.id === promptTabId) ? promptTabId : tabs[0]?.id
    return { projectId: project.id, taskId: task.id, worktree: taskDirectory(project, task), ...(promptTab ? { promptTabId: promptTab } : {}) }
  }

  /** A stream command's run: its task's secrets, or the stream's own (`stream-<id>`, in the stream's folder) without one. */
  private async streamRunEnv(project: Project, stream: Stream, task: Task | undefined): Promise<Record<string, string>> {
    const target: DeliveryTarget | null = task
      ? this.deliveryTargetOf(project, task)
      : project.ssh || project.host
        ? null
        : { projectId: project.id, taskId: streamDeliveryId(stream.id), worktree: streamDirectory(project, stream) }
    return target ? this.taskSecrets.env(target) : {}
  }

  /** The chat tabs a delivery's notice goes to. */
  private tabsOfDeliveryTarget(target: DeliveryTarget): string[] {
    const project = this.projectsStore.peek().projects.find(p => p.id === target.projectId)
    const task = findTaskInProject(project, target.taskId)
    return task ? taskTabs(task).filter(tab => isChatTabType(tab.type)).map(tab => tab.id) : []
  }

  /** Every id delivery may have a dir for now: each task's, and each stream's own. */
  private liveDeliveryIds(data: ProjectsData = this.projectsStore.peek()): Set<string> {
    const ids = new Set<string>()
    for (const project of data.projects) {
      for (const stream of project.streams ?? []) {
        ids.add(streamDeliveryId(stream.id))
        for (const task of stream.tasks) ids.add(task.id)
      }
    }
    return ids
  }

  /**
   * At start: v1 remembered secrets move into the project store (desktop), values
   * are learned for redaction, and what gone tasks left is swept.
   */
  private startTaskSecrets(): void {
    try {
      const { migrated } = this.projectSecrets.migrateLegacy()
      if (migrated > 0) this.logDebug(`projectSecrets migrated=${migrated}`)
    } catch (err) {
      this.logDebug(`projectSecrets migrate error=${err instanceof Error ? err.message : String(err)}`)
    }
    // Only when there is something: reading it can raise a Keychain prompt.
    if (this.projectSecrets.projectIds().length > 0) {
      try {
        this.secretRequests.learnSaved()
      } catch (err) {
        this.logDebug(`secretsLearn error=${err instanceof Error ? err.message : String(err)}`)
      }
    }
    this.taskSecrets.sweep(this.liveDeliveryIds())
  }

  /** A task (or stream) that leaves the data, however it went, has its secrets taken away; one moved to another project gives up the old one's. */
  private forgetSecretsOfVanishedTasks(): void {
    let before = this.liveDeliveryIds()
    const projectsOf = (data: ProjectsData): Map<string, string> =>
      new Map(data.projects.flatMap(project => projectTasks(project).map(task => [task.id, project.id] as const)))
    let projectOf = projectsOf(this.projectsStore.peek())
    this.projectsStore.subscribe((data) => {
      const nowOf = projectsOf(data)
      for (const id of movedTaskIds(projectOf, nowOf)) {
        this.taskSecrets.movedProject(id)
        this.secretRequests.cancelTask(id)
      }
      projectOf = nowOf
      const now = this.liveDeliveryIds(data)
      for (const id of vanishedDeliveryIds(before, now)) {
        this.taskSecrets.forget(id)
        // A Confirm each use prompt waits on the task, not on a tab that closes with it (a terminal's doesn't cancel it).
        this.secretRequests.cancelTask(id)
      }
      before = now
    })
  }

  private async answerHook(endpoint: string, tabId: string, body: Record<string, unknown>): Promise<string | undefined> {
    switch (endpoint) {
      case 'session-start': {
        const context = this.agentContext(tabId)
        return context ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }) : undefined
      }
      case 'context':
        return this.agentContext(tabId) ?? undefined
      case 'land':
      case 'update':
        return this.landForAgent(endpoint, tabId, typeof body.summary === 'string' ? body.summary : undefined)
      default:
        return undefined
    }
  }

  /**
   * A task's agent asking DevTool to land its worktree into the stream (the
   * task stays open on the new tip) or to rebase it onto the stream's tip. A
   * stopped landing is picked up again instead, once the agent has resolved it.
   * The answer is a line for the agent to read.
   */
  private async landForAgent(endpoint: 'land' | 'update', tabId: string, summary: string | undefined): Promise<string> {
    for (const project of this.projectsStore.peek().projects) {
      for (const stream of project.streams ?? []) {
        const task = stream.tasks.find(candidate => taskTabs(candidate).some(tab => tab.id === tabId))
        if (!task) continue
        // An SSH project's agent reaches this server through the reverse tunnel; its tasks never land.
        if (project.ssh) return 'DevTool does not land tasks of SSH projects.'
        if (!task.workspace) return 'This task has no worktree of its own, so there is nothing for DevTool to land: its commits are already on the branch it works on.'
        if (endpoint === 'land' && !task.delegatedFrom?.parentBranch) return 'Only the user or DevTool Autopilot can land into a stream.'
        if (endpoint === 'land' && autopilotActive(task) && reviewOf(task.autopilot).reviewers.length > 0) {
          return 'This task is reviewed before it lands. End your turn when the work is finished: DevTool has it reviewed, then lands it.'
        }
        if (task.landing && (task.landing.intent === 'update') !== (endpoint === 'update')) {
          return 'A different operation is pending. Finish it in DevTool first.'
        }
        const target = task.workspace.baseBranch
        this.logDebug(`agentLanding endpoint=${endpoint} task=${task.id}`)
        const result = task.landing
          ? await this.taskLanding.retryLanding(project.id, task.id, { byAgent: true })
          : endpoint === 'land'
            ? await this.taskLanding.landTask(project.id, task.id, { keepWorktree: true, summary, byAgent: true })
            : await this.taskLanding.updateFromStream(project.id, task.id, { byAgent: true })
        switch (result.status) {
          case 'landed': return `Landed: ${target} now has this task's work as one commit, and this worktree is on that new tip.`
          case 'updated': return `Updated: this branch is now rebased onto the tip of ${target}.`
          case 'nothing': return endpoint === 'land' ? `Nothing to land: ${target} already has everything on this branch.` : `Already up to date with ${target}.`
          case 'conflict': return `Stopped on conflicts in: ${result.files.join(', ')}. Resolve them in this worktree (edit, git add, GIT_EDITOR=true git rebase --continue), then make the same call again.`
          case 'blocked': return `Blocked: ${result.message} The user has uncommitted changes in ${target}'s checkout touching ${result.files.join(', ')}. Tell the user; try again once they are committed.`
          case 'failed': return `Failed: ${result.error}`
          default: return `DevTool answered: ${result.status}`
        }
      }
    }
    return 'DevTool has no task for this agent.'
  }

  /**
   * One hook event, from a terminal tab's curl (hook server) or a chat tab's SDK
   * process (in-process). Each has two consumers: the windows, which draw the
   * status dot for the tabs they mount, and the activity registry, which is what
   * the phone's inbox and the sidebar's activity line read.
   */
  private handleHook(endpoint: string, tabId: string, raw: Record<string, unknown>): void {
    // A secret the agent repeats in its reply must not reach the Inbox or the phone.
    const body = redactDeep(raw, this.secretRequests.redactionList())
    const event = typeof body.hook_event_name === 'string' ? body.hook_event_name : ''
    const before = this.activityRegistry.getStatus(tabId)
    const prior = this.activityRegistry.getActivity(tabId)
    this.dispatchHook(endpoint, tabId, body)
    this.finishedMarks.hook(tabId, body)
    this.logBackgroundFlip(tabId, event, before, (prior?.subagents ?? 0) + (prior?.background ?? 0) > 0)
    if (endpoint === 'stopped') void this.taskTitles.turnEnded(tabId)
  }

  /**
   * Debug log for the "a sub-agent or background shell runs but the task shows as
   * not working" reports: every subagent / background-level event, and any status
   * flip while a subagent or background task is (or just was) live, with the counts
   * behind it. Stop zeroes the subagent count, hence `hadLive`.
   */
  private logBackgroundFlip(tabId: string, event: string, before: TabStatusValue, hadLive: boolean): void {
    const after = this.activityRegistry.getStatus(tabId)
    const activity = this.activityRegistry.getActivity(tabId)
    const subagents = activity?.subagents ?? 0
    const background = activity?.background ?? 0
    const lifecycle = event === 'SubagentStart' || event === 'SubagentStop' || event === 'DevtoolBackgroundTasks'
    if (!lifecycle && (before === after || (!hadLive && subagents === 0 && background === 0))) return
    const tasks = (activity?.backgroundTasks ?? []).map((task) => `${task.type}:${JSON.stringify(task.label)}`).join(',')
    const turn = activity?.turnStartedAt !== undefined ? 'open' : 'ended'
    this.logDebug(`agentBackground tab=${tabId} event=${event || 'unknown'} status=${before ?? 'idle'}->${after ?? 'idle'} turn=${turn} subagents=${subagents} background=${background}${tasks ? ` tasks=[${tasks}]` : ''}`)
  }

  private dispatchHook(endpoint: string, tabId: string, body: Record<string, unknown>): void {
    if (this.keyInterrupts.hook(tabId, body)) {
      this.activityRegistry.working(tabId)
      this.broadcastToAttachedClients(tabId, 'hook-working', tabId)
    }
    switch (endpoint) {
      case 'session-start':
        this.activityRegistry.touch(tabId)
        this.recordAgentActivity(tabId, body)
        this.broadcastToAttachedClients(tabId, 'hook-session-start', tabId, body)
        return
      case 'working':
        this.activityRegistry.working(tabId)
        this.recordAgentActivity(tabId, body)
        this.broadcastToAttachedClients(tabId, 'hook-working', tabId)
        return
      case 'stopped':
        this.activityRegistry.stopped(tabId)
        this.recordAgentActivity(tabId, body)
        this.broadcastToAttachedClients(tabId, 'hook-stopped', tabId, this.activityRegistry.backgroundTasks(tabId))
        return
      case 'notification':
        this.activityRegistry.notification(tabId, body)
        this.recordAgentActivity(tabId, body)
        this.broadcastToAttachedClients(tabId, 'hook-notification', tabId, body)
        return
      default: {
        // Everything else Claude reports (tools, permission dialogs, API failures,
        // subagents, compaction). `hook-activity` is sent even without a status
        // change, because any hook proves the agent is alive (the stale-working timer).
        const update = this.recordAgentActivity(tabId, body)
        const statusEvent = update?.statusEvent ?? null
        if (statusEvent) this.activityRegistry.statusEvent(tabId, statusEvent)
        this.broadcastToAttachedClients(tabId, 'hook-activity', tabId, statusEvent)
      }
    }
  }

  /**
   * The tokens the agents spent in a project's folder and its worktrees on this
   * host. A project nested in another's folder counts its own sessions, not the
   * outer one. Null when its sessions live elsewhere (SSH) or there are none (shell command).
   */
  private async projectTokenUsage(projectId: string): Promise<TokenUsageReport | null> {
    const projects = this.projectsStore.peek().projects
    const project = projects.find(p => p.id === projectId)
    if (!project || isRemoteProject(project) || isShellCommandProject(project) || project.host) return null
    await this.tokenUsage.refresh()
    const roots = allowedLocalRoots([project])
    const others = allowedLocalRoots(projects.filter(p => p.id !== projectId))
    return { rows: this.tokenUsage.rowsFor(roots, others), scannedAt: this.tokenUsage.scannedAt }
  }

  private suggestTaskName(prompt: string, agent: AiTabType | null): Promise<string | null> {
    return suggestTaskName(redactDeep(prompt, this.secretRequests.redactionList()), this.taskNamerDeps(agent))
  }

  private taskNamerDeps(agent: AiTabType | null): TaskNamerDeps {
    return {
      agent: agent && this.agentEnabled(agent) ? agent : null,
      executable: () => agent && findAgentCli(agentCommandFor(agent, this.config), getShellEnv()),
      env: () => getShellEnv(),
      log: (message) => this.logDebug(message)
    }
  }

  /**
   * Install and run commands the user's `claude` suggests for the project (main's
   * folder) or, with `streamId`, for that stream's folder, told what the stream
   * already gets from the project. `current` is what the editor holds now. Nothing
   * is saved: the editor shows them for the user to check.
   */
  suggestRunCommands(projectId: string, streamId: string | undefined, current: SuggestedRunCommand[]): Promise<RunCommandSuggestResult> {
    const fail = (error: string): Promise<RunCommandSuggestResult> => Promise.resolve({ ok: false, error })
    if (!this.isServer && !this.config.enableClaude) return fail('Claude is turned off in Settings')
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    if (!project) return fail('The project is gone')
    if (isShellCommandProject(project)) return fail('A shell-command project runs one command')
    if (isRemoteProject(project)) return fail('Not available for SSH projects yet')
    const stream = streamId ? project.streams.find(s => s.id === streamId) : findMainStream(project)
    if (streamId && !stream) return fail('The stream is gone')
    // Main's commands are the project's; another stream's add to them.
    const forStream = !!stream && stream !== findMainStream(project)
    return suggestRunCommands({
      dir: streamDirectory(project, stream),
      current,
      inherited: forStream ? projectRunCommands(project).map(({ name, command }) => ({ name, command })) : undefined
    }, {
      executable: () => resolveAgentCommand(agentCommandOverride('claude', this.config).trim() || 'claude'),
      env: () => getShellEnv(),
      log: (message) => this.logDebug(message)
    })
  }

  /** Main-made tasks (a phone's `task.new`, the queue): retitled once a title comes back. */
  private nameTaskInBackground(projectId: string, taskId: string, prompt: string): void {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    const task = findTaskInProject(project, taskId)
    if (!task || !shouldSuggestTaskName(task)) return
    const from = task.name
    const marked = markAutoTitle(this.projectsStore.peek(), taskId, from)
    if (marked !== this.projectsStore.peek()) this.commitProjects(marked)
    const tabs = taskTabs(task)
    const tab = tabs.find(t => t.id === task.mainTabId) ?? tabs.find(t => agentOfTab(t.type))
    void this.suggestTaskName(prompt, tab ? agentOfTab(tab.type) : null).then((name) => {
      if (!name) return
      const data = this.projectsStore.peek()
      const next = renameTaskIfStill(data, taskId, from, name)
      if (next !== data) this.commitProjects(next)
    })
  }

  private createChatManager(): ClaudeChatManager {
    return new ClaudeChatManager({
      artifacts: this.artifacts,
      sendToClient: (clientId, channel, ...args) => this.clients.send(clientId, channel, ...args),
      agentContext: (tabId) => this.agentContext(tabId),
      taskEnv: (tabId) => this.taskEnv(tabId),
      mcpEndpoint: (tabId) => this.mcpEndpoint(tabId),
      redact: (event, match) => redactDeep(event, this.secretRequests.redactionList(), match),
      resolveLocalClaude: () => resolveAgentCommand(agentCommandOverride('claude', this.config).trim() || 'claude'),
      vibeAutoTrust: () => this.config.vibeAutoTrust,
      resolveLocalAgent: (agent) => {
        const command = agentCommandFor(agent, this.config)
        return resolveAgentCommand(agent === 'vibe' ? vibeAcpCommand(command) : command)
      },
      wrapSpawn: (file, args) => conptySpawnArgv(file, args, { env: getShellEnv() }),
      localEnv: () => getShellEnv(),
      // A chat spawns a fresh remote process per session, so check the master
      // actually reaches the host first: a stale one fails the spawn with 255.
      ensureSsh: (projectId, sshConfig) => this.ensureSshConnected(projectId, sshConfig, { verify: true }),
      remoteCommand: (projectId, sshConfig, cwd, claudeArgs, env) => ({
        file: this.sshManager.getSshCommand(),
        args: this.sshManager.buildStdioSpawnArgs(projectId, sshConfig, 'claude', claudeArgs, env, cwd)
      }),
      canRunMasked: (tabId, name, value) => {
        const target = this.deliveryTargetOfTab(tabId)
        return !!target && this.taskSecrets.canRunMasked(target, name, value)
      },
      bashSpawn: async (config, command, tabId) => {
        if (config.sshConfig && config.projectId) {
          return {
            file: this.sshManager.getSshCommand(),
            args: this.sshManager.buildStdioSpawnArgs(config.projectId, config.sshConfig, 'bash', ['-c', command], {}, config.cwd)
          }
        }
        const env = { ...getShellEnv(), ...(await this.secretEnvOfTab(tabId)) }
        const shell = process.platform === 'win32'
          ? findGitBashExe() ?? 'bash.exe'
          : env.SHELL || '/bin/sh'
        return { file: shell, args: ['-c', command], cwd: config.cwd, env }
      },
      claudeSpawn: async (config, args, tabId) => {
        if (config.sshConfig && config.projectId) {
          return {
            file: this.sshManager.getSshCommand(),
            args: this.sshManager.buildStdioSpawnArgs(config.projectId, config.sshConfig, 'claude', args, {}, config.cwd)
          }
        }
        const file = resolveAgentCommand(agentCommandOverride('claude', this.config).trim() || 'claude')
        return { file, args, cwd: config.cwd, env: { ...getShellEnv(), ...(await this.secretEnvOfTab(tabId)) } }
      },
      remoteExec: (projectId, sshConfig, script) => this.remoteExec(projectId, sshConfig, script),
      onSessionId: (tabId, previous, sessionId) => {
        const data = this.projectsStore.peek()
        for (const project of data.projects) {
          for (const task of projectTasks(project)) {
            const tab = taskTabs(task).find(t => t.id === tabId)
            if (!tab) continue
            if (tab.sessionId !== previous || !isChatTabType(tab.type)) return
            this.commitProjects({
              ...data,
              projects: data.projects.map(p => p !== project ? p :
                mapTaskInProject(p, task.id, t => patchTabInTask(t, tabId, { sessionId })))
            })
            return
          }
        }
      },
      onHook: (tabId, body) => {
        const event = typeof body.hook_event_name === 'string' ? body.hook_event_name : ''
        this.handleHook(hookEndpointFor(event), tabId, body)
      },
      onPromptResolved: (tabId, prompt) => {
        this.handleHook('activity', tabId, { hook_event_name: 'DevtoolPromptResolved', tool_use_id: prompt.toolUseId })
      },
      onProcessChange: (tabId, running, error) => {
        // A fresh process says nothing about the old one's status; an ended one is
        // 'exited' only when it died on its own — a chat restarts on the next send.
        if (running || !error) this.activityRegistry.reset(tabId)
        else this.activityRegistry.exited(tabId)
        this.broadcastAgentActivity(tabId)
      },
      log: (message) => this.logDebug(message),
      loginRemote: this.remoteClients,
      ...(this.remoteClients || !this.env.openExternal ? {} : { openExternal: (url: string) => this.env.openExternal?.(url) }),
      forkChat: async (tabId) => {
        const owner = this.projectsStore.peek().projects.flatMap(p => p.streams.flatMap(st => st.tasks.map(t => ({ p, t }))))
          .find(({ t }) => taskTabs(t).some(tab => tab.id === tabId))
        if (!owner) return { ok: false, error: 'This chat belongs to no task.' }
        const forked = await this.forkTask(owner.p.id, owner.t.id, tabId, null)
        return forked.ok ? { ok: true, name: forked.name } : forked
      }
    })
  }

  private async ensureSshConnected(projectId: string, sshConfig: SshConfig, options?: { verify?: boolean }): Promise<void> {
    if (this.sshManager.getStatus(projectId) === 'connected') {
      if (!options?.verify || await this.sshManager.verifyConnection(projectId, sshConfig)) return
    }
    await this.sshManager.connect(projectId, sshConfig, { tunnel: this.getProjectTunnel(projectId) ?? null })
    this.sshManager.startHealthChecks(projectId, sshConfig)
  }

  /** The host's IPC handlers, on whatever registrar the caller serves (a desktop's ipcMain). */
  registerIpcHandlers(ipc: IpcRegistrar): void {
    const log = (message: string) => this.logDebug(message)
    const resolveRoot = (dir: string) => this.resolveAllowedDirectory(dir)

    registerAppStateHandlers(ipc, {
      projectsStore: this.projectsStore,
      notesStore: this.notesStore,
      paletteFrecency: this.paletteFrecencyStorage,
      getAgentActivity: () => this.activityRegistry.getActivitySnapshot(),
      getTabStatuses: () => this.hostTabStatuses(),
      restartTabs: (clientId, tabIds) => this.restartTabs(clientId, tabIds),
      reportTabStatus: (clientId, tabId, status) => {
        this.statusReporters.set(tabId, clientId)
        this.activityRegistry.reported(tabId, status)
      },
      setDirtyTabs: (clientId, tabIds) => {
        if (tabIds.length === 0) this.dirtyTabsByClient.delete(clientId)
        else this.dirtyTabsByClient.set(clientId, new Set(tabIds))
      },
      backupProjects: () => this.storage.backupProjectsOnStartup(),
      getConfig: () => this.config,
      applyConfig: (patch) => this.applyConfig(patch),
      log
    })

    registerSshHandlers(ipc, {
      sshManager: () => this.sshManager,
      getProjectTunnel: (projectId) => this.getProjectTunnel(projectId)
    })

    // A project moving away starts no tab and takes no prompt (host-move/host-moves.ts).
    const tabIpc = guardMovingTabs(ipc, (tabId, always) => this.moves.tabStartRefusal(tabId, always))
    registerAgentHandlers(tabIpc, {
      sshManager: () => this.sshManager,
      hookInjector: () => this.hookInjector,
      codexSessionManager: this.codexSessionManager,
      chatManager: () => this.chatManager,
      onChatInterrupt: (tabId) => this.autopilot.interrupted(tabId),
      ensureSshConnected: (projectId, sshConfig) => this.ensureSshConnected(projectId, sshConfig),
      cleanupRemoteHooks: (projectId, sshConfig, remoteDir, tabId) =>
        this.cleanupRemoteHooks(projectId, sshConfig, remoteDir, tabId),
      forgetActivity: (tabId) => {
        this.statusReporters.delete(tabId)
        this.keyInterrupts.forget(tabId)
        this.activityRegistry.remove(tabId)
        this.secretRequests.cancelTab(tabId)
        this.broadcastAgentActivity(tabId)
      },
      reapTab: (tabId) => { void reapTabProcesses(tabId, log) },
      assertAllowedDirectory: resolveRoot
    })

    registerTerminalHandlers(tabIpc, { ptySessions: this.ptySessions, log, prepareEnv: async (tabId) => { await this.secretEnvOfTab(tabId) } })
    // A project moving away takes no run, schedule, stream or archive change from a window either.
    const projectIpc = guardMovingProjects(ipc, (projectId) => this.moves.frozenReason(projectId))
    registerStreamRunHandlers(projectIpc, {
      streamRuns: this.streamRuns,
      ptySessions: this.ptySessions,
      suggestCommands: (projectId, streamId, current) => this.suggestRunCommands(projectId, streamId, current)
    })

    registerProjectDirsHandlers(ipc, {
      getProjects: () => this.projectsStore.peek().projects,
      projectsDir: () => this.projectsDir(),
      setProjectsDir: (projectsDir) => this.applyConfig({ projectsDir }),
      git: this.gitRunner,
      trashItem: (fullPath) => (this.env.trashItem ?? freedesktopTrash)(fullPath),
      checkRename: (projectId, options) => checkProjectRename(this.renameDeps(), projectId, options),
      rename: (projectId, options) => renameProject(this.renameDeps(), projectId, options)
    })

    registerWorkspaceHandlers(projectIpc, {
      ...this.workspaceGit(),
      deleteWorkspace: (request) => this.deleteWorkspace(request),
      send: (clientId, channel, ...args) => this.clients.send(clientId, channel, ...args)
    })

    registerArchiveHandlers(projectIpc, {
      archive: this.archiveStorage,
      broadcastChanged: (projectId) => {
        this.clients.broadcast('archive-changed', projectId)
        // A window takes a closed task out of the projects first: tasks after it look for it here.
        this.queuedTasks.poke()
      },
      deleteScrollback: (tabId) => this.scrollbackStorage.delete(tabId),
      readCodexTranscript: async (threadId) => {
        const env = getShellEnv()
        const items = await readCodexTranscript({
          // Codex stores threads by id. The archived worktree may already be gone.
          cwd: os.homedir(),
          executable: resolveAgentCommand(agentCommandFor('codex', this.config)),
          env,
          wrap: (file, args) => conptySpawnArgv(file, args, { env }),
          log: (message) => this.logDebug(message)
        }, threadId)
        return redactDeep(items, this.secretRequests.redactionList())
      },
      readTranscript: async (sessionId, cwd, projectId, sshConfig) => {
        if (projectId && sshConfig) {
          await this.ensureSshConnected(projectId, sshConfig)
          return readRemoteTranscript(sessionId, (script) => this.remoteExec(projectId, sshConfig, script))
        }
        return readLocalTranscript(sessionId, cwd)
      }
    })

    registerFileBrowserHandlers(ipc, { resolveRoot })
    registerGitHandlers(ipc, { resolveRoot })
    registerNotebookHandlers(ipc, {
      startKernel: (tabId, projectId, cwd, override) => this.startNotebookKernel(tabId, projectId, cwd, override),
      execute: (tabId, requestId, code, cellId) => this.notebookKernels.execute(tabId, requestId, code, cellId),
      interrupt: (tabId) => this.notebookKernels.interrupt(tabId),
      shutdown: (tabId) => this.shutdownNotebookKernel(tabId),
      listCondaEnvs: () => listCondaEnvs({}, { force: true })
    })
    registerMobileHandlers(ipc, { mobile: () => this.mobileService })
    const externalMcp = this.externalMcp
    if (externalMcp) registerExternalMcpHandlers(ipc, { externalMcp: () => externalMcp })
    // A server answers its desktops' MCP access for its own projects (protocol/SERVER.md §16).
    registerForwardedMcpHandler(ipc, { answer: (tool, args, mode) => answerForwardedTool(tool, args, mode, this.externalMcpDeps()) })
    registerHostMobileHandlers(ipc, { mobile: () => this.mobileService })
    registerTaskWorktreeHandlers(ipc, { taskWorktrees: this.taskWorktrees })
    registerTaskForkHandlers(ipc, { forkTask: (projectId, taskId, tabId, messageUuid) => this.forkTask(projectId, taskId, tabId, messageUuid) })
    registerTaskDraftHandlers(ipc, { startDraftTask: (projectId, taskId, prompt) => this.startDraftTask(projectId, taskId, prompt) })
    registerTaskPlanHandlers(projectIpc, {
      addStep: (projectId, req) => this.addPlanStep(projectId, req),
      editStep: (projectId, taskId, edit) => this.editPlanStep(projectId, taskId, edit),
      reviewAgain: (_projectId, taskId) => this.autopilot.reviewAgain(taskId)
    })
    registerTaskLandingHandlers(ipc, {
      taskLanding: this.taskLanding,
      closeChildTasks: (projectId, taskId, action) => this.closeChildTasks(projectId, taskId, action),
      mergeStream: (projectId, streamId) => mergeStream({
        projects: this.projectsStore,
        runner: this.gitRunner,
        log: (message) => this.logDebug(message)
      }, projectId, streamId),
      fixStreamMerge: (projectId, streamId, files) => startStreamMergeFix(this.streamMergeFixDeps(), projectId, streamId, files),
      unblockStreamMerge: (projectId, streamId, checkoutStreamId, files) =>
        startStreamMergeUnblock(this.streamMergeFixDeps(), projectId, streamId, checkoutStreamId, files),
      pushStream: (projectId, streamId) => this.pushStream(projectId, streamId),
      streamPushStatus: (projectId, streamId) => streamPushStatus({ projects: this.projectsStore, runner: this.gitRunner }, projectId, streamId),
      streamUnpushed: (projectId, streamId) => streamUnpushed({ projects: this.projectsStore, runner: this.gitRunner }, projectId, streamId),
      fetchRemotes: (projectId, force) => this.fetchRemotes(projectId, force)
    })
    registerPromptQueueHandlers(ipc, { promptQueue: this.promptQueue })
    registerScheduleHandlers(projectIpc, {
      update: (projectId, req) => {
        const result = this.updateSchedule(projectId, req)
        return result.ok ? result : { ok: false, error: result.error }
      },
      run: (projectId, scheduleId) => this.runScheduleNow(projectId, scheduleId)
    })
    registerTaskNameHandlers(ipc, {
      suggest: (prompt, agent) => this.suggestTaskName(prompt, agent),
      titles: (projectId, taskId) => this.taskTitles.choices(projectId, taskId)
    })
    registerSecretHandlers(ipc, {
      requests: { list: () => this.allSecretRequests(), answer: (id, answer) => this.secretRequests.answer(id, answer) }
    })
    registerProjectSecretHandlers(projectIpc, this.projectSecretsIpcDeps())
    registerStreamPrsHandlers(ipc, {
      get: (projectId) => this.streamPrs.get(projectId),
      refresh: (projectId) => this.streamPrs.refresh(projectId),
      compare: (projectId, key) => this.streamPrs.compare(projectId, key)
    })
    registerTokenUsageHandlers(ipc, { projectUsage: (projectId) => this.projectTokenUsage(projectId) })
    // A server answers its own logins (its desktop merges them); a desktop every one it knows.
    // A server keeps its ChatGPT logins to their own channel: an older desktop would take them for Claude's.
    registerPlanLimitsHandlers(ipc, {
      accounts: () => this.isServer ? this.planLimits.own('claude') : this.planLimits.accounts(),
      ...(this.isServer ? { codexAccounts: () => this.planLimits.own('codex') } : {})
    })
    registerClaudeModelsHandlers(ipc, { list: () => this.claudeModels.list(), geminiList: () => this.geminiModels.list(), vibeList: () => this.vibeModels.list(), codexList: () => this.codexModelOptions() })
    // A server answers its own machine (its desktop merges it); a desktop every host it knows.
    registerTaskUsageHandlers(ipc, { snapshot: () => this.isServer ? this.taskUsage.own() : this.taskUsage.snapshot() })
    ipc.handle('loop-shot-read', [v.string({ max: 80 }), v.string({ max: 120 })], (_ctx, taskId, file) => this.loopEvidence.read(taskId, file))
    registerOutputStyleHandlers(ipc, {
      set: (outputStyle) => { if (this.config.outputStyle !== outputStyle) this.applyConfig({ outputStyle }) }
    })
    registerHostFsHandlers(ipc, {
      send: (clientId, channel, ...args) => this.clients.send(clientId, channel, ...args),
      env: () => getShellEnv()
    })
    registerHostAgentHandlers(ipc, {
      detect: () => detectAgentClis({ env: getShellEnv(), config: this.config }),
      refreshEnv: () => this.refreshLoginEnv()
    })
    registerHostSshHandlers(ipc, { isServer: this.isServer })
    registerHostMoveHandlers(ipc, { moves: () => this.moves })
  }

  /**
   * Run the login shell again and take its env, as at startup: an installer that
   * added to the PATH (`~/.local/bin` exists now, a profile line) is seen by new
   * tabs, chats and the agent detection from here on. Running tabs keep theirs.
   */
  async refreshLoginEnv(): Promise<{ path: string }> {
    await resolveShellEnv()
    const path = getShellEnv().PATH ?? ''
    this.logDebug(`loginEnv refreshed path=${path}`)
    return { path }
  }

  /**
   * A renderer-supplied local directory, accepted only when it is (inside) a
   * known local project or one of its task worktrees; returns its real path.
   */
  resolveAllowedDirectory(dir: string): Promise<string> {
    return resolveAllowedDirectory(dir, allowedLocalRoots(this.projectsStore.peek().projects))
  }

  /**
   * End these tabs' processes (a PTY keeps its scrollback) and tell every client but
   * `clientId`, which already let go of them, to drop its copy: each then mounts
   * them again in the task's new directory and spawns there.
   */
  private restartTabs(clientId: string, tabIds: string[]): void {
    for (const tabId of tabIds) {
      if (this.ptySessions.has(tabId)) this.ptySessions.kill(tabId)
      this.chatManager.close(tabId)
    }
    for (const id of this.clients.clientIds()) {
      if (id !== clientId) this.clients.send(id, 'tabs-restart', { tabIds })
    }
  }

  /** What renaming a project with its folder reads and does on this host (project-rename.ts). */
  private renameDeps(): ProjectRenameDeps {
    return {
      peek: () => this.projectsStore.peek(),
      commit: (data) => { this.commitProjects(data) },
      statusOf: (tabId) => this.activityRegistry.getStatus(tabId),
      isLive: (tabId) => this.ptySessions.has(tabId) || this.chatManager.has(tabId),
      dirtyTabIds: () => this.getDirtyTabIds(),
      taskBusy: (taskId) => this.taskLanding.isBusy(taskId) || this.taskWorktrees.isBusy(taskId),
      stopTabs: (tabIds) => {
        for (const tabId of tabIds) {
          if (this.ptySessions.has(tabId)) this.ptySessions.kill(tabId)
          this.chatManager.close(tabId)
        }
      },
      announceRestart: (tabIds) => {
        if (tabIds.length > 0) this.clients.broadcast('tabs-restart', { tabIds: [...tabIds] })
      },
      archive: {
        load: (projectId) => this.archiveStorage.load(projectId),
        update: (projectId, fn) => {
          const next = this.archiveStorage.update(projectId, fn)
          this.clients.broadcast('archive-changed', projectId)
          return next
        }
      },
      git: this.gitRunner,
      moveAgentHistory: (from, to, known) => moveAgentHistory(from, to, known)
    }
  }

  /**
   * Settings → Projects folder, where New project makes folders. A server has
   * no Settings screen of its own to start from, so it falls back to `~/code`.
   */
  private projectsDir(): string {
    return this.config.projectsDir || (this.isServer ? path.join(os.homedir(), 'code') : '')
  }

  /** Settings → Set up worktrees without asking; read before the config loads, so it defaults to on. */
  private autoWorktreeSetup(): boolean {
    return this.config?.autoWorktreeSetup !== false
  }

  /**
   * Something may be using the stream worktree's packages: a run command
   * running in the stream's folder, or a task that works in that folder with
   * tabs open. A stale `node_modules` there is then not reinstalled under it.
   */
  private streamFolderBusy(projectId: string, streamId: string): boolean {
    const project = this.projectsStore.peek().projects.find(p => p.id === projectId)
    const stream = project?.streams.find(s => s.id === streamId)
    if (!project || !stream) return false
    const dir = streamDirectory(project, stream)
    const running = this.streamRuns.statesOfStream(streamId).some(run => {
      if (run.status !== 'running') return false
      const task = run.taskId ? stream.tasks.find(t => t.id === run.taskId) : undefined
      return !task || taskDirectory(project, task) === dir
    })
    return running || stream.tasks.some(task => task.sharesStreamWorktree && taskTabs(task).length > 0)
  }

  private applyConfig(patch: Partial<AppConfig>): void {
    const retention = this.config.doneRetentionDays
    this.config = { ...this.config, ...patch }
    this.agyLimits.setEnabled(!this.isServer && this.config.enableGemini)
    this.vibeLimits.setEnabled(!this.isServer && this.config.enableVibe)
    if (this.config.doneRetentionDays !== retention) this.scheduleDonePrune(0)
    this.storage.saveConfig(this.config)
    setPortableNodeDir(this.config.portableNodeDir)
    this.sleepBlocker.update()
    this.clients.broadcast('config-updated', clone(this.config))
    for (const listener of [...this.configListeners]) {
      try {
        listener(this.config)
      } catch (err) {
        this.logDebug(`configListener error=${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  /** Behind the `workspace-delete` IPC; without `force` it is the pre-flight. */
  /** What the workspace IPC handlers need for git, local or over SSH. */
  private workspaceGit() {
    return {
      workspaceManager: this.workspaceManager,
      remoteWorkspaceManager: this.remoteWorkspaceManager,
      ensureSshConnected: (projectId: string, sshConfig: SshConfig) => this.ensureSshConnected(projectId, sshConfig),
      socketPath: (projectId: string) => this.sshManager.getSocketPath(projectId)
    }
  }

  /** The New stream dialog's git calls, for a phone's `stream.new` and `branches.list`: the same functions its IPC runs. */
  private streamGit(): StreamGit {
    const git = this.workspaceGit()
    return {
      listBranches: (target) => listWorkspaceBranches(git, target),
      createWorkspace: (request) => createWorkspace(git, request)
    }
  }

  private async deleteWorkspace(request: WorkspaceDeleteRequest): Promise<WorkspaceDeleteResult> {
    if (request.sshConfig && request.projectId) {
      await this.ensureSshConnected(request.projectId, request.sshConfig)
      return this.remoteWorkspaceManager.delete(this.sshManager.getSocketPath(request.projectId), {
        ...request,
        projectId: request.projectId,
        sshConfig: request.sshConfig
      })
    }
    return this.workspaceManager.delete(request)
  }

  /** Release a tab's remote hook injection, running the remote script for the last owner. */
  private async cleanupRemoteHooks(
    projectId: string,
    sshConfig: SshConfig,
    remoteDir: string | undefined,
    tabId: string
  ): Promise<void> {
    const effectiveRemoteDir = remoteDir || sshConfig.remoteDir
    const isLast = this.hookInjector.remoteCleanup(projectId, effectiveRemoteDir, tabId)
    if (!isLast) return

    if (this.sshManager.getStatus(projectId) !== 'connected') return
    const cleanupScript = this.hookInjector.buildRemoteCleanupScript(effectiveRemoteDir)
    const cleanupArgs = [
      '-S', this.sshManager.getSocketPath(projectId),
      `${sshConfig.username}@${sshConfig.host}`,
      cleanupScript
    ]
    try {
      await execFileAsync(this.sshManager.getSshCommand(), cleanupArgs, { timeout: 5000 })
    } catch {
      // Best-effort cleanup
    }
  }

  private logDebug(message: string): void {
    this.env.log(message)
  }

  /**
   * Fold a hook body into the tab's activity and push it to every window — the
   * sidebar lists tasks that are not mounted in the window showing them.
   */
  private recordAgentActivity(tabId: string, body: Record<string, unknown>): ActivityUpdate | null {
    const update = this.activityRegistry.applyHook(tabId, body)
    if (update) this.clients.broadcast('agent-activity', tabId, update.activity)
    return update
  }

  /**
   * A tab's status as main has it, to every window: one that doesn't mount the tab
   * (a task the queue or a phone started, or one open in another window) has no
   * other way to see it. Sent only when the status changed, not on every hook.
   */
  private broadcastTabStatus(tabId: string): void {
    const status = this.activityRegistry.getStatus(tabId)
    if (this.sentTabStatuses.has(tabId) && this.sentTabStatuses.get(tabId) === status) return
    const entry: HostTabStatus = { status, since: this.activityRegistry.getSince(tabId) }
    // A removed tab is forgotten here too.
    if (entry.since === null) this.sentTabStatuses.delete(tabId)
    else this.sentTabStatuses.set(tabId, status)
    this.clients.broadcast('tab-host-status', tabId, entry)
  }

  private hostTabStatuses(): Record<string, HostTabStatus> {
    const since = this.activityRegistry.getSinceSnapshot()
    return Object.fromEntries(Object.entries(this.activityRegistry.getSnapshot())
      .map(([tabId, status]): [string, HostTabStatus] => [tabId, { status, since: since[tabId] ?? null }]))
  }

  private broadcastAgentActivity(tabId: string): void {
    this.clients.broadcast('agent-activity', tabId, this.activityRegistry.getActivity(tabId))
  }

  /** Local PTYs only. Remote tabs run on the SSH host, which has its own python. */
  private condaEnvForLocalProject(projectId?: string): CondaEnvInfo | undefined {
    if (!projectId) return undefined
    const project = this.projectsStore.peek().projects.find((item) => item.id === projectId)
    if (!project) return undefined
    const resolved = resolveProjectCondaEnv(project)
    if (!resolved) {
      if (project.condaEnvName?.trim() || project.condaEnvPrefix?.trim()) {
        this.logDebug(
          `condaEnv missing name=${project.condaEnvName ?? ''} prefix=${project.condaEnvPrefix ?? ''} projectId=${projectId}`
        )
      }
      return undefined
    }
    this.logDebug(`condaEnv name=${resolved.name} prefix=${resolved.prefix} projectId=${projectId}`)
    return resolved
  }

  /** Cancels a start still waiting on the conda lookup, then stops a running kernel. */
  private shutdownNotebookKernel(tabId: string): void {
    this.pendingNotebookStarts.delete(tabId)
    this.notebookKernels.shutdown(tabId)
  }

  private async startNotebookKernel(
    tabId: string,
    projectId: string,
    cwd: string,
    condaOverride?: NotebookKernelCondaOverride | null
  ): Promise<{ error?: string; code?: string }> {
    const fail = (code: string, message: string): { error: string; code: string } => {
      this.clients.broadcast('notebook-kernel-event', tabId, { event: 'fail', code, message })
      return { error: message, code }
    }
    const project = this.projectsStore.peek().projects.find((item) => item.id === projectId)
    if (!project) return { error: 'Project not found.', code: 'no-project' }
    if (isRemoteProject(project)) return fail('remote', NOTEBOOK_ERROR_REMOTE)
    if (isShellCommandProject(project)) return fail('shell-project', NOTEBOOK_ERROR_SHELL_PROJECT)
    const cwdResult = resolveNotebookKernelCwd(cwd, notebookAllowedCwdRoots(project))
    if (!cwdResult.ok) return fail('cwd', cwdResult.error)
    const override = condaOverride
      ? { condaEnvName: condaOverride.name, condaEnvPrefix: condaOverride.prefix }
      : null
    const hasOverride = !!(override?.condaEnvName?.trim() || override?.condaEnvPrefix?.trim())
    const token = ++this.notebookStartCounter
    this.pendingNotebookStarts.set(tabId, token)
    // Override: live conda list only. No override: existing project-default resolve.
    const listedEnvs = hasOverride ? await listCondaEnvsForNotebookKernel() : []
    // The tab was closed (or a newer start began) while conda was listing envs.
    if (this.pendingNotebookStarts.get(tabId) !== token) return {}
    this.pendingNotebookStarts.delete(tabId)
    const projectResolved = hasOverride ? null : resolveProjectCondaEnv(project)
    const resolved = resolveNotebookKernelCondaEnv(override, project, listedEnvs, projectResolved, process.platform)
    if (!resolved.ok) return fail(resolved.code, resolved.error)
    const condaEnv = resolved.env ?? undefined
    this.logDebug(
      `notebookKernelStart tabId=${tabId} projectId=${projectId} cwd=${cwdResult.cwd} conda=${condaEnv?.name ?? ''} prefix=${condaEnv?.prefix ?? ''}`
    )
    return this.notebookKernels.start(tabId, condaEnv, cwdResult.cwd)
  }

  private getProjectTunnel(projectId: string): TunnelConfig | undefined {
    return this.projectsStore.peek().projects.find((project) => project.id === projectId)?.tunnel
  }

  private broadcastToAttachedClients(tabId: string, channel: string, ...args: unknown[]): void {
    const clientIds = this.ptySessions.attachedClients(tabId) ?? this.chatManager?.attachedClients(tabId)
    if (!clientIds) return
    for (const clientId of clientIds) this.clients.send(clientId, channel, ...args)
  }
}
