import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  codexGoal,
  codexImportItems,
  codexImportOutcome,
  codexSkills,
  goalNotice,
  goalProgress,
  importSummary,
  mentionedSkills,
  parseCodexCommand,
  codexCommandStartsWork,
  type CodexSkill
} from '../src/shared/codex-commands'
import { composerCommands, emptyChatState, type ChatEvent } from '../src/shared/claude-chat'
import { chatCommands } from '../src/main/mobile/chat-bridge'
import { autoReviewNotice, codexHistoryRows } from '../src/main/agent-chat/codex-translate'
import { ClaudeChatManager, type ChatManagerDeps, type ChatTabConfig } from '../src/main/claude-chat/chat-manager'
import { filterSkills } from '../src/renderer/components/claude-chat/CodexSkillsDialog'
import { removeTempDir } from './helpers/files'

describe('parseCodexCommand', () => {
  it('reads the commands main runs and the desktop dialogs', () => {
    expect(parseCodexCommand('/compact')).toEqual({ name: 'compact' })
    expect(parseCodexCommand('  /fork  ')).toEqual({ name: 'fork' })
    expect(parseCodexCommand('/auto')).toEqual({ name: 'auto' })
    expect(parseCodexCommand('/skills')).toEqual({ name: 'skills' })
    expect(parseCodexCommand('/import')).toEqual({ name: 'import' })
    expect(parseCodexCommand('/review')).toEqual({ name: 'review' })
    expect(parseCodexCommand('/review focus on\nthe tests')).toEqual({ name: 'review', instructions: 'focus on\nthe tests' })
  })

  it('reads /goal and its words', () => {
    expect(parseCodexCommand('/goal')).toEqual({ name: 'goal', action: 'show' })
    expect(parseCodexCommand('/goal clear')).toEqual({ name: 'goal', action: 'clear' })
    expect(parseCodexCommand('/GOAL Pause')).toEqual({ name: 'goal', action: 'pause' })
    expect(parseCodexCommand('/goal resume')).toEqual({ name: 'goal', action: 'resume' })
    expect(parseCodexCommand('/goal make the tests pass')).toEqual({ name: 'goal', action: 'set', objective: 'make the tests pass' })
    // A word that only starts like one is an objective.
    expect(parseCodexCommand('/goal clear the cache')).toEqual({ name: 'goal', action: 'set', objective: 'clear the cache' })
  })

  it('knows which ones set Codex working', () => {
    const starts = ['/compact', '/review', '/goal ship it', '/goal resume'].map((t) => codexCommandStartsWork(parseCodexCommand(t)!))
    const answers = ['/goal', '/goal clear', '/goal pause', '/auto', '/fork', '/skills'].map((t) => codexCommandStartsWork(parseCodexCommand(t)!))
    expect(starts).toEqual([true, true, true, true])
    expect(answers.some(Boolean)).toBe(false)
  })

  it('leaves ordinary messages and other commands alone', () => {
    expect(parseCodexCommand('compact this')).toBeNull()
    expect(parseCodexCommand('/compacting')).toBeNull()
    expect(parseCodexCommand('/model gpt')).toBeNull()
    expect(parseCodexCommand('please /fork')).toBeNull()
    expect(parseCodexCommand('/')).toBeNull()
  })
})

describe('goals', () => {
  const raw = { threadId: 't', objective: 'Ship it', status: 'active', tokenBudget: null, tokensUsed: 12_345, timeUsedSeconds: 200, createdAt: 1, updatedAt: 2 }

  it('takes Codex\'s ThreadGoal', () => {
    expect(codexGoal(raw)).toEqual({ objective: 'Ship it', status: 'active', tokensUsed: 12_345, timeUsedSeconds: 200 })
    expect(codexGoal({ ...raw, status: 'weird', tokenBudget: 50_000 })).toMatchObject({ status: 'active', tokenBudget: 50_000 })
    expect(codexGoal(null)).toBeUndefined()
    expect(codexGoal({ status: 'active' })).toBeUndefined()
  })

  it('says how far it got', () => {
    expect(goalProgress(codexGoal(raw)!)).toBe('12k tokens · 3m')
    expect(goalProgress({ ...codexGoal(raw)!, tokenBudget: 50_000, tokensUsed: 900, timeUsedSeconds: 4000 })).toBe('900 / 50k tokens · 1h 6m')
    expect(goalProgress({ objective: 'x', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 })).toBe('')
  })

  it('is one timeline line, or how to set one', () => {
    expect(goalNotice(codexGoal(raw))).toBe('Goal (working on it, 12k tokens · 3m): Ship it')
    expect(goalNotice({ objective: 'x', status: 'complete', tokensUsed: 0, timeUsedSeconds: 0 })).toBe('Goal (done): x')
    expect(goalNotice(null)).toMatch(/No goal set/)
  })
})

