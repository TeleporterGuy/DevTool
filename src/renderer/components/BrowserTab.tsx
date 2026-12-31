import React, { useState, useRef, useEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ArrowRight, Ellipsis, Globe, RotateCw, TriangleAlert, Wrench } from 'lucide-react'
import { useApp } from '../context/AppContext'
import type { SshConfig } from '../../shared/types'
import { BLANK_BROWSER_URL, normalizeBrowserUrl } from '../browserUrl'
import { formatShortcutForApp } from '../../shared/shortcut-label'
import LinkContextMenu, { type LinkMenuState } from './LinkContextMenu'
import { useServerStatus } from '../serversState'
import ContextMenu, { type ContextMenuItem } from './ui/ContextMenu'
import { projectSnapshot } from './projectSnapshot'
import { ShareArtifact } from './ShareArtifact'
import { addSelection, selectionFromMessage } from './artifactSelections'
import { isLocalArtifact, isProjectPreview, STANDALONE_PARTITION, ARTIFACT_COPY_PARTITION, ARTIFACT_PARTITION, artifactPreviewKey, artifactPreviewUrl, isArtifactPreviewUrl, type ArtifactPreviewFile } from '../../shared/artifact-preview'
import type { Tab } from '../../shared/types'

interface Props {
  tabId: string
  visible: boolean
  initialUrl?: string
  projectId: string
  taskId: string
  sshConfig?: SshConfig
  /** A DevTool server's project: pages load through that server, so `localhost` is the server. */
  serverId?: string
  /** A chat's Artifact page: shown from its local files, or published on claude.ai. */
  artifact?: Tab['artifact']
  /**
   * Set when the task view has a bar above this tab: an artifact puts its controls
   * there instead of a second bar (null until the bar is up, or while hidden).
   */
  barSlot?: HTMLElement | null
}

const iconBtn = 'inline-flex items-center justify-center size-7 bg-transparent border-0 text-text-muted cursor-pointer rounded-md hover:bg-surface-3 hover:text-text transition-colors duration-(--motion-fast)'
const toolbarBtn = 'bg-transparent border-0 text-text-muted cursor-pointer px-2 py-1 rounded-md text-sm whitespace-nowrap hover:bg-surface-3 hover:text-text transition-colors duration-(--motion-fast)'

/** An artifact tab opens on its local copy unless it was left on a web page (the published one). */
function artifactStartUrl(artifact: NonNullable<Tab['artifact']>, initialUrl: string | undefined): string {
  if (isLocalArtifact(artifact.url)) return artifact.url
  return initialUrl && /^https?:\/\//.test(initialUrl) ? initialUrl : artifactPreviewUrl(artifactPreviewKey(artifact.url))
}

/** Read the artifact's local copy from the chat's host and hand it to this desktop to serve. */
async function loadArtifactCopy(artifact: NonNullable<Tab['artifact']>): Promise<string> {
  const paths = await window.api.chatArtifactManifest(artifact.chatTabId, artifact.url)
  const files: ArtifactPreviewFile[] = await Promise.all(paths.map((path) => window.api.chatArtifactFile(artifact.chatTabId, artifact.url, path)))
  return window.api.artifactPreviewLoad(artifactPreviewKey(artifact.url), files)
}

/** By scheme and host: `origin` is "null" for the artifact scheme. */
function sameOrigin(a: string, b: string): boolean {
  try {
    const [x, y] = [new URL(a), new URL(b)]
    return x.protocol === y.protocol && x.host === y.host
  } catch { return false }
}

function ipcMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
}

