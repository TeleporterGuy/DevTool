import { useSyncExternalStore } from 'react'
import type { ChatModelOption } from '../shared/claude-chat'

/**
 * The models an agent last offered on this machine, as main keeps them:
 * Claude Code's (`claude-models-get` and the `claude-models-changed` push) and
 * Gemini's (`gemini-models-get`, `gemini-models-changed`) and Vibe's, likewise. Empty until a chat of
 * that agent has started once.
 */

type Api = Partial<typeof window.api>

function modelStore(
  get: (api: Api) => (() => Promise<ChatModelOption[]>) | undefined,
  onChanged: (api: Api) => ((callback: (models: ChatModelOption[]) => void) => () => void) | undefined
): { subscribe: (listener: () => void) => () => void; getModels: () => ChatModelOption[] } {
  let models: ChatModelOption[] = []
  let started = false
  const listeners = new Set<() => void>()

  const set = (next: ChatModelOption[] | undefined): void => {
    // A stubbed api (tests) may answer nothing.
    if (!Array.isArray(next)) return
    models = next
    for (const listener of [...listeners]) listener()
  }
  const ensureStarted = (): void => {
    if (started || typeof window === 'undefined') return
    started = true
    const api = window.api as Api | undefined
    if (!api) return
    onChanged(api)?.(set)
    void get(api)?.().then(set).catch(() => {})
  }
  const getModels = (): ChatModelOption[] => {
    ensureStarted()
    return models
  }
  const subscribe = (listener: () => void): (() => void) => {
    ensureStarted()
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  return { subscribe, getModels }
}

const claude = modelStore((api) => api.claudeModelsGet, (api) => api.onClaudeModelsChanged)
const gemini = modelStore((api) => api.geminiModelsGet, (api) => api.onGeminiModelsChanged)
const vibe = modelStore((api) => api.vibeModelsGet, (api) => api.onVibeModelsChanged)
const codex = modelStore((api) => api.codexModelsGet, (api) => api.onCodexModelsChanged)

export function useClaudeModels(): ChatModelOption[] {
  return useSyncExternalStore(claude.subscribe, claude.getModels)
}

export function useGeminiModels(): ChatModelOption[] {
  return useSyncExternalStore(gemini.subscribe, gemini.getModels)
}

export function useVibeModels(): ChatModelOption[] {
  return useSyncExternalStore(vibe.subscribe, vibe.getModels)
}

/** Codex's models, from its models cache: there before any Codex chat has run. */
export function useCodexModels(): ChatModelOption[] {
  return useSyncExternalStore(codex.subscribe, codex.getModels)
}
