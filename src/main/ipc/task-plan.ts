import { REVIEWERS, REVIEW_MAX_ROUNDS, type ReviewSettings } from '../../shared/review'
import { PLAN_AFTER_LIMIT, PLAN_PROMPT_LIMIT, type PlanStepEdit, type PlanStepRequest, type PlanStepResult } from '../../shared/task-plan'
import { AI_TAB_TYPES } from '../../shared/types'
import type { IpcRegistrar } from './registrar'
import { safeId } from './schemas'
import { v } from './validate'

export interface TaskPlanIpcDeps {
  addStep(projectId: string, req: PlanStepRequest): Promise<PlanStepResult>
  editStep(projectId: string, taskId: string, edit: PlanStepEdit): PlanStepResult
  reviewAgain(projectId: string, taskId: string): Promise<{ ok: true } | { ok: false; error: string }>
}

const review = v.object({
  reviewers: v.array(v.literal(...REVIEWERS), { max: REVIEWERS.length }),
  rounds: v.number({ int: true, min: 1, max: REVIEW_MAX_ROUNDS })
}) as (value: unknown, path: string) => ReviewSettings
const after = v.array(safeId, { max: PLAN_AFTER_LIMIT })
const prompt = v.string({ nonEmpty: true, max: PLAN_PROMPT_LIMIT })

const request = v.object({
  prompt,
  after,
  agent: v.optional(v.literal(...AI_TAB_TYPES)),
  review: v.optional(review)
}) as (value: unknown, path: string) => PlanStepRequest

const edit = v.object({
  prompt: v.optional(prompt),
  after: v.optional(after),
  review: v.optional(review)
}) as (value: unknown, path: string) => PlanStepEdit

/** The Plan card (`shared/task-plan.ts`): steps are main's to add and change, and a run out of reviews gets more. */
export function registerTaskPlanHandlers(ipc: IpcRegistrar, deps: TaskPlanIpcDeps): void {
  ipc.handle('plan-step-add', [safeId, request], (_event, projectId, req) => deps.addStep(projectId, req))
  ipc.handle('plan-step-edit', [safeId, safeId, edit], (_event, projectId, taskId, changes) => deps.editStep(projectId, taskId, changes))
  ipc.handle('task-review-again', [safeId, safeId], (_event, projectId, taskId) => deps.reviewAgain(projectId, taskId))
}
