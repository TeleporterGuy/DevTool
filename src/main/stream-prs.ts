import { isShellCommandProject, type Project, type ProjectsData, type Task } from '../shared/types'
import { mapTaskInProject } from '../shared/streams'
import { lastActivityAt } from '../shared/inbox-state'
import { inboxWithEvent } from '../shared/inbox-transitions'
import { streamPrAlertText, streamPrKey, type ProjectPrs, type StreamPr, type StreamPrJob, type StreamPrProblem } from '../shared/stream-pr'
import type { GhFailure, GhResult, GhRunner } from './gh-runner'
import type { GitRunner } from './git-runner'
import { ciOfJobs, compareWithBase, jobsOfRollup, type Comparison, type PrJob, type RollupEntry } from './pr-ci'
import { locateStreamBranch, pushTarget } from './stream-push'

/**
 * The open PR of each stream's branch and its CI, asked from GitHub through
 * `gh`: often while CI runs or right after a push, rarely otherwise.
 *
 * A PR is a stream's when it comes from the branch the stream pushes to, or
 * when its head commit is one of the stream's branch's own: an agent may push
 * the branch under another name, but a PR merged into the branch isn't its PR. Only PRs from the project's own remotes count, looked for
 * in those repositories and the ones they were forked from.
 *
 * The project page also lists every open PR of those repositories, its own
 * repository's apart from the others'. Comparing a
 * failure downloads CI logs, so that happens by itself for streams' PRs and
 * your own; anyone else's waits until its details are opened.
 */

export interface StreamPrsDeps {
  peek(): ProjectsData
  git: GitRunner
  gh: GhRunner
  /** A project's PRs changed. */
  onChange(projectId: string, state: ProjectPrs): void
  /** GitHub answered for these streams: their PR, or none. `commits` are the PR's own, as far as git has them. */
  onChecked(projectId: string, checked: readonly CheckedStream[]): void
  /** Leave the project alone for now (it is moving to another host). */
  paused?(projectId: string): boolean
  now?(): number
  log?(message: string): void
}

export interface CheckedStream {
  streamId: string
  pr: StreamPr | null
  commits: readonly string[]
}

const LOOP_MS = 10_000
const FIRST_MS = 8_000
const FAST_MS = 30_000
const SLOW_MS = 5 * 60_000
/** No GitHub remote: remotes rarely change. */
const NO_REPO_MS = 30 * 60_000
/** After a push, a new commit's checks take a moment to appear. */
const EXPECT_MS = 3 * 60_000
/** CI running longer than this is looked at rarely. */
const LONG_RUN_MS = 60 * 60_000
/** An agent's turn ended: look again, unless we just did. */
const TURN_GAP_MS = 45_000
/** How far back a PR's head is looked for on a stream's branch. */
const HISTORY = 200

/** Open PRs asked for per repository. */
const LIST_LIMIT = 100
/** A repository whose checks GitHub couldn't list in one go is listed without them for this long. */
const PLAIN_MS = 30 * 60_000

const PR_FIELDS = 'number,title,url,isDraft,isCrossRepository,headRefName,headRefOid,headRepositoryOwner,baseRefName,baseRefOid,author,updatedAt'

interface ListedPr {
  number: number
  title: string
  url: string
  isDraft: boolean
  isCrossRepository: boolean
  headRefName: string
  headRefOid: string
  headRepositoryOwner: { login?: string } | null
  baseRefName: string
  baseRefOid: string
  author?: { login?: string } | null
  updatedAt?: string
  /** Absent when GitHub couldn't list the checks along with the PRs. */
  statusCheckRollup?: RollupEntry[] | null
}

