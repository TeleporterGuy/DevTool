import React, { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw, X } from 'lucide-react'
import type { AvailablePlugin, PluginAction } from '../../../shared/claude-plugins'
import type { CodexPluginCatalog, CodexPluginChange } from '../../../shared/codex-plugins'
import { Field, HelperText, LinkBtn, Modal, PrimaryButton, SegCtl, Switch } from '../ui'

interface Props {
  tabId: string
  onClose: () => void
}

type View = 'installed' | 'marketplace' | 'sources'
type Match = AvailablePlugin & { installed: boolean }

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
}

const ACTION_DONE: Record<PluginAction, string> = {
  install: 'Installed',
  uninstall: 'Removed',
  enable: 'Enabled',
  disable: 'Disabled'
}

const iconBtn = 'w-6 h-6 inline-flex items-center justify-center rounded-sm border-0 bg-transparent text-text-subtle cursor-pointer hover:bg-surface-3 disabled:cursor-default'

/**
 * `/plugins` in a Codex chat: Codex's own plugin manager, through the chat's
 * `codex app-server`. Installed plugins can be switched off or removed; the
 * marketplace view searches the local marketplaces and OpenAI's remote catalog;
 * the sources view adds, upgrades and removes marketplaces.
 */
export default function CodexPluginsDialog({ tabId, onClose }: Props): React.ReactElement {
  const [catalog, setCatalog] = useState<CodexPluginCatalog | null>(null)
  const [view, setView] = useState<View>('installed')
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Match[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [source, setSource] = useState('')
  /** What a change runs for. One change at a time: they write the same config. */
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const searchSeq = useRef(0)

  const load = useCallback(async (fresh = false) => {
    try {
      setCatalog(await window.api.chatCodexPlugins(tabId, fresh))
    } catch (err) {
      setError(errorText(err))
    }
  }, [tabId])

  useEffect(() => { void load() }, [load])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  // The remote catalog is searched on Codex's side: wait for a pause in typing.
  useEffect(() => {
    if (view !== 'marketplace' || !catalog) return
    const seq = ++searchSeq.current
    setSearching(true)
    const timer = setTimeout(() => {
      window.api.chatCodexPluginsSearch(tabId, query)
        .then((list) => { if (seq === searchSeq.current) setMatches(list) })
        .catch((err) => { if (seq === searchSeq.current) setError(errorText(err)) })
        .finally(() => { if (seq === searchSeq.current) setSearching(false) })
    }, query.trim() ? 300 : 0)
    return () => clearTimeout(timer)
  }, [tabId, query, view, catalog])

  const run = async (key: string, change: CodexPluginChange, done: string): Promise<boolean> => {
    if (busy) return false
    setBusy(key)
    setError(null)
    setStatus(null)
    try {
      const result = await window.api.chatCodexPluginsChange(tabId, change)
      await load(true)
      setStatus([done, result.message].filter(Boolean).join(' '))
      return true
    } catch (err) {
      setError(errorText(err))
      return false
    } finally {
      setBusy(null)
    }
  }

  const pluginChange = (action: PluginAction, plugin: { id: string; name: string }): void => {
    void run(plugin.id, { kind: 'plugin', action, id: plugin.id }, `${ACTION_DONE[action]} ${plugin.name}. Applies from the next message.`)
  }

  const viewOptions = [
    { value: 'installed' as const, label: catalog ? `Installed (${catalog.installed.length})` : 'Installed' },
    { value: 'marketplace' as const, label: 'Marketplace' },
    { value: 'sources' as const, label: catalog ? `Marketplaces (${catalog.marketplaces.length})` : 'Marketplaces' }
  ]

  return (
    <Modal title="Codex plugins" width="w-[620px]" onClose={onClose} footer={<LinkBtn onClick={onClose}>Done</LinkBtn>}>
      <div className="flex items-center justify-between gap-3">
        <SegCtl options={viewOptions} value={view} onChange={setView} label="Plugin list" />
        {busy && <span className="text-xs text-text-subtle">Working…</span>}
      </div>
      {error && <HelperText><span className="text-danger whitespace-pre-wrap">{error}</span></HelperText>}
      {status && !error && <HelperText>{status}</HelperText>}
      {catalog?.loadErrors.map((e) => <HelperText key={e}><span className="text-warn">{e}</span></HelperText>)}
      {!catalog ? (
        !error && <HelperText>Loading plugins…</HelperText>
      ) : view === 'installed' ? (
        catalog.installed.length === 0 ? (
          <HelperText>No plugins installed. <LinkBtn onClick={() => setView('marketplace')}>Browse the marketplace</LinkBtn></HelperText>
        ) : (
          <ul className="m-0 p-0 list-none flex flex-col rounded-md border-[0.5px] border-border bg-surface-2 max-h-[55vh] overflow-y-auto">
            {catalog.installed.map((plugin) => (
              <li key={plugin.id} className="group flex items-center gap-2 px-2.5 py-1.5 border-b border-hair last:border-b-0">
                <div className="flex-1 min-w-0 flex flex-col">
                  <span className={`text-sm truncate ${plugin.enabled ? 'text-text' : 'text-text-subtle'}`} title={plugin.id}>{plugin.name}</span>
                  <span className="text-xs text-text-subtle truncate">{[plugin.marketplace, plugin.version ? `v${plugin.version}` : ''].filter(Boolean).join(' · ')}</span>
                  {plugin.notes?.map((note) => <span key={note} className="text-xs text-text-subtle">{note}</span>)}
                </div>
                <button
                  type="button"
                  title="Uninstall this plugin"
                  aria-label={`Uninstall ${plugin.name}`}
                  disabled={busy !== null}
                  onClick={() => pluginChange('uninstall', plugin)}
                  className={`${iconBtn} opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-danger`}
                >
                  <X size={13} />
                </button>
                <Switch
                  checked={plugin.enabled}
                  disabled={busy !== null}
                  label={`${plugin.enabled ? 'Disable' : 'Enable'} ${plugin.name}`}
                  onChange={(on) => pluginChange(on ? 'enable' : 'disable', plugin)}
                />
              </li>
            ))}
          </ul>
        )
      ) : view === 'marketplace' ? (
        <div className="flex flex-col gap-2">
          <Field
            autoFocus
            className="text-sm"
            placeholder={`Search ${catalog.available.length} local plugins and the OpenAI catalog`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {!matches ? (
            <HelperText>{searching ? 'Searching…' : ''}</HelperText>
          ) : matches.length === 0 ? (
            <HelperText>{searching ? 'Searching…' : 'No plugin matches.'}</HelperText>
          ) : (
            <ul className="m-0 p-0 list-none flex flex-col rounded-md border-[0.5px] border-border bg-surface-2 max-h-[50vh] overflow-y-auto">
              {matches.map((plugin) => (
                <li key={plugin.id} className="flex items-start gap-3 px-2.5 py-2 border-b border-hair last:border-b-0">
                  <div className="flex-1 min-w-0 flex flex-col gap-0.5">
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span className="text-sm text-text truncate" title={plugin.id}>{plugin.name}</span>
                      <span className="text-xs text-text-subtle truncate">{plugin.marketplace}</span>
                    </div>
                    {plugin.description && <span className="text-xs text-text-muted line-clamp-2">{plugin.description}</span>}
                  </div>
                  <div className="shrink-0 pt-0.5">
                    {plugin.installed ? (
                      <span className="text-xs text-text-subtle">Installed</span>
                    ) : busy === plugin.id ? (
                      <span className="text-xs text-text-subtle">Installing…</span>
                    ) : (
                      <LinkBtn disabled={busy !== null} onClick={() => pluginChange('install', plugin)}>Install</LinkBtn>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <ul className="m-0 p-0 list-none flex flex-col rounded-md border-[0.5px] border-border bg-surface-2 max-h-[45vh] overflow-y-auto">
            {catalog.marketplaces.map((market) => (
              <li key={market.name} className="group flex items-center gap-2 px-2.5 py-1.5 border-b border-hair last:border-b-0">
                <div className="flex-1 min-w-0 flex flex-col">
                  <span className="text-sm text-text truncate">{market.displayName ?? market.name}</span>
                  <span className="text-xs text-text-subtle truncate" title={market.path}>
                    {market.name} · {market.pluginCount} plugin{market.pluginCount === 1 ? '' : 's'}{market.removable ? '' : ' · built in'}
                  </span>
                </div>
                {market.removable && (
                  <>
                    {market.upgradable && <button
                      type="button"
                      title="Upgrade this marketplace"
                      aria-label={`Upgrade ${market.name}`}
                      disabled={busy !== null}
                      onClick={() => { void run(`m:${market.name}`, { kind: 'marketplace-upgrade', name: market.name }, `Upgraded ${market.name}.`) }}
                      className={`${iconBtn} hover:text-text`}
                    >
                      <RefreshCw size={12} />
                    </button>}
                    <button
                      type="button"
                      title="Remove this marketplace"
                      aria-label={`Remove ${market.name}`}
                      disabled={busy !== null}
                      onClick={() => { void run(`m:${market.name}`, { kind: 'marketplace-remove', name: market.name }, `Removed ${market.name}.`) }}
                      className={`${iconBtn} hover:text-danger`}
                    >
                      <X size={13} />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
          <div className="flex gap-1.5">
            <Field
              className="flex-1 min-w-0 font-mono text-sm"
              placeholder="owner/repo, a git URL, or a local folder"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && source.trim()) void run('m:add', { kind: 'marketplace-add', source }, 'Marketplace added.').then((ok) => { if (ok) setSource('') }) }}
            />
            <PrimaryButton
              disabled={busy !== null || !source.trim()}
              onClick={() => { void run('m:add', { kind: 'marketplace-add', source }, 'Marketplace added.').then((ok) => { if (ok) setSource('') }) }}
            >
              Add marketplace
            </PrimaryButton>
          </div>
        </div>
      )}
    </Modal>
  )
}
