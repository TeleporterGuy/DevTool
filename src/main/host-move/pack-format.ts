import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { PassThrough, Readable } from 'stream'
import { pipeline } from 'stream/promises'
import zlib from 'zlib'
import { hasGitComponent } from './manifest-check'

/**
 * A move pack on disk: one gzip stream of a tiny archive format of our own
 * (like the server bundle's, `src/main/host/link/bundle-archive.ts`), so a
 * Windows desktop needs no `tar` and the pack moves as one file with one hash:
 *
 *     gzip( magic "DTMOVE1"  indexLength:u32be  index (UTF-8 JSON)  file bytes... )
 *     index = { v: 1, entries: [{ p: "<posix path>", t: "f", n: <bytes>, m: <mode> }
 *                             | { p, t: "l", l: "<link target>" }] }
 *
 * Regular files follow in index order, back to back; symlinks are kept as
 * symlinks (no bytes). `m` is the permission bits (0o777 at most: no setuid).
 * Reading refuses paths that leave the destination, duplicate paths, and any
 * entry under a symlink, so a pack can't write outside its folder.
 */

export const MOVE_PACK_MAGIC = 'DTMOVE1'
const MAX_ENTRIES = 1_000_000
const MAX_INDEX_BYTES = 256 * 1024 * 1024
const READ_CHUNK = 1024 * 1024

export type MovePackEntry =
  | { p: string; t: 'f'; n: number; m: number }
  | { p: string; t: 'l'; l: string }

/** What goes into a pack: a file on disk, bytes in memory, or a symlink. */
export type MovePackSource =
  | { p: string; file: string; mode?: number }
  | { p: string; data: string | Uint8Array; mode?: number }
  | { p: string; link: string }

