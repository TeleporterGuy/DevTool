import type { ProjectPrs } from '../../shared/stream-pr'
import type { IpcRegistrar } from './registrar'
import { safeId } from './schemas'
import { v } from './validate'

export interface StreamPrsIpcDeps {
  /** The project's streams' PRs as last checked; looks again in the background when that was a while ago. */
  get(projectId: string): ProjectPrs
  /** Asks GitHub now. */
  refresh(projectId: string): Promise<ProjectPrs>
  /** Compares one listed PR's CI failures with its base commit's. */
  compare(projectId: string, key: string): Promise<ProjectPrs>
}

/** `owner/name#number`. */
const prKey = v.string({ max: 300, pattern: /^[\w.-]+\/[\w.-]+#\d+$/, patternName: 'a pull request' })

/** Streams' pull requests and their CI (`stream-prs.ts`). Changes reach the windows as `stream-prs-changed`. */
export function registerStreamPrsHandlers(ipc: IpcRegistrar, deps: StreamPrsIpcDeps): void {
  ipc.handle('stream-prs-get', [safeId], (_event, projectId) => deps.get(projectId))
  ipc.handle('stream-prs-refresh', [safeId], (_event, projectId) => deps.refresh(projectId))
  ipc.handle('stream-prs-compare', [safeId, prKey], (_event, projectId, key) => deps.compare(projectId, key))
}
