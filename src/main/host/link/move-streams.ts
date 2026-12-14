import fs from 'fs'
import { once } from 'events'
import { finished } from 'stream/promises'
import type { MoveStagedBytes } from '../../../shared/host-move'
import { readMoveJob } from '../../host-move/apply'
import { ensureMoveStaging, isMoveId, movePackFile } from '../../host-move/pack'
import { fileSha256 } from '../../host-move/pack-format'
import type { LinkStream, StreamHandler } from './stream'

/**
 * Moving a project's pack between hosts over the link (protocol/SERVER.md §14).
 * The desktop is in the middle of every transfer: it pulls the source's pack
 * (`move-pack`) and pushes it to the target (`move-unpack`). Both resume from
 * an offset, so a dropped link costs only what was in flight.
 *
 * - `move-pack {moveId, offset}`: the host writes its pack
 *   (`<configDir>/moves/<id>/pack.dtmove`) from `offset` to the end, then ends.
 * - `move-unpack {moveId, offset, bytes, sha256}`: the peer writes the pack from
 *   `offset` into `<configDir>/moves/<id>/pack.dtmove.part` (cut to `offset`
 *   first) and ends. When the file has `bytes` bytes and its sha256 matches, it
 *   becomes `pack.dtmove`, and the host answers `{"ok":true}` and ends. Anything
 *   else aborts the stream with an error.
 */

export const MOVE_PACK_STREAM_KIND = 'move-pack'
export const MOVE_UNPACK_STREAM_KIND = 'move-unpack'
/** The server's hello says it serves project moves (§14). An older server must be updated first. */
export const MOVE_FEATURE = 'move'
/**
 * The server's hello says a move carries the project's secrets (§14): its
 * `move-pack` takes `sealTo` and its apply opens `secrets.sealed`. Without it
 * on both ends, the secrets stay on the source.
 */
export const MOVE_SECRETS_FEATURE = 'move.secrets'
export const MOVE_HYBRID_FEATURE = 'move.secrets.hybrid'

/** Biggest pack a host takes (1 TiB): a bound for the integers, not a policy. */
export const MOVE_PACK_MAX_BYTES = 2 ** 40

/** `<configDir>/moves/<id>/pack.dtmove.part`: a pack still arriving. */
export function movePartFile(configDir: string, moveId: string): string {
  return `${movePackFile(configDir, moveId)}.part`
}

function fileSize(file: string): number | null {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() ? stat.size : null
  } catch {
    return null
  }
}

/** The sha256 an arrived pack was checked against, kept next to it. */
function moveShaFile(configDir: string, moveId: string): string {
  return `${movePackFile(configDir, moveId)}.sha256`
}

/** What this host has of a move's pack (the target's resume point). */
export function moveStagedBytes(configDir: string, moveId: string): MoveStagedBytes {
  const whole = fileSize(movePackFile(configDir, moveId))
  if (whole !== null) {
    let sha256: string | undefined
    try {
      const recorded = fs.readFileSync(moveShaFile(configDir, moveId), 'utf8').trim()
      if (/^[0-9a-f]{64}$/.test(recorded)) sha256 = recorded
    } catch { /* a pack this host built itself, or one from before the record */ }
    return { bytes: whole, complete: true, ...(sha256 ? { sha256 } : {}) }
  }
  return { bytes: fileSize(movePartFile(configDir, moveId)) ?? 0, complete: false }
}

function param(params: unknown, key: string): unknown {
  return typeof params === 'object' && params !== null ? (params as Record<string, unknown>)[key] : undefined
}

function moveIdParam(params: unknown): string {
  const moveId = param(params, 'moveId')
  if (typeof moveId !== 'string' || !isMoveId(moveId)) throw new Error('EINVAL: bad moveId')
  return moveId
}

function offsetParam(params: unknown, key: string): number {
  const value = param(params, key)
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MOVE_PACK_MAX_BYTES) {
    throw new Error(`EINVAL: ${key} must be an integer from 0 to ${MOVE_PACK_MAX_BYTES}`)
  }
  return value
}

