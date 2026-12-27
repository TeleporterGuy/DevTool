import { PROMPT_BOX_AGENTS, agentOfTab, type AiTabType } from '../../shared/types'
import type { IpcRegistrar } from './registrar'
import type { TaskTitlesResult } from '../../shared/task-name'
import { v } from './validate'
import { safeId } from './schemas'

export interface TaskNameIpcDeps {
  /** A short title for a task's first prompt, or null (see `task-namer.ts`). */
  suggest: (prompt: string, agent: AiTabType | null) => Promise<string | null>
  /** Titles to pick from for a task, from its conversation so far (see `task-titles.ts`). */
  titles: (projectId: string, taskId: string) => Promise<TaskTitlesResult>
}

/** A window names a task it started from a prompt; the rename itself stays the window's. */
export function registerTaskNameHandlers(ipc: IpcRegistrar, deps: TaskNameIpcDeps): void {
  ipc.handle('task-name-suggest', [v.string({ nonEmpty: true, max: 100_000 }), v.literal(...PROMPT_BOX_AGENTS)], (_event, prompt, agent) => deps.suggest(prompt, agentOfTab(agent)))
  ipc.handle('task-title-choices', [safeId, safeId], (_event, projectId, taskId) => deps.titles(projectId, taskId))
}