describe('skills', () => {
  const data = [
    { cwd: '/a', skills: [
      { name: 'zeta', description: 'Z long', path: '/z', scope: 'repo', enabled: false },
      { name: 'docs:docs', description: 'Long', shortDescription: 'Legacy', interface: { displayName: 'Docs', shortDescription: 'Make docs' }, path: '/d', scope: 'user', enabled: true },
      { name: 'alpha', description: 'A', path: '/a1', scope: 'user', enabled: true }
    ] },
    { cwd: '/b', skills: [{ name: 'alpha', description: 'dup', path: '/a2', scope: 'user', enabled: true }, { description: 'no name' }] }
  ]

  it('lists them once each, enabled first', () => {
    expect(codexSkills(data)).toEqual([
      { name: 'alpha', description: 'A', path: '/a1', scope: 'user', enabled: true },
      { name: 'docs:docs', description: 'Make docs', displayName: 'Docs', path: '/d', scope: 'user', enabled: true },
      { name: 'zeta', description: 'Z long', path: '/z', scope: 'repo', enabled: false }
    ])
    expect(codexSkills(undefined)).toEqual([])
  })

  it('finds the $mentions in a message', () => {
    const skills = codexSkills(data)
    expect(mentionedSkills('use $alpha and $docs:docs please', skills).map((s) => s.name)).toEqual(['alpha', 'docs:docs'])
    expect(mentionedSkills('$alphabet costs $5', skills)).toEqual([])
    expect(mentionedSkills('$zeta is off', skills)).toEqual([])
    expect(mentionedSkills('(see $alpha).', skills).map((s) => s.name)).toEqual(['alpha'])
    expect(mentionedSkills('no mention', skills)).toEqual([])
  })

  it('filters the picker by every word', () => {
    const skills: CodexSkill[] = codexSkills(data)
    expect(filterSkills(skills, 'make DOCS').map((s) => s.name)).toEqual(['docs:docs'])
    expect(filterSkills(skills, '')).toHaveLength(3)
    expect(filterSkills(skills, 'nothing')).toEqual([])
  })
})

describe('imports', () => {
  it('lists what detect found, with what each holds', () => {
    expect(codexImportItems([
      { itemType: 'PLUGINS', description: 'Migrate plugins', cwd: null, details: { plugins: [{ marketplaceName: 'm', pluginNames: ['a', 'b'] }], skills: [], sessions: [], mcpServers: [{}], hooks: [], subagents: [], commands: [] } },
      { itemType: 'AGENTS_MD', description: 'Migrate CLAUDE.md', cwd: '/repo', details: null },
      { description: 'no type' },
      { itemType: 'MEMORY', cwd: '', details: { memory: ['a.md'] } }
    ])).toEqual([
      { index: 0, itemType: 'PLUGINS', description: 'Migrate plugins', detail: '2 plugins, 1 MCP server' },
      { index: 1, itemType: 'AGENTS_MD', description: 'Migrate CLAUDE.md', cwd: '/repo' },
      { index: 3, itemType: 'MEMORY', description: 'Memory', detail: '1 memory file' }
    ])
    expect(codexImportItems(null)).toEqual([])
  })

  it('sums up the outcome', () => {
    const outcome = codexImportOutcome([
      { itemType: 'SKILLS', successes: [{}, {}], failures: [] },
      { itemType: 'CONFIG', successes: [], failures: [{ message: 'bad toml' }] },
      { nope: true }
    ])
    expect(outcome).toEqual({ types: [{ itemType: 'SKILLS', imported: 2, failures: [] }, { itemType: 'CONFIG', imported: 0, failures: ['bad toml'] }] })
    expect(importSummary(outcome)).toBe('Imported into Codex: Skills (2). Failed: Settings: bad toml')
    expect(importSummary({ types: [] })).toBe('Nothing was imported into Codex.')
  })
})

