import { STREAM_PR_LISTED, type StreamPrCi, type StreamPrJob, type StreamPrJobState } from '../shared/stream-pr'
import type { GhRunner } from './gh-runner'

/**
 * A PR's checks as `gh pr view --json statusCheckRollup` gives them, and which
 * of their failures are new: what failed is read from the GitHub Actions logs
 * and looked up in the CI run on the PR's base commit (the one it branches off).
 */

/** One entry of `statusCheckRollup`: a check run, or an older commit status. */
export interface RollupEntry {
  __typename?: string
  name?: string
  workflowName?: string
  status?: string
  conclusion?: string
  detailsUrl?: string
  startedAt?: string
  completedAt?: string
  /** Commit statuses. */
  context?: string
  state?: string
  targetUrl?: string
}

/** A job with what the comparison needs and the windows don't. */
export interface PrJob extends StreamPrJob {
  workflow?: string
  /** GitHub Actions' job id; absent for other CI services. */
  jobId?: string
}

const time = (value: string | undefined): number | undefined => {
  const ms = value ? Date.parse(value) : NaN
  // An unset time comes as 0001-01-01.
  return ms > 0 ? ms : undefined
}

function checkRunState(entry: RollupEntry): StreamPrJobState {
  if ((entry.status ?? '').toUpperCase() !== 'COMPLETED') return 'running'
  switch ((entry.conclusion ?? '').toUpperCase()) {
    case 'SUCCESS':
    case 'NEUTRAL': return 'passed'
    case 'SKIPPED': return 'skipped'
    case 'CANCELLED':
    case 'STALE': return 'cancelled'
    // Waits for a maintainer to let it run.
    case 'ACTION_REQUIRED': return 'running'
    default: return 'failed'
  }
}

function statusState(entry: RollupEntry): StreamPrJobState {
  switch ((entry.state ?? '').toUpperCase()) {
    case 'SUCCESS': return 'passed'
    case 'FAILURE':
    case 'ERROR': return 'failed'
    default: return 'running'
  }
}

/** The rollup's jobs in its order, the latest attempt of each. */
export function jobsOfRollup(rollup: readonly RollupEntry[]): PrJob[] {
  const latest = new Map<string, PrJob>()
  for (const entry of rollup) {
    const status = entry.__typename === 'StatusContext'
    const name = (status ? entry.context : entry.name) || 'check'
    const url = (status ? entry.targetUrl : entry.detailsUrl) || undefined
    const job: PrJob = {
      name,
      state: status ? statusState(entry) : checkRunState(entry),
      ...(url ? { url } : {}),
      ...(entry.workflowName ? { workflow: entry.workflowName } : {})
    }
    const startedAt = time(entry.startedAt)
    const endedAt = time(entry.completedAt)
    if (startedAt) job.startedAt = startedAt
    if (endedAt && job.state !== 'running') job.endedAt = endedAt
    const jobId = /\/actions\/runs\/\d+\/job\/(\d+)/.exec(url ?? '')?.[1]
    if (jobId) job.jobId = jobId
    const key = `${entry.workflowName ?? ''}\0${name}`
    const seen = latest.get(key)
    if (!seen || (job.startedAt ?? 0) >= (seen.startedAt ?? 0)) latest.set(key, job)
  }
  return [...latest.values()]
}

/** What the jobs add up to before failures are compared; `null`: they need comparing. */
export function ciOfJobs(jobs: readonly StreamPrJob[]): StreamPrCi | null {
  if (jobs.length === 0) return 'none'
  if (jobs.some(job => job.state === 'running')) return 'running'
  if (jobs.some(job => job.state === 'failed')) return null
  return jobs.some(job => job.state === 'cancelled') ? 'unknown' : 'passed'
}

