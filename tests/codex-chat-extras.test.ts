import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { composerCommands, emptyChatState, reduceChat, type ChatEvent, type ChatTask } from '../src/shared/claude-chat'
import { ClaudeChatManager, type ChatManagerDeps, type ChatTabConfig } from '../src/main/claude-chat/chat-manager'
import { CodexWork, agentPathName } from '../src/main/agent-chat/codex-tasks'
import { codexHistoryRows, codexItemRows } from '../src/main/agent-chat/codex-translate'
import { CodexPlugins } from '../src/main/agent-chat/codex-plugins'
import {
  applyExtrasChange,
  codexDefaultEdits,
  codexEffectivePermissions,
  codexPermissionDefaults,
  codexPermissionParams,
  codexProfiles,
  codexSandboxPolicy,
  describeSandbox,
  normalizeReviewer,
  normalizeRoot,
  parseCodexPermissionsChange,
  type CodexPermissionExtras
} from '../src/shared/codex-permissions'
import {
  codexInstallMessage,
  codexInstallTarget,
  codexPluginCatalog,
  codexSearchResults,
  mergeCodexSearch,
  parseCodexPluginChange
} from '../src/shared/codex-plugins'
import { chatCommands, codexPermissionsView } from '../src/main/mobile/chat-bridge'
import { viewTasks } from '../src/main/mobile/chat-view'
import { parseChatCodexPermissionsResult, parseChatCodexPermissionsUpdateParams } from '../protocol/ts/chat-messages'

const NONE: CodexPermissionExtras = { networkAccess: false, writableRoots: [] }

