import fs from 'fs'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import {
  DEFAULT_EXTERNAL_MCP_MODE,
  DEFAULT_EXTERNAL_MCP_PORT,
  EXTERNAL_MCP_MODES,
  EXTERNAL_MCP_PATH,
  externalMcpUrl,
  validExternalMcpPort,
  type ExternalMcpMode,
  type ExternalMcpState
} from '../shared/external-mcp'
import type { SecretEncryptor } from './mobile/identity'
import { answerMcpPost, headerValue, hookTokensMatch } from './hook-server'
import { atomicWriteFileSync } from './atomic-write'

/**
 * Settings → MCP access (`shared/external-mcp.ts`): the setting, its token and
 * the HTTP listener other apps on this computer reach DevTool's MCP server on.
 * The tools are `external-mcp.ts`; this only decides who gets to them:
 *  - it listens on 127.0.0.1 only, on the port Settings names, and only while on;
 *  - every request carries `Authorization: Bearer <token>`;
 *  - a request a browser could make (an `Origin` header, or a `Host` that isn't
 *    this loopback address) is refused, so a web page can't reach it by DNS
 *    rebinding even if it guessed the token.
 *
 * `<configDir>/external-mcp.json` keeps the setting, with the token encrypted by
 * the OS keychain when it can be. The token is read only once it's turned on:
 * on macOS the first keychain read can raise a prompt.
 */

type TokenFile = { enc: 'safeStorage'; data: string } | { enc: 'none'; data: string }

interface SettingsFile {
  enabled?: boolean
  port?: number
  mode?: string
  token?: TokenFile
}

export interface ExternalMcpServiceOptions {
  configDir: string
  secrets: SecretEncryptor
  /** Answers one authorized POST: the JSON-RPC answer, or undefined (202). */
  handle(body: unknown, signal: AbortSignal): Promise<unknown>
  onChange(state: ExternalMcpState): void
  log(message: string): void
}

export class ExternalMcpService {
  private readonly file: string
  private enabled = false
  private port = DEFAULT_EXTERNAL_MCP_PORT
  private mode: ExternalMcpMode = DEFAULT_EXTERNAL_MCP_MODE
  private storedToken: TokenFile | undefined
  private token: string | null = null
  private server: http.Server | null = null
  private status: ExternalMcpState['status'] = 'off'
  private error: string | undefined
  /** Bumped on every (re)start, so a stale listen callback can't overwrite a newer state. */
  private generation = 0

  constructor(private readonly opts: ExternalMcpServiceOptions) {
    this.file = path.join(opts.configDir, 'external-mcp.json')
    this.load()
  }

  /** Starts listening when the setting is on. */
  async start(): Promise<void> {
    if (this.enabled) await this.restart()
  }

  async stop(): Promise<void> {
    this.generation++
    await this.close()
    this.status = 'off'
  }

  getMode(): ExternalMcpMode {
    return this.mode
  }

