import React from 'react'
import { ArrowUp, Check, RefreshCw } from 'lucide-react'
import type { Project, StreamUnpushed, Task } from '../../../shared/types'
import { useApp } from '../../context/AppContext'
import { pushStreamWithToast, type RemoteCheck } from '../../streamPush'
import { formatRelativeTime } from '../projectStats'
import { useDoneRowActions } from '../sidebar/doneActions'
import { plural } from './projectMap'

/** Why a push would be refused: the remote moved on. Null when it can go. */
function pushBlocker(state: StreamUnpushed): string | null {
  if (state.behind === 0) return null
  return `${state.upstream} has ${state.behind} ${plural(state.behind, 'commit')} ${state.branch} doesn't. Pull first (the Git panel), then push`
}

/** "Push ↑3" on a stream's row; nothing while there is nothing to push. */
export function StreamPushButton({ project, streamId, state, pushing }: {
  project: Project
  streamId: string
  state: StreamUnpushed | null
  pushing: boolean
}): React.ReactElement | null {
  if (!state?.remote || (state.ahead === 0 && !pushing)) return null
  const blocked = pushBlocker(state)
  const target = state.upstream ?? `${state.remote}/${state.branch}`
  return (
    <button
      type="button"
      className="shrink-0 inline-flex items-center gap-1 h-6 px-2.5 rounded-full border border-border-strong bg-transparent text-xs text-text cursor-pointer whitespace-nowrap hover:bg-sel transition-colors duration-(--motion-fast) disabled:opacity-50 disabled:cursor-default disabled:hover:bg-transparent"
      title={blocked ?? `Push ${state.ahead} ${plural(state.ahead, 'commit')} to ${target}`}
      disabled={pushing || !!blocked}
      onClick={() => void pushStreamWithToast(project.id, streamId)}
      data-testid={`map-stream-push-${streamId}`}
    >
      {pushing ? 'Pushing…' : <>Push <ArrowUp size={12} aria-hidden /><span className="tabular-nums -ml-0.5">{state.ahead}</span></>}
    </button>
  )
}

/** The commits a push would send, under the stream's row, each with the task that landed it. */
export function UnpushedDetails({ project, state, landed, check, now }: {
  project: Project
  state: StreamUnpushed
  landed: ReadonlyMap<string, { task: Task; done: boolean }>
  check: RemoteCheck
  now: number
}): React.ReactElement {
  const { switchToTask } = useApp()
  const doneActions = useDoneRowActions()
  const target = state.upstream ?? `${state.remote}/${state.branch}`
  const more = state.ahead - state.commits.length
  const at = check.result?.at
  const foot = [
    check.result?.error,
    at ? `${state.remote} checked ${formatRelativeTime(at, now)}` : check.checking ? `Checking ${state.remote}…` : `As ${state.remote} was last fetched`
  ].filter(Boolean).join(' · ')
  const blocked = pushBlocker(state)
  return (
    <div className="w-full max-w-[760px] rounded-[10px] border border-border bg-field px-4 py-3 text-xs" data-testid="stream-unpushed">
      <div className="pb-2 font-medium text-text">
        {state.ahead} {plural(state.ahead, 'commit')} not pushed: <span className="font-mono">{state.branch}</span> → <span className="font-mono">{target}</span>
      </div>
      {blocked && <div className="pb-2 text-needs">{blocked}.</div>}
      <ul className="m-0 p-0 list-none max-h-[320px] overflow-y-auto">
        {state.commits.map(commit => {
          const from = landed.get(commit.hash)
          return (
            <li key={commit.hash} className="flex items-center gap-3 min-w-0 py-1.5 border-t border-hair" data-testid="stream-unpushed-commit">
              <span className="shrink-0 font-mono text-2xs text-text-subtle">{commit.hash.slice(0, 7)}</span>
              <span className="flex-1 min-w-0 truncate text-text" title={commit.subject}>{commit.subject}</span>
              {from && (
                <button
                  type="button"
                  className="shrink-0 max-w-[220px] inline-flex items-center gap-1 p-0 bg-transparent border-0 text-xs text-text-muted cursor-pointer hover:text-text hover:underline"
                  title={`Landed by “${from.task.name}”. Open it`}
                  onClick={() => {
                    if (from.done) doneActions.open({ projectId: project.id, kind: 'task', id: from.task.id })
                    else switchToTask(project.id, from.task.id)
                  }}
                >
                  {from.done && <Check size={11} strokeWidth={2.5} className="shrink-0 text-running" />}
                  <span className="truncate">{from.task.name}</span>
                </button>
              )}
              <span className="shrink-0 text-text-subtle" title={commit.author}>{formatRelativeTime(new Date(commit.isoDate).getTime(), now)}</span>
            </li>
          )
        })}
      </ul>
      {more > 0 && <div className="py-1.5 border-t border-hair text-text-subtle">and {more} older</div>}
      <div className="flex items-center gap-2 pt-2 border-t border-hair">
        <span className="flex-1 min-w-0 truncate text-text-subtle" title={foot}>{foot}</span>
        <button
          type="button"
          className="shrink-0 flex items-center justify-center size-6 rounded-md bg-transparent border-0 text-text-muted cursor-pointer hover:text-text hover:bg-sel disabled:opacity-50 disabled:cursor-default"
          title={`Check ${state.remote} again now`}
          aria-label={`Check ${state.remote} again now`}
          disabled={check.checking}
          onClick={check.check}
          data-testid="stream-unpushed-check"
        >
          <RefreshCw size={13} className={check.checking ? 'animate-spin' : ''} />
        </button>
      </div>
    </div>
  )
}
