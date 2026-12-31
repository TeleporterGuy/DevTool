import React, { useMemo, useState } from 'react'
import { CHAT_PERMISSION_MODES, CODEX_CHAT_MODES, DEFAULT_CODEX_MODE, GEMINI_CHAT_MODES, VIBE_CHAT_MODES, type ChatModelOption } from '../../shared/claude-chat'
import { codexDefaultModelOption, codexEffortLevels, codexFastTier, codexModelOption, codexStartPrompt, rememberCodexPatch, rememberedCodexPicks, resolveCodexPicks, type CodexPickState } from '../../shared/codex-options'
export { rememberCodexPatch, rememberedCodexPicks }
import { useClaudeModels, useCodexModels, useGeminiModels, useVibeModels } from '../claudeModels'
import { isChatTabType, type AppConfig, type PromptBoxAgent } from '../../shared/types'
import ChipMenu from './claude-chat/ChipMenu'
import { FastChip } from './claude-chat/FastChip'
import { MODE_HELP } from './claude-chat/Composer'
import { PROMPT_BOX_AGENT_LABEL } from './promptBox'

/**
 * The chips under a first-prompt box — agent, model, mode, effort — shared by an
 * empty task's prompt box and the New task composer.
 */

// Before any Claude chat has run, Claude Code's own list (`supportedModels()`) is
// unknown, so the box offers the aliases every version accepts.
const ALIAS_MODELS: ChatModelOption[] = [
  { value: 'opus', displayName: 'Opus' },
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'haiku', displayName: 'Haiku' }
]

/** The model chip's options: Default, then every model Claude Code last offered (as the chat's picker lists them). */
export function modelOptions(models: ChatModelOption[]): { value: string; label: string; description?: string }[] {
  const pickable = models.filter((m) => m.value !== 'default')
  return [
    { value: '', label: 'Default', description: 'What your Claude settings pick' },
    ...(pickable.length ? pickable : ALIAS_MODELS).map((m) => ({ value: m.value, label: m.displayName, ...(m.description ? { description: m.description } : {}) }))
  ]
}

/** Antigravity's and Vibe's model chip: Default, then what the agent last offered (none until a chat of it has run once). */
export function offeredModelOptions(models: ChatModelOption[], agent: string): { value: string; label: string; description?: string }[] {
  return [
    { value: '', label: 'Default', description: `What your ${agent} settings pick` },
    ...models.filter((m) => m.value !== 'default').map((m) => ({ value: m.value, label: m.displayName, ...(m.description ? { description: m.description } : {}) }))
  ]
}

/** Codex's model chip: Default (naming the model it runs), then the models its cache lists. */
export function codexModelOptions(models: ChatModelOption[]): { value: string; label: string; description?: string }[] {
  const fallback = codexDefaultModelOption(models)
  return [
    { value: '', label: 'Default', description: fallback ? `${fallback.displayName}, as your Codex config picks` : 'What your Codex config picks' },
    ...models.map((m) => ({ value: m.value, label: m.displayName, ...(m.description ? { description: m.description } : {}) }))
  ]
}

export function useModelOptions(family: ModeFamily = 'claude'): { value: string; label: string; description?: string }[] {
  const claude = useClaudeModels()
  const gemini = useGeminiModels()
  const vibe = useVibeModels()
  const codex = useCodexModels()
  return useMemo(
    () => family === 'gemini' ? offeredModelOptions(gemini, 'Antigravity') : family === 'vibe' ? offeredModelOptions(vibe, 'Vibe') : family === 'codex' ? codexModelOptions(codex) : modelOptions(claude),
    [family, claude, gemini, vibe, codex]
  )
}

