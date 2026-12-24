// Browser implementation. The viewer never passes key material to the sandbox.
const utf8 = new TextEncoder()
const decode = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
const concat = (...parts) => {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let i = 0
  for (const part of parts) { bytes.set(part, i); i += part.length }
  return bytes
}

export async function openSnapshot(id, mode, secret, data) {
  if (!/^[\w-]{43}$/.test(secret) || !['view', 'interactive', 'feedback'].includes(mode)) throw new Error('Invalid link')
  const key = await crypto.subtle.importKey('raw', decode(secret), 'AES-GCM', false, ['decrypt'])
  const additionalData = utf8.encode('devtool-artifact/1/' + id + '/' + mode)
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12), additionalData }, key, data.slice(12))
  return JSON.parse(new TextDecoder().decode(plain))
}

export async function sealReply(id, feedback, reply, encapsulate) {
  const { pqSecret, xSecret, pqCiphertext, xPublic } = encapsulate(decode(feedback.pq), decode(feedback.x))
  const header = concat(pqCiphertext, xPublic)
  const salt = utf8.encode('devtool-feedback/1/' + id)
  const ikm = await crypto.subtle.importKey('raw', concat(pqSecret, xSecret), 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: await crypto.subtle.digest('SHA-256', header) }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: salt }, key, utf8.encode(JSON.stringify(reply)))
  return concat(header, iv, new Uint8Array(encrypted))
}