describe('the / menu', () => {
  it('lists the Codex commands after any Codex reported, without doubles', () => {
    const names = composerCommands([{ name: 'compact', description: 'theirs' }, { name: 'mine', description: 'x' }], 'codex').map((c) => c.name)
    expect(names.slice(0, 8)).toEqual(['compact', 'mine', 'fork', 'goal', 'auto', 'review', 'skills', 'import'])
    expect(names.filter((n) => n === 'compact')).toHaveLength(1)
    expect(composerCommands([], 'pi')).toEqual([])
  })

  it('marks the desktop dialogs for the phone, and only for Codex', () => {
    const codex = chatCommands(emptyChatState(), 'codex').commands
    expect(codex.find((c) => c.name === 'skills')).toMatchObject({ terminalOnly: true, desktopOnly: true })
    expect(codex.find((c) => c.name === 'import')).toMatchObject({ terminalOnly: true, desktopOnly: true })
    for (const name of ['compact', 'fork', 'goal', 'auto', 'review']) {
      const entry = codex.find((c) => c.name === name)
      expect(entry?.description).toBeTruthy()
      expect(entry?.terminalOnly).toBeUndefined()
    }
    expect(codex.find((c) => c.name === 'goal')?.argumentHint).toBe('[objective|clear|pause|resume]')
    expect(chatCommands(emptyChatState(), 'pi').commands).toEqual([])
  })
})

describe('codex translation for commands', () => {
  it('lets a fork cut after each finished turn\'s last reply', () => {
    const rows = codexHistoryRows([
      { id: 't1', status: 'completed', items: [
        { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'hi' }] },
        { type: 'agentMessage', id: 'a1', text: 'first' },
        { type: 'commandExecution', id: 'c1', command: 'ls', status: 'completed' },
        { type: 'agentMessage', id: 'a2', text: 'second' }
      ] },
      { id: 't2', status: 'inProgress', items: [{ type: 'agentMessage', id: 'a3', text: 'still going' }] }
    ])
    expect(rows.filter((r) => r.kind === 'text').map((r) => [r.id, r.kind === 'text' ? r.uuid : null])).toEqual([['a1', undefined], ['a2', 't1'], ['a3', undefined]])
  })

  it('shows a review\'s findings once, though Codex repeats them as a message', () => {
    const rows = codexHistoryRows([{ id: 'r1', status: 'completed', items: [
      { type: 'enteredReviewMode', id: 'e1', review: 'x' },
      { type: 'exitedReviewMode', id: 'x1', review: 'Looks fine.' },
      { type: 'agentMessage', id: 'a1', text: 'Looks fine.\n' }
    ] }])
    expect(rows).toEqual([
      { kind: 'notice', id: 'e1', text: 'Review started', tone: 'muted' },
      { kind: 'text', id: 'x1', text: 'Looks fine.', uuid: 'r1' }
    ])
  })

  it('says what auto-review decided', () => {
    expect(autoReviewNotice({ review: { status: 'approved', rationale: 'low risk' }, action: { type: 'command', command: '/bin/zsh -lc "npm test"' } }))
      .toEqual({ text: 'Auto-review approved: npm test — low risk', tone: 'muted' })
    expect(autoReviewNotice({ review: { status: 'denied', rationale: null }, action: { type: 'networkAccess', host: 'example.com', target: 'x' } }))
      .toEqual({ text: 'Auto-review denied: network access to example.com', tone: 'warning' })
    expect(autoReviewNotice({ review: { status: 'inProgress' }, action: {} })).toBeNull()
  })
})

// --- Against the fake app-server (tests/helpers/fake-codex.mjs) ---------------

const dirs: string[] = []
const managers: ClaudeChatManager[] = []
afterEach(() => {
  for (const chats of managers.splice(0)) chats.closeAll()
  for (const dir of dirs.splice(0)) removeTempDir(dir)
})

