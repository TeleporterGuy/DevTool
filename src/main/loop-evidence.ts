import { promises as fs } from 'fs'
import path from 'path'
import type { LoopShot } from '../shared/types'
import { LOOP_SHOT_LIMIT } from '../shared/loop'

/**
 * The screenshots of Autopilot loops: an agent names image files it took
 * (`loop_evidence`, `submit_score`), DevTool copies them here so they outlive
 * the agent's scratch folder, and the task's loop strip reads them back.
 * `<dir>/<taskId>/<round>-<by>-<n>.<ext>`.
 */

const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
const MAX_BYTES = 8 * 1024 * 1024
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/
const SAFE_FILE = /^[A-Za-z0-9_.-]{1,120}$/

export class LoopEvidenceError extends Error {}

export class LoopEvidenceStore {
  constructor(private readonly dir: string) {}

  /**
   * Copies the agent's images in, named for round and agent; replaces what the
   * same agent gave for the same round. `base` resolves relative paths (the
   * agent's folder). Throws a {@link LoopEvidenceError} saying what's wrong.
   */
  async save(taskId: string, round: number, by: string, shots: { path: string; caption: string }[], base: string): Promise<LoopShot[]> {
    if (!SAFE_ID.test(taskId) || !SAFE_ID.test(by)) throw new LoopEvidenceError('Bad task or agent id.')
    if (shots.length > LOOP_SHOT_LIMIT) throw new LoopEvidenceError(`At most ${LOOP_SHOT_LIMIT} screenshots a round.`)
    const sources: { from: string; ext: string; caption: string }[] = []
    for (const shot of shots) {
      const from = path.resolve(base, shot.path)
      const ext = path.extname(from).toLowerCase()
      if (!TYPES[ext]) throw new LoopEvidenceError(`${shot.path}: only .png, .jpg, .webp or .gif images.`)
      const stat = await fs.stat(from).catch(() => null)
      if (!stat?.isFile()) throw new LoopEvidenceError(`${shot.path}: no such file. Give the screenshot's absolute path.`)
      if (stat.size > MAX_BYTES) throw new LoopEvidenceError(`${shot.path}: over 8 MB.`)
      sources.push({ from, ext, caption: shot.caption })
    }
    const folder = path.join(this.dir, taskId)
    await fs.mkdir(folder, { recursive: true })
    const prefix = `${round}-${by}-`
    for (const old of await fs.readdir(folder)) if (old.startsWith(prefix)) await fs.rm(path.join(folder, old), { force: true })
    const stamp = Date.now().toString(36)
    const saved: LoopShot[] = []
    for (const [i, source] of sources.entries()) {
      const file = `${prefix}${stamp}-${i}${source.ext}`
      await fs.copyFile(source.from, path.join(folder, file))
      saved.push({ file, caption: source.caption })
    }
    return saved
  }

  /** A saved screenshot as a data URL, or null when it isn't there. */
  async read(taskId: string, file: string): Promise<string | null> {
    if (!SAFE_ID.test(taskId) || !SAFE_FILE.test(file) || file.startsWith('.')) return null
    const type = TYPES[path.extname(file).toLowerCase()]
    if (!type) return null
    const data = await fs.readFile(path.join(this.dir, taskId, file)).catch(() => null)
    return data ? `data:${type};base64,${data.toString('base64')}` : null
  }
}
