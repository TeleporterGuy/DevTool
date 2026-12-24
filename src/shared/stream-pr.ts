import type { Task } from './types'

/**
 * The open pull request of a stream's branch, all the project's open ones, and
 * where their CI stands (`src/main/stream-prs.ts`). Failures are compared with CI on the commit the
 * PR branches off, so a base branch that was red already doesn't read as the
 * PR's fault.
 */

/**
 * What the PR's checks add up to:
 *  - `none`: the PR has no checks (yet)
 *  - `running`: at least one is still going
 *  - `passed`: all passed or were skipped
 *  - `known`: some failed, and everything that failed also fails on the base commit
 *  - `new`: something fails that doesn't on the base commit
 *  - `unknown`: some failed (or were cancelled) and the base commit can't tell whose fault it is
 */
export type StreamPrCi = 'none' | 'running' | 'passed' | 'known' | 'new' | 'unknown'

export type StreamPrJobState = 'running' | 'passed' | 'skipped' | 'cancelled' | 'failed'

export interface StreamPrJob {
  name: string
  state: StreamPrJobState
  /** Its page on GitHub, or on the CI service that reports it. */
  url?: string
  startedAt?: number
  endedAt?: number
  /** The step that failed, when GitHub Actions names one. */
  failedStep?: string
  /** Tests that failed, as its log lists them; absent when the log names none. */
  failedTests?: number
  /** What fails here and nowhere on the base commit: tests, or the failed step. At most {@link STREAM_PR_LISTED}. */
  newFailures?: string[]
  newCount?: number
  /** Of `failedTests`, how many the base commit fails in another job only. */
  elsewhere?: number
  /** Failed, and every failure is on the base commit too. */
  known?: boolean
}

export interface StreamPr {
  /** `owner/name` of the repository the PR is in. */
  repo: string
  number: number
  title: string
  url: string
  isDraft: boolean
  /** `owner:branch` the PR takes commits from. */
  head: string
  /** The PR comes from another repository than the one it is in (a fork). */
  fromFork: boolean
  baseBranch: string
  headSha: string
  ci: StreamPrCi
  jobs: StreamPrJob[]
  startedAt?: number
  endedAt?: number
  /** The base commit failures were compared with, once they were. */
  baseSha?: string
  /** Why they couldn't be compared, when `ci` is `unknown`. */
  compareNote?: string
  /** When GitHub last answered (ms). */
  checkedAt: number
  /** Who opened it. */
  author?: string
  /** Opened by the login `gh` uses. */
  mine?: boolean
  updatedAt?: number
  /** `ci` is `unknown` only because nobody asked yet: the failures weren't compared, or (without `jobs`) the checks weren't loaded. */
  uncompared?: boolean
}

/** Why no PR can be shown for a project whose remote is on GitHub. */
export type StreamPrProblem = 'no-gh' | 'signed-out'

/** A project's streams' PRs, by stream id; streams without one are absent. */
export interface ProjectPrs {
  prs: Record<string, StreamPr>
  /** Every open PR of the project's repositories and the ones they were forked from: yours first, then the latest updated. Absent until GitHub answered. */
  all?: StreamPr[]
  /** The project's own repository, `owner/name`: where the branch in its folder is pushed to. `all` holds the others' PRs too. */
  repo?: string
  /** Repositories with more open PRs than were asked for. */
  more?: string[]
  problem?: StreamPrProblem
}

/**
 * On a task: its stream's PR got a CI failure the base commit doesn't have.
 * Main sets it and takes it off once the PR has new commits, no new failure left, or closes.
 */
export interface TaskPrAlert {
  /** `owner/name#number`. */
  pr: string
  headSha: string
  /** "1 new failure in test (ubuntu-latest)". */
  text: string
  at: number
}

/** New failures listed per job; the count is always whole. */
export const STREAM_PR_LISTED = 20

export function streamPrKey(pr: Pick<StreamPr, 'repo' | 'number'>): string {
  return `${pr.repo}#${pr.number}`
}

/** One CI result of one head: dismissing it hides that result only. */
export function streamPrResultKey(pr: StreamPr): string {
  return `${streamPrKey(pr)}@${pr.headSha}:${pr.ci}`
}

/**
 * The task waits for you over a CI failure: until you write to its agent. The
 * caller checks a live agent and snooze first, so both put it away.
 */
