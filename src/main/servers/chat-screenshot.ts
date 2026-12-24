import type { IpcRegistrar } from '../ipc/registrar'
import { v } from '../ipc/validate'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chatFileLink } from '../../shared/chat-file-link'
import { resolveAllowedDirectory } from '../ipc/path-allowlist'

export const SCREENSHOT_CHANNEL = 'chat-screenshot-chunk'
export const MAX_SCREENSHOT_BYTES = 9_000_000
// 3 MB base64 per call, below the 4 MiB host link limit. Only the last chunk needs padding.
const CHUNK = 2_250_000

function matchesImage(bytes: Buffer, mime: string): boolean {
  switch (mime) {
    case 'image/png': return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    case 'image/jpeg': return bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    case 'image/gif': return /^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))
    case 'image/webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
    default: return false
  }
}

export function registerScreenshotHandler(ipc: IpcRegistrar, roots: () => string[]): void {
  ipc.handle(SCREENSHOT_CHANNEL, [v.string({ max: 8192 }), v.number({ int: true, min: 0, max: MAX_SCREENSHOT_BYTES - 1 })],
    (_ctx, href, offset) => readScreenshotChunk(href, offset, roots()))
}

/** Server side. Check the real path and image signature even for later chunks. */
async function readScreenshotChunk(href: string, offset: number, roots: string[]) {
  const file = chatFileLink(href)
  if (!file?.mime || offset % CHUNK !== 0) throw new Error('Invalid screenshot request')
  const path = await resolveAllowedDirectory(fileURLToPath(file.url), roots)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_SCREENSHOT_BYTES || offset >= info.size) throw new Error('Invalid screenshot size')
    const header = Buffer.alloc(12)
    await handle.read(header, 0, header.length, 0)
    if (!matchesImage(header, file.mime)) throw new Error('Invalid screenshot format')
    const bytes = Buffer.alloc(Math.min(CHUNK, info.size - offset))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
    if (bytesRead !== bytes.length) throw new Error('Incomplete screenshot')
    return { data: bytes.toString('base64'), size: info.size, version: `${info.ino}:${info.mtimeMs}` }
  } finally {
    await handle.close()
  }
}

/** Desktop side. A server response must never become a navigation URL. */
export async function fetchScreenshot(href: string, request: (offset: number) => Promise<unknown>): Promise<string> {
  const file = chatFileLink(href)
  if (!file?.mime) throw new Error('Only screenshots can be previewed from a server')
  const chunks: string[] = []
  let total = 0
  let version = ''
  for (let offset = 0; offset < MAX_SCREENSHOT_BYTES; offset += CHUNK) {
    const response = await request(offset) as Partial<Awaited<ReturnType<typeof readScreenshotChunk>>> | null
    const { data, size, version: stamp } = response ?? {}
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= offset || size > MAX_SCREENSHOT_BYTES ||
        typeof stamp !== 'string' || (offset && (size !== total || stamp !== version)) ||
        typeof data !== 'string' || data.length !== 4 * Math.ceil(Math.min(size - offset, CHUNK) / 3) ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || Buffer.byteLength(data, 'base64') !== Math.min(size - offset, CHUNK)) {
      throw new Error('Invalid or changed screenshot')
    }
    total = size
    version = stamp
    chunks.push(data)
    if (offset + CHUNK >= total) return `data:${file.mime};base64,${chunks.join('')}`
  }
  throw new Error('Incomplete screenshot')
}