  getState(): ExternalMcpState {
    return {
      enabled: this.enabled,
      port: this.port,
      mode: this.mode,
      url: externalMcpUrl(this.port),
      token: this.enabled ? this.ensureToken() : this.token,
      status: this.status,
      ...(this.error ? { error: this.error } : {})
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (enabled) this.ensureToken()
    this.save()
    if (enabled) {
      await this.restart()
    } else {
      await this.stop()
      this.error = undefined
      this.emit()
    }
  }

  async setPort(port: number): Promise<void> {
    if (!validExternalMcpPort(port)) throw new Error('Pick a port from 1024 to 65535.')
    if (port === this.port) return
    this.port = port
    this.save()
    if (this.enabled) await this.restart()
    else this.emit()
  }

  setMode(mode: ExternalMcpMode): void {
    if (!EXTERNAL_MCP_MODES.includes(mode) || mode === this.mode) return
    this.mode = mode
    this.save()
    this.emit()
  }

  /** A new token: clients holding the old one are refused from now on. */
  newToken(): void {
    this.token = generateToken()
    this.storedToken = this.encodeToken(this.token)
    this.save()
    this.opts.log('externalMcp token regenerated')
    this.emit()
  }

  // ---- listening ---------------------------------------------------------------------

  private async restart(): Promise<void> {
    const generation = ++this.generation
    await this.close()
    if (generation !== this.generation) return
    const server = http.createServer((req, res) => this.serve(req, res))
    this.server = server
    await new Promise<void>((resolve) => {
      const failed = (err: NodeJS.ErrnoException): void => {
        if (generation === this.generation) {
          this.status = 'error'
          this.error = err.code === 'EADDRINUSE'
            ? `Port ${this.port} is in use by another program. Pick another port.`
            : `Couldn't listen on port ${this.port}: ${err.message}`
          this.server = null
          this.opts.log(`externalMcp listen-failed port=${this.port} error=${err.code ?? err.message}`)
        }
        resolve()
      }
      server.once('error', failed)
      server.listen(this.port, '127.0.0.1', () => {
        server.off('error', failed)
        server.on('error', (err) => this.opts.log(`externalMcp server-error ${err.message}`))
        if (generation === this.generation) {
          this.status = 'listening'
          this.error = undefined
          this.opts.log(`externalMcp listening port=${this.port}`)
        }
        resolve()
      })
    })
    if (generation === this.generation) this.emit()
  }

  private close(): Promise<void> {
    const server = this.server
    this.server = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
      // Long waits (wait_for_tasks) hold connections open; drop them rather than wait an hour.
      server.closeAllConnections()
    })
  }

  private serve(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? ''
    if (url !== EXTERNAL_MCP_PATH && !url.startsWith(`${EXTERNAL_MCP_PATH}?`)) {
      res.writeHead(404)
      res.end()
      return
    }
    if (!this.trustedOrigin(req)) {
      this.opts.log(`externalMcp reject-origin host=${req.headers.host ?? ''} origin=${req.headers.origin ?? ''}`)
      res.writeHead(403)
      res.end()
      return
    }
    // Stateless: no event stream to GET, no session to DELETE.
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    const token = this.token
    const auth = headerValue(req.headers, 'authorization') ?? ''
    const provided = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : undefined
    if (!token || !hookTokensMatch(provided, token)) {
      this.opts.log('externalMcp reject-unauthorized')
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' })
      res.end()
      return
    }
    answerMcpPost(req, res, (body, signal) => this.opts.handle(body, signal), (message) => this.opts.log(`externalMcp error ${message}`))
  }

  /** No browser: no `Origin`, and a `Host` naming this loopback address. */
  private trustedOrigin(req: http.IncomingMessage): boolean {
    if (req.headers.origin !== undefined) return false
    const host = (req.headers.host ?? '').toLowerCase()
    return [`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`].includes(host)
  }

  // ---- the file ----------------------------------------------------------------------

  private load(): void {
    let parsed: SettingsFile
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf-8')) as SettingsFile
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.opts.log(`externalMcp unreadable settings: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    this.enabled = parsed.enabled === true
    if (validExternalMcpPort(parsed.port)) this.port = parsed.port
    if (EXTERNAL_MCP_MODES.includes(parsed.mode as ExternalMcpMode)) this.mode = parsed.mode as ExternalMcpMode
    if (parsed.token && (parsed.token.enc === 'safeStorage' || parsed.token.enc === 'none') && typeof parsed.token.data === 'string') {
      this.storedToken = parsed.token
    }
    if (this.enabled) this.ensureToken()
  }

  private save(): void {
    const file: SettingsFile = {
      enabled: this.enabled,
      port: this.port,
      mode: this.mode,
      ...(this.storedToken ? { token: this.storedToken } : {})
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      atomicWriteFileSync(this.file, JSON.stringify(file, null, 2), 0o600)
    } catch (err) {
      this.opts.log(`externalMcp save-failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** The token, decrypted or made the first time; null only if it can't be read and can't be saved. */
  private ensureToken(): string {
    if (this.token) return this.token
    if (this.storedToken) {
      try {
        this.token = this.storedToken.enc === 'safeStorage'
          ? this.opts.secrets.decrypt(Buffer.from(this.storedToken.data, 'base64'))
          : this.storedToken.data
        return this.token
      } catch (err) {
        // A keychain entry that's gone can't come back: a new token, which clients must be given again.
        this.opts.log(`externalMcp token unreadable (${err instanceof Error ? err.message : String(err)}); making a new one`)
      }
    }
    this.token = generateToken()
    this.storedToken = this.encodeToken(this.token)
    this.save()
    return this.token
  }

  private encodeToken(token: string): TokenFile {
    if (this.opts.secrets.isAvailable()) {
      return { enc: 'safeStorage', data: this.opts.secrets.encrypt(token).toString('base64') }
    }
    this.opts.log('externalMcp safeStorage unavailable; storing the token unencrypted (mode 0600)')
    return { enc: 'none', data: token }
  }

  private emit(): void {
    this.opts.onChange(this.getState())
  }
}

function generateToken(): string {
  return crypto.randomBytes(32).toString('base64url')
}
