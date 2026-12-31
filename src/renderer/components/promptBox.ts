/**
 * The empty task's prompt box: pick an agent, type the first prompt, send. These
 * are the parts with rules in them, kept apart from the component so they can be
 * tested without a renderer.
 */

import { chatTabAgent, isChatTabType, NEW_TASK_NAME, PROMPT_BOX_AGENTS } from '../../shared/types'
import type { AiTabType, AppConfig, Project, PromptBoxAgent } from '../../shared/types'
import type { ChatImage } from '../../shared/claude-chat'
import { taskNameFromPrompt } from '../../shared/task-name'
import { featureAvailable } from '../../shared/project-features'
import { codexTerminalArgs } from '../../shared/codex-options'

export { taskNameFromPrompt }

export const PROMPT_BOX_AGENT_LABEL: Record<PromptBoxAgent, string> = {
  'claude-chat': 'Claude',
  claude: 'Claude (terminal)',
  'codex-chat': 'Codex',
  codex: 'Codex (terminal)',
  'pi-chat': 'Pi',
  pi: 'Pi (terminal)',
  'gemini-chat': 'Antigravity',
  gemini: 'Antigravity (terminal)',
  'vibe-chat': 'Vibe',
  vibe: 'Vibe (terminal)'
}

/** What the first spawn or first send of an agent tab carries. */
export interface PendingPrompt {
  text: string
  /** Claude, Antigravity, Vibe and Codex: a permission mode; '' or undefined leaves the agent's own default. */
  mode?: string
  /** Claude chat, and Antigravity, Vibe and Codex in both views. */
  model?: string
  /** Claude chat, and Codex in both views. */
  effort?: string
  /** Codex only: the service tier to start on (its Fast tier). */
  serviceTier?: string
  /** Chat tabs only: images sent along with the text. */
  images?: ChatImage[]
}

/** Only a task still carrying the placeholder name is renamed; a name someone typed stays. */
export function shouldNameTask(currentName: string): boolean {
  const name = currentName.trim()
  return name === '' || name === NEW_TASK_NAME
}

/**
 * The agents this project's prompt box offers: the ones switched on in Settings, in
 * a fixed order. A shell-command project runs one command, not agents, so it gets none.
 * Codex, Pi, Antigravity and Vibe chats don't run over SSH yet (their terminals do).
 */
export function availablePromptAgents(
  config: Pick<AppConfig, 'enableClaude' | 'enableCodex' | 'enablePi' | 'enableGemini' | 'enableVibe'>,
  project: Pick<Project, 'shellCommand' | 'host'> & { ssh?: unknown }
): PromptBoxAgent[] {
  if (project.shellCommand) return []
  return PROMPT_BOX_AGENTS.filter((agent) => {
    if (isChatTabType(agent)) {
      if (!featureAvailable(project, 'chat')) return false
      if (agent !== 'claude-chat' && project.ssh) return false
    }
    const tool = isChatTabType(agent) ? chatTabAgent(agent) : agent
    if (tool === 'claude') return config.enableClaude
    if (tool === 'codex') return config.enableCodex
    if (tool === 'gemini') return config.enableGemini
    if (tool === 'vibe') return config.enableVibe
    return config.enablePi
  })
}

/** The remembered agent when it is still on offer, otherwise the first one that is. */
export function pickPromptAgent(saved: PromptBoxAgent | undefined, available: readonly PromptBoxAgent[]): PromptBoxAgent | null {
  if (saved && available.includes(saved)) return saved
  return available[0] ?? null
}

/** Claude, Antigravity, Vibe and Codex take a permission mode in both views; Pi keeps its own config. */
export function agentTakesMode(agent: PromptBoxAgent): boolean {
  return agent !== 'pi-chat' && agent !== 'pi'
}

/** The model chip: Claude's chat, and Antigravity, Vibe and Codex in both views (their terminals take `--model` / `-m`). */
export function agentTakesModel(agent: PromptBoxAgent): boolean {
  return agent === 'claude-chat' || agent === 'gemini-chat' || agent === 'gemini' || agent === 'vibe-chat' || agent === 'vibe' || agent === 'codex-chat' || agent === 'codex'
}

