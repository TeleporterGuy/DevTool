import { summarizeTool } from '../../shared/agent-activity'
import { RESULT_TEXT_LIMIT, type ChatCommand, type ChatModelOption, type ChatPrompt, type ChatToolItem, type ChatToolStatus, type ChatUsage } from '../../shared/claude-chat'

/**
 * Agent Client Protocol (ACP) messages as chat rows: what Gemini CLI (`gemini
 * --acp`) and Antigravity (`agy acp`) report in `session/update`. Pure and
 * lenient, like the Codex and Pi translators. Tool calls get Claude Code's
 * names (execute → Bash, edit → Edit…) so the timeline's existing cards draw them.
 */

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function truncate(text: string): string {
  return text.length > RESULT_TEXT_LIMIT ? `${text.slice(0, RESULT_TEXT_LIMIT)}\n… (${text.length - RESULT_TEXT_LIMIT} more characters)` : text
}

/** The CLI flavour behind the Gemini agent: Google's Gemini CLI, or Antigravity's `agy`. */
export type AcpFlavor = 'gemini' | 'agy'

/** `agy` (Antigravity) by the executable's name; anything else is driven as Gemini CLI. */
export function acpFlavor(executable: string): AcpFlavor {
  const base = executable.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(exe|cmd|bat)$/, '') ?? ''
  return base === 'agy' || base === 'antigravity' ? 'agy' : 'gemini'
}

/** The text of an ACP content block (`{type:'text', text}`); other blocks say what they are. */
export function acpContentText(content: unknown): string {
  const block = obj(content)
  if (!block) return ''
  if (block.type === 'text') return str(block.text) ?? ''
  if (block.type === 'resource_link') return `[${str(block.name) ?? str(block.uri) ?? 'file'}]`
  if (block.type === 'resource') return str(obj(block.resource)?.text) ?? ''
  return ''
}

/** A tool call's output: its `content` items' text, and diffs as what they wrote. */
export function acpToolResult(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    const item = obj(raw)
    if (item?.type === 'content') {
      const text = acpContentText(item.content)
      if (text) parts.push(text)
    } else if (item?.type === 'diff') {
      const path = str(item.path)
      if (path) parts.push(`Edited ${path}`)
    }
  }
  return parts.join('\n')
}

function firstDiff(content: unknown): Json | undefined {
  return Array.isArray(content) ? content.map(obj).find((item) => item?.type === 'diff') : undefined
}

function firstPath(locations: unknown, input: Json): string | undefined {
  const location = Array.isArray(locations) ? obj(locations[0]) : undefined
  return str(location?.path) ?? str(input.file_path) ?? str(input.absolute_path) ?? str(input.path)
}

/** An ACP tool call (`kind`, `title`, `rawInput`, `locations`, `content`) as the Claude tool the timeline knows. */
export function acpTool(call: Json): { name: string; input: Record<string, unknown> } {
  const kind = str(call.kind)
  const title = str(call.title) ?? 'tool'
  const input = obj(call.rawInput) ?? {}
  const path = firstPath(call.locations, input)
  switch (kind) {
    case 'execute':
      return { name: 'Bash', input: { command: str(input.command) ?? title, ...(str(input.description) ? { description: str(input.description) } : {}) } }
    case 'read':
      if (path) return { name: 'Read', input: { file_path: path } }
      break
    case 'edit':
    case 'delete':
    case 'move': {
      const diff = firstDiff(call.content)
      const file = str(diff?.path) ?? path
      if (!file) break
      if (diff && (diff.oldText === null || diff.oldText === undefined)) return { name: 'Write', input: { file_path: file, content: str(diff.newText) ?? '' } }
      if (diff) return { name: 'Edit', input: { file_path: file, old_string: str(diff.oldText) ?? '', new_string: str(diff.newText) ?? '' } }
      return { name: 'Edit', input: { file_path: file, old_string: str(input.old_string) ?? '', new_string: str(input.new_string) ?? '' } }
    }
    case 'search':
      return { name: 'Grep', input: { pattern: str(input.pattern) ?? str(input.query) ?? title, ...(path ? { path } : {}) } }
    case 'fetch': {
      const url = str(input.url) ?? str(input.prompt)
      if (url) return { name: 'WebFetch', input: { url } }
      return { name: 'WebSearch', input: { query: str(input.query) ?? title } }
    }
    default:
  }
  return { name: title, input }
}

export function acpToolStatus(status: unknown, fallback: ChatToolStatus): ChatToolStatus {
  switch (status) {
    case 'pending': return 'pending'
    case 'in_progress': return 'running'
    case 'completed': return 'done'
    case 'failed': return 'error'
    default: return fallback
  }
}

