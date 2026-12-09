import React, { useMemo } from 'react'
import { CHAT_PERMISSION_MODES, GEMINI_CHAT_MODES, type ChatModelOption } from '../../shared/claude-chat'
import { useClaudeModels, useGeminiModels } from '../claudeModels'
import { isChatTabType, type AppConfig, type PromptBoxAgent } from '../../shared/types'
import ChipMenu from './claude-chat/ChipMenu'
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

/** Gemini's model chip: Default, then what Gemini last offered (none until a Gemini chat has run once). */
export function geminiModelOptions(models: ChatModelOption[]): { value: string; label: string; description?: string }[] {
  return [
    { value: '', label: 'Default', description: 'What your Gemini settings pick' },
    ...models.filter((m) => m.value !== 'default').map((m) => ({ value: m.value, label: m.displayName, ...(m.description ? { description: m.description } : {}) }))
  ]
}

export function useModelOptions(family: ModeFamily = 'claude'): { value: string; label: string; description?: string }[] {
  const claude = useClaudeModels()
  const gemini = useGeminiModels()
  return useMemo(() => family === 'gemini' ? geminiModelOptions(gemini) : modelOptions(claude), [family, claude, gemini])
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
const MODE_CYCLE = ['', 'default', 'acceptEdits', 'plan', 'auto']
const GEMINI_MODE_CYCLE = ['', 'autoEdit', 'auto', 'plan', 'yolo']

/** Whose permission modes an agent takes in the prompt boxes: Claude's or Gemini's; Codex and Pi keep their own config. */
export type ModeFamily = 'claude' | 'gemini'

export function modeFamily(agent: PromptBoxAgent | null | undefined): ModeFamily | null {
  if (agent === 'claude-chat' || agent === 'claude') return 'claude'
  if (agent === 'gemini-chat' || agent === 'gemini') return 'gemini'
  return null
}

export function modeOptions(family: ModeFamily): { value: string; label: string; description?: string }[] {
  return family === 'gemini' ? GEMINI_MODE_OPTIONS : MODE_OPTIONS
}

/** Shift+Tab's next permission mode. */
export function nextMode(mode: string, family: ModeFamily = 'claude'): string {
  const cycle = family === 'gemini' ? GEMINI_MODE_CYCLE : MODE_CYCLE
  return cycle[(cycle.indexOf(mode) + 1) % cycle.length]
}

export function modeLabel(mode: string, family: ModeFamily = 'claude'): string {
  return modeOptions(family).find((m) => m.value === mode)?.label ?? 'Default'
}

/** The mode the prompt boxes last started this family's agent in. */
export function rememberedMode(config: Partial<Pick<AppConfig, 'promptBoxMode' | 'promptBoxGeminiMode'>> | null | undefined, family: ModeFamily): string {
  return (family === 'gemini' ? config?.promptBoxGeminiMode : config?.promptBoxMode) ?? ''
}

/** The config change that remembers a family's mode for next time. */
export function rememberModePatch(family: ModeFamily, mode: string): Partial<Pick<AppConfig, 'promptBoxMode' | 'promptBoxGeminiMode'>> {
  return family === 'gemini' ? { promptBoxGeminiMode: mode } : { promptBoxMode: mode }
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
