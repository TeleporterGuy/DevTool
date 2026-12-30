/**
 * The message DevTool sends an agent when tasks it started finish
 * (`main/delegation-delivery.ts`), and how a chat recognises it again to draw
 * it as an event row rather than as something you typed.
 *
 * The message goes in as a user turn, so the chat sees it as one: in the live
 * send, and again in each agent's transcript. It is wrapped whole in
 * {@link TASKS_FINISHED_TAG}, which names no tag the agents or a person use,
 * and only a message that is that wrapper end to end, with every task line
 * in the form DevTool writes, counts. A message that merely starts with the
 * same words, or quotes the tag, stays yours.
 */

export const TASKS_FINISHED_TAG = 'devtool-tasks-finished'

const OPEN = `<${TASKS_FINISHED_TAG}>`
const CLOSE = `</${TASKS_FINISHED_TAG}>`

/** A task the message names: its state as the MCP tools report it (`needs_you`, `done`…). */
export interface FinishedTask {
  taskId: string
  name: string
  state: string
  detail?: string
}

/** `- "<name>" (taskId <id>): <state>. <detail>.` */
const TASK_LINE_RE = /^- "(.*)" \(taskId ([^\s)]+)\): ([a-z_]+)(?:\. (.*))?\.$/

/** `body` wrapped as the message DevTool sends. */
export function wrapTasksFinished(body: string): string {
  return `${OPEN}\n${body}\n${CLOSE}`
}

/** The tag taken out of text that goes inside the wrapper (a name, a reply), so it can't close it early. */
export function withoutTasksFinishedTag(text: string): string {
  return text.replace(new RegExp(`</?${TASKS_FINISHED_TAG}>`, 'g'), '')
}

/** The tasks a delivery message names, or null for any other text. */
export function parseTasksFinished(text: string): FinishedTask[] | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith(OPEN) || !trimmed.endsWith(CLOSE)) return null
  const body = trimmed.slice(OPEN.length, trimmed.length - CLOSE.length)
  if (body.includes(OPEN) || body.includes(CLOSE)) return null
  const tasks: FinishedTask[] = []
  for (const line of body.split('\n')) {
    if (!line.startsWith('- ')) continue
    const match = TASK_LINE_RE.exec(line)
    if (!match) return null
    tasks.push({ name: match[1], taskId: match[2], state: match[3], ...(match[4] ? { detail: match[4] } : {}) })
  }
  return tasks.length > 0 ? tasks : null
}

const STATE_LABELS: Record<string, string> = {
  done: 'done',
  needs_you: 'needs you',
  idle: 'idle',
  exited: 'agent exited',
  removed: 'removed',
  working: 'working',
  queued: 'queued',
  starting: 'starting',
  draft: 'draft'
}

/** "needs you" for `needs_you`. */
export function taskStateLabel(state: string): string {
  return STATE_LABELS[state] ?? state.replace(/_/g, ' ')
}

/** The row's line for one task, as plain text: "Step E · needs you · No files changed". */
export function finishedTaskLine(task: FinishedTask): string {
  return [task.name, taskStateLabel(task.state), task.detail].filter(Boolean).join(' · ')
}
