/**
 * Which host serves each host IPC channel on a desktop (plan step 6): this
 * desktop's own HostServices, or the DevTool server a project lives on. The
 * router (`host-router.ts`) reads the route key out of the call's arguments; the
 * server then runs the same channel with the same arguments as that window
 * (protocol/SERVER.md §5).
 *
 * Every channel `HostServices.registerIpcHandlers` registers needs an entry
 * (`tests/host-router.test.ts` checks it, and the router refuses to register one
 * without), so a new channel can't silently skip routing.
 */

/** Where in a call's arguments the route key is. */
export type RouteKey =
  /** `args[i]` is a project id (optional: absent means this desktop). */
  | { project: number }
  /** `args[i][field]` is a project id. */
  | { projectField: [number, string] }
  /** `args[i]` is a task id. */
  | { task: number }
  /** `args[i]` is a tab id. */
  | { tab: number }
  /** `args[i]` names the host itself: `local`, or a server id (also a projects source). */
  | { host: number }

export type HostRoute =
  /** Always this desktop (its config, notes, SSH, phones). */
  | 'local'
  /** The desktop answers itself, merging every source (`load-projects`). */
  | 'desktop'
  /**
   * This desktop and every online server; the answers (records keyed by tab or
   * task id) are merged, each server's keeping only the ids it owns.
   */
  | { merge: 'tabs' | 'tasks' }
  /**
   * The first key that names a known project, task or tab picks the host; none
   * means this desktop. Tab and task keys are remembered for the host found, so
   * a tab keeps its host after it leaves the data (closing it still reaches it).
   * An id this desktop owns always routes here; an id two servers claim, nowhere but here.
   * `remote`: `call` (default) runs the channel there; `skip` answers
   * `skipAnswer` without calling; `custom` hands it to a desktop handler.
   * `pin`: `set` pins the tab (the route's tab key) to the host found by its
   * project, so later tab-keyed calls and the server's pushes for it can't be
   * redirected by projects data; `clear` unpins it (the process ends).
   */
  | { by: RouteKey[]; remote?: 'call' | 'skip' | 'custom'; skipAnswer?: unknown; pin?: 'set' | 'clear' }
  /**
   * `args[i]` is a list of tab ids: each host gets its own part. `everyServer`:
   * every online server is called, with an empty list if it has none (a window's
   * dirty tabs: an empty list clears what it reported before).
   */
  | { splitTabs: number; everyServer?: boolean }

const tab0: HostRoute = { by: [{ tab: 0 }] }
const task0: HostRoute = { by: [{ task: 0 }] }
const project0: HostRoute = { by: [{ project: 0 }] }
const projectAt = (i: number): HostRoute => ({ by: [{ project: i }] })
const workspaceRequest: HostRoute = { by: [{ projectField: [0, 'projectId'] }] }

