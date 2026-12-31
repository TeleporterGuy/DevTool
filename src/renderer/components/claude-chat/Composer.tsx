import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { artifactPrompt, updateSelections, useArtifactSelections } from '../artifactSelections'
import { ArrowUp, ListPlus, Navigation, Sparkles, Square, SquareTerminal } from 'lucide-react'
import {
  CHAT_EFFORT_LEVELS,
  chatAgentFeatures,
  chatPromptKeywords,
  CODEX_CHAT_MODES,
  DEFAULT_CODEX_MODE,
  DEFAULT_GEMINI_MODE,
  VIBE_CHAT_MODES,
  LOGOUT_COMMAND,
  PI_THINKING_LEVELS,
  PERMISSIONS_COMMAND,
  TERMINAL_ONLY_COMMANDS,
  isPluginsCommand,
  findModelOption,
  parseLoginCommand,
  parseSideQuestion,
  type ChatAgent,
  type ChatCommand,
  type ChatImage,
  type ChatLoginMethod,
  type ChatModelOption,
  type ChatSessionInfo,
  type ChatUsage
} from '../../../shared/claude-chat'
import ChipMenu from './ChipMenu'
import { CodexFastChip } from './FastChip'
import UsageMeter from './UsageMeter'
import { menuCls } from '../ui'
import { onAgentInsert } from '../../agentLink/linkToAgent'
import { AttachmentStrip, toChatImages, useImageAttachments } from './imageAttachments'
import type { ChatSendMode } from '../../../shared/chat-send-queue'
import { desktopPlatform } from '../../hostPlatform'

interface Props {
  /** The agent the tab runs; Claude when absent. Claude's own commands and modes are Claude's only. */
  agent?: ChatAgent
  busy: boolean
  disabled?: boolean
  /** Why it is disabled, in the box's place ("Moving to Lab. Prompts wait until it is there."). */
  disabledReason?: string
  info: ChatSessionInfo
  usage?: ChatUsage
  models: ChatModelOption[]
  commands: ChatCommand[]
  /** Loaded on the first `@`; the project's files as git lists them. */
  loadFiles: () => Promise<string[]>
  /** `mode`: what a message sent mid-turn does (queue it, or steer the running turn). */
  onSend: (text: string, images: ChatImage[], mode: ChatSendMode) => void
  /** `/btw <question>`: answered beside the conversation, not sent into it. */
  onSideQuestion: (question: string) => void
  /** `!command`: run in the project's shell; Claude gets it with the next message. */
  onBash: (command: string) => void
  /** `/permissions`: DevTool's own rules editor (the CLI's is terminal-only). */
  onPermissions: () => void
  /** `/plugins` (or `/plugin`): DevTool's own plugin manager. */
  onPlugins: () => void
  /** `/login [console|sso]`: sign in through `claude auth login`. */
  onLogin: (method: ChatLoginMethod) => void
  /** `/logout`: sign out through `claude auth logout`. */
  onLogout: () => void
  /** Codex: `/skills` and `/import` open DevTool's dialogs (the other Codex commands are sent as text). */
  onCodexDialog?: (dialog: 'skills' | 'import') => void
  onStop: () => void
  onSetModel: (model: string | undefined) => void
  onSetMode: (mode: string) => void
  onSetEffort: (effort: string | undefined) => void
  onOpenInTerminal: () => void
  /** Focus the textarea when this flips true (tab shown). */
  focusSignal: boolean
  /** Told when an unsent message (text or pictures) appears or goes. */
  onDraftChange?: (hasDraft: boolean) => void
  /** Receive agent links (Ctrl+L from an editor/notebook) addressed to this tab. */
  tabId?: string
}

/** Shift+Tab's cycle: Claude skips Bypass, like the CLI; Codex walks its presets. */
const MODE_CYCLE: Record<ChatAgent, string[]> = {
  claude: ['default', 'acceptEdits', 'plan', 'auto'],
  codex: CODEX_CHAT_MODES.map((m) => m.value),
  pi: [],
  gemini: ['default', 'autoEdit', 'auto', 'plan', 'yolo'],
  vibe: VIBE_CHAT_MODES.map((m) => m.value)
}
const DEFAULT_MODE: Record<ChatAgent, string> = { claude: 'default', codex: DEFAULT_CODEX_MODE, pi: '', gemini: DEFAULT_GEMINI_MODE, vibe: '' }