/** `owner/name` of a github.com remote URL (https, ssh or scp-like); null for anything else. */
export function githubRepoOf(url: string): string | null {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@(?:ssh\.)?github\.com(?::\d+)?[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : null
}

interface StreamTip {
  streamId: string
  /** `owner:branch` a push goes to, lower case owner. */
  pushesTo: string | null
  /** The branch's own latest commits, newest first: not those that came with a merge. */
  commits: string[]
}

interface LocatedTip extends StreamTip {
  /** Its latest commits with the merged ones. */
  history: string[]
}

const headOf = (pr: ListedPr): string => `${(pr.headRepositoryOwner?.login ?? '').toLowerCase()}:${pr.headRefName}`

/** Gives each PR to one stream at most: by the branch it comes from, else to the stream whose branch has its head nearest the tip. */
export function matchPrs<T extends ListedPr>(prs: readonly T[], streams: readonly StreamTip[]): Map<string, T> {
  const out = new Map<string, T>()
  const taken = new Set<T>()
  const give = (streamId: string, pr: T): void => {
    if (out.has(streamId) || taken.has(pr)) return
    out.set(streamId, pr)
    taken.add(pr)
  }
  for (const stream of streams) {
    const named = prs.filter(pr => headOf(pr) === stream.pushesTo).sort((a, b) => b.number - a.number)[0]
    if (named) give(stream.streamId, named)
  }
  const near = streams.flatMap((stream, order) => prs.map(pr => ({ stream, pr, order, depth: stream.commits.indexOf(pr.headRefOid) })))
    .filter(candidate => candidate.depth >= 0)
    .sort((a, b) => a.depth - b.depth || a.order - b.order || b.pr.number - a.pr.number)
  for (const { stream, pr } of near) give(stream.streamId, pr)
  return out
}

const repoOf = (pr: ListedPr): string | null => /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.url)?.[1] ?? null
const failedKey = (jobs: readonly StreamPrJob[]): string =>
  jobs.filter(job => job.state === 'failed').map(job => job.url ?? job.name).sort().join(' ')

/** Yours first, then the latest updated. */
export function sortPrs(prs: readonly StreamPr[]): StreamPr[] {
  return [...prs].sort((a, b) => Number(!!b.mine) - Number(!!a.mine) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.number - a.number)
}

const publicJob = ({ workflow: _workflow, jobId: _jobId, ...job }: PrJob): StreamPrJob => job

export class StreamPrs {
  private readonly states = new Map<string, ProjectPrs>()
  private readonly due = new Map<string, number>()
  private readonly checkedAt = new Map<string, number>()
  private readonly expectUntil = new Map<string, number>()
  private readonly inFlight = new Map<string, Promise<void>>()
  /** Settled comparisons, by PR head and failed jobs. */
  private readonly compared = new Map<string, Comparison>()
  /** When each PR head was first seen: a fresh one's checks are about to appear. */
  private readonly headSeen = new Map<string, number>()
  /** Each repo by its remote's `owner/name`: what GitHub calls it, and what it was forked from. */
  private readonly repos = new Map<string, { name: string; parent: string | null }>()
  /** Each project's PRs as GitHub last listed them, by {@link streamPrKey}. */
  private readonly listings = new Map<string, ReadonlyMap<string, ListedPr>>()
  /** Each refresh parses new listing objects, so only requests for the same snapshot share work. */
  private readonly comparing = new Map<ListedPr, Promise<void>>()
  /** Repositories listed without their checks, until when. */
  private readonly plainUntil = new Map<string, number>()
  /** The login `gh` uses. */
  private me: string | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private ticking = false

  constructor(private readonly deps: StreamPrsDeps) {}

