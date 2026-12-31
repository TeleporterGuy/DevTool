import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { ClaudeChatManager, type ChatManagerDeps } from '../src/main/claude-chat/chat-manager'
import { acpPickOption, acpQuestionAnswer, acpQuestionPrompt, acpTrustDecision, acpTrustPrompt, vibeChatArgs } from '../src/main/agent-chat/acp-translate'
import { vibeAcpCommand } from '../src/main/resolve-agent-command'
import { canAlwaysAllow } from '../src/shared/chat-prompts'
import { removeTempDir } from './helpers/files'

const dirs: string[] = []
const managers: ClaudeChatManager[] = []
afterEach(() => {
  for (const chats of managers.splice(0)) chats.closeAll()
  for (const dir of dirs.splice(0)) removeTempDir(dir)
})

function start(sessionId: string, options: { env?: Record<string, string>; extraArgs?: string[]; context?: string } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-vibe-chat-'))
  dirs.push(cwd)
  const logFile = path.join(cwd, 'asked.log')
  const hooks: string[] = []
  const sessionIds: string[] = []
  const deps: ChatManagerDeps = {
    sendToClient: () => {},
    resolveLocalClaude: () => 'claude',
    resolveLocalAgent: () => path.resolve('tests/helpers/fake-vibe.mjs'),
    wrapSpawn: (file, args) => ({ file: process.execPath, args: [file, ...args] }),
    localEnv: () => ({ ...process.env, FAKE_VIBE_LOG: logFile, ...options.env }),
    ensureSsh: async () => {},
    remoteCommand: () => { throw new Error('no ssh here') },
    bashSpawn: (config, command) => ({ file: '/bin/sh', args: ['-c', command], cwd: config.cwd }),
    claudeSpawn: () => { throw new Error('no claude here') },
    remoteExec: async () => '',
    agentContext: () => options.context ?? null,
    onSessionId: (_tabId, _from, id) => { sessionIds.push(id) },
    onHook: (_tabId, body) => { hooks.push(String(body.hook_event_name)) },
    onPromptResolved: () => {},
    onProcessChange: () => {},
    log: () => {}
  }
  const chats = new ClaudeChatManager(deps)
  managers.push(chats)
  const state = () => chats.snapshot('tab')!.state
  const asked = (): string[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [])
  const open = async (): Promise<void> => {
    await chats.attach('win', 'tab', { agent: 'vibe', cwd, sessionId, projectId: 'p', extraArgs: options.extraArgs })
    await expect.poll(() => chats.snapshot('tab')?.state.process, { timeout: 5000 }).toBe('running')
  }
  return { chats, state, asked, open, hooks, sessionIds }
}

