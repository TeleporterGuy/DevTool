import { safeStorage } from 'electron'
import { readFileSync } from 'node:fs'
import { atomicWriteFileSync } from './atomic-write'
import { join } from 'node:path'
import { CONFIG_DIR } from './config-dir'
import { artifactHostOrigin, publishArtifact, readFeedback, redeemInvite, revokeArtifact, type ArtifactShare } from '../shared/artifact-sharing'
import { isProjectPreview, type PublishingStatus } from '../shared/artifact-preview'
import type { IpcRegistrar } from './ipc/registrar'
import { v } from './ipc/validate'

interface Vault {
  origin: string
  tokens: Record<string, string>
  links: Array<ArtifactShare & { source: string }>
}

const file = join(CONFIG_DIR, 'artifact-publisher.bin')
function read(): Vault {
  if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('Unlock your OS keychain to manage encrypted links.')
  }
  try {
    return JSON.parse(safeStorage.decryptString(Buffer.from(readFileSync(file, 'utf8'), 'base64')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { origin: '', tokens: {}, links: [] }
  }
}

function save(vault: Vault): void {
  vault.links = vault.links.filter(link => link.expiresAt > Date.now())
  atomicWriteFileSync(file, safeStorage.encryptString(JSON.stringify(vault)).toString('base64'), 0o600)
}

function status(source?: string): PublishingStatus {
  const { origin, tokens, links } = read()
  return {
    origin, authorized: !!tokens[origin],
    shares: source === undefined ? [] : links.filter(link => link.source === source && link.expiresAt > Date.now())
      .map(({ url, mode, expiresAt }) => ({ url, mode, expiresAt }))
  }
}

export function registerArtifactPublisher(ipc: IpcRegistrar, page: (source: string) => string): void {
  const source = v.string({ nonEmpty: true, max: 4096 })
  const link = v.string({ nonEmpty: true, max: 2048 })
  ipc.handle('artifact-publisher', [v.optional(source)], (_, key) => status(key))
  ipc.handle('artifact-redeem', [v.optional(source), v.string({ max: 1024 }), v.string({ max: 128 })], async (_, key, host, code) => {
    const origin = artifactHostOrigin(host)
    const existing = read().tokens[origin]
    const token = code.trim() || !existing ? await redeemInvite(origin, code) : existing
    const vault = read()
    vault.origin = origin
    vault.tokens[origin] = token
    save(vault)
    return status(key)
  })
  ipc.handle('artifact-publish', [source, v.object({
    origin: v.string({ max: 1024 }), title: v.string({ max: 120 }),
    mode: v.literal('view', 'interactive', 'feedback'),
    projectHtml: v.optional(v.string({ max: 20 * 1024 * 1024 })),
    image: v.optional(v.string({ max: 20 * 1024 * 1024 })),
    choices: v.array(v.string({ max: 160 }), { max: 100 })
  })], async (_, key, { origin, title, mode, image, projectHtml, choices }) => {
    const token = read().tokens[origin]
    if (!token) throw new Error('Redeem an invitation first.')
    if (projectHtml !== undefined) {
      const source = JSON.parse(key)
      if (!Array.isArray(source) || !isProjectPreview(source[1]) || !projectHtml.trim()) throw new Error('Invalid project preview.')
    }
    const html = mode === 'view' ? '' : projectHtml ?? page(key)
    const share = await publishArtifact(origin, token, { title, html, image, choices }, mode)
    const vault = read()
    vault.links.unshift({ ...share, source: key })
    save(vault)
    return status(key)
  })
  ipc.handle('artifact-responses', [source, link], async (_, key, url) => {
    const vault = read()
    const share = vault.links.find(item => item.source === key && item.url === url)
    if (!share) throw new Error('Unknown link')
    return readFeedback(share, vault.tokens[new URL(url).origin])
  })
  ipc.handle('artifact-revoke', [source, link], async (_, key, url) => {
    const vault = read()
    const share = vault.links.find(item => item.source === key && item.url === url)
    if (!share) throw new Error('Unknown link')
    await revokeArtifact(share, vault.tokens[new URL(url).origin])
    const current = read()
    current.links = current.links.filter(item => item.url !== url)
    save(current)
    return status(key)
  })
}
