import { describe, expect, it } from 'vitest'
import { FrameKind, encodeEnvelope, generateEd25519, generateX25519 } from '../protocol/ts/index.ts'
import { buildHello } from '../src/main/host/link/handshake'
import type { HostLinkPort } from '../src/main/host/link/relay-mux'
import { ServerConnection } from '../src/main/servers/server-connection'

const build = { version: 'test', commit: '', builtAt: '', bundleSha: '' }

/** A connection to a server that never answers, the kinds of the envelopes it sent, and its timers. */
function connection() {
  const desktop = generateX25519()
  const server = generateX25519()
  const seed = generateEd25519().priv
  const sent: number[] = []
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  const port: HostLinkPort = {
    connect: () => {},
    close: () => {},
    getState: () => { throw new Error('unused') },
    isBinary: () => true,
    send: () => true,
    sendBinary: (_peer, envelope) => { sent.push(envelope[0]); return true },
    bufferedAmount: () => 0,
    onBufferBelow: () => {},
    onStateChange: () => () => {},
    onOfferTaken: () => () => {}
  }
  const conn = new ServerConnection({
    id: 'server',
    serverStatic: () => server.pub,
    staticKey: () => desktop,
    hybrid: () => ({ seed, accept: () => true }),
    hello: () => buildHello('devtool-desktop', build, 'Mac'),
    version: { v: 1, min: 1 },
    port,
    timers: {
      now: () => 0,
      setTimeout: (fn) => { timers.set(++nextTimer, fn); return nextTimer },
      clearTimeout: (handle) => { timers.delete(handle as number) }
    },
    log: () => {},
    onChange: () => {},
    onEstablished: () => {},
    onEvent: () => {}
  })
  return { conn, sent, fireTimers: () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn() } } }
}

const lateMessage = encodeEnvelope(FrameKind.Transport, new Uint8Array(32))

describe('ServerConnection: a message for a session it no longer has (protocol/SERVER.md §2.1)', () => {
  it('is dropped while a handshake is out: a reset would end the session that handshake starts', () => {
    const { conn, sent } = connection()
    conn.serverOnline()
    conn.receive(lateMessage)
    expect(sent).toEqual([FrameKind.Handshake1])
  })

  it('is answered with a reset when no handshake is out', () => {
    const { conn, sent, fireTimers } = connection()
    conn.serverOnline()
    fireTimers() // the handshake times out
    conn.receive(lateMessage)
    expect(sent).toEqual([FrameKind.Handshake1, FrameKind.Reset])
  })
})
