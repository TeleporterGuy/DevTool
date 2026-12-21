import type { Project, Stream, Task } from '../../../shared/types'
import { formatScore, JUDGE_LABEL } from '../../../shared/loop'
import type { ServerStatus } from '../../../shared/servers'
import type { MobileState } from '../../../shared/mobile'
import { streamRunTask } from '../../../shared/stream-run'
import { streamPrResultKey, streamPrShort, type ProjectPrs, type StreamPr } from '../../../shared/stream-pr'
import { formatRelativeAge, type InboxApp } from '../inbox'

/**
 * The desk's status bar (change 7 of the redesign), one quiet line along the
 * bottom of the window that shows only what needs you: one chip for all the
 * machines code runs on (this Mac, the paired DevTool servers, the SSH boxes
 * projects use) and their tasks' load, a chip of its own for a machine in
 * trouble or running hot, then the Claude limits and the phone. The stream
 * commands that run or crashed live in the run dock over the Inbox. Colour
 * means state only.
 */

/** A dot's colour: green fine, grey idle or on its way, red broken, amber waiting on you. */
export type StatusTone = 'ok' | 'idle' | 'bad' | 'needs'

export interface StatusHost {
  key: string
  kind: 'mac' | 'server' | 'ssh'
  label: string
  /** After the label: "offline", "connecting"… Absent while all is well. */
  detail?: string
  tone: StatusTone
  title: string
}

/** SSH connection states as main reports them (`ssh-status`), by project id. */
export type SshStatuses = Readonly<Record<string, string>>

const SERVER_DETAIL: Record<ServerStatus['state'], { detail?: string; tone: StatusTone }> = {
  online: { tone: 'ok' },
  connecting: { detail: 'connecting', tone: 'idle' },
  updating: { detail: 'updating', tone: 'idle' },
  offline: { detail: 'offline', tone: 'idle' },
  incompatible: { detail: 'needs an update', tone: 'bad' }
}

/**
 * The hosts, in order: this Mac, every paired server (by name), then one entry
 * per SSH box (`user@host:port`) the projects use, connected when any of its
 * projects' masters is. An SSH box at rest isn't broken: masters open on use.
 */
export function statusHosts(projects: readonly Project[], servers: readonly ServerStatus[], ssh: SshStatuses): StatusHost[] {
  const out: StatusHost[] = [{ key: 'mac', kind: 'mac', label: 'This Mac', tone: 'ok', title: 'This Mac' }]
  for (const server of [...servers].sort((a, b) => a.name.localeCompare(b.name))) {
    const { detail, tone } = SERVER_DETAIL[server.state] ?? SERVER_DETAIL.offline
    out.push({
      key: `server:${server.id}`,
      kind: 'server',
      label: server.name || `server ${server.id.slice(0, 6)}`,
      detail,
      tone,
      title: `DevTool server · ${server.error ?? detail ?? 'online'}`
    })
  }
  const boxes = new Map<string, { label: string; names: string[]; statuses: string[] }>()
  for (const project of projects) {
    if (!project.ssh || project.ephemeral) continue
    const { username, host, port } = project.ssh
    const key = `${username}@${host}:${port}`
    const box = boxes.get(key) ?? { label: host, names: [], statuses: [] }
    box.names.push(project.name)
    box.statuses.push(ssh[project.id] ?? 'disconnected')
    boxes.set(key, box)
  }
  for (const [key, box] of [...boxes].sort((a, b) => a[1].label.localeCompare(b[1].label))) {
    const connected = box.statuses.includes('connected')
    const connecting = !connected && box.statuses.includes('connecting')
    out.push({
      key: `ssh:${key}`,
      kind: 'ssh',
      label: `${box.label} (ssh)`,
      detail: connected ? undefined : connecting ? 'connecting' : 'not connected',
      tone: connected ? 'ok' : 'idle',
      title: `${key} · ${box.names.join(', ')}`
    })
  }
  return out
}

