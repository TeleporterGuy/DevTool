import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatModelOption } from '../src/shared/claude-chat'
import {
  codexChatFast,
  codexDefaultModelOption,
  codexEffortFor,
  codexFastTier,
  codexStartPrompt,
  codexStartTier,
  codexTerminalArgs,
  codexTierFor,
  rememberCodexPatch,
  rememberedCodexPicks,
  resolveCodexPicks
} from '../src/shared/codex-options'
import { codexConfigValue, readCodexModelOptions } from '../src/main/agent-models'
import { initialPromptArgs } from '../src/renderer/components/promptBox'
import { withCodexFast } from '../src/renderer/components/desk/deskStart'
import { viewSettings } from '../src/main/mobile/chat-view'
import type { NewTaskSubmission } from '../src/renderer/components/newTask'

const FAST = { id: 'priority', name: 'Fast', description: '2x speed' }
const MODELS: ChatModelOption[] = [
  { value: 'astra', displayName: 'Astra', supportedEffortLevels: ['low', 'medium', 'ultra'], defaultEffort: 'medium', serviceTiers: [FAST] },
  { value: 'luna', displayName: 'Luna', supportedEffortLevels: ['low', 'high'], isDefault: true, serviceTiers: [FAST] },
  { value: 'mini', displayName: 'Mini', supportedEffortLevels: ['low'] }
]

describe('codex model picks', () => {
  it('reads the default model and its Fast tier', () => {
    expect(codexDefaultModelOption(MODELS)?.value).toBe('luna')
    expect(codexDefaultModelOption(MODELS.slice(2))?.value).toBe('mini')
    expect(codexFastTier(MODELS[0])).toEqual(FAST)
    expect(codexFastTier(MODELS[2])).toBeUndefined()
    // Named otherwise, the tier is still found by its id.
    expect(codexFastTier({ value: 'x', displayName: 'X', serviceTiers: [{ id: 'flex', name: 'Flex' }, { id: 'priority', name: 'Turbo' }] })?.id).toBe('priority')
  })

  it('keeps an effort only where the picked model takes it', () => {
    expect(codexEffortFor(MODELS, 'astra', 'ultra')).toBe('ultra')
    expect(codexEffortFor(MODELS, 'mini', 'ultra')).toBe('')
    // '' means the default model (luna here).
    expect(codexEffortFor(MODELS, '', 'high')).toBe('high')
    expect(codexEffortFor([], 'anything', 'xhigh')).toBe('xhigh')
  })

  it('asks for Fast only on a model that has it', () => {
    expect(codexStartTier(MODELS, 'astra', true)).toBe('priority')
    expect(codexStartTier(MODELS, '', true)).toBe('priority')
    expect(codexStartTier(MODELS, 'mini', true)).toBeUndefined()
    expect(codexStartTier(MODELS, 'astra', false)).toBeUndefined()
  })

  it('drops remembered picks the list no longer has', () => {
    expect(resolveCodexPicks(MODELS, { model: 'gone', effort: 'ultra', fast: true })).toEqual({ model: '', effort: '', fast: true })
    expect(resolveCodexPicks(MODELS, { model: 'astra', effort: 'ultra', fast: false })).toEqual({ model: 'astra', effort: 'ultra', fast: false })
    // Before the list has loaded, nothing is dropped.
    expect(resolveCodexPicks([], { model: 'astra', effort: 'ultra', fast: true })).toEqual({ model: 'astra', effort: 'ultra', fast: true })
  })

  it('turns picks into a first prompt and back into config', () => {
    expect(codexStartPrompt(MODELS, { model: 'astra', effort: 'low', fast: true })).toEqual({ model: 'astra', effort: 'low', serviceTier: 'priority' })
    expect(codexStartPrompt(MODELS, { model: '', effort: '', fast: false })).toEqual({})
    const patch = rememberCodexPatch({ model: 'astra', effort: 'low', fast: true })
    expect(patch).toEqual({ promptBoxCodexModel: 'astra', promptBoxCodexEffort: 'low', promptBoxCodexFast: true })
    expect(rememberedCodexPicks(patch)).toEqual({ model: 'astra', effort: 'low', fast: true })
    expect(rememberedCodexPicks(null)).toEqual({ model: '', effort: '', fast: false })
  })
})

describe('a running chat\'s Fast switch', () => {
  it('follows the model the chat runs', () => {
    expect(codexChatFast({ applied: { model: 'astra' }, serviceTier: 'priority' }, MODELS)).toEqual({ tier: FAST, on: true })
    expect(codexChatFast({ model: 'astra', modelPicked: true, serviceTier: 'default' }, MODELS)).toEqual({ tier: FAST, on: false })
    expect(codexChatFast({ model: 'mini', modelPicked: true, serviceTier: 'priority' }, MODELS)).toBeNull()
    // Nothing known yet: the default model's.
    expect(codexChatFast({}, MODELS)?.on).toBe(false)
    expect(codexTierFor(true, FAST)).toBe('priority')
    expect(codexTierFor(false, FAST)).toBe('default')
  })

  it('reaches the phone as settings.fast', () => {
    expect(viewSettings({ agent: 'codex', applied: { model: 'astra' }, serviceTier: 'priority' }, MODELS).fast).toBe(true)
    expect(viewSettings({ agent: 'codex', model: 'mini', modelPicked: true }, MODELS).fast).toBeUndefined()
    expect(viewSettings({ agent: 'claude' }, MODELS).fast).toBeUndefined()
  })
})

