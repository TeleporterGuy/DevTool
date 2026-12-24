import { isPluginId, searchPlugins, type AvailablePlugin, type InstalledPlugin, type PluginAction, type PluginCatalog } from './claude-plugins'

/**
 * `/plugins` in a Codex chat: Codex's own plugins, through `codex app-server`
 * (`plugin/list|installed|search|install|uninstall`, `marketplace/add|remove|upgrade`).
 * Installed plugins and marketplace plugins use the same shapes as Claude's
 * (`PluginCatalog`), so the phone's plugin sheet draws both. Codex installs
 * per user, so every installed plugin's scope is `user`.
 */

export interface CodexMarketplace {
  name: string
  displayName?: string
  /** The marketplace file, for one backed by a local file; absent for a remote catalog. */
  path?: string
  pluginCount: number
  /** Added by the user (`marketplace add`): it can be removed. */
  removable: boolean
  /** A git marketplace the user added: `marketplace upgrade` pulls it. */
  upgradable?: boolean
}

export interface CodexPluginCatalog extends PluginCatalog {
  marketplaces: CodexMarketplace[]
  /** Plugin ids Codex features, in its order. */
  featured: string[]
  /** Marketplaces that failed to load, as Codex said it. */
  loadErrors: string[]
}

/** Where `plugin/install` finds a plugin. */
export interface CodexInstallTarget {
  pluginName: string
  marketplacePath?: string
  remoteMarketplaceName?: string
}

export type CodexPluginChange =
  | { kind: 'plugin'; action: PluginAction; id: string }
  | { kind: 'marketplace-add'; source: string; ref?: string }
  | { kind: 'marketplace-remove'; name: string }
  | { kind: 'marketplace-upgrade'; name?: string }

export interface CodexPluginChangeResult {
  /** What to tell the user beyond "done" (apps to connect, upgrade errors). */
  message?: string
}

type Json = Record<string, unknown>

function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(obj).filter((v): v is Json => !!v) : []
}

function splitId(id: string): { name: string; marketplace: string } {
  const at = id.lastIndexOf('@')
  return at > 0 ? { name: id.slice(0, at), marketplace: id.slice(at + 1) } : { name: id, marketplace: '' }
}

/** Can be installed at all: not blocked by an admin or the plan. */
function installable(plugin: Json): boolean {
  return plugin.availability !== 'DISABLED_BY_ADMIN' && plugin.installPolicy !== 'NOT_AVAILABLE'
}

function displayName(plugin: Json, fallback: string): string {
  return str(obj(plugin.interface)?.displayName) ?? str(plugin.name) ?? fallback
}

function description(plugin: Json): string | undefined {
  const ui = obj(plugin.interface)
  return str(ui?.shortDescription) ?? str(ui?.longDescription)
}

const DISABLED_REASONS: Record<string, string> = {
  disabled_by_admin: 'Turned off by an admin',
  plan_not_eligible: 'Not in your ChatGPT plan',
  required_app_unavailable: 'Needs an app that is not available'
}

function installedRow(plugin: Json, marketplace: string): InstalledPlugin | null {
  const id = str(plugin.id)
  if (!id) return null
  const notes: string[] = []
  const reason = str(plugin.disabledReason)
  if (reason && DISABLED_REASONS[reason]) notes.push(DISABLED_REASONS[reason])
  if (plugin.installPolicy === 'INSTALLED_BY_DEFAULT') notes.push('Installed by default')
  const version = str(plugin.localVersion) ?? str(plugin.version)
  return {
    id,
    name: displayName(plugin, splitId(id).name),
    marketplace,
    ...(version ? { version } : {}),
    scope: 'user',
    enabled: plugin.enabled !== false,
    ...(notes.length > 0 ? { notes } : {})
  }
}