describe('codex permissions', () => {
  it('builds the sandbox from the mode, with network and extra folders only in the workspace sandbox', () => {
    expect(codexSandboxPolicy('read-only', '/p', { networkAccess: true, writableRoots: ['/x'] })).toEqual({ type: 'readOnly', networkAccess: false })
    expect(codexSandboxPolicy('full-access', '/p')).toEqual({ type: 'dangerFullAccess' })
    expect(codexSandboxPolicy('ask', '/p', { networkAccess: true, writableRoots: ['/x', '/p'] })).toEqual({
      type: 'workspaceWrite', writableRoots: ['/p', '/x'], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false
    })
  })

  it('sends the reviewer when set, and a profile instead of the sandbox', () => {
    expect(codexPermissionParams('auto', '/p', NONE)).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'workspaceWrite' } })
    expect(codexPermissionParams('auto', '/p', NONE)).not.toHaveProperty('approvalsReviewer')
    const params = codexPermissionParams('ask', '/p', { ...NONE, reviewer: 'auto_review', profile: 'locked' })
    expect(params).toEqual({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', permissions: 'locked' })
  })

  it('applies one change at a time, and says when nothing changes', () => {
    expect(applyExtrasChange(NONE, { kind: 'network', enabled: false })).toBeNull()
    expect(applyExtrasChange(NONE, { kind: 'network', enabled: true })).toEqual({ ...NONE, networkAccess: true })
    const added = applyExtrasChange(NONE, { kind: 'writable-root', path: '/data/', action: 'add' })
    expect(added?.writableRoots).toEqual(['/data'])
    expect(applyExtrasChange(added!, { kind: 'writable-root', path: '/data', action: 'add' })).toBeNull()
    expect(applyExtrasChange(added!, { kind: 'writable-root', path: '/data', action: 'remove' })?.writableRoots).toEqual([])
    expect(() => applyExtrasChange(NONE, { kind: 'writable-root', path: 'relative/dir', action: 'add' })).toThrow(/absolute/)
    expect(applyExtrasChange(NONE, { kind: 'reviewer', reviewer: 'auto_review' })?.reviewer).toBe('auto_review')
    expect(applyExtrasChange({ ...NONE, profile: 'p' }, { kind: 'profile', profile: null })).toEqual(NONE)
    expect(applyExtrasChange(NONE, { kind: 'mode', mode: 'ask' })).toBeNull()
  })

  it('reads the defaults, the user config file and what an admin locks', () => {
    const defaults = codexPermissionDefaults({
      config: { approvals_reviewer: 'guardian_subagent', sandbox_workspace_write: { network_access: true, writable_roots: ['/a', 3] }, approval_policy: 'on-request' },
      origins: { approvals_reviewer: { name: { type: 'enterpriseManaged', id: 'x', name: 'IT' } }, approval_policy: { name: { type: 'user', file: '/u/config.toml' } } },
      layers: [{ name: { type: 'user', file: '/u/config.toml', profile: null } }, { name: { type: 'user', file: '/u/work.toml', profile: 'work' } }]
    })
    expect(defaults).toEqual({ reviewer: 'auto_review', networkAccess: true, writableRoots: ['/a'], approvalPolicy: 'on-request', configPath: '/u/config.toml', locked: ['approvals_reviewer'] })
    expect(codexPermissionDefaults(null)).toEqual({ networkAccess: false, writableRoots: [], locked: [] })
  })

  it('lists named profiles only, and reads the thread settings Codex reports', () => {
    expect(codexProfiles({ data: [{ id: ':workspace', allowed: true }, { id: 'ci', description: 'CI box', allowed: false }, { id: 'x' }] })).toEqual([
      { id: 'ci', description: 'CI box', allowed: false },
      { id: 'x', allowed: true }
    ])
    const effective = codexEffectivePermissions({ approvalPolicy: { granular: {} }, approvalsReviewer: 'user', sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/p', '/q'], networkAccess: true }, activePermissionProfile: { id: ':workspace' } })
    expect(effective).toEqual({ approvalPolicy: 'granular', sandbox: 'workspaceWrite', networkAccess: true, writableRoots: ['/p', '/q'], reviewer: 'user', profile: ':workspace' })
    expect(describeSandbox(effective, '/p')).toBe('Project folder + 1 more, with network')
    expect(describeSandbox({ sandbox: 'workspaceWrite', writableRoots: ['/x'] })).toBe('Project folder + 1 more, no network')
    // thread/start's result names the sandbox `sandbox`.
    expect(codexEffectivePermissions({ sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' })).toEqual({ approvalPolicy: 'never', sandbox: 'readOnly', networkAccess: false })
  })

  it('saves the reviewer, network and folders as defaults', () => {
    expect(codexDefaultEdits({ networkAccess: true, writableRoots: ['/a'] }, 'user')).toEqual([
      { keyPath: 'approvals_reviewer', value: 'user', mergeStrategy: 'replace' },
      { keyPath: 'sandbox_workspace_write.network_access', value: true, mergeStrategy: 'replace' },
      { keyPath: 'sandbox_workspace_write.writable_roots', value: ['/a'], mergeStrategy: 'replace' }
    ])
  })

  it('checks changes from the wire', () => {
    expect(parseCodexPermissionsChange({ kind: 'reviewer', reviewer: 'guardian_subagent' })).toEqual({ kind: 'reviewer', reviewer: 'auto_review' })
    expect(parseCodexPermissionsChange({ kind: 'profile', profile: null })).toEqual({ kind: 'profile', profile: null })
    expect(parseCodexPermissionsChange({ kind: 'save-defaults' })).toEqual({ kind: 'save-defaults' })
    for (const bad of [null, {}, { kind: 'reviewer', reviewer: 'boss' }, { kind: 'network', enabled: 'yes' }, { kind: 'writable-root', path: ' ', action: 'add' }, { kind: 'writable-root', path: '/a', action: 'toggle' }]) {
      expect(() => parseCodexPermissionsChange(bad), JSON.stringify(bad)).toThrow()
    }
    expect(normalizeReviewer('nobody')).toBeUndefined()
    expect(normalizeRoot('C:\\work\\')).toBe('C:\\work')
    expect(normalizeRoot('/')).toBe('/')
  })
})

const LIST = {
  featuredPluginIds: ['beta@local-m'],
  marketplaceLoadErrors: [{ marketplacePath: '/m', message: 'broken.json' }],
  marketplaces: [
    {
      name: 'local-m', path: '/m/marketplace.json', interface: { displayName: 'Local' },
      plugins: [
        { id: 'alpha@local-m', name: 'alpha', installed: true, enabled: true, availability: 'AVAILABLE', installPolicy: 'AVAILABLE', interface: { displayName: 'Alpha', shortDescription: 'First' } },
        { id: 'beta@local-m', name: 'beta', installed: false, enabled: false, availability: 'AVAILABLE', installPolicy: 'AVAILABLE', interface: null },
        { id: 'gamma@local-m', name: 'gamma', installed: false, availability: 'DISABLED_BY_ADMIN', installPolicy: 'NOT_AVAILABLE' }
      ]
    },
    { name: 'mine', path: '/mine/marketplace.json', interface: null, plugins: [] }
  ]
}
const INSTALLED = {
  marketplaces: [
    { name: 'local-m', path: '/m/marketplace.json', plugins: [{ id: 'alpha@local-m', name: 'alpha', installed: true, enabled: false, localVersion: '1.2', installPolicy: 'INSTALLED_BY_DEFAULT', interface: { displayName: 'Alpha' } }] },
    { name: 'openai-curated-remote', path: null, plugins: [{ id: 'gh@openai-curated-remote', name: 'gh', installed: true, enabled: true, disabledReason: 'plan_not_eligible', interface: { displayName: 'GitHub' } }] }
  ]
}

describe('codex plugins', () => {
  it('builds the catalog: installed, installable plugins featured first, marketplaces', () => {
    const { catalog, targets } = codexPluginCatalog(LIST, INSTALLED, ['mine', 'openai-bundled'])
    expect(catalog.installed).toEqual([
      { id: 'alpha@local-m', name: 'Alpha', marketplace: 'local-m', version: '1.2', scope: 'user', enabled: false, notes: ['Installed by default'] },
      { id: 'gh@openai-curated-remote', name: 'GitHub', marketplace: 'openai-curated-remote', scope: 'user', enabled: true, notes: ['Not in your ChatGPT plan'] }
    ])
    expect(catalog.available.map((p) => p.id)).toEqual(['beta@local-m', 'alpha@local-m'])
    expect(catalog.marketplaces).toEqual([
      { name: 'local-m', displayName: 'Local', path: '/m/marketplace.json', pluginCount: 3, removable: false },
      { name: 'mine', path: '/mine/marketplace.json', pluginCount: 0, removable: true }
    ])
    expect(catalog.loadErrors).toEqual(['broken.json'])
    expect(targets.get('beta@local-m')).toEqual({ pluginName: 'beta', marketplacePath: '/m/marketplace.json' })
    expect(targets.get('gh@openai-curated-remote')).toEqual({ pluginName: 'gh', remoteMarketplaceName: 'openai-curated-remote' })
  })

  it('merges the remote search after the local matches, and finds where to install from', () => {
    const { catalog, targets } = codexPluginCatalog(LIST, INSTALLED)
    const remote = codexSearchResults({ data: [
      { plugin: { id: 'betamax@openai-curated-remote', name: 'betamax', availability: 'AVAILABLE', installPolicy: 'AVAILABLE', interface: { displayName: 'Betamax', shortDescription: 'Tapes' } }, marketplaceName: 'openai-curated-remote', marketplacePath: null },
      { plugin: { id: 'beta@local-m', name: 'beta', availability: 'AVAILABLE' }, marketplaceName: 'local-m', marketplacePath: '/m/marketplace.json' }
    ] }, targets)
    const merged = mergeCodexSearch(catalog, 'beta', remote)
    expect(merged.map((p) => [p.id, p.installed])).toEqual([['beta@local-m', false], ['betamax@openai-curated-remote', false]])
    expect(codexInstallTarget('betamax@openai-curated-remote', targets, catalog.marketplaces)).toEqual({ pluginName: 'betamax', remoteMarketplaceName: 'openai-curated-remote' })
    expect(codexInstallTarget('new@mine', new Map(), [{ name: 'mine', path: '/mine/m.json', pluginCount: 0, removable: true }])).toEqual({ pluginName: 'new', marketplacePath: '/mine/m.json' })
    expect(codexInstallMessage({ appsNeedingAuth: [{ name: 'Linear' }] })).toBe('Connect Linear in ChatGPT before Codex can use it.')
    expect(codexInstallMessage({ appsNeedingAuth: [] })).toBeUndefined()
  })

  it('counts a plugin installed from the sibling catalog as installed, and upgrades only git marketplaces', () => {
    const { catalog } = codexPluginCatalog(
      { marketplaces: [{ name: 'openai-curated', path: '/c', plugins: [{ id: 'gh@openai-curated', name: 'gh', availability: 'AVAILABLE' }] }, { name: 'team', path: '/t', plugins: [] }] },
      INSTALLED,
      ['team'],
      ['team']
    )
    expect(mergeCodexSearch(catalog, '', []).find((p) => p.id === 'gh@openai-curated')?.installed).toBe(true)
    expect(catalog.marketplaces.find((m) => m.name === 'team')).toMatchObject({ removable: true, upgradable: true })
  })

  it('checks changes from the wire', () => {
    expect(parseCodexPluginChange({ kind: 'plugin', action: 'install', id: 'a@b' })).toEqual({ kind: 'plugin', action: 'install', id: 'a@b' })
    expect(parseCodexPluginChange({ kind: 'marketplace-add', source: ' owner/repo ', ref: '' })).toEqual({ kind: 'marketplace-add', source: 'owner/repo' })
    expect(parseCodexPluginChange({ kind: 'marketplace-upgrade' })).toEqual({ kind: 'marketplace-upgrade' })
    for (const bad of [{ kind: 'plugin', action: 'nuke', id: 'a' }, { kind: 'plugin', action: 'install', id: '../x' }, { kind: 'marketplace-add', source: 'has space' }, { kind: 'marketplace-remove', name: '-x' }]) {
      expect(() => parseCodexPluginChange(bad), JSON.stringify(bad)).toThrow()
    }
  })

  it('runs changes through app-server and keeps the catalog for a minute', async () => {
    const calls: [string, unknown][] = []
    let now = 0
    const request = async (method: string, params: unknown): Promise<unknown> => {
      calls.push([method, params])
      switch (method) {
        case 'plugin/list': return LIST
        case 'plugin/installed': return INSTALLED
        case 'config/read': return { config: { marketplaces: { mine: {} } } }
        case 'plugin/install': return { appsNeedingAuth: [] }
        case 'marketplace/add': return { marketplaceName: 'mine', alreadyAdded: true }
        default: return {}
      }
    }
    const plugins = new CodexPlugins(request, '/p', () => now)
    await plugins.catalog()
    await plugins.catalog()
    expect(calls.filter(([m]) => m === 'plugin/list')).toHaveLength(1)
    expect(calls[0]).toEqual(['plugin/list', { cwds: ['/p'], marketplaceKinds: ['local'] }])
    now = 61_000
    await plugins.catalog()
    expect(calls.filter(([m]) => m === 'plugin/list')).toHaveLength(2)

    calls.length = 0
    await plugins.change({ kind: 'plugin', action: 'install', id: 'beta@local-m' })
    expect(calls).toContainEqual(['plugin/install', { pluginName: 'beta', marketplacePath: '/m/marketplace.json' }])
    await plugins.change({ kind: 'plugin', action: 'disable', id: 'alpha@local-m' })
    expect(calls).toContainEqual(['config/batchWrite', { edits: [{ keyPath: 'plugins', value: { 'alpha@local-m': { enabled: false } }, mergeStrategy: 'upsert' }], reloadUserConfig: true }])
    await plugins.change({ kind: 'plugin', action: 'uninstall', id: 'alpha@local-m' })
    expect(calls).toContainEqual(['plugin/uninstall', { pluginId: 'alpha@local-m' }])
    expect(await plugins.change({ kind: 'marketplace-add', source: 'o/r' })).toEqual({ message: 'mine was already added.' })
  })
})

describe('codex running work', () => {
  const at = 1000

  it('turns a sub-agent into a task and an Agent row, counting its tool calls', () => {
    const work = new CodexWork(() => 'main')
    const started = work.mainItem({ type: 'subAgentActivity', id: 'call-1', kind: 'started', agentThreadId: 'c1', agentPath: '/root/scout' }, at)
    expect(started?.tasks[0]).toMatchObject({ id: 'agent:c1', kind: 'subagent', description: 'scout', background: true, status: 'running', toolUseId: 'call-1' })
    expect(started?.rows[0]).toMatchObject({ id: 'call-1', name: 'Agent', status: 'running', label: 'Agent · scout' })
    // The started item completing is not the agent finishing.
    expect(work.mainItem({ type: 'subAgentActivity', id: 'call-1', kind: 'started', agentThreadId: 'c1', agentPath: '/root/scout' }, at)?.tasks[0].status).toBe('running')
    expect(work.mainItem({ type: 'agentMessage', id: 'm' }, at)).toBeNull()
    expect(work.takeUndescribed()).toEqual(['c1'])
    expect(work.takeUndescribed()).toEqual([])

    work.child('turn/started', { threadId: 'c1', turn: { id: 't1' } }, at)
    const tool = work.child('item/started', { threadId: 'c1', item: { type: 'commandExecution', id: 'x1', command: '/bin/zsh -lc ls', status: 'inProgress' } }, at)
    expect(tool?.tasks[0]).toMatchObject({ toolUses: 1, lastTool: 'Bash · ls' })
    expect(tool?.rows[0]).toMatchObject({ childCount: 1, lastChild: 'Bash · ls' })
    expect(work.child('item/completed', { threadId: 'c1', item: { type: 'commandExecution', id: 'x1', command: 'ls', status: 'completed' } }, at)).toBeNull()
    work.child('item/completed', { threadId: 'c1', item: { type: 'agentMessage', id: 'r', text: 'Three files\nmore' } }, at)
    expect(work.stopTarget('agent:c1')).toEqual({ kind: 'agent', threadId: 'c1', turnId: 't1' })
    expect(work.runningAgents()).toEqual([{ id: 'agent:c1', type: 'local_agent', description: 'scout' }])

    const described = work.describe('c1', { agentNickname: 'Scout', agentRole: 'explorer', preview: 'Look around' })
    expect(described?.tasks[0]).toMatchObject({ description: 'Scout', agentType: 'explorer' })
    expect(described?.rows[0].input).toMatchObject({ description: 'Scout', prompt: 'Look around', subagent_type: 'explorer' })

    const done = work.child('turn/completed', { threadId: 'c1', turn: { id: 't1', status: 'completed' } }, at + 5)
    expect(done?.tasks[0]).toMatchObject({ status: 'completed', endedAt: at + 5, summary: 'Three files' })
    expect(done?.rows[0]).toMatchObject({ status: 'done', result: 'Three files\nmore' })
    expect(work.runningAgents()).toEqual([])
    // Codex's own reviewer threads, and threads nobody announced, stay out.
    expect(work.child('turn/started', { threadId: 'stranger', turn: { id: 'z' } }, at)).toBeNull()
    expect(work.child('thread/started', { thread: { id: 'g', parentThreadId: 'main', source: { internal: 'guardian' } } }, at)).toBeNull()
    expect(work.child('thread/started', { thread: { id: 'c2', parentThreadId: 'main', agentNickname: 'Helper' } }, at)?.tasks[0]).toMatchObject({ id: 'agent:c2', description: 'Helper' })
  })

  it('handles older Codex spawn calls, and failed or interrupted agents', () => {
    const work = new CodexWork(() => 'main')
    const pending = work.mainItem({ type: 'collabAgentToolCall', id: 's1', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: [], prompt: 'Check tests', agentsStates: {} }, at)
    expect(pending).toMatchObject({ tasks: [], rows: [{ id: 's1', name: 'Agent', status: 'running' }] })
    const spawned = work.mainItem({ type: 'collabAgentToolCall', id: 's1', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['a', 'b'], prompt: 'Check tests', agentsStates: { b: { status: 'errored', message: 'boom' } } }, at)
    expect(spawned?.tasks.map((t) => [t.id, t.status])).toEqual([['agent:a', 'running'], ['agent:b', 'failed']])
    expect(spawned?.rows.map((r) => [r.id, r.status, r.input.prompt])).toEqual([['s1', 'running', 'Check tests'], ['s1:1', 'error', 'Check tests']])
    work.child('turn/started', { threadId: 'a', turn: { id: 'ta' } }, at)
    expect(work.child('turn/completed', { threadId: 'a', turn: { id: 'ta', status: 'failed', error: { message: 'quota' } } }, at)?.tasks[0]).toMatchObject({ status: 'failed', summary: 'quota' })
    expect(work.mainItem({ type: 'subAgentActivity', id: 'i', kind: 'interrupted', agentThreadId: 'b' }, at)?.tasks[0].status).toBe('stopped')
    // A finished agent has no turn to interrupt.
    expect(work.stopTarget('agent:a')).toEqual({ kind: 'agent', threadId: 'a' })
    expect(work.stopTarget('agent:nope')).toBeUndefined()
  })

  it('lists background terminals with replace semantics', () => {
    const work = new CodexWork(() => 'main')
    const first = work.terminalsLevel([{ itemId: 'e1', processId: '7', command: 'npm run dev' }, { processId: '' }], at)
    expect(first).toEqual([{ id: 'term:7', toolUseId: 'e1', kind: 'shell', description: 'npm run dev', command: 'npm run dev', background: true, status: 'running', startedAt: at }])
    expect(work.terminalsLevel([{ itemId: 'e1', processId: '7', command: 'npm run dev' }], at + 1)).toEqual([])
    expect(work.hasRunningTerminals()).toBe(true)
    expect(work.stopTarget('term:7')).toEqual({ kind: 'terminal', processId: '7' })
    expect(work.terminalsLevel([], at + 2)).toMatchObject([{ id: 'term:7', status: 'completed', endedAt: at + 2 }])
    expect(work.hasRunningTerminals()).toBe(false)
    work.terminalsLevel([{ processId: '8', command: 'sleep 9' }], at)
    expect(work.terminalStopped('8', at + 3)).toMatchObject({ status: 'stopped', endedAt: at + 3 })
    expect(work.terminalStopped('8', at + 4)).toBeNull()
  })

  it('draws collab calls and sub-agent history as rows', () => {
    expect(codexItemRows({ type: 'collabAgentToolCall', id: 'w', tool: 'wait', status: 'inProgress', receiverThreadIds: [] })).toEqual([
      { kind: 'tool', id: 'w', name: 'Agents', label: 'Waiting for agents', input: {}, status: 'running' }
    ])
    expect(codexHistoryRows([{ id: 't', items: [
      { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'c', agentPath: '/root/fixer' },
      { type: 'subAgentActivity', id: 'a2', kind: 'completed', agentThreadId: 'c', agentPath: '/root/fixer' }
    ] }])).toMatchObject([{ kind: 'tool', id: 'a1', name: 'Agent', label: 'Agent · fixer', status: 'done' }])
    expect(agentPathName('/root')).toBeUndefined()
    expect(agentPathName('/root/a/b/')).toBe('b')
  })

  it('folds task events into the chat state, dropping long-finished ones', () => {
    const task: ChatTask = { id: 'agent:c', kind: 'subagent', description: 'Scout', background: true, status: 'running', startedAt: 0 }
    const events: ChatEvent[] = [
      { t: 'task', task, at: 0 },
      { t: 'task', task: { ...task, status: 'completed', endedAt: 10 }, at: 10 },
      { t: 'task', task: { id: 'term:1', kind: 'shell', description: 'x', background: true, status: 'running', startedAt: 100_000 }, at: 100_000 }
    ]
    const state = events.reduce(reduceChat, emptyChatState())
    expect(Object.keys(state.tasks)).toEqual(['term:1'])
    expect(viewTasks({ [task.id]: task }, 0)).toMatchObject([{ id: 'agent:c', kind: 'subagent', description: 'Scout', status: 'running' }])
  })
})

describe('codex chat on the phone', () => {
  it('lists /permissions and /plugins, marked so an older phone does not send them as text', () => {
    const names = composerCommands([{ name: 'compact', description: 'c' }, { name: 'approvals', description: 'old' }, { name: 'permissions', description: 'theirs' }], 'codex').map((c) => c.name)
    expect(names.filter((n) => n === 'permissions' || n === 'plugins' || n === 'approvals')).toEqual(['permissions', 'plugins'])
    expect(names[0]).toBe('compact')
    const commands = chatCommands(emptyChatState(), 'codex').commands.filter((c) => c.name === 'permissions' || c.name === 'plugins')
    expect(commands).toEqual([
      { name: 'permissions', description: 'Sandbox, approvals and who reviews them', terminalOnly: true },
      { name: 'plugins', description: 'Browse, install and remove Codex plugins and marketplaces', terminalOnly: true }
    ])
  })

  it('sends the permissions view the phone parses, and checks its changes', () => {
    const view = codexPermissionsView({
      mode: 'ask', reviewer: 'auto_review', networkAccess: true, writableRoots: ['/x'], profiles: [{ id: 'ci', allowed: true }],
      effective: { sandbox: 'workspaceWrite', writableRoots: ['/p'], networkAccess: true, approvalPolicy: 'on-request' },
      defaults: { networkAccess: false, writableRoots: [], locked: ['approvals_reviewer'], configPath: '/u/config.toml' },
      cwd: '/p'
    })
    expect(view).toEqual({
      mode: 'ask', reviewer: 'auto_review', networkAccess: true, writableRoots: ['/x'], cwd: '/p', profiles: [{ id: 'ci', allowed: true }],
      locked: ['approvals_reviewer'], summary: 'Project folder, with network · Asks when it needs to leave the sandbox', configPath: '/u/config.toml'
    })
    expect(parseChatCodexPermissionsResult(JSON.parse(JSON.stringify(view)))).toEqual(view)
    expect(parseChatCodexPermissionsResult({ ...view, reviewer: 'robot', locked: undefined })).toMatchObject({ reviewer: 'user', locked: [] })
    expect(parseChatCodexPermissionsUpdateParams({ tabId: 't', change: { kind: 'writable-root', path: '/a', action: 'add' } })).toEqual({ tabId: 't', change: { kind: 'writable-root', path: '/a', action: 'add' } })
    expect(parseChatCodexPermissionsUpdateParams({ tabId: 't', change: { kind: 'profile' } })).toEqual({ tabId: 't', change: { kind: 'profile', profile: null } })
    for (const change of [{ kind: 'reviewer', reviewer: 'x' }, { kind: 'teleport' }, { kind: 'writable-root', path: '', action: 'add' }, { kind: 'mode', mode: '' }]) {
      expect(() => parseChatCodexPermissionsUpdateParams({ tabId: 't', change }), JSON.stringify(change)).toThrow()
    }
  })
})

// --- Through the session, against tests/helpers/fake-codex.mjs ------------------

const dirs: string[] = []
const managers: ClaudeChatManager[] = []
afterEach(() => {
  for (const chats of managers.splice(0)) chats.closeAll()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function manager() {
  const bodies: Record<string, unknown>[] = []
  const deps: ChatManagerDeps = {
    sendToClient: () => {},
    resolveLocalClaude: () => 'claude',
    resolveLocalAgent: () => path.resolve('tests/helpers/fake-codex.mjs'),
    wrapSpawn: (file, args) => ({ file: process.execPath, args: [file, ...args] }),
    localEnv: () => process.env,
    ensureSsh: async () => {},
    remoteCommand: () => { throw new Error('no ssh here') },
    bashSpawn: (config, command) => ({ file: '/bin/sh', args: ['-c', command], cwd: config.cwd }),
    claudeSpawn: () => { throw new Error('no claude here') },
    remoteExec: async () => '',
    onHook: (_tabId, body) => { bodies.push(body) },
    onPromptResolved: () => {},
    onProcessChange: () => {},
    log: () => {}
  }
  const chats = new ClaudeChatManager(deps)
  managers.push(chats)
  return { chats, bodies }
}

function config(): ChatTabConfig {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-codex-extras-'))
  dirs.push(cwd)
  return { agent: 'codex', cwd, sessionId: 'fresh-id', projectId: 'p' }
}

describe('codex chat session: running work and permissions', () => {
  it('shows a sub-agent and a background terminal, and stops both', async () => {
    const { chats, bodies } = manager()
    await chats.attach('win', 'tab', config())
    await expect.poll(() => chats.snapshot('tab')?.state.process).toBe('running')
    await chats.send('tab', 'spawn')
    await expect.poll(() => chats.snapshot('tab')?.state.tasks['term:77']?.status, { timeout: 5000 }).toBe('running')
    const state = chats.snapshot('tab')!.state
    expect(state.tasks['agent:child-1']).toMatchObject({ kind: 'subagent', description: 'Scout', agentType: 'explorer', status: 'running', toolUses: 1, tokens: 4200, summary: 'Found 3 files' })
    expect(state.tasks['term:77']).toMatchObject({ kind: 'shell', command: 'sleep 45', toolUseId: 'exec-bg' })
    expect(state.items.find((item) => item.id === 'call-spawn')).toMatchObject({ kind: 'tool', name: 'Agent', childCount: 1 })
    // The sub-agent's own message stays out of the main timeline.
    expect(state.items.some((item) => item.kind === 'text' && item.text === 'Found 3 files')).toBe(false)
    expect(bodies.filter((b) => b.hook_event_name === 'DevtoolBackgroundTasks').slice(-1)[0]).toMatchObject({ count: 1 })

    expect(await chats.stopTask('tab', 'agent:child-1')).toBe(true)
    await expect.poll(() => chats.snapshot('tab')?.state.tasks['agent:child-1']?.status).toBe('stopped')
    expect(bodies.filter((b) => b.hook_event_name === 'DevtoolBackgroundTasks').slice(-1)[0]).toMatchObject({ count: 0 })
    expect(await chats.stopTask('tab', 'term:77')).toBe(true)
    expect(chats.snapshot('tab')?.state.tasks['term:77']?.status).toBe('stopped')
    expect(await chats.stopTask('tab', 'term:nope')).toBe(false)
  }, 20_000)

  it('reads and changes the permissions on the running thread', async () => {
    const { chats } = manager()
    await chats.attach('win', 'tab', config())
    await expect.poll(() => chats.snapshot('tab')?.state.process).toBe('running')
    const perms = await chats.codexPermissions('tab')
    expect(perms).toMatchObject({
      // What the running thread reports wins over the config's default.
      mode: 'ask', reviewer: 'user', networkAccess: true, writableRoots: ['/extra'],
      profiles: [{ id: 'locked-down', description: 'No writes', allowed: true }],
      defaults: { reviewer: 'auto_review', configPath: '/home/u/.codex/config.toml', locked: ['approval_policy'] }
    })
    const changed = await chats.changeCodexPermissions('tab', { kind: 'network', enabled: false })
    expect(changed.networkAccess).toBe(false)
    expect(changed.effective).toMatchObject({ sandbox: 'workspaceWrite', networkAccess: false, writableRoots: [expect.any(String), '/extra'] })
    const reviewed = await chats.changeCodexPermissions('tab', { kind: 'reviewer', reviewer: 'user' })
    expect(reviewed.effective?.reviewer).toBe('user')
    const profiled = await chats.changeCodexPermissions('tab', { kind: 'profile', profile: 'locked-down' })
    expect(profiled.effective?.profile).toBe('locked-down')
    const auto = await chats.changeCodexPermissions('tab', { kind: 'mode', mode: 'auto' })
    expect(auto).toMatchObject({ mode: 'auto', effective: { approvalPolicy: 'never' } })
    expect(chats.snapshot('tab')?.state.info.permissionMode).toBe('auto')
    await expect(chats.codexPermissions('nope')).rejects.toThrow(/not attached/)
  }, 20_000)
})