export function prNeedsYou(task: Task): boolean {
  return !!task.prAlert && task.prAlert.at > (task.lastInteractedAt ?? 0)
}

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`

export function streamPrNewCount(pr: StreamPr): number {
  return pr.jobs.reduce((sum, job) => sum + (job.newCount ?? 0), 0)
}

/** One repository's open PRs. */
export interface RepoPrs {
  repo: string
  /** The project that knows them: it is asked to compare or refresh them. */
  projectId: string
  /** The name of the project the repository belongs to, when there is one. */
  projectName?: string
  prs: StreamPr[]
  more: boolean
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Open PRs as a project's page shows them: those of its own repository, and
 * apart from them every other repository's with open ones, the project's own
 * remotes first, then the other projects'.
 */
export function openPrsFor(projectId: string, projects: readonly { id: string; name: string }[], states: Readonly<Record<string, ProjectPrs>>): { own: StreamPr[]; ownMore: boolean; others: RepoPrs[] } {
  const here = states[projectId] ?? { prs: {} }
  const isOwn = (repo: string): boolean => !here.repo || sameRepo(repo, here.repo)
  const own = (here.all ?? []).filter(pr => isOwn(pr.repo))
  const others = new Map<string, RepoPrs>()
  const order = [projectId, ...projects.map(project => project.id).filter(id => id !== projectId)]
  for (const id of order) {
    const state = states[id]
    const found = new Map<string, RepoPrs>()
    for (const pr of state?.all ?? []) {
      const key = pr.repo.toLowerCase()
      if ((here.repo && sameRepo(pr.repo, here.repo)) || (id === projectId && isOwn(pr.repo)) || others.has(key)) continue
      const group = found.get(key) ?? {
        repo: pr.repo, projectId: id, prs: [], more: !!state?.more?.some(repo => sameRepo(repo, pr.repo)),
        projectName: projects.find(project => project.id !== projectId && sameRepo(states[project.id]?.repo ?? '', pr.repo))?.name
      }
      group.prs.push(pr)
      found.set(key, group)
    }
    for (const [key, group] of found) others.set(key, group)
  }
  return { own, ownMore: !!here.more?.some(isOwn), others: [...others.values()] }
}

const URGENCY: readonly StreamPrCi[] = ['new', 'unknown', 'running', 'known', 'none', 'passed']

/** Of your PRs, the one whose CI most needs a look; undefined when none is yours. */
export function mostUrgentOfYours(prs: readonly StreamPr[]): StreamPr | undefined {
  return prs.filter(pr => pr.mine).sort((a, b) => URGENCY.indexOf(a.ci) - URGENCY.indexOf(b.ci))[0]
}

export function streamPrProgress(pr: StreamPr): { done: number; total: number } {
  return { done: pr.jobs.filter(job => job.state !== 'running').length, total: pr.jobs.length }
}

/** "1 of 4 done", "nothing new failing", "2 new failures", "CI passed": the chip, after the PR's number. */
export function streamPrShort(pr: StreamPr): string {
  switch (pr.ci) {
    case 'none': return 'no CI yet'
    case 'running': {
      const { done, total } = streamPrProgress(pr)
      return `${done} of ${total} done`
    }
    case 'passed': return 'CI passed'
    case 'known': return 'nothing new failing'
    case 'new': return plural(streamPrNewCount(pr), 'new failure')
    case 'unknown':
      if (pr.uncompared && pr.jobs.length === 0) return 'CI not loaded'
      return pr.jobs.some(job => job.state === 'failed') ? 'CI failed' : 'CI cancelled'
  }
}

/** The details' headline. */
export function streamPrVerdict(pr: StreamPr): string {
  switch (pr.ci) {
    case 'none': return 'No checks have run on this PR yet'
    case 'running': return 'CI is running'
    case 'passed': return pr.jobs.length === 1 ? 'The check passed' : `All ${pr.jobs.length} checks passed`
    case 'known': return `Nothing new fails; ${pr.baseBranch} was already failing`
    case 'new': return `${plural(streamPrNewCount(pr), 'new failure')} from this PR`
    case 'unknown':
      if (pr.uncompared) return pr.jobs.length === 0 ? 'Its checks aren\'t loaded yet' : `CI failed; not compared with ${pr.baseBranch} yet`
      return pr.jobs.some(job => job.state === 'failed')
        ? `CI failed; can't compare with ${pr.baseBranch}`
        : 'CI was cancelled'
  }
}

/** A finished job's words: "5 failed · all on base", "1 new of 5 failed", "Typecheck failed · also on base". */
export function streamPrJobLine(job: StreamPrJob): string {
  if (job.state !== 'failed') return { running: 'Running', passed: 'Passed', skipped: 'Skipped', cancelled: 'Cancelled' }[job.state]
  const tests = job.failedTests
  if (!tests) {
    const what = job.failedStep ? `${job.failedStep} failed` : 'Failed'
    return job.known ? `${what} · also on base` : job.newCount ? `${what} · new` : what
  }
  if (job.known) return `${tests} failed · ${job.elsewhere ? `${job.elsewhere} in another job on base` : 'all on base'}`
  if (job.newCount) return job.newCount === tests ? `${tests} failed · all new` : `${job.newCount} new of ${tests} failed`
  return `${tests} failed`
}

/** The Inbox row's line: which job has the new failures. */
export function streamPrAlertText(pr: StreamPr): string {
  const jobs = pr.jobs.filter(job => job.newCount)
  const count = plural(streamPrNewCount(pr), 'new failure')
  return jobs.length === 1 ? `${count} in ${jobs[0].name}` : `${count} in ${jobs.length} jobs`
}
