import { describe, expect, it } from 'vitest'
import { utf8Decode, utf8Encode } from './encoding.ts'
import { ProtocolError } from './errors.ts'
import { generateX25519 } from './keys.ts'
import { openBox, sealBox, SEAL_VERSION } from './seal.ts'

describe('sealed box', () => {
  it('opens only with the recipient key', () => {
    const host = generateX25519()
    const other = generateX25519()
    const sealed = sealBox(utf8Encode('AWS_SECRET=abc'), host.pub)
    expect(sealed[0]).toBe(SEAL_VERSION)
    expect(utf8Decode(openBox(sealed, host.priv))).toBe('AWS_SECRET=abc')
    expect(() => openBox(sealed, other.priv)).toThrow(ProtocolError)
  })

  it('uses a fresh ephemeral key every time', () => {
    const host = generateX25519()
    const a = sealBox(utf8Encode('x'), host.pub)
    const b = sealBox(utf8Encode('x'), host.pub)
    expect(Buffer.from(a.subarray(1, 33)).equals(Buffer.from(b.subarray(1, 33)))).toBe(false)
  })

  it('is deterministic given the ephemeral key and nonce', () => {
    const host = generateX25519()
    const eph = generateX25519()
    const nonce = new Uint8Array(12).fill(3)
    expect(sealBox(utf8Encode('x'), host.pub, eph, nonce)).toEqual(sealBox(utf8Encode('x'), host.pub, eph, nonce))
  })

  it('refuses a tampered, truncated or unknown box', () => {
    const host = generateX25519()
    const sealed = sealBox(new Uint8Array(100).fill(1), host.pub)
    for (const at of [0, 5, 40, sealed.length - 1]) {
      const bad = Uint8Array.from(sealed)
      bad[at] ^= 1
      expect(() => openBox(bad, host.priv)).toThrow(ProtocolError)
    }
    expect(() => openBox(sealed.subarray(0, 40), host.priv)).toThrow(ProtocolError)
  })

  it('seals an empty plaintext', () => {
    const host = generateX25519()
    expect(openBox(sealBox(new Uint8Array(0), host.pub), host.priv)).toEqual(new Uint8Array(0))
  })
})
