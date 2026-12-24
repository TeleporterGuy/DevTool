import React, { useEffect, useState } from 'react'
import { validExternalMcpPort, type ExternalMcpMode, type ExternalMcpState } from '../../../shared/external-mcp'
import { Field, FormGroup, Group, GroupRow, HelperText, InlineConfirm, LinkBtn, SegCtl, SetBlock, Switch } from '../ui'

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (\w+Error: )?/, '')
}

/** Main's state, live: loaded once and kept current by `external-mcp-state-changed`. */
function useExternalMcpState(): [ExternalMcpState | null, (state: ExternalMcpState) => void] {
  const [state, setState] = useState<ExternalMcpState | null>(null)
  useEffect(() => {
    let alive = true
    const unsubscribe = window.api.onExternalMcpStateChanged((next) => { if (alive) setState(next) })
    void window.api.externalMcpGetState()
      .then((next) => { if (alive) setState(prev => prev ?? next) })
      .catch(() => {})
    return () => {
      alive = false
      unsubscribe()
    }
  }, [])
  return [state, setState]
}

const modeOptions = [
  { value: 'default', label: 'Ask' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'auto', label: 'Auto' }
] as const

function modeHelp(mode: ExternalMcpMode): string {
  switch (mode) {
    case 'auto': return 'Agents work without asking and run on Autopilot: when a task finishes, DevTool lands its work into its stream as one commit and closes it.'
    case 'acceptEdits': return 'Agents edit files freely and ask you in DevTool before anything else. Finished tasks stay open for you.'
    default: return 'Agents ask you in DevTool before editing or running anything. Finished tasks stay open for you.'
  }
}

function statusLine(state: ExternalMcpState): { dot: string; text: string } {
  if (!state.enabled) return { dot: 'bg-status-exited', text: 'Off' }
  if (state.status === 'listening') return { dot: 'bg-ssh-connected', text: `Listening on 127.0.0.1:${state.port}` }
  if (state.status === 'error') return { dot: 'bg-ssh-disconnected', text: state.error ?? 'Not listening' }
  return { dot: 'bg-ssh-connecting', text: 'Starting…' }
}

/**
 * Settings › MCP access: DevTool's MCP server for other apps on this computer
 * (Stem, Claude Desktop, any MCP client). The URL and the bearer token are
 * what such an app needs; the mode is what tasks it starts may do.
 */
export default function McpSettings(): React.ReactElement {
  const [state, setState] = useExternalMcpState()
  const [error, setError] = useState<string | null>(null)
  const [portDraft, setPortDraft] = useState<string | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)

  if (!state) return <div />

  const run = (action: () => Promise<ExternalMcpState>): void => {
    setError(null)
    void action().then(setState).catch((err: unknown) => setError(errorMessage(err)))
  }

  const copy = (what: string, text: string): void => {
    void window.api.clipboardWriteText(text).then(() => {
      setCopied(what)
      setTimeout(() => setCopied(current => (current === what ? null : current)), 1500)
    }).catch(() => {})
  }

  const commitPort = (): void => {
    if (portDraft === null) return
    const port = Number(portDraft.trim())
    if (!validExternalMcpPort(port)) { setError('Pick a port from 1024 to 65535.'); return }
    setPortDraft(null)
    if (port !== state.port) run(() => window.api.externalMcpSetPort(port))
  }

  const status = statusLine(state)
  const token = state.token ?? ''
  const header = `Authorization: Bearer ${token}`

  return (
    <>
      <Group>
        <GroupRow
          label="Let other apps control DevTool"
          sub={
            <span className="flex items-center gap-1.5" data-testid="external-mcp-status">
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${status.dot}`} />
              {status.text}
            </span>
          }
          trailing={<Switch checked={state.enabled} onChange={(enabled) => run(() => window.api.externalMcpSetEnabled(enabled))} />}
        />
      </Group>
      <HelperText>
        An MCP server on this computer only (127.0.0.1). An app that has the URL and token can list your projects (on your DevTool servers too), start tasks, follow them and message their agents, as you would. In Stem, add it under Settings → Tools → MCP servers → From a URL, with the token in Headers. If Stem runs on a server, pin it to this computer.
      </HelperText>
      {error && <HelperText><span className="text-danger">{error}</span></HelperText>}

      {state.enabled && (
        <FormGroup>
          <SetBlock label="URL">
            <div className="flex items-center gap-3 min-w-0">
              <code className="font-mono text-sm text-text truncate min-w-0" data-testid="external-mcp-url">{state.url}</code>
              <LinkBtn onClick={() => copy('url', state.url)}>{copied === 'url' ? 'Copied' : 'Copy'}</LinkBtn>
            </div>
          </SetBlock>
          <SetBlock label="Header" sub="Clients send this with every request." divider>
            <div className="flex items-center gap-3 min-w-0">
              <code className="font-mono text-sm text-text truncate min-w-0" data-testid="external-mcp-header">
                {showToken ? header : `Authorization: Bearer ${'•'.repeat(12)}`}
              </code>
              <LinkBtn onClick={() => setShowToken(s => !s)}>{showToken ? 'Hide' : 'Show'}</LinkBtn>
              <LinkBtn onClick={() => copy('header', header)}>{copied === 'header' ? 'Copied' : 'Copy'}</LinkBtn>
              <LinkBtn onClick={() => copy('token', token)}>{copied === 'token' ? 'Copied' : 'Copy token'}</LinkBtn>
            </div>
            <InlineConfirm
              trigger="New token…"
              prompt="Apps using the current token stop working until you give them the new one."
              confirmLabel="Make a new token"
              onConfirm={() => run(() => window.api.externalMcpNewToken())}
            />
          </SetBlock>
        </FormGroup>
      )}

      <FormGroup>
        <SetBlock label="Tasks started from other apps run in">
          <SegCtl
            options={modeOptions}
            value={state.mode}
            onChange={(mode) => run(() => window.api.externalMcpSetMode(mode))}
          />
          <HelperText>{modeHelp(state.mode)} Pi can&apos;t be started from other apps.</HelperText>
        </SetBlock>
        <SetBlock label="Port" divider>
          <Field
            value={portDraft ?? String(state.port)}
            onChange={(e) => { setPortDraft(e.target.value); setError(null) }}
            onBlur={commitPort}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitPort()
              if (e.key === 'Escape') { setPortDraft(null); setError(null) }
            }}
            inputMode="numeric"
            spellCheck={false}
            aria-label="Port"
            className="w-28"
          />
        </SetBlock>
      </FormGroup>
    </>
  )
}
