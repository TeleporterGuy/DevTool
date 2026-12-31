import MaskedRunDialog from './MaskedRunDialog'
import { bindSecretBlocks } from './secretBlocks'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { confirmAction } from '../../confirmAction'
import { ArrowDown, FolderOpen, GitFork, ChevronDown } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { useTabStatusStore } from '../../context/TabStatusContext'
import type { AiTabType, SshConfig } from '../../../shared/types'
import { classifyNotification, nextAiStatus, type AiNotificationKind, type AiStatusDecision, type AiStatusEvent } from '../../../shared/ai-status'
import { chatAgentFeatures, chatArtifacts, composerCommands, isCodexUsageCommand, type ChatColdCache, type ChatImage, type ChatLoginMethod, type ChatPromptResponse } from '../../../shared/claude-chat'
import { parseExtraArgs } from '../aiToolTabUtils'
import { ensureHookListeners, hookStatusCallbacks } from '../hookStatusListeners'
import { normalizeBrowserUrl } from '../../browserUrl'
import { findTaskInProject, taskTabs } from '../../../shared/streams'
import { isLocalArtifact, isProjectPreview } from '../../../shared/artifact-preview'
import { useArtifactSelections } from '../artifactSelections'
import FocusPill from './FocusPill'
import { focusBrowser } from '../desk/browserSide'
import FocusReplyCard from './FocusReplyCard'
import { attachChat, forgetChat, getChatState, setChatEventHandler, useChatState } from './chatStore'
import Timeline, { type TimelineFocus } from './Timeline'
import TaskIndicator from './TaskIndicator'
import ArtifactIndicator from './ArtifactIndicator'
import PromptCard from './PromptCards'
import SideQuestion, { type SideQuestionState } from './SideQuestion'
import ColdCacheNotice from './ColdCacheNotice'
import LoginCard from './LoginCard'
import PermissionsDialog from './PermissionsDialog'
import PluginsDialog from './PluginsDialog'
import CodexStatusStrip from './CodexStatusStrip'
import CodexSkillsDialog from './CodexSkillsDialog'
import CodexImportDialog from './CodexImportDialog'
import { queueAgentInsert } from '../../agentLink/linkToAgent'
import { codexCommandStartsWork, parseCodexCommand } from '../../../shared/codex-commands'
import CodexPermissionsDialog from './CodexPermissionsDialog'
import CodexPluginsDialog from './CodexPluginsDialog'
import Composer from './Composer'
import ChatFindBar from './ChatFindBar'
import { useChatFind } from './useChatFind'
import QueuedMessages from './QueuedMessages'
import type { ChatSendMode } from '../../../shared/chat-send-queue'
import { noteAgentTabTyped } from '../../agentLink/agentTabRecency'
import { takePendingPrompt } from '../promptBox'
import LinkContextMenu, { type LinkMenuState } from '../LinkContextMenu'
import { chatContextMenuAt } from './chatContextMenu'
import { handleCodeCopyClick, handleCodeRunClick } from './markdown'
import ServerOfflineOverlay, { useServerOnline } from '../ServerOfflineOverlay'
import AgentCliMissing from '../AgentCliMissing'
import { useAgentCliGate } from '../../agentClis'
import { chatFileLink } from '../../../shared/chat-file-link'
import { showToast } from '../../toasts'
import { useMoveFreeze } from '../../projectMoves'

interface Props {
  /** The agent the chat runs; Claude when absent. */
  agent?: AiTabType
  tabId: string
  visible: boolean
  sessionId?: string
  projectId: string
  taskId: string
  projectDir: string
  sshConfig?: SshConfig
  /** The DevTool server the project is on (`Project.host`): its CLI runs the chat. */
  serverId?: string
  /** The project's extra CLI args for the agent (shared with the terminal tab). */
  extraArgs?: string
  /**
   * A browser page has the task (Focus): the chat folds to its prompt, with
   * the agent's state or last reply above it, floating at the bottom.
   */
  compact?: boolean
}

/**
 * A coding agent as a chat: the same CLI, login, settings and session files as
 * the agent's terminal tab, driven from main (Claude Code through the Agent SDK,
 * Codex through `codex app-server`, Pi through `pi --mode rpc`). This component
 * only draws main's state and sends intents back; the process keeps running
 * while the tab is hidden, like a PTY. Claude-only parts (/btw, /login, the
 * permissions editor, tasks) show only where {@link chatAgentFeatures} has them.
 *
 * Status (the tab dot, the inbox) comes from the same hook events and the same
 * state machine as the terminal tab — main sends the SDK's in-process hooks on
 * the channels the curl hooks use.
 */
