import { useEffect, useSyncExternalStore } from 'react'
import { streamPrKey, streamPrResultKey, type ProjectPrs, type StreamPr } from '../shared/stream-pr'
import { showToast } from './toasts'

/**
 * This window's side of streams' pull requests (main's `stream-prs.ts`): each
 * project's as its host last checked them, which stream's details are open, and
 * the finished results dismissed from the run dock.
 */

const EMPTY: ProjectPrs = { prs: {} }

let states: Readonly<Record<string, ProjectPrs>> = {}
const listeners = new Set<() => void>()
const fetched = new Set<string>()
let connected = false

function notify(): void {
  for (const listener of [...listeners]) listener()
}

function connect(): void {
  if (connected) return
  connected = true
  window.api.onStreamPrsChanged((projectId, state) => {
    states = { ...states, [projectId]: state }
    notify()
  })
}

function fetchProject(projectId: string, again = false): void {
  if (fetched.has(projectId) && !again) return
  fetched.add(projectId)
  const before = states[projectId]
  window.api.streamPrsGet(projectId).then((state) => {
    // A change pushed since asking is newer.
    if (states[projectId] !== before) return
    states = { ...states, [projectId]: state }
    notify()
  }).catch(() => { fetched.delete(projectId) })
}

function subscribe(listener: () => void): () => void {
  connect()
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** One project's PRs; asks its host again each time a page showing them opens. */
export function useProjectPrs(projectId: string, enabled = true): ProjectPrs {
  useEffect(() => { if (enabled) { connect(); fetchProject(projectId, true) } }, [projectId, enabled])
  return useSyncExternalStore(subscribe, () => states[projectId] ?? EMPTY)
}

/** Every project's PRs, by project id, after asking each project's host once. */
export function useAllStreamPrs(projectIds: readonly string[]): Readonly<Record<string, ProjectPrs>> {
  const key = projectIds.join('\u0000')
  useEffect(() => {
    connect()
    for (const projectId of key ? key.split('\u0000') : []) fetchProject(projectId)
  }, [key])
  return useSyncExternalStore(subscribe, () => states)
}

/** Ask these projects' hosts again (a DevTool server came back online). */
export function refetchStreamPrs(projectIds: readonly string[]): void {
  connect()
  for (const projectId of projectIds) fetchProject(projectId, true)
}

/** The details' Refresh: asks GitHub now. */
export function refreshStreamPrs(projectId: string): Promise<void> {
  return ask(projectId, () => window.api.streamPrsRefresh(projectId))
}

/** Compares a PR's CI failures with its base commit's: its details were opened. */
export function compareStreamPr(projectId: string, pr: StreamPr): Promise<void> {
  return ask(projectId, () => window.api.streamPrsCompare(projectId, streamPrKey(pr)))
}

async function ask(projectId: string, request: () => Promise<ProjectPrs>): Promise<void> {
  try {
    const state = await request()
    states = { ...states, [projectId]: state }
    notify()
  } catch (err) {
    showToast(`Couldn't check the PR: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ---- the details open on a project page ----------------------------------------

/** The stream whose PR details are open; one per window. */
let openStreamId: string | null = null
const openListeners = new Set<() => void>()

export function setOpenStreamPr(streamId: string | null): void {
  openStreamId = streamId
  for (const listener of [...openListeners]) listener()
}

export function useOpenStreamPr(): string | null {
  return useSyncExternalStore(
    (listener) => {
      openListeners.add(listener)
      return () => { openListeners.delete(listener) }
    },
    () => openStreamId
  )
}

// ---- results dismissed from the run dock ---------------------------------------

const DISMISSED_KEY = 'devtool.dismissedPrResults'
const DISMISSED_MAX = 200

function readDismissed(): ReadonlySet<string> {
  try {
    const list: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? '[]')
    return new Set(Array.isArray(list) ? list.filter((key): key is string => typeof key === 'string') : [])
  } catch {
    return new Set()
  }
}

let dismissed: ReadonlySet<string> | null = null
const dismissedListeners = new Set<() => void>()
const dismissedNow = (): ReadonlySet<string> => (dismissed ??= readDismissed())

/** Hides this result (this head, this outcome) from the dock, also after a restart. */
export function dismissStreamPrResult(pr: StreamPr): void {
  const next = [...dismissedNow(), streamPrResultKey(pr)].slice(-DISMISSED_MAX)
  dismissed = new Set(next)
  try { window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next)) } catch { /* it comes back after a restart */ }
  for (const listener of [...dismissedListeners]) listener()
}

export function useDismissedPrResults(): ReadonlySet<string> {
  return useSyncExternalStore(
    (listener) => {
      dismissedListeners.add(listener)
      return () => { dismissedListeners.delete(listener) }
    },
    dismissedNow
  )
}
