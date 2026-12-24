import { test, vi, type TestContext } from 'vitest'
import { existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createPublicKey, encapsulate, diffieHellman, generateKeyPairSync } from 'node:crypto'
import { Host } from '../src/host.ts'
import { defaults, Store } from '../src/store.ts'
import { openSnapshot, sealReply } from '../public/crypto.js'
import { artifactHostOrigin, publishArtifact, readFeedback, redeemInvite, revokeArtifact } from '../../src/shared/artifact-sharing.ts'

const origin = 'https://share.example'
const snapshot = { title: 'Card', html: '<button>private-source</button>', choices: ['A', 'B'] }

// Dispatch real publisher requests into SQLite without binding a socket.
function service(t: TestContext, limits = defaults) {
  const store = new Store(':memory:', limits)
  const host = new Host(store)
  t.onTestFinished(() => { store.db.close(); vi.restoreAllMocks() })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const req = new Request(url, init)
    assert.equal(new URL(req.url).origin, origin)
    assert.equal(new URL(req.url).hash, '')
    return host.handle({
      path: new URL(req.url).pathname, headers: req.headers, method: req.method,
      body: async limit => {
        const data = new Uint8Array(await req.arrayBuffer())
        if (data.length <= limit) return data
      }
    }, 'client')
  })
  return store
}

test('protects invitations, publisher scope and static snapshots', async t => {
  const store = service(t)
  const code = store.invite()
  const token = await redeemInvite(origin, code)
  await assert.rejects(redeemInvite(origin, code))
  await assert.rejects(publishArtifact(origin, code, snapshot, 'interactive'))
  await assert.rejects(publishArtifact(origin, token, snapshot, 'view'))
  const image = 'data:image/png;base64,abc'
  const share = await publishArtifact(origin, token, { ...snapshot, image }, 'view')
  const { pathname, hash } = new URL(share.url)
  const id = pathname.slice(3)
  const api = origin + '/api/shares/' + id
  const page = await fetch(origin + pathname)
  assert.ok(page.headers.get('Content-Security-Policy')?.includes("frame-ancestors 'none'"))
  assert.ok(!(await page.text()).includes('private-source'))
  const response = await fetch(api)
  const data = new Uint8Array(await response.arrayBuffer())
  assert.ok(!Buffer.from(data).includes('data:image'))
  assert.deepEqual(await openSnapshot(id, 'view', hash.slice(1), data), { title: 'Card', image })
  await assert.rejects(openSnapshot(id, 'interactive', hash.slice(1), data))
  await assert.rejects(openSnapshot(id, 'view', 'z'.repeat(43), data))
  await revokeArtifact(share, await redeemInvite(origin, store.invite()))
  assert.equal((await fetch(api)).status, 200)
  await revokeArtifact(share, token)
  assert.equal((await fetch(api)).status, 404)
})

test('quota, expiration, and administrative revocation', async t => {
  const store = service(t, { ...defaults, shares: 1 })
  const token = await redeemInvite(origin, store.invite())
  const share = await publishArtifact(origin, token, snapshot, 'interactive')
  await assert.rejects(publishArtifact(origin, token, snapshot, 'interactive'), /quota/)
  const api = origin + '/api/shares/' + new URL(share.url).pathname.slice(3)
  store.db.exec('UPDATE shares SET expires = 0')
  assert.equal((await fetch(api)).status, 404)
  await publishArtifact(origin, token, snapshot, 'interactive')
  store.db.exec('DELETE FROM publishers')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM shares').get()?.n, 0)
  await assert.rejects(publishArtifact(origin, token, snapshot, 'interactive'))
})

// Native reference encapsulation uses the same raw public keys as the browser.
function nativeKem(pq: Uint8Array, x: Uint8Array) {
  const pqKey = createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex'), pq]) })
  const xKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(x).toString('base64url') } })
  const { ciphertext, sharedKey } = encapsulate(pqKey)
  const pair = generateKeyPairSync('x25519')
  return {
    pqCiphertext: ciphertext, pqSecret: sharedKey,
    xPublic: pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32),
    xSecret: diffieHellman({ privateKey: pair.privateKey, publicKey: xKey })
  }
}

