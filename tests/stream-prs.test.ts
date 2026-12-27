import { describe, expect, it, vi } from 'vitest'
import { githubRepoOf, matchPrs, StreamPrs, syncPrAlerts, taskOfPr, type CheckedStream } from '../src/main/stream-prs'
import type { GhResult, GhRunner } from '../src/main/gh-runner'
import type { GitResult, GitRunner } from '../src/main/git-runner'
import { openPrsFor, prNeedsYou, streamPrAlertText, streamPrJobLine, streamPrResultKey, streamPrShort, type ProjectPrs, type StreamPr } from '../src/shared/stream-pr'
import { reopenedTask } from '../src/shared/streams'
import type { Project, ProjectsData, Stream, Task } from '../src/shared/types'
import { partitionInbox } from '../src/renderer/components/inbox'
import { deskLists } from '../src/renderer/components/desk/deskInbox'
import { dockPrLine, dockPrs } from '../src/renderer/components/desk/statusBar'
import { fixtureProject } from './helpers/streams-fixtures'

const HOUR = 60 * 60_000
const NOW = Date.parse('2026-12-20T22:20:00Z')

/** A project with exactly these streams (the fixture adds a `main` of its own). */
function projectWith(streams: Stream[], directory = '/repo'): Project {
  return { ...fixtureProject({ id: 'p1', directory }), streams }
}

function task(id: string, extra: Partial<Task> = {}): Task {
  return { id, name: id, panes: [], ...extra } as Task
}

function pr(extra: Partial<StreamPr> = {}): StreamPr {
  return {
    repo: 'join3r/devtool', number: 9, title: 'Quota chip', url: 'https://github.com/join3r/devtool/pull/9', isDraft: false,
    head: 'me:chip', fromFork: true, baseBranch: 'master', headSha: 'h1', ci: 'new', endedAt: NOW - 1000,
    jobs: [{ name: 'test (ubuntu)', state: 'failed', failedTests: 5, newCount: 1, newFailures: ['a > b'] }], checkedAt: NOW, ...extra
  }
}

