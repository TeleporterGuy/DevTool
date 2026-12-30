import React, { useState } from 'react'
import { useApp } from '../../context/AppContext'
import { useProjectArchive } from '../../hooks/archiveStore'
import { autopilotLine, autopilotNeedsYou, autopilotSupported } from '../../../shared/autopilot'
import { delegationTree, statusFrom, taskNeedsYou, waitingOnChildren } from '../../../shared/delegation'
import { canReviewAgain, enabledAgents, projectReview, reviewersText, reviewOf, type ReviewSettings } from '../../../shared/review'
import { projectTasks } from '../../../shared/streams'
import { afterBroken, afterCycle, afterLine, taskLandsIn, taskPlans, type PlanStep, type PlanStepResult, type TaskPlan } from '../../../shared/task-plan'
import { AI_TAB_META, type AiTabType, type Project, type TabStatusValue, type Task } from '../../../shared/types'
import { showToast } from '../../toasts'
import { taskStatusChip } from '../taskHeaderState'
import { InlineConfirm, LinkBtn, Modal, PrimaryButton, Select } from '../ui'
import ReviewPicker from './ReviewPicker'

const headCls = 'text-2xs font-semibold uppercase tracking-[0.07em] text-text-muted'
const linkCls = 'shrink-0 bg-transparent border-0 p-0 text-xs cursor-pointer text-text-muted hover:text-text hover:underline disabled:opacity-50 disabled:cursor-default'
const labelCls = 'flex flex-col gap-1 text-xs text-text-muted'

/** Where the Plan card shows: where Autopilot can run. */
export function plansShown(project: Project): boolean {
  return autopilotSupported(project) && !project.ephemeral
}

/** Fix the findings a run stopped with, and review it again. */
export async function reviewAgain(projectId: string, taskId: string): Promise<void> {
  const result = await window.api.taskReviewAgain(projectId, taskId)
  if (!result.ok) showToast(`Review again: ${result.error}`)
}

type Tone = 'done' | 'working' | 'attention' | 'waiting'
const DOT: Record<Tone, string> = {
  done: 'bg-running',
  working: 'bg-accent desk-pulse',
  attention: 'bg-needs',
  waiting: 'border border-text-subtle bg-transparent'
}

/** A step's state in a few words. */
export function stepState(step: PlanStep, chip: ReturnType<typeof taskStatusChip>, needsYou: boolean): { text: string; tone: Tone } {
  const { task, done } = step
  if (done) {
    if (task.landedCommits?.length) return { text: 'landed', tone: 'done' }
    return task.closedUnlanded || task.queued || task.draft ? { text: 'closed without landing', tone: 'waiting' } : { text: 'done', tone: 'done' }
  }
  if (task.queued?.error) return { text: `couldn't start: ${task.queued.error}`, tone: 'attention' }
  if (task.queued) return { text: afterLine(task) ?? 'starts next', tone: afterBroken(task).length > 0 ? 'attention' : 'waiting' }
  if (autopilotNeedsYou(task)) return { text: task.autopilot?.reason ?? 'needs you', tone: 'attention' }
  if (needsYou) return { text: chip?.label ?? 'Needs you', tone: 'attention' }
  const line = task.autopilot?.phase === 'stopped' ? null : autopilotLine(task.autopilot)
  if (line) return { text: line.replace(/^Autopilot · /, ''), tone: 'working' }
  // Its agent is through, but steps after it wait for the landing.
  if (task.finished && chip?.tone !== 'working') return { text: 'finished: Done lands it', tone: 'attention' }
  if (chip) return { text: chip.label.toLowerCase(), tone: chip.tone === 'working' ? 'working' : chip.tone === 'quiet' ? 'waiting' : 'attention' }
  return { text: task.autopilot && task.autopilot.phase !== 'stopped' ? 'working' : 'open, not landed', tone: 'waiting' }
}