/** A tool call row; an update merges onto the call it updates (`prev`). */
export function acpToolRow(call: Json, prev?: { call: Json; row: ChatToolItem }): { call: Json; row: ChatToolItem } {
  const merged: Json = { ...(prev?.call ?? {}) }
  for (const [key, value] of Object.entries(call)) if (value !== undefined && value !== null) merged[key] = value
  const tool = acpTool(merged)
  const result = acpToolResult(merged.content) || (typeof merged.rawOutput === 'string' ? merged.rawOutput : '')
  const row: ChatToolItem = {
    kind: 'tool',
    id: str(merged.toolCallId) ?? prev?.row.id ?? 'tool',
    name: tool.name,
    label: summarizeTool(tool.name, tool.input),
    input: tool.input,
    status: acpToolStatus(merged.status, prev?.row.status ?? 'running'),
    ...(result ? { result: truncate(result) } : {})
  }
  return { call: merged, row }
}

/** A plan (`{entries:[{content, status}]}`) as a todo list for the TodoWrite card. */
export function acpPlanInput(entries: unknown): Record<string, unknown> {
  const todos = (Array.isArray(entries) ? entries : []).map(obj).filter((e): e is Json => !!e).map((entry) => ({
    content: str(entry.content) ?? '',
    activeForm: str(entry.content) ?? '',
    status: entry.status === 'completed' ? 'completed' : entry.status === 'in_progress' ? 'in_progress' : 'pending'
  }))
  return { todos }
}

/** Models from `session/new`'s `models` (`availableModels`) or a `model` config option. */
export function acpModels(result: Json | undefined): { models: ChatModelOption[]; current?: string } {
  const models = obj(result?.models)
  if (models && Array.isArray(models.availableModels)) {
    return {
      models: models.availableModels.map(obj).filter((m): m is Json => !!m && !!str(m.modelId)).map((m) => ({
        value: str(m.modelId) ?? '',
        displayName: str(m.name) ?? str(m.modelId) ?? '',
        ...(str(m.description) ? { description: str(m.description) } : {})
      })),
      ...(str(models.currentModelId) ? { current: str(models.currentModelId) } : {})
    }
  }
  const option = acpConfigOption(result?.configOptions, 'model')
  if (!option) return { models: [] }
  return {
    models: acpOptionValues(option).map((v) => ({ value: v.value, displayName: v.name, ...(v.description ? { description: v.description } : {}) })),
    ...(str(option.currentValue) ? { current: str(option.currentValue) } : {})
  }
}

/** The config option of a category (`model`, `mode`, `thought_level`) or id. */
export function acpConfigOption(options: unknown, category: string): Json | undefined {
  if (!Array.isArray(options)) return undefined
  return options.map(obj).find((o) => o?.category === category || o?.id === category)
}

/** A select option's values, flattening groups. */
export function acpOptionValues(option: Json): { value: string; name: string; description?: string }[] {
  const out: { value: string; name: string; description?: string }[] = []
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const raw of list) {
      const entry = obj(raw)
      if (!entry) continue
      if (Array.isArray(entry.options)) { walk(entry.options); continue }
      const value = str(entry.value)
      if (value) out.push({ value, name: str(entry.name) ?? value, ...(str(entry.description) ? { description: str(entry.description) } : {}) })
    }
  }
  walk(option.options)
  return out
}

/** The mode ids the agent offers (`modes.availableModes`). */
export function acpModeIds(result: Json | undefined): string[] {
  const modes = obj(result?.modes)
  if (modes && Array.isArray(modes.availableModes)) return modes.availableModes.map((m) => str(obj(m)?.id)).filter((id): id is string => !!id)
  const option = acpConfigOption(result?.configOptions, 'mode')
  return option ? acpOptionValues(option).map((v) => v.value) : []
}

export function acpCommands(commands: unknown): ChatCommand[] {
  if (!Array.isArray(commands)) return []
  return commands.flatMap((raw) => {
    const command = obj(raw)
    const name = str(command?.name)
    if (!name) return []
    const hint = str(obj(command?.input)?.hint)
    return [{ name, description: str(command?.description) ?? '', ...(hint ? { argumentHint: hint } : {}) }]
  })
}

/** `usage_update` (`used`/`size` tokens, optional `cost`). */
export function acpUsage(update: Json): ChatUsage {
  const cost = obj(update.cost)
  return {
    ...(typeof update.used === 'number' ? { contextTokens: update.used } : {}),
    ...(typeof update.size === 'number' && update.size > 0 ? { contextMax: update.size } : {}),
    ...(typeof cost?.amount === 'number' && cost.amount > 0 && (str(cost.currency) ?? 'USD') === 'USD' ? { costUsd: cost.amount } : {})
  }
}

/**
 * Whether a mode lets a permission request through without asking, as DevTool
 * applies it (Antigravity rejects its own `yolo`/`auto_edit` over ACP, so the
 * client answers for it, as t3code does): YOLO allows everything, Auto edit
 * allows file edits.
 */
