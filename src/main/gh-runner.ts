import { execFile } from 'child_process'

/**
 * Runs the GitHub CLI (`gh`) with the login the user already has. It never
 * prompts, and DevTool never sees or stores the token.
 */

export type GhFailure = 'missing' | 'signed-out' | 'not-found' | 'timeout' | 'failed'

export type GhResult =
  | { ok: true; stdout: string }
  | { ok: false; failure: GhFailure; error: string }

export interface GhRunner {
  /** Never rejects. */
  run(args: readonly string[], options?: { timeoutMs?: number }): Promise<GhResult>
}

export interface GhCliDeps {
  /** Where `gh` is; null when it isn't installed. */
  executable: () => string | null
  env: () => NodeJS.ProcessEnv
}

const GH_TIMEOUT_MS = 30_000
/** A job's log can run to tens of megabytes. */
const MAX_BUFFER = 64 * 1024 * 1024

/** Why `gh` failed, from its exit code (4 is "needs a login") and what it said. */
export function ghFailure(code: number | string | undefined, stderr: string): GhFailure {
  if (code === 'ENOENT') return 'missing'
  if (code === 4 || /gh auth login|authentication token|HTTP 401|bad credentials/i.test(stderr)) return 'signed-out'
  if (/HTTP 40[4]|HTTP 410|could not resolve to a/i.test(stderr)) return 'not-found'
  return 'failed'
}

export class GhCli implements GhRunner {
  constructor(private readonly deps: GhCliDeps) {}

  run(args: readonly string[], options: { timeoutMs?: number } = {}): Promise<GhResult> {
    const file = this.deps.executable()
    if (!file) return Promise.resolve({ ok: false, failure: 'missing', error: 'gh is not installed' })
    return new Promise(resolve => {
      execFile(file, [...args], {
        env: { ...this.deps.env(), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_PAGER: '' },
        timeout: options.timeoutMs ?? GH_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
        windowsHide: true
      }, (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: String(stdout ?? '') })
          return
        }
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean }
        const said = String(stderr ?? '').trim()
        resolve({ ok: false, failure: e.killed ? 'timeout' : ghFailure(e.code, said), error: said.split('\n')[0] || e.message })
      })
    })
  }
}
