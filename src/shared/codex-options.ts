import { codexModePolicy, codexModeReviewer, isCodexChatMode, type ChatModelOption, type ChatServiceTier, type ChatSessionInfo } from './claude-chat'
import type { AppConfig } from './types'

/**
 * Codex's model options outside its own picker: which model a blank pick means,
 * the efforts and Fast tier it offers, and how a terminal Codex is told about
 * them. Pure, so the prompt boxes, the chat composer, main and the phone bridge
 * read them alike.
 */

/** Codex's standard speed, sent to turn Fast off (Codex's own name for it). */
export const CODEX_STANDARD_TIER = 'default'

/** The model a blank pick runs: the one Codex marks default, else its first. */
export function codexDefaultModelOption(models: readonly ChatModelOption[]): ChatModelOption | undefined {
  return models.find((m) => m.isDefault) ?? models[0]
}

/** The model a pick means: the picked one, or the default for ''. */
export function codexModelOption(models: readonly ChatModelOption[], picked: string | undefined): ChatModelOption | undefined {
  if (!picked) return codexDefaultModelOption(models)
  return models.find((m) => m.value === picked)
}

/** A model's Fast tier: the one Codex names Fast, else `priority` or `fast` by id. */
export function codexFastTier(model: ChatModelOption | undefined): ChatServiceTier | undefined {
  const tiers = model?.serviceTiers ?? []
  return tiers.find((t) => /^fast$/i.test(t.name.trim()))
    ?? tiers.find((t) => t.id === 'priority' || t.id === 'fast')
}

/** The effort levels a pick offers; empty when the model lists none. */
export function codexEffortLevels(models: readonly ChatModelOption[], picked: string | undefined): string[] {
  return codexModelOption(models, picked)?.supportedEffortLevels ?? []
}

/** A remembered effort the model takes, else '' (its default). */
export function codexEffortFor(models: readonly ChatModelOption[], picked: string | undefined, effort: string | undefined): string {
  if (!effort) return ''
  const levels = codexEffortLevels(models, picked)
  return levels.length === 0 || levels.includes(effort) ? effort : ''
}

/** The tier a new task asks for: the model's Fast tier when Fast is on and it has one, else none (Codex's config). */
export function codexStartTier(models: readonly ChatModelOption[], picked: string | undefined, fast: boolean | undefined): string | undefined {
  return fast ? codexFastTier(codexModelOption(models, picked))?.id : undefined
}

/**
 * A running chat's Fast switch: offered when the model it runs has a Fast tier,
 * on when the chat asks for that tier.
 */
export function codexChatFast(info: Pick<ChatSessionInfo, 'model' | 'modelPicked' | 'applied' | 'serviceTier'>, models: readonly ChatModelOption[]): { tier: ChatServiceTier; on: boolean } | null {
  const running = info.modelPicked && info.model ? info.model : info.applied?.model ?? info.model
  const model = running ? models.find((m) => m.value === running) : codexDefaultModelOption(models)
  const tier = codexFastTier(model)
  return tier ? { tier, on: info.serviceTier === tier.id } : null
}

/** The tier a Fast switch sends. */
export function codexTierFor(fast: boolean, tier: ChatServiceTier): string {
  return fast ? tier.id : CODEX_STANDARD_TIER
}

/** A prompt box's Codex model, effort and Fast ('' is Codex's default). */
export interface CodexPickState {
  model: string
  effort: string
  fast: boolean
}

type RememberedCodex = Pick<AppConfig, 'promptBoxCodexModel' | 'promptBoxCodexEffort' | 'promptBoxCodexFast'>

/** Codex's model, effort and Fast as the prompt boxes last started it. */
export function rememberedCodexPicks(config: Partial<RememberedCodex> | null | undefined): CodexPickState {
  return { model: config?.promptBoxCodexModel ?? '', effort: config?.promptBoxCodexEffort ?? '', fast: config?.promptBoxCodexFast ?? false }
}

export function rememberCodexPatch(picks: CodexPickState): RememberedCodex {
  return { promptBoxCodexModel: picks.model, promptBoxCodexEffort: picks.effort, promptBoxCodexFast: picks.fast }
}

/** The picks as they apply: a model the list no longer has, or an effort the model doesn't take, falls back to the default. */
export function resolveCodexPicks(models: readonly ChatModelOption[], picks: CodexPickState): CodexPickState {
  const model = picks.model && models.length > 0 && !models.some((m) => m.value === picks.model) ? '' : picks.model
  return { model, effort: codexEffortFor(models, model, picks.effort), fast: picks.fast }
}

/** What a new Codex task starts on from the picks (a PendingPrompt's model, effort and serviceTier). */
export function codexStartPrompt(models: readonly ChatModelOption[], picks: CodexPickState): { model?: string; effort?: string; serviceTier?: string } {
  const serviceTier = codexStartTier(models, picks.model, picks.fast)
  return {
    ...(picks.model ? { model: picks.model } : {}),
    ...(picks.effort ? { effort: picks.effort } : {}),
    ...(serviceTier ? { serviceTier } : {})
  }
}

/** What a terminal Codex's first spawn takes from the prompt box's picks. */
export interface CodexTerminalPicks {
  mode?: string
  model?: string
  effort?: string
  serviceTier?: string
}

const CODEX_MODE_FLAGS = ['-s', '--sandbox', '-a', '--ask-for-approval', '--dangerously-bypass-approvals-and-sandbox', '--full-auto', '--yolo']
const CODEX_MODEL_FLAGS = ['-m', '--model']

function hasFlag(args: readonly string[], flags: readonly string[]): boolean {
  return args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))
}

/** A `-c key=…` the project's own args already set. */
function hasConfig(args: readonly string[], key: string): boolean {
  return args.some((arg, i) => {
    const value = arg === '-c' || arg === '--config' ? args[i + 1] : arg.startsWith('--config=') ? arg.slice('--config='.length) : undefined
    return value !== undefined && value.trim().startsWith(`${key}=`)
  })
}

/**
 * The flags a terminal Codex starts with for the picks: the mode as its sandbox
 * and approval flags (Full access as the bypass flag), the model as `-m`, the
 * effort and tier as `-c` config overrides. What the project's own args already
 * set stays theirs.
 */
export function codexTerminalArgs(picks: CodexTerminalPicks, projectArgs: readonly string[]): string[] {
  const args: string[] = []
  if (picks.mode && isCodexChatMode(picks.mode) && !hasFlag(projectArgs, CODEX_MODE_FLAGS)) {
    if (picks.mode === 'full-access') args.push('--dangerously-bypass-approvals-and-sandbox')
    else {
      const policy = codexModePolicy(picks.mode)
      args.push('-s', policy.sandbox, '-a', policy.approvalPolicy)
      const reviewer = codexModeReviewer(picks.mode)
      if (reviewer && !hasConfig(projectArgs, 'approvals_reviewer')) args.push('-c', `approvals_reviewer="${reviewer}"`)
    }
  }
  if (picks.model && !hasFlag(projectArgs, CODEX_MODEL_FLAGS)) args.push('-m', picks.model)
  if (picks.effort && !hasConfig(projectArgs, 'model_reasoning_effort')) args.push('-c', `model_reasoning_effort=${picks.effort}`)
  if (picks.serviceTier && !hasConfig(projectArgs, 'service_tier')) args.push('-c', `service_tier=${picks.serviceTier}`)
  return args
}