/** Codex's effort chip for a model pick: Default (its own level), then the levels the model takes. */
export function codexEffortOptions(models: ChatModelOption[], picked: string): { value: string; label: string }[] {
  const fallback = codexModelOption(models, picked)?.defaultEffort
  return [
    { value: '', label: fallback ? `Default (${fallback})` : 'Default' },
    ...codexEffortLevels(models, picked).map((level) => ({ value: level, label: level }))
  ]
}
export const EFFORT_OPTIONS = [
  { value: '', label: 'Default' },
  ...['low', 'medium', 'high', 'xhigh', 'max'].map((level) => ({ value: level, label: level }))
]
export const MODE_OPTIONS = [
  { value: '', label: 'Default', description: 'Whatever your Claude settings choose' },
  ...CHAT_PERMISSION_MODES.map((m) => ({ value: m.value, label: m.label, description: MODE_HELP[m.value] }))
]
export const GEMINI_MODE_OPTIONS = [
  { value: '', label: 'Default', description: 'Ask before edits and commands' },
  ...GEMINI_CHAT_MODES.filter((m) => m.value !== 'default').map((m) => ({ value: m.value, label: m.label, description: m.description }))
]
export const VIBE_MODE_OPTIONS = [
  { value: '', label: 'Default', description: 'Whatever your Vibe settings choose' },
  ...VIBE_CHAT_MODES.map((m) => ({ ...m }))
]
export const CODEX_MODE_OPTIONS = CODEX_CHAT_MODES.map((m) => ({ ...m }))
const MODE_CYCLE = ['', 'default', 'acceptEdits', 'plan', 'auto']
const GEMINI_MODE_CYCLE = ['', 'autoEdit', 'auto', 'plan', 'yolo']
const VIBE_MODE_CYCLE: string[] = VIBE_MODE_OPTIONS.map((m) => m.value)
const CODEX_MODE_CYCLE: string[] = CODEX_MODE_OPTIONS.map((m) => m.value)

/** Whose permission modes an agent takes in the prompt boxes: Claude's, Antigravity's, Vibe's or Codex's; Pi has none. */
export type ModeFamily = 'claude' | 'gemini' | 'vibe' | 'codex'

export function modeFamily(agent: PromptBoxAgent | null | undefined): ModeFamily | null {
  if (agent === 'claude-chat' || agent === 'claude') return 'claude'
  if (agent === 'gemini-chat' || agent === 'gemini') return 'gemini'
  if (agent === 'vibe-chat' || agent === 'vibe') return 'vibe'
  if (agent === 'codex-chat' || agent === 'codex') return 'codex'
  return null
}

export function modeOptions(family: ModeFamily): { value: string; label: string; description?: string }[] {
  return family === 'gemini' ? GEMINI_MODE_OPTIONS : family === 'vibe' ? VIBE_MODE_OPTIONS : family === 'codex' ? CODEX_MODE_OPTIONS : MODE_OPTIONS
}

/** Shift+Tab's next permission mode. */
export function nextMode(mode: string, family: ModeFamily = 'claude'): string {
  const cycle = family === 'gemini' ? GEMINI_MODE_CYCLE : family === 'vibe' ? VIBE_MODE_CYCLE : family === 'codex' ? CODEX_MODE_CYCLE : MODE_CYCLE
  return cycle[(cycle.indexOf(mode) + 1) % cycle.length]
}

export function modeLabel(mode: string, family: ModeFamily = 'claude'): string {
  return modeOptions(family).find((m) => m.value === mode)?.label ?? 'Default'
}

type RememberedModes = Pick<AppConfig, 'promptBoxMode' | 'promptBoxGeminiMode' | 'promptBoxVibeMode' | 'promptBoxCodexMode'>

/** The mode the prompt boxes last started this family's agent in. */
export function rememberedMode(config: Partial<RememberedModes> | null | undefined, family: ModeFamily): string {
  return (family === 'gemini' ? config?.promptBoxGeminiMode : family === 'vibe' ? config?.promptBoxVibeMode : family === 'codex' ? config?.promptBoxCodexMode || DEFAULT_CODEX_MODE : config?.promptBoxMode) ?? ''
}

/** The config change that remembers a family's mode for next time. */
export function rememberModePatch(family: ModeFamily, mode: string): Partial<RememberedModes> {
  return family === 'gemini' ? { promptBoxGeminiMode: mode } : family === 'vibe' ? { promptBoxVibeMode: mode } : family === 'codex' ? { promptBoxCodexMode: mode } : { promptBoxMode: mode }
}

