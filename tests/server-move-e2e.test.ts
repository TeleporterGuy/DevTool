import { createHash, randomBytes } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RelayServer } from '../relay/src/server.ts'
import type { MoveStagedBytes } from '../src/shared/host-move'
import { diagnosticStreamKinds } from '../src/main/host/link/diagnostic-streams'
import { movePartFile, pullMovePack, pushMovePack, type OpenMoveStream } from '../src/main/host/link/move-streams'
import type { LinkStream } from '../src/main/host/link/stream'
import { ensureMoveStaging, movePackFile } from '../src/main/host-move/pack'
import { pairByCode, startTestDesktop, startTestRelay, startTestServer, type TestDesktop, type TestServer } from './helpers/host-link'

/**
 * A project move's bytes end to end (protocol/SERVER.md §14): a desktop pulls a
 * pack out of one server's staging (`move-pack`) and pushes it into another's
 * (`move-unpack`), each resuming after a stream broken midway. Desktop, relay
 * and both servers in one process.
 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function relay(): Promise<RelayServer> {
  const { relay } = await startTestRelay()
  cleanups.push(() => relay.close())
  return relay
}

function desktop(relayUrl: string): TestDesktop {
  const d = startTestDesktop(relayUrl)
  cleanups.push(() => d.close())
  return d
}

async function server(relayUrl: string): Promise<TestServer> {
  const s = await startTestServer(relayUrl, (host) => ({
    streams: new Map([...diagnosticStreamKinds(), ...host.host.moveStreamKinds()])
  }))
  cleanups.push(() => s.close())
  return s
}

/**
 * Pairs, trying again when the relay refused the code: the server's offer goes out
 * on its own socket, and under a loaded run the desktop's `pair` can reach the relay first.
 */
async function pair(d: TestDesktop, s: TestServer): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pairByCode(d, s)
    } catch (err) {
      if (attempt >= 3 || !/refused this pairing code/.test(String(err))) throw err
      await new Promise(resolve => setTimeout(resolve, 300))
    }
  }
}

function sha(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** `openStream` to a server that breaks the first stream it opens after `after` bytes went through it. */
function breakingOpener(d: TestDesktop, serverId: string, after: number): { open: OpenMoveStream; opened: { kind: string; params: unknown }[] } {
  const opened: { kind: string; params: unknown }[] = []
  let broke = false
  const open: OpenMoveStream = (kind, params) => {
    opened.push({ kind, params })
    const stream: LinkStream = d.hub.openStream(serverId, kind, params)
    if (!broke) {
      let seen = 0
      const count = (chunk: Uint8Array | string) => {
        seen += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        if (!broke && seen >= after) {
          broke = true
          setImmediate(() => stream.destroy(new Error('the link broke (test)')))
        }
      }
      // A pull counts what arrives, a push what it writes.
      stream.on('data', count)
      const write = stream.write.bind(stream) as (chunk: Uint8Array, cb?: (err?: Error | null) => void) => boolean
      stream.write = ((chunk: Uint8Array, ...rest: unknown[]) => {
        count(chunk)
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest)
      }) as typeof stream.write
    }
    return stream
  }
  return { open, opened }
}

