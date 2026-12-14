import { registerArtifactPublisher } from './artifact-publisher'
import { protocol, session } from 'electron'
import {
  ARTIFACT_COPY_PARTITION,
  ARTIFACT_PARTITION,
  STANDALONE_PARTITION,
  ARTIFACT_SCHEME,
  artifactPreviewKey,
  isLocalArtifact,
  artifactContentType,
  artifactPreviewUrl,
  chromeUserAgent
} from '../shared/artifact-preview'
import type { IpcRegistrar } from './ipc/registrar'
import { v } from './ipc/validate'

interface StoredFile {
  data: Buffer
  contentType: string
}

/** Each artifact's local copy, by its host: published path ('' = the page) → file. */
const copies = new Map<string, Map<string, StoredFile>>()

/**
 * Before the app is ready: the scheme is a standard, secure origin, so pages on
 * it get localStorage, fetch and module scripts like any https page.
 */
export function registerArtifactScheme(): void {
  protocol.registerSchemesAsPrivileged([{
    scheme: ARTIFACT_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }])
}

/** A request for a local copy: the file at its published path, the page at `/`. */
function serve(request: Request): Response {
  const url = new URL(request.url)
  const files = copies.get(url.hostname)
  if (!files) return new Response('This artifact is not loaded. Reload the tab.', { status: 404 })
  let published: string
  try {
    published = decodeURIComponent(url.pathname).replace(/^\/+/, '')
  } catch {
    return new Response('Bad path', { status: 400 })
  }
  const file = files.get(published) ?? (published === 'index.html' ? files.get('') : undefined)
  if (!file) return new Response(`${published} is not part of this artifact`, { status: 404 })
  if (isLocalArtifact(artifactPreviewUrl(url.hostname))) {
    // No preload or app IPC in generated pages. A selection is untrusted draft text.
    const bridge = `<script>window.devtool={select(label,group=''){if(navigator.userActivation.isActive)console.log('devtool-select:'+JSON.stringify({label,group}))}}</script>`
    const html = file.data.toString('utf8').replace(/^\s*<!doctype html>/i, '')
    return new Response('<!doctype html>' + bridge + html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'"
      }
    })
  }
  return new Response(new Uint8Array(file.data), {
    headers: { 'content-type': file.contentType, 'cache-control': 'no-store' }
  })
}

/**
 * Once ready: the published pages' session passes for plain Chrome (for the
 * claude.ai sign-in); local copies are served only in their own session.
 */
export function installArtifactSession(): void {
  const published = session.fromPartition(ARTIFACT_PARTITION)
  published.setUserAgent(chromeUserAgent(published.getUserAgent()))
  session.fromPartition(ARTIFACT_COPY_PARTITION).protocol.handle(ARTIFACT_SCHEME, serve)
  const standalone = session.fromPartition(STANDALONE_PARTITION)
  standalone.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  standalone.setPermissionCheckHandler(() => false)
  standalone.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isLocalArtifact(details.url) && !/^(data|blob):/.test(details.url) })
  })
  standalone.protocol.handle(ARTIFACT_SCHEME, serve)
}

const MAX_BASE64 = 4 * 1024 * 1024

/**
 * `artifact-preview-load`: a window hands over an artifact's local copy (read
 * from the chat's host) and gets the URL to show it at. Loading again replaces
 * it, so a reload picks up a republish.
 */
export function registerArtifactPreviewHandlers(ipc: IpcRegistrar): void {
  registerArtifactPublisher(ipc, (source) => {
    const html = isLocalArtifact(source) && copies.get(artifactPreviewKey(source))?.get('')?.data.toString('utf8')
    if (!html) throw new Error('Reload the standalone artifact before sharing.')
    return html
  })
  ipc.handle('artifact-preview-load', [
    v.string({ nonEmpty: true, max: 64, pattern: /^[a-z0-9-]+$/, patternName: 'an artifact key' }),
    v.array(v.object({
      path: v.string({ max: 1024 }),
      data: v.string({ max: MAX_BASE64 }),
      contentType: v.optional(v.string({ max: 200 }))
    }), { max: 255 })
  ], (_ctx, key, files) => {
    const page = files.find((file) => file.path === '')
    if (!page) throw new Error('The artifact has no page')
    copies.set(key, new Map(files.map((file) => [file.path, {
      data: Buffer.from(file.data, 'base64'),
      contentType: file.contentType ?? (file.path === '' ? 'text/html; charset=utf-8' : artifactContentType(file.path))
    }])))
    return artifactPreviewUrl(key)
  })
}
