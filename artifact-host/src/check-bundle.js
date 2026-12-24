// Fail the image build if the bundled browser implementation and Node disagree.
import { strict as assert } from 'node:assert'
import { createPublicKey, decapsulate, diffieHellman, generateKeyPairSync } from 'node:crypto'
import { encapsulate } from '../public/kem.js'

const pq = generateKeyPairSync('ml-kem-768')
const x = generateKeyPairSync('x25519')
const raw = (key, length) => key.export({ format: 'der', type: 'spki' }).subarray(-length)
const reply = encapsulate(new Uint8Array(raw(pq.publicKey, 1184)), new Uint8Array(raw(x.publicKey, 32)))
const peer = createPublicKey({ format: 'jwk', key: {
  kty: 'OKP', crv: 'X25519', x: Buffer.from(reply.xPublic).toString('base64url')
} })
assert.equal(reply.pqCiphertext.length, 1088)
assert.deepEqual(decapsulate(pq.privateKey, reply.pqCiphertext), Buffer.from(reply.pqSecret))
assert.deepEqual(diffieHellman({ privateKey: x.privateKey, publicKey: peer }), Buffer.from(reply.xSecret))