export const HOST_ROUTES: Readonly<Record<string, HostRoute>> = {
  // app state (ipc/app-state.ts)
  'load-projects': 'desktop',
  'save-projects': { by: [{ host: 0 }], remote: 'custom' },
  'save-projects-slice': 'local',
  'get-agent-activity': { merge: 'tabs' },
  'get-tab-statuses': { merge: 'tabs' },
  'report-dirty-tabs': { splitTabs: 0, everyServer: true },
  'tabs-restart': { splitTabs: 0 },
  'report-tab-status': tab0,
  'backup-projects-now': 'local',
  'load-config': 'local',
  'save-config': 'local',
  'notes-load': 'local',
  'notes-save': 'local',
  'palette-frecency:load': 'local',
  'palette-frecency:save': 'local',

  // SSH projects are this desktop's (ipc/ssh.ts)
  'ssh-connect': 'local',
  'ssh-status': 'local',
  'ssh-set-tunnel': 'local',
  'ssh-tunnel-status': 'local',

  // agents and chats (ipc/agents.ts)
  'hooks-inject': { by: [{ project: 2 }, { tab: 1 }] },
  'hooks-cleanup': { by: [{ project: 2 }, { tab: 1 }] },
  'hooks-cleanup-remote': 'local',
  'codex-read-session': projectAt(2),
  'claude-session-exists': projectAt(2),
  'task-move-prepare': projectAt(4),
  'chat-attach': { by: [{ projectField: [1, 'projectId'] }, { tab: 0 }], pin: 'set' },
  'chat-detach': tab0,
  'chat-reveal-secret': tab0,
  // A server chat's images are scaled down here first (desktop-routing.ts).
  'chat-send': { by: [{ tab: 0 }], remote: 'custom' },
  'chat-queue': tab0,
  'chat-bash': tab0,
  'chat-review-masked': tab0,
  'chat-run-reviewed': tab0,
  'chat-login': tab0,
  'chat-login-code': tab0,
  'chat-login-dismiss': tab0,
  'chat-logout': tab0,
  'chat-side-question': tab0,
  'chat-interrupt': tab0,
  'chat-stop-task': tab0,
  'chat-background-task': tab0,
  'chat-respond': tab0,
  'chat-artifact-manifest': tab0,
  'chat-artifact-file': tab0,
  'chat-set-model': tab0,
  'chat-set-mode': tab0,
  'chat-set-effort': tab0,
  'chat-set-service-tier': tab0,
  'chat-stop': tab0,
  'chat-close': { by: [{ tab: 0 }], pin: 'clear' },
  'chat-list-files': projectAt(1),
  'chat-permissions-read': projectAt(1),
  'chat-permissions-update': projectAt(5),
  'chat-plugins-list': projectAt(1),
  'chat-plugins-change': projectAt(4),
  'chat-plugins-reload': tab0,
  'chat-codex': tab0,
  'chat-codex-permissions': tab0,
  'chat-codex-permissions-change': tab0,
  'chat-codex-plugins': tab0,
  'chat-codex-plugins-search': tab0,
  'chat-codex-plugins-change': tab0,

  // terminals (ipc/terminals.ts)
  'scrollback-save': tab0,
  'scrollback-load': tab0,
  'scrollback-delete': tab0,
  // A window's unload saves every xterm it shows; a server tab's PTY keeps its own scrollback.
  'scrollback-save-sync': { by: [{ tab: 0 }], remote: 'skip', skipAnswer: true },
  'pty-spawn': { by: [{ project: 7 }, { tab: 0 }], pin: 'set' },
  'pty-write': tab0,
  'pty-resize': tab0,
  'pty-kill': { by: [{ tab: 0 }], pin: 'clear' },

  // a stream's app run (ipc/stream-runs.ts)
  'stream-run-control': project0,
  'stream-run-states': project0,
  'stream-run-attach': { by: [{ project: 0 }, { tab: 1 }], pin: 'set' },
  'stream-run-detach': tab0,
  'run-commands-suggest': project0,

  // workspaces (ipc/workspaces.ts)
  'workspace-list-branches': workspaceRequest,
  'workspace-create': workspaceRequest,
  'workspace-create-cancel': workspaceRequest,
  'workspace-delete': workspaceRequest,
  'workspace-restore': workspaceRequest,

  // archive (ipc/archive.ts)
  'archive-load': project0,
  'archive-add-tasks': project0,
  'archive-add-stream': project0,
  'archive-remove': project0,
  'archive-delete-tabs': { splitTabs: 0 },
  'archive-codex-transcript': projectAt(1),
  'archive-transcript': projectAt(2),

  // file browser and git (ipc/file-browser.ts, ipc/git.ts): the project id is the last argument
  'fb-read-directory': projectAt(2),
  'fb-read-file': projectAt(2),
  'fb-write-file': projectAt(3),
  'fb-create-file': projectAt(3),
  'fb-create-directory': projectAt(3),
  'fb-rename': projectAt(3),
  'fb-delete': projectAt(2),
  'git-project-posture': projectAt(1),
  'git-commit-history': projectAt(1),
  'git-branch-graph': projectAt(3),
  'git-task-diff-summary': projectAt(2),
  'fb-git-status': projectAt(1),
  'fb-git-diff': projectAt(2),
  'fb-git-stage': projectAt(3),
  'fb-git-unstage': projectAt(3),
  'fb-git-discard': projectAt(3),
  'fb-git-pull': projectAt(2),
  'fb-git-commit': projectAt(3),
  'fb-git-push': projectAt(2),

  // notebooks and conda (ipc/notebooks.ts)
  'conda-list-envs': project0,
  'notebook-kernel-start': { by: [{ project: 1 }, { tab: 0 }], pin: 'set' },
  'notebook-kernel-execute': tab0,
  'notebook-kernel-interrupt': tab0,
  'notebook-kernel-restart': { by: [{ project: 1 }, { tab: 0 }], pin: 'set' },
  'notebook-kernel-shutdown': { by: [{ tab: 0 }], pin: 'clear' },

  // phones pair with this desktop
  'mobile-get-state': 'local',
  'mobile-set-enabled': 'local',
  'mobile-set-relay-url': 'local',
  'mobile-start-pairing': 'local',
  'mobile-cancel-pairing': 'local',
  'mobile-accept': 'local',
  'mobile-reject': 'local',
  'mobile-revoke': 'local',
  // Settings › MCP access: this desktop's MCP server for other apps here (a server has none)
  'external-mcp-get-state': 'local',
  'external-mcp-set-enabled': 'local',
  'external-mcp-set-port': 'local',
  'external-mcp-set-mode': 'local',
  'external-mcp-new-token': 'local',
  // A desktop's MCP access calls it on its servers directly (protocol/SERVER.md §16); no window does.
  'external-mcp-tool': 'local',
  // a server's phones (Settings › Servers › Pair a phone): the first argument names the host
  'server-mobile-get-state': { by: [{ host: 0 }] },
  'server-mobile-start-pairing': { by: [{ host: 0 }] },
  'server-mobile-cancel-pairing': { by: [{ host: 0 }] },
  'server-mobile-accept': { by: [{ host: 0 }] },
  'server-mobile-reject': { by: [{ host: 0 }] },
  'server-mobile-revoke': { by: [{ host: 0 }] },

  // task worktrees and landing (ipc/task-worktrees.ts, ipc/task-landing.ts)
  'task-worktree-ensure': project0,
  'task-worktree-decide': task0,
  'task-worktree-cancel': task0,
  'task-worktree-dismiss': task0,
  'task-worktree-setup-offer': task0,
  'task-worktree-states': { merge: 'tasks' },
  'stream-worktree-setup-run': project0,
  'task-land': project0,
  'task-fork': project0,
  'task-draft-start': project0,
  // the Plan card (ipc/task-plan.ts)
  'plan-step-add': project0,
  'plan-step-edit': project0,
  'task-review-again': project0,
  'task-landing-retry': project0,
  'task-landing-set-aside': project0,
  'task-landing-abort': project0,
  'task-landing-fix': project0,
  'task-update-from-stream': project0,
  'task-stream-ahead': project0,
  'task-landing-preview': project0,
  'stream-merge': project0,
  'stream-merge-fix': project0,
  'stream-merge-unblock': project0,
  'stream-push': project0,
  'stream-push-status': project0,
  'stream-unpushed': project0,
  'project-fetch-remotes': project0,
  // streams' PRs and CI (ipc/stream-prs.ts): a server asks GitHub with its own gh login
  'stream-prs-get': project0,
  'stream-prs-refresh': project0,
  'stream-prs-compare': project0,
  // Project Home's queue (ipc/prompt-queue.ts)
  'prompt-queue-run': project0,
  // schedules (ipc/schedules.ts): a server project's schedules are its server's to run
  'schedule-update': project0,
  'schedule-run': project0,
  'task-worktree-close': project0,
  'task-worktree-release': project0,
  'task-close-children': project0,
  // token usage per project (ipc/token-usage.ts): the host it lives on read its agents' sessions
  'token-usage-project': project0,
  // This desktop's tracker already holds its servers' logins.
  'plan-limits-get': 'local',
  'codex-limits-get': 'local',
  // the models Claude Code last offered here (ipc/claude-models.ts): the New task box's list
  'claude-models-get': 'local',
  'gemini-models-get': 'local',
  'vibe-models-get': 'local',
  'codex-models-get': 'local',
  // CPU and memory per tab (ipc/task-usage.ts): this desktop's usage already holds its servers'.
  'task-usage-get': 'local',
  'loop-shot-read': task0,
  // the response style (ipc/output-style.ts): a desktop sets it on its servers itself, never routed
  'output-style-set': 'local',
  // a task's title from its first prompt (ipc/task-names.ts): use the desktop's selected agent
  'task-name-suggest': 'local',
  // titles from its conversation: the host that has the agent's session
  'task-title-choices': project0,
  // an agent's request_secret prompts (ipc/secrets.ts): this desktop's list already holds its servers'
  // (DesktopRouting folds them in); an answer goes to the host of the request's tab (the third argument).
  'secret-requests-get': 'local',
  'secret-answer': { by: [{ tab: 2 }], remote: 'custom' },
  // a project's secrets (ipc/project-secrets.ts): on the host that owns the project, which alone
  // can decrypt them; the switches are each host's own, named by the first argument (`local` or a server id)
  'project-secrets-list': project0,
  'project-secrets-set-value': project0,
  'project-secrets-set-file': project0,
  'project-secrets-delete': project0,
  'project-secrets-set-confirm': project0,
  'project-secrets-sensitivity': project0,
  'project-secrets-import-candidates': project0,
  'project-secrets-import': project0,
  'project-secrets-settings-get': { by: [{ host: 0 }] },
  'project-secrets-settings-set': { by: [{ host: 0 }] },

  // adding a server project (ipc/host-fs.ts): the first argument names the host
  'server-list-dirs': { by: [{ host: 0 }] },
  // a project's own folder (ipc/project-dirs.ts)
  'project-dirs:missing': { by: [{ host: 0 }] },
  'project-dirs:folder': { by: [{ host: 0 }] },
  'project-dirs:set-folder': { by: [{ host: 0 }] },
  'project-dirs:create': { by: [{ host: 0 }] },
  'project-dirs:trash': project0,
  'project-dirs:rename-check': project0,
  'project-dirs:rename': project0,
  'server-discover-repos': { by: [{ host: 0 }] },
  'server-clone-repo': { by: [{ host: 0 }] },

  // agent CLIs on a host, and its login env after an install (ipc/host-agents.ts): the first argument names the host
  'host-agent-clis': { by: [{ host: 0 }] },
  'host-refresh-env': { by: [{ host: 0 }] },

  // Open in IDE's key on a server (ipc/host-ssh.ts): the desktop's main calls these, never a window
  'host-ssh-authorize-key': { by: [{ host: 0 }] },
  'host-ssh-revoke-key': { by: [{ host: 0 }] },

  // Moving a project between hosts (ipc/host-move.ts, protocol/SERVER.md §14): the desktop's
  // orchestrator calls a server's as its main client and drives its own in process. A window
  // never routes them by project: here they reach this desktop's host, which refuses windows.
  'move-scan': 'local',
  'move-probe': 'local',
  'move-quiesce': 'local',
  'move-release': 'local',
  'move-pack': 'local',
  'move-staged-bytes': 'local',
  'move-apply': 'local',
  'move-status': 'local',
  'move-result': 'local',
  'move-abort': 'local',
  'move-finish-source': 'local',
  'move-cleanup': 'local',
  'move-leftovers': 'local',
  'move-leftover-delete': 'local',
  'move-kem-key': 'local',
  'move-public-key': 'local'
}

