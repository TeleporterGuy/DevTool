import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectFetchResult, StreamPushStatus, StreamUnpushed } from '../shared/types'
import { streamPushMessage } from '../shared/stream-push'
import { dismissToast, showToast } from './toasts'

/**
 * A stream's push (`src/main/stream-push.ts`) on the desktop: the stream
 * menu's Push and its unpushed count, Done's pushes, and the project page's
 * unpushed commits. A menu reads the count when it opens; the project page
 * reads it again when the branch or its remote copy moves.
 */

const pushing = new Set<string>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

/** Pushes the stream and says how it went in a toast. True when the remote has the branch now. */
export async function pushStreamWithToast(projectId: string, streamId: string): Promise<boolean> {
  if (pushing.has(streamId)) return false
  pushing.add(streamId)
  emit()
  const note = showToast('Pushing…')
  try {
    const result = await window.api.streamPush(projectId, streamId)
    showToast(streamPushMessage(result))
    return result.status === 'pushed' || result.status === 'nothing'
  } catch (err) {
    showToast(`Push failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  } finally {
    if (note !== null) dismissToast(note)
    pushing.delete(streamId)
    emit()
  }
}

/** The stream's unpushed commits; null while unknown or when git can't tell. `bump` re-reads it (after a landing). */
export function useStreamPushStatus(projectId: string, streamId: string, enabled = true, bump = 0): { status: StreamPushStatus | null; pushing: boolean } {
  const [status, setStatus] = useState<StreamPushStatus | null>(null)
  const [busy, setBusy] = useState(pushing.has(streamId))
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const onChange = (): void => setBusy(pushing.has(streamId))
    listeners.add(onChange)
    const off = window.api.onStreamPushed((pid, sid) => {
      if (pid === projectId && sid === streamId) setTick(t => t + 1)
    })
    return () => {
      listeners.delete(onChange)
      off()
    }
  }, [projectId, streamId])

  useEffect(() => {
    if (!enabled) return
    let live = true
    window.api.streamPushStatus(projectId, streamId)
      .then(next => { if (live) setStatus(next) })
      .catch(() => { if (live) setStatus(null) })
    return () => { live = false }
  }, [projectId, streamId, enabled, bump, tick])

  return { status, pushing: busy }
}

/**
 * The stream's unpushed commits for the project page. Read again when `refreshKey`
 * changes (what the page knows of the branch: its tip and counts), and after
 * a push or a fetch. What is shown stays until the next answer.
 */
export function useStreamUnpushed(projectId: string, streamId: string, enabled: boolean, refreshKey: string): { state: StreamUnpushed | null; pushing: boolean } {
  const [state, setState] = useState<StreamUnpushed | null>(null)
  const [busy, setBusy] = useState(pushing.has(streamId))
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const onChange = (): void => setBusy(pushing.has(streamId))
    listeners.add(onChange)
    const off = window.api.onStreamPushed((pid, sid) => {
      if (pid === projectId && sid === streamId) setTick(t => t + 1)
    })
    return () => {
      listeners.delete(onChange)
      off()
    }
  }, [projectId, streamId])

  useEffect(() => {
    if (!enabled) {
      setState(null)
      return
    }
    let live = true
    window.api.streamUnpushed(projectId, streamId)
      .then(next => { if (live) setState(next) })
      .catch(() => { if (live) setState(null) })
    return () => { live = false }
  }, [projectId, streamId, enabled, refreshKey, tick])

  return { state, pushing: busy }
}

export interface RemoteCheck {
  /** The last fetch's outcome; null until the first one answers. */
  result: ProjectFetchResult | null
  checking: boolean
  /** Fetch now, however recent the last one is. */
  check: () => void
}

/** Fetches the project's remotes when its page opens (main skips it when it did so minutes ago) and on `check`. */
export function useRemoteCheck(projectId: string, enabled: boolean): RemoteCheck {
  const [result, setResult] = useState<ProjectFetchResult | null>(null)
  const [checking, setChecking] = useState(false)
  const current = useRef(0)

  const run = useCallback((force: boolean) => {
    const request = ++current.current
    setChecking(true)
    window.api.projectFetchRemotes(projectId, force)
      .catch((): null => null)
      .then(next => {
        if (request !== current.current) return
        setResult(next)
        setChecking(false)
      })
  }, [projectId])

  useEffect(() => {
    setResult(null)
    setChecking(false)
    if (enabled) run(false)
    return () => { current.current += 1 }
  }, [enabled, run])

  return { result, checking, check: useCallback(() => run(true), [run]) }
}

/**
 * How the branch stands against its remote, for its row: "3 not pushed to
 * origin/master", "even with origin/master". `unpushed` opens the commits;
 * `rest` is plain. Both null with nothing to say (no remote, or a new branch
 * with no commits of its own).
 */
export function remoteStateParts(status: StreamPushStatus): { unpushed: string | null; rest: string | null } {
  if (!status.remote) return { unpushed: null, rest: null }
  if (!status.upstream) return { unpushed: status.ahead > 0 ? `${status.ahead} not pushed, new on ${status.remote}` : null, rest: null }
  if (status.ahead === 0 && status.behind === 0) return { unpushed: null, rest: `even with ${status.upstream}` }
  return {
    unpushed: status.ahead > 0 ? `${status.ahead} not pushed to ${status.upstream}` : null,
    rest: status.behind > 0 ? `${status.behind} behind${status.ahead > 0 ? '' : ` ${status.upstream}`}` : null
  }
}

/** "↑3", or "up to date". */
export function unpushedHint(status: StreamPushStatus): string {
  return status.ahead > 0 ? `↑${status.ahead}` : 'up to date'
}

/** The stream menu header's line: "3 commits not pushed to origin/master". */
export function unpushedLine(status: StreamPushStatus): string | null {
  if (!status.remote) return null
  const commits = status.ahead === 1 ? '1 commit' : `${status.ahead} commits`
  if (!status.upstream) return status.ahead > 0 ? `${commits} never pushed to ${status.remote}` : null
  if (status.ahead > 0) return `${commits} not pushed to ${status.upstream}`
  return null
}