const ANSI = /\x1b\[[0-9;]*m/g
const LOG_TIME = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/

/**
 * The tests a job's log says failed. Reads Vitest's `FAIL  file > suite > test`
 * lines; empty for anything else, which is then compared by job and step.
 */
export function failedTestsOfLog(log: string): Set<string> {
  const failed = new Set<string>()
  for (const raw of log.split('\n')) {
    if (!raw.includes('FAIL')) continue
    const line = raw.replace(LOG_TIME, '').replace(ANSI, '').trimEnd()
    const match = /^\s*FAIL {2}(?:\|[^|]*\| )?(\S.*)$/.exec(line)
    if (match) failed.add(match[1])
  }
  return failed
}

/** A failed job of either side: its step, and the tests its log names (null: the log is gone). */
export interface FailedJob {
  name: string
  step?: string
  tests: ReadonlySet<string> | null
}

/** CI on the base commit: its failed jobs, or why it can't be compared with. */
export type BaseCi =
  | { ok: true; failed: readonly FailedJob[] }
  | { ok: false; note: string }

/**
 * Marks a failed PR job against the base commit's CI. Something that failed on
 * the base in any job is not new. When a base log is gone, a test not found
 * elsewhere can't be called new, so the job stays unmarked.
 */
export function compareJob(job: PrJob, failure: FailedJob, base: Extract<BaseCi, { ok: true }>): PrJob {
  const out: PrJob = { ...job, ...(failure.step ? { failedStep: failure.step } : {}) }
  const same = base.failed.find(candidate => candidate.name === job.name)
  if (!failure.tests) return out
  if (failure.tests.size === 0) {
    if (same && !same.tests) return out
    if (same && same.step === failure.step && same.tests?.size === 0) return { ...out, known: true }
    return { ...out, newFailures: [`${failure.step ?? 'The job'} failed`], newCount: 1 }
  }
  out.failedTests = failure.tests.size
  const fresh: string[] = []
  let elsewhere = 0
  for (const test of failure.tests) {
    if (same?.tests?.has(test)) continue
    if (base.failed.some(candidate => candidate.tests?.has(test))) elsewhere++
    else fresh.push(test)
  }
  if (elsewhere > 0) out.elsewhere = elsewhere
  if (fresh.length === 0) return { ...out, known: true }
  if (base.failed.some(candidate => !candidate.tests)) return out
  return { ...out, newFailures: fresh.slice(0, STREAM_PR_LISTED), newCount: fresh.length }
}

/** The verdict once every failed job was compared. */
export function ciOfCompared(jobs: readonly StreamPrJob[]): StreamPrCi {
  if (jobs.some(job => job.newCount)) return 'new'
  return jobs.some(job => job.state === 'cancelled' || (job.state === 'failed' && !job.known)) ? 'unknown' : 'known'
}

export interface Comparison {
  jobs: PrJob[]
  ci: StreamPrCi
  baseSha?: string
  note?: string
  /** GitHub didn't answer, or the base's CI still runs: ask again later. */
  retry: boolean
}

interface ActionsJob {
  id: number
  name: string
  conclusion: string | null
  steps?: { name: string; conclusion: string | null }[]
}

const failedStep = (job: ActionsJob): string | undefined => job.steps?.find(step => step.conclusion === 'failure')?.name
const isFailure = (conclusion: string | null): boolean => conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'startup_failure'

function parse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

async function eachOf<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }))
  return out
}

/** Set when an answer was missing for a passing reason (offline, a timeout), not because GitHub has none. */
interface Trouble { passing: boolean }

/** The tests a job's log names; null when the log can't be had. */
async function testsOf(gh: GhRunner, repo: string, jobId: string | number, trouble: Trouble): Promise<ReadonlySet<string> | null> {
  const log = await gh.run(['api', `repos/${repo}/actions/jobs/${jobId}/logs`], { timeoutMs: 60_000 })
  if (log.ok) return failedTestsOfLog(log.stdout)
  if (log.failure !== 'not-found') trouble.passing = true
  return null
}

