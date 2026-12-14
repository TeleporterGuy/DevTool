import { isDeepStrictEqual } from 'node:util'
import { Buffer } from 'node:buffer'
import {
  createPrivateKey, createPublicKey, decapsulate, encapsulate, generateKeyPairSync,
  hkdfSync, sign, verify, type KeyObject
} from 'node:crypto'
import { b64uDecode, b64uDecodeLength, b64uEncode, concatBytes, utf8Decode, utf8Encode } from './encoding.ts'
import { ProtocolError } from './errors.ts'
import { ed25519Sign, ed25519Verify, generateX25519, type KeyPair } from './keys.ts'
import { HandshakeState } from './noise.ts'

// Node 24 supports these algorithms, but raw public key and seed import require
// newer Node. Use the fixed SPKI and seed-only PKCS#8 encodings on all platforms.
const DSA_PRIVATE = Buffer.from('3034020100300b060960864801650304031204228020', 'hex')
const DSA_PUBLIC = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex')
const KEM_PUBLIC = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex')

function publicKey(prefix: Buffer, raw: Uint8Array): KeyObject {
  return createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([prefix, raw]) })
}

function exportKey(publicKey: KeyObject, prefix: Buffer): string {
  const bytes = publicKey.export({ type: 'spki', format: 'der' })
  if (!bytes.subarray(0, prefix.length).equals(prefix)) throw new ProtocolError('unexpected post-quantum public key')
  return b64uEncode(bytes.subarray(prefix.length))
}

/** Domain-separated, stable recipient key for sealed project transfers. */
export function moveKemKey(edSeed: Uint8Array): { privateKey: KeyObject; publicKey: string } {
  if (edSeed.length !== 32) throw new ProtocolError('expected a 32-byte signing seed')
  const seed = new Uint8Array(hkdfSync('sha256', edSeed, '', 'devtool-move-ml-kem-768-v1', 64))
  const prefix = Buffer.from('3054020100300b060960864801650304040204428040', 'hex')
  const privateKey = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([prefix, seed]) })
  return { privateKey, publicKey: exportKey(createPublicKey(privateKey), KEM_PUBLIC) }
}

export function kemPublicKey(raw: string): KeyObject {
  return publicKey(KEM_PUBLIC, b64uDecodeLength(raw, 1184))
}

function signingKey(edSeed: Uint8Array): { key: KeyObject; pqPub: string } {
  const seed = new Uint8Array(hkdfSync('sha256', edSeed, '', 'devtool-ml-dsa-65-v1', 32))
  const key = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([DSA_PRIVATE, seed]) })
  return { key, pqPub: exportKey(createPublicKey(key), DSA_PUBLIC) }
}

function validSignature(pub: string, sig: string, message: Uint8Array): boolean {
  try {
    return verify(null, message, publicKey(DSA_PUBLIC, b64uDecodeLength(pub, 1952)), b64uDecodeLength(sig, 3309))
  } catch {
    return false
  }
}

export interface HybridAuth {
  pqPub?: string
  pqSig?: string
  pqBind?: string
}

function authMessage(pub: string, pqPub: string, payload: Uint8Array): Uint8Array {
  return concatBytes(utf8Encode(`devtool-hybrid-auth-v1\n${pub}\n${pqPub}\n`), payload)
}

export function signHybridAuth(seed: Uint8Array, pub: string, payload: Uint8Array): Required<HybridAuth> {
  const { key, pqPub } = signingKey(seed)
  const message = authMessage(pub, pqPub, payload)
  return { pqPub, pqSig: b64uEncode(sign(null, message, key)), pqBind: b64uEncode(ed25519Sign(seed, message)) }
}

export function parseHybridAuth(o: Record<string, unknown>): HybridAuth {
  if (o.pqPub === undefined && o.pqSig === undefined && o.pqBind === undefined) return {}
  if (typeof o.pqPub !== 'string' || typeof o.pqSig !== 'string' || typeof o.pqBind !== 'string') {
    throw new ProtocolError('incomplete hybrid authentication')
  }
  b64uDecodeLength(o.pqPub, 1952)
  b64uDecodeLength(o.pqSig, 3309)
  b64uDecodeLength(o.pqBind, 64)
  return { pqPub: o.pqPub, pqSig: o.pqSig, pqBind: o.pqBind }
}

/** Caller must also check the existing Ed25519 signature and the stored key pin. */
export function verifyHybridAuth(auth: HybridAuth & { pub: string }, payload: Uint8Array): boolean {
  const { pub, pqPub, pqSig, pqBind } = auth
  if (pqPub === undefined && pqSig === undefined && pqBind === undefined) return true
  if (!pqPub || !pqSig || !pqBind) return false
  const message = authMessage(pub, pqPub, payload)
  return ed25519Verify(b64uDecodeLength(pub, 32), message, b64uDecodeLength(pqBind, 64)) && validSignature(pqPub, pqSig, message)
}

