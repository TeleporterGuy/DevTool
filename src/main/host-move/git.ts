import { execFile } from 'child_process'
import os from 'os'
import type { GitResult } from '../git-runner'
import { GitError } from '../git-runner'

/**
 * git for the move engine: execFile (no shell), a configurable binary and
 * environment, and no time limit by default (a clone or a full bundle can take
 * a while). The environment drops the variables that point git at another
 * repository, which a hook or an agent's shell could have left set, and turns
 * off prompts: a clone that needs a password fails instead of hanging.
 */

/** Where the engine runs: a desktop for local projects, or a server process. Tests point these at temp dirs. */
export interface MoveHostEnv {
  homeDir: string
  env: NodeJS.ProcessEnv
  /** The git binary; `git` on PATH by default. */
  gitBin?: string
}

const REPO_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_CEILING_DIRECTORIES'
]

export function localMoveHost(): MoveHostEnv {
  return { homeDir: os.homedir(), env: process.env }
}

const MAX_BUFFER = 256 * 1024 * 1024

export class MoveGit {
  private readonly env: NodeJS.ProcessEnv

  /** `configArgs` go before every command (`-c key=value` pairs). */
  constructor(private readonly host: MoveHostEnv, private readonly configArgs: readonly string[] = []) {
    const env: NodeJS.ProcessEnv = { ...host.env, HOME: host.homeDir, GIT_TERMINAL_PROMPT: '0' }
    for (const name of REPO_VARS) delete env[name]
    this.env = env
  }

  run(args: readonly string[], cwd: string, timeoutMs = 0): Promise<GitResult> {
    return new Promise(resolve => {
      execFile(this.host.gitBin ?? 'git', [...this.configArgs, ...args], {
        cwd, env: this.env, timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: 'utf8'
      }, (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 })
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean }
        if (typeof e.code === 'number') return resolve({ stdout, stderr, code: e.code })
        resolve({ stdout, stderr: stderr || e.message, code: -1, failure: e.killed ? 'timeout' : 'spawn' })
      })
    })
  }

  /** stdout of a call that must succeed; throws {@link GitError} otherwise. */
  async out(args: readonly string[], cwd: string): Promise<string> {
    const result = await this.run(args, cwd)
    if (result.code !== 0) throw new GitError(args, result)
    return result.stdout
  }

  /** Trimmed stdout, or null when git failed. */
  async maybe(args: readonly string[], cwd: string): Promise<string | null> {
    const result = await this.run(args, cwd)
    return result.code === 0 ? result.stdout.trim() : null
  }
}