function manager(forkChat?: ChatManagerDeps['forkChat'], env: Record<string, string> = {}) {
  const events: ChatEvent[] = []
  const deps: ChatManagerDeps = {
    sendToClient: (_clientId, channel, _tabId, _seq, event) => { if (channel === 'chat-event') events.push(event as ChatEvent) },
    resolveLocalClaude: () => 'claude',
    resolveLocalAgent: () => path.resolve('tests/helpers/fake-codex.mjs'),
    wrapSpawn: (file, args) => ({ file: process.execPath, args: [file, ...args] }),
    localEnv: () => ({ ...process.env, ...env }),
    ensureSsh: async () => {},
    remoteCommand: () => { throw new Error('no ssh here') },
    bashSpawn: (config, command) => ({ file: '/bin/sh', args: ['-c', command], cwd: config.cwd }),
    claudeSpawn: () => { throw new Error('no claude here') },
    remoteExec: async () => '',
    onHook: () => {},
    onPromptResolved: () => {},
    onProcessChange: () => {},
    log: () => {},
    ...(forkChat ? { forkChat } : {})
  }
  const chats = new ClaudeChatManager(deps)
  managers.push(chats)
  return { chats, events }
}

async function codexTab(chats: ClaudeChatManager, sessionId = 'fresh'): Promise<void> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-codex-cmd-'))
  dirs.push(cwd)
  const config: ChatTabConfig = { agent: 'codex', cwd, sessionId, projectId: 'p' }
  await chats.attach('win', 'tab', config)
  await expect.poll(() => chats.snapshot('tab')?.state.process).toBe('running')
}

const notices = (chats: ClaudeChatManager): string[] =>
  chats.snapshot('tab')!.state.items.flatMap((item) => (item.kind === 'notice' ? [item.text] : []))