  start(): void {
    this.stopped = false
    this.schedule(FIRST_MS)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** What is known now; asks GitHub in the background when that is missing or old. */
  get(projectId: string): ProjectPrs {
    if (this.now() - (this.checkedAt.get(projectId) ?? 0) > 60_000) this.soon(projectId, 0)
    return this.states.get(projectId) ?? { prs: {} }
  }

  /** The stream was pushed: look now, and keep looking while its checks appear. */
  pushed(projectId: string): void {
    this.expectUntil.set(projectId, this.now() + EXPECT_MS)
    this.soon(projectId, 3_000)
  }

  /** An agent of the project ended its turn: it may have pushed or opened a PR. */
  turnEnded(projectId: string): void {
    if (this.now() - (this.checkedAt.get(projectId) ?? 0) >= TURN_GAP_MS) this.soon(projectId, 2_000)
  }

  /** Asks GitHub now (the details' Refresh); resolves with what it said. */
  async refresh(projectId: string): Promise<ProjectPrs> {
    let running = this.inFlight.get(projectId)
    if (!running) {
      running = this.check(projectId)
        .catch((err: unknown) => { this.deps.log?.(`streamPrs failed project=${projectId} ${String(err)}`) })
        .finally(() => { this.inFlight.delete(projectId) })
      this.inFlight.set(projectId, running)
    }
    await running
    return this.states.get(projectId) ?? { prs: {} }
  }

  /** Compares one listed PR's failures with its base commit's CI (its details were opened, or it is yours). */
  async compare(projectId: string, key: string): Promise<ProjectPrs> {
    const listed = this.listings.get(projectId)?.get(key)
    if (listed) {
      let running = this.comparing.get(listed)
      if (!running) {
        running = this.status(listed)
          .then(status => { if (status) this.replaceListed(projectId, [{ listed, status }]) })
          .catch((err: unknown) => { this.deps.log?.(`streamPrs compare failed pr=${key} ${String(err)}`) })
          .finally(() => { this.comparing.delete(listed) })
        this.comparing.set(listed, running)
      }
      await running
    }
    return this.states.get(projectId) ?? { prs: {} }
  }

  /** Looks at every project whose time has come (the timer, or a test). */
  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
      const projects = this.deps.peek().projects
      const known = new Set(projects.map(project => project.id))
      for (const id of [...this.states.keys()]) {
        if (known.has(id)) continue
        this.states.delete(id)
        this.listings.delete(id)
      }
      for (const project of projects) {
        if (this.stopped) return
        if (!this.eligible(project) || (this.due.get(project.id) ?? 0) > this.now()) continue
        await this.refresh(project.id)
      }
    } finally {
      this.ticking = false
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private soon(projectId: string, delay: number): void {
    const at = this.now() + delay
    if ((this.due.get(projectId) ?? 0) > at) this.due.set(projectId, at)
    if (this.timer) this.schedule(Math.max(delay, 50))
  }

  private schedule(delay: number): void {
    if (this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.tick().finally(() => this.schedule(LOOP_MS)) }, delay)
    this.timer.unref?.()
  }

  private eligible(project: Project): boolean {
    return !project.ssh && !isShellCommandProject(project) && !!project.directory && !this.deps.paused?.(project.id)
  }

  private async check(projectId: string): Promise<void> {
    const project = this.deps.peek().projects.find(candidate => candidate.id === projectId)
    if (!project || !this.eligible(project)) return
    const now = this.now()
    this.checkedAt.set(projectId, now)
    this.due.set(projectId, now + SLOW_MS)

    const remotes = await this.githubRemotes(project.directory)
    if (remotes.size === 0) {
      this.due.set(projectId, now + NO_REPO_MS)
      this.publish(projectId, { prs: {} })
      return
    }
    const own = new Set(remotes.values())
    const home = await this.homeRepo(project.directory, remotes)
    const listed = await this.openPrs(own)
    if (!listed.ok) {
      // Offline or a hiccup: what was known stays, and is dated by `checkedAt`.
      const problem: StreamPrProblem | null = listed.failure === 'missing' ? 'no-gh' : listed.failure === 'signed-out' ? 'signed-out' : null
      if (problem) this.publish(projectId, { prs: {}, problem })
      return
    }
    const owners = new Set([...own].map(repo => repo.split('/')[0].toLowerCase()))
    const prs = listed.prs.filter(pr => owners.has((pr.headRepositoryOwner?.login ?? '').toLowerCase()))
    const tips = prs.length === 0 ? [] : await this.streamTips(project, remotes)
    const matched = matchPrs(prs, tips)

    const before = this.states.get(projectId)?.prs ?? {}
    // The list shows at once; comparing failures below can take a while.
    if (!this.live(projectId)) return
    const uncompared = await this.publishList(projectId, listed.prs, home && (this.repos.get(home)?.name ?? home), listed.more)
    const next: Record<string, StreamPr> = {}
    const checked: CheckedStream[] = []
    const fresh: { listed: ListedPr; status: StreamPr }[] = []
    let retry = false
    for (const stream of project.streams) {
      const pr = matched.get(stream.id)
      if (!pr) {
        checked.push({ streamId: stream.id, pr: null, commits: [] })
        continue
      }
      const status = await this.status(pr)
      if (!status) {
        if (before[stream.id]) next[stream.id] = before[stream.id]
        retry = true
        continue
      }
      fresh.push({ listed: pr, status })
      next[stream.id] = status
      const commits = tips.find(tip => tip.streamId === stream.id)?.history ?? []
      checked.push({ streamId: stream.id, pr: status, commits: await this.ownCommits(project.directory, pr, commits) })
    }
    // Pushed or moved while GitHub answered: this answer is about what was there before.
    if (!this.live(projectId)) return
    this.publish(projectId, { ...this.states.get(projectId), prs: next })
    this.replaceListed(projectId, fresh)
    this.deps.onChecked(projectId, checked)
    const mine = (this.states.get(projectId)?.all ?? []).filter(pr => pr.mine)
    this.due.set(projectId, Math.min(this.due.get(projectId) ?? Infinity, this.now() + this.interval(projectId, [...Object.values(next), ...mine], retry)))

    const ofStreams = new Set(Object.values(next).map(streamPrKey))
    void this.compareEach(projectId, uncompared.filter(pr => pr.mine && !ofStreams.has(streamPrKey(pr))).map(streamPrKey))
  }