/**
 * What a desktop does with each push from a server (`event` messages). Only
 * these channels are forwarded, and only about what that server owns; anything
 * else is dropped and logged. A server's pushes about its own settings, phones
 * and SSH never reach the windows, nor anything about this desktop's tabs.
 *
 * - `projects`: taken into ServerProjects as that server's source, whatever
 *   source the push names.
 * - `pinned-tab`: args[0] is a tab pinned to that server (it spawned or
 *   attached there: terminal output, chat events, kernel events).
 * - `server-tab`: args[0] is a tab of that server (pinned there, or only that
 *   server's data has it): hooks and agent activity.
 * - `server-task`: args[0] is a task only that server's data has.
 * - `server-project`: args[0] is a project only that server's data has.
 * - `removal`: args[0] is `{projectId, taskId, tabIds}` of that server's project;
 *   tab ids it doesn't own are left out.
 * - `tab-list`: args[0] is `{tabIds}`, cut down to that server's tabs.
 * - `own-window`: to the one window it names, never a broadcast (a clone's progress).
 * - `server-self`: about the server itself (its phones). Windows get it with the
 *   id of the server it came from in front, `(serverId, ...args)`, so a server
 *   only ever speaks for itself.
 */
export type ServerEventScope =
  | 'projects'
  | 'pinned-tab'
  | 'server-tab'
  | 'server-task'
  | 'server-project'
  | 'removal'
  | 'tab-list'
  | 'own-window'
  | 'server-self'

