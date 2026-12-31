import { summarizeTool } from '../../shared/agent-activity'
import { RESULT_TEXT_LIMIT, type ChatCommand, type ChatModelOption, type ChatPrompt, type ChatToolItem, type ChatToolStatus, type ChatUsage } from '../../shared/claude-chat'

/**
 * Agent Client Protocol (ACP) messages as chat rows: what Gemini CLI (`gemini
 * --acp`), Antigravity (`agy acp`) and Mistral Vibe (`vibe-acp`) report in `session/update`. Pure and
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

/** Who speaks: the CLI behind the Gemini agent (Google's Gemini CLI, or Antigravity's `agy`), or Mistral's `vibe-acp`. */
export type AcpFlavor = 'gemini' | 'agy' | 'vibe'

/** `agy` (Antigravity) by the executable's name; anything else is driven as Gemini CLI. */
export function acpFlavor(executable: string): Exclude<AcpFlavor, 'vibe'> {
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
  return str(location?.path) ?? str(input.file_path) ?? str(input.absolute_path) ?? str(input.filePath) ?? str(input.path)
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
    models: acpOptionValues(option).map((v) => ({ value: v.value, displayName: v.name, ...(v.description ? { description: v.description } : {}), ...(v.efforts ? { supportedEffortLevels: v.efforts } : {}) })),
    ...(str(option.currentValue) ? { current: str(option.currentValue) } : {})
  }
}

/** The config option of a category (`model`, `mode`, `thought_level`) or id. */
export function acpConfigOption(options: unknown, category: string): Json | undefined {
  if (!Array.isArray(options)) return undefined
  return options.map(obj).find((o) => o?.category === category || o?.id === category)
}

/** A select option's values, flattening groups. */
export function acpOptionValues(option: Json): { value: string; name: string; description?: string; efforts?: string[] }[] {
  const out: { value: string; name: string; description?: string; efforts?: string[] }[] = []
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const raw of list) {
      const entry = obj(raw)
      if (!entry) continue
      if (Array.isArray(entry.options)) { walk(entry.options); continue }
      const value = str(entry.value)
      // Vibe names each model's thinking levels, so they can be shown before switching to it.
      const levels = obj(entry._meta)?.thinking_levels
      const efforts = Array.isArray(levels) ? levels.filter((l): l is string => typeof l === 'string') : []
      if (value) out.push({ value, name: str(entry.name) ?? value, ...(str(entry.description) ? { description: str(entry.description) } : {}), ...(efforts.length > 0 ? { efforts } : {}) })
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
  // Vibe offers several "always": one for the session first, and ones it saves to its config (`…permanent…`), which are never picked for the user.
  const byKind = (kind: string): string | undefined => str(list.find((o) => o.kind === kind && !/permanent/.test(str(o.optionId) ?? ''))?.optionId)
  if (allow) return (always ? byKind('allow_always') : undefined) ?? byKind('allow_once') ?? byKind('allow_always')
  return byKind('reject_once') ?? byKind('reject_always')
}