describe('finding a stream\'s PR', () => {
  it('reads owner and name from GitHub remotes only', () => {
    for (const url of ['https://github.com/a/b.git', 'https://github.com/a/b', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b.git', 'https://token@github.com/a/b/', 'ssh://git@ssh.github.com:443/a/b.git']) {
      expect(githubRepoOf(url), url).toBe('a/b')
    }
    for (const url of ['https://gitlab.com/a/b.git', '/srv/git/b.git', 'https://github.com.evil.io/a/b', 'DISABLED']) expect(githubRepoOf(url), url).toBeNull()
  })

  const listed = (number: number, owner: string, headRefName: string, headRefOid: string) => ({
    number, title: '', url: String(number), isDraft: false, isCrossRepository: false, headRefName, headRefOid,
    headRepositoryOwner: { login: owner }, baseRefName: 'master', baseRefOid: 'base'
  })

  it('matches the branch the stream pushes to, else the head commit on its branch, one stream per PR', () => {
    const named = listed(1, 'Me', 'release', 'elsewhere')
    const renamed = listed(2, 'Me', 'chip', 'c1')
    const matched = matchPrs([named, renamed], [
      { streamId: 'main', pushesTo: 'up:master', commits: ['c2', 'c1', 'base'] },
      { streamId: 'release', pushesTo: 'me:release', commits: ['r1', 'c1', 'base'] },
      { streamId: 'copy', pushesTo: 'me:copy', commits: ['c3', 'c2', 'c1'] }
    ])
    expect([...matched].map(([id, found]) => [id, found.number])).toEqual([['release', 1], ['main', 2]])
  })
})

/** A repo `me/app` forked from `up/app`, whose stream `main` holds PR 9's head. */
function rig(options: { rollup: () => unknown[]; list?: () => unknown[]; gh?: (args: readonly string[]) => GhResult | Promise<GhResult> | null; git?: (args: readonly string[]) => string | null }) {
  let clock = NOW
  const calls: string[] = []
  const project = projectWith([{ id: 'main', name: 'main', isMain: true, tasks: [] }])
  const data = { projects: [project] } as ProjectsData
  const git: GitRunner = {
    kind: 'local',
    run: async (args): Promise<GitResult> => {
      const ok = (stdout: string): GitResult => ({ stdout, stderr: '', code: 0 })
      const custom = options.git?.(args)
      if (custom != null) return ok(custom)
      if (args[0] === 'remote') return ok(args[1] === '-v' ? 'origin\thttps://github.com/me/app.git (fetch)\norigin\thttps://github.com/me/app.git (push)\n' : 'origin\n')
      if (args[0] === 'symbolic-ref') return ok('master\n')
      if (args[0] === 'rev-list') return ok(args.includes('--not') ? 'h1\n' : 'h1\nbase\n')
      return { stdout: '', stderr: '', code: 1 }
    }
  }
  const gh: GhRunner = {
    run: async (args) => {
      calls.push(args.join(' '))
      const custom = options.gh?.(args)
      if (custom) return custom
      const ok = (value: unknown): GhResult => ({ ok: true, stdout: typeof value === 'string' ? value : JSON.stringify(value) })
      if (args[0] === 'api' && args[1] === 'repos/me/app') return ok('me/app\nup/app\n')
      if (args[1] === 'list') {
        return ok(args[3] === 'up/app' ? options.list?.() ?? [
          { number: 9, title: 'Chip', url: 'https://github.com/up/app/pull/9', isDraft: false, isCrossRepository: true, headRefName: 'chip', headRefOid: 'h1', headRepositoryOwner: { login: 'me' }, baseRefName: 'master', baseRefOid: 'base' },
          { number: 10, title: 'Theirs', url: 'https://github.com/up/app/pull/10', isDraft: false, isCrossRepository: true, headRefName: 'master', headRefOid: 'h1', headRepositoryOwner: { login: 'stranger' }, baseRefName: 'master', baseRefOid: 'base' }
        ] : [])
      }
      if (args[1] === 'view') return ok({ headRefOid: 'h1', statusCheckRollup: options.rollup() })
      return { ok: false, failure: 'failed', error: 'unexpected' }
    }
  }
  const changes: ProjectPrs[] = []
  const checked: CheckedStream[][] = []
  const prs = new StreamPrs({
    peek: () => data, git, gh, now: () => clock,
    onChange: (_id, state) => changes.push(state),
    onChecked: (_id, list) => checked.push([...list])
  })
  return { prs, calls, changes, checked, data, advance: (ms: number) => { clock += ms } }
}

const run = (status: string, conclusion = '') => ({ __typename: 'CheckRun', name: 'test', workflowName: 'CI', status, conclusion, startedAt: '2026-12-20T22:18:00Z', completedAt: conclusion ? '2026-12-20T22:19:00Z' : '0001-01-01T00:00:00Z' })

describe('watching PRs', () => {
  it('finds a fork\'s PR in the repository it was forked from, and nobody else\'s', async () => {
    const { prs, checked } = rig({ rollup: () => [run('COMPLETED', 'SUCCESS')] })
    const state = await prs.refresh('p1')
    expect(state.prs.main).toMatchObject({ repo: 'up/app', number: 9, head: 'me:chip', fromFork: true, ci: 'passed', headSha: 'h1' })
    expect(checked).toEqual([[{ streamId: 'main', pr: state.prs.main, commits: ['h1'] }]])
  })

  it('looks often while CI runs and rarely once it is through', async () => {
    let status = run('IN_PROGRESS')
    const { prs, calls, advance } = rig({ rollup: () => [status] })
    const views = () => calls.filter(call => call.startsWith('pr view')).length
    await prs.tick()
    expect(views()).toBe(1)
    advance(10_000)
    await prs.tick()
    expect(views()).toBe(1)
    advance(21_000)
    status = run('COMPLETED', 'SUCCESS')
    await prs.tick()
    expect(views()).toBe(2)
    advance(31_000)
    await prs.tick()
    expect(views()).toBe(2)
    advance(5 * 60_000)
    await prs.tick()
    expect(views()).toBe(3)
  })

  it('looks again right after a push, and after an agent\'s turn unless it just did', async () => {
    const { prs, calls, advance } = rig({ rollup: () => [run('COMPLETED', 'SUCCESS')] })
    const views = () => calls.filter(call => call.startsWith('pr view')).length
    await prs.tick()
    prs.turnEnded('p1')
    advance(10_000)
    await prs.tick()
    expect(views()).toBe(1)
    prs.pushed('p1')
    advance(4_000)
    await prs.tick()
    expect(views()).toBe(2)
    advance(60_000)
    prs.turnEnded('p1')
    advance(2_000)
    await prs.tick()
    expect(views()).toBe(3)
  })

  it('says what is missing when gh isn\'t there or signed in, and keeps what it knew when offline', async () => {
    let failure: 'missing' | 'signed-out' | 'failed' | null = null
    const { prs, advance } = rig({ rollup: () => [run('COMPLETED', 'SUCCESS')], gh: () => failure ? { ok: false, failure, error: '' } : null })
    await prs.refresh('p1')
    failure = 'failed'
    advance(1000)
    expect((await prs.refresh('p1')).prs.main.number).toBe(9)
    failure = 'signed-out'
    expect(await prs.refresh('p1')).toEqual({ prs: {}, problem: 'signed-out' })
    failure = 'missing'
    expect(await prs.refresh('p1')).toEqual({ prs: {}, problem: 'no-gh' })
  })
})

describe('which repository is the project\'s own', () => {
  const remotes = 'origin\thttps://github.com/Me/app.git (fetch)\nupstream\thttps://github.com/up/app.git (fetch)\nupstream\tDISABLED (push)\n'
  const git = (tracks: string | null) => (args: readonly string[]): string | null => {
    if (args[0] === 'remote' && args[1] === '-v') return remotes
    if (args[0] === 'config' && tracks && args.at(-1) === 'branch.master.remote') return `${tracks}\n`
    if (args[0] === 'config' && tracks && args.at(-1) === 'branch.master.merge') return 'refs/heads/master\n'
    return null
  }
  const gh = (args: readonly string[]): GhResult | null => args[1] === 'repos/Me/app' ? { ok: true, stdout: 'me/app\nup/app\n' } : args[1] === 'repos/up/app' ? { ok: true, stdout: 'up/app\n\n' } : null

  it('goes by the remote its branch follows, else origin, under GitHub\'s name for it', async () => {
    for (const [tracks, repo] of [['upstream', 'up/app'], ['origin', 'me/app'], [null, 'me/app']] as const) {
      const { prs } = rig({ rollup: () => [run('COMPLETED', 'SUCCESS')], git: git(tracks), gh })
      const state = await prs.refresh('p1')
      expect(state.repo, String(tracks)).toBe(repo)
      expect(state.all, String(tracks)).toHaveLength(2)
    }
  })

  it('doesn\'t take a PR merged into the branch for the branch\'s own', async () => {
    const { prs } = rig({ rollup: () => [run('COMPLETED', 'SUCCESS')], git: args => args[0] === 'rev-list' && args.includes('--first-parent') ? 'merge\nbase\n' : null })
    const state = await prs.refresh('p1')
    expect(state.prs).toEqual({})
    expect(state.all).toHaveLength(2)
  })

  it('shows its own PRs, and the other repositories\' once each: its own remotes first, then other projects\'', () => {
    const projects = [{ id: 'other', name: 'Other' }, { id: 'up', name: 'Upstream' }, { id: 'fork', name: 'Fork' }]
    const states = {
      fork: { prs: {}, repo: 'me/app', all: [pr({ repo: 'up/app', number: 1 }), pr({ repo: 'me/app', number: 2 })], more: ['up/app'] },
      up: { prs: {}, repo: 'up/app', all: [pr({ repo: 'up/app', number: 1 }), pr({ repo: 'me/app', number: 2 })] },
      other: { prs: {}, repo: 'x/y', all: [pr({ repo: 'x/y', number: 3 })] }
    }
    const { own, ownMore, others } = openPrsFor('fork', projects, states)
    expect([own.map(one => one.number), ownMore]).toEqual([[2], false])
    expect(others.map(group => [group.repo, group.projectId, group.projectName, group.prs.length, group.more])).toEqual([['up/app', 'fork', 'Upstream', 1, true], ['x/y', 'other', 'Other', 1, false]])
    expect(openPrsFor('up', projects, states).own.map(one => one.number)).toEqual([1])
  })
})

describe('every open PR', () => {
  const listed = (number: number, author: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({
    number, title: `PR ${number}`, url: `https://github.com/up/app/pull/${number}`, isDraft: false, isCrossRepository: true, headRefName: `b${number}`, headRefOid: `h${number}`,
    headRepositoryOwner: { login: author }, baseRefName: 'master', baseRefOid: 'base', author: { login: author }, updatedAt, statusCheckRollup: [run('COMPLETED', 'SUCCESS')], ...extra
  })
  const failed = { ...run('COMPLETED', 'FAILURE'), detailsUrl: 'https://github.com/up/app/actions/runs/1/job/2' }
  const me = (args: readonly string[]): GhResult | null => args[1] === 'user' ? { ok: true, stdout: 'Me\n' } : null
  const compares = (calls: string[]) => calls.filter(call => call.includes('/compare/'))

  it('lists them all with their CI from one answer, yours first, then the latest updated', async () => {
    const { prs, calls } = rig({
      rollup: () => [], gh: me,
      list: () => [listed(3, 'zoe', '2026-12-20T00:00:00Z'), listed(4, 'app/bot', '2026-12-21T00:00:00Z', { statusCheckRollup: [run('IN_PROGRESS')] }), listed(1, 'me', '2026-12-01T00:00:00Z')]
    })
    const { all, prs: ofStreams } = await prs.refresh('p1')
    expect(all!.map(pr => [pr.number, pr.author, pr.mine, pr.ci])).toEqual([[1, 'me', true, 'passed'], [4, 'bot', undefined, 'running'], [3, 'zoe', undefined, 'passed']])
    expect(ofStreams.main?.number).toBe(1)
    expect(calls.filter(call => call.startsWith('pr view'))).toEqual([])
  })

  it('compares your failures by itself, and anyone else\'s only when asked', async () => {
    const { prs, calls } = rig({
      rollup: () => [], gh: me,
      list: () => [listed(7, 'me', '2026-12-01T00:00:00Z', { headRefOid: 'mine7', statusCheckRollup: [failed] }), listed(8, 'zoe', '2026-12-01T00:00:00Z', { headRefOid: 'zoe8', statusCheckRollup: [failed] })]
    })
    await prs.refresh('p1')
    await vi.waitFor(() => expect(prs.get('p1').all!.find(pr => pr.number === 7)!.uncompared).toBeFalsy())
    expect(compares(calls)).toEqual([expect.stringContaining('base...mine7')])
    const other = () => prs.get('p1').all!.find(pr => pr.number === 8)!
    expect(other()).toMatchObject({ ci: 'unknown', uncompared: true })
    expect(streamPrShort(other())).toBe('CI failed')
    await prs.compare('p1', 'up/app#8')
    expect(compares(calls)).toHaveLength(2)
    expect(other().uncompared).toBeFalsy()
    // The next look keeps what was found instead of falling back to "not compared".
    await prs.refresh('p1')
    expect(other().uncompared).toBeFalsy()
  })

  it('isolates pending comparisons across listings and accepts a newer head from a fresh view', async () => {
    let head = 'old'
    const views: ((answer: GhResult) => void)[] = []
    const { prs } = rig({
      rollup: () => [],
      gh: args => args[1] === 'view' ? new Promise<GhResult>(resolve => views.push(resolve)) : me(args),
      list: () => [listed(8, 'zoe', '', { headRefOid: head, statusCheckRollup: undefined })]
    })
    const answer = (headRefOid: string): GhResult => ({
      ok: true, stdout: JSON.stringify({ headRefOid, statusCheckRollup: [run('COMPLETED', 'SUCCESS')] })
    })
    await prs.refresh('p1')
    const old = prs.compare('p1', 'up/app#8')
    head = 'current'
    await prs.refresh('p1')
    const current = prs.compare('p1', 'up/app#8')
    views[0](answer('old'))
    expect((await old).all![0]).toMatchObject({ headSha: 'current', uncompared: true })
    const duplicate = prs.compare('p1', 'up/app#8')
    expect(views).toHaveLength(2)
    views[1](answer('newer'))
    await Promise.all([current, duplicate])
    expect(prs.get('p1').all![0]).toMatchObject({ headSha: 'newer', ci: 'passed' })
  })

  it('lists them without checks when GitHub can\'t answer both at once, and loads one\'s when asked', async () => {
    const { prs, calls, advance } = rig({
      rollup: () => [run('COMPLETED', 'SUCCESS')],
      gh: args => me(args) ?? (args[1] === 'list' && args.at(-1)!.includes('statusCheckRollup') ? { ok: false, failure: 'failed', error: 'HTTP 502' } : null),
      list: () => [listed(8, 'zoe', '2026-12-01T00:00:00Z', { headRefOid: 'h1', statusCheckRollup: undefined })]
    })
    const first = (await prs.refresh('p1')).all![0]
    expect(streamPrShort(first)).toBe('CI not loaded')
    expect((await prs.compare('p1', 'up/app#8')).all![0].ci).toBe('passed')
    const heavy = () => calls.filter(call => call.startsWith('pr list') && call.includes('statusCheckRollup')).length
    const before = heavy()
    advance(60_000)
    expect((await prs.refresh('p1')).all![0].ci).toBe('passed')
    expect(heavy()).toBe(before)
  })
})

describe('a new failure calls its task', () => {
  const data = (...tasks: Task[]): ProjectsData => ({ projects: [projectWith([{ id: 'main', name: 'main', isMain: true, tasks }])] }) as ProjectsData
  const tasksOf = (value: ProjectsData): Task[] => value.projects[0].streams[0].tasks
  const sync = (value: ProjectsData, found: StreamPr | null, now = NOW) => syncPrAlerts(value, 'p1', [{ streamId: 'main', pr: found, commits: ['h1', 'h0'] }], now)

  it('picks the task that landed the latest commit, else the last active one in the stream\'s folder', () => {
    const own = { worktreePath: '/w', branchName: 'b', baseBranch: 'm', relativeProjectPath: '' }
    const landed = task('landed', { workspace: own, landedCommits: ['h0'] })
    const recent = task('recent', { lastInteractedAt: 50 })
    const older = task('older', { lastInteractedAt: 10 })
    expect(taskOfPr([older, recent, landed], ['h1', 'h0'])?.id).toBe('landed')
    expect(taskOfPr([older, recent, task('apart', { workspace: own, lastInteractedAt: 99 })], ['h1'])?.id).toBe('recent')
    expect(taskOfPr([task('never')], ['h1'])).toBeNull()
  })

  it('alerts once per commit, and again only for a new one', () => {
    const first = sync(data(task('t', { lastInteractedAt: NOW - HOUR })), pr())
    expect(tasksOf(first)[0]).toMatchObject({ prAlert: { pr: 'join3r/devtool#9', headSha: 'h1', text: '1 new failure in test (ubuntu)' }, inbox: { attentionAt: NOW } })
    expect(prNeedsYou(tasksOf(first)[0])).toBe(true)
    expect(sync(first, pr(), NOW + HOUR)).toBe(first)
    const answered = data({ ...tasksOf(first)[0], lastInteractedAt: NOW + 1 })
    expect(prNeedsYou(tasksOf(answered)[0])).toBe(false)
    expect(sync(answered, pr(), NOW + HOUR)).toBe(answered)
    const again = sync(answered, pr({ headSha: 'h2' }), NOW + HOUR)
    expect(tasksOf(again)[0].prAlert).toMatchObject({ headSha: 'h2', at: NOW + HOUR })
  })

  it('takes the alert off once CI runs again, has nothing new failing, or the PR closes', () => {
    const alerted = sync(data(task('t', { lastInteractedAt: 1 })), pr())
    for (const found of [pr({ ci: 'running' }), pr({ ci: 'passed' }), pr({ ci: 'known' }), null]) expect(tasksOf(sync(alerted, found))[0].prAlert).toBeUndefined()
    expect(sync(alerted, pr({ ci: 'unknown' }))).toBe(alerted)
  })

  it('stays quiet about failures that aren\'t new, and about old ones', () => {
    const value = data(task('t', { lastInteractedAt: 1 }))
    for (const found of [pr({ ci: 'known' }), pr({ ci: 'unknown' }), pr({ ci: 'passed' }), pr({ endedAt: NOW - 30 * HOUR })]) expect(sync(value, found)).toBe(value)
  })

  it('puts the task under Needs you until it works, is snoozed or you write to it', () => {
    const lists = (extra: Partial<Task>, status: 'working' | null = null) => {
      const alerted = { ...tasksOf(sync(data(task('t', { lastInteractedAt: 1, panes: [{ tabs: [{ id: 'tab', type: 'claude-chat' }], activeTabId: 'tab', width: 1 }] as unknown as Task['panes'] })), pr()))[0], ...extra }
      const project = data(alerted).projects[0]
      return deskLists(partitionInbox([{ task: alerted, project, stream: project.streams[0] }], { tab: status }, {}, NOW))
    }
    expect(lists({}).needsYou).toHaveLength(1)
    expect(lists({}, 'working').working).toHaveLength(1)
    expect(lists({ inbox: { snoozedAt: NOW, snoozedUntil: NOW + HOUR } }).snoozed).toHaveLength(1)
    expect(lists({ lastInteractedAt: NOW + 1 }).needsYou).toHaveLength(0)
  })

  it('is gone from a reopened task', () => {
    expect(reopenedTask(tasksOf(sync(data(task('t', { lastInteractedAt: 1 })), pr()))[0], false).prAlert).toBeUndefined()
  })
})

describe('what the windows say', () => {
  it('words the chip, the jobs and the alert', () => {
    expect(streamPrShort(pr())).toBe('1 new failure')
    expect(streamPrShort(pr({ ci: 'running', jobs: [{ name: 'a', state: 'passed' }, { name: 'b', state: 'running' }] }))).toBe('1 of 2 done')
    expect(streamPrShort(pr({ ci: 'known' }))).toBe('nothing new failing')
    expect(streamPrShort(pr({ ci: 'unknown', jobs: [{ name: 'a', state: 'cancelled' }] }))).toBe('CI cancelled')
    expect(streamPrJobLine({ name: 'a', state: 'failed', failedTests: 5, known: true, elsewhere: 4 })).toBe('5 failed · 4 in another job on base')
    expect(streamPrJobLine({ name: 'a', state: 'failed', failedTests: 5, newCount: 1 })).toBe('1 new of 5 failed')
    expect(streamPrJobLine({ name: 'a', state: 'failed', failedStep: 'Typecheck', known: true })).toBe('Typecheck failed · also on base')
    expect(streamPrAlertText(pr({ jobs: [{ name: 'a', state: 'failed', newCount: 1 }, { name: 'b', state: 'failed', newCount: 2 }] }))).toBe('3 new failures in 2 jobs')
  })

  it('docks running CI, a new failure until dismissed, and other results for two hours', () => {
    const stream: Stream = { id: 'main', name: 'main', isMain: true, tasks: [] }
    const projects = [projectWith([stream])]
    const shown = (found: StreamPr, dismissed: string[] = []) => dockPrs(projects, { p1: { prs: { main: found } } }, new Set(dismissed), NOW).length === 1
    const old = { endedAt: NOW - 3 * HOUR }
    expect(shown(pr({ ci: 'running', startedAt: NOW - HOUR }))).toBe(true)
    expect(shown(pr({ ci: 'running', startedAt: NOW - 7 * HOUR }))).toBe(false)
    expect(shown(pr(old))).toBe(true)
    expect(shown(pr(), [streamPrResultKey(pr())])).toBe(false)
    expect(shown(pr({ headSha: 'h2' }), [streamPrResultKey(pr())])).toBe(true)
    expect(shown(pr({ ci: 'passed' }))).toBe(true)
    expect(shown(pr({ ci: 'known', ...old }))).toBe(false)
    expect(shown(pr({ ci: 'none' }))).toBe(false)
    expect(dockPrLine(pr({ ci: 'known', endedAt: NOW - 7 * 60_000 }), NOW)).toBe('Failed · nothing new failing · 7m ago')
    expect(dockPrLine(pr({ ci: 'running', startedAt: NOW - 4 * 60_000, jobs: [{ name: 'a', state: 'running' }] }), NOW)).toBe('Running · 0 of 1 done · 4m')
  })
})