/** Codex in either view: its own model, effort and Fast chips. */
export function isCodexAgent(agent: PromptBoxAgent | null | undefined): agent is 'codex-chat' | 'codex' {
  return agent === 'codex-chat' || agent === 'codex'
}

const PERMISSION_FLAGS = ['--permission-mode', '--dangerously-skip-permissions']
/** Gemini CLI's and Antigravity's: a project that sets one of these keeps it. */
const GEMINI_MODE_FLAGS = ['--mode', '--approval-mode', '--yolo', '-y', '--dangerously-skip-permissions']
const GEMINI_MODEL_FLAGS = ['--model', '-m']
const VIBE_MODE_FLAGS = ['--approval-policy', '--auto-approve', '--yolo', '--smart-approve']

function hasFlag(args: readonly string[], flags: readonly string[]): boolean {
  return args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))
}

/**
 * Arguments appended to a terminal agent's first spawn so it starts on the prompt.
 * A permission mode is passed only when the project's own args don't already set
 * one. The prompt is one argv element; a leading dash would read as a flag, so it
 * gets a leading space instead. `withPrompt` is false where the prompt can't go
 * through argv safely (Windows `.cmd` shims run under cmd.exe) and is pasted
 * into the TUI instead. Antigravity's goes after `-i` (`--prompt-interactive`).
 * Antigravity's mode goes as `--mode <DevTool's mode>`, which main turns into the
 * flags of the CLI it runs (`geminiTerminalArgs`); its model as `--model`.
 * Vibe's go as `--approval-policy` and `--model`, then the prompt by itself.
 * Codex's picks go as its own flags (`codexTerminalArgs`).
 */
export function initialPromptArgs(
  toolType: AiTabType,
  prompt: PendingPrompt,
  projectArgs: readonly string[],
  withPrompt = true
): string[] {
  const args: string[] = []
  if (toolType === 'claude' && prompt.mode && !hasFlag(projectArgs, PERMISSION_FLAGS)) {
    args.push('--permission-mode', prompt.mode)
  }
  if (toolType === 'gemini') {
    if (prompt.mode && prompt.mode !== 'default' && !hasFlag(projectArgs, GEMINI_MODE_FLAGS)) args.push('--mode', prompt.mode)
    if (prompt.model && !hasFlag(projectArgs, GEMINI_MODEL_FLAGS)) args.push('--model', prompt.model)
  }
  if (toolType === 'vibe') {
    if (prompt.mode && !hasFlag(projectArgs, VIBE_MODE_FLAGS)) args.push('--approval-policy', prompt.mode)
    if (prompt.model && !hasFlag(projectArgs, ['--model'])) args.push('--model', prompt.model)
  }
  if (toolType === 'codex') args.push(...codexTerminalArgs(prompt, projectArgs))
  const text = prompt.text.trim()
  if (!withPrompt || !text) return args
  // Antigravity's agy refuses a bare prompt argument; it and Gemini CLI both take `-i`.
  if (toolType === 'gemini') args.push('-i')
  // One word could be a subcommand of Vibe's (`status`, `update`); with a space ahead it never is.
  args.push(text.startsWith('-') || (toolType === 'vibe' && !/\s/.test(text)) ? ` ${text}` : text)
  return args
}

/**
 * One-shot hand-off from the prompt box to the tab it opens. Kept in memory only:
 * after a restart the tab resumes its session instead of sending the prompt again.
 */
const pendingPrompts = new Map<string, PendingPrompt>()

export function setPendingPrompt(tabId: string, prompt: PendingPrompt): void {
  pendingPrompts.set(tabId, prompt)
}

export function takePendingPrompt(tabId: string): PendingPrompt | undefined {
  const prompt = pendingPrompts.get(tabId)
  pendingPrompts.delete(tabId)
  return prompt
}
