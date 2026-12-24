import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { artifactPreviewKey, artifactPreviewUrl, isLocalArtifact, isProjectPreview } from '../shared/artifact-preview'

export const LOCAL_ARTIFACT_BYTES = 512 * 1024

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 48)

export class LocalArtifacts {
  constructor(private readonly root: string) {}

  async create(tabId: string, args: Record<string, unknown>): Promise<{ url: string; title: string }> {
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    if (!title || title.length > 120) throw new Error('Provide a title up to 120 characters.')
    if (args.url !== undefined) {
      if (args.html !== undefined || typeof args.url !== 'string' || args.url.length > 2048 || !isProjectPreview(args.url)) {
        throw new Error('For an app preview give only a localhost HTTP(S) URL with a port and a title.')
      }
      return { url: new URL(args.url).href, title }
    }
    const { html } = args
    if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html) > LOCAL_ARTIFACT_BYTES) {
      throw new Error('Provide a self-contained HTML page up to 512 KiB.')
    }
    const dir = path.join(this.root, digest(tabId))
    const key = 'local-' + digest(JSON.stringify([tabId, title]))
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = path.join(dir, randomUUID())
    await writeFile(tmp, html, { mode: 0o600 })
    await rename(tmp, path.join(dir, key))
    return { url: artifactPreviewUrl(key), title }
  }

  async read(tabId: string, url: string, published: string) {
    if (!isLocalArtifact(url) || published !== '') throw new Error('Unknown artifact file')
    const data = await readFile(path.join(this.root, digest(tabId), artifactPreviewKey(url)), 'base64')
    return { path: '', data }
  }
}
