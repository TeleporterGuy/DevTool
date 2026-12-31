import { execFile } from 'child_process'
import { promisify } from 'util'
import type { GitBranchGraph, GitGraphCommit, GitRemoteTip } from '../shared/types'

const execFileAsync = promisify(execFile)

export const EMPTY_BRANCH_GRAPH: GitBranchGraph = { commits: [], tips: {}, head: null, more: false }

const FIELD = '\x1f'
const RECORD = '\x1e'
export const GRAPH_LOG_FORMAT = ['%H', '%P', '%an', '%cI', '%s'].join('%x1f') + '%x1e'

/** `git log --format=GRAPH_LOG_FORMAT` → commits. */
export function parseGraphLog(stdout: string): GitGraphCommit[] {
  return stdout.split(RECORD)
    .map(entry => entry.replace(/^\n/, ''))
    .filter(Boolean)
    .map(entry => {
      const [hash, parents = '', author = '', isoDate = '', subject = ''] = entry.split(FIELD)
      return { hash, parents: parents.split(' ').filter(Boolean), author, isoDate, subject }
    })
}

/**
 * The graph of `branches` plus the checked-out branch of `cwd`, newest first,
 * at most `limit` commits. Names that aren't local branches are dropped, so a
 * renderer can't hand git an option or an arbitrary revision.
 */
export async function readBranchGraph(cwd: string, branches: readonly string[], limit: number): Promise<GitBranchGraph> {
  const git = async (args: string[]): Promise<string> =>
    (await execFileAsync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout
  let head: string | null = null
  try {
    head = (await git(['symbolic-ref', '--short', '-q', 'HEAD'])).trim() || null
  } catch { /* detached */ }
  const local = new Map<string, string>()
  const upstreams = new Map<string, string>()
  for (const line of (await git(['for-each-ref', '--format=%(refname:lstrip=2)%00%(objectname)%00%(upstream)', 'refs/heads'])).split('\n')) {
    const [name, sha, upstream] = line.split('\0')
    if (name && sha) local.set(name, sha)
    if (name && upstream) upstreams.set(name, upstream)
  }
  const tips: Record<string, string> = {}
  for (const name of head ? [head, ...branches] : branches) {
    const sha = local.get(name)
    if (sha) tips[name] = sha
  }
  const names = Object.keys(tips)
  if (names.length === 0) return { ...EMPTY_BRANCH_GRAPH, head }
  const log = await git(['log', '--topo-order', `-n${limit + 1}`, `--format=${GRAPH_LOG_FORMAT}`, ...names.map(name => `refs/heads/${name}`), '--'])
  const loaded = parseGraphLog(log)
  const commits = loaded.slice(0, limit)
  const graph: GitBranchGraph = { commits, tips, head, more: loaded.length > limit }
  try {
    return { ...graph, ...await readRemoteState(git, tips, upstreams, commits) }
  } catch {
    return graph
  }
}

/** Which of the graph's commits no remote has, and where each branch's remote copy stands. Local refs only. */
async function readRemoteState(
  git: (args: string[]) => Promise<string>,
  tips: Record<string, string>,
  upstreams: ReadonlyMap<string, string>,
  commits: readonly GitGraphCommit[]
): Promise<Pick<GitBranchGraph, 'unpushed' | 'remotes'>> {
  if (!(await git(['remote'])).trim()) return {}
  const remoteTips = new Map<string, string>()
  for (const line of (await git(['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/remotes'])).split('\n')) {
    const [ref, sha] = line.split('\0')
    if (ref && sha) remoteTips.set(ref, sha)
  }
  const loaded = new Set(commits.map(c => c.hash))
  const names = Object.keys(tips)
  const missing = await git(['rev-list', '--topo-order', `-n${Math.max(1, commits.length)}`, ...names.map(name => `refs/heads/${name}`), '--not', '--remotes', '--'])
  const unpushed = missing.split('\n').filter(hash => loaded.has(hash))
  const remotes: Record<string, GitRemoteTip> = {}
  for (const name of names) {
    // A branch may track another local one; only a remote's counts here.
    const upstream = upstreams.get(name)
    const ref = upstream?.startsWith('refs/remotes/') ? upstream : `refs/remotes/origin/${name}`
    const tip = remoteTips.get(ref)
    if (!tip) continue
    let pushed: string | null = tip
    if (tip !== tips[name]) {
      try {
        pushed = (await git(['merge-base', tips[name], tip])).trim() || null
      } catch {
        pushed = null
      }
    }
    remotes[name] = { ref: ref.slice('refs/remotes/'.length), tip, pushed }
  }
  return { unpushed, remotes }
}