const SEND_MODE_KEY = 'devtool.chat.busySendMode'

/** What Enter does mid-turn: the last pick, else queue (it never derails the running turn). */
export function readBusySendMode(): ChatSendMode {
  try {
    return window.localStorage.getItem(SEND_MODE_KEY) === 'steer' ? 'steer' : 'queue'
  } catch {
    return 'queue'
  }
}

function writeBusySendMode(mode: ChatSendMode): void {
  try { window.localStorage.setItem(SEND_MODE_KEY, mode) } catch { /* storage blocked: the default stays */ }
}

/**
 * The mode a key press sends with: Enter takes the picked one, Cmd/Ctrl+Enter the
 * other. Null when the key doesn't send (Shift/Alt+Enter is a newline).
 */
export function sendModeForKey(
  e: { key: string; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing?: boolean },
  picked: ChatSendMode
): ChatSendMode | null {
  if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing) return null
  if (e.metaKey || e.ctrlKey) return picked === 'queue' ? 'steer' : 'queue'
  return picked
}

type Suggest =
  | { kind: 'file'; start: number; query: string }
  | { kind: 'command'; start: number; query: string }

/** The `@file` or leading `/command` token the caret is in, if any. */
function tokenAt(text: string, caret: number): Suggest | null {
  let start = caret
  while (start > 0 && !/\s/.test(text[start - 1])) start--
  const token = text.slice(start, caret)
  if (token.startsWith('@')) return { kind: 'file', start, query: token.slice(1) }
  if (token.startsWith('/') && start === 0) return { kind: 'command', start, query: token.slice(1) }
  return null
}

function rankFiles(files: string[], query: string): string[] {
  const q = query.toLowerCase()
  if (!q) return files.slice(0, 50)
  const scored: { file: string; score: number }[] = []
  for (const file of files) {
    const lower = file.toLowerCase()
    const at = lower.indexOf(q)
    if (at < 0) continue
    const base = lower.slice(lower.lastIndexOf('/') + 1)
    const score = (base.startsWith(q) ? 0 : base.includes(q) ? 100 : 200) + at * 0.01 + file.length * 0.001
    scored.push({ file, score })
  }
  return scored.sort((a, b) => a.score - b.score).slice(0, 50).map((entry) => entry.file)
}

