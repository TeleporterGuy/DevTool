import { expandArtifactCommand } from '../../shared/artifact-preview'
import { useSyncExternalStore } from 'react'

export interface ArtifactSelection {
  source: string
  title: string
  group: string
  label: string
}

const drafts = new Map<string, ArtifactSelection[]>()
const empty: ArtifactSelection[] = []
const listeners = new Set<() => void>()

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function useArtifactSelections(tabId?: string) {
  return useSyncExternalStore(subscribe, () => tabId && drafts.get(tabId) || empty)
}

export function updateSelections(tabId: string, values: ArtifactSelection[]) {
  if (values.length) drafts.set(tabId, values)
  else drafts.delete(tabId)
  for (const fn of listeners) fn()
}

export function addSelection(tabId: string, value: ArtifactSelection) {
  const values = (drafts.get(tabId) ?? []).filter(v => v.source !== value.source || v.group !== value.group)
  updateSelections(tabId, [...values.slice(-19), value])
}

export function selectionFromMessage(message: string, source: string, title: string): ArtifactSelection | null {
  if (!message.startsWith('devtool-select:') || message.length > 1024) return null
  try {
    const { label, group } = JSON.parse(message.slice('devtool-select:'.length))
    if (typeof label !== 'string' || typeof group !== 'string' || !label.trim() || label.length > 160 || group.length > 60 || /[\r\n]/.test(label + group)) return null
    return { source, title, group, label }
  } catch { return null }
}

export function artifactPrompt(text: string, selections: ArtifactSelection[]): string {
  const prompt = expandArtifactCommand(text)
  return [
    ...selections.map(({ title, group, label }) => '[Artifact ' + JSON.stringify(title) + (group ? ' · ' + group : '') + '] ' + label),
    prompt
  ].join('\n').trim()
}
