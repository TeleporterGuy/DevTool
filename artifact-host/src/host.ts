import { readFileSync } from 'node:fs'
import { digest, type Store } from './store.ts'

const maxBytes = 20 * 1024 * 1024
const replyBytes = 16384
const viewerHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; frame-src 'self'; img-src data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store'
}
const result = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), {
  status, headers: { ...viewerHeaders, 'Content-Type': 'application/json' }
})

export interface Input {
  path: string
  method: string
  headers: Headers
  body: (limit: number) => Promise<Uint8Array | undefined>
}

/** Apply a fixed-window IP budget before any request body or large share is read. */
export class Host {
  readonly store: Store
  readonly assets = new Map<string, Uint8Array<ArrayBuffer>>()
  readonly clients = new Map<string, { requests: number; bytes: number }>()
  constructor(store: Store) {
    this.store = store
    for (const file of ['index.html', 'viewer.css', 'viewer.js', 'crypto.js', 'frame.html']) {
      this.assets.set('/' + file, new Uint8Array(readFileSync(new URL('../public/' + file, import.meta.url))))
    }
  }
  async handle(request: Input, ip: string): Promise<Response> {
    const { path, method, headers } = request
    if (method === 'GET' && path === '/healthz') return result(200)
    if (!this.clients.has(ip) && this.clients.size >= 10000) return result(429)
    const budget = this.clients.get(ip) ?? { requests: 180, bytes: 200 * 1024 * 1024 }
    this.clients.set(ip, budget)
    if (--budget.requests < 0 || budget.bytes < 0) return result(429)
    const route = /^\/api\/shares\/([\w-]{32})(\/feedback)?$/.exec(path)
    const token = /^Bearer ([\w-]{43})$/.exec(headers.get('Authorization') ?? '')?.[1]
    if (method === 'POST' && path === '/api/redeem' && token) {
      const credential = this.store.redeem(token)
      return credential ? result(201, { token: credential }) : result(401)
    }
    const { db } = this.store
    if (!route) {
      const asset = /^\/s\/[\w-]{32}$/.test(path) ? '/index.html' : path
      const file = this.assets.get(asset)
      if (!file || method !== 'GET') return result(404)
      budget.bytes -= file.length
      const contentType = asset.endsWith('.html') ? 'text/html' : asset.endsWith('.css') ? 'text/css' : 'text/javascript'
      return new Response(file, { headers: {
        ...viewerHeaders, 'Content-Type': contentType + '; charset=utf-8',
        ...(asset === '/frame.html' ? {
          'Content-Security-Policy': "default-src 'none'; sandbox allow-scripts; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; frame-ancestors 'self'; form-action 'none'; base-uri 'none'",
          'X-Frame-Options': 'SAMEORIGIN'
        } : {})
      } })
    }
    const [, id, feedback] = route
    if (!feedback && method === 'GET') {
      const row = db.prepare('SELECT mode, data FROM shares WHERE id = ? AND expires > ?').get(id, Date.now())
      if (!row) return result(404)
      const bytes = new Uint8Array(row.data as Uint8Array)
      budget.bytes -= bytes.length
      return new Response(bytes, { headers: { ...viewerHeaders, 'Content-Type': 'application/octet-stream', 'X-Artifact-Mode': String(row.mode) } })
    }
    if (!token) return result(401)
    if (feedback && method === 'POST') {
      const hash = digest(token)
      if (!db.prepare('SELECT 1 FROM shares WHERE id = ? AND writeHash = ? AND expires > ?').get(id, hash, Date.now())) return result(401)
      const data = await request.body(replyBytes)
      if (!data || data.length < 1148) return result(413)
      return this.store.reply(id, hash, data) ? result(201) : result(429)
    }
    const owner = this.store.owner(token)
    if (!owner) return result(401)
    if (!feedback && method === 'PUT') {
      const mode = headers.get('X-Artifact-Mode') ?? ''
      const hash = headers.get('X-Write-Hash')
      if (!['view', 'interactive', 'feedback'].includes(mode) ||
        (mode === 'feedback' ? !/^[a-f0-9]{64}$/.test(hash ?? '') : hash !== null)) return result(400)
      const body = await request.body(maxBytes)
      if (!body || body.length < 28) return result(413)
      budget.bytes -= body.length
      const expiresAt = this.store.publish(id, owner, mode, hash, body)
      return expiresAt ? result(201, { expiresAt }) : result(429)
    }
    if (!feedback && method === 'DELETE') {
      db.prepare('DELETE FROM shares WHERE publisher = ? AND id = ?').run(owner, id)
      return result(200)
    }
    if (feedback && method === 'GET') {
      if (!db.prepare("SELECT 1 FROM shares WHERE id = ? AND publisher = ? AND mode = 'feedback' AND expires > ?").get(id, owner, Date.now())) return result(404)
      const rows = db.prepare('SELECT data, created FROM replies WHERE share = ? ORDER BY created').all(id)
      return result(200, rows.map(row => {
        const data = Buffer.from(row.data as Uint8Array)
        budget.bytes -= data.length
        return { data: data.toString('base64'), createdAt: row.created }
      }))
    }
    return result(404)
  }
}