export interface CodexPicks extends CodexPickState {
  models: ChatModelOption[]
  setModel: (model: string) => void
  setEffort: (effort: string) => void
  setFast: (fast: boolean) => void
  /** The PendingPrompt fields that start a task on these picks. */
  start: () => { model?: string; effort?: string; serviceTier?: string }
  /** The config change that remembers them for next time. */
  remember: () => Pick<AppConfig, 'promptBoxCodexModel' | 'promptBoxCodexEffort' | 'promptBoxCodexFast'>
}

/** A prompt box's Codex picks: the remembered ones until changed here. */
export function useCodexPicks(
  config: Partial<Pick<AppConfig, 'promptBoxCodexModel' | 'promptBoxCodexEffort' | 'promptBoxCodexFast'>> | null | undefined,
  initial?: CodexPickState | null
): CodexPicks {
  const models = useCodexModels()
  const [own, setOwn] = useState<Partial<CodexPickState>>(() => initial ?? {})
  const remembered = rememberedCodexPicks(config)
  const picks = resolveCodexPicks(models, { ...remembered, ...own })
  return {
    models,
    ...picks,
    setModel: (model) => setOwn((prev) => ({ ...prev, model })),
    setEffort: (effort) => setOwn((prev) => ({ ...prev, effort })),
    setFast: (fast) => setOwn((prev) => ({ ...prev, fast })),
    start: () => codexStartPrompt(models, picks),
    remember: () => rememberCodexPatch(picks)
  }
}

/**
 * Codex's model, effort and Fast chips. Effort lists what the picked model takes;
 * Fast shows only for a model with a Fast tier.
 */
export function CodexChips({ models, model, effort, fast, onModel, onEffort, onFast, placement, showModel = true }: {
  models: ChatModelOption[]
  model: string
  effort: string
  fast: boolean
  onModel: (model: string) => void
  onEffort: (effort: string) => void
  onFast: (fast: boolean) => void
  placement?: 'up' | 'down'
  showModel?: boolean
}): React.ReactElement {
  const modelChoices = codexModelOptions(models)
  const effortChoices = codexEffortOptions(models, model)
  const tier = codexFastTier(codexModelOption(models, model))
  return (
    <>
      {showModel && models.length > 0 && (
        <ChipMenu label={`Model: ${modelChoices.find((m) => m.value === model)?.label ?? model}`} title="Model" placement={placement} options={modelChoices} value={model} onChange={onModel} />
      )}
      {effortChoices.length > 1 && (
        <ChipMenu label={`Effort: ${effortChoices.find((e) => e.value === effort)?.label ?? effort}`} title="Reasoning effort" placement={placement} options={effortChoices} value={effort} onChange={onEffort} />
      )}
      {tier && <FastChip on={fast} description={tier.description} onChange={onFast} />}
    </>
  )
}

/** The agent chip: like ChipMenu, but it stands out, since it decides what Enter starts. */
export function AgentMenu({ agents, value, onChange, placement }: {
  agents: PromptBoxAgent[]
  value: PromptBoxAgent
  onChange: (agent: PromptBoxAgent) => void
  placement?: 'up' | 'down'
}): React.ReactElement {
  if (agents.length === 1) {
    return <span className="inline-flex items-center h-5 px-1.5 rounded-md bg-surface-3 text-xs text-text">{PROMPT_BOX_AGENT_LABEL[value]}</span>
  }
  return (
    <div className="[&>div>button]:bg-surface-3 [&>div>button]:text-text">
      <ChipMenu
        label={PROMPT_BOX_AGENT_LABEL[value]}
        title="Agent"
        placement={placement}
        options={agents.map((a) => ({ value: a, label: PROMPT_BOX_AGENT_LABEL[a], description: isChatTabType(a) ? 'Chat view' : 'Terminal view' }))}
        value={value}
        onChange={(next) => onChange(next as PromptBoxAgent)}
      />
    </div>
  )
}