function errorOf(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

/** Writes `chunk`, then waits for room (or for the stream to go away). */
async function writeChunk(stream: LinkStream, chunk: Uint8Array, done: Promise<unknown>): Promise<void> {
  if (stream.write(chunk) || stream.destroyed) return
  await Promise.race([once(stream, 'drain'), done]).catch(() => {})
}

export interface MoveStreamOptions {
  configDir: string
  /** Bytes of a `move-unpack` arrived so far (for `move-progress`). */
  onReceiving?: (moveId: string, done: number, total: number) => void
  log?: (message: string) => void
}

/** `move-progress` while receiving goes out at most once per this many bytes. */
const PROGRESS_STEP_BYTES = 4 * 1024 * 1024

export function moveStreamKinds(options: MoveStreamOptions): Map<string, StreamHandler> {
  const { configDir } = options
  const log = options.log ?? (() => {})
  /** The `move-unpack` writing each move's pack: a new one waits for it to let go. */
  const writing = new Map<string, Promise<void>>()

  const servePack: StreamHandler = async (stream) => {
    const moveId = moveIdParam(stream.params)
    const offset = offsetParam(stream.params, 'offset')
    const file = movePackFile(configDir, moveId)
    const size = fileSize(file)
    if (size === null) throw new Error('ENOENT: this host has no pack for that move')
    if (offset > size) throw new Error(`EINVAL: offset ${offset} is past the pack's ${size} bytes`)
    // Nothing comes the other way; reading lets the stream finish once both ends are done.
    stream.resume()
    const done = finished(stream)
    done.catch(() => {})
    if (offset < size) {
      for await (const chunk of fs.createReadStream(file, { start: offset, highWaterMark: 64 * 1024 })) {
        if (stream.destroyed) return
        await writeChunk(stream, chunk as Buffer, done)
      }
    }
    log(`move-pack served move=${moveId} from=${offset} bytes=${size - offset}`)
    stream.end()
  }

  const receivePack = async (stream: LinkStream): Promise<void> => {
    const moveId = moveIdParam(stream.params)
    const offset = offsetParam(stream.params, 'offset')
    const bytes = offsetParam(stream.params, 'bytes')
    const sha256 = param(stream.params, 'sha256')
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('EINVAL: sha256 must be 64 hex digits')
    if (offset > bytes) throw new Error('EINVAL: offset is past bytes')
    const job = readMoveJob(configDir, moveId)
    if (job) throw new Error(`EBUSY: this move is already ${job.state} here`)

    ensureMoveStaging(configDir, moveId)
    const whole = movePackFile(configDir, moveId)
    const part = movePartFile(configDir, moveId)
    if (offset === 0) {
      fs.rmSync(whole, { force: true })
      fs.rmSync(moveShaFile(configDir, moveId), { force: true })
    } else {
      // A resume continues a part; a finished pack is never appended to.
      if (fileSize(whole) !== null) throw new Error('EEXIST: the whole pack is here already; send it again from offset 0 to replace it')
      const have = fileSize(part) ?? 0
      if (have < offset) throw new Error(`ERANGE: this host has ${have} bytes of the pack, fewer than offset ${offset}`)
    }

    const fd = fs.openSync(part, fs.constants.O_WRONLY | fs.constants.O_CREAT, 0o600)
    let size = offset
    try {
      fs.ftruncateSync(fd, offset)
      let reported = offset
      for await (const chunk of stream) {
        const buf = chunk as Buffer
        if (size + buf.length > bytes) throw new Error(`EFBIG: more than the ${bytes} bytes announced`)
        let written = 0
        while (written < buf.length) {
          written += await new Promise<number>((resolve, reject) => {
            fs.write(fd, buf, written, buf.length - written, size + written, (err, n) => (err ? reject(err) : resolve(n)))
          })
        }
        size += buf.length
        if (size - reported >= PROGRESS_STEP_BYTES) {
          reported = size
          options.onReceiving?.(moveId, size, bytes)
        }
      }
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (size !== bytes) throw new Error(`ESHORT: the pack ended at ${size} of ${bytes} bytes; resume from ${size}`)
    const actual = await fileSha256(part)
    if (actual !== sha256) {
      fs.rmSync(part, { force: true })
      throw new Error('EBADSUM: the pack arrived damaged (sha256 differs); send it again from offset 0')
    }
    fs.writeFileSync(moveShaFile(configDir, moveId), `${sha256}\n`, { mode: 0o600 })
    fs.renameSync(part, whole)
    options.onReceiving?.(moveId, bytes, bytes)
    log(`move-unpack received move=${moveId} from=${offset} bytes=${bytes}`)
    stream.end(JSON.stringify({ ok: true }))
  }

  const unpack: StreamHandler = async (stream) => {
    const moveId = moveIdParam(stream.params)
    const before = writing.get(moveId)
    let release!: () => void
    const mine = new Promise<void>(resolve => { release = resolve })
    writing.set(moveId, mine)
    try {
      // The stream this one resumes may still be writing its last chunk.
      if (before) await before
      await receivePack(stream)
    } catch (err) {
      log(`move-unpack failed move=${moveId}: ${errorOf(err).message}`)
      stream.destroy(errorOf(err))
    } finally {
      if (writing.get(moveId) === mine) writing.delete(moveId)
      release()
    }
  }

  return new Map<string, StreamHandler>([
    [MOVE_PACK_STREAM_KIND, servePack],
    [MOVE_UNPACK_STREAM_KIND, unpack]
  ])
}

// ---- the desktop's side (plan step 4) -------------------------------------------------

/** Opens a stream of `kind` to the host at the other end (`ServerHub.openStream` bound to a server). */
export type OpenMoveStream = (kind: string, params: unknown) => LinkStream

export interface MoveTransferProgress {
  done: number
  total: number
}

export interface PullMovePackOptions {
  openStream: OpenMoveStream
  moveId: string
  /** This host's config dir: the pack lands in its staging (`<configDir>/moves/<id>/pack.dtmove`). */
  configDir: string
  /** What `move-pack` answered on the source. */
  expect: { bytes: number; sha256: string }
  onProgress?: (progress: MoveTransferProgress) => void
  /** Give up when no byte arrives for this long (default 60 s). */
  stallMs?: number
}

/**
 * Pulls a host's pack into this host's staging for the move, resuming after what
 * `pack.dtmove.part` has. Once the size and sha256 match `expect` it becomes
 * `pack.dtmove`; a damaged file is deleted and the promise rejects, so the next
 * pull starts over. A staging that already has the whole pack pulls nothing.
 */
export async function pullMovePack(options: PullMovePackOptions): Promise<{ bytes: number; sha256: string }> {
  const { openStream, moveId, configDir, expect } = options
  ensureMoveStaging(configDir, moveId)
  const whole = movePackFile(configDir, moveId)
  const part = movePartFile(configDir, moveId)
  if (fileSize(whole) === expect.bytes && await fileSha256(whole) === expect.sha256) {
    options.onProgress?.({ done: expect.bytes, total: expect.bytes })
    return { ...expect }
  }
  fs.rmSync(whole, { force: true })
  let offset = fileSize(part) ?? 0
  if (offset > expect.bytes) {
    fs.rmSync(part, { force: true })
    offset = 0
  }
  if (offset < expect.bytes) {
    const stream = openStream(MOVE_PACK_STREAM_KIND, { moveId, offset })
    // Nothing goes the other way.
    stream.end()
    const out = fs.createWriteStream(part, { flags: offset > 0 ? 'r+' : 'w', start: offset, mode: 0o600 })
    let done = offset
    const stallMs = options.stallMs ?? 60_000
    let timer: ReturnType<typeof setTimeout> | null = null
    const arm = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => stream.destroy(new Error('The pack download stalled')), stallMs)
    }
    try {
      arm()
      for await (const chunk of stream) {
        arm()
        const buf = chunk as Buffer
        if (done + buf.length > expect.bytes) throw new Error('The source sent more than its pack')
        if (!out.write(buf)) await once(out, 'drain')
        done += buf.length
        options.onProgress?.({ done, total: expect.bytes })
      }
    } catch (err) {
      stream.destroy()
      throw err
    } finally {
      if (timer) clearTimeout(timer)
      out.end()
      await finished(out).catch(() => {})
    }
  }
  const bytes = fileSize(part) ?? 0
  if (bytes !== expect.bytes) throw new Error(`The pack download ended at ${bytes} of ${expect.bytes} bytes`)
  const sha256 = await fileSha256(part)
  if (sha256 !== expect.sha256) {
    fs.rmSync(part, { force: true })
    throw new Error('The downloaded pack is damaged (sha256 differs); it will be fetched again')
  }
  fs.renameSync(part, whole)
  options.onProgress?.({ done: bytes, total: bytes })
  return { bytes, sha256 }
}