export default function BrowserTab({ tabId, visible, initialUrl, projectId, taskId, sshConfig, serverId, artifact: artifactProp, barSlot }: Props): React.ReactElement {
  const { updateTabUrl, browserZoomFactor, markTaskInteracted, addTab, setActiveTab } = useApp()
  const local = !!artifactProp && isLocalArtifact(artifactProp.url)
  const artifact = local || artifactProp?.url.startsWith('https://claude.ai/') ? artifactProp : undefined
  const [url, setUrl] = useState(artifact ? artifactStartUrl(artifact, initialUrl) : (initialUrl || BLANK_BROWSER_URL))
  const [inputUrl, setInputUrl] = useState(url)
  /** The main frame's last load: in flight, or failed (connection refused, DNS…), so the page isn't just blank. */
  const [sharing, setSharing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<{ url: string; description: string; code: number } | null>(null)
  const [devToolsOpen, setDevToolsOpen] = useState(false)
  const [proxyEnabled, setProxyEnabled] = useState(!!sshConfig)
  const [proxyLoading, setProxyLoading] = useState(false)
  // A server project's tab never loads before its session goes through the server.
  const [proxyReady, setProxyReady] = useState(!!artifact || (!sshConfig && !serverId))
  /** The local copy: being read, served, or why it can't be shown. */
  const [copy, setCopy] = useState<{ state: 'idle' | 'loading' | 'ready' } | { state: 'error'; error: string }>({ state: 'idle' })
  const [serverProxyError, setServerProxyError] = useState<string | null>(null)
  const [serverProxyAttempt, setServerProxyAttempt] = useState(0)
  const server = useServerStatus(serverId)
  const serverName = server?.name ?? 'the server'
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null)
  const closeMoreMenu = useCallback(() => setMoreMenu(null), [])
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null)
  const webviewRef = useRef<Electron.WebviewTag>(null)
  // Lazy like terminals: hidden tabs (e.g. restored at startup) don't load their page
  // until first shown, then stay mounted so the page keeps its state.
  const [activated, setActivated] = useState(visible)
  if (visible && !activated) setActivated(true)

  const handleOpenLinkInApp = useCallback((targetUrl: string) => {
    addTab(projectId, taskId, { withTab: tabId }, 'browser', { url: targetUrl })
  }, [addTab, projectId, taskId, tabId])

  // Artifact tabs load claude.ai or a local copy, never the project's network.
  const isRemote = !!sshConfig && !artifact
  const isServer = !!serverId && !artifact
  const showingCopy = !!artifact && isArtifactPreviewUrl(url)
  // A webview keeps its first session, so switching copy ↔ published remounts it (keyed below).
  const partition = local ? STANDALONE_PARTITION : artifact
    ? (showingCopy ? ARTIFACT_COPY_PARTITION : ARTIFACT_PARTITION)
    : isRemote || isServer ? `persist:browser-${projectId}` : undefined

  /** (Re)read the local copy, then show it; a reload picks up what Claude published since. */
  const showCopy = useCallback(async () => {
    if (!artifact) return
    setCopy({ state: 'loading' })
    try {
      const previewUrl = await loadArtifactCopy(artifact)
      setCopy({ state: 'ready' })
      setUrl(previewUrl)
      setInputUrl(previewUrl)
      updateTabUrl(projectId, taskId, tabId, previewUrl)
      const webview = webviewRef.current
      if (webview && webview.getURL() === previewUrl) webview.reload()
    } catch (err) {
      setCopy({ state: 'error', error: ipcMessage(err) })
      // Shown in place of the page, with the way back to the published one.
      const previewUrl = artifactPreviewUrl(artifactPreviewKey(artifact.url))
      setUrl(previewUrl)
      setInputUrl(previewUrl)
    }
  }, [artifact, projectId, taskId, tabId, updateTabUrl])

  // A tab restored on its local copy reads it again on first view: main forgets copies on quit.
  useEffect(() => {
    if (activated && showingCopy && copy.state === 'idle') void showCopy()
  }, [activated, showingCopy, copy.state, showCopy])

  // The webview mounts late (first view, or once a remote proxy is ready) and
  // again when its session changes, so effects that bind to it re-run on
  // `webviewMounted` and `partition`.
  const copyPending = showingCopy && copy.state !== 'ready'
  const webviewMounted = activated && proxyReady && !copyPending

  useEffect(() => {
    const webview = webviewRef.current
    if (!webviewMounted || !webview) return

    const handleNavigation = () => {
      markTaskInteracted(projectId, taskId)
      const newUrl = webview.getURL()
      setUrl(newUrl)
      setInputUrl(newUrl)
      updateTabUrl(projectId, taskId, tabId, newUrl)
    }

    webview.addEventListener('did-navigate', handleNavigation)
    webview.addEventListener('did-navigate-in-page', handleNavigation)

    const handleStart = () => { setLoading(true); setLoadError(null) }
    const handleStop = () => setLoading(false)
    const handleFail = (e: Event) => {
      const { errorCode, errorDescription, validatedURL, isMainFrame } = e as Electron.DidFailLoadEvent
      // -3 (ABORTED) is a navigation replaced by another, not a failure.
      if (!isMainFrame || errorCode === -3) return
      setLoading(false)
      setLoadError({ url: validatedURL, description: errorDescription || 'The page did not load.', code: errorCode })
    }
    webview.addEventListener('did-start-loading', handleStart)
    webview.addEventListener('did-stop-loading', handleStop)
    webview.addEventListener('did-fail-load', handleFail)

    const handleContextMenu = (e: Event) => {
      const { linkURL, x, y } = (e as Electron.ContextMenuEvent).params
      if (!linkURL) return
      e.preventDefault()
      const rect = webview.getBoundingClientRect()
      setLinkMenu({ url: linkURL, x: rect.left + x, y: rect.top + y })
    }
    webview.addEventListener('context-menu', handleContextMenu)

    return () => {
      webview.removeEventListener('did-navigate', handleNavigation)
      webview.removeEventListener('did-navigate-in-page', handleNavigation)
      webview.removeEventListener('did-start-loading', handleStart)
      webview.removeEventListener('did-stop-loading', handleStop)
      webview.removeEventListener('did-fail-load', handleFail)
      webview.removeEventListener('context-menu', handleContextMenu)
    }
  }, [webviewMounted, partition, projectId, taskId, tabId, updateTabUrl, markTaskInteracted])

  useEffect(() => {
    const handleReload = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (detail?.tabId === tabId) {
        // The local copy reloads from what Claude published, like the toolbar's Reload.
        if (showingCopy) void showCopy()
        else webviewRef.current?.reload()
      }
    }
    window.addEventListener('reload-browser-tab', handleReload)
    return () => window.removeEventListener('reload-browser-tab', handleReload)
  }, [tabId, showingCopy, showCopy])

  useEffect(() => {
    const webview = webviewRef.current
    if (!webviewMounted || !webview || !artifactProp || !visible) return
    const project = isProjectPreview(artifactProp.url)
    if (!local && !project) return
    const installProjectBridge = () => {
      if (!project || webview.getURL() !== artifactProp.url) return
      void webview.executeJavaScript(`window.devtool ??= {select(label, group = '') {
        if (navigator.userActivation.isActive) console.log('devtool-select:' + JSON.stringify({label, group}))
      }}; void 0`).catch(() => {})
    }
    if (project) webview.addEventListener('dom-ready', installProjectBridge)
    const handleSelection = (event: Electron.ConsoleMessageEvent) => {
      if (webview.getURL() !== artifactProp.url) return
      const choice = selectionFromMessage(event.message, artifactProp.url, artifactProp.title ?? webview.getTitle())
      if (!choice) return
      addSelection(artifactProp.chatTabId, choice)
      setActiveTab(projectId, taskId, artifactProp.chatTabId)
    }
    webview.addEventListener('console-message', handleSelection)
    return () => {
      webview.removeEventListener('console-message', handleSelection)
      webview.removeEventListener('dom-ready', installProjectBridge)
    }
  }, [webviewMounted, visible, local, artifactProp, projectId, taskId, setActiveTab])

  // Claude published the artifact again: a tab on its local copy shows the new one.
  useEffect(() => {
    if (!artifact) return
    const handleRepublished = (e: Event) => {
      const detail = (e as CustomEvent<{ chatTabId: string; url: string }>).detail
      if (detail?.chatTabId === artifact.chatTabId && detail.url === artifact.url && showingCopy && activated) void showCopy()
    }
    window.addEventListener('artifact-republished', handleRepublished)
    return () => window.removeEventListener('artifact-republished', handleRepublished)
  }, [artifact, showingCopy, activated, showCopy])

  // Apply browser zoom factor
  useEffect(() => {
    const webview = webviewRef.current
    if (!webviewMounted || !webview) return
    const applyZoom = () => {
      try { webview.setZoomFactor(browserZoomFactor) } catch {}
    }
    applyZoom()
    webview.addEventListener('dom-ready', applyZoom)
    return () => { webview.removeEventListener('dom-ready', applyZoom) }
  }, [webviewMounted, partition, browserZoomFactor])

  // Initialize SOCKS proxy for remote projects, on first view only
  useEffect(() => {
    if (!isRemote || !activated) return

    let cancelled = false

    const waitForSsh = async (): Promise<boolean> => {
      // Poll SSH status — on app restore SSH may be 'disconnected' briefly before
      // the connection starts, so don't give up on the first 'disconnected'.
      for (let i = 0; i < 50; i++) {
        if (cancelled) return false
        const sshStatus = await window.api.sshStatus(projectId)
        if (sshStatus === 'connected') return true
        await new Promise(r => setTimeout(r, 200))
      }
      return false
    }

    const initProxy = async () => {
      try {
        // Wait for SSH to connect before setting up proxy
        const sshReady = await waitForSsh()
        if (cancelled || !sshReady) {
          setProxyEnabled(false)
          setProxyReady(true)
          return
        }

        const status = await window.api.socksProxyStatus(projectId)
        if (cancelled) return

        if (status.enabled && status.port) {
          // Proxy already running — use it
          setProxyEnabled(true)
          setProxyReady(true)
        } else if (status.enabled === false) {
          // User explicitly disabled — respect that choice
          setProxyEnabled(false)
          setProxyReady(true)
        } else {
          // First browser tab for this project — enable proxy by default
          setProxyLoading(true)
          await window.api.socksProxyEnable(projectId, sshConfig!)
          if (cancelled) return
          setProxyEnabled(true)
          setProxyReady(true)
          setProxyLoading(false)
          // Kick the webview after it mounts — the initial src load can get stuck
          // when the partition session was just configured.
          setTimeout(() => { if (!cancelled) webviewRef.current?.reload() }, 100)
        }
      } catch {
        if (cancelled) return
        // Proxy failed — fall back to direct
        setProxyEnabled(false)
        setProxyReady(true)
        setProxyLoading(false)
      }
    }

    void initProxy()
    return () => { cancelled = true }
  }, [isRemote, activated, projectId])

  // A server project's tab: main points the project's session at that server's
  // authenticated proxy (each connection dialled from the server) and holds it for
  // this tab. No direct fallback: `localhost` here must never be this computer.
  useEffect(() => {
    if (!serverId || !activated) return
    let cancelled = false
    setServerProxyError(null)
    window.api.serverBrowserProxy(projectId, tabId).then(
      () => { if (!cancelled) setProxyReady(true) },
      (err: unknown) => {
        if (cancelled) return
        const raw = err instanceof Error ? err.message : String(err)
        setServerProxyError(raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, ''))
      }
    )
    return () => {
      cancelled = true
      void window.api.serverBrowserProxyRelease(projectId, tabId).catch(() => {})
    }
  }, [serverId, activated, projectId, tabId, serverProxyAttempt])

  // Listen for proxy status changes (cross-tab sync)
  useEffect(() => {
    if (!isRemote) return

    const cleanup = window.api.onSocksProxyStatusChanged((changedProjectId, enabled) => {
      if (changedProjectId === projectId) {
        setProxyEnabled(enabled)
      }
    })

    return cleanup
  }, [isRemote, projectId])

  const navigate = (targetUrl: string) => {
    const normalized = normalizeBrowserUrl(targetUrl)
    setUrl(normalized)
    setInputUrl(normalized)
    updateTabUrl(projectId, taskId, tabId, normalized)
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      navigate(inputUrl)
    }
  }

  const handleProxyToggle = async () => {
    if (proxyLoading || !sshConfig) return
    setProxyLoading(true)
    try {
      if (proxyEnabled) {
        await window.api.socksProxyDisable(projectId)
      } else {
        await window.api.socksProxyEnable(projectId, sshConfig)
      }
      webviewRef.current?.reload()
    } catch {
      // Toggle failed — state will be updated by the status listener
    } finally {
      setProxyLoading(false)
    }
  }

  const toggleDevTools = (): void => {
    if (devToolsOpen) webviewRef.current?.closeDevTools()
    else webviewRef.current?.openDevTools()
    setDevToolsOpen(!devToolsOpen)
  }

  const reloadBtn = <button type="button" className={iconBtn} onClick={() => { if (showingCopy) void showCopy(); else webviewRef.current?.reload() }} title={`Reload (${formatShortcutForApp('CmdOrCtrl+R')})`} aria-label="Reload"><RotateCw size={14} className={loading ? 'animate-spin [animation-duration:1.2s] motion-reduce:animate-none' : ''} /></button>
  // Off its own site the page needs its address in view, so it gets the full bar back.
  const atHome = !!artifactProp && (showingCopy || sameOrigin(url, artifactProp.url))
  const inTaskBar = atHome && barSlot !== undefined
  const moreItems: ContextMenuItem[] = inTaskBar ? [
    { label: 'Back', onSelect: () => webviewRef.current?.goBack() },
    { label: 'Forward', onSelect: () => webviewRef.current?.goForward() },
    ...(artifact && !local ? [showingCopy
      ? { label: 'Open the published page', onSelect: () => navigate(artifact.url), dividerBefore: true }
      : { label: 'Show the local copy', onSelect: () => void showCopy(), dividerBefore: true }] : []),
    ...(isRemote ? [{
      label: proxyEnabled ? 'Connect directly' : 'Route through the remote host',
      onSelect: () => void handleProxyToggle(),
      disabled: proxyLoading,
      dividerBefore: true
    }] : []),
    { label: devToolsOpen ? 'Close DevTools' : 'Open DevTools', onSelect: toggleDevTools, shortcut: 'CmdOrCtrl+Alt+I', dividerBefore: true }
  ] : []

  return (
    <div className="w-full h-full flex flex-col" style={{ display: visible ? 'flex' : 'none' }}>
      {inTaskBar && barSlot && visible && createPortal(
        <>
          {reloadBtn}
          <button type="button" className={toolbarBtn} onClick={() => setSharing(true)}>Share</button>
          <button
            type="button"
            className={iconBtn}
            title="More"
            aria-label="More"
            aria-haspopup="menu"
            aria-expanded={!!moreMenu}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              setMoreMenu({ x: rect.left, y: rect.bottom + 4 })
            }}
          >
            <Ellipsis size={15} />
          </button>
        </>, barSlot
      )}
      {inTaskBar && createPortal(<ContextMenu menu={visible ? moreMenu : null} items={moreItems} onClose={closeMoreMenu} />, document.body)}
      {artifactProp && sharing && visible && <ShareArtifact
        key={artifactProp.url}
        artifact={artifactProp}
        ready={webviewMounted && !loading && !loadError && (!!artifact && !local || url === artifactProp.url)}
        snapshot={() => projectSnapshot(webviewRef.current, artifactProp.url)}
        capture={async () => {
          const view = webviewRef.current
          if (!view) throw new Error('Wait for the preview to load.')
          return (await view.capturePage()).toDataURL()
        }}
        close={() => setSharing(false)}
      />}
      {!inTaskBar && <div className="flex items-center gap-1 px-2 py-1 bg-surface-2 border-b-[0.5px] border-border">
        <button type="button" className={iconBtn} onClick={() => webviewRef.current?.goBack()} title="Back" aria-label="Back"><ArrowLeft size={15} /></button>
        <button type="button" className={iconBtn} onClick={() => webviewRef.current?.goForward()} title="Forward" aria-label="Forward"><ArrowRight size={15} /></button>
        {reloadBtn}
        <div className="flex-1 flex items-center relative">
          {isRemote && proxyEnabled && <span className="absolute right-2 bg-accent text-accent-ink text-2xs font-semibold px-1.5 py-px rounded-sm uppercase tracking-wider pointer-events-none z-(--z-sticky)">Remote</span>}
          {isServer && proxyReady && (
            <span
              className="absolute right-2 bg-accent text-accent-ink text-2xs font-semibold px-1.5 py-px rounded-sm tracking-wider pointer-events-none z-(--z-sticky) max-w-[40%] truncate"
              title={`Pages load through ${serverName}: localhost is ${serverName}`}
            >
              via {serverName}
            </span>
          )}
          <input
            readOnly={local}
            aria-label={local ? 'Artifact' : 'Address'}
            placeholder="Type a URL, e.g. localhost:3000"
            className="flex-1 bg-field text-text border border-control px-2 h-(--ctl-h-sm) rounded-md text-sm outline-none placeholder:text-text-subtle focus:border-border-focus focus:shadow-focus"
            value={local && atHome ? artifactProp?.title ?? inputUrl : inputUrl}
            onChange={(e) => setInputUrl(e.target.value)}
            onKeyDown={local ? undefined : handleKeyDown}
            spellCheck={false}
          />
        </div>
        {artifactProp && (
          <button type="button" className={toolbarBtn} onClick={() => setSharing(true)}>Share</button>
        )}
        {artifact && !local && (showingCopy ? (
          <button
            className={toolbarBtn}
            onClick={() => navigate(artifact.url)}
            title="Open the published page on claude.ai, with its shared data and comments (needs a claude.ai sign-in once)"
          >
            Published
          </button>
        ) : (
          <button
            className={toolbarBtn}
            onClick={() => void showCopy()}
            title="Show the page from the files Claude published, without claude.ai"
          >
            Local copy
          </button>
        ))}
        {isRemote && (
          <button
            type="button"
            aria-label="Route through the remote host"
            aria-pressed={proxyEnabled}
            className={[iconBtn, 'disabled:opacity-40 disabled:cursor-not-allowed', proxyEnabled ? 'text-info' : ''].join(' ').trim()}
            onClick={() => void handleProxyToggle()}
            disabled={proxyLoading}
            title={proxyEnabled ? 'Routing through remote host (click to use direct)' : 'Direct connection (click to route through remote host)'}
          >
            <Globe size={14} />
          </button>
        )}
        <button
          type="button"
          aria-label="DevTools"
          aria-pressed={devToolsOpen}
          className={[iconBtn, devToolsOpen ? 'bg-sel text-text' : ''].join(' ').trim()}
          onClick={toggleDevTools}
          title={`Toggle DevTools (${formatShortcutForApp('CmdOrCtrl+Alt+I')})`}
        >
          <Wrench size={14} />
        </button>
      </div>}
      <div className="flex-1 flex flex-col overflow-hidden relative">
        {loading && <div className="absolute top-0 inset-x-0 h-0.5 z-(--z-sticky) overflow-hidden" aria-hidden="true"><div className="h-full w-1/3 bg-info animate-pulse" /></div>}
        {loadError && !copyPending && proxyReady && (
          <div className="absolute inset-0 z-(--z-sticky) flex flex-col items-center justify-center gap-3 px-6 text-center bg-bg" role="alert" data-testid="browser-load-error">
            <span className="size-10 rounded-full flex items-center justify-center bg-[color-mix(in_srgb,var(--color-danger)_14%,transparent)] text-danger" aria-hidden="true"><TriangleAlert size={18} /></span>
            <div className="text-md font-semibold text-text">Couldn&apos;t load this page</div>
            <div className="text-sm text-text-muted max-w-[420px] break-all font-mono">{loadError.url}</div>
            <div className="text-sm text-text-muted">{loadError.description}{loadError.code ? ` (${loadError.code})` : ''}. Is the server running?</div>
            <button
              type="button"
              className="h-(--ctl-h) px-3 rounded-md border border-border bg-field text-sm text-text cursor-pointer hover:bg-surface-3"
              onClick={() => { setLoadError(null); webviewRef.current?.reload() }}
            >
              Try again
            </button>
          </div>
        )}
        {!activated ? null : copyPending ? (
          copy.state === 'error' ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 px-4 text-center text-text-muted text-base" role="alert">
              <div>Can&apos;t show the local copy: {copy.error}</div>
              <div className="flex gap-2">
                <button
                  className="bg-transparent border border-border text-text cursor-pointer px-2 py-1 rounded-md text-sm hover:bg-surface-3"
                  onClick={() => void showCopy()}
                >
                  Try again
                </button>
                {!local && <button
                  className="bg-transparent border border-border text-text cursor-pointer px-2 py-1 rounded-md text-sm hover:bg-surface-3"
                  onClick={() => { setCopy({ state: 'idle' }); navigate(artifact!.url) }}
                >
                  Open published version
                </button>}
              </div>
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center text-text-muted text-base">Loading the local copy…</div>
          )
        ) : proxyReady ? (
          <webview
            key={partition ?? 'default'}
            ref={webviewRef}
            src={url}
            // A page that sets no background is white in every browser; the guest is transparent by default,
            // which put such a page's black text on the dark app.
            className={`flex-1 w-full h-full ${url === BLANK_BROWSER_URL ? '' : 'bg-white'}`}
            // Guest pages are a real browser for the agent — not a Node process.
            webpreferences="contextIsolation=yes, nodeIntegration=no, sandbox=yes, webSecurity=yes"
            {...(partition ? { partition } : {})}
          />
        ) : serverProxyError ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 text-text-muted text-base" role="alert">
            <div>Can&apos;t route this tab through {serverName}: {serverProxyError}</div>
            <button
              className="bg-transparent border border-border text-text cursor-pointer px-2 py-1 rounded-md text-sm hover:bg-surface-3"
              onClick={() => setServerProxyAttempt((n) => n + 1)}
            >
              Try again
            </button>
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center text-text-muted text-base">{isServer ? `Connecting through ${serverName}...` : 'Connecting to remote host...'}</div>
        )}
      </div>
      <LinkContextMenu
        menu={linkMenu}
        onClose={() => setLinkMenu(null)}
        onOpenInApp={handleOpenLinkInApp}
      />
    </div>
  )
}