describe('terminal Codex', () => {
  it('takes the picks as its own flags', () => {
    expect(codexTerminalArgs({ mode: 'read-only', model: 'astra', effort: 'high', serviceTier: 'priority' }, []))
      .toEqual(['-s', 'read-only', '-a', 'on-request', '-m', 'astra', '-c', 'model_reasoning_effort=high', '-c', 'service_tier=priority'])
    expect(codexTerminalArgs({ mode: 'ask-review' }, [])).toEqual(['-s', 'workspace-write', '-a', 'on-request', '-c', 'approvals_reviewer="auto_review"'])
    expect(codexTerminalArgs({ mode: 'ask' }, [])).toContain('approvals_reviewer="user"')
    expect(codexTerminalArgs({ mode: 'auto' }, [])).toEqual(['-s', 'workspace-write', '-a', 'never'])
    expect(codexTerminalArgs({ mode: 'full-access' }, [])).toEqual(['--dangerously-bypass-approvals-and-sandbox'])
    // Not a Codex mode: left alone.
    expect(codexTerminalArgs({ mode: 'plan' }, [])).toEqual([])
  })

  it('leaves what the project args already set', () => {
    expect(codexTerminalArgs({ mode: 'auto', model: 'astra', effort: 'high', serviceTier: 'priority' }, ['--sandbox=read-only', '-m', 'x', '-c', 'model_reasoning_effort=low', '--config=service_tier=default'])).toEqual([])
  })

  it('goes ahead of the prompt', () => {
    expect(initialPromptArgs('codex', { text: 'go', model: 'astra', serviceTier: 'priority' }, [])).toEqual(['-m', 'astra', '-c', 'service_tier=priority', 'go'])
  })
})

describe('Codex quick tasks', () => {
  const submission: NewTaskSubmission = {
    target: { kind: 'project', projectId: 'p' },
    start: { agent: 'codex-chat', prompt: { text: 'go', mode: 'auto' } }
  }
  const config = { promptBoxCodexMode: 'full-access', promptBoxCodexModel: 'astra', promptBoxCodexEffort: 'ultra', promptBoxCodexFast: true }

  it('uses only Fast from the full form and checks the default model for support', () => {
    expect(withCodexFast(submission, config, MODELS).start?.prompt)
      .toEqual({ text: 'go', mode: 'auto', serviceTier: 'priority' })
    const noFastDefault = MODELS.map(m => m.isDefault ? { ...m, serviceTiers: [] } : m)
    expect(withCodexFast(submission, config, noFastDefault)).toEqual(submission)
    expect(withCodexFast(submission, { promptBoxCodexFast: false }, MODELS)).toEqual(submission)
  })

  it('leaves other agents alone', () => {
    const claude: NewTaskSubmission = { ...submission, start: { agent: 'claude-chat', prompt: { text: 'go' } } }
    expect(withCodexFast(claude, config, MODELS)).toEqual(claude)
  })
})

describe('Codex models before any chat', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

  const home = (cache: unknown, toml?: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-codex-home-'))
    dirs.push(dir)
    fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify(cache))
    if (toml !== undefined) fs.writeFileSync(path.join(dir, 'config.toml'), toml)
    return dir
  }

  const cache = {
    models: [
      { slug: 'b', display_name: 'B', visibility: 'list', priority: 2, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }], service_tiers: [{ id: 'priority', name: 'Fast', description: '1.5x' }] },
      { slug: 'a', display_name: 'A', visibility: 'list', priority: 1, supported_reasoning_levels: [] },
      { slug: 'hidden', visibility: 'hide', priority: 0 }
    ]
  }

  it('lists the cache best first, the configured model as default', () => {
    const models = readCodexModelOptions({ CODEX_HOME: home(cache, 'model = "b"\n[profiles.x]\nmodel = "a"\n') })
    expect(models).toEqual([
      { value: 'a', displayName: 'A' },
      { value: 'b', displayName: 'B', supportedEffortLevels: ['low', 'max'], defaultEffort: 'low', serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x' }], isDefault: true }
    ])
  })

  it('defaults to the first without a config, and keeps a hidden configured model', () => {
    expect(readCodexModelOptions({ CODEX_HOME: home(cache) })?.[0]).toMatchObject({ value: 'a', isDefault: true })
    expect(readCodexModelOptions({ CODEX_HOME: home(cache, "model = 'hidden'") })?.[0]).toMatchObject({ value: 'hidden', isDefault: true })
  })

  it('is null without a cache', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-codex-home-'))
    dirs.push(dir)
    expect(readCodexModelOptions({ CODEX_HOME: dir })).toBeNull()
  })

  it('reads top-level config keys only', () => {
    expect(codexConfigValue('model = "x"\nservice_tier = "priority"', 'service_tier')).toBe('priority')
    expect(codexConfigValue('[tui]\nmodel = "x"', 'model')).toBeUndefined()
  })
})