function availableRow(plugin: Json, marketplace: string): AvailablePlugin | null {
  const id = str(plugin.id)
  if (!id || !installable(plugin)) return null
  const text = description(plugin)
  return { id, name: displayName(plugin, splitId(id).name), marketplace, ...(text ? { description: text } : {}) }
}

/**
 * `plugin/list` (local marketplaces) and `plugin/installed` as the sheet's
 * catalog, plus where each plugin installs from. `userMarketplaces` are the
 * names under `[marketplaces]` in the user's config: the ones that can be removed.
 */
export function codexPluginCatalog(listResult: unknown, installedResult: unknown, userMarketplaces: string[] = [], gitMarketplaces: string[] = []): { catalog: CodexPluginCatalog; targets: Map<string, CodexInstallTarget> } {
  const targets = new Map<string, CodexInstallTarget>()
  const featured = (Array.isArray(obj(listResult)?.featuredPluginIds) ? obj(listResult)!.featuredPluginIds as unknown[] : []).filter((id): id is string => typeof id === 'string')
  const marketplaces: CodexMarketplace[] = []
  const available: AvailablePlugin[] = []
  const seen = new Set<string>()
  const remember = (plugin: Json, market: Json): void => {
    const id = str(plugin.id)
    const name = str(plugin.name) ?? (id ? splitId(id).name : undefined)
    if (!id || !name || targets.has(id)) return
    const path = str(market.path)
    targets.set(id, path ? { pluginName: name, marketplacePath: path } : { pluginName: name, remoteMarketplaceName: str(market.name) ?? splitId(id).marketplace })
  }
  const userSet = new Set(userMarketplaces)
  const gitSet = new Set(gitMarketplaces)
  for (const market of list(obj(listResult)?.marketplaces)) {
    const name = str(market.name)
    if (!name) continue
    const plugins = list(market.plugins)
    marketplaces.push({
      name,
      ...(str(obj(market.interface)?.displayName) ? { displayName: str(obj(market.interface)?.displayName) } : {}),
      ...(str(market.path) ? { path: str(market.path) } : {}),
      pluginCount: plugins.length,
      removable: userSet.has(name) && !name.startsWith('openai-'),
      ...(gitSet.has(name) && !name.startsWith('openai-') ? { upgradable: true } : {})
    })
    for (const plugin of plugins) {
      remember(plugin, market)
      const row = availableRow(plugin, name)
      if (!row || seen.has(row.id)) continue
      seen.add(row.id)
      available.push(row)
    }
  }
  const installed: InstalledPlugin[] = []
  const installedIds = new Set<string>()
  for (const market of list(obj(installedResult)?.marketplaces)) {
    const name = str(market.name) ?? ''
    for (const plugin of list(market.plugins)) {
      remember(plugin, market)
      if (plugin.installed !== true) continue
      const row = installedRow(plugin, name)
      if (!row || installedIds.has(row.id)) continue
      installedIds.add(row.id)
      installed.push(row)
    }
  }
  installed.sort((a, b) => a.name.localeCompare(b.name))
  const rank = new Map(featured.map((id, index) => [id, index]))
  available.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.name.localeCompare(b.name))
  const loadErrors = list(obj(listResult)?.marketplaceLoadErrors).map((e) => str(e.message)).filter((m): m is string => !!m)
  return { catalog: { installed, available, marketplaces, featured, loadErrors }, targets }
}

/** `plugin/search` results as marketplace rows, remembering where each installs from. */
export function codexSearchResults(result: unknown, targets: Map<string, CodexInstallTarget>): AvailablePlugin[] {
  const out: AvailablePlugin[] = []
  for (const hit of list(obj(result)?.data)) {
    const plugin = obj(hit.plugin)
    const marketplace = str(hit.marketplaceName) ?? ''
    if (!plugin) continue
    const row = availableRow(plugin, marketplace)
    if (!row || out.some((p) => p.id === row.id)) continue
    const name = str(plugin.name) ?? splitId(row.id).name
    const path = str(hit.marketplacePath)
    if (!targets.has(row.id)) targets.set(row.id, path ? { pluginName: name, marketplacePath: path } : { pluginName: name, remoteMarketplaceName: marketplace })
    out.push(row)
  }
  return out
}