describe('codex commands in a chat', () => {
  it('sets, shows, pauses and clears the goal, and shows it in the info', async () => {
    const { chats } = manager()
    await codexTab(chats)
    await chats.send('tab', '/goal')
    await expect.poll(() => notices(chats).at(-1)).toMatch(/No goal set/)
    await chats.send('tab', '/goal make it fast', [], 'queue')
    await expect.poll(() => chats.snapshot('tab')!.state.info.goal).toMatchObject({ objective: 'make it fast', status: 'active', tokensUsed: 1500 })
    expect(notices(chats)).toContain('Goal set: make it fast')
    await chats.send('tab', '/goal pause')
    await expect.poll(() => chats.snapshot('tab')!.state.info.goal?.status).toBe('paused')
    await chats.send('tab', '/goal clear')
    await expect.poll(() => chats.snapshot('tab')!.state.info.goal).toBeNull()
    // None of them was a message.
    expect(chats.snapshot('tab')!.state.items.some((item) => item.kind === 'user')).toBe(false)
  }, 20_000)

  it('toggles auto-review', async () => {
    const { chats } = manager()
    await codexTab(chats)
    expect(chats.snapshot('tab')!.state.info).toMatchObject({ permissionMode: 'ask-review', autoReview: true })
    await chats.setPermissionMode('tab', 'ask')
    expect(chats.snapshot('tab')!.state.info.autoReview).toBe(false)
    await chats.send('tab', '/auto')
    await expect.poll(() => chats.snapshot('tab')!.state.info.autoReview).toBe(true)
    expect(chats.snapshot('tab')!.state.info.permissionMode).toBe('ask-review')
    expect(notices(chats).at(-1)).toMatch(/^Auto-review on/)
    await chats.send('tab', '/auto')
    await expect.poll(() => chats.snapshot('tab')!.state.info.autoReview).toBe(false)
    expect(chats.snapshot('tab')!.state.info.permissionMode).toBe('ask')
    await chats.setPermissionMode('tab', 'auto')
    await chats.send('tab', '/auto')
    await expect.poll(() => chats.snapshot('tab')!.state.info.permissionMode).toBe('ask-review')
    expect((await chats.codexPermissions('tab')).effective).toMatchObject({ approvalPolicy: 'on-request', reviewer: 'auto_review' })
  }, 20_000)

  it('falls back to Auto mode only for /auto from Ask, never from Read only or a card', async () => {
    const { chats } = manager(undefined, { FAKE_CODEX_NO_REVIEWER: '1' })
    await codexTab(chats)
    expect(chats.snapshot('tab')!.state.info.permissionMode).toBe('ask')
    await chats.setPermissionMode('tab', 'ask-review')
    expect(await chats.codexPermissions('tab')).toMatchObject({ mode: 'ask', reviewer: 'user' })
    await chats.setPermissionMode('tab', 'read-only')
    await chats.send('tab', '/auto')
    await expect.poll(() => notices(chats).at(-1)).toMatch(/^\/auto failed: no reviewer/)
    expect(chats.snapshot('tab')!.state.info.permissionMode).toBe('read-only')
    await chats.setPermissionMode('tab', 'ask')
    await chats.send('tab', '/auto')
    await expect.poll(() => chats.snapshot('tab')!.state.info.permissionMode).toBe('auto')
    expect(notices(chats).at(-1)).toMatch(/switched to Auto/)
  }, 20_000)

  it('compacts and reviews as turns of their own', async () => {
    const { chats } = manager()
    await codexTab(chats)
    await chats.send('tab', '/compact')
    await expect.poll(() => notices(chats)).toContain('Context compacted')
    await chats.send('tab', '/review the parser')
    await expect.poll(() => chats.snapshot('tab')!.state.items.find((item) => item.kind === 'text')).toMatchObject({ text: 'reviewed custom: the parser' })
    await expect.poll(() => chats.snapshot('tab')!.state.busy).toBe(false)
    expect(chats.snapshot('tab')!.state.items.filter((item) => item.kind === 'text')).toHaveLength(1)
  }, 20_000)

  it('forks through the host, and marks finished replies forkable', async () => {
    const forks: string[] = []
    const { chats } = manager(async (tabId) => { forks.push(tabId); return { ok: true, name: 'Task (fork)' } })
    await codexTab(chats)
    await chats.send('tab', '/fork')
    await expect.poll(() => notices(chats)).toContain('Forked into “Task (fork)”.')
    expect(forks).toEqual(['tab'])
    expect(await chats.forkCodexThread('tab', 'turn-3')).toBe('fork-of-thread-new-turn-3')
    expect(await chats.forkCodexThread('tab')).toBe('fork-of-thread-new-all')

    await chats.send('tab', 'use $grill-me')
    await expect.poll(() => chats.snapshot('tab')!.state.items.find((item) => item.id === 'msg-s')).toMatchObject({ text: 'skills: grill-me@/s/grill/SKILL.md', uuid: expect.stringMatching(/^turn-q/) })
  }, 20_000)

  it('lists and toggles skills, and imports what detect found', async () => {
    const { chats } = manager()
    await codexTab(chats)
    const skills = await chats.codexOp('tab', { op: 'skills' })
    expect(skills).toMatchObject({ op: 'skills', skills: [{ name: 'docs:docs', displayName: 'Docs' }, { name: 'grill-me' }] })
    expect(await chats.codexOp('tab', { op: 'skill-enable', path: '/s/grill/SKILL.md', enabled: false })).toEqual({ op: 'skill-enable' })
    const detected = await chats.codexOp('tab', { op: 'import-detect' })
    expect(detected).toEqual({ op: 'import-detect', items: [
      { index: 0, itemType: 'SKILLS', description: 'Migrate skills', detail: '2 skills' },
      { index: 1, itemType: 'CONFIG', description: 'Migrate settings' }
    ] })
    const imported = await chats.codexOp('tab', { op: 'import', indexes: [0, 1] })
    expect(imported).toMatchObject({ op: 'import', summary: 'Imported into Codex: Skills (2). Failed: Settings: bad toml' })
    expect(notices(chats)).toContain('Imported into Codex: Skills (2). Failed: Settings: bad toml')
    await expect(chats.codexOp('tab', { op: 'import', indexes: [9] })).rejects.toThrow(/Nothing picked/)
  }, 20_000)

  it('points the dialogs at the desktop when they come as text', async () => {
    const { chats } = manager()
    await codexTab(chats)
    await chats.send('tab', '/skills')
    await expect.poll(() => notices(chats).at(-1)).toMatch(/desktop composer/)
  }, 20_000)
})