export default function ClaudeChatTab({ agent = 'claude', tabId, visible, sessionId, projectId, taskId, projectDir, sshConfig, serverId, extraArgs, compact = false }: Props): React.ReactElement {
  const features = chatAgentFeatures(agent)
  const { addTab, updateTabSessionId, markTaskInteracted, markTaskEvent, convertClaudeTab, leaveAfterSend, projects, setActiveTab, switchToTask } = useApp()
  const statusStore = useTabStatusStore()
  const state = useChatState(tabId)
  // A moving project's chats take no prompts until it is there (the host refuses them too).
  const frozen = useMoveFreeze(projectId)
  // Where each open task is, for the rows that say a task this one started has finished.
  const openTask = useMemo(() => {
    const where = new Map<string, string>()
    for (const project of projects) {
      for (const stream of project.streams ?? []) for (const task of stream.tasks) where.set(task.id, project.id)
    }
    return (id: string): (() => void) | undefined => {
      const project = where.get(id)
      return project ? () => switchToTask(project, id) : undefined
    }
  }, [projects, switchToTask])
  const attachedRef = useRef(false)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  // Fired from the sidebar's compose box: the caret stays there for the next
  // task instead of jumping into this one's composer. Until the tab is next hidden.
  const [fromCompose, setFromCompose] = useState(() => !!document.activeElement?.closest('[data-testid="desk-compose"]'))
  useEffect(() => { if (!visible) setFromCompose(false) }, [visible])
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  const [review, setReview] = useState<{ token: string; command: string; tabId: string } | null>(null)
  const [attachError, setAttachError] = useState<string | null>(null)
  const [focus, setFocus] = useState<TimelineFocus | null>(null)
  const focusSeq = useRef(0)
  const [side, setSide] = useState<SideQuestionState | null>(null)
  const sideSeq = useRef(0)
  // Over a page in Focus the prompt is a pill, open while it's used or needed.
  const [promptOpen, setPromptOpen] = useState(false)
  const [hasDraft, setHasDraft] = useState(false)
  const selections = useArtifactSelections(tabId)
  const pendingId = state.pending[0]?.id
  // Opens on what is new, so an old error or answer doesn't undo your folding it.
  const promptNeeds = useRef<unknown[]>([])
  useEffect(() => {
    const needs = compact ? [hasDraft, selections.length > 0 && selections, pendingId, state.login, attachError, side] : []
    const before = promptNeeds.current
    promptNeeds.current = needs
    if (!compact) setPromptOpen(false)
    else if (needs.some((need, i) => need && need !== before[i])) setPromptOpen(true)
  }, [compact, hasDraft, selections, pendingId, state.login, attachError, side])
  const folded = compact && !promptOpen
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const [pluginsOpen, setPluginsOpen] = useState(false)
  // A server chat waits for its server, and attaches again (a fresh snapshot) each
  // time the server comes back: the server let go of this window when the link dropped.
  const serverOnline = useServerOnline(serverId)
  const prevServerOnlineRef = useRef(serverOnline)
  const [attachEpoch, setAttachEpoch] = useState(0)
  // The server's own CLI runs the chat: without one, "isn't installed · Install".
  const { gate: cliGate, entry: cliEntry } = useAgentCliGate(serverId, agent)
  const cliReady = cliGate.state === 'ready'

  const applyStatus = useCallback((event: AiStatusEvent, notificationKind?: AiNotificationKind, backgroundTasks?: number): AiStatusDecision => {
    const current = statusStore.getStatus(tabId)
    const decision = nextAiStatus(current, event, {
      isHookTab: true,
      visible: visibleRef.current,
      windowFocused: document.hasFocus(),
      notificationKind,
      backgroundTasks
    })
    if (decision !== 'keep') statusStore.setStatus(tabId, decision, event)
    return decision
  }, [statusStore, tabId])

  // Status from hooks — identical to the terminal Claude tab.
  useEffect(() => {
    hookStatusCallbacks.set(tabId, {
      onWorking: () => { applyStatus('hook-working') },
      onStopped: (backgroundTasks) => {
        applyStatus('hook-stopped', undefined, backgroundTasks)
        markTaskEvent(projectId, taskId)
      },
      onNotification: (body) => {
        const decision = applyStatus('hook-notification', classifyNotification(body))
        if (decision === 'attention') markTaskEvent(projectId, taskId, 'attention')
        else if (decision === null) markTaskEvent(projectId, taskId)
      },
      onActivity: (statusEvent) => {
        if (!statusEvent) return
        const decision = applyStatus(statusEvent)
        if (decision === 'attention') markTaskEvent(projectId, taskId, 'attention')
      },
      onSessionStart: (body) => {
        const next = body.session_id
        if (typeof next === 'string' && next && next !== sessionId) updateTabSessionId(projectId, taskId, tabId, next)
      }
    })
    ensureHookListeners()
    setChatEventHandler(tabId, (event) => {
      // A process that died on its own (crash, ssh drop) is the terminal tab's "exited".
      if (event.t === 'process' && event.state === 'exited' && event.error) {
        applyStatus('exit')
        markTaskEvent(projectId, taskId)
      }
      if (event.t === 'process' && event.state === 'starting' && statusStore.getStatus(tabId) === 'exited') {
        statusStore.setStatus(tabId, null, 'chat-restart')
      }
    })
  }, [tabId, projectId, taskId, sessionId, applyStatus, markTaskEvent, updateTabSessionId, statusStore])

  useEffect(() => {
    const wasOnline = prevServerOnlineRef.current
    prevServerOnlineRef.current = serverOnline
    if (!serverId || !serverOnline || wasOnline || !attachedRef.current) return
    attachedRef.current = false
    setAttachEpoch(n => n + 1)
  }, [serverOnline, serverId])

  // Attach once the tab is first shown; stay attached while hidden (the process runs on).
  useEffect(() => {
    if (!visible || attachedRef.current || !sessionId) return
    if (!serverOnline) return // wait for the DevTool server
    if (!cliReady) return // wait for the server's `claude` (checked, or installed)
    attachedRef.current = true
    setAttachError(null)
    attachChat(tabId, {
      ...(agent !== 'claude' ? { agent } : {}),
      cwd: projectDir,
      sessionId,
      projectId,
      sshConfig,
      extraArgs: parseExtraArgs(extraArgs)
    }).then(() => {
      // A window attaching mid-turn (reload, a second window) learns the status from
      // the snapshot: the hook events that set it went by before it was listening.
      const snapshot = getChatState(tabId)
      if (snapshot.pending.length > 0) applyStatus('hook-needs-input')
      else if (snapshot.busy || Object.values(snapshot.tasks).some((task) => task.background && task.status === 'running')) {
        applyStatus('hook-working')
      }
      // Opened from an empty task's prompt box: apply its choices, then send.
      const first = takePendingPrompt(tabId)
      if (!first) return
      markTaskInteracted(projectId, taskId, 'chat')
      void (async () => {
        if (first.mode) await window.api.chatSetMode(tabId, first.mode)
        if (first.model) await window.api.chatSetModel(tabId, first.model)
        if (first.effort) await window.api.chatSetEffort(tabId, first.effort)
        if (first.serviceTier) await window.api.chatSetServiceTier(tabId, first.serviceTier)
        await window.api.chatSend(tabId, first.text, first.images)
        leaveAfterSend(projectId, taskId)
      })().catch((err: unknown) => {
        setAttachError(err instanceof Error ? err.message : String(err))
      })
    }).catch((err: unknown) => {
      attachedRef.current = false
      setAttachError(err instanceof Error ? err.message : String(err))
    })
  }, [visible, tabId, sessionId, projectDir, projectId, sshConfig, extraArgs, applyStatus, markTaskInteracted, leaveAfterSend, taskId, serverOnline, attachEpoch, cliReady, agent])

  useEffect(() => {
    if (visible) applyStatus('visit')
  }, [visible, applyStatus])

  // Closing (or converting) the tab ends its process and forgets this window's copy.
  useEffect(() => {
    const handler = (e: Event): void => {
      const detail = (e as CustomEvent<{ tabId: string; keepRuntime?: boolean }>).detail
      if (detail?.tabId !== tabId) return
      // `keepRuntime`: main already closed the chat (the project moved to a server).
      if (!detail.keepRuntime) window.api.chatClose(tabId)
      forgetChat(tabId)
      hookStatusCallbacks.delete(tabId)
      statusStore.removeTab(tabId)
      attachedRef.current = false
    }
    window.addEventListener('tab-removed', handler)
    return () => window.removeEventListener('tab-removed', handler)
  }, [tabId, statusStore])

  // Follow the conversation while you are at the bottom; leave it alone once you scroll up.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || !visible) return
    if (stickRef.current) el.scrollTop = el.scrollHeight
  }, [state.items, state.pending, state.busy, visible])

  // A growing composer (or prompt card) shrinks the timeline from below: keep the
  // bottom edge where it was, so the last line stays in view instead of going under it.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let height = el.clientHeight
    const observer = new ResizeObserver(() => {
      const next = el.clientHeight
      // Hidden tabs report 0; their next show is handled by the follow effect.
      if (next === 0 || height === 0) { height = next; return }
      if (stickRef.current) el.scrollTop = el.scrollHeight
      else if (next !== height) el.scrollTop += height - next
      height = next
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const onScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    stickRef.current = bottom
    if (bottom !== atBottom) setAtBottom(bottom)
  }

  const jumpToBottom = (): void => {
    const el = scrollRef.current
    if (!el) return
    stickRef.current = true
    setAtBottom(true)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }

  const send = useCallback((text: string, images: ChatImage[], mode: ChatSendMode) => {
    setPromptOpen(false)
    markTaskInteracted(projectId, taskId, 'chat')
    stickRef.current = true
    // A Codex command that answers here (`/goal`, `/auto`, `/fork`, `/usage`) keeps the chat open.
    const command = agent === 'codex' ? parseCodexCommand(text) : null
    const answersHere = agent === 'codex' && images.length === 0 && isCodexUsageCommand(text)
    const leave = !answersHere && (!command || codexCommandStartsWork(command))
    void window.api.chatSend(tabId, text, images, mode).then(() => { if (leave) leaveAfterSend(projectId, taskId) }, (err: unknown) => {
      setAttachError(err instanceof Error ? err.message : String(err))
    })
  }, [tabId, projectId, taskId, markTaskInteracted, leaveAfterSend, agent])

  // One side question at a time, like the CLI: a new one replaces the last, and a
  // dismissed one's late answer is dropped.
  const askSideQuestion = useCallback((question: string) => {
    sideSeq.current += 1
    const id = sideSeq.current
    setSide({ id, question, status: 'asking' })
    const settle = (next: Partial<SideQuestionState>): void => {
      setSide((current) => (current?.id === id ? { ...current, ...next } : current))
    }
    window.api.chatSideQuestion(tabId, question).then((answer) => {
      if (answer.response === null) settle({ status: 'error', error: 'No answer came back.' })
      else settle({ status: 'done', answer: answer.response })
    }).catch((err: unknown) => {
      const raw = err instanceof Error ? err.message : String(err)
      settle({ status: 'error', error: raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '') })
    })
  }, [tabId])

  // `!command`: main runs it; its row lands in the timeline like any event.
  const runBash = useCallback((command: string) => {
    markTaskInteracted(projectId, taskId, 'chat')
    stickRef.current = true
    void window.api.chatBash(tabId, command).catch((err: unknown) => {
      setAttachError(err instanceof Error ? err.message : String(err))
    })
  }, [tabId, projectId, taskId, markTaskInteracted])

  const commands = useMemo(() => {
    const commands = composerCommands(state.commands, agent)
    if (agent !== 'claude' && agent !== 'codex') return commands
    return [{ name: 'artifact', description: 'Create or update an interactive preview over this chat' }, ...commands.filter(c => c.name !== 'artifact')]
  }, [state.commands, agent])

  const runCode = (target: EventTarget | null, command: string): void => {
    if (!command.includes('[secret ')) return runBash(command)
    const itemId = target instanceof Element ? target.closest('[data-chat-item]')?.getAttribute('data-chat-item') : null
    if (!itemId) return void showToast('Open the original chat message to run this command.')
    void window.api.chatReviewMasked(tabId, itemId, command)
      .then(token => setReview({ token, command, tabId })).catch(reportError)
  }

  const reportError = useCallback((err: unknown) => {
    setAttachError(err instanceof Error ? err.message : String(err))
  }, [])
  const login = useCallback((method: ChatLoginMethod) => {
    void window.api.chatLogin(tabId, method).catch(reportError)
  }, [tabId, reportError])
  const logout = useCallback(() => {
    const message = agent === 'codex'
      ? 'Sign out of ChatGPT?\n\nEvery Codex tab and terminal on this machine uses the same login.'
      : 'Sign out of Claude?\n\nEvery Claude tab and terminal on this machine uses the same login.'
    void confirmAction(message, { confirmLabel: 'Sign out' }).then(ok => {
      if (ok) void window.api.chatLogout(tabId).catch(reportError)
    })
  }, [tabId, agent, reportError])

  const respond = useCallback((promptId: string, response: ChatPromptResponse) => {
    markTaskInteracted(projectId, taskId, 'chat')
    void window.api.chatRespond(tabId, promptId, response)
  }, [tabId, projectId, taskId, markTaskInteracted])

  const openLink = useCallback((url: string) => {
    const file = chatFileLink(url)
    if (file) {
      if (sshConfig) return showToast('File previews are unavailable for SSH projects.')
      if (serverId && !file.mime) return showToast('Only image links can be previewed from a DevTool server.')
      void window.api.openChatFile(tabId, url, serverId).catch(() => showToast(serverId
        ? 'Could not load the screenshot. Check the server connection, server version and file path.'
        : `Could not open ${url}. The file may have moved or expired.`))
      return
    }
    // The desk shows a browser tab that just opened (`DeskTaskBody`).
    addTab(projectId, taskId, { withTab: tabId }, 'browser', { url: normalizeBrowserUrl(url) })
  }, [addTab, projectId, taskId, tabId, serverId, sshConfig])

  const openContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const menu = chatContextMenuAt(e.target as Element, e.currentTarget, window.getSelection(), e.clientX, e.clientY)
    if (!menu) return
    e.preventDefault()
    setLinkMenu(menu)
  }, [])

  const openInTerminal = useCallback(() => {
    convertClaudeTab(projectId, taskId, tabId, agent)
  }, [convertClaudeTab, projectId, taskId, tabId, agent])

  const loadFiles = useCallback(
    () => window.api.chatListFiles(projectDir, projectId, sshConfig),
    [projectDir, projectId, sshConfig]
  )

  const { toolIndex } = state
  // A subagent's own shells are part of its row, not tasks of their own.
  const tasks = useMemo(() => {
    const all = state.tasks
    if (!Object.values(all).some((task) => task.nested)) return all
    return Object.fromEntries(Object.entries(all).filter(([, task]) => !task.nested))
  }, [state.tasks])
  // Desk layout: work the agent left running past its turn keeps that turn's card open.
  const backgroundTasks = useMemo(
    () => Object.values(tasks).filter((task) => task.background && task.status === 'running'),
    [tasks]
  )
  const taskTools = useMemo(() => {
    const ids = new Set<string>()
    for (const task of Object.values(tasks)) {
      if (task.status === 'running' && task.toolUseId) ids.add(task.toolUseId)
    }
    return ids
  }, [tasks])

  const reportTaskError = useCallback((err: unknown) => {
    setAttachError(err instanceof Error ? err.message : String(err))
  }, [])
  const stopTask = useCallback((taskId: string) => {
    void window.api.chatStopTask(tabId, taskId).catch(reportTaskError)
  }, [tabId, reportTaskError])
  const backgroundTask = useCallback((toolUseId: string) => {
    void window.api.chatBackgroundTask(tabId, toolUseId).catch(reportTaskError)
  }, [tabId, reportTaskError])
  const canJump = useCallback((toolUseId: string) => toolIndex[toolUseId] !== undefined, [toolIndex])
  const jumpToTool = useCallback((toolUseId: string) => {
    if (toolIndex[toolUseId] === undefined) return
    // Looking back up the conversation: stop following the bottom.
    stickRef.current = false
    focusSeq.current += 1
    setFocus({ toolId: toolUseId, seq: focusSeq.current })
  }, [toolIndex])

  const [dismissedCache, setDismissedCache] = useState<ChatColdCache | null>(null)
  const coldCache = state.coldCache && state.coldCache !== dismissedCache ? state.coldCache : null

  const artifacts = useMemo(() => chatArtifacts(state.items), [state.items])
  // An artifact takes the whole task (Focus); the prompt folds to a pill over it.
  const openArtifact = useCallback((url: string) => {
    const task = findTaskInProject(projects.find((p) => p.id === projectId), taskId)
    const existing = task && taskTabs(task).find((tab) => tab.artifact?.url === url && tab.artifact.chatTabId === tabId)
    if (existing) {
      setActiveTab(projectId, taskId, existing.id)
      focusBrowser(taskId, existing.id)
    } else {
      const title = artifacts.find((a) => a.url === url)?.title
      addTab(projectId, taskId, { withTab: tabId }, 'browser', { artifact: { chatTabId: tabId, url, title }, ...(isProjectPreview(url) ? { url } : {}), ...(title ? { title } : {}) })
    }
  }, [projects, projectId, taskId, tabId, artifacts, addTab, setActiveTab])
  // A republished artifact: its open tabs read the new local copy.
  const publishCounts = useRef<Map<string, number> | null>(null)
  useEffect(() => {
    const counts = new Map(artifacts.map((a) => [a.url, a.publishes]))
    const before = publishCounts.current
    publishCounts.current = counts
    if (!before) return
    // Open only new calls during a live turn, never a restored conversation.
    const newest = artifacts[0]
    if (newest && state.busy && visible && !before.has(newest.url) && (isLocalArtifact(newest.url) || isProjectPreview(newest.url))) {
      openArtifact(newest.url)
    }
    for (const [url, publishes] of counts) {
      if (publishes > (before.get(url) ?? publishes)) {
        window.dispatchEvent(new CustomEvent('artifact-republished', { detail: { chatTabId: tabId, url } }))
      }
    }
  }, [artifacts, tabId, visible, state.busy, openArtifact])
  // A link to one of this chat's artifacts opens the same way.
  const openChatLink = useCallback((url: string) => {
    if (artifacts.some((a) => a.url === url)) openArtifact(url)
    else openLink(url)
  }, [artifacts, openArtifact, openLink])
  // Fork: a sibling task with the conversation up to that message; you stay here.
  const [forking, setForking] = useState<string | null>(null)
  const canFork = (agent === 'claude' || agent === 'codex') && !sshConfig
  const [codexDialog, setCodexDialog] = useState<'skills' | 'import' | null>(null)
  const forkAt = useCallback((uuid: string) => {
    setForking(uuid)
    window.api.taskFork(projectId, taskId, tabId, uuid)
      .catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }))
      .then((result) => {
        if (!result.ok) {
          showToast(`Couldn't fork: ${result.error}`)
          return
        }
        const open = { label: 'Open', run: () => switchToTask(projectId, result.taskId) }
        showToast(result.sharesFolder
          ? `Forked to “${result.name}”. It shares this folder, so both agents edit the same files`
          : `Forked to “${result.name}”`, { action: open })
      })
      .finally(() => setForking(null))
  }, [projectId, taskId, tabId, switchToTask])
  const forkedFrom = useMemo(() => findTaskInProject(projects.find((p) => p.id === projectId), taskId)?.forkedFrom, [projects, projectId, taskId])
  const forkParentOpen = useMemo(() => !!forkedFrom && !!findTaskInProject(projects.find((p) => p.id === projectId), forkedFrom.taskId), [projects, projectId, forkedFrom])
  const openExternal = useCallback((url: string) => {
    void window.api.openExternal(url).catch(reportError)
  }, [reportError])

  const rootRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!visible || !rootRef.current) return
    return bindSecretBlocks(rootRef.current, name => window.api.chatRevealSecret(tabId, name),
      () => showToast('This secret is unavailable in this chat.'))
  }, [tabId, visible, compact, folded])
  const find = useChatFind({
    tabId,
    items: state.items,
    busy: state.busy,
    background: backgroundTasks.length > 0,
    visible,
    rootRef,
    scrollRef,
    onScrollAway: () => { stickRef.current = false }
  })

  const foldPrompt = (): void => {
    if (document.activeElement instanceof HTMLElement && rootRef.current?.contains(document.activeElement)) document.activeElement.blur()
    setPromptOpen(false)
  }

  const hasPills = Object.keys(tasks).length > 0 || artifacts.length > 0 || find.open
  const empty = state.items.length === 0 && !state.busy
  const starting = state.process === 'starting' && state.items.length === 0

  return (
    <div
      ref={rootRef}
      data-chat-tab={tabId}
      className={compact ? 'absolute inset-x-0 bottom-0 max-h-[75%] flex-col drop-shadow-[0_8px_24px_rgba(0,0,0,0.22)]' : 'absolute inset-0 pr-2 flex-col bg-bg'}
      style={{ display: visible ? 'flex' : 'none' }}
      data-compact={compact || undefined}
      onKeyDownCapture={() => noteAgentTabTyped(taskId, tabId)}
      onKeyDown={(e) => {
        // Esc in the open prompt folds it; the next one leaves Focus (`DeskTaskBody`).
        if (!compact || folded || e.key !== 'Escape' || e.defaultPrevented) return
        e.preventDefault()
        foldPrompt()
      }}
      onClick={(e) => { if (handleCodeCopyClick(e.target) || handleCodeRunClick(e.target, command => runCode(e.target, command))) e.preventDefault() }}
      onContextMenu={openContextMenu}
    >
      {visible && review?.tabId === tabId && <MaskedRunDialog command={review.command}
        onCancel={() => setReview(null)}
        onRun={() => {
          setReview(null)
          markTaskInteracted(projectId, taskId, 'chat')
          stickRef.current = true
          void window.api.chatRunReviewed(tabId, review.token).catch(reportError)
        }} />}
      {/* The list's 8px scrollbar sits in the tab's right padding, so the messages and the
          composer center in the same width and their edges line up. */}
      <div className="flex-1 min-h-0 relative -mr-2" hidden={compact}>
        <div className="absolute top-2 right-3 z-(--z-sticky) flex items-start gap-1.5">
          <ArtifactIndicator artifacts={artifacts} onOpen={openArtifact} onOpenExternal={openExternal} />
          <TaskIndicator tasks={tasks} onStop={stopTask} onBackground={backgroundTask} onJump={jumpToTool} canJump={canJump} />
          {find.open && <ChatFindBar find={find} />}
        </div>
        <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto [scrollbar-gutter:stable] relative">
          {/* Room for the pills so they never cover the first message. */}
          <div className={`max-w-[860px] mx-auto px-5 pb-3 ${hasPills ? 'pt-11' : 'pt-4'}`}>
            {empty ? (
              <div className="pt-[18vh] flex flex-col items-center text-center select-none">
                <div className="ui-rise-in size-11 mb-4 rounded-2xl flex items-center justify-center bg-surface-2 border border-border text-xl text-text shadow-(--shadow-raise)" aria-hidden="true">&#10022;</div>
                <div className="text-lg font-semibold tracking-[-0.01em] text-text">{starting ? `Starting ${features.label}…` : `What should ${features.label} work on?`}</div>
                {(() => {
                  const dir = projectDir || sshConfig?.remoteDir || '~'
                  const name = dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir
                  return (
                    <div className="mt-2.5 max-w-full inline-flex items-center gap-1.5 h-6 px-2 rounded-md bg-sel text-xs text-text-muted font-mono" title={dir}>
                      <FolderOpen size={12} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">{name}</span>
                    </div>
                  )
                })()}
              </div>
            ) : (
              <>
              {forkedFrom && (
                <div className="mb-3 flex items-center gap-1.5 min-w-0 text-xs text-text-subtle" data-find-skip data-testid="chat-forked-from">
                  <GitFork size={12} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    Forked from{' '}
                    {forkParentOpen
                      ? <button type="button" className="p-0 border-0 bg-transparent text-xs text-text-muted underline decoration-dotted underline-offset-2 cursor-pointer hover:text-text" onClick={() => switchToTask(projectId, forkedFrom.taskId)}>“{forkedFrom.name}”</button>
                      : <>“{forkedFrom.name}”</>}
                    {forkedFrom.excerpt && <> at: “{forkedFrom.excerpt}”</>}
                  </span>
                </div>
              )}
              <Timeline
                items={state.items}
                busy={state.busy}
                compacting={state.compacting}
                waiting={state.pending.length > 0}
                turnStartedAt={state.turnStartedAt}
                onOpenLink={openChatLink}
                taskTools={taskTools}
                focus={focus}
                folded
                backgroundTasks={backgroundTasks}
                onStopTask={stopTask}
                reveal={find.reveal}
                onFork={canFork ? forkAt : undefined}
                forking={forking}
                agentLabel={features.label}
                openTask={openTask}
              />
              </>
            )}
          </div>
        </div>
      </div>
      {/* Capped at half the tab so a tall prompt card can't push the conversation out of
          view: the prompt stack is what gives (its cards scroll inside); the composer keeps its size. */}
      {folded && <FocusPill items={state.items} busy={state.busy} waiting={state.pending.length > 0} hasDraft={hasDraft || selections.length > 0} label={features.label} onOpen={() => setPromptOpen(true)} />}
      <div className={`max-w-[860px] w-full min-h-0 mx-auto px-5 pb-3 flex-col gap-2 relative ${folded ? 'hidden' : 'flex'} ${compact ? 'pointer-events-auto' : 'max-h-[50%]'}`}>
        {compact && (
          <button
            type="button"
            className="self-end shrink-0 h-6 px-2.5 inline-flex items-center gap-1 rounded-full border-[0.5px] border-border bg-surface-2 text-xs text-text-muted shadow-pop cursor-pointer hover:text-text"
            title="Fold the prompt, so the page shows in full"
            onClick={foldPrompt}
          >
            <ChevronDown size={11} aria-hidden="true" /> Fold
          </button>
        )}
        {compact && <FocusReplyCard items={state.items} busy={state.busy} label={features.label} onOpenLink={openChatLink} />}
        {!atBottom && !compact && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute -top-9 left-1/2 -translate-x-1/2 h-6 px-2.5 inline-flex items-center gap-1 rounded-full border-[0.5px] border-border bg-surface-2 text-xs text-text-muted shadow-pop cursor-pointer hover:text-text"
          >
            <ArrowDown size={11} /> Latest
          </button>
        )}
        {attachError && (
          <div className="text-sm text-danger rounded-md border border-[color-mix(in_srgb,var(--color-danger)_35%,transparent)] px-2 py-1">{attachError}</div>
        )}
        {state.pending.length > 0 && (
          <div className="min-h-0 flex flex-col gap-2">
            {state.pending.map((prompt) => (
              <PromptCard key={prompt.id} prompt={prompt} agent={agent} permissionMode={state.info.permissionMode} autoReview={state.info.autoReview} onRespond={(response) => respond(prompt.id, response)} />
            ))}
          </div>
        )}
        {coldCache && <ColdCacheNotice cache={coldCache} onDismiss={() => setDismissedCache(coldCache)} />}
        {state.login && (
          <LoginCard
            login={state.login}
            onSubmitCode={(code) => { void window.api.chatLoginCode(tabId, code).catch(reportError) }}
            onRetry={login}
            onOpenUrl={(url) => { void window.api.openExternal(url).catch(reportError) }}
            onDismiss={() => { void window.api.chatLoginDismiss(tabId) }}
          />
        )}
        {side && <SideQuestion side={side} onDismiss={() => setSide(null)} onOpenLink={openLink} />}
        {state.queue && (
          <QueuedMessages
            queue={state.queue}
            busy={state.busy}
            label={features.label}
            onOp={(op) => { void window.api.chatQueue(tabId, op).catch(reportError) }}
          />
        )}
        {agent === 'codex' && (
          <CodexStatusStrip
            goal={state.info.goal}
            onCommand={(text) => { void window.api.chatSend(tabId, text).catch(reportError) }}
          />
        )}
        <Composer
          agent={agent}
          onCodexDialog={setCodexDialog}
          busy={state.busy}
          disabled={!!frozen}
          {...(frozen ? { disabledReason: `${frozen}. Prompts wait until it is there.` } : {})}
          info={state.info}
          usage={state.usage}
          models={state.models}
          commands={commands}
          loadFiles={loadFiles}
          onSend={send}
          onSideQuestion={askSideQuestion}
          onBash={runBash}
          onPermissions={() => setPermissionsOpen(true)}
          onPlugins={() => setPluginsOpen(true)}
          onLogin={login}
          onLogout={logout}
          onStop={() => { void window.api.chatInterrupt(tabId) }}
          onSetModel={(model) => { void window.api.chatSetModel(tabId, model) }}
          onSetMode={(mode) => { void window.api.chatSetMode(tabId, mode) }}
          onSetEffort={(effort) => { void window.api.chatSetEffort(tabId, effort) }}
          onOpenInTerminal={openInTerminal}
          focusSignal={visible && (compact ? !folded : !fromCompose)}
          onDraftChange={setHasDraft}
          tabId={tabId}
        />
      </div>
      <LinkContextMenu menu={linkMenu} onClose={() => setLinkMenu(null)} onOpenInApp={openChatLink} />
      {serverId && <ServerOfflineOverlay serverId={serverId} />}
      {serverId && cliEntry && cliGate.state === 'missing' && (
        <AgentCliMissing serverId={serverId} agent={agent} entry={cliEntry} projectId={projectId} taskId={taskId} tabId={tabId} />
      )}
      {permissionsOpen && agent === 'codex' && <CodexPermissionsDialog tabId={tabId} onClose={() => setPermissionsOpen(false)} />}
      {pluginsOpen && agent === 'codex' && <CodexPluginsDialog tabId={tabId} onClose={() => setPluginsOpen(false)} />}
      {permissionsOpen && agent === 'claude' && features.permissionsEditor && (
        <PermissionsDialog
          cwd={sshConfig ? null : projectDir}
          projectId={projectId}
          permissionMode={state.info.permissionMode}
          onClose={() => setPermissionsOpen(false)}
          onOpenInTerminal={openInTerminal}
        />
      )}
      {codexDialog === 'skills' && agent === 'codex' && (
        <CodexSkillsDialog tabId={tabId} onPick={(mention) => queueAgentInsert(tabId, mention)} onClose={() => setCodexDialog(null)} />
      )}
      {codexDialog === 'import' && agent === 'codex' && <CodexImportDialog tabId={tabId} onClose={() => setCodexDialog(null)} />}
      {pluginsOpen && agent === 'claude' && features.plugins && (
        <PluginsDialog
          tabId={tabId}
          cwd={sshConfig ? null : projectDir}
          projectId={projectId}
          onClose={() => setPluginsOpen(false)}
          onOpenInTerminal={openInTerminal}
        />
      )}
    </div>
  )
}
