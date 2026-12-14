import { mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { Host } from './host.ts'
import { defaults, Store } from './store.ts'

const env = process.env
const dir = env.ARTIFACT_DATA ?? './data'
mkdirSync(dir, { recursive: true, mode: 0o700 })
function limit(name: string, fallback: number): number {
  const value = Number(env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid ' + name)
  return value
}
const store = new Store(join(dir, 'shares.sqlite'), {
  bytes: limit('PUBLISHER_BYTES', defaults.bytes), shares: limit('PUBLISHER_SHARES', defaults.shares),
  days: limit('SHARE_DAYS', defaults.days), comments: Math.min(defaults.comments, limit('SHARE_RESPONSES', defaults.comments))
})

const [, , cmd = 'serve', arg] = process.argv
if (cmd === 'invite') {
  console.log(store.invite())
} else if (cmd === 'list') {
  console.table(store.db.prepare(`SELECT p.id, COUNT(s.id) AS shares FROM publishers p
    LEFT JOIN shares s ON p.id = s.publisher GROUP BY p.id`).all())
} else if (cmd === 'revoke' && arg) {
  console.log('Publishers removed:', store.db.prepare('DELETE FROM publishers WHERE id = ?').run(arg).changes)
} else if (cmd === 'remove' && arg) {
  console.log('Shares removed:', store.db.prepare('DELETE FROM shares WHERE id = ?').run(arg).changes)
} else if (cmd === 'serve') {
  const host = new Host(store)
  host.assets.set('/kem.js', new Uint8Array(readFileSync(new URL('../public/kem.js', import.meta.url))))
  store.clean()
  setInterval(() => { host.clients.clear(); store.clean() }, 60000).unref()
  let busy = 0
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    if (busy >= 16) { res.writeHead(503, { Connection: 'close' }).end(); return }
    busy++
    res.once('close', () => { busy-- })
    try {
      const headers = new Headers()
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value)
      }
      const ip = (env.TRUST_PROXY === '1' && headers.get('X-Real-IP')) || req.socket.remoteAddress || 'unknown'
      const response = await host.handle({
        path: req.url ?? '', method: req.method ?? '', headers,
        body: async limit => {
          const size = Number(headers.get('Content-Length'))
          if (!Number.isSafeInteger(size) || size <= 0 || size > limit) return
          const body = Buffer.alloc(size)
          let offset = 0
          for await (const chunk of req) {
            if (offset + chunk.length > size) return
            body.set(chunk, offset)
            offset += chunk.length
          }
          if (offset === size) return body
        }
      }, ip)
      res.writeHead(response.status, { ...Object.fromEntries(response.headers), ...(!req.complete ? { Connection: 'close' } : {}) })
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      console.error('Request failed:', error instanceof Error ? error.name : 'unknown')
      if (!res.headersSent) res.writeHead(500, { Connection: 'close' })
      res.end()
    }
  })
  server.listen(limit('PORT', 8788), env.HOST ?? '127.0.0.1')
} else {
  throw new Error('Use serve, invite, list, revoke <publisher-id> or remove <share-id>.')
}
