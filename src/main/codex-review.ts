import { spawn } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { endProcessGroup } from './process-group'

/**
 * Autopilot's Codex review: one headless `codex exec` over a task's diff
 * against its stream (the other agents' are in `agent-review.ts`). Codex runs read-only in the task's directory with the
 * user's own config (model, provider, flags: nothing is passed), keeps no
 * session, and answers in a fixed JSON shape so the verdict needs no guessing.
 */

/** What a reviewer said. */
export type AgentReview =
  | { status: 'clean' }
  | { status: 'findings'; text: string }
  | { status: 'failed'; error: string }

/** A review that takes longer than this is given up on. */
export const REVIEW_TIMEOUT_MS = 20 * 60_000

export const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    clean: { type: 'boolean' },
    findings: { type: 'string' }
  },
  required: ['clean', 'findings'],
  additionalProperties: false
}

/** A reviewer's last message (the schema's JSON, perhaps in a code fence) as a verdict. */
export function parseVerdict(raw: string, label = 'Codex'): AgentReview {
  const text = raw.trim()
  if (!text) return { status: 'failed', error: `${label} gave no answer` }
  try {
    const parsed: unknown = JSON.parse(/^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text)?.[1] ?? text)
    if (parsed && typeof parsed === 'object' && typeof (parsed as { clean?: unknown }).clean === 'boolean') {
      const { clean, findings } = parsed as { clean: boolean; findings?: unknown }
      const list = typeof findings === 'string' ? findings.trim() : ''
      if (clean || !list) return { status: 'clean' }
      return { status: 'findings', text: list }
    }
  } catch {
    // Not JSON: a reviewer that ignored the schema. Its prose is the findings.
  }
  return { status: 'findings', text }
}

export interface CodexReviewDeps {
  /** The user's `codex` (Settings › AI Tools override, else the login PATH); null when it isn't there. */
  executable(): string | null
  env(): NodeJS.ProcessEnv
  /** Windows: a `.cmd` shim runs through cmd.exe (`conptySpawnArgv`). */
  wrap?(file: string, args: string[]): { file: string; args: string[] }
  log(message: string): void
}

/** Runs one review in `cwd`. Never throws: anything that goes wrong is `failed`. */
export function runCodexReview(cwd: string, prompt: string, deps: CodexReviewDeps, timeoutMs = REVIEW_TIMEOUT_MS): Promise<AgentReview> {
  const file = deps.executable()
  if (!file) return Promise.resolve({ status: 'failed', error: 'Codex isn\'t installed (Settings › AI Tools)' })
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'devtool-codex-review-'))
    writeFileSync(join(dir, 'schema.json'), JSON.stringify(REVIEW_SCHEMA))
  } catch (err) {
    return Promise.resolve({ status: 'failed', error: err instanceof Error ? err.message : String(err) })
  }
  const outFile = join(dir, 'last-message.txt')
  return new Promise<AgentReview>((resolve) => {
    let settled = false
    let timedOut = false
    let stderr = ''
    const finish = (review: AgentReview): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* a temp dir; the OS sweeps it */ }
      if (review.status === 'failed') deps.log(`codexReview failed cwd=${cwd} error=${review.error}`)
      resolve(review)
    }
    let child: ReturnType<typeof spawn>
    try {
      const args = [
        'exec', '-s', 'read-only', '--ephemeral', '--skip-git-repo-check', '--color', 'never',
        '--output-schema', join(dir, 'schema.json'), '-o', outFile, '-C', cwd, '-'
      ]
      const argv = deps.wrap ? deps.wrap(file, args) : { file, args }
      child = spawn(argv.file, argv.args, { cwd, env: deps.env(), stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
    } catch (err) {
      finish({ status: 'failed', error: err instanceof Error ? err.message : String(err) })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      void endProcessGroup(child).then(() => finish({ status: 'failed', error: 'Codex took too long' }))
    }, timeoutMs)
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-2000) })
    child.on('error', (err) => finish({ status: 'failed', error: err.message }))
    child.on('close', (code) => {
      if (timedOut) return
      let out = ''
      try { out = readFileSync(outFile, 'utf8') } catch { /* no answer written */ }
      if (code !== 0 && !out.trim()) {
        const last = stderr.trim().split('\n').filter(Boolean).pop()
        finish({ status: 'failed', error: `Codex exited with ${code}${last ? `: ${last}` : ''}` })
        return
      }
      finish(parseVerdict(out))
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(prompt)
  })
}
