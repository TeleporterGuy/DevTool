import { useCallback } from 'react'
import { NEW_TASK_NAME, isChatTabType, type Task, type TaskQueuedStart } from '../../shared/types'
import { useApp } from '../context/AppContext'
import { terminalTaskName, type NewTaskSubmission } from '../components/newTask'
import { setPendingCommand } from '../components/terminalStartup'
import { createTab } from '../components/newTaskTabs'
import { agentTakesMode, isCodexAgent, setPendingPrompt, taskNameFromPrompt } from '../components/promptBox'
import { modeFamily, rememberCodexPatch, rememberModePatch } from '../components/promptChips'
import { newLoop } from '../../shared/loop'
import { autopilotReview, normalizeReview } from '../../shared/review'

/**
 * File what a composer asked for (the New task dialog, the desk's compose box,
 * the ⌘K bar). A task that starts an agent is born with the agent's tab already
 * in it; the tab picks the prompt up on its first spawn. The new task is selected.
 */
export function useFileNewTask(): (submission: NewTaskSubmission) => Task {
  const { addTask, addTaskInDirectory, titleTaskFromPrompt, updateConfig } = useApp()
  return useCallback(({ target, streamId, start, terminal, autopilot, preserveModePreference, queue, ownWorktree, inStreamFolder }: NewTaskSubmission) => {
    const rememberMode = start && agentTakesMode(start.agent) && !preserveModePreference && !(autopilot && isCodexAgent(start.agent))
      ? rememberModePatch(modeFamily(start.agent) ?? 'claude', start.prompt.mode ?? '')
      : {}
    if (queue && start && target.kind === 'project' && isChatTabType(start.agent)) {
      // No pending prompt: main sends it once the folder is free. Autopilot and
      // pictures don't wait in the queue.
      const tab = createTab(start.agent)
      const name = taskNameFromPrompt(start.prompt.text)
      const queued: TaskQueuedStart = {
        prompt: start.prompt.text,
        ...((start.agent === 'claude-chat' || start.agent === 'codex-chat') && start.prompt.mode ? { mode: start.prompt.mode } : {}),
        at: Date.now()
      }
      // Main starts a queued Codex chat on the remembered picks: remember these.
      if (isCodexAgent(start.agent)) {
        updateConfig({
          ...rememberMode,
          ...rememberCodexPatch({ model: start.prompt.model ?? '', effort: start.prompt.effort ?? '', fast: !!start.prompt.serviceTier })
        })
      }
      const task = addTask(target.projectId, name, [tab], streamId, { queued, ...(inStreamFolder ? { sharesStreamWorktree: true } : {}) })
      titleTaskFromPrompt(task.id, name, start.prompt.text, start.agent)
      return task
    }
    let tabs: ReturnType<typeof createTab>[] = []
    let name = NEW_TASK_NAME
    if (terminal) {
      const tab = createTab('terminal')
      if (terminal.command) setPendingCommand(tab.id, terminal.command)
      tabs = [tab]
      name = terminalTaskName(terminal.command)
    } else if (start && autopilot?.loop && target.kind === 'project' && isChatTabType(start.agent)) {
      // A loop's worker waits for the rubric: main sends its first prompt then (`main/autopilot-loop.ts`).
      const tab = createTab(start.agent)
      const name = taskNameFromPrompt(start.prompt.text)
      const task = addTask(target.projectId, name, [tab], streamId, {
        autopilot: { phase: 'judging', loop: newLoop(autopilot.loop, start.prompt.text, start.prompt.mode) },
        ...(ownWorktree ? { ownWorktree: true } : {})
      })
      titleTaskFromPrompt(task.id, name, start.prompt.text, start.agent)
      return task
    } else if (start) {
      const tab = createTab(start.agent)
      setPendingPrompt(tab.id, start.prompt)
      updateConfig({
        promptBoxAgent: start.agent,
        ...rememberMode,
        // Codex's model, effort and Fast: what the desk's box and the next form start on.
        ...(isCodexAgent(start.agent) ? rememberCodexPatch({ model: start.prompt.model ?? '', effort: start.prompt.effort ?? '', fast: !!start.prompt.serviceTier }) : {})
      })
      tabs = [tab]
      name = taskNameFromPrompt(start.prompt.text)
    }
    const task = target.kind === 'dir'
      ? addTaskInDirectory(target.directory, name, tabs)
      : addTask(target.projectId, name, tabs, streamId, {
        ...(autopilot && start && isChatTabType(start.agent) ? { autopilot: { phase: 'working', ...(autopilot.review ? autopilotReview(autopilot.reviewWith ?? normalizeReview({ reviewers: ['codex'] })) : {}) } } : {}),
        ...(ownWorktree ? { ownWorktree: true } : {}),
        ...(inStreamFolder && !ownWorktree ? { sharesStreamWorktree: true } : {})
      })
    if (start) titleTaskFromPrompt(task.id, name, start.prompt.text, start.agent)
    return task
  }, [addTask, addTaskInDirectory, titleTaskFromPrompt, updateConfig])
}