function StepRow({ project, step, statuses, statusSince, now, waitingOn, needsYou, onEdit }: {
  project: Project
  step: PlanStep
  statuses: Record<string, TabStatusValue>
  statusSince: Record<string, number>
  now: number
  waitingOn: number
  needsYou: boolean
  onEdit: () => void
}): React.ReactElement {
  const { switchToTask, unsnoozeTask, archiveTask } = useApp()
  const { task, done } = step
  const state = stepState(step, done ? null : taskStatusChip(task, statuses, statusSince, now, waitingOn), needsYou)
  const reviewers = reviewOf(task.autopilot).reviewers
  return (
    <div className="flex items-center gap-2 min-w-0 py-1" data-testid={`plan-step-${task.id}`} data-tone={state.tone}>
      <span className={`shrink-0 size-[7px] rounded-full ${DOT[state.tone]}`} aria-hidden />
      {done
        ? <span className="min-w-0 max-w-[55%] truncate text-sm text-text-muted">{task.name}</span>
        : (
          <button
            type="button"
            className="min-w-0 max-w-[55%] truncate bg-transparent border-0 p-0 text-left text-sm text-text cursor-pointer hover:underline"
            title={task.queued?.prompt ?? task.name}
            onClick={() => switchToTask(project.id, task.id)}
          >{task.name}</button>
        )}
      <span
        className={`flex-1 min-w-0 truncate text-xs ${state.tone === 'attention' ? 'text-needs' : 'text-text-muted'}`}
        title={reviewers.length > 0 && !done ? `${state.text}\nReviewed by ${reviewersText(reviewers)}` : state.text}
      >{state.text}</span>
      {!done && task.queued && (
        <>
          <button type="button" className={linkCls} title="Don't wait for the tasks before it" onClick={() => unsnoozeTask(project.id, task.id)}>
            {afterBroken(task).length > 0 ? 'Start anyway' : 'Start now'}
          </button>
          <button type="button" className={linkCls} onClick={onEdit}>Edit</button>
          <InlineConfirm trigger="Cancel" prompt="Cancel it?" confirmLabel="Cancel step" onConfirm={() => { void archiveTask(project.id, task.id) }} />
        </>
      )}
      {!done && canReviewAgain(task.autopilot) && (
        <button type="button" className={linkCls} title="Send the findings back to its agent, then review again" onClick={() => void reviewAgain(project.id, task.id)}>Fix and review again</button>
      )}
    </div>
  )
}

/** The project page's Plan card: tasks that start after one another, where each is, and New step. */
export function PlansCard({ project, statuses, statusSince, now }: {
  project: Project
  statuses: Record<string, TabStatusValue>
  statusSince: Record<string, number>
  now: number
}): React.ReactElement {
  const { switchToTask } = useApp()
  const archive = useProjectArchive(project.id, true)
  const [modal, setModal] = useState<{ step?: Task; after?: string } | null>(null)
  const plans = taskPlans(project, archive)
  const tree = delegationTree([project])
  const statusOf = statusFrom(statuses)
  const open = projectTasks(project).filter(task => !task.judgeOf)
  const lastOpen = (plan: TaskPlan): string | undefined => [...plan.steps].reverse().find(step => !step.done)?.task.id
  return (
    <div className="flex-[1_1_100%] min-w-0 self-start mt-2 border border-border rounded-[10px] bg-field px-4 py-3.5 flex flex-col gap-1.5" data-testid="map-plans">
      <div className="flex items-center gap-2">
        <span className={headCls}>Plan</span>
        <span className="flex-1" />
        <button type="button" className={linkCls} disabled={open.length === 0} title={open.length === 0 ? 'Start a task first: a step starts after another task' : undefined} onClick={() => setModal({})} data-testid="plan-new">New step</button>
      </div>
      {plans.length === 0 && (
        <span className="text-xs text-text-muted">
          Tasks that run one after another: each is reviewed and lands before the next starts. Ask a task to split its work into steps, or add a step that starts after a task here.
        </span>
      )}
      {plans.map(plan => {
        const finished = plan.steps.filter(step => step.done && stepState(step, null, false).tone === 'done').length
        return (
          <div key={plan.id} className="flex flex-col border-t border-hair first-of-type:border-t-0 pt-1.5" data-testid={`plan-${plan.id}`}>
            <div className="flex items-center gap-2 min-w-0">
              {plan.parent
                ? <button type="button" className="min-w-0 truncate bg-transparent border-0 p-0 text-sm font-medium text-text cursor-pointer hover:underline" onClick={() => switchToTask(project.id, plan.parent!.id)}>{plan.name}</button>
                : <span className="min-w-0 truncate text-sm font-medium text-text">{plan.name}</span>}
              <span className="shrink-0 text-xs text-text-muted">{finished} of {plan.steps.length} done</span>
              <span className="flex-1" />
              <button type="button" className={linkCls} onClick={() => setModal({ after: lastOpen(plan) })}>Add step</button>
            </div>
            {plan.steps.map(step => (
              <StepRow
                key={step.task.id}
                project={project}
                step={step}
                statuses={statuses}
                statusSince={statusSince}
                now={now}
                waitingOn={step.done ? 0 : waitingOnChildren(tree, step.task, statusOf)}
                needsYou={!step.done && taskNeedsYou(step.task, statusOf)}
                onEdit={() => setModal({ step: step.task })}
              />
            ))}
          </div>
        )
      })}
      {modal && <PlanStepModal project={project} step={modal.step} after={modal.after} onClose={() => setModal(null)} />}
    </div>
  )
}

