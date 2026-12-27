import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp } from 'lucide-react'
import { useApp } from '../context/AppContext'
import { isChatTabType, type Project, type PromptBoxAgent, type TabType } from '../../shared/types'
import ChipMenu from './claude-chat/ChipMenu'
import { AttachmentStrip, toChatImages, useImageAttachments } from './claude-chat/imageAttachments'
import { AgentMenu, CodexChips, EFFORT_OPTIONS, modeFamily, modeLabel, modeOptions, nextMode, rememberModePatch, rememberedMode, useCodexPicks, useModelOptions, type ModeFamily } from './promptChips'
import {
  PROMPT_BOX_AGENT_LABEL,
  agentTakesMode,
  agentTakesModel,
  availablePromptAgents,
  isCodexAgent,
  pickPromptAgent,
  setPendingPrompt,
  shouldNameTask,
  taskNameFromPrompt
} from './promptBox'
import { TERMINAL_TASK_NAME } from './newTask'
import { useMoveFreeze } from '../projectMoves'

interface Props {
  project: Project
  taskId: string
  taskName: string
  projectDir: string
  visible: boolean
}

const linkCls = 'bg-transparent border-0 p-0 text-sm text-text-muted underline decoration-border-strong underline-offset-[3px] cursor-pointer hover:text-text'

/**
 * What an empty task shows: a box for the first prompt. Sending opens the chosen
 * agent's tab with the prompt already handed to it and names the task after it.
 * Without an agent to send to (none enabled, or a shell-command project) it falls
 * back to plain open-a-tab buttons.
 */
