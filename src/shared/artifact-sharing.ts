/** Publisher operations. Run only on the user's desktop, never in the preview or on a remote project host. */
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  decapsulate, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes
} from 'node:crypto'

export type ShareMode = 'view' | 'interactive' | 'feedback'
export interface ShareSnapshot {
  title: string
  html: string
  choices?: string[]
  image?: string
}
export interface ArtifactShare {
  url: string
  mode: ShareMode
  expiresAt: number
  feedbackKey?: string
}
export interface ArtifactFeedback {
  name: string
  vote: string
  comment: string
  createdAt: number
}

const idPattern = /^[\w-]{32}$/
const tokenPattern = /^[\w-]{43}$/
const maxBytes = 20 * 1024 * 1024

export function artifactHostOrigin(input: string): string {
  const url = new URL(input)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTPS artifact host origin without a path.')
  }
  return url.origin
}

async function request(origin: string, path: string, method: string, token: string, data?: Uint8Array, extra?: Record<string, string>): Promise<unknown> {
  const response = await fetch(artifactHostOrigin(origin) + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: { Authorization: 'Bearer ' + token, ...extra },
    ...(data ? { body: new Uint8Array(data) } : {})
  })
  if (!response.ok) {
    const message = ({
      401: 'Invalid or expired invitation or publisher token.',
      404: 'Share expired, revoked or missing.',
      413: 'Artifact exceeds the host size limit.',
      429: 'Artifact host quota or rate limit reached.'
    } as Record<number, string>)[response.status]
    throw new Error(message ?? 'Artifact host returned HTTP ' + response.status)
  }
  return response.json()
}

export async function redeemInvite(origin: string, code: string): Promise<string> {
  if (!tokenPattern.test(code.trim())) throw new Error('Invalid invitation code.')
  const result = await request(origin, '/api/redeem', 'POST', code.trim()) as { token: string }
  if (!tokenPattern.test(result.token)) throw new Error('Invalid publisher credentials.')
  return result.token
}

export async function publishArtifact(origin: string, token: string, snapshot: ShareSnapshot, mode: ShareMode): Promise<ArtifactShare> {
  const host = artifactHostOrigin(origin)
  const id = randomBytes(24).toString('base64url')
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const headers: Record<string, string> = { 'X-Artifact-Mode': mode }
  let feedbackKey: string | undefined
  let feedback
  if (mode === 'feedback') {
    // Only the two public keys and an opaque submission token travel to readers.
    const pq = generateKeyPairSync('ml-kem-768')
    const x = generateKeyPairSync('x25519')
    const write = randomBytes(32).toString('base64url')
    feedbackKey = [pq, x].map(pair => pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')).join('.')
    feedback = {
      pq: pq.publicKey.export({ type: 'spki', format: 'der' }).subarray(-1184).toString('base64'),
      x: x.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
      write, choices: snapshot.choices?.slice(0, 100).map(s => s.slice(0, 160))
    }
    headers['X-Write-Hash'] = createHash('sha256').update(write).digest('hex')
  }
  // View-only never uploads source, even inside the encrypted bundle.
  if (mode === 'view' && !snapshot.image?.startsWith('data:image/png;base64,')) throw new Error('Capture a PNG before sharing a static view.')
  const body = JSON.stringify({
    title: snapshot.title, feedback,
    ...(mode === 'view' ? { image: snapshot.image } : { html: snapshot.html })
  })
  if (Buffer.byteLength(body) + 28 > maxBytes) throw new Error('Artifact exceeds the 20 MiB sharing limit.')
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from('devtool-artifact/1/' + id + '/' + mode))
  const encrypted = Buffer.concat([iv, cipher.update(body), cipher.final(), cipher.getAuthTag()])
  const result = await request(host, '/api/shares/' + id, 'PUT', token, encrypted, headers) as { expiresAt: number }
  if (!Number.isSafeInteger(result.expiresAt)) throw new Error('Invalid expiry returned by artifact host.')
  return { url: host + '/s/' + id + '#' + key.toString('base64url'), mode, expiresAt: result.expiresAt, feedbackKey }
}

function locationOf(share: ArtifactShare): { id: string; origin: string } {
  const { pathname, origin } = new URL(share.url)
  const id = pathname.slice(3)
  if (!pathname.startsWith('/s/') || !idPattern.test(id)) throw new Error('Invalid artifact link.')
  return { origin, id }
}

export async function revokeArtifact(share: ArtifactShare, token: string): Promise<void> {
  const { id, origin } = locationOf(share)
  await request(origin, '/api/shares/' + id, 'DELETE', token)
}

export async function readFeedback(share: ArtifactShare, token: string): Promise<ArtifactFeedback[]> {
  if (share.mode !== 'feedback' || !share.feedbackKey) return []
  const { id, origin } = locationOf(share)
  const [pq, x] = share.feedbackKey.split('.').map(value =>
    createPrivateKey({ key: Buffer.from(value, 'base64url'), type: 'pkcs8', format: 'der' }))
  const rows = await request(origin, '/api/shares/' + id + '/feedback', 'GET', token)
  if (!Array.isArray(rows)) throw new Error('Invalid response list.')
  const context = Buffer.from('devtool-feedback/1/' + id)
  const results: ArtifactFeedback[] = []
  for (const row of rows.slice(0, 1000)) {
    if (typeof row?.data !== 'string' || row.data.length > 24000 || !Number.isSafeInteger(row.createdAt)) continue
    try {
      const data = Buffer.from(row.data, 'base64')
      if (data.length < 1148) continue
      const peer = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x: data.subarray(1088, 1120).toString('base64url') } })
      const ikm = Buffer.concat([
        decapsulate(pq, data.subarray(0, 1088)), diffieHellman({ privateKey: x, publicKey: peer })
      ])
      const key = hkdfSync('sha256', ikm, context, createHash('sha256').update(data.subarray(0, 1120)).digest(), 32)
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), data.subarray(1120, 1132))
      decipher.setAAD(context)
      decipher.setAuthTag(data.subarray(-16))
      const feedback = JSON.parse(Buffer.concat([decipher.update(data.subarray(1132, -16)), decipher.final()]).toString())
      if (typeof feedback.vote !== 'string' || typeof feedback.name !== 'string' || typeof feedback.comment !== 'string') continue
      results.push({ vote: feedback.vote.slice(0, 160), name: feedback.name.slice(0, 80), comment: feedback.comment.slice(0, 2000), createdAt: row.createdAt })
    } catch {
      // A malformed or tampered submission must not hide valid responses.
    }
  }
  return results
}
