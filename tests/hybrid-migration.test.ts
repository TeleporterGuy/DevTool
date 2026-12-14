import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { b64uEncode, deviceId, generateEd25519, generateX25519 } from '../protocol/ts/index.ts'
import { MemoryStore, SqliteStore } from '../relay/src/store'
import { buildHello } from '../src/main/host/link/handshake'
import { PeerStore } from '../src/main/host/link/peer-store'
import { LinkInitiator, answerHandshake, type HybridLinkIdentity } from '../src/main/host/link/secure'
import { encodeLinkMessage } from '../src/main/host/link/wire'

describe('hybrid migration', () => {
  it('pins the authenticated key on both paths and refuses downgrade across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-pin-'))
    try {
      const build = { version: 'test', commit: '', builtAt: '', bundleSha: '' }
      function identity(name: string) {
        const x = generateX25519()
        const ed = generateEd25519()
        const record = {
          id: deviceId(ed.pub), name, x25519Pub: b64uEncode(x.pub), ed25519Pub: b64uEncode(ed.pub), pairedAt: 0, lastSeen: null
        }
        new PeerStore(dir, name).add(record)
        const pin = (key?: string) => new PeerStore(dir, name).acceptHybrid(record.id, key)
        return { x, ed, pin, replace: () => new PeerStore(dir, name).add(record) }
      }
      const a = identity('desktop')
      const b = identity('server')
      const desktop = { seed: a.ed.priv, accept: b.pin }
      const server = { seed: b.ed.priv, accept: a.pin }
      function connect(i?: HybridLinkIdentity, r?: HybridLinkIdentity, path: 'relay' | 'direct' = 'relay') {
        const link = new LinkInitiator(a.x, b.x.pub, () => {}, path, i)
        const request = link.start(buildHello('devtool-desktop', build, 'Mac'))
        const reply = answerHandshake(b.x, request.subarray(1), () => buildHello('devtool-server', build, 'Host'),
          () => 'ok', () => {}, undefined, path, r)
        const channel = link.finish(reply.envelope.subarray(1)).channel!
        const data = encodeLinkMessage({ type: 'detach', client: 'win:1' })
        expect(reply.channel!.open(channel.seal(data)[0].subarray(1))).toEqual(data)
      }
      connect(desktop, undefined)
      connect(undefined, server)
      connect(desktop, server)
      connect(desktop, server, 'direct')
      expect(a.replace).toThrow(/Unpair/)
      expect(b.replace).toThrow(/Unpair/)
      expect(() => connect(undefined, server)).toThrow(/hybrid desktop key/)
      expect(() => connect(desktop, undefined, 'direct')).toThrow(/hybrid server key/)
      expect(() => connect({ ...desktop, seed: generateEd25519().priv }, server)).toThrow(/hybrid desktop key/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the relay pins paired devices, skips anonymous clients, and remembers after restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-relay-'))
    try {
      const db = join(dir, 'relay.db')
      for (const store of [new MemoryStore(), new SqliteStore(db)]) {
        expect(store.acceptHybrid('id', 'a', false)).toBe(true)
        expect(store.acceptHybrid('id', undefined, false)).toBe(true)
        expect(store.acceptHybrid('id', 'b', true)).toBe(true)
        expect(store.acceptHybrid('id', undefined, true)).toBe(false)
        expect(store.acceptHybrid('id', 'a', true)).toBe(false)
        store.close()
      }
      const store = new SqliteStore(db)
      expect(store.acceptHybrid('id', undefined, false)).toBe(false)
      expect(store.acceptHybrid('id', 'b', true)).toBe(true)
      store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
