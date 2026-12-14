import { describe, expect, it } from 'vitest'
import { b64uEncode, buildHello, deviceId, generateEd25519, tokenHash, type ClientMessage, type Role } from '../../protocol/ts/index.ts'
import { createRelay } from '../src/relay.ts'
import { MemoryStore } from '../src/store.ts'

describe('relay hybrid authentication', () => {
  it('requires hybrid credentials for new pairs and pins both keys even when the phone is away at approval', () => {
    const store = new MemoryStore()
    const relay = createRelay({ store })
    function connect(role: Role, device: ReturnType<typeof generateEd25519>, hybrid: boolean) {
      const messages: Array<{ t: string; nonce?: string; code?: string }> = []
      const client = relay.open({
        send: (text) => messages.push(JSON.parse(text)), sendBinary() {}, close() {}, terminate() {},
        bufferedBytes: () => 0, onBufferBelow() {}, setBufferCap() {}, pause() {}, resume() {}
      }, { ip: '127.0.0.1' })
      const send = (msg: ClientMessage) => client.message(Buffer.from(JSON.stringify(msg)), false)
      send(buildHello({ role, hybrid, nonce: messages[0].nonce!, ed25519Priv: device.priv, ed25519Pub: device.pub }))
      return { messages, send, close: client.closed }
    }
    try {
      const owner = generateEd25519()
      const guest = generateEd25519()
      const token = new Uint8Array(32).fill(17)
      const desktop = connect('desktop', owner, true)
      desktop.send({ t: 'offer', tokenHash: b64uEncode(tokenHash(token)), exp: Math.floor(Date.now() / 1000) + 60 })
      const join = { t: 'pair', to: deviceId(owner.pub), token: b64uEncode(token) } as const
      const old = connect('phone', guest, false)
      old.send(join)
      expect(old.messages.at(-1)).toMatchObject({ t: 'error', code: 'forbidden' })
      old.close()
      const phone = connect('phone', guest, true)
      phone.send(join)
      expect(relay.stats().pending).toBe(1)
      phone.close()
      desktop.send({ t: 'authorize', phone: deviceId(guest.pub), pub: b64uEncode(guest.pub) })
      expect(store.countPairs(deviceId(owner.pub))).toBe(1)
      expect(connect('phone', guest, false).messages.at(-1)).toMatchObject({ t: 'error', code: 'auth' })
      expect(connect('desktop', owner, false).messages.at(-1)).toMatchObject({ t: 'error', code: 'auth' })
      expect(connect('phone', guest, true).messages[1].t).toBe('ready')
    } finally {
      relay.shutdown()
    }
  })
})
