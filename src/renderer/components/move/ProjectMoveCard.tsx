import React, { useState } from 'react'
import type { ProjectMoveView } from '../../../shared/host-move'
import type { Project } from '../../../shared/types'
import { confirmAction } from '../../confirmAction'
import { controlStreamRun } from '../../streamRuns'
import { showToast } from '../../toasts'
import ProjectTileBadge from '../ProjectTileBadge'
import { moveStatus, type MoveTone } from './moveText'

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/u, '')
}

/** Runs a move action; a refusal shows as a toast. */
function act(run: () => Promise<unknown>): void {
  run().catch((err: unknown) => showToast(errorText(err)))
}

const DOT: Record<MoveTone, string> = {
  busy: 'bg-accent desk-pulse',
  paused: 'bg-warn',
  failed: 'bg-danger',
  done: 'bg-success'
}

const btnCls = 'px-2 py-0.5 rounded-md border-0 bg-sel text-xs text-text cursor-pointer hover:bg-row-sel whitespace-nowrap disabled:opacity-50 disabled:cursor-default'
const quietBtnCls = 'px-1.5 py-0.5 rounded-md border-0 bg-transparent text-xs text-text-muted cursor-pointer hover:text-text whitespace-nowrap'

/**
 * One move over its project (plan 2026-11-26, decision 4): the project's tile
 * and name first, what the move does now, and what can be done about it —
 * Stop now while it waits for working agents, Resume / Cancel when paused,
 * Dismiss once it failed, and the done notice's Delete old folder and Run
 * install. Shown in the Inbox's Moves group and on the Project map.
 */
export default function ProjectMoveCard({ move, project, theme, showProject = true }: {
  move: ProjectMoveView
  /** The project as this window has it, for its tile; absent once it's gone from here. */
  project?: Project
  theme: 'dark' | 'light'
  /** The Project map is the project's own page: its name is the page's title already. */
  showProject?: boolean
}): React.ReactElement {
  const status = moveStatus(move)
  const [leftoverGone, setLeftoverGone] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [installStarted, setInstallStarted] = useState(false)
  const leftover = move.state === 'done' && !leftoverGone ? move.leftover ?? null : null
  const install = move.state === 'done' ? move.installCommand ?? null : null
  const cancellable = move.state !== 'switching' && !move.ssh && ['waiting', 'packing', 'sending', 'applying', 'paused'].includes(move.state)

  const cancel = (): void => {
    void confirmAction({
      title: `Stop moving ${move.projectName}?`,
      message: `What reached ${move.toName} is removed, and the project carries on on ${move.fromName}.`,
      confirmLabel: 'Cancel the move',
      danger: true
    }).then((ok) => { if (ok) act(() => window.api.projectMoveCancel(move.moveId)) })
  }

  const deleteOld = (): void => {
    if (!leftover) return
    void confirmAction({
      title: `Delete the old folder on ${move.fromName}?`,
      message: `${leftover.dir}${leftover.worktrees.length > 0 ? ` and ${leftover.worktrees.length === 1 ? 'its worktree' : `its ${leftover.worktrees.length} worktrees`}` : ''} ${leftover.worktrees.length > 0 ? 'go' : 'goes'} for good. The project on ${move.toName} keeps everything it needs.`,
      confirmLabel: 'Delete old folder',
      danger: true
    }).then((ok) => {
      if (!ok) return
      setDeleting(true)
      window.api.projectMoveLeftoverDelete(move.from, leftover.id)
        .then(() => setLeftoverGone(true))
        .catch((err: unknown) => showToast(`Couldn't delete it: ${errorText(err)}`))
        .finally(() => setDeleting(false))
    })
  }

  const runInstall = (): void => {
    if (!install) return
    setInstallStarted(true)
    void controlStreamRun(move.projectId, install.streamId, install.commandId, 'start', undefined, install.name)
  }

  return (
    <div className="flex flex-col gap-1.5 px-3 py-2.5 rounded-[10px] border border-hair bg-surface-2" role="status" data-testid="project-move-card" data-move-state={move.state}>
      <div className="flex items-start gap-2 min-w-0">
        <span className={`mt-[6px] size-[7px] shrink-0 rounded-full ${DOT[status.tone]}`} aria-hidden />
        {showProject && project && <ProjectTileBadge project={project} theme={theme} size={18} />}
        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
          <div className="text-sm text-text min-w-0">
            {showProject && <span className="font-semibold">{move.projectName}</span>}
            {showProject && <span className="text-text-subtle"> · </span>}
            <span data-testid="project-move-title">{status.title}</span>
          </div>
          {status.detail && <div className="text-xs text-text-muted" data-testid="project-move-detail">{status.detail}</div>}
        </div>
      </div>
      {status.fraction !== undefined && (
        <div className="h-[3px] rounded-full bg-hair overflow-hidden ml-[15px]" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(status.fraction * 100)}>
          <div className="h-full bg-accent transition-[width] duration-300" style={{ width: `${Math.max(2, status.fraction * 100)}%` }} />
        </div>
      )}
      {move.state === 'done' && move.warnings.length > 0 && (
        <ul className="m-0 pl-[30px] flex flex-col gap-0.5 text-xs text-warn list-disc" data-testid="project-move-warnings">
          {move.warnings.map(warning => <li key={warning}>{warning}</li>)}
        </ul>
      )}
      {install && (
        <div className="ml-[15px] flex items-center gap-2 min-w-0 text-xs text-text-muted">
          <span className="shrink-0">{installStarted ? 'Started' : 'Install its dependencies:'}</span>
          <code className="min-w-0 truncate font-mono text-text" title={install.command} data-testid="project-move-install-command">{install.command}</code>
        </div>
      )}
      <div className="ml-[15px] flex flex-wrap items-center gap-1.5">
        {move.state === 'waiting' && !move.forced && move.working.length > 0 && (
          <button type="button" className={btnCls} onClick={() => act(() => window.api.projectMoveStopNow(move.moveId))} title="Stop the working agents now instead of waiting for their turn to end" data-testid="project-move-stop-now">Stop now</button>
        )}
        {move.state === 'paused' && (
          <button type="button" className={btnCls} onClick={() => act(() => window.api.projectMoveResume(move.moveId))} data-testid="project-move-resume">Resume</button>
        )}
        {cancellable && (
          <button type="button" className={quietBtnCls} onClick={cancel} data-testid="project-move-cancel">Cancel</button>
        )}
        {leftover && (
          <button type="button" className={btnCls} disabled={deleting} onClick={deleteOld} title={leftover.dir} data-testid="project-move-delete-old">{deleting ? 'Deleting…' : 'Delete old folder'}</button>
        )}
        {install && !installStarted && (
          <button type="button" className={btnCls} onClick={runInstall} data-testid="project-move-run-install">Run {install.name}</button>
        )}
        {(move.state === 'done' || move.state === 'failed' || move.state === 'cancelled') && (
          <button type="button" className={quietBtnCls} onClick={() => act(() => window.api.projectMoveDismiss(move.moveId))} data-testid="project-move-dismiss">Dismiss</button>
        )}
      </div>
    </div>
  )
}