/**
 * A host that gets a chip of its own beside the machines summary: a server that
 * is offline, updating or needs an update, or anything broken. Connecting is on
 * its way, and an SSH box at rest is fine (masters open on use).
 */
export function hostAlert(host: StatusHost): boolean {
  if (host.tone === 'bad') return true
  return host.kind === 'server' && host.detail !== undefined && host.detail !== 'connecting'
}

/** The machines summary's words: "This Mac" alone, else "3 machines". */
export function machinesLabel(hosts: readonly StatusHost[]): string {
  return hosts.length === 1 ? hosts[0].label : `${hosts.length} machines`
}

/** The run dock folds its rows into a "4 running" header past three. */
export function runDockFolds(count: number): boolean {
  return count > 3
}

/** A run's words in a tooltip: "devtool · dev", "stem › beta · server crashed". */
export function statusRunLabel(app: InboxApp): string {
  const where = app.stream.isMain ? app.project.name : `${app.project.name} › ${app.stream.name}`
  return `${where} · ${app.run.name}${app.crashed ? ' crashed' : ''}`
}

/**
 * The task whose Bench shows a run's log: the task it runs in, else the task
 * this window shows when it's of the same project (a dev server of the stream
 * the user is working in). Null when neither: the log opens as a modal.
 */
export function runLogTaskId(
  app: InboxApp,
  selected: { projectId: string | null; taskId: string | null }
): string | null {
  const own = streamRunTask(app.stream, app.run)
  if (own) return own.id
  if (!selected.taskId || selected.projectId !== app.project.id) return null
  return app.project.streams.some(stream => stream.tasks.some(task => task.id === selected.taskId)) ? selected.taskId : null
}

export interface StatusPhone {
  label: string
  detail?: string
  tone: StatusTone
  title: string
}

/**
 * The phone entry: nothing while mobile access is off and nothing is paired;
 * amber while a phone waits to be accepted; otherwise the paired phone (or how
 * many), green while one is online.
 */
export function statusPhone(mobile: MobileState | null): StatusPhone | null {
  if (!mobile) return null
  if (mobile.pending) return { label: `${mobile.pending.name || 'A phone'} wants to pair`, tone: 'needs', title: 'Accept or reject it in Settings › Mobile' }
  const devices = mobile.devices
  if (!mobile.enabled) {
    return devices.length > 0 ? { label: 'Phone access off', tone: 'idle', title: 'Turn it on in Settings › Mobile' } : null
  }
  if (devices.length === 0) {
    return mobile.invite
      ? { label: 'Pairing…', tone: 'idle', title: 'Scan the code in Settings › Mobile' }
      : { label: 'No phone paired', tone: 'idle', title: 'Pair a phone in Settings › Mobile' }
  }
  const label = devices.length === 1 ? devices[0].name || 'Phone' : `${devices.length} phones`
  if (devices.some(device => device.outdated)) return { label, detail: 'needs an update', tone: 'bad', title: 'A phone and this Mac need the same protocol version' }
  if (mobile.connection.kind !== 'online') {
    return { label, detail: 'relay offline', tone: 'idle', title: mobile.connection.kind === 'offline' && mobile.connection.error ? mobile.connection.error : 'Not connected to the relay' }
  }
  const online = devices.filter(device => device.online).length
  return online > 0
    ? { label, detail: devices.length > 1 ? `${online} online` : undefined, tone: 'ok', title: 'Paired · online' }
    : { label, detail: 'paired', tone: 'idle', title: 'Paired · not connected right now' }
}

/** A task whose Autopilot loop is under way: a row of the run dock. */
export interface DockLoop {
  project: Project
  stream: Stream
  task: Task
}

/** The tasks whose loop runs (not stopped), in the projects' order. */
export function runningLoops(projects: readonly Project[]): DockLoop[] {
  const loops: DockLoop[] = []
  for (const project of projects) {
    for (const stream of project.streams ?? []) {
      for (const task of stream.tasks) {
        if (task.autopilot?.loop && task.autopilot.phase !== 'stopped') loops.push({ project, stream, task })
      }
    }
  }
  return loops
}

