import fs from 'node:fs'
import type { ChatModelOption } from '../shared/claude-chat'

export interface ClaudeModelsRefresherDeps {
  /** The `claude` chats run, or null when there is none or Claude is off. */
  executable: () => string | null
  /** Its model list, from a short-lived `claude`; null when it didn't answer. */
  probe: (executable: string) => Promise<ChatModelOption[] | null>
  report: (models: ChatModelOption[]) => void
  /** Identifies the installed build (default `installedBuild`). */
  build?: (executable: string) => string | null
  /** How often to look at the installed file (default 1 minute). */
  intervalMs?: number
  /** The first look, after startup settles (default 3 seconds). */
  firstMs?: number
}

/** Probes that may fail for one build before waiting for the next one. */
const MAX_ATTEMPTS = 3

/** Path (symlinks followed), size and mtime: changes whenever `claude` is updated. */
export function installedBuild(executable: string): string | null {
  try {
    const real = fs.realpathSync(executable)
    const stat = fs.statSync(real)
    return `${real}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return null
  }
}

/**
 * Keeps the New task box's model list matching the installed `claude`: asks it
 * once at startup, and again whenever the installed file changes. Without this
 * the list stays the old version's until a Claude chat starts. Between updates
 * a look only stats the file; no process runs.
 */
export class ClaudeModelsRefresher {
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private stopped = false
  private build: string | null = null
  private attempts = 0

  constructor(private readonly deps: ClaudeModelsRefresherDeps) {}

  start(): void {
    this.stopped = false
    this.schedule(this.deps.firstMs ?? 3_000)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** One look now: runs `claude` only for a build whose list has not been read. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return
    const executable = this.deps.executable()
    const build = executable && (this.deps.build ?? installedBuild)(executable)
    if (!executable || !build) return
    if (build !== this.build) {
      this.build = build
      this.attempts = 0
    }
    if (this.attempts >= MAX_ATTEMPTS) return
    this.attempts++
    this.running = true
    try {
      const models = await this.deps.probe(executable)
      if (this.stopped || !models?.length) return
      this.attempts = MAX_ATTEMPTS
      this.deps.report(models)
    } catch {
      // Tried again at the next look.
    } finally {
      this.running = false
    }
  }

  private schedule(delay: number): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick().finally(() => this.schedule(this.deps.intervalMs ?? 60_000))
    }, delay)
    this.timer.unref?.()
  }
}