export default function Composer(props: Props): React.ReactElement {
  const { agent = 'claude', busy, disabled, info, usage, models, commands, loadFiles, onSend, onSideQuestion, onBash, onPermissions, onPlugins, onLogin, onLogout, onStop, onSetModel, onSetMode, onSetEffort, onOpenInTerminal, focusSignal, tabId } = props
  const features = chatAgentFeatures(agent)
  const isClaude = agent === 'claude'
  const selections = useArtifactSelections(tabId)
  const [text, setText] = useState('')
  const textRef = useRef(text)
  textRef.current = text
  const attachments = useImageAttachments()
  const { images } = attachments
  const [suggest, setSuggest] = useState<Suggest | null>(null)
  const [highlight, setHighlight] = useState(0)
  const [files, setFiles] = useState<string[] | null>(null)
  const filesLoading = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (selections.length) textareaRef.current?.focus()
  }, [selections])
  const { onDraftChange } = props
  const hasDraft = text.trim().length > 0 || images.length > 0
  useEffect(() => { onDraftChange?.(hasDraft) }, [hasDraft, onDraftChange])
  const [busyMode, setBusyMode] = useState<ChatSendMode>(readBusySendMode)
  const modKey = desktopPlatform() === 'darwin' ? '⌘' : 'Ctrl+'

  useEffect(() => {
    if (focusSignal) textareaRef.current?.focus()
  }, [focusSignal])

  // An agent link lands at the caret (a space before it if it would touch a word),
  // and the caret ends up after it, ready for the question.
  useEffect(() => {
    if (!tabId) return
    return onAgentInsert(tabId, (insert) => {
      const el = textareaRef.current
      const prev = textRef.current
      const caret = Math.min(el?.selectionStart ?? prev.length, prev.length)
      const lead = caret > 0 && !/\s/.test(prev[caret - 1]) ? ' ' : ''
      const next = prev.slice(0, caret) + lead + insert + prev.slice(caret)
      const position = caret + lead.length + insert.length
      textRef.current = next
      setText(next)
      setSuggest(null)
      requestAnimationFrame(() => {
        el?.focus()
        el?.setSelectionRange(position, position)
      })
    })
  }, [tabId])

  // Autosize up to a cap; the timeline keeps the rest of the pane. A hidden
  // tab measures 0, so leave the natural one-row height and re-measure on show.
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    if (el.scrollHeight === 0) return
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [text, focusSignal])

  useEffect(() => {
    if (suggest?.kind !== 'file' || files || filesLoading.current) return
    filesLoading.current = true
    void loadFiles().then((list) => setFiles(list)).finally(() => { filesLoading.current = false })
  }, [suggest, files, loadFiles])

  const options = useMemo(() => {
    if (!suggest) return []
    if (suggest.kind === 'file') {
      return rankFiles(files ?? [], suggest.query).map((file) => ({ value: file, label: file, description: undefined as string | undefined }))
    }
    const q = suggest.query.toLowerCase()
    const rank = (name: string): number => (name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2)
    return commands
      .filter((command) => rank(command.name.toLowerCase()) < (q.length > 1 ? 2 : 1))
      .sort((a, b) => rank(a.name.toLowerCase()) - rank(b.name.toLowerCase()) || a.name.localeCompare(b.name))
      .slice(0, 50)
      .map((command) => ({
        value: command.name,
        label: `/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ''}`,
        description: TERMINAL_ONLY_COMMANDS.has(command.name) && command.name !== PERMISSIONS_COMMAND.name && !isPluginsCommand(command.name) ? 'Terminal only — continues this task in a terminal' : command.description
      }))
  }, [suggest, files, commands])

  useEffect(() => { setHighlight(0) }, [suggest?.kind, suggest?.query])

  const refreshSuggest = (value: string, caret: number): void => {
    setSuggest(tokenAt(value, caret))
  }

  const accept = (value: string): void => {
    if (!suggest) return
    const el = textareaRef.current
    const caret = el?.selectionStart ?? text.length
    if (features.permissionsEditor && suggest.kind === 'command' && value === PERMISSIONS_COMMAND.name) {
      setSuggest(null)
      setText('')
      onPermissions()
      return
    }
    if (features.plugins && suggest.kind === 'command' && isPluginsCommand(value)) {
      setSuggest(null)
      setText('')
      onPlugins()
      return
    }
    if (agent === 'codex' && suggest.kind === 'command' && (value === 'skills' || value === 'import') && props.onCodexDialog) {
      setSuggest(null)
      setText('')
      props.onCodexDialog(value)
      return
    }
    if (features.login && suggest.kind === 'command' && value === LOGOUT_COMMAND.name) {
      setSuggest(null)
      setText('')
      onLogout()
      return
    }
    if (isClaude && suggest.kind === 'command' && TERMINAL_ONLY_COMMANDS.has(value)) {
      setSuggest(null)
      onOpenInTerminal()
      return
    }
    const insert = suggest.kind === 'file' ? `@${value} ` : `/${value} `
    const next = text.slice(0, suggest.start) + insert + text.slice(caret)
    setText(next)
    setSuggest(null)
    const position = suggest.start + insert.length
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(position, position)
    })
  }

  const submit = (mode: ChatSendMode = busyMode): void => {
    const trimmed = text.trim()
    if (!trimmed && images.length === 0 && !selections.length) return
    if (trimmed.startsWith('!')) {
      // Attached images stay for the next real message.
      const command = trimmed.slice(1).trim()
      if (!command) return
      onBash(command)
      setText('')
      setSuggest(null)
      return
    }
    const codexDialog = agent === 'codex' ? /^\/(skills|import)\s*$/.exec(trimmed)?.[1] : undefined
    if ((codexDialog === 'skills' || codexDialog === 'import') && props.onCodexDialog) {
      props.onCodexDialog(codexDialog)
      setText('')
      setSuggest(null)
      return
    }
    const command = isClaude ? /^\/(\S+)/.exec(trimmed)?.[1] : undefined
    // A Codex chat runs its own /permissions and /plugins dialogs too.
    const own = !isClaude && (features.permissionsEditor || features.plugins) ? /^\/(\S+)\s*$/.exec(trimmed)?.[1] : undefined
    if (own === PERMISSIONS_COMMAND.name && features.permissionsEditor) {
      onPermissions()
      setText('')
      setSuggest(null)
      return
    }
    if (isPluginsCommand(own) && features.plugins) {
      onPlugins()
      setText('')
      setSuggest(null)
      return
    }
    if (command === PERMISSIONS_COMMAND.name) {
      onPermissions()
      setText('')
      setSuggest(null)
      return
    }
    if (isPluginsCommand(command)) {
      onPlugins()
      setText('')
      setSuggest(null)
      return
    }
    if (command === LOGOUT_COMMAND.name || (!isClaude && features.login && /^\/logout\s*$/i.test(trimmed))) {
      onLogout()
      setText('')
      setSuggest(null)
      return
    }
    const login = features.login ? parseLoginCommand(trimmed, agent) : null
    if (login) {
      onLogin(login)
      setText('')
      setSuggest(null)
      return
    }
    if (command && TERMINAL_ONLY_COMMANDS.has(command)) {
      onOpenInTerminal()
      return
    }
    const side = isClaude ? parseSideQuestion(trimmed) : null
    if (side !== null) {
      // Text only: attached images stay for the next real message.
      if (!side) return
      onSideQuestion(side)
      setText('')
      setSuggest(null)
      return
    }
    onSend(isClaude || agent === 'codex' ? artifactPrompt(trimmed, selections) : trimmed, toChatImages(images), mode)
    if (tabId && selections.length) updateSelections(tabId, [])
    setText('')
    attachments.clear()
    setSuggest(null)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (suggest && options.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((h) => (h + 1) % options.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => (h - 1 + options.length) % options.length); return }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); accept(options[highlight].value); return }
    }
    if (e.key === 'Escape') {
      if (suggest) { e.preventDefault(); setSuggest(null); return }
      if (busy) { e.preventDefault(); onStop(); return }
    }
    if (e.key === 'Tab' && e.shiftKey && MODE_CYCLE[agent].length > 0) {
      e.preventDefault()
      const cycle = MODE_CYCLE[agent]
      const current = cycle.indexOf(info.permissionMode ?? DEFAULT_MODE[agent])
      onSetMode(cycle[(current + 1) % cycle.length])
      return
    }
    const mode = sendModeForKey({ key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing }, busyMode)
    if (mode) {
      e.preventDefault()
      submit(mode)
    }
  }

  // The CLI's own "Default" row resolves to a real model; name that model, not the row.
  const pickable = models.filter((m) => m.value !== 'default')
  const modelName = (model: string | undefined): string | undefined =>
    model ? findModelOption(pickable, model)?.displayName ?? model.replace(/^claude-/, '') : undefined
  const currentModel = findModelOption(pickable, info.applied?.model ?? info.model)
  // A tab that never picked a model runs the settings default; `applied` names it once read.
  const defaultModel = info.modelPicked ? undefined : modelName(info.applied?.model ?? info.model)
  const modelLabel = info.modelPicked
    ? modelName(info.model) ?? 'Model'
    : defaultModel ? `Model: Default (${defaultModel})` : 'Model: Default'
  const modelOptions = [
    { value: '', label: defaultModel ? `Default (${defaultModel})` : 'Default', description: `What your ${features.label} settings pick` },
    ...pickable.map((m) => ({ value: m.value, label: m.displayName, description: m.description }))
  ]
  const effortLevels = currentModel?.supportedEffortLevels?.length
    ? currentModel.supportedEffortLevels
    : agent === 'pi' ? PI_THINKING_LEVELS : agent === 'vibe' ? [] : CHAT_EFFORT_LEVELS
  const effortWord = agent === 'pi' || agent === 'vibe' ? 'Thinking' : 'Effort'
  // `applied.effort` is null when no effort is sent (a model without effort levels).
  const defaultEffort = info.effort ? undefined : info.applied?.effort ?? undefined
  const modeValue = info.permissionMode ?? DEFAULT_MODE[agent]
  const modeLabel = features.modes.find((m) => m.value === modeValue)?.label ?? (agent === 'vibe' ? 'Default' : 'Ask')
  const modeHelp: Record<string, string | undefined> = isClaude ? MODE_HELP : agent === 'codex' ? CODEX_MODE_HELP : Object.fromEntries(features.modes.map((m) => [m.value, m.description]))
  const canSend = !disabled && (text.trim().length > 0 || images.length > 0 || selections.length > 0)
  const bashMode = text.trimStart().startsWith('!')
  const keywords = isClaude && !bashMode ? chatPromptKeywords(text) : []
  const otherMode: ChatSendMode = busyMode === 'queue' ? 'steer' : 'queue'
  const modeHelpText = (mode: ChatSendMode): string => mode === 'queue'
    ? `queues it: sent when ${features.label} finishes this turn`
    : `steers: ${features.label} reads it at its next step`
  const pickBusyMode = (mode: ChatSendMode): void => {
    setBusyMode(mode)
    writeBusySendMode(mode)
    textareaRef.current?.focus()
  }
  const placeholder = disabled && props.disabledReason ? props.disabledReason : !busy
    ? `Message ${features.label} — @ for files, / for commands, ! for shell`
    : busyMode === 'queue'
      ? `Queue a message — sent when ${features.label} finishes (${modKey}↵ steers now)`
      : `Steer ${features.label} — it reads this at its next step (${modKey}↵ queues)`

  return (
    <div
      className={`relative rounded-xl border-[0.5px] bg-field shadow-[0_1px_3px_rgba(0,0,0,0.12)] transition-colors duration-(--motion-fast) ${bashMode ? 'border-accent' : 'border-border-strong focus-within:border-border-focus'}`}
      {...attachments.dropProps}
    >
      {suggest && options.length > 0 && (
        <div className={`absolute bottom-full mb-1.5 left-0 right-0 z-(--z-menu) max-h-64 overflow-auto ${menuCls}`}>
          {options.map((option, index) => (
            <button
              key={`${index}:${option.value}`}
              type="button"
              onMouseDown={(e) => { e.preventDefault(); accept(option.value) }}
              onMouseEnter={() => setHighlight(index)}
              className={`block w-full rounded-md px-2.5 py-1 border-0 text-left cursor-pointer ${index === highlight ? 'bg-sel' : 'bg-transparent'}`}
            >
              <div className={`text-sm text-text truncate ${suggest.kind === 'file' ? 'font-mono text-xs' : ''}`}>{option.label}</div>
              {option.description && <div className="text-xs text-text-muted truncate">{option.description}</div>}
            </button>
          ))}
        </div>
      )}
      {tabId && selections.length > 0 && (
        <div className="flex flex-wrap gap-1 px-3 pt-2">
          {selections.map((s, i) => (
            <button type="button" className="max-w-full break-words rounded-lg bg-sel text-text px-2 py-1 text-xs cursor-pointer text-left"
              key={i} title={s.title} aria-label={`Remove ${s.label}`}
              onClick={() => updateSelections(tabId, selections.filter(v => v !== s))}>
              {s.group && <span className="text-text-muted">{s.group} · </span>}{s.label} ×
            </button>
          ))}
        </div>
      )}
      <AttachmentStrip images={images} onRemove={attachments.remove} />
      <textarea
        ref={textareaRef}
        rows={1}
        value={text}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value)
          refreshSuggest(e.target.value, e.target.selectionStart)
        }}
        onSelect={(e) => refreshSuggest(e.currentTarget.value, e.currentTarget.selectionStart)}
        onBlur={() => setSuggest(null)}
        onKeyDown={onKeyDown}
        onPaste={attachments.onPaste}
        className="block w-full resize-none bg-transparent border-0 outline-none px-3 pt-2.5 pb-1 text-base text-text placeholder:text-text-subtle leading-[1.5] min-h-[38px] max-h-60"
      />
      <div className="@container flex items-center gap-0.5 px-1.5 pb-1.5">
        {bashMode && (
          <span className="px-1.5 text-xs text-accent" title={`Runs in the project's shell. ${features.label} gets the command and its output with your next message.`}>
            Shell command
          </span>
        )}
        {keywords.map((k) => (
          <span key={k.word} className="inline-flex items-center gap-1 px-1.5 text-xs text-accent" title={k.description}>
            <Sparkles size={11} />
            {k.label}
          </span>
        ))}
        <ChipMenu
          label={modelLabel}
          shortLabel={info.modelPicked ? undefined : defaultModel ?? 'Model'}
          title={modelLabel.startsWith('Model') ? modelLabel : `Model: ${modelLabel}`}
          options={modelOptions}
          value={info.modelPicked ? currentModel?.value ?? info.model ?? '' : ''}
          onChange={(value) => onSetModel(value || undefined)}
        />
        {features.modes.length > 0 && (
          <ChipMenu
            label={modeLabel}
            title="Permission mode (Shift+Tab cycles)"
            options={features.modes.map((m) => ({ value: m.value, label: m.label, description: modeHelp[m.value] }))}
            value={modeValue}
            onChange={onSetMode}
          />
        )}
        <ChipMenu
          label={info.effort ? `${effortWord}: ${info.effort}` : defaultEffort ? `${effortWord}: Default (${defaultEffort})` : `${effortWord}: Default`}
          shortLabel={info.effort ?? defaultEffort ?? effortWord}
          title={`Thinking effort: ${info.effort ?? (defaultEffort ? `default (${defaultEffort})` : 'default')}`}
          options={[{ value: '', label: defaultEffort ? `Default (${defaultEffort})` : 'Default' }, ...effortLevels.map((level) => ({ value: level, label: level }))]}
          value={info.effort ?? ''}
          onChange={(value) => onSetEffort(value || undefined)}
        />
        {agent === 'codex' && tabId && <CodexFastChip tabId={tabId} info={info} models={models} />}
        <div className="flex-1" />
        <UsageMeter usage={usage ?? {}} />
        <button
          type="button"
          title="Continue this task in a terminal"
          onClick={onOpenInTerminal}
          className="shrink-0 w-6 h-6 inline-flex items-center justify-center rounded-md border-0 bg-transparent text-text-subtle cursor-pointer hover:bg-surface-3 hover:text-text"
        >
          <SquareTerminal size={14} />
        </button>
        {busy && (
          <button
            type="button"
            title="Stop (Esc)"
            onClick={onStop}
            className="shrink-0 w-6 h-6 inline-flex items-center justify-center rounded-md border-0 bg-surface-3 text-text cursor-pointer hover:brightness-110"
          >
            <Square size={10} fill="currentColor" />
          </button>
        )}
        {busy && !bashMode && (
          <button
            type="button"
            title={`While ${features.label} works, Enter ${modeHelpText(busyMode)}. ${modKey}↵ ${modeHelpText(otherMode)}. Click to make Enter ${otherMode}.`}
            aria-label={`Enter ${busyMode === 'queue' ? 'queues' : 'steers'}; switch to ${otherMode}`}
            onClick={() => pickBusyMode(otherMode)}
            className="shrink-0 h-6 px-1.5 inline-flex items-center gap-1 rounded-md border-0 bg-transparent text-xs text-text-muted cursor-pointer hover:bg-surface-3 hover:text-text"
          >
            {busyMode === 'queue' ? <ListPlus size={12} /> : <Navigation size={11} />}
            {busyMode === 'queue' ? 'Queue' : 'Steer'}
          </button>
        )}
        <button
          type="button"
          title={busy && !bashMode ? `${busyMode === 'queue' ? 'Queue' : 'Steer'} (Enter) · ${otherMode === 'queue' ? 'Queue' : 'Steer'} (${modKey}↵)` : 'Send (Enter)'}
          disabled={!canSend}
          onClick={(e) => submit(e.metaKey || e.ctrlKey ? otherMode : busyMode)}
          className="shrink-0 w-6 h-6 inline-flex items-center justify-center rounded-md border-0 bg-accent text-accent-ink cursor-pointer hover:brightness-105 disabled:opacity-35 disabled:cursor-default"
        >
          {busy && !bashMode && busyMode === 'queue' ? <ListPlus size={14} strokeWidth={2.5} /> : <ArrowUp size={14} strokeWidth={2.5} />}
        </button>
      </div>
    </div>
  )
}

/** Codex's presets, as its own `/approvals` describes them. */
export const CODEX_MODE_HELP: Record<string, string> = Object.fromEntries(CODEX_CHAT_MODES.map((m) => [m.value, m.description]))

export const MODE_HELP: Record<string, string> = {
  default: 'Ask before edits and commands your rules don’t allow',
  acceptEdits: 'Edit files without asking; still ask for commands',
  plan: 'Research and propose a plan; change nothing',
  auto: 'Let Claude’s classifier approve safe actions',
  bypassPermissions: 'Never ask — everything is allowed'
}