  private live(projectId: string): boolean {
    return !this.stopped && this.deps.peek().projects.some(candidate => candidate.id === projectId)
  }

  /** One after another: each may download several logs. */
  private async compareEach(projectId: string, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      if (!this.live(projectId)) return
      await this.compare(projectId, key)
    }
  }

  /** Publishes every open PR with what is known without asking again; returns those whose failures still need comparing. */
  private async publishList(projectId: string, listed: readonly ListedPr[], repo: string | null, more: readonly string[]): Promise<StreamPr[]> {
    if (listed.length > 0 && this.me === null) {
      const answer = await this.deps.gh.run(['api', 'user', '--jq', '.login'])
      if (answer.ok) this.me = answer.stdout.trim().toLowerCase()
      if (!this.live(projectId)) return []
    }
    const state = this.states.get(projectId)
    const before = new Map((state?.all ?? []).map(pr => [streamPrKey(pr), pr]))
    const listings = new Map<string, ListedPr>()
    const uncompared: StreamPr[] = []
    const all: StreamPr[] = []
    for (const pr of listed) {
      const inRepo = repoOf(pr)
      if (!inRepo) continue
      const now = this.quickStatus(pr, inRepo)
      const key = streamPrKey(now)
      listings.set(key, pr)
      if (now.uncompared) uncompared.push(now)
      // The last result stands until it is compared again; checks that weren't listed may have moved on unless they were through.
      const old = before.get(key)
      const stands = now.uncompared && old && !old.uncompared && old.headSha === now.headSha
        && (now.jobs.length === 0 ? old.ci !== 'running' && old.ci !== 'none' : failedKey(old.jobs) === failedKey(now.jobs))
      all.push(stands ? { ...now, uncompared: undefined, ci: old.ci, jobs: old.jobs, startedAt: old.startedAt, endedAt: old.endedAt, baseSha: old.baseSha, compareNote: old.compareNote, checkedAt: old.checkedAt } : now)
    }
    this.listings.set(projectId, listings)
    this.publish(projectId, { prs: state?.prs ?? {}, all: sortPrs(all), ...(repo ? { repo } : {}), ...(more.length > 0 ? { more: [...more] } : {}) })
    return uncompared
  }

  /** Puts fresh statuses in the project's list, where it still shows the same commit. */
  private replaceListed(projectId: string, fresh: readonly { listed: ListedPr; status: StreamPr }[]): void {
    const state = this.states.get(projectId)
    if (!state?.all || fresh.length === 0 || !this.live(projectId)) return
    const listings = this.listings.get(projectId)
    const byKey = new Map(fresh.map(result => [streamPrKey(result.status), result]))
    this.publish(projectId, {
      ...state,
      all: state.all.map(pr => {
        const key = streamPrKey(pr)
        const result = byKey.get(key)
        // A fallback view can discover a newer head, but only for the listing that requested it.
        if (!result || listings?.get(key) !== result.listed) return pr
        return result.status.headSha === pr.headSha || pr.uncompared ? result.status : pr
      })
    })
  }

  private interval(projectId: string, prs: readonly StreamPr[], retry: boolean): number {
    const now = this.now()
    const live = prs.some(pr => pr.ci === 'running'
      ? now - (pr.startedAt ?? now) < LONG_RUN_MS
      : pr.ci === 'none' && now - (this.headSeen.get(`${streamPrKey(pr)}@${pr.headSha}`) ?? 0) < EXPECT_MS)
    return live || retry || (this.expectUntil.get(projectId) ?? 0) > now ? FAST_MS : SLOW_MS
  }

  private publish(projectId: string, state: ProjectPrs): void {
    const before = this.states.get(projectId)
    this.states.set(projectId, state)
    const bare = (value: ProjectPrs | undefined): string => JSON.stringify(value ?? { prs: {} })
    if (bare(before) !== bare(state)) this.deps.onChange(projectId, state)
  }

  /** The project's github.com remotes: name → `owner/name`. */
  private async githubRemotes(cwd: string): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    const result = await this.deps.git.run(['remote', '-v'], { cwd })
    if (result.code !== 0) return out
    for (const line of result.stdout.split('\n')) {
      const [name, url, kind] = line.split(/\s+/)
      const repo = kind === '(fetch)' ? githubRepoOf(url) : null
      if (name && repo) out.set(name, repo)
    }
    return out
  }

  /** The remote repository the project is about: where the branch checked out in its folder is pushed to, else `origin`. */
  private async homeRepo(cwd: string, remotes: ReadonlyMap<string, string>): Promise<string | null> {
    const head = await this.deps.git.run(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd })
    const to = head.code === 0 ? await pushTarget(this.deps.git, cwd, head.stdout.trim()) : null
    return remotes.get(to?.remote ?? 'origin') ?? remotes.get('origin') ?? [...remotes.values()][0] ?? null
  }

  /** The open PRs of `repos` and of what they were forked from. Fails only when no repository answered. */
  private async openPrs(repos: ReadonlySet<string>): Promise<{ ok: true; prs: ListedPr[]; more: string[] } | { ok: false; failure: GhFailure }> {
    const places = new Set(repos)
    for (const repo of repos) {
      if (!this.repos.has(repo)) {
        const answer = await this.deps.gh.run(['api', `repos/${repo}`, '--jq', '.full_name, (.parent.full_name // "")'])
        if (answer.ok) {
          const [name, parent] = answer.stdout.split('\n').map(line => line.trim())
          this.repos.set(repo, { name: name || repo, parent: parent || null })
        } else if (answer.failure === 'missing' || answer.failure === 'signed-out') return { ok: false, failure: answer.failure }
      }
      const parent = this.repos.get(repo)?.parent
      if (parent) places.add(parent)
    }
    const answers = await Promise.all([...places].map(repo => this.listRepo(repo)))
    const byUrl = new Map<string, ListedPr>()
    const more = new Set<string>()
    for (const answer of answers) {
      if (!answer.ok) {
        // A repository this login can't see has no PRs for us; anything else may hide one.
        if (answer.failure !== 'not-found') return { ok: false, failure: answer.failure }
        continue
      }
      try {
        const prs = JSON.parse(answer.stdout) as ListedPr[]
        for (const pr of prs) byUrl.set(pr.url, pr)
        const repo = prs.length >= LIST_LIMIT ? repoOf(prs[0]) : null
        if (repo) more.add(repo)
      } catch {
        return { ok: false, failure: 'failed' }
      }
    }
    return { ok: true, prs: [...byUrl.values()], more: [...more] }
  }

  /** One repository's open PRs with their checks; without them when that is more than GitHub answers in one go. */
  private async listRepo(repo: string): Promise<GhResult> {
    const list = (fields: string): Promise<GhResult> =>
      this.deps.gh.run(['pr', 'list', '-R', repo, '--state', 'open', '--limit', String(LIST_LIMIT), '--json', fields])
    if ((this.plainUntil.get(repo) ?? 0) <= this.now()) {
      const full = await list(`${PR_FIELDS},statusCheckRollup`)
      if (full.ok || (full.failure !== 'failed' && full.failure !== 'timeout')) return full
    }
    const plain = await list(PR_FIELDS)
    if (plain.ok && (this.plainUntil.get(repo) ?? 0) <= this.now()) this.plainUntil.set(repo, this.now() + PLAIN_MS)
    return plain
  }

  private async streamTips(project: Project, remotes: ReadonlyMap<string, string>): Promise<LocatedTip[]> {
    const tips: LocatedTip[] = []
    for (const stream of project.streams) {
      const at = await locateStreamBranch({ projects: { peek: () => this.deps.peek() }, runner: this.deps.git }, project.id, stream.id)
      if (typeof at === 'string') continue
      const to = await pushTarget(this.deps.git, at.cwd, at.branch)
      const repo = to.remote ? remotes.get(to.remote) : undefined
      const log = async (...flags: string[]): Promise<string[]> => {
        const result = await this.deps.git.run(['rev-list', ...flags, `--max-count=${HISTORY}`, `refs/heads/${at.branch}`], { cwd: at.cwd })
        return result.code === 0 ? result.stdout.split('\n').filter(Boolean) : []
      }
      tips.push({
        streamId: stream.id,
        pushesTo: repo ? `${repo.split('/')[0].toLowerCase()}:${to.remoteBranch}` : null,
        commits: await log('--first-parent'),
        history: await log()
      })
    }
    return tips
  }

  /** The PR's own commits on the stream's branch: from its head down to its base, as far as git here has both. */
  private async ownCommits(cwd: string, pr: ListedPr, commits: readonly string[]): Promise<string[]> {
    if (!commits.includes(pr.headRefOid)) return []
    const result = await this.deps.git.run(['rev-list', `--max-count=${HISTORY}`, pr.headRefOid, '--not', pr.baseRefOid], { cwd })
    return result.code === 0 ? result.stdout.split('\n').filter(Boolean) : [pr.headRefOid]
  }

  /** What the list alone says of a PR, with its comparison when that was made before. */
  private quickStatus(listed: ListedPr, repo: string): StreamPr {
    if (!listed.statusCheckRollup) return { ...this.describe(listed, repo, listed.headRefOid), ci: 'unknown', jobs: [], uncompared: true }
    const jobs = jobsOfRollup(listed.statusCheckRollup)
    const base = { ...this.describe(listed, repo, listed.headRefOid), ...timesOf(jobs) }
    const ci = ciOfJobs(jobs)
    if (ci) return { ...base, ci, jobs: jobs.map(publicJob) }
    const comparison = this.compared.get(comparisonKey(base, jobs))
    return comparison ? withComparison(base, comparison) : { ...base, ci: 'unknown', jobs: jobs.map(publicJob), uncompared: true }
  }

  /** The PR with its checks, its failures compared once CI is through; null when GitHub didn't answer. */
  private async status(listed: ListedPr): Promise<StreamPr | null> {
    const repo = repoOf(listed)
    if (!repo) return null
    let headSha = listed.headRefOid
    let rollup = listed.statusCheckRollup
    if (!rollup) {
      const answer = await this.deps.gh.run(['pr', 'view', String(listed.number), '-R', repo, '--json', 'headRefOid,statusCheckRollup'])
      if (!answer.ok) return null
      try {
        const view = JSON.parse(answer.stdout) as { headRefOid: string; statusCheckRollup: RollupEntry[] | null }
        headSha = view.headRefOid || headSha
        rollup = view.statusCheckRollup ?? []
      } catch {
        return null
      }
    }
    const jobs = jobsOfRollup(rollup)
    const base = { ...this.describe(listed, repo, headSha), ...timesOf(jobs) }
    const ci = ciOfJobs(jobs)
    if (ci) return { ...base, ci, jobs: jobs.map(publicJob) }

    const key = comparisonKey(base, jobs)
    let comparison = this.compared.get(key)
    if (!comparison) {
      comparison = await compareWithBase(this.deps.gh, { repo, baseOid: listed.baseRefOid, headSha, jobs })
      this.deps.log?.(`streamPrs compared pr=${repo}#${listed.number} head=${headSha.slice(0, 7)} base=${comparison.baseSha?.slice(0, 7) ?? '-'} ci=${comparison.ci}${comparison.note ? ` note=${comparison.note}` : ''}`)
      if (!comparison.retry) this.compared.set(key, comparison)
    }
    return withComparison(base, comparison)
  }

  /** A PR without its CI. */
  private describe(listed: ListedPr, repo: string, headSha: string): Omit<StreamPr, 'ci' | 'jobs'> {
    const seenKey = `${repo}#${listed.number}@${headSha}`
    if (!this.headSeen.has(seenKey)) this.headSeen.set(seenKey, this.now())
    const author = listed.author?.login
    const updatedAt = Date.parse(listed.updatedAt ?? '')
    return {
      repo,
      number: listed.number,
      title: listed.title,
      url: listed.url,
      isDraft: listed.isDraft,
      head: `${listed.headRepositoryOwner?.login ?? ''}:${listed.headRefName}`,
      fromFork: listed.isCrossRepository,
      baseBranch: listed.baseRefName,
      headSha,
      checkedAt: this.now(),
      // Bots come as "app/dependabot".
      ...(author ? { author: author.replace(/^app\//, '') } : {}),
      ...(author && author.toLowerCase() === this.me ? { mine: true } : {}),
      ...(updatedAt > 0 ? { updatedAt } : {})
    }
  }
}

function timesOf(jobs: readonly PrJob[]): Pick<StreamPr, 'startedAt' | 'endedAt'> {
  const starts = jobs.flatMap(job => job.startedAt ?? [])
  const ends = jobs.flatMap(job => job.endedAt ?? [])
  return {
    ...(starts.length > 0 ? { startedAt: Math.min(...starts) } : {}),
    ...(ends.length > 0 && jobs.every(job => job.state !== 'running') ? { endedAt: Math.max(...ends) } : {})
  }
}

const comparisonKey = (pr: Pick<StreamPr, 'repo' | 'number' | 'headSha'>, jobs: readonly PrJob[]): string =>
  `${streamPrKey(pr)}@${pr.headSha}:${failedKey(jobs)}`

const withComparison = (base: Omit<StreamPr, 'ci' | 'jobs'>, comparison: Comparison): StreamPr => ({
  ...base,
  ci: comparison.ci,
  jobs: comparison.jobs.map(publicJob),
  ...(comparison.baseSha ? { baseSha: comparison.baseSha } : {}),
  ...(comparison.note ? { compareNote: comparison.note } : {})
})

// ---- the Inbox: a new failure puts the PR's task under Needs you ---------------

/** A failure older than this when DevTool first sees it doesn't call for you. */
const ALERT_FRESH_MS = 24 * 60 * 60_000

/**
 * The open task a PR's failure belongs to: the one that landed its latest
 * commit, else, of the tasks working right in the stream's folder, the one
 * last active. Null when neither is open (the run dock still shows the failure).
 */
export function taskOfPr(tasks: readonly Task[], commits: readonly string[]): Task | null {
  const open = tasks.filter(task => !task.draft && !task.queued && !task.judgeOf)
  for (const commit of commits) {
    const landed = open.find(task => task.landedCommits?.includes(commit))
    if (landed) return landed
  }
  const here = open.filter(task => !task.workspace && lastActivityAt(task) > 0)
  return here.sort((a, b) => lastActivityAt(b) - lastActivityAt(a))[0] ?? null
}

/** `data` with the streams' tasks' alerts brought in line with their PRs; `data` itself when nothing changed. */
export function syncPrAlerts(data: ProjectsData, projectId: string, checked: readonly CheckedStream[], now: number): ProjectsData {
  const at = data.projects.findIndex(project => project.id === projectId)
  if (at < 0) return data
  let project = data.projects[at]
  for (const { streamId, pr, commits } of checked) {
    const stream = project.streams.find(candidate => candidate.id === streamId)
    if (!stream) continue
    const current = (task: Task): boolean => !!pr && (pr.ci === 'new' || pr.ci === 'unknown')
      && task.prAlert?.pr === streamPrKey(pr) && task.prAlert.headSha === pr.headSha
    let alerted = false
    for (const task of stream.tasks) {
      if (!task.prAlert) continue
      if (current(task)) alerted = true
      else {
        project = mapTaskInProject(project, task.id, ({ prAlert: _prAlert, ...rest }) => rest)
      }
    }
    if (pr?.ci !== 'new' || alerted || now - (pr.endedAt ?? now) > ALERT_FRESH_MS) continue
    const task = taskOfPr(stream.tasks, commits)
    if (!task) continue
    const prAlert = { pr: streamPrKey(pr), headSha: pr.headSha, text: streamPrAlertText(pr), at: now }
    project = mapTaskInProject(project, task.id, current => ({
      ...current, prAlert, inbox: inboxWithEvent(current.inbox ?? {}, now, 'attention', false)
    }))
  }
  if (project === data.projects[at]) return data
  return { ...data, projects: data.projects.map((candidate, i) => i === at ? project : candidate) }
}