/** The failed jobs of the base commit's latest run of each workflow in `workflows`. */
async function baseCi(gh: GhRunner, repo: string, sha: string, workflows: ReadonlySet<string>, trouble: Trouble): Promise<BaseCi & { retry?: boolean }> {
  const short = sha.slice(0, 7)
  const answer = await gh.run(['api', `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`])
  const runs = answer.ok ? parse<{ workflow_runs?: { id: number; name: string; event: string; status: string; conclusion: string | null; created_at: string }[] }>(answer.stdout)?.workflow_runs : null
  if (!runs) return { ok: false, note: `GitHub didn't list CI on the base commit ${short}`, retry: true }
  const failed: FailedJob[] = []
  for (const workflow of workflows) {
    const run = runs.filter(candidate => candidate.name === workflow)
      .sort((a, b) => Number(b.event === 'push') - Number(a.event === 'push') || b.created_at.localeCompare(a.created_at))[0]
    if (!run) return { ok: false, note: `CI never ran on the base commit ${short}` }
    if (run.status !== 'completed') return { ok: false, note: `CI on the base commit ${short} is still running`, retry: true }
    if (run.conclusion === 'success') continue
    if (run.conclusion !== 'failure') return { ok: false, note: `CI on the base commit ${short} didn't finish` }
    const listed = await gh.run(['api', `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`])
    const jobs = listed.ok ? parse<{ jobs?: ActionsJob[] }>(listed.stdout)?.jobs : null
    if (!jobs) return { ok: false, note: `GitHub didn't list the jobs of the base commit ${short}`, retry: true }
    failed.push(...await eachOf(jobs.filter(job => isFailure(job.conclusion)), 4, async job => ({
      name: job.name,
      step: failedStep(job),
      tests: await testsOf(gh, repo, job.id, trouble)
    })))
  }
  return { ok: true, failed }
}

/** Compares a finished PR's failed jobs with CI on the commit it branches off. */
export async function compareWithBase(gh: GhRunner, options: {
  repo: string
  baseOid: string
  headSha: string
  jobs: readonly PrJob[]
}): Promise<Comparison> {
  const { repo, jobs } = options
  const undecided = (note: string, retry: boolean, baseSha?: string): Comparison =>
    ({ jobs: [...jobs], ci: 'unknown', note, retry, ...(baseSha ? { baseSha } : {}) })
  const failing = jobs.filter(job => job.state === 'failed')
  const actions = failing.filter(job => job.jobId && job.workflow)
  if (actions.length === 0) return undecided('Only GitHub Actions jobs can be compared', false)

  const merged = await gh.run(['api', `repos/${repo}/compare/${options.baseOid}...${options.headSha}`, '--jq', '.merge_base_commit.sha'])
  const baseSha = merged.ok ? merged.stdout.trim() : ''
  if (!/^[0-9a-f]{40}$/.test(baseSha)) return undecided('GitHub didn\'t name the commit this PR branches off', true)

  const trouble: Trouble = { passing: false }
  const base = await baseCi(gh, repo, baseSha, new Set(actions.map(job => job.workflow!)), trouble)
  if (!base.ok) return undecided(base.note, base.retry === true, baseSha)

  const compared = new Map(await eachOf(actions, 4, async (job): Promise<[PrJob, PrJob]> => {
    const [detail, tests] = await Promise.all([
      gh.run(['api', `repos/${repo}/actions/jobs/${job.jobId}`]),
      testsOf(gh, repo, job.jobId!, trouble)
    ])
    const info = detail.ok ? parse<ActionsJob>(detail.stdout) : null
    // Neither its step nor a test: nothing to compare it by.
    if (!info && !tests?.size) {
      trouble.passing = true
      return [job, job]
    }
    return [job, compareJob(job, { name: job.name, step: info ? failedStep(info) : undefined, tests }, base)]
  }))
  const out = jobs.map(job => compared.get(job) ?? job)
  const ci = ciOfCompared(out)
  return {
    jobs: out,
    ci,
    baseSha,
    retry: ci === 'unknown' && trouble.passing,
    ...(ci === 'unknown' ? { note: 'Some logs are gone, or a check isn\'t GitHub Actions' } : {})
  }
}
