import type { AvailablePlugin } from '../../shared/claude-plugins'
import {
  codexInstallMessage,
  codexInstallTarget,
  codexPluginCatalog,
  codexSearchResults,
  mergeCodexSearch,
  type CodexInstallTarget,
  type CodexPluginCatalog,
  type CodexPluginChange,
  type CodexPluginChangeResult
} from '../../shared/codex-plugins'

/**
 * A Codex chat's `/plugins`, over its own `codex app-server`. The catalog is
 * the local marketplaces (the remote one has tens of thousands of plugins, so
 * it is only searched), kept for a minute so typing a search stays quick.
 */

type Request = (method: string, params: unknown) => Promise<unknown>

const CATALOG_TTL_MS = 60_000

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export class CodexPlugins {
  private cached: { at: number; catalog: CodexPluginCatalog } | null = null
  private readonly targets = new Map<string, CodexInstallTarget>()

  constructor(private readonly request: Request, private readonly cwd: string, private readonly now: () => number = Date.now) {}

  async catalog(fresh = false): Promise<CodexPluginCatalog> {
    if (!fresh && this.cached && this.now() - this.cached.at < CATALOG_TTL_MS) return this.cached.catalog
    const [list, installed, config] = await Promise.all([
      this.request('plugin/list', { cwds: [this.cwd], marketplaceKinds: ['local'] }),
      this.request('plugin/installed', { cwds: [this.cwd] }),
      this.request('config/read', { includeLayers: false, cwd: this.cwd }).catch(() => null)
    ])
    const configured = obj(obj(obj(config)?.config)?.marketplaces) ?? {}
    const userMarketplaces = Object.keys(configured)
    const gitMarketplaces = userMarketplaces.filter((name) => obj(configured[name])?.source_type === 'git')
    const { catalog, targets } = codexPluginCatalog(list, installed, userMarketplaces, gitMarketplaces)
    for (const [id, target] of targets) this.targets.set(id, target)
    this.cached = { at: this.now(), catalog }
    return catalog
  }

  /** The local catalog's matches, then the remote catalog's; installed ones marked. */
  async search(query: string, limit = 50): Promise<(AvailablePlugin & { installed: boolean })[]> {
    const catalog = await this.catalog()
    const q = query.trim()
    let remote: AvailablePlugin[] = []
    if (q) {
      const result = await this.request('plugin/search', { searchTerm: q, cwds: [this.cwd], limit }).catch(() => null)
      remote = codexSearchResults(result, this.targets)
    }
    return mergeCodexSearch(catalog, q, remote, limit)
  }

  async change(change: CodexPluginChange): Promise<CodexPluginChangeResult> {
    const catalog = await this.catalog()
    this.cached = null
    switch (change.kind) {
      case 'plugin':
        switch (change.action) {
          case 'install': {
            const target = codexInstallTarget(change.id, this.targets, catalog.marketplaces)
            const result = await this.request('plugin/install', target)
            const message = codexInstallMessage(result)
            return message ? { message } : {}
          }
          case 'uninstall':
            await this.request('plugin/uninstall', { pluginId: change.id })
            return {}
          case 'enable':
          case 'disable':
            // Codex keeps it in config.toml; the reload carries it into the loaded threads.
            await this.request('config/batchWrite', {
              edits: [{ keyPath: 'plugins', value: { [change.id]: { enabled: change.action === 'enable' } }, mergeStrategy: 'upsert' }],
              reloadUserConfig: true
            })
            return {}
        }
        break
      case 'marketplace-add': {
        const result = obj(await this.request('marketplace/add', { source: change.source, ...(change.ref ? { refName: change.ref } : {}) }))
        return result?.alreadyAdded === true ? { message: `${String(result.marketplaceName ?? 'That marketplace')} was already added.` } : {}
      }
      case 'marketplace-remove':
        await this.request('marketplace/remove', { marketplaceName: change.name })
        return {}
      case 'marketplace-upgrade': {
        const result = obj(await this.request('marketplace/upgrade', change.name ? { marketplaceName: change.name } : {}))
        const errors = Array.isArray(result?.errors) ? result.errors.map((e) => String(obj(e)?.message ?? '')).filter(Boolean) : []
        return errors.length > 0 ? { message: errors.join('\n') } : {}
      }
    }
    return {}
  }
}
