import { describe, expect, it } from 'vitest'
import {
  HybridHandshake, ProtocolError, b64uEncode, buildHello, createInitiator, createResponder,
  generateEd25519, generateX25519, parseClientMessage, parsePushRegisterRequest,
  pushRegisterMessage, signHybridAuth, signPushRegister, utf8Decode, utf8Encode,
  verifyHello, verifyPushRegister
} from './index.ts'

describe('DevTool hybrid IK', () => {
  const prologue = utf8Encode('devtool-mobile-v1')
  const s = generateX25519()
  const rs = generateX25519()
  const sender = generateEd25519()
  const receiver = generateEd25519()
  const hello = utf8Encode('{"v":3}')
  const initiate = () => new HybridHandshake(prologue, s, sender.priv, rs.pub)
  const respond = () => new HybridHandshake(prologue, rs, receiver.priv)

  it('uses a fresh offer per session, stable identities, and matching traffic keys', () => {
    const run = () => {
      const i = initiate()
      const r = respond()
      const payload = JSON.parse(utf8Decode(r.readMessage(i.writeMessage(hello))))
      i.readMessage(r.writeMessage(hello))
      const a = i.split()
      const b = r.split()
      expect(a.decrypt(b.encrypt(hello))).toEqual(hello)
      expect(b.decrypt(a.encrypt(hello))).toEqual(hello)
      expect(r.peerKey).toBe(payload.pqPub)
      return { sender: r.peerKey, receiver: i.peerKey, offer: payload.pq }
    }
    const a = run()
    const b = run()
    expect(a.sender).toBeTruthy()
    expect(a.receiver).toBeTruthy()
    expect(a.sender).toBe(b.sender)
    expect(a.receiver).toBe(b.receiver)
    expect(a.offer).not.toBe(b.offer)
  })

  it('binds feature negotiation and rejects a conflicting signed body', () => {
    const original = JSON.parse(utf8Decode(respond().readMessage(initiate().writeMessage(hello))))
    expect(JSON.parse(Buffer.from(original.pqBody, 'base64url').toString())).toEqual({ v: 3 })
    const changed = utf8Encode(JSON.stringify({ ...original, features: ['unexpected'] }))
    const replacement = createInitiator({ s, rs: rs.pub, prologue })
    expect(() => respond().readMessage(replacement.writeMessage(changed))).toThrow(/invalid hybrid handshake/)
  })

  it('rejects signed fields copied to another Noise ephemeral, and incomplete extensions', () => {
    const original = respond().readMessage(initiate().writeMessage(hello))
    for (const payload of [original, utf8Encode('{"pqPub":"only-one-field"}')]) {
      const replacement = createInitiator({ s, rs: rs.pub, prologue })
      expect(() => respond().readMessage(replacement.writeMessage(payload))).toThrow(ProtocolError)
    }
  })

  it('an unpinned legacy responder and an upgraded initiator still agree', () => {
    const i = initiate()
    const r = createResponder({ s: rs, prologue })
    r.readMessage(i.writeMessage(hello))
    i.readMessage(r.writeMessage(hello))
    expect(i.peerKey).toBeUndefined()
    expect(i.split().decrypt(r.split().encrypt(hello))).toEqual(hello)
  })
})

describe('hybrid device authentication', () => {
  const ed = generateEd25519()
  const nonce = b64uEncode(new Uint8Array(32))
  it('requires both the additional Ed25519 binding and the ML-DSA signature', () => {
    const msg = buildHello({ role: 'desktop', nonce, ed25519Priv: ed.priv, ed25519Pub: ed.pub, hybrid: true })
    expect(parseClientMessage(JSON.stringify(msg))).toEqual(msg)
    expect(verifyHello(msg, nonce)).toBeTruthy()
    expect(verifyHello({ ...msg, pqSig: b64uEncode(new Uint8Array(3309)) }, nonce)).toBeNull()
    expect(verifyHello({ ...msg, pqBind: msg.sig }, nonce)).toBeNull()
    expect(() => parseClientMessage(JSON.stringify({ ...msg, pqBind: undefined }))).toThrow(ProtocolError)
  })

  it('authenticates push registration with the same keys', () => {
    const req = signPushRegister(ed.priv, ed.pub, 'aa'.repeat(32), 'sandbox', 123)
    const hybrid = signHybridAuth(ed.priv, req.pub, pushRegisterMessage(req.token, req.env, req.ts))
    const parsed = parsePushRegisterRequest({ ...req, ...hybrid })
    expect(verifyPushRegister(parsed, req.ts)).toBeTruthy()
    expect(verifyPushRegister({ ...parsed, pqBind: req.sig }, req.ts)).toBeNull()
    expect(() => parsePushRegisterRequest({ ...req, pqPub: hybrid.pqPub })).toThrow(ProtocolError)
  })
})
