import { createHash } from 'crypto'
import { b64uDecodeLength } from '../../../protocol/ts/encoding.ts'
import { sealBox, sealHybridBox } from '../../../protocol/ts/seal.ts'
import { isHomeTarget, safeSecretTarget } from '../../shared/project-secrets'
import { validSecretName } from '../../shared/secrets'
import type { MovedProjectSecret } from '../secrets/project-secret-store'

/**
 * A project's secrets on a move (SERVER.md §14, secrets plan step 4): the source
 * seals them to the target host's long-term X25519 key, the desktop carries the
 * ciphertext in the pack, the target opens them with its own identity and
 * re-encrypts them with its own key. Nothing in between can read them.
 */

/** Pack entry of the sealed secrets. */
export const MOVE_SECRETS_ENTRY = 'secrets.sealed'

/** What a host lends its moves for the project's secrets (its store and its identity). */
export interface MoveSecretsHost {
  /** Every secret of the project that decrypts here. */
  exportProject(projectId: string): MovedProjectSecret[]
  /** The names the project has here. */
  names(projectId: string): string[]
  /** The file targets the project's secrets here write to, by secret name. */
  targets(projectId: string): Record<string, string>
  /** Moved secrets in (they replace ones of the same name). */
  importMoved(projectId: string, secrets: readonly MovedProjectSecret[]): { added: string[] }
  /** Removes some of the project's secrets. */
  remove(projectId: string, names: readonly string[]): void
  /** Forgets all of the project's secrets (it lives on another host now). */
  deleteProject(projectId: string): void
  /** The public ML-KEM-768 recipient for hybrid project transfers. */
  kemPublicKey?(): string
  /** Opens a box sealed to this host's identity. */
  open(sealed: Uint8Array): Uint8Array
}

interface SealedPayload {
  v: 1
  projectId: string
  secrets: { name: string; kind: string; target?: string; nonSensitive?: string[]; confirm: boolean; savedAt: number; savedBy?: string; data: string }[]
}

/** The target's public key from `move-pack`'s `sealTo`; throws on anything but 32 bytes of base64url. */
export function sealRecipient(x25519Pub: string): Uint8Array {
  return b64uDecodeLength(x25519Pub, 32, 'the target key')
}

export function sealMoveSecrets(projectId: string, secrets: readonly MovedProjectSecret[], recipientPub: Uint8Array, kemPub?: string): Uint8Array {
  const payload: SealedPayload = {
    v: 1,
    projectId,
    secrets: secrets.map(s => ({
      name: s.name, kind: s.kind, ...(s.target ? { target: s.target } : {}), confirm: s.confirm, savedAt: s.savedAt,
      ...(s.nonSensitive ? { nonSensitive: s.nonSensitive } : {}),
      ...(s.savedBy ? { savedBy: s.savedBy } : {}), data: s.data.toString('base64')
    }))
  }
  const bytes = new Uint8Array(Buffer.from(JSON.stringify(payload), 'utf-8'))
  return kemPub === undefined ? sealBox(bytes, recipientPub) : sealHybridBox(bytes, recipientPub, kemPub)
}

/** Opens the sealed entry and checks it belongs to `projectId`; the store checks each secret again. */
export function openMoveSecrets(sealed: Uint8Array, open: (sealed: Uint8Array) => Uint8Array, projectId: string): MovedProjectSecret[] {
  let payload: SealedPayload
  try {
    payload = JSON.parse(Buffer.from(open(sealed)).toString('utf-8')) as SealedPayload
  } catch {
    throw new Error('The project\'s secrets in the pack can\'t be opened on this host.')
  }
  if (payload?.v !== 1 || payload.projectId !== projectId || !Array.isArray(payload.secrets)) {
    throw new Error('The project\'s secrets in the pack belong to another project.')
  }
  return payload.secrets.map(s => {
    if (!s || typeof s.name !== 'string' || typeof s.data !== 'string' || (s.kind !== 'value' && s.kind !== 'file')) throw new Error('The pack carries a damaged secret.')
    // Targets are normalised here, so the apply step's "already here" check and
    // the store compare the same spelling (`./a/../.env` is `.env`).
    let target: string | undefined
    if (s.target !== undefined) {
      const safe = typeof s.target === 'string' ? safeSecretTarget(s.target) : null
      if (!safe) throw new Error('The pack carries a secret with a bad target.')
      target = safe
    }
    return {
      name: s.name,
      kind: s.kind,
      ...(target ? { target } : {}),
      ...(Array.isArray(s.nonSensitive) ? { nonSensitive: s.nonSensitive.filter(k => typeof k === 'string' && validSecretName(k)) } : {}),
      confirm: s.confirm === true,
      savedAt: typeof s.savedAt === 'number' ? s.savedAt : Date.now(),
      ...(typeof s.savedBy === 'string' ? { savedBy: s.savedBy } : {}),
      data: Buffer.from(s.data, 'base64')
    }
  })
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * The project-path file secrets a task's folder may hold a copy of (delivery
 * writes them there): relative target → sha256 of the content. The move's file
 * scan leaves such a copy out, since the secret travels sealed.
 */
export function sealedProjectFiles(secrets: readonly MovedProjectSecret[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const s of secrets) if (s.kind === 'file' && s.target && !isHomeTarget(s.target)) out.set(s.target, sha256(s.data))
  return out
}

/** Whether `content` at `rel` is a delivered copy of one of `sealed`. */
export function isSealedCopy(sealed: ReadonlyMap<string, string>, rel: string, content: () => Buffer | null): boolean {
  const want = sealed.get(rel)
  if (!want) return false
  const data = content()
  return data !== null && sha256(data) === want
}
