import { describe, expect, it } from 'vitest'
import { ciOfJobs, compareWithBase, failedTestsOfLog, jobsOfRollup, type RollupEntry } from '../src/main/pr-ci'
import { ghFailure, type GhResult, type GhRunner } from '../src/main/gh-runner'

const HEAD = 'a'.repeat(40)
const BASE_TIP = 'b'.repeat(40)
const MERGE_BASE = 'c'.repeat(40)
const T = '2026-12-20T22:10:10.6016771Z '

/** What a runner prints for these failed tests, colours and timestamps included. */
function log(...tests: string[]): string {
  return [
    `\uFEFF${T}##[group]Run npm test`,
    `${T} \x1b[32m✓\x1b[39m tests/ok.test.ts (3 tests) 5ms`,
    `${T}\x1b[31m⎯⎯⎯⎯⎯⎯⎯\x1b[39m\x1b[1m\x1b[41m Failed Tests ${tests.length} \x1b[49m\x1b[22m`,
    ...tests.map(test => `${T}\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m ${test}`),
    `${T}##[error]Process completed with exit code 1.`
  ].join('\n')
}

function check(name: string, id: number, conclusion = 'FAILURE', extra: Partial<RollupEntry> = {}): RollupEntry {
  return {
    __typename: 'CheckRun', name, workflowName: 'CI', status: 'COMPLETED', conclusion,
    detailsUrl: `https://github.com/o/r/actions/runs/1/job/${id}`,
    startedAt: '2026-12-20T22:06:00Z', completedAt: '2026-12-20T22:12:00Z', ...extra
  }
}

interface FakeJob { id: number; name: string; conclusion?: string; step?: string; log?: string | null }