/** New step / Edit step (one that hasn't started). */
export function PlanStepModal({ project, step, after: first, onClose }: {
  project: Project
  step?: Task
  after?: string
  onClose: () => void
}): React.ReactElement {
  const { config } = useApp()
  const agents = enabledAgents(config)
  // What it can start after: any open task that doesn't itself wait for this one.
  const choices = projectTasks(project).filter(task => !task.judgeOf && task.id !== step?.id && !(step && afterCycle(project, step.id, task.id)))
  const landed = (step?.after ?? []).filter(link => !choices.some(task => task.id === link.taskId) && link.state === 'landed')
  // Every task it waits for must land where it does: the first one picked decides.
  const landing = (id: string): string | null => taskLandsIn(project, id, () => null)
  const [prompt, setPrompt] = useState(step?.queued?.prompt ?? '')
  const [agent, setAgent] = useState<AiTabType>(agents.includes('claude') ? 'claude' : agents[0] ?? 'claude')
  const [after, setAfter] = useState<string[]>(() => step
    ? (step.after ?? []).map(link => link.taskId).filter(id => choices.some(task => task.id === id))
    : [first ?? choices[choices.length - 1]?.id].filter((id): id is string => !!id))
  const [picked, setPicked] = useState<ReviewSettings | null>(step?.autopilot ? reviewOf(step.autopilot) : null)
  const [saving, setSaving] = useState(false)
  const target = step ? landing(step.id) : after[0] ? landing(after[0]) : null
  const review = picked ?? projectReview(project, agent, agents)
  const valid = prompt.trim() !== '' && (after.length > 0 || landed.length > 0)

  const save = async (): Promise<void> => {
    if (!valid) return
    setSaving(true)
    let result: PlanStepResult
    try {
      result = step
        ? await window.api.planStepEdit(project.id, step.id, { prompt, after: [...landed.map(link => link.taskId), ...after], ...(picked && step.autopilot ? { review: picked } : {}) })
        : await window.api.planStepAdd(project.id, { prompt, after, agent, ...(picked ? { review: picked } : {}) })
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    setSaving(false)
    if (result.ok) onClose()
    else showToast(`Plan: ${result.error}`)
  }

  return (
    <Modal
      title={step ? 'Edit step' : 'New step'}
      onClose={onClose}
      width="w-[520px]"
      footer={
        <>
          <LinkBtn onClick={onClose}>Cancel</LinkBtn>
          <PrimaryButton onClick={() => void save()} disabled={!valid || saving}>{step ? 'Save' : 'Add step'}</PrimaryButton>
        </>
      }
    >
      <label className={labelCls}>
        Prompt
        <textarea
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          rows={6}
          autoFocus
          placeholder="A complete brief: its agent sees none of the other tasks' conversations."
          className="px-2.5 py-2 rounded-md bg-field border border-border text-base text-text leading-[1.5] resize-y min-h-[110px] outline-none focus:border-border-focus focus:shadow-focus placeholder:text-text-subtle"
          data-testid="plan-step-prompt"
        />
      </label>
      <fieldset className={`${labelCls} border-0 p-0 m-0`}>
        <legend className="p-0 mb-1">Starts once these have landed</legend>
        <div className="flex flex-col gap-1 max-h-[160px] overflow-y-auto border border-border rounded-md bg-field px-2.5 py-2" data-testid="plan-step-after">
          {landed.map(link => <span key={link.taskId} className="text-sm text-text-muted">✓ {link.name}, landed</span>)}
          {choices.map(task => {
            const elsewhere = target !== null && landing(task.id) !== target
            return (
            <label key={task.id} className={`flex items-center gap-2 min-w-0 text-sm ${elsewhere ? 'text-text-subtle' : 'text-text cursor-pointer'}`} title={elsewhere ? 'It lands into another branch than this step' : undefined}>
              <input
                type="checkbox"
                disabled={elsewhere}
                checked={after.includes(task.id)}
                onChange={e => setAfter(e.target.checked ? [...after, task.id] : after.filter(id => id !== task.id))}
              />
              <span className="min-w-0 truncate">{task.name}</span>
            </label>
            )
          })}
        </div>
      </fieldset>
      {!step && agents.length > 1 && (
        <label className={labelCls}>
          Agent
          <Select value={agent} onChange={e => setAgent(e.target.value as AiTabType)}>
            {agents.map(a => <option key={a} value={a}>{AI_TAB_META[a].label}</option>)}
          </Select>
        </label>
      )}
      {(!step || step.autopilot) && (
        <div className={labelCls}>
          Reviewed before it lands by
          <ReviewPicker value={review} agents={agents} onChange={setPicked} />
          {review.reviewers.length === 0 && <span>Nobody: it lands as soon as its agent is done.</span>}
        </div>
      )}
      <span className="text-xs text-text-subtle">
        It runs on Autopilot: findings go back to its agent to fix, and once the review is clean it lands. A step that stops holds those after it.
      </span>
    </Modal>
  )
}

/** Over a task Autopilot stopped with review findings: what is left, and another go. */
export function ReviewStoppedBar({ project, task }: { project: Project; task: Task }): React.ReactElement | null {
  const [open, setOpen] = useState(false)
  const autopilot = task.autopilot
  if (!autopilot || !canReviewAgain(autopilot)) return null
  return (
    <div className="shrink-0 border-b-[0.5px] border-border bg-surface px-3 py-2 flex flex-col gap-2 text-sm" data-testid="desk-review-stopped">
      <div className="flex items-center gap-3 min-w-0">
        <span className="shrink-0 size-[7px] rounded-full bg-needs" aria-hidden />
        <span className="flex-1 min-w-0 truncate text-text">
          Findings left after {autopilot.reviews ?? reviewOf(autopilot).rounds} {(autopilot.reviews ?? 0) === 1 ? 'review' : 'reviews'}. Done lands it as it is.
        </span>
        <button type="button" className={linkCls} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide findings' : 'Show findings'}</button>
        <button type="button" className={linkCls} onClick={() => void reviewAgain(project.id, task.id)} data-testid="desk-review-again">Fix and review again</button>
      </div>
      {open && <pre className="m-0 max-h-[240px] overflow-y-auto whitespace-pre-wrap font-sans text-sm text-text-muted">{autopilot.findings}</pre>}
    </div>
  )
}