describe('Vibe chat (vibe-acp)', () => {
  it('starts on what Vibe\'s own settings pick, and shows it', async () => {
    const { state, open, asked, sessionIds } = start('fresh-id')
    await open()
    await expect.poll(() => state().info.permissionMode).toBe('accept-edits')
    expect(state().info).toMatchObject({ agent: 'vibe', sessionId: 'vibe-new', applied: { model: 'medium', effort: 'high' } })
    expect(state().models).toEqual([
      { value: 'medium', displayName: 'Medium', description: 'mistral-medium', supportedEffortLevels: ['low', 'high'] },
      { value: 'large', displayName: 'Large', description: 'mistral-large', supportedEffortLevels: ['low', 'high', 'max'] }
    ])
    expect(asked().some((line) => line.startsWith('session/set_mode'))).toBe(false)
    expect(sessionIds).toEqual(['vibe-new'])
    // A tab's made-up id naming no session is no lost conversation.
    expect(state().items.filter((item) => item.kind === 'notice')).toEqual([])
  }, 20_000)

  it('sets the picked policy, model and thinking level, and goes back to the defaults', async () => {
    const { chats, state, open, asked } = start('fresh-id')
    await open()
    await chats.setPermissionMode('tab', 'ask')
    await chats.setModel('tab', 'large')
    await chats.setEffort('tab', 'max')
    expect(state().info).toMatchObject({ permissionMode: 'ask', model: 'large', effort: 'max', applied: { model: 'large', effort: 'max' } })
    await chats.setModel('tab', undefined)
    await chats.setEffort('tab', undefined)
    expect(state().info.applied).toEqual({ model: 'medium', effort: 'high' })
    expect(asked()).toContain('session/set_mode {"sessionId":"vibe-new","modeId":"ask"}')
  }, 20_000)

  it('runs a policy Vibe doesn\'t list as Ask, never on what it was in', async () => {
    const { chats, state, open, asked } = start('fresh-id')
    await open()
    // `vibe-acp` would answer "default" with success and stay in accept-edits.
    await chats.setPermissionMode('tab', 'default')
    expect(state().info.permissionMode).toBe('ask')
    expect(asked().filter((line) => line.startsWith('session/set_mode'))).toEqual(['session/set_mode {"sessionId":"vibe-new","modeId":"ask"}'])
    expect(state().items.some((item) => item.kind === 'notice' && item.text.includes('asks first'))).toBe(true)
  }, 20_000)

  it('takes the project\'s Vibe args as settings, since vibe-acp takes none', async () => {
    const { state, open } = start('fresh-id', { extraArgs: ['--model', 'large', '--thinking=low', '--approval-policy', 'ask'] })
    await open()
    await expect.poll(() => state().info.permissionMode).toBe('ask')
    expect(state().info.applied).toEqual({ model: 'large', effort: 'low' })
  }, 20_000)

  it('says when the project names a model Vibe refuses, and goes on', async () => {
    const { state, open } = start('fresh-id', { extraArgs: ['--model', 'nope'] })
    await open()
    await expect.poll(() => state().items.some((item) => item.kind === 'notice' && item.text.includes('Unknown model nope'))).toBe(true)
    expect(state().info.applied?.model).toBe('medium')
  }, 20_000)

  it('holds a permission card whose Always lasts for the session only', async () => {
    const { chats, state, open, asked, hooks } = start('fresh-id')
    await open()
    await chats.send('tab', 'list files')
    await expect.poll(() => state().pending.length).toBe(1)
    const card = state().pending[0]
    expect(card).toMatchObject({ kind: 'permission', toolName: 'Bash', input: { command: 'ls' }, always: 'Allow for remainder of this session (ls)' })
    expect(canAlwaysAllow(card)).toBe(true)
    chats.respond('tab', card.id, { behavior: 'allow', always: true })
    await expect.poll(() => state().busy).toBe(false)
    expect(asked()).toContain('answer {"outcome":{"outcome":"selected","optionId":"allow_always"}}')
    expect(hooks).toEqual(expect.arrayContaining(['UserPromptSubmit', 'PermissionRequest', 'Stop']))
  }, 20_000)

  it('shows Vibe\'s question as a card and answers its form', async () => {
    const { chats, state, open, asked } = start('fresh-id')
    await open()
    await chats.send('tab', 'ask me')
    await expect.poll(() => state().pending.length).toBe(1)
    const card = state().pending[0]
    expect(card).toMatchObject({ kind: 'question', input: { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Red (Recommended)' }, { label: 'Blue' }] }] } })
    chats.respond('tab', card.id, { behavior: 'allow', updatedInput: { answers: { 'Which colour?': 'Red (Recommended)' } } })
    await expect.poll(() => state().busy).toBe(false)
    expect(asked()).toContain('answer {"action":"accept","content":{"q0":"Red"}}')
  }, 20_000)

  it('sends DevTool\'s note as a resource, and leaves it out of a reloaded chat', async () => {
    const fresh = start('fresh-id', { context: 'DEVTOOL NOTE' })
    await fresh.open()
    await fresh.chats.send('tab', 'ask me')
    await expect.poll(() => fresh.state().pending.length).toBe(1)
    expect(fresh.asked().find((line) => line.startsWith('session/prompt'))).toContain('"prompt":[{"type":"resource","resource":{"uri":"devtool://context"')

    const known = start('known', { context: 'DEVTOOL NOTE' })
    await known.open()
    expect(known.state().items).toMatchObject([{ kind: 'user', text: 'earlier question' }, { kind: 'text', text: 'earlier answer' }])
  }, 20_000)

  it('says so when a chat can\'t be reopened from this folder', async () => {
    const { state, open, sessionIds } = start('moved')
    await open()
    expect(state().items).toMatchObject([{ kind: 'notice', text: expect.stringContaining('belongs to /old') }])
    expect(sessionIds).toEqual(['vibe-new'])
  }, 20_000)

  it('keeps a chat another Vibe has open instead of starting a new one', async () => {
    const { chats, state, sessionIds } = start('held')
    await chats.attach('win', 'tab', { agent: 'vibe', cwd: dirs[0], sessionId: 'held', projectId: 'p' })
    await expect.poll(() => state().process).toBe('exited')
    expect(state().processError).toContain('open in another Vibe process')
    expect(sessionIds).toEqual([])
  }, 20_000)

  it('asks about folder trust before the first message goes out', async () => {
    const { chats, state, open, asked } = start('fresh-id', { env: { FAKE_VIBE_UNTRUSTED: '1' } })
    await open()
    await expect.poll(() => state().pending.length).toBe(1)
    const card = state().pending[0]
    expect(JSON.stringify(card.input)).toContain('AGENTS.md')
    void chats.send('tab', 'list files')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(asked().some((line) => line.startsWith('session/prompt'))).toBe(false)

    const question = (card.input.questions as { question: string }[])[0].question
    chats.respond('tab', card.id, { behavior: 'allow', updatedInput: { answers: { [question]: 'Trust the repository' } } })
    await expect.poll(() => asked().findIndex((line) => line.startsWith('session/prompt'))).toBeGreaterThan(0)
    const lines = asked()
    const decided = lines.indexOf('_trust/decision {"sessionId":"vibe-new","decision":"trust_repo"}')
    expect(decided).toBeGreaterThan(0)
    expect(lines.findIndex((line) => line.startsWith('session/prompt'))).toBeGreaterThan(decided)
  }, 20_000)

  it('drops the waiting message when it is stopped at the trust card', async () => {
    const { chats, state, open, asked } = start('fresh-id', { env: { FAKE_VIBE_UNTRUSTED: '1' } })
    await open()
    await expect.poll(() => state().pending.length).toBe(1)
    void chats.send('tab', 'list files')
    await new Promise((resolve) => setTimeout(resolve, 100))
    await chats.interrupt('tab')
    await expect.poll(() => state().pending.length).toBe(0)
    await chats.send('tab', 'ask me')
    await expect.poll(() => state().pending.length).toBe(1)
    const prompts = asked().filter((line) => line.startsWith('session/prompt'))
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('ask me')
    expect(asked().some((line) => line.startsWith('_trust/decision'))).toBe(false)
  }, 20_000)
})

describe('Vibe translation', () => {
  it('never picks an answer that Vibe would save for good', () => {
    const permanentOnly = [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'allow_permanent_exact', kind: 'allow_always' }]
    expect(acpPickOption(permanentOnly, true, true)).toBe('allow_once')
  })

  it('answers a form with several picks and free text', () => {
    const form = acpQuestionPrompt('p', { requestedSchema: { properties: {
      q0: { description: 'Which?', type: 'array', items: { anyOf: [{ const: 'a', title: 'A, first' }, { const: 'b', title: 'B' }] } },
      q0_other: { type: 'string' },
      q1: { description: 'Name?', type: 'string', oneOf: [{ const: 'x', title: 'X' }] },
      q1_other: { type: 'string' }
    } } })!
    expect(acpQuestionAnswer(form.fields, { 'Which?': 'A, first, B, and more', 'Name?': 'something else' })).toEqual({ q0: ['a', 'b'], q0_other: 'and more', q1_other: 'something else' })
    expect(acpQuestionAnswer(form.fields, { 'Which?': 'B' })).toBeNull()
    expect(acpQuestionPrompt('p', { requestedSchema: { properties: { n: { type: 'number' } } } })).toBeNull()
  })

  it('offers only the trust choices Vibe has, and nothing where there is nothing to trust', () => {
    const meta = (details: unknown, status = 'untrusted') => ({ workspace_trust: { status, details } })
    expect(acpTrustPrompt(meta(null))).toBeNull()
    expect(acpTrustPrompt(meta({ detectedFiles: ['AGENTS.md'], availableDecisions: ['trust_cwd'] }, 'trusted'))).toBeNull()
    const card = acpTrustPrompt(meta({ detectedFiles: ['AGENTS.md'], repoDetectedFiles: ['.vibe/'], availableDecisions: ['trust_cwd', 'decline'] }))!
    expect(card.input).toMatchObject({ questions: [{ options: [{ label: 'Trust this folder' }, { label: 'Don\'t trust' }] }] })
    expect(acpTrustDecision({ q: 'Trust this folder' })).toBe('trust_cwd')
    expect(acpTrustDecision({ q: 'whatever' })).toBeNull()
    expect(acpTrustDecision(undefined)).toBeNull()
  })

  it('reads the CLI flags a chat can follow', () => {
    expect(vibeChatArgs(['--agent', 'reviewer', '--yolo'])).toEqual({ agent: 'reviewer', mode: 'auto-approve' })
    expect(vibeChatArgs(['--add-dir', '/x'])).toEqual({})
  })

  it('finds vibe-acp beside vibe', () => {
    expect(vibeAcpCommand('')).toBe('vibe-acp')
    expect(vibeAcpCommand('/Users/me/.local/bin/vibe')).toBe('/Users/me/.local/bin/vibe-acp')
    expect(vibeAcpCommand('C:\\Users\\me\\.local\\bin\\vibe.exe')).toBe('C:\\Users\\me\\.local\\bin\\vibe-acp.exe')
    expect(vibeAcpCommand('/opt/vibe-acp')).toBe('/opt/vibe-acp')
  })
})
