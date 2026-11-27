import type { IpcRegistrar } from './registrar'
import { nonEmptyStr, safeId } from './schemas'

export type TaskDraftStartResult = { ok: true } | { ok: false; error: string }

export interface TaskDraftIpcDeps {
  startDraftTask(projectId: string, taskId: string, prompt: string): Promise<TaskDraftStartResult>
}

/** Start a draft task (`Task.draft`) with its prompt as the user left it. */
export function registerTaskDraftHandlers(ipc: IpcRegistrar, deps: TaskDraftIpcDeps): void {
  ipc.handle('task-draft-start', [safeId, safeId, nonEmptyStr], (_event, projectId, taskId, prompt) =>
    deps.startDraftTask(projectId, taskId, prompt))
}
