import fs from 'node:fs'
import path from 'node:path'

/**
 * Mistral Vibe's saved sessions, for the token counts. Vibe compacts a session's
 * journal as it goes, so there is no line per answer to add up: what stays is
 * `listing-summary.json`, with the session's running total. A subagent has a
 * session, and a total, of its own.
 */

/** `<root>/<session id>/listing-summary.json` of every saved session. */
export async function vibeSessions(root: string): Promise<string[]> {
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter(entry => entry.isDirectory()).map(entry => path.join(root, entry.name, 'listing-summary.json'))
}

export interface VibeSessionTotal {
  cwd: string | null
  model: string
  /** When the session last changed (ms). */
  updatedAt: number
  /** Fresh input, output, cache read, cache write. */
  totals: [number, number, number, number]
}

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

export function parseVibeSummary(text: string): VibeSessionTotal | null {
  const entry = obj(obj(JSON.parse(text))?.entry)
  const session = obj(entry?.session)
  const usage = obj(session?.tokenUsage)
  const metadata = obj(entry?.metadata)
  if (!usage || typeof session?.updatedAt !== 'number') return null
  // Vibe counts cached input inside inputTokens.
  const cached = count(usage.cachedInputTokens)
  return {
    cwd: typeof metadata?.cwd === 'string' ? metadata.cwd : null,
    model: typeof metadata?.active_model === 'string' && metadata.active_model ? metadata.active_model : 'unknown',
    updatedAt: session.updatedAt,
    totals: [Math.max(0, count(usage.inputTokens) - cached), count(usage.outputTokens), cached, 0]
  }
}