export default function TaskPromptBox({ project, taskId, taskName, projectDir, visible }: Props): React.ReactElement {
  const { config, addTab, renameTask, titleTaskFromPrompt, updateConfig } = useApp()
  // A moving project starts nothing new until it is there.
  const frozen = useMoveFreeze(project.id)
  const agents = useMemo(() => (config ? availablePromptAgents(config, project) : []), [config, project])
  const [picked, setPicked] = useState<PromptBoxAgent | null>(null)
  const agent = pickPromptAgent(picked ?? config?.promptBoxAgent, agents)
  // Each agent's picks are kept apart: their modes and models differ.
  const codex = useCodexPicks(config)
  const family: ModeFamily = modeFamily(agent) ?? 'claude'
  const [modes, setModes] = useState<Partial<Record<ModeFamily, string>>>({})
  const currentMode = modes[family] ?? rememberedMode(config, family)
  const setMode = (value: string): void => setModes((prev) => ({ ...prev, [family]: value }))
  const modelOptions = useModelOptions(family)
  const [models, setModels] = useState<Partial<Record<ModeFamily, string>>>({})
  const model = family === 'codex' ? codex.model : models[family] ?? ''
  const setModel = (value: string): void => {
    if (family === 'codex') codex.setModel(value)
    else setModels((prev) => ({ ...prev, [family]: value }))
  }
  const [effort, setEffort] = useState('')
  const [draft, setDraft] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // Only the chat view takes images; switching away hides them rather than dropping them.
  const takesImages = !!agent && isChatTabType(agent)
  const attachments = useImageAttachments(takesImages)
  const images = takesImages ? attachments.images : []

  // Landing on an empty task (+ Task, Cmd+N, switching to it) puts the caret here.
  useEffect(() => {
    if (!visible) return
    const frame = requestAnimationFrame(() => textareaRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [visible])

  // Grow with the text, up to a cap.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [draft])

  // After a pick from one of the chips, typing carries on in the box.
  const refocus = (): void => { requestAnimationFrame(() => textareaRef.current?.focus()) }
  const pick = <T,>(set: (value: T) => void) => (value: T): void => { set(value); refocus() }

  // A terminal opened here makes this a terminal task, named "Terminal" until renamed.
  const openTab = (type: TabType): void => {
    addTab(project.id, taskId, 0, type)
    if (type === 'terminal' && shouldNameTask(taskName)) renameTask(project.id, taskId, TERMINAL_TASK_NAME)
  }

  if (!agent) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 text-text-muted text-base">
        <span>Open a terminal or browser tab</span>
        <span className="flex gap-3">
          <button type="button" className={linkCls} onClick={() => openTab('terminal')}>Terminal</button>
          <button type="button" className={linkCls} onClick={() => openTab('browser')}>Browser</button>
        </span>
      </div>
    )
  }

  const takesMode = agentTakesMode(agent)
  const takesModel = agentTakesModel(agent) && modelOptions.length > 1
  const canSend = draft.trim().length > 0 && !frozen

  const send = (): void => {
    const text = draft.trim()
    if (!text || frozen) return
    const tab = addTab(project.id, taskId, 0, agent)
    if (!tab) return
    setPendingPrompt(tab.id, {
      text,
      ...(takesMode && currentMode ? { mode: currentMode } : {}),
      ...(takesModel && model && !isCodexAgent(agent) ? { model } : {}),
      ...(agent === 'claude-chat' && effort ? { effort } : {}),
      ...(isCodexAgent(agent) ? codex.start() : {}),
      ...(images.length > 0 ? { images: toChatImages(images) } : {})
    })
    if (shouldNameTask(taskName)) {
      const placeholder = taskNameFromPrompt(text)
      renameTask(project.id, taskId, placeholder)
      titleTaskFromPrompt(taskId, placeholder, text, agent)
    }
    updateConfig({ promptBoxAgent: agent, ...(takesMode ? rememberModePatch(family, currentMode) : {}), ...(isCodexAgent(agent) ? codex.remember() : {}) })
    setDraft('')
    attachments.clear()
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      send()
    } else if (e.key === 'Tab' && e.shiftKey && takesMode) {
      e.preventDefault()
      setMode(nextMode(currentMode, family))
    }
  }

  return (
    <div className="h-full overflow-y-auto flex items-center justify-center px-5 py-6">
      <div className="w-full max-w-[640px] flex flex-col gap-3">
        <div className="text-center select-none">
          <div className="text-md text-text">What should we work on?</div>
          <div className="text-sm text-text-subtle mt-0.5 font-mono truncate">{projectDir || project.ssh?.remoteDir || '~'}</div>
          {frozen && <div className="text-sm text-text-muted mt-1" data-testid="prompt-box-moving">{frozen}. Prompts wait until it is there.</div>}
        </div>
        <div
          className="relative rounded-xl border-[0.5px] bg-field shadow-[0_1px_3px_rgba(0,0,0,0.12)] border-border-strong focus-within:border-border-focus transition-colors duration-(--motion-fast)"
          {...attachments.dropProps}
        >
          <AttachmentStrip images={images} onRemove={attachments.remove} />
          <textarea
            ref={textareaRef}
            rows={2}
            value={draft}
            aria-label="First prompt"
            placeholder={`Describe the task for ${PROMPT_BOX_AGENT_LABEL[agent]} — Enter to send, Shift+Enter for a new line`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={attachments.onPaste}
            className="block w-full resize-none bg-transparent border-0 outline-none px-3 pt-2.5 pb-1 text-base text-text placeholder:text-text-subtle leading-[1.5] min-h-[58px] max-h-60"
          />
          <div className="flex items-center gap-0.5 px-1.5 pb-1.5 flex-wrap">
            <AgentMenu agents={agents} value={agent} onChange={pick(setPicked)} />
            {takesModel && (
              <ChipMenu label={`Model: ${modelOptions.find((m) => m.value === model)?.label ?? model}`} title="Model" options={modelOptions} value={model} onChange={pick(setModel)} />
            )}
            {takesMode && (
              <ChipMenu label={`Mode: ${modeLabel(currentMode, family)}`} title="Permission mode (Shift+Tab cycles)" options={modeOptions(family)} value={currentMode} onChange={pick(setMode)} />
            )}
            {agent === 'claude-chat' && (
              <ChipMenu
                label={`Effort: ${effort || 'Default'}`}
                title="Thinking effort"
                options={EFFORT_OPTIONS}
                value={effort}
                onChange={pick(setEffort)}
              />
            )}
            {isCodexAgent(agent) && (
              <CodexChips models={codex.models} model={codex.model} effort={codex.effort} fast={codex.fast} showModel={false} onModel={pick(codex.setModel)} onEffort={pick(codex.setEffort)} onFast={pick(codex.setFast)} />
            )}
            <div className="flex-1" />
            <button
              type="button"
              title="Send (Enter)"
              aria-label="Send"
              disabled={!canSend}
              onClick={() => send()}
              className="w-6 h-6 inline-flex items-center justify-center rounded-md border-0 bg-accent text-accent-ink cursor-pointer hover:brightness-105 disabled:opacity-35 disabled:cursor-default"
            >
              <ArrowUp size={14} strokeWidth={2.5} />
            </button>
          </div>
        </div>
        <div className="text-center text-sm text-text-subtle">
          or open a{' '}
          <button type="button" className={linkCls} onClick={() => openTab('terminal')}>terminal</button>
          {' · '}
          <button type="button" className={linkCls} onClick={() => openTab('browser')}>browser</button>
        </div>
      </div>
    </div>
  )
}

