// Browser-only imports. Bundle locally at image build time, never fetch a dependency from a CDN.
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { x25519 } from '@noble/curves/ed25519.js'

export function encapsulate(pq, x) {
  const { cipherText: pqCiphertext, sharedSecret: pqSecret } = ml_kem768.encapsulate(pq)
  const ephemeral = x25519.keygen()
  return { pqCiphertext, pqSecret, xPublic: ephemeral.publicKey, xSecret: x25519.getSharedSecret(ephemeral.secretKey, x) }
}