describe.skipIf(process.platform === 'win32')('project move transfer (real relay)', { timeout: 60_000 }, () => {
  it('pulls a pack from one server and pushes it to another, resuming both after a break', async () => {
    const r = await relay()
    const source = await server(r.url)
    const target = await server(r.url)
    const d = desktop(r.url)
    await pair(d, source)
    await pair(d, target)

    // The source's pack, as `move-pack` would have left it.
    const moveId = 'move-e2e-1'
    const sourceCfg = source.server.env.configDir
    ensureMoveStaging(sourceCfg, moveId)
    const bytes = 3 * 1024 * 1024 + 12345
    fs.writeFileSync(movePackFile(sourceCfg, moveId), randomBytes(bytes), { mode: 0o600 })
    const expected = { bytes, sha256: sha(movePackFile(sourceCfg, moveId)) }

    // Pull, broken after 1 MiB, then resumed.
    const deskCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-move-desk-'))
    cleanups.push(() => fs.rmSync(deskCfg, { recursive: true, force: true }))
    const pull = breakingOpener(d, source.id, 1024 * 1024)
    await expect(pullMovePack({ openStream: pull.open, moveId, configDir: deskCfg, expect: expected })).rejects.toThrow()
    const partial = fs.statSync(movePartFile(deskCfg, moveId)).size
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThan(bytes)
    const pulled = await pullMovePack({ openStream: pull.open, moveId, configDir: deskCfg, expect: expected })
    expect(pulled).toEqual(expected)
    expect(pull.opened.map(o => o.params)).toEqual([{ moveId, offset: 0 }, { moveId, offset: partial }])
    const local = movePackFile(deskCfg, moveId)
    expect(sha(local)).toBe(expected.sha256)
    expect(fs.statSync(local).mode & 0o777).toBe(0o600)

    // A window may not ask; the desktop's main may.
    const stagedBytes = async () => await d.hub.call(target.id, 'main', 'move-staged-bytes', [{ moveId }]) as MoveStagedBytes
    await expect(d.hub.call(target.id, 'win:1', 'move-staged-bytes', [{ moveId }])).rejects.toMatchObject({ code: 'remote-error' })
    expect(await stagedBytes()).toEqual({ bytes: 0, complete: false })

    // Push, broken after 1 MiB, then resumed from what the target has.
    const push = breakingOpener(d, target.id, 1024 * 1024)
    await expect(pushMovePack({ openStream: push.open, stagedBytes, moveId, srcFile: local })).rejects.toThrow()
    const targetCfg = target.server.env.configDir
    // The target writes what arrived before the break, then lets go of the file.
    let staged = await stagedBytes()
    for (let i = 0; i < 200; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      const now = await stagedBytes()
      if (now.bytes > 0 && now.bytes === staged.bytes) break
      staged = now
    }
    expect(staged.complete).toBe(false)
    expect(staged.bytes).toBeGreaterThan(0)
    expect(staged.bytes).toBeLessThan(bytes)
    const progress: number[] = []
    const pushed = await pushMovePack({ openStream: push.open, stagedBytes, moveId, srcFile: local, sha256: expected.sha256, onProgress: (p) => progress.push(p.done) })
    expect(pushed).toEqual(expected)
    expect(push.opened[1].params).toEqual({ moveId, offset: staged.bytes, bytes, sha256: expected.sha256 })
    expect(progress.at(-1)).toBe(bytes)
    expect(sha(movePackFile(targetCfg, moveId))).toBe(expected.sha256)
    expect(fs.existsSync(movePartFile(targetCfg, moveId))).toBe(false)
    expect(fs.statSync(path.dirname(movePackFile(targetCfg, moveId))).mode & 0o777).toBe(0o700)
    expect(await stagedBytes()).toEqual({ bytes, complete: true, sha256: expected.sha256 })

    // Once it is there, a push sends nothing; a damaged one is refused and dropped.
    const again = breakingOpener(d, target.id, Infinity)
    await pushMovePack({ openStream: again.open, stagedBytes, moveId, srcFile: local })
    expect(again.opened).toEqual([])
    const wrong = { moveId: 'move-e2e-2', offset: 0, bytes: 10, sha256: '0'.repeat(64) }
    const bad = d.hub.openStream(target.id, 'move-unpack', wrong)
    bad.resume()
    bad.end(Buffer.alloc(10))
    await expect(new Promise((resolve, reject) => { bad.on('close', resolve); bad.on('error', reject) })).rejects.toThrow(/EBADSUM/)
    expect(fs.existsSync(movePartFile(targetCfg, 'move-e2e-2'))).toBe(false)
  })
})