export const SERVER_EVENTS: Readonly<Record<string, ServerEventScope>> = {
  'projects-updated': 'projects',
  'pty-data': 'pinned-tab',
  'pty-exit': 'pinned-tab',
  'pty-size-sync': 'pinned-tab',
  'chat-event': 'pinned-tab',
  'notebook-kernel-event': 'pinned-tab',
  'hook-session-start': 'server-tab',
  'hook-working': 'server-tab',
  'hook-stopped': 'server-tab',
  'hook-notification': 'server-tab',
  'hook-activity': 'server-tab',
  'agent-activity': 'server-tab',
  'tab-host-status': 'server-tab',
  'task-worktree-state': 'server-task',
  'task-landing-state': 'server-task',
  'archive-changed': 'server-project',
  'stream-run-state': 'server-project',
  'stream-pushed': 'server-project',
  'stream-prs-changed': 'server-project',
  'tasks-removed': 'removal',
  'tabs-removed': 'removal',
  'tabs-restart': 'tab-list',
  'server-clone-progress': 'own-window',
  'workspace-create-progress': 'own-window',
  'server-mobile-state-changed': 'server-self'
}

/**
 * Pushes a server sends that are about it alone (its config, notes, SSH): never
 * forwarded. A server's phones reach windows as `server-mobile-state-changed`;
 * `mobile-state-changed` is a desktop's own Settings › Mobile.
 */
export const SERVER_PRIVATE_EVENTS: readonly string[] = [
  'config-updated',
  'notes-updated',
  'mobile-state-changed',
  'external-mcp-state-changed',
  // DesktopRouting folds it into this desktop's own list.
  'server-plan-limits-changed',
  // A desktop's own windows' list; a server sends its logins as server-plan-limits-changed.
  'plan-limits-changed',
  // A desktop lists the models its own Claude offers.
  'claude-models-changed',
  'gemini-models-changed',
  'vibe-models-changed',
  'codex-models-changed',
  // A desktop's own windows' view; a server sends its machine as server-task-usage-changed.
  'task-usage-changed',
  // DesktopRouting folds it into this desktop's usage.
  'server-task-usage-changed',
  'ssh-status-changed',
  'ssh-tunnel-status-changed',
  // A desktop's own windows' list; a server sends its prompts as server-secret-requests-changed.
  'secret-requests-changed',
  // DesktopRouting folds it into this desktop's list.
  'server-secret-requests-changed',
  // A move's progress on that server: the desktop's move orchestrator follows it (ServerHub.onEvent).
  'move-progress'
]