/** A `gh` that knows one repository: the PR's jobs, and the base commit's run. */
function fakeGh(options: { pr: FakeJob[]; base?: FakeJob[] | null; baseRun?: { status?: string; conclusion?: string } }): GhRunner & { calls: string[] } {
  const all = [...options.pr, ...(options.base ?? [])]
  const job = (j: FakeJob) => ({ id: j.id, name: j.name, conclusion: j.conclusion ?? 'failure', steps: [{ name: 'Install', conclusion: 'success' }, { name: j.step ?? 'Test', conclusion: 'failure' }] })
  const ok = (value: unknown): GhResult => ({ ok: true, stdout: typeof value === 'string' ? value : JSON.stringify(value) })
  const calls: string[] = []
  return {
    calls,
    run: async (args) => {
      const path = args[1]
      calls.push(path)
      if (path.includes('/compare/')) return ok(`${MERGE_BASE}\n`)
      if (path.includes('/actions/runs?')) {
        expect(path).toContain(`head_sha=${MERGE_BASE}`)
        return ok({ workflow_runs: options.base === null ? [] : [
          { id: 7, name: 'CI', event: 'push', status: options.baseRun?.status ?? 'completed', conclusion: options.baseRun?.conclusion ?? 'failure', created_at: '2026-12-15T00:00:00Z' },
          { id: 8, name: 'Mobile', event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-15T00:00:00Z' }
        ] })
      }
      if (path.includes('/actions/runs/7/jobs')) return ok({ jobs: (options.base ?? []).map(job) })
      const id = Number(/\/actions\/jobs\/(\d+)/.exec(path)?.[1])
      const found = all.find(j => j.id === id)!
      if (!path.endsWith('/logs')) return ok(job(found))
      return found.log === null ? { ok: false, failure: 'not-found', error: 'HTTP 410' } : ok(found.log ?? '')
    }
  }
}

const compare = (gh: GhRunner, rollup: RollupEntry[]) =>
  compareWithBase(gh, { repo: 'o/r', baseOid: BASE_TIP, headSha: HEAD, jobs: jobsOfRollup(rollup) })

describe('a PR\'s jobs', () => {
  it('reads check runs and commit statuses, keeping the latest attempt of each', () => {
    const jobs = jobsOfRollup([
      check('test', 1, 'FAILURE'),
      check('test', 2, 'SUCCESS', { startedAt: '2026-12-20T23:00:00Z' }),
      check('lint', 3, '', { status: 'IN_PROGRESS', completedAt: '0001-01-01T00:00:00Z' }),
      check('docs', 4, 'SKIPPED'),
      { __typename: 'StatusContext', context: 'ci/other', state: 'FAILURE', targetUrl: 'https://ci.example/1' }
    ])
    expect(jobs.map(job => [job.name, job.state])).toEqual([['test', 'passed'], ['lint', 'running'], ['docs', 'skipped'], ['ci/other', 'failed']])
    expect(jobs[0].jobId).toBe('2')
    expect(jobs[1].endedAt).toBeUndefined()
    expect(jobs[3]).toMatchObject({ url: 'https://ci.example/1' })
  })

  it('adds them up, leaving failures to be compared', () => {
    const ci = (...rollup: RollupEntry[]) => ciOfJobs(jobsOfRollup(rollup))
    expect(ci()).toBe('none')
    expect(ci(check('a', 1), check('b', 2, '', { status: 'QUEUED' }))).toBe('running')
    expect(ci(check('a', 1, 'SUCCESS'), check('b', 2, 'SKIPPED'))).toBe('passed')
    expect(ci(check('a', 1, 'SUCCESS'), check('b', 2, 'CANCELLED'))).toBe('unknown')
    expect(ci(check('a', 1), check('b', 2, 'SUCCESS'))).toBeNull()
  })

  it('finds Vitest\'s failed tests in a runner\'s log', () => {
    expect([...failedTestsOfLog(log('tests/a.test.ts > suite > works', 'tests/b.test.ts [ tests/b.test.ts ]', '|unit| tests/c.test.ts > c'))])
      .toEqual(['tests/a.test.ts > suite > works', 'tests/b.test.ts [ tests/b.test.ts ]', 'tests/c.test.ts > c'])
    expect(failedTestsOfLog(`${T}error TS2304: FAILED to find name`).size).toBe(0)
  })
})

describe('comparing with the base commit', () => {
  it('calls failures the base has too nothing new, also when another job has them there', async () => {
    const gh = fakeGh({
      pr: [{ id: 1, name: 'ubuntu', log: log('a > one', 'a > two') }],
      base: [{ id: 11, name: 'ubuntu', log: log('a > one') }, { id: 12, name: 'macos', log: log('a > two') }]
    })
    const result = await compare(gh, [check('ubuntu', 1), check('lint', 2, 'SUCCESS')])
    expect(result).toMatchObject({ ci: 'known', baseSha: MERGE_BASE, retry: false })
    expect(result.jobs[0]).toMatchObject({ known: true, failedTests: 2, elsewhere: 1, failedStep: 'Test' })
    expect(result.jobs[1].known).toBeUndefined()
  })

  it('names what fails only here', async () => {
    const gh = fakeGh({
      pr: [{ id: 1, name: 'ubuntu', log: log('a > one', 'b > mine') }],
      base: [{ id: 11, name: 'ubuntu', log: log('a > one') }]
    })
    const result = await compare(gh, [check('ubuntu', 1)])
    expect(result.ci).toBe('new')
    expect(result.jobs[0]).toMatchObject({ failedTests: 2, newFailures: ['b > mine'], newCount: 1 })
  })

  it('calls everything new when the base passed', async () => {
    const result = await compare(fakeGh({ pr: [{ id: 1, name: 'ubuntu', log: log('a > one') }], base: [], baseRun: { conclusion: 'success' } }), [check('ubuntu', 1)])
    expect(result).toMatchObject({ ci: 'new', jobs: [{ newCount: 1 }] })
  })

  it('requires both logs for a matching step and retries transient failures', async () => {
    for (const [prLog, baseLog] of [[null, ''], ['', null], [null, null]] as const) {
      const gh = fakeGh({ pr: [{ id: 1, name: 'ubuntu', log: prLog }], base: [{ id: 11, name: 'ubuntu', log: baseLog }] })
      expect(await compare(gh, [check('ubuntu', 1)])).toMatchObject({ ci: 'unknown', retry: false })
    }
    const gh = fakeGh({ pr: [{ id: 1, name: 'ubuntu' }], base: [{ id: 11, name: 'ubuntu' }] })
    for (const id of [1, 11]) {
      const flaky: GhRunner = { run: args => args[1].endsWith(`/jobs/${id}/logs`)
        ? Promise.resolve({ ok: false, failure: 'timeout', error: 'slow' }) : gh.run(args) }
      expect(await compare(flaky, [check('ubuntu', 1)])).toMatchObject({ ci: 'unknown', retry: true })
    }
  })

  it('compares by step when the log names no tests', async () => {
    const typecheck = (base: string) => compare(fakeGh({
      pr: [{ id: 1, name: 'ubuntu', step: 'Typecheck', log: 'error TS1' }],
      base: [{ id: 11, name: 'ubuntu', step: base, log: base === 'Test' ? log('a > one') : 'error TS2' }]
    }), [check('ubuntu', 1)])
    expect(await typecheck('Typecheck')).toMatchObject({ ci: 'known', jobs: [{ known: true, failedStep: 'Typecheck' }] })
    expect(await typecheck('Test')).toMatchObject({ ci: 'new', jobs: [{ newFailures: ['Typecheck failed'] }] })
  })

  it('says it can\'t tell rather than guess', async () => {
    const pr = [{ id: 1, name: 'ubuntu', log: log('a > one') }]
    const rollup = [check('ubuntu', 1)]
    // CI never ran on the base commit.
    expect(await compare(fakeGh({ pr, base: null }), rollup)).toMatchObject({ ci: 'unknown', retry: false, note: expect.stringMatching(/never ran/) })
    // It still runs there: ask again.
    expect(await compare(fakeGh({ pr, base: [], baseRun: { status: 'in_progress' } }), rollup)).toMatchObject({ ci: 'unknown', retry: true })
    // The base's log expired, so the test may have failed there.
    const expired = await compare(fakeGh({ pr, base: [{ id: 11, name: 'ubuntu', log: null }] }), rollup)
    expect(expired).toMatchObject({ ci: 'unknown', retry: false })
    expect(expired.jobs[0].newCount).toBeUndefined()
    // Another CI service's failure has no log to read.
    expect(await compare(fakeGh({ pr: [] }), [{ __typename: 'StatusContext', context: 'x', state: 'FAILURE' }])).toMatchObject({ ci: 'unknown', retry: false })
  })

  it('still reports a new failure beside one it can\'t compare', async () => {
    const gh = fakeGh({ pr: [{ id: 1, name: 'ubuntu', log: log('b > mine') }], base: [], baseRun: { conclusion: 'success' } })
    const result = await compare(gh, [check('ubuntu', 1), { __typename: 'StatusContext', context: 'x', state: 'FAILURE' }])
    expect(result.ci).toBe('new')
  })

  it('asks again after a passing failure of GitHub', async () => {
    const good = fakeGh({ pr: [{ id: 1, name: 'ubuntu', log: log('a > one') }], base: [{ id: 11, name: 'ubuntu', log: log('a > one') }] })
    const flaky: GhRunner = { run: (args) => args[1].endsWith('/jobs/1/logs') ? Promise.resolve({ ok: false, failure: 'timeout', error: 'slow' }) : good.run(args) }
    expect(await compare(flaky, [check('ubuntu', 1)])).toMatchObject({ ci: 'unknown', retry: true })
  })
})

describe('why gh failed', () => {
  it('tells a missing login from a missing repository and from trouble', () => {
    expect(ghFailure('ENOENT', '')).toBe('missing')
    expect(ghFailure(4, 'To get started with GitHub CLI, please run:  gh auth login')).toBe('signed-out')
    expect(ghFailure(1, 'gh: Bad credentials (HTTP 401)')).toBe('signed-out')
    expect(ghFailure(1, 'gh: Not Found (HTTP 404)')).toBe('not-found')
    expect(ghFailure(1, 'GraphQL: Could not resolve to a Repository with the name \'a/b\'.')).toBe('not-found')
    expect(ghFailure(1, 'error connecting to api.github.com')).toBe('failed')
  })
})