/**
 * DevTool hybrid extension to IK. Negotiation lives inside the authenticated
 * Noise hello, so an intermediary cannot strip it. Only a previously unpinned
 * peer can omit the entire extension. Both sides mix in the fresh KEM secret
 * after the two hellos, before traffic keys are split. See protocol/HYBRID.md.
 */
export class HybridHandshake {
  readonly #noise: HandshakeState
  readonly #localE = generateX25519()
  readonly #prologue: string
  readonly #local: KeyPair
  readonly #seed: Uint8Array
  readonly #initiator: boolean
  #remoteE?: Uint8Array
  #offer?: string
  #offerBody?: string
  #private?: KeyObject
  #secret?: Uint8Array
  #ciphertext?: string
  #peer?: string

  constructor(prologue: Uint8Array, local: KeyPair, seed: Uint8Array, remote?: Uint8Array) {
    this.#initiator = !!remote
    this.#prologue = utf8Decode(prologue)
    this.#local = local
    this.#seed = seed
    this.#noise = new HandshakeState(this.#initiator, { prologue, s: local, e: this.#localE, rs: remote })
  }

  get remoteStatic(): Uint8Array | null { return this.#noise.remoteStatic }
  get peerKey(): string | undefined { return this.#peer }

  #signatureInput(initiator: boolean, pq: string, pqBody: string): Uint8Array {
    const [si, sr] = this.#initiator ? [this.#local.pub, this.remoteStatic!] : [this.remoteStatic!, this.#local.pub]
    const [ei, er] = this.#initiator ? [this.#localE.pub, this.#remoteE] : [this.#remoteE, this.#localE.pub]
    return utf8Encode([
      'devtool-hybrid-ik-v2', this.#prologue, initiator ? 'initiator' : 'responder',
      b64uEncode(si), b64uEncode(sr), this.#offer, pq, b64uEncode(ei!), b64uEncode(initiator ? ei! : er!),
      this.#offerBody, pqBody
    ].join('\n'))
  }

  writeMessage(payload: Uint8Array): Uint8Array {
    if (!this.#initiator && !this.#offer) return this.#noise.writeMessage(payload)
    let pq: string
    if (this.#initiator) {
      const pair = generateKeyPairSync('ml-kem-768')
      this.#private = pair.privateKey
      this.#offer = pq = exportKey(pair.publicKey, KEM_PUBLIC)
    } else {
      if (!this.#ciphertext) throw new ProtocolError('unverified hybrid offer')
      pq = this.#ciphertext
    }
    const { key, pqPub } = signingKey(this.#seed)
    // Carry the exact bytes so independent JSON serializers need no shared canonicalization.
    const pqBody = b64uEncode(payload)
    if (this.#initiator) this.#offerBody = pqBody
    const pqSig = b64uEncode(sign(null, this.#signatureInput(this.#initiator, pq, pqBody), key))
    const json = { ...JSON.parse(utf8Decode(payload)), pq, pqPub, pqSig, pqBody }
    return this.#noise.writeMessage(utf8Encode(JSON.stringify(json)))
  }

  readMessage(message: Uint8Array): Uint8Array {
    const payload = this.#noise.readMessage(message)
    this.#remoteE = message.slice(0, 32)
    try {
      const { pq, pqPub, pqSig, pqBody, ...hello } = JSON.parse(utf8Decode(payload))
      if (pq === undefined && pqPub === undefined && pqSig === undefined && pqBody === undefined) return payload
      if (!isDeepStrictEqual(hello, JSON.parse(utf8Decode(b64uDecode(pqBody))))) {
        throw new ProtocolError('signed hello differs from negotiated fields')
      }
      const bytes = b64uDecodeLength(pq, this.#initiator ? 1088 : 1184)
      if (!this.#initiator) {
        this.#offer = pq
        this.#offerBody = pqBody
      }
      if (!validSignature(pqPub, pqSig, this.#signatureInput(!this.#initiator, pq, pqBody))) {
        throw new ProtocolError('invalid ML-DSA handshake signature')
      }
      if (this.#initiator) {
        this.#secret = decapsulate(this.#private!, bytes)
      } else {
        // Validate the KEM key before any pairing or pin gets written to disk.
        const { sharedKey, ciphertext } = encapsulate(publicKey(KEM_PUBLIC, bytes))
        this.#secret = sharedKey
        this.#ciphertext = b64uEncode(ciphertext)
      }
      this.#peer = pqPub
      return payload
    } catch (cause) {
      throw new ProtocolError('invalid hybrid handshake', { cause })
    }
  }

  split() {
    if (this.#peer && !this.#secret) throw new ProtocolError('missing hybrid secret')
    return this.#noise.split(this.#secret)
  }
}
