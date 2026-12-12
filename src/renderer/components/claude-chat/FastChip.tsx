import React from 'react'
import { Zap } from 'lucide-react'
import type { ChatModelOption, ChatSessionInfo } from '../../../shared/claude-chat'
import { codexChatFast, codexTierFor } from '../../../shared/codex-options'

/** Codex's Fast switch: a chip that lights up when on. */
export function FastChip({ on, description, onChange, disabled }: {
  on: boolean
  description?: string
  onChange: (on: boolean) => void
  disabled?: boolean
}): React.ReactElement {
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-0.5 h-5 px-1.5 rounded-md border-0 text-xs cursor-pointer disabled:cursor-default disabled:opacity-50 ${on ? 'bg-accent/15 text-accent' : 'bg-transparent text-text-muted hover:text-text hover:bg-surface-3'}`}
      title={`Fast${description ? `: ${description}` : ''} (${on ? 'on' : 'off'})`}
      aria-pressed={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      data-testid="codex-fast-chip"
    >
      <Zap size={11} strokeWidth={2.25} fill={on ? 'currentColor' : 'none'} />
      Fast
    </button>
  )
}

/**
 * A running Codex chat's Fast switch, next to its model and effort: shown when
 * the model it runs has a Fast tier, and applied to the running turn too.
 */
export function CodexFastChip({ tabId, info, models, disabled }: {
  tabId: string
  info: ChatSessionInfo
  models: ChatModelOption[]
  disabled?: boolean
}): React.ReactElement | null {
  const fast = codexChatFast(info, models)
  if (!fast) return null
  return (
    <FastChip
      on={fast.on}
      description={fast.tier.description}
      disabled={disabled}
      onChange={(on) => { void window.api.chatSetServiceTier(tabId, codexTierFor(on, fast.tier)) }}
    />
  )
}