export function acpAutoAllows(mode: string, kind: string | undefined): boolean {
  if (mode === 'yolo') return true
  if (mode === 'autoEdit') return kind === 'edit' || kind === 'delete' || kind === 'move'
  return false
}

/**
 * The agent's mode ids for each DevTool mode, most likely first: Gemini CLI says
 * `autoEdit`/`yolo`, Antigravity `accept-edits` and `auto`. Antigravity has no YOLO over
 * ACP: it stays in `default` and DevTool allows every request itself.
 */
const AGENT_MODE_IDS: Record<string, string[]> = {
  default: ['default'],
  autoEdit: ['autoEdit', 'accept-edits', 'auto_edit'],
  auto: ['auto'],
  yolo: ['yolo'],
  plan: ['plan']
}

/** The agent's mode for a DevTool mode, when it offers one. */
export function acpAgentMode(mode: string, available: string[]): string | undefined {
  const wanted = AGENT_MODE_IDS[mode] ?? [mode]
  // A mode the agent lacks falls back to its ask-first `default`, never leaving a laxer one in place.
  return wanted.find((id) => available.includes(id)) ?? (available.includes('default') ? 'default' : undefined)
}

/**
 * The DevTool mode a session really runs in once the agent took `modeId` (undefined:
 * it took none). YOLO and Auto edit hold whatever the agent sits in, since DevTool
 * answers those permission requests itself; any other mode the agent lacks (Auto on
 * Gemini CLI) is Ask, so it is never reported, or delegated, as looser than it is.
 */
export function acpEffectiveMode(mode: string, modeId: string | undefined): string {
  if (mode === 'yolo' || mode === 'autoEdit') return mode
  return modeId && acpDevtoolMode(modeId) === mode ? mode : 'default'
}

/** DevTool's mode for an agent's mode id, or undefined for one DevTool has no name for. */
export function acpDevtoolMode(modeId: string | undefined): string | undefined {
  if (!modeId) return undefined
  return Object.entries(AGENT_MODE_IDS).find(([, ids]) => ids.includes(modeId))?.[0]
}

/** The option a decision picks: allow (always or once) or reject, by the options' kinds. */
export function acpPickOption(options: unknown, allow: boolean, always: boolean): string | undefined {
  const list = (Array.isArray(options) ? options : []).map(obj).filter((o): o is Json => !!o && !!str(o.optionId))
  const byKind = (kind: string): string | undefined => str(list.find((o) => o.kind === kind)?.optionId)
  if (allow) return (always ? byKind('allow_always') : undefined) ?? byKind('allow_once') ?? byKind('allow_always')
  return byKind('reject_once') ?? byKind('reject_always')
}

/** A `session/request_permission` as a permission card. */
export function acpPermissionPrompt(promptId: string, toolCall: Json, row?: ChatToolItem): ChatPrompt {
  const tool = row ? { name: row.name, input: row.input } : acpTool(toolCall)
  const title = str(toolCall.title)
  return {
    id: promptId,
    kind: 'permission',
    toolName: tool.name,
    ...(str(toolCall.toolCallId) ? { toolUseId: str(toolCall.toolCallId) } : {}),
    input: tool.input,
    ...(title && title !== tool.name ? { title } : {})
  }
}

/**
 * A Gemini terminal's args with DevTool's `--mode <mode>` (what the prompt boxes
 * pass, `initialPromptArgs`) turned into the flags of the CLI that runs:
 * Antigravity's `--mode accept-edits|auto|plan` and `--dangerously-skip-permissions`,
 * Gemini CLI's `--approval-mode auto_edit|plan|yolo`. Ask (`default`), and a mode
 * the CLI lacks (Auto on Gemini CLI), leave it on its own ask-first default. A
 * `--mode` value DevTool has no name for (the project's own args) stays as written.
 */
export function geminiTerminalArgs(flavor: AcpFlavor, args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const value = arg === '--mode' ? args[i + 1] : undefined
    const flags = value !== undefined ? geminiModeFlags(flavor, value) : null
    if (!flags) { out.push(arg); continue }
    out.push(...flags)
    i++
  }
  return out
}

function geminiModeFlags(flavor: AcpFlavor, mode: string): string[] | null {
  if (!(mode in AGENT_MODE_IDS)) return null
  if (flavor === 'agy') {
    switch (mode) {
      case 'autoEdit': return ['--mode', 'accept-edits']
      case 'auto': return ['--mode', 'auto']
      case 'plan': return ['--mode', 'plan']
      case 'yolo': return ['--dangerously-skip-permissions']
      default: return []
    }
  }
  switch (mode) {
    case 'autoEdit': return ['--approval-mode', 'auto_edit']
    case 'plan': return ['--approval-mode', 'plan']
    case 'yolo': return ['--approval-mode', 'yolo']
    default: return []
  }
}