/** A stream's PR whose CI the run dock shows. */
export interface DockPr {
  project: Project
  stream: Stream
  pr: StreamPr
}

/** How long a finished CI that has nothing for you stays in the dock. */
const PR_SHOWN_MS = 2 * 60 * 60_000
/** CI going longer than this isn't watched any more (it may wait for an approval). */
const PR_RUNNING_MS = 6 * 60 * 60_000

/**
 * The PRs the run dock lists, in the projects' order: CI under way, a new
 * failure until it is dismissed, and any other result for a while after it ended.
 */
export function dockPrs(
  projects: readonly Project[], prs: Readonly<Record<string, ProjectPrs>>, dismissed: ReadonlySet<string>, now: number
): DockPr[] {
  const out: DockPr[] = []
  for (const project of projects) {
    for (const stream of project.streams ?? []) {
      const pr = prs[project.id]?.prs[stream.id]
      if (!pr || pr.ci === 'none') continue
      const shown = pr.ci === 'running' ? now - (pr.startedAt ?? now) < PR_RUNNING_MS
        : !dismissed.has(streamPrResultKey(pr)) && (pr.ci === 'new' || (pr.endedAt !== undefined && now - pr.endedAt < PR_SHOWN_MS))
      if (shown) out.push({ project, stream, pr })
    }
  }
  return out
}

/** The row's second line: "Running · 1 of 4 done · 4m", "Failed · nothing new failing · 7m ago". */
export function dockPrLine(pr: StreamPr, now: number): string {
  const ago = (from: number | undefined): string[] => from === undefined ? [] : [formatRelativeAge(now - from)]
  if (pr.ci === 'running') return ['Running', streamPrShort(pr), ...ago(pr.startedAt).filter(age => age !== 'now')].join(' · ')
  const ended = ago(pr.endedAt).map(age => age === 'now' ? 'just now' : `${age} ago`)
  return [...(pr.ci === 'known' || pr.ci === 'new' ? ['Failed'] : []), streamPrShort(pr), ...ended].join(' · ')
}

/** One round of a loop's progress bar. */
export interface LoopSegment {
  round: number
  state: 'pass' | 'short' | 'reverted' | 'current' | 'todo'
  /** Its first judge's score, once scored. */
  score?: number
}

/**
 * A loop's progress: one segment per worker round (round 0, the rubric, is not
 * one), what the round is doing now, and its words. "Round 2/5 · best 7/8 · Codex judging".
 */
export function loopProgress(task: Task): { segments: LoopSegment[]; line: string } | null {
  const autopilot = task.autopilot
  const loop = autopilot?.loop
  if (!autopilot || !loop) return null
  const segments: LoopSegment[] = []
  for (let round = 1; round <= loop.rounds; round++) {
    const scored = loop.history.find(r => r.round === round)
    const score = scored?.scores[0]?.score
    if (round === loop.round) segments.push({ round, state: 'current', ...(score !== undefined ? { score } : {}) })
    else if (round > loop.round || score === undefined) segments.push({ round, state: 'todo' })
    else segments.push({ round, score, state: scored?.reverted ? 'reverted' : score >= loop.target ? 'pass' : 'short' })
  }
  const parts = [loop.round === 0 ? 'Rubric' : `Round ${loop.round}/${loop.rounds}`]
  parts.push(loop.best ? `best ${formatScore(loop.best.score)}/${loop.target}` : `target ${loop.target}`)
  if (autopilot.phase === 'judging' && loop.judging) parts.push(`${JUDGE_LABEL[loop.judging.agent]} ${loop.round === 0 ? 'writing the rubric' : 'judging'}`)
  else if (autopilot.phase === 'landing') parts.push('landing')
  else parts.push('working')
  return { segments, line: parts.join(' · ') }
}
