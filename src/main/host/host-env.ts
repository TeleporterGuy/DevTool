import type { ImageCodec } from '../mobile/chat-image'
import type { SecretEncryptor } from '../mobile/identity'
import type { PowerSaveApi } from '../sleep-blocker'
import type { KeyProvider } from '../secrets/key-provider'

/**
 * What a host needs from the process it runs in. The desktop backs it with
 * Electron (`desktop-host-env.ts`); nothing under `host/` imports Electron.
 */
export interface HostEnv {
  /** Persistent state: projects.json, config, scrollback, archive, the mobile identity. */
  configDir: string
  /** This build's version, as the mobile handshake reports it (`devtool/<version>`). */
  appVersion: string
  /** A file shipped next to the main bundle for external processes (the pi extension, the notebook helper). */
  resourcePath(name: string): string
  /** Encrypts the mobile identity at rest. */
  secrets: SecretEncryptor
  /**
   * The key project secrets are encrypted with at rest (`project-secrets.json`).
   * Absent: the keychain behind `secrets` (a desktop). A server passes its key file.
   */
  projectSecretKeys?: KeyProvider
  /** Holds off system sleep while an agent works. */
  powerSave: PowerSaveApi
  /** Decodes and re-encodes images phones attach to chats. */
  images: ImageCodec
  /** Moves a file or folder to the system Trash. Absent: the freedesktop.org Trash in the home folder. */
  trashItem?(fullPath: string): Promise<void>
  /** Opens a web page in this machine's browser (a desktop; a server has none). */
  openExternal?(url: string): void
  /** The debug log (`<configDir>/debug.log`). */
  log(message: string): void
}
