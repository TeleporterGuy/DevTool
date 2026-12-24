import { createCipheriv, createDecipheriv, decapsulate, encapsulate, hkdfSync, randomBytes } from 'node:crypto'
import { concatBytes, toBytes, utf8Encode } from './encoding.ts'
import { ProtocolError } from './errors.ts'
import { generateX25519, x25519Dh, x25519FromPrivate } from './keys.ts'
import { kemPublicKey, moveKemKey } from './hybrid.ts'
import type { KeyPair } from './keys.ts'

/**
 * A sealed box for one host's X25519 key: project secrets travelling host to
 * host (a move now, task balancing later) are sealed by the sender to the
 * target's long-term key and only that host can open them.
 *
 *     0x01 || ephPub(32) || nonce(12) || AES-256-GCM(key, nonce, plaintext, aad = 0x01 || ephPub) || tag(16)
 *     key = HKDF-SHA256(ikm = X25519(eph, recipient), salt = ephPub || recipientPub, info = "devtool-secrets-v1")
 *
 * A fresh ephemeral key per box, so the key is never reused. The sender can't
 * open what it sealed. TypeScript only: the phone never seals host to host.
 *
 * Not re-exported from `index.ts`: the server bootstrap bundles that barrel into
 * the committed `site/server/bootstrap.mjs`, which this module has no business
 * changing. Import it as `protocol/ts/seal.ts`.
 */

export const SEAL_INFO = 'devtool-secrets-v1'
export const SEAL_VERSION = 0x01
const HEADER_BYTES = 1 + 32
const NONCE_BYTES = 12
const TAG_BYTES = 16

function sealKey(dh: Uint8Array, ephPub: Uint8Array, recipientPub: Uint8Array): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', dh, concatBytes(ephPub, recipientPub), utf8Encode(SEAL_INFO), 32))
}

/** Seals `plaintext` to `recipientPub`. `eph` and `nonce` are for test vectors only. */
export function sealBox(plaintext: Uint8Array, recipientPub: Uint8Array, eph: KeyPair = generateX25519(), nonce: Uint8Array = toBytes(randomBytes(NONCE_BYTES))): Uint8Array {
  if (nonce.length !== NONCE_BYTES) throw new ProtocolError('nonce must be 12 bytes')
  const key = sealKey(x25519Dh(eph.priv, recipientPub), eph.pub, recipientPub)
  const header = concatBytes(Uint8Array.of(SEAL_VERSION), eph.pub)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(header)
  return concatBytes(header, nonce, toBytes(cipher.update(plaintext)), toBytes(cipher.final()), toBytes(cipher.getAuthTag()))
}

/** Opens a box sealed to the key pair `recipientPriv` belongs to. Throws ProtocolError when it isn't one or doesn't authenticate. */
export function openBox(sealed: Uint8Array, recipientPriv: Uint8Array): Uint8Array {
  if (sealed.length < HEADER_BYTES + NONCE_BYTES + TAG_BYTES) throw new ProtocolError('sealed box is too short')
  if (sealed[0] !== SEAL_VERSION) throw new ProtocolError('unknown sealed box version')
  const header = sealed.subarray(0, HEADER_BYTES)
  const ephPub = sealed.subarray(1, HEADER_BYTES)
  const nonce = sealed.subarray(HEADER_BYTES, HEADER_BYTES + NONCE_BYTES)
  const body = sealed.subarray(HEADER_BYTES + NONCE_BYTES, sealed.length - TAG_BYTES)
  const tag = sealed.subarray(sealed.length - TAG_BYTES)
  const recipient = x25519FromPrivate(recipientPriv)
  const key = sealKey(x25519Dh(recipient.priv, ephPub), ephPub, recipient.pub)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
    decipher.setAAD(header)
    decipher.setAuthTag(tag)
    return concatBytes(toBytes(decipher.update(body)), toBytes(decipher.final()))
  } catch (err) {
    throw new ProtocolError('sealed box does not open', { cause: err })
  }
}

/**
 * V2 wraps the entire v1 box with AES-256-GCM using a fresh ML-KEM-768
 * encapsulation. Either layer protects the payload independently. A failed
 * decapsulation or authentication never retries as v1.
 *
 *     0x02 || kemCiphertext(1088) || nonce(12) || wrapped v1 box || tag(16)
 */
export const HYBRID_SEAL_VERSION = 0x02
const HYBRID_HEADER_BYTES = 1 + 1088

export function sealHybridBox(plaintext: Uint8Array, recipientPub: Uint8Array, kemPub: string): Uint8Array {
  const { sharedKey, ciphertext } = encapsulate(kemPublicKey(kemPub))
  const header = concatBytes(Uint8Array.of(HYBRID_SEAL_VERSION), ciphertext)
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', sharedKey, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(header)
  return concatBytes(header, nonce, cipher.update(sealBox(plaintext, recipientPub)), cipher.final(), cipher.getAuthTag())
}

/** Accept v1 packs from existing peers and in-flight moves. */
export function openMoveBox(sealed: Uint8Array, recipientPriv: Uint8Array, edSeed: Uint8Array): Uint8Array {
  if (sealed[0] !== HYBRID_SEAL_VERSION) return openBox(sealed, recipientPriv)
  const offset = HYBRID_HEADER_BYTES + NONCE_BYTES
  if (sealed.length < offset + TAG_BYTES) throw new ProtocolError('hybrid sealed box is too short')
  const header = sealed.subarray(0, HYBRID_HEADER_BYTES)
  const nonce = sealed.subarray(HYBRID_HEADER_BYTES, offset)
  try {
    const key = decapsulate(moveKemKey(edSeed).privateKey, header.subarray(1))
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
    decipher.setAAD(header)
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES))
    const inner = concatBytes(decipher.update(sealed.subarray(offset, -TAG_BYTES)), decipher.final())
    return openBox(inner, recipientPriv)
  } catch (cause) {
    throw new ProtocolError('hybrid sealed box does not open', { cause })
  }
}