/** A relative POSIX path that stays inside the destination. */
export function isSafeMovePath(p: string): boolean {
  if (!p || p.length > 4096 || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false
  if (/^[a-zA-Z]:/.test(p)) return false
  return p.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

interface Planned {
  entry: MovePackEntry
  source: MovePackSource
}

function plan(sources: readonly MovePackSource[]): Planned[] {
  const seen = new Set<string>()
  return sources.map(source => {
    if (!isSafeMovePath(source.p)) throw new Error(`unsafe path for a move pack: ${source.p}`)
    if (seen.has(source.p)) throw new Error(`${source.p} is in the pack twice`)
    seen.add(source.p)
    if ('link' in source) return { source, entry: { p: source.p, t: 'l', l: source.link } }
    if ('data' in source) {
      const n = typeof source.data === 'string' ? Buffer.byteLength(source.data) : source.data.length
      return { source, entry: { p: source.p, t: 'f', n, m: (source.mode ?? 0o644) & 0o777 } }
    }
    const stat = fs.statSync(source.file)
    return { source, entry: { p: source.p, t: 'f', n: stat.size, m: (source.mode ?? stat.mode) & 0o777 } }
  })
}

async function* packBytes(planned: Planned[]): AsyncGenerator<Uint8Array> {
  const index = Buffer.from(JSON.stringify({ v: 1, entries: planned.map(p => p.entry) }), 'utf8')
  const header = Buffer.alloc(MOVE_PACK_MAGIC.length + 4)
  header.write(MOVE_PACK_MAGIC, 0, 'ascii')
  header.writeUInt32BE(index.length, MOVE_PACK_MAGIC.length)
  yield header
  yield index
  for (const { entry, source } of planned) {
    if (entry.t !== 'f') continue
    if ('data' in source) {
      yield typeof source.data === 'string' ? Buffer.from(source.data, 'utf8') : source.data
      continue
    }
    if (!('file' in source)) continue
    const handle = await fs.promises.open(source.file, 'r')
    try {
      // A file that grew since it was measured is cut at its measured size; one that shrank can't be sent.
      let left = entry.n
      while (left > 0) {
        const buffer = Buffer.alloc(Math.min(READ_CHUNK, left))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
        if (bytesRead === 0) throw new Error(`${source.file} shrank while it was being packed`)
        left -= bytesRead
        yield buffer.subarray(0, bytesRead)
      }
    } finally {
      await handle.close()
    }
  }
}

/** Writes a pack of `sources` to `file` (replacing it). Returns its size and sha256 (of the gzip bytes). */
export async function writeMovePack(file: string, sources: readonly MovePackSource[]): Promise<{ bytes: number; sha256: string; entries: number }> {
  const planned = plan(sources)
  const hash = crypto.createHash('sha256')
  let bytes = 0
  const tee = new PassThrough()
  tee.on('data', (chunk: Buffer) => { hash.update(chunk); bytes += chunk.length })
  const tmp = `${file}.partial`
  await pipeline(Readable.from(packBytes(planned)), zlib.createGzip({ level: 6 }), tee, fs.createWriteStream(tmp, { mode: 0o600 }))
  fs.renameSync(tmp, file)
  return { bytes, sha256: hash.digest('hex'), entries: planned.length }
}

/** sha256 of a file on disk. */
export async function fileSha256(file: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Reads exactly what the archive says from an async byte source. */
class ByteReader {
  private readonly iterator: AsyncIterator<Buffer>
  private buffer: Buffer = Buffer.alloc(0)
  private offset = 0

  constructor(source: AsyncIterable<Buffer>) {
    this.iterator = source[Symbol.asyncIterator]()
  }

  async some(max: number): Promise<Buffer | null> {
    while (this.offset >= this.buffer.length) {
      const next = await this.iterator.next()
      if (next.done) return null
      this.buffer = next.value
      this.offset = 0
    }
    const n = Math.min(max, this.buffer.length - this.offset)
    const out = this.buffer.subarray(this.offset, this.offset + n)
    this.offset += n
    return out
  }

  async exactly(n: number): Promise<Buffer> {
    const parts: Buffer[] = []
    let filled = 0
    while (filled < n) {
      const part = await this.some(n - filled)
      if (!part) throw new Error('the move pack ended early')
      parts.push(part)
      filled += part.length
    }
    return Buffer.concat(parts, n)
  }

  async atEnd(): Promise<boolean> {
    return (await this.some(1)) === null
  }
}

function parseEntry(raw: unknown, seen: Set<string>): MovePackEntry {
  const e = (raw ?? {}) as Record<string, unknown>
  if (typeof e.p !== 'string' || !isSafeMovePath(e.p)) throw new Error(`unsafe path in the move pack: ${String(e.p)}`)
  if (seen.has(e.p)) throw new Error(`${e.p} is in the move pack twice`)
  seen.add(e.p)
  if (e.t === 'l') {
    if (typeof e.l !== 'string' || !e.l || e.l.includes('\0')) throw new Error(`bad symlink ${e.p}`)
    return { p: e.p, t: 'l', l: e.l }
  }
  if (e.t !== 'f' || typeof e.n !== 'number' || !Number.isSafeInteger(e.n) || e.n < 0) throw new Error(`bad entry ${e.p}`)
  const m = typeof e.m === 'number' && Number.isInteger(e.m) ? e.m & 0o777 : 0o644
  return { p: e.p, t: 'f', n: e.n, m }
}

/**
 * Makes `rel`'s parent folders under `dest`, refusing to go through a symlink
 * (one the pack made, or one already there). `real` caches folders known to be
 * real directories.
 */
export function ensureRealParents(dest: string, rel: string, real: Set<string>): string {
  const parts = rel.split('/')
  let dir = dest
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part)
    if (real.has(dir)) continue
    let stat: fs.Stats | null = null
    try {
      stat = fs.lstatSync(dir)
    } catch {
      fs.mkdirSync(dir, { mode: 0o755 })
    }
    if (stat && !stat.isDirectory()) throw new Error(`${rel} would be written through ${stat.isSymbolicLink() ? 'a symlink' : 'a file'}`)
    real.add(dir)
  }
  return path.join(dest, ...parts)
}

/**
 * Unpacks the pack `file` into `dest` (which must not exist yet). Throws on a
 * malformed pack or an unsafe entry; the caller removes `dest` then.
 */
export async function readMovePack(file: string, dest: string): Promise<{ entries: MovePackEntry[]; bytes: number }> {
  const input = fs.createReadStream(file)
  const gunzip = zlib.createGunzip()
  input.on('error', err => gunzip.destroy(err))
  input.pipe(gunzip)
  const reader = new ByteReader(gunzip as AsyncIterable<Buffer>)
  try {
    const magic = (await reader.exactly(MOVE_PACK_MAGIC.length)).toString('ascii')
    if (magic !== MOVE_PACK_MAGIC) throw new Error('not a DevTool move pack')
    const indexLength = (await reader.exactly(4)).readUInt32BE(0)
    if (indexLength > MAX_INDEX_BYTES) throw new Error('the move pack index is too large')
    let index: { v?: unknown; entries?: unknown }
    try {
      index = JSON.parse((await reader.exactly(indexLength)).toString('utf8')) as typeof index
    } catch {
      throw new Error('the move pack index is not JSON')
    }
    if (index.v !== 1 || !Array.isArray(index.entries) || index.entries.length > MAX_ENTRIES) throw new Error('unknown move pack index')
    const seen = new Set<string>()
    const entries = index.entries.map(raw => parseEntry(raw, seen))
    // A repo's carried files never include git metadata: a planted `.git/hooks` or `.git/config` would run on the target.
    for (const entry of entries) {
      if (entry.p.startsWith('repos/') && hasGitComponent(entry.p)) throw new Error(`the move pack carries git metadata: ${entry.p}`)
    }
    fs.mkdirSync(dest, { mode: 0o700 })
    const real = new Set<string>([dest])
    let bytes = 0
    for (const entry of entries) {
      const target = ensureRealParents(dest, entry.p, real)
      if (entry.t === 'l') {
        fs.symlinkSync(entry.l, target)
        continue
      }
      // `wx` fails on anything already there, a symlink included.
      const handle = await fs.promises.open(target, 'wx', entry.m | 0o600)
      try {
        let left = entry.n
        while (left > 0) {
          const part = await reader.some(Math.min(left, READ_CHUNK))
          if (!part) throw new Error(`the move pack ended inside ${entry.p}`)
          await handle.write(part)
          left -= part.length
        }
      } finally {
        await handle.close()
      }
      // The umask may have taken bits away.
      if (process.platform !== 'win32') fs.chmodSync(target, entry.m | 0o600)
      bytes += entry.n
    }
    if (!(await reader.atEnd())) throw new Error('the move pack has bytes past its last file')
    return { entries, bytes }
  } finally {
    input.destroy()
    gunzip.destroy()
  }
}