/**
 * The marketplace search of a Codex `/plugins`: the local catalog's matches
 * first, then the remote catalog's (`remote`), installed ones marked.
 */
export function mergeCodexSearch(catalog: PluginCatalog, query: string, remote: AvailablePlugin[], limit = 50): (AvailablePlugin & { installed: boolean })[] {
  const installedIds = new Set(catalog.installed.map((p) => p.id))
  // The same plugin in a sibling catalog (`openai-curated` and `openai-curated-remote`) counts as installed too.
  const sibling = (p: AvailablePlugin): boolean => catalog.installed.some((i) => {
    const a = splitId(i.id)
    const b = splitId(p.id)
    return a.name === b.name && a.marketplace !== b.marketplace && (a.marketplace.startsWith(b.marketplace) || b.marketplace.startsWith(a.marketplace))
  })
  const local = searchPlugins(catalog.available, query, limit)
  const ids = new Set(local.map((p) => p.id))
  const merged = [...local, ...remote.filter((p) => !ids.has(p.id))].slice(0, limit)
  return merged.map((p) => ({ ...p, installed: installedIds.has(p.id) || sibling(p) }))
}

/** Where to install `id` from: what the catalog or a search said, else its `@marketplace` as a remote one. */
export function codexInstallTarget(id: string, targets: Map<string, CodexInstallTarget>, marketplaces: CodexMarketplace[]): CodexInstallTarget {
  const known = targets.get(id)
  if (known) return known
  const { name, marketplace } = splitId(id)
  const market = marketplaces.find((m) => m.name === marketplace)
  if (market?.path) return { pluginName: name, marketplacePath: market.path }
  return { pluginName: name, ...(marketplace ? { remoteMarketplaceName: marketplace } : {}) }
}

/** `plugin/install`'s apps that still need connecting, as a line to show. */
export function codexInstallMessage(result: unknown): string | undefined {
  const apps = list(obj(result)?.appsNeedingAuth).map((app) => str(app.name)).filter((n): n is string => !!n)
  if (apps.length === 0) return undefined
  return `Connect ${apps.join(', ')} in ChatGPT before Codex can use ${apps.length === 1 ? 'it' : 'them'}.`
}

/** A marketplace source `marketplace/add` takes: a git URL, `owner/repo`, or a local path. */
export function isMarketplaceSource(value: string): boolean {
  const v = value.trim()
  return v.length > 0 && v.length <= 2000 && !/[\s\0]/.test(v)
}

/** A change from the wire (IPC, phone), checked; throws with a message to show. */
export function parseCodexPluginChange(value: unknown): CodexPluginChange {
  const v = obj(value)
  switch (v?.kind) {
    case 'plugin':
      if (typeof v.id !== 'string' || !isPluginId(v.id) || !['install', 'uninstall', 'enable', 'disable'].includes(v.action as string)) break
      return { kind: 'plugin', action: v.action as PluginAction, id: v.id }
    case 'marketplace-add':
      if (typeof v.source !== 'string' || !isMarketplaceSource(v.source)) break
      if (v.ref !== undefined && (typeof v.ref !== 'string' || v.ref.length > 200)) break
      return { kind: 'marketplace-add', source: v.source.trim(), ...(typeof v.ref === 'string' && v.ref.trim() ? { ref: v.ref.trim() } : {}) }
    case 'marketplace-remove':
      if (typeof v.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(v.name)) break
      return { kind: 'marketplace-remove', name: v.name }
    case 'marketplace-upgrade':
      if (v.name !== undefined && (typeof v.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(v.name))) break
      return { kind: 'marketplace-upgrade', ...(typeof v.name === 'string' ? { name: v.name } : {}) }
  }
  throw new Error('Not a plugin change')
}
