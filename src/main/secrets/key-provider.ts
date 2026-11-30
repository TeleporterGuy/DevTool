import fs from 'fs'
import path from 'path'
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import type { SecretEncryptor } from '../mobile/identity'

/**
 * The key a host encrypts its project secrets with at rest. Each entry is
 * encrypted on its own and bound to `aad` (`projectId|name`), so an entry copied
 * under another project or name doesn't decrypt.
 *
 * A desktop uses the OS keychain (Electron `safeStorage`); a server, which has
 * none, a random key in a file of its own outside the data dir. TPM sealing can
 * come later behind the same interface.
 */
export interface KeyProvider {
  readonly kind: 'safeStorage' | 'key-file'
  /** Whether `encrypt` can work on this host right now. */
  isAvailable(): boolean
  encrypt(plaintext: Buffer, aad: string): Buffer
  /** Throws when the blob doesn't decrypt or belongs to another `aad`. */
  decrypt(blob: Buffer, aad: string): Buffer
}

/** The AAD every entry is bound to. */
export function secretAad(projectId: string, name: string): string {
  return `${projectId}|${name}`
}

/**
 * `safeStorage` over strings, without AAD of its own: the AAD goes inside the
 * plaintext and is checked after decrypting, which gives the same binding.
 */
export class SafeStorageKeyProvider implements KeyProvider {
  readonly kind = 'safeStorage' as const

  constructor(private readonly encryptor: SecretEncryptor) {}

  isAvailable(): boolean {
    try {
      return this.encryptor.isAvailable()
    } catch {
      return false
    }
  }

  encrypt(plaintext: Buffer, aad: string): Buffer {
    return this.encryptor.encrypt(JSON.stringify({ v: 2, aad, data: plaintext.toString('base64') }))
  }

  decrypt(blob: Buffer, aad: string): Buffer {
    const parsed = JSON.parse(this.encryptor.decrypt(blob)) as { v?: unknown; aad?: unknown; data?: unknown }
    if (parsed.v !== 2 || typeof parsed.data !== 'string') throw new Error('Not a project secret')
    if (parsed.aad !== aad) throw new Error('The secret belongs to another project or name')
    return Buffer.from(parsed.data, 'base64')
  }

  /** A v1 `secrets.json` value: the bare string, encrypted with no AAD. Migration only. */
  decryptLegacy(blob: Buffer): string {
    return this.encryptor.decrypt(blob)
  }
}

const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const BLOB_VERSION = 0x01

/**
 * A random 32-byte key in `keyPath` (file 0600, folder 0700), made on first use;
 * AES-256-GCM per entry: `0x01 || nonce(12) || ciphertext || tag(16)`.
 *
 * On a server the key lives in `<serverHome>/keys/secrets.key`, beside the data
 * dir rather than in it, so a backup, log bundle or copied data dir never holds
 * both the secrets and their key. Lose the key and the secrets are gone.
 */
export class KeyFileProvider implements KeyProvider {
  readonly kind = 'key-file' as const
  private key: Buffer | null = null

  constructor(private readonly keyPath: string) {}

  isAvailable(): boolean {
    try {
      this.load()
      return true
    } catch {
      return false
    }
  }

  encrypt(plaintext: Buffer, aad: string): Buffer {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.load(), nonce, { authTagLength: TAG_BYTES })
    cipher.setAAD(Buffer.from(aad, 'utf-8'))
    return Buffer.concat([Buffer.from([BLOB_VERSION]), nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  }

  decrypt(blob: Buffer, aad: string): Buffer {
    if (blob.length < 1 + NONCE_BYTES + TAG_BYTES || blob[0] !== BLOB_VERSION) throw new Error('Not a project secret')
    const nonce = blob.subarray(1, 1 + NONCE_BYTES)
    const tag = blob.subarray(blob.length - TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', this.load(), nonce, { authTagLength: TAG_BYTES })
    decipher.setAAD(Buffer.from(aad, 'utf-8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(blob.subarray(1 + NONCE_BYTES, blob.length - TAG_BYTES)), decipher.final()])
  }

  private load(): Buffer {
    if (this.key) return this.key
    const dir = path.dirname(this.keyPath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { fs.chmodSync(dir, 0o700) } catch { /* not on every filesystem */ }
    let key: Buffer
    try {
      // `wx`: two processes starting at once must not each write a key of their own.
      const fresh = randomBytes(KEY_BYTES)
      fs.writeFileSync(this.keyPath, fresh, { mode: 0o600, flag: 'wx' })
      key = fresh
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      key = fs.readFileSync(this.keyPath)
    }
    // Never replace a key that is there but wrong: that would lose every secret for good.
    if (key.length !== KEY_BYTES) throw new Error(`${this.keyPath} is not a ${KEY_BYTES}-byte key`)
    this.key = key
    return key
  }
}

/** Where a server keeps its secrets key: `<serverHome>/keys/secrets.key`. */
export function serverSecretsKeyPath(serverHome: string): string {
  return path.join(serverHome, 'keys', 'secrets.key')
}