for (const browser of [false, true]) {
  test.skipIf(browser && !existsSync(new URL('../public/kem.js', import.meta.url)))('private feedback, ' + (browser ? 'browser bundle' : 'native KEM'), async t => {
    const kem = browser ? (await import('../public/kem.js')).encapsulate : nativeKem
    const store = service(t, { ...defaults, comments: 2 })
    const token = await redeemInvite(origin, store.invite())
    const share = await publishArtifact(origin, token, snapshot, 'feedback')
    const { pathname, hash } = new URL(share.url)
    const id = pathname.slice(3)
    const api = origin + '/api/shares/' + id
    const response = await fetch(api)
    const data = new Uint8Array(await response.arrayBuffer())
    assert.ok(!Buffer.from(data).includes('private-source'))
    const { html, feedback } = await openSnapshot(id, 'feedback', hash.slice(1), data)
    assert.equal(html, snapshot.html)
    assert.deepEqual(feedback.choices, snapshot.choices)
    const reply = { name: 'A reader', vote: 'B', comment: 'Keep those colors' }
    const body = await sealReply(id, feedback, reply, kem)
    assert.ok(!Buffer.from(body).includes(reply.comment))
    const path = api + '/feedback'
    const send = (write: string) => fetch(path, { method: 'POST', headers: { Authorization: 'Bearer ' + write }, body })
    assert.equal((await send(token)).status, 401)
    assert.equal((await send(feedback.write)).status, 201)
    assert.equal((await send(feedback.write)).status, 429)
    body[10] ^= 1
    assert.equal((await send(feedback.write)).status, 201)
    body[9] ^= 2
    assert.equal((await send(feedback.write)).status, 429)
    await assert.rejects(readFeedback(share, feedback.write))
    await assert.rejects(readFeedback(share, await redeemInvite(origin, store.invite())))
    const replies = await readFeedback(share, token)
    assert.equal(replies.length, 1)
    assert.deepEqual(replies[0], { ...reply, createdAt: replies[0].createdAt })
    await revokeArtifact(share, token)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM replies').get()?.n, 0)
  })
}

test('allows HTTPS or loopback, rejects embedded credentials and paths', () => {
  for (const bad of ['https://a:b@host.test', 'http://host.test', 'https://host.test/a']) assert.throws(() => artifactHostOrigin(bad))
  assert.equal(artifactHostOrigin('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
})

test('viewer accepts selections only from the preview and leaves the comment editable', async t => {
  const { JSDOM } = await import('jsdom')
  const store = service(t)
  const token = await redeemInvite(origin, store.invite())
  const share = await publishArtifact(origin, token, snapshot, 'feedback')
  const dom = new JSDOM(await (await fetch(share.url.split('#')[0])).text(), { url: share.url })
  const { window } = dom
  const { document } = window
  const dispatch = globalThis.fetch
  vi.stubGlobal('fetch', (path: string) => dispatch(new URL(path, origin)))
  vi.stubGlobal('window', window)
  vi.stubGlobal('location', window.location)
  vi.stubGlobal('document', document)
  vi.stubGlobal('Option', window.Option)
  t.onTestFinished(() => { window.close(); vi.unstubAllGlobals() })
  await import('../public/viewer.js')
  await vi.waitFor(() => assert.equal(document.querySelector('aside')?.hidden, false))
  const frame = document.querySelector('iframe')!
  assert.equal(frame.src, origin + '/frame.html')
  const vote = document.querySelector<HTMLInputElement>('#vote')!
  const comment = document.querySelector<HTMLTextAreaElement>('#comment')!
  comment.value = 'Use the other color'
  const select = (source: Window | null) => window.dispatchEvent(new window.MessageEvent('message', {
    source, origin: 'null', data: { label: 'B' }
  }))
  select(null)
  assert.equal(vote.value, '')
  select(frame.contentWindow)
  assert.equal(vote.value, 'B')
  assert.equal(comment.value, 'Use the other color')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM replies').get()?.n, 0)
})