export interface PushMovePackOptions {
  openStream: OpenMoveStream
  /** What the target has already (`move-staged-bytes` on it). */
  stagedBytes: () => Promise<MoveStagedBytes>
  moveId: string
  srcFile: string
  /** The pack's sha256; computed from `srcFile` when absent. */
  sha256?: string
  onProgress?: (progress: MoveTransferProgress) => void
  /** Give up when the target takes no byte for this long (default 60 s). */
  stallMs?: number
}

/**
 * Pushes a pack to the target, resuming after what the target has. Resolves
 * once the target confirmed the whole file (size and sha256).
 */
export async function pushMovePack(options: PushMovePackOptions): Promise<{ bytes: number; sha256: string }> {
  const { openStream, moveId, srcFile } = options
  if (!isMoveId(moveId)) throw new Error(`bad move id: ${moveId}`)
  const bytes = fileSize(srcFile)
  if (bytes === null) throw new Error('There is no pack to send')
  const sha256 = options.sha256 ?? await fileSha256(srcFile)
  const staged = await options.stagedBytes()
  if (staged.complete && staged.bytes === bytes && staged.sha256 === sha256) {
    // The target checked this very sha256 when the pack arrived: nothing to send.
    options.onProgress?.({ done: bytes, total: bytes })
    return { bytes, sha256 }
  }
  const offset = !staged.complete && staged.bytes <= bytes ? staged.bytes : 0
  const stream = openStream(MOVE_UNPACK_STREAM_KIND, { moveId, offset, bytes, sha256 })
  const reply: Buffer[] = []
  stream.on('data', (chunk: Buffer) => reply.push(chunk))
  const done = finished(stream)
  done.catch(() => {})
  const stallMs = options.stallMs ?? 60_000
  let sent = offset
  try {
    if (offset < bytes) {
      for await (const chunk of fs.createReadStream(srcFile, { start: offset, highWaterMark: 64 * 1024 })) {
        if (stream.destroyed) break
        const buf = chunk as Buffer
        if (!stream.write(buf)) await within(Promise.race([once(stream, 'drain'), done]), stallMs, 'The pack upload stalled')
        sent += buf.length
        options.onProgress?.({ done: sent, total: bytes })
      }
    }
    if (stream.destroyed) await done
    stream.end()
    await done
  } catch (err) {
    stream.destroy()
    throw err
  }
  let answer: { ok?: unknown }
  try {
    answer = JSON.parse(Buffer.concat(reply).toString('utf8')) as { ok?: unknown }
  } catch {
    throw new Error('The target did not confirm the pack')
  }
  if (answer.ok !== true) throw new Error('The target did not confirm the pack')
  return { bytes, sha256 }
}

function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })
  ]).finally(() => { if (timer) clearTimeout(timer) })
}