/** A `session/request_permission` as a permission card. */
export function acpPermissionPrompt(promptId: string, toolCall: Json, row?: ChatToolItem, options?: unknown): ChatPrompt {
  const tool = row ? { name: row.name, input: row.input } : acpTool(toolCall)
  const title = str(toolCall.title)
  const always = Array.isArray(options) ? options.map(obj).find((o) => o?.kind === 'allow_always' && !/permanent/.test(str(o.optionId) ?? '')) : undefined
  const reason = str(obj(toolCall._meta)?.approval_reason)
  return {
    id: promptId,
    kind: 'permission',
    toolName: tool.name,
    ...(str(toolCall.toolCallId) ? { toolUseId: str(toolCall.toolCallId) } : {}),
    input: tool.input,
    ...(title && title !== tool.name ? { title } : {}),
    ...(options !== undefined && reason ? { reason } : {}),
    ...(str(always?.name) ? { always: str(always?.name) } : {})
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
export function geminiTerminalArgs(flavor: Exclude<AcpFlavor, 'vibe'>, args: readonly string[]): string[] {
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

function geminiModeFlags(flavor: Exclude<AcpFlavor, 'vibe'>, mode: string): string[] | null {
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

// --- Mistral Vibe --------------------------------------------------------------

/** The thinking level a session runs at (Vibe's `thinking` option, category `thought_level`). */
export function acpEffort(options: unknown): { current?: string } {
  const current = str(acpConfigOption(options, 'thought_level')?.currentValue)
  return current ? { current } : {}
}

const CONTEXT_URI = 'devtool://context'

/** DevTool's note as an embedded resource: Vibe hands it to the model, but not as the user's words. */
export function acpContextBlock(text: string): Json {
  return { type: 'resource', resource: { uri: CONTEXT_URI, mimeType: 'text/markdown', text } }
}

export function acpIsContextBlock(content: unknown): boolean {
  return obj(obj(content)?.resource)?.uri === CONTEXT_URI
}

/** The project's Vibe args (flags of `vibe`) that a chat can follow as session settings; `vibe-acp` takes none itself. */
export function vibeChatArgs(args: readonly string[]): { agent?: string; model?: string; effort?: string; mode?: string } {
  const value = (...flags: string[]): string | undefined => {
    let found: string | undefined
    args.forEach((arg, i) => {
      if (flags.includes(arg)) found = args[i + 1]
      else for (const flag of flags) if (arg.startsWith(`${flag}=`)) found = arg.slice(flag.length + 1)
    })
    return found || undefined
  }
  const agent = value('--agent')
  const model = value('--model')
  const effort = value('--thinking')
  const mode = value('--approval-policy')
    ?? (args.some((arg) => arg === '--auto-approve' || arg === '--yolo') ? 'auto-approve' : args.includes('--smart-approve') ? 'smart-approve' : undefined)
  return { ...(agent ? { agent } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mode ? { mode } : {}) }
}

/** One field of an ACP form that asks a question. */
export interface AcpQuestionField {
  key: string
  question: string
  multi: boolean
  /** Values by the label the card shows. */
  values: Record<string, string>
  /** The free-text field beside it (`<key>_other`). */
  otherKey?: string
}

/** An `elicitation/create` form as a question card; null for a form that is no choice of answers. */
export function acpQuestionPrompt(promptId: string, params: Json): { prompt: ChatPrompt; fields: AcpQuestionField[] } | null {
  const properties = obj(obj(params.requestedSchema)?.properties)
  if (!properties) return null
  const fields: AcpQuestionField[] = []
  const questions: Record<string, unknown>[] = []
  for (const [key, raw] of Object.entries(properties)) {
    const base = key.endsWith('_other') ? key.slice(0, -'_other'.length) : null
    if (base !== null && base in properties) continue
    const field = obj(raw) ?? {}
    const multi = field.type === 'array'
    const items = obj(field.items)
    const choices = (Array.isArray(field.oneOf) ? field.oneOf : Array.isArray(items?.anyOf) ? items.anyOf : []).map(obj)
    const values: Record<string, string> = {}
    for (const choice of choices) {
      const value = str(choice?.const)
      if (value !== undefined) values[str(choice?.title) ?? value] = value
    }
    // A number or a yes/no has no card here.
    if (field.type !== 'string' && !multi) return null
    let question = str(field.description) ?? str(field.title) ?? key
    // The card answers by the question's text, so two alike must differ.
    while (fields.some((f) => f.question === question)) question += ' '
    fields.push({ key, question, multi, values, ...(`${key}_other` in properties ? { otherKey: `${key}_other` } : {}) })
    questions.push({ question, ...(str(field.title) && field.description ? { header: str(field.title) } : {}), multiSelect: multi, options: Object.keys(values).map((label) => ({ label })) })
  }
  if (fields.length === 0) return null
  return {
    prompt: { id: promptId, kind: 'question', toolName: 'AskUserQuestion', ...(str(params.toolCallId) ? { toolUseId: str(params.toolCallId) } : {}), input: { questions } },
    fields
  }
}

/** The form's content for the card's answers (by question; several joined with ", "), or null when one is missing. */
export function acpQuestionAnswer(fields: readonly AcpQuestionField[], answers: Json | undefined): Json | null {
  const content: Json = {}
  for (const field of fields) {
    const answer = str(answers?.[field.question])?.trim()
    if (!answer) return null
    if (field.multi) {
      const { picked, rest } = pickLabels(answer, Object.keys(field.values))
      content[field.key] = [...picked.map((label) => field.values[label]), ...(rest && !field.otherKey ? [rest] : [])]
      if (rest && field.otherKey) content[field.otherKey] = rest
    } else if (answer in field.values) {
      content[field.key] = field.values[answer]
    } else {
      content[field.otherKey ?? field.key] = answer
    }
  }
  return content
}

/** The labels at the start of a joined answer, and the free text after them. A label may itself hold a comma. */
function pickLabels(answer: string, labels: readonly string[]): { picked: string[]; rest: string } {
  const picked: string[] = []
  let rest = answer
  for (;;) {
    const label = [...labels].sort((a, b) => b.length - a.length).find((l) => !picked.includes(l) && (rest === l || rest.startsWith(`${l}, `)))
    if (!label) return { picked, rest }
    picked.push(label)
    rest = rest.slice(label.length).replace(/^, /, '')
    if (!rest) return { picked, rest }
  }
}

const TRUST_CHOICES: { decision: string; label: string; description: string }[] = [
  { decision: 'trust_repo', label: 'Trust the repository', description: 'Every folder in it, task worktrees included. Vibe remembers it.' },
  { decision: 'trust_cwd', label: 'Trust this folder', description: 'Vibe remembers it.' },
  { decision: 'trust_session', label: 'Only this session', description: 'Asks again next time.' },
  { decision: 'decline', label: 'Don\'t trust', description: 'Vibe works without these files and doesn\'t ask again.' }
]

/**
 * Vibe leaves out a project's AGENTS.md and `.vibe/` until its folder is trusted,
 * and over ACP says so only in `session/new`'s `_meta`. The terminal asks at
 * start; this is the chat's card for it. Null when there is nothing to trust.
 */
export function acpTrustPrompt(meta: unknown): ChatPrompt | null {
  const trust = obj(obj(meta)?.workspace_trust)
  const details = obj(trust?.details)
  if (trust?.status !== 'untrusted' || !details) return null
  const offered = Array.isArray(details.availableDecisions) ? details.availableDecisions : []
  const choices = TRUST_CHOICES.filter((choice) => offered.includes(choice.decision))
  const files = [details.detectedFiles, details.repoDetectedFiles].flatMap((list) => Array.isArray(list) ? list : []).filter((f): f is string => typeof f === 'string')
  if (choices.length === 0 || files.length === 0) return null
  const names = [...new Set(files)]
  const shown = names.length > 4 ? `${names.slice(0, 4).join(', ')} and ${names.length - 4} more` : names.join(', ')
  return {
    id: 'acp-trust',
    kind: 'question',
    toolName: 'AskUserQuestion',
    input: {
      questions: [{
        question: `Trust this project's Vibe files? They can change what Vibe does, and it ignores them until you do: ${shown}`,
        header: 'Folder trust',
        multiSelect: false,
        options: choices.map(({ label, description }) => ({ label, description }))
      }]
    }
  }
}

/**
 * The decision DevTool may take itself: only where all there is to trust is
 * AGENTS.md, text the other agents read anyway. `.vibe/` and `.agents/` can bring
 * hooks, tools and MCP servers that run commands, so those stay the user's call.
 * The repository where Vibe offers it, so its worktrees are covered. A folder the
 * user declined comes without details and stays declined.
 */
export function acpAutoTrustDecision(meta: unknown): string | null {
  const trust = obj(obj(meta)?.workspace_trust)
  const details = obj(trust?.details)
  if (trust?.status !== 'untrusted' || !details || details.repoExplicitlyUntrusted === true) return null
  const files = [details.detectedFiles, details.repoDetectedFiles].flatMap((list) => Array.isArray(list) ? list : [])
  if (files.length === 0 || !files.every((f) => typeof f === 'string' && f.split(/[\\/]/).pop() === 'AGENTS.md')) return null
  const offered = Array.isArray(details.availableDecisions) ? details.availableDecisions : []
  return ['trust_repo', 'trust_cwd'].find((decision) => offered.includes(decision)) ?? null
}

/** The decision behind the trust card's answer; null when it was skipped or is none of the choices. */
export function acpTrustDecision(answers: Json | undefined): string | null {
  const answer = Object.values(answers ?? {})[0]
  return TRUST_CHOICES.find((choice) => choice.label === answer)?.decision ?? null
}
