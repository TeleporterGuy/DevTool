import { describe, expect, it } from 'vitest'
import {
  INBOX_THROTTLE_MS,
  MobileService,
  type ChannelHooks,
  type MobileServiceDeps,
  type MobileTimers,
  type PairingInvite,
  type PhoneChannel,
  type RelayTransport,
  type RelayTransportState,
  type DesktopAppMessage,
  type RelayDesktopMessage,
  type RelayServerMessage,
  type VerifiedHello
} from '../src/main/mobile/mobile-service'
import type { MobilePairing, MobilePushRegistration } from '../src/main/mobile/pairings-store'
import { b64uEncode, deviceId, type InboxMove, type PhoneHello } from '../protocol/ts/index.ts'
import { DEFAULT_MOBILE_CONFIG, type MobileConfig, type MobileState } from '../src/shared/mobile'
import { mainStreamId, type ProjectsData, type TabStatusValue } from '../src/shared/types'
import type { StreamRunState } from '../src/shared/stream-run'
import type { SecretRequest } from '../src/shared/secrets'
import { fixtureProject } from './helpers/streams-fixtures'

// ---- fakes -------------------------------------------------------------------

class FakeTimers implements MobileTimers {
  current = 1_000_000
  private seq = 0
  private tasks = new Map<number, { at: number; fn: () => void }>()
  now = () => this.current
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq
    this.tasks.set(id, { at: this.current + ms, fn })
    return id
  }
  clearTimeout = (handle: unknown) => { this.tasks.delete(handle as number) }
  advance(ms: number): void {
    const until = this.current + ms
    for (;;) {
      const due = [...this.tasks.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.tasks.delete(due[0])
      this.current = due[1].at
      due[1].fn()
    }
    this.current = until
  }
  get pending(): number { return this.tasks.size }
}

class FakeTransport implements RelayTransport {
  state: RelayTransportState = { kind: 'idle' }
  sent: RelayDesktopMessage[] = []
  connectedTo: string[] = []
  closed = false
  private messageListeners = new Set<(m: RelayServerMessage) => void>()
  private stateListeners = new Set<(s: RelayTransportState) => void>()
  connect(url: string): void { this.connectedTo.push(url); this.setState({ kind: 'connecting' }) }
  close(): void { this.closed = true; this.state = { kind: 'idle' } }
  send(m: RelayDesktopMessage): boolean {
    if (this.state.kind !== 'online') return false
    this.sent.push(m)
    return true
  }
  getState(): RelayTransportState { return this.state }
  onMessage(l: (m: RelayServerMessage) => void) { this.messageListeners.add(l); return () => this.messageListeners.delete(l) }
  onStateChange(l: (s: RelayTransportState) => void) { this.stateListeners.add(l); return () => this.stateListeners.delete(l) }
  setState(s: RelayTransportState): void { this.state = s; for (const l of this.stateListeners) l(s) }
  deliver(m: RelayServerMessage): void { for (const l of this.messageListeners) l(m) }
}

class FakeChannel implements PhoneChannel {
  established = false
  sent: DesktopAppMessage[] = []
  received: Uint8Array[] = []
  closed = false
  lastResult: string | null = null
  constructor(readonly phoneId: string, readonly hooks: ChannelHooks) {}
  receive(data: Uint8Array): void { this.received.push(data) }
  send(m: DesktopAppMessage): boolean {
    if (!this.established || this.closed) return false
    this.sent.push(m)
    return true
  }
  close(): void { this.closed = true }
  /** Simulate a complete handshake. */
  handshake(hello: VerifiedHello): string {
    const result = this.hooks.onHello(hello)
    this.lastResult = result
    if (result === 'ok' || result === 'pending') {
      this.established = true
      this.hooks.onEstablished(result)
    }
    return result
  }
  inboxEvents() { return this.sent.filter((m): m is Extract<DesktopAppMessage, { e: 'inbox' }> => m.t === 'evt' && m.e === 'inbox') }
}

class FakePairings {
  items: MobilePairing[] = []
  list() { return this.items.map(p => ({ ...p })) }
  get(id: string) { const p = this.items.find(x => x.id === id); return p ? { ...p } : null }
  add(p: MobilePairing) { this.items = [...this.items.filter(x => x.id !== p.id), p] }
  remove(id: string) { const n = this.items.length; this.items = this.items.filter(x => x.id !== id); return n !== this.items.length }
  touchLastSeen(id: string, at: number) { this.items = this.items.map(p => p.id === id ? { ...p, lastSeen: at } : p) }
  setPush(id: string, push: MobilePushRegistration | null) {
    if (!this.items.some(p => p.id === id)) return false
    this.items = this.items.map(p => {
      if (p.id !== id) return p
      const { push: _old, ...rest } = p
      return push ? { ...rest, push } : rest
    })
    return true
  }
  revokes: string[] = []
  pendingRevokes() { return [...this.revokes] }
  setPendingRevoke(id: string, pending: boolean) {
    this.revokes = this.revokes.filter(r => r !== id)
    if (pending) this.revokes.push(id)
  }
}

const b64u = b64uEncode

function phoneKeys(seed: number) {
  const ed = new Uint8Array(32).fill(seed)
  const x = new Uint8Array(32).fill(seed + 100)
  return { id: deviceId(ed), ed: b64u(ed), x: b64u(x), xBytes: x }
}

const PROOF = new Uint8Array(32).fill(7)
const PROOF_B64 = b64u(PROOF)

function hello(
  keys: ReturnType<typeof phoneKeys>,
  extra: Partial<PhoneHello> = {},
  remoteStatic: Uint8Array = keys.xBytes
): VerifiedHello {
  return {
    hello: { v: 2, min: 2, app: 'ios/0.2.0', features: [], kind: 'resume', deviceName: 'Test iPhone', ed: keys.ed, ...extra },
    remoteStatic
  }
}

function setup(options: { enabled?: boolean; projects?: ProjectsData; newProject?: MobileServiceDeps['newProject']; missingFolders?: MobileServiceDeps['missingFolders']; projectMoves?: MobileServiceDeps['projectMoves']; streamRuns?: MobileServiceDeps['streamRuns']; streamCommands?: MobileServiceDeps['streamCommands']; projectSecrets?: MobileServiceDeps['projectSecrets']; secretRequests?: MobileServiceDeps['secretRequests']; newStream?: MobileServiceDeps['newStream']; listBranches?: MobileServiceDeps['listBranches']; tokensUsage?: MobileServiceDeps['tokensUsage']; newTask?: MobileServiceDeps['newTask']; closeTask?: MobileServiceDeps['closeTask']; landTask?: MobileServiceDeps['landTask']; closeTab?: MobileServiceDeps['closeTab']; setPin?: MobileServiceDeps['setPin']; triageTask?: MobileServiceDeps['triageTask']; folders?: MobileServiceDeps['folders']; taskTitles?: MobileServiceDeps['taskTitles']; taskWorktrees?: MobileServiceDeps['taskWorktrees']; updateQueue?: MobileServiceDeps['updateQueue']; runQueued?: MobileServiceDeps['runQueued']; updateSchedule?: MobileServiceDeps['updateSchedule']; runSchedule?: MobileServiceDeps['runSchedule']; chat?: MobileServiceDeps['chat'] } = {}) {
  const timers = new FakeTimers()
  let config: MobileConfig = { ...DEFAULT_MOBILE_CONFIG, enabled: options.enabled ?? false }
  let projects: ProjectsData = options.projects ?? {
    projects: [fixtureProject({
      id: 'p1', name: 'api', directory: '/x',
      tasks: [{
        id: 't1', name: 'fix', tabs: { left: [{ id: 'tab1', type: 'claude', title: 'Claude' }] },
        activeTab: { left: 'tab1' }
      }]
    })],
    tags: [], projectOrder: ['p1'], pinnedItems: []
  }
  const statuses: Record<string, TabStatusValue> = {}
  const projectListeners = new Set<() => void>()
  const activityListeners = new Set<(tabId: string) => void>()
  const transports: FakeTransport[] = []
  const channels: FakeChannel[] = []
  const states: MobileState[] = []
  const pairings = new FakePairings()
  const invites: PairingInvite[] = []

  const deps: MobileServiceDeps = {
    getConfig: () => config,
    saveConfig: (next) => { config = next },
    projects: {
      peek: () => projects,
      subscribe: (l) => { projectListeners.add(l); return () => projectListeners.delete(l) }
    },
    activity: {
      getStatus: (id) => statuses[id] ?? null,
      getActivity: () => null,
      getSince: () => null,
      subscribe: (l) => { activityListeners.add(l); return () => activityListeners.delete(l) }
    },
    pairings,
    getDesktopId: () => 'd'.repeat(32),
    defaultDesktopName: () => 'host',
    createTransport: () => { const t = new FakeTransport(); transports.push(t); return t },
    channels: { create: (phoneId, hooks) => { const c = new FakeChannel(phoneId, hooks); channels.push(c); return c } },
    createInvite: ({ now }) => {
      const invite = { uri: `devtool://pair?d=${invites.length}`, exp: Math.floor(now / 1000) + 300, tokenHash: `hash${invites.length}`, pairProof: PROOF }
      invites.push(invite)
      return invite
    },
    broadcastState: (s) => states.push(s),
    log: () => {},
    timers,
    newStream: options.newStream,
    newProject: options.newProject,
    missingFolders: options.missingFolders,
    projectMoves: options.projectMoves,
    streamRuns: options.streamRuns,
    streamCommands: options.streamCommands,
    projectSecrets: options.projectSecrets,
    secretRequests: options.secretRequests,
    listBranches: options.listBranches,
    tokensUsage: options.tokensUsage,
    newTask: options.newTask,
    taskWorktrees: options.taskWorktrees,
    closeTask: options.closeTask,
    landTask: options.landTask,
    closeTab: options.closeTab,
    setPin: options.setPin,
    triageTask: options.triageTask,
    folders: options.folders,
    taskTitles: options.taskTitles,
    updateQueue: options.updateQueue,
    runQueued: options.runQueued,
    updateSchedule: options.updateSchedule,
    runSchedule: options.runSchedule,
    chat: options.chat
  }
  const service = new MobileService(deps)
  const transport = () => transports[transports.length - 1]
  return {
    service, timers, transports, transport, channels, states, pairings, invites, statuses,
    config: () => config,
    setProjects: (next: ProjectsData) => { projects = next; for (const l of projectListeners) l() },
    setStatus: (tabId: string, status: TabStatusValue) => { statuses[tabId] = status; for (const l of activityListeners) l(tabId) },
    listenerCount: () => projectListeners.size + activityListeners.size,
    /** A frame from `phoneId` makes the service create its channel. */
    frameFrom: (phoneId: string) => {
      transport().deliver({ t: 'frame', from: phoneId, data: b64u(new Uint8Array([1, 2, 3])) })
      return channels.find(c => c.phoneId === phoneId && !c.closed)!
    }
  }
}

function pairedSetup(options: { projects?: ProjectsData; newProject?: MobileServiceDeps['newProject']; missingFolders?: MobileServiceDeps['missingFolders']; projectMoves?: MobileServiceDeps['projectMoves']; streamRuns?: MobileServiceDeps['streamRuns']; streamCommands?: MobileServiceDeps['streamCommands']; projectSecrets?: MobileServiceDeps['projectSecrets']; secretRequests?: MobileServiceDeps['secretRequests']; newStream?: MobileServiceDeps['newStream']; listBranches?: MobileServiceDeps['listBranches']; tokensUsage?: MobileServiceDeps['tokensUsage']; newTask?: MobileServiceDeps['newTask']; closeTask?: MobileServiceDeps['closeTask']; landTask?: MobileServiceDeps['landTask']; closeTab?: MobileServiceDeps['closeTab']; setPin?: MobileServiceDeps['setPin']; triageTask?: MobileServiceDeps['triageTask']; folders?: MobileServiceDeps['folders']; taskTitles?: MobileServiceDeps['taskTitles']; taskWorktrees?: MobileServiceDeps['taskWorktrees']; updateQueue?: MobileServiceDeps['updateQueue']; runQueued?: MobileServiceDeps['runQueued']; updateSchedule?: MobileServiceDeps['updateSchedule']; runSchedule?: MobileServiceDeps['runSchedule']; chat?: MobileServiceDeps['chat'] } = {}) {
  const env = setup({ enabled: true, ...options })
  const keys = phoneKeys(1)
  env.pairings.add({ id: keys.id, name: 'Phone', x25519Pub: keys.x, ed25519Pub: keys.ed, pairedAt: 1, lastSeen: null })
  env.service.start()
  env.transport().setState({ kind: 'online' })
  const channel = env.frameFrom(keys.id)
  expect(channel.handshake(hello(keys))).toBe('ok')
  return { ...env, keys, channel }
}

// ---- tests -------------------------------------------------------------------

describe('MobileService hybrid migration', () => {
  it('pins the first authenticated upgrade and refuses a missing or changed signing key', () => {
    const { channel, pairings, service, keys } = pairedSetup()
    expect(service.getState().devices[0].legacyEncryption).toBe(true)
    const upgrade = { ...hello(keys), pqPub: 'verified-key' }
    expect(channel.handshake(upgrade)).toBe('ok')
    expect(pairings.get(keys.id)?.pqPub).toBe(upgrade.pqPub)
    expect(service.getState().devices[0].legacyEncryption).toBeUndefined()
    expect(channel.handshake(hello(keys))).toBe('rejected')
    expect(channel.handshake({ ...upgrade, pqPub: 'replacement' })).toBe('rejected')
    expect(channel.handshake(upgrade)).toBe('ok')
    service.stop()
  })
})

describe('MobileService version refusals (SPEC.md §4.3)', () => {
  it('flags a paired phone on an old app until it handshakes again, and an unpaired one trying to pair', () => {
    const env = pairedSetup()
    env.channel.hooks.onIncompatible?.({ update: 'phone', deviceName: 'ignored' })
    expect(env.service.getState().devices[0]).toMatchObject({ name: 'Phone', outdated: 'phone' })
    expect(env.service.getState().incompatible).toBeUndefined()
    env.channel.handshake(hello(env.keys))
    expect(env.service.getState().devices[0].outdated).toBeUndefined()

    const stranger = env.frameFrom(phoneKeys(2).id)
    stranger.hooks.onIncompatible?.({ update: 'phone', deviceName: "Old iPhone" })
    expect(env.service.getState().incompatible).toMatchObject({ name: 'A phone', update: 'phone' })
    expect(env.states.at(-1)?.incompatible?.name).toBe('A phone')
  })
})

describe('MobileService state', () => {
  it('stays disabled and connects nowhere while Mobile is off', () => {
    const env = setup()
    env.service.start()
    expect(env.transports).toHaveLength(0)
    expect(env.service.getState().connection).toEqual({ kind: 'disabled' })
    expect(env.states.at(-1)?.enabled).toBe(false)
  })

  it('connects on start when enabled and follows the transport state', () => {
    const env = setup({ enabled: true })
    env.service.start()
    expect(env.transport().connectedTo).toEqual([DEFAULT_MOBILE_CONFIG.relayUrl])
    expect(env.service.getState().connection).toEqual({ kind: 'connecting' })
    env.transport().setState({ kind: 'online' })
    expect(env.states.at(-1)?.connection).toEqual({ kind: 'online' })
    env.transport().setState({ kind: 'offline', error: 'ECONNREFUSED' })
    expect(env.states.at(-1)?.connection).toEqual({ kind: 'offline', error: 'ECONNREFUSED' })
  })

  it('enable persists the config and connects; disable closes the transport', () => {
    const env = setup()
    env.service.start()
    env.service.setEnabled(true)
    expect(env.config().enabled).toBe(true)
    expect(env.transports).toHaveLength(1)
    env.service.setEnabled(false)
    expect(env.config().enabled).toBe(false)
    expect(env.transports[0].closed).toBe(true)
    expect(env.states.at(-1)?.connection).toEqual({ kind: 'disabled' })
  })

  it('does not broadcast identical states twice', () => {
    const env = setup()
    env.service.start()
    const count = env.states.length
    env.service.setEnabled(false)
    env.service.cancelPairing()
    expect(env.states.length).toBe(count)
  })

  it('changing the relay URL reconnects to the new one and drops the QR code', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    await env.service.startPairing()
    env.service.setRelayUrl('ws://localhost:8787/')
    expect(env.config().relayUrl).toBe('ws://localhost:8787')
    expect(env.transports[0].closed).toBe(true)
    expect(env.transport().connectedTo).toEqual(['ws://localhost:8787'])
    expect(env.service.getState().invite).toBeNull()
  })

  it('stop unsubscribes and closes everything', () => {
    const env = setup({ enabled: true })
    env.service.start()
    expect(env.listenerCount()).toBe(2)
    env.service.stop()
    expect(env.listenerCount()).toBe(0)
    expect(env.transport().closed).toBe(true)
  })
})

describe('MobileService pairing', () => {
  it('startPairing turns Mobile on, returns the invite and offers it once online', async () => {
    const env = setup()
    env.service.start()
    const invite = await env.service.startPairing()
    expect(env.config().enabled).toBe(true)
    expect(invite).toEqual({ uri: env.invites[0].uri, exp: env.invites[0].exp })
    expect(env.service.getState().invite).toEqual(invite)
    expect(env.transport().sent).toEqual([])
    env.transport().setState({ kind: 'online' })
    expect(env.transport().sent).toEqual([{ t: 'offer', tokenHash: 'hash0', exp: invite.exp }])
  })

  it('a new code replaces the old one; cancel clears it', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const second = await env.service.startPairing()
    expect(env.service.getState().invite?.uri).toBe(second.uri)
    expect(env.transport().sent.map(m => m.t)).toEqual(['offer', 'offer'])
    env.service.cancelPairing()
    expect(env.service.getState().invite).toBeNull()
  })

  it('the code expires on its own', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    await env.service.startPairing()
    env.timers.advance(299_000)
    expect(env.service.getState().invite).not.toBeNull()
    env.timers.advance(2_000)
    expect(env.service.getState().invite).toBeNull()
    expect(env.states.at(-1)?.invite).toBeNull()
  })

  it('rejects a changed phone pin even with a fresh QR code', async () => {
    const env = setup({ enabled: true })
    const keys = phoneKeys(2)
    env.pairings.add({ id: keys.id, name: 'Phone', x25519Pub: keys.x, ed25519Pub: keys.ed, pqPub: 'original', pairedAt: 1, lastSeen: null })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const channel = env.frameFrom(keys.id)
    expect(channel.handshake({ ...hello(keys, { kind: 'pair', proof: PROOF_B64 }), pqPub: 'changed' })).toBe('rejected')
    expect(env.service.getState().pending).toBeNull()
    expect(env.pairings.get(keys.id)?.pqPub).toBe('original')
  })

  it('a phone with the right proof becomes a pending request; accept pairs it', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const keys = phoneKeys(2)
    const channel = env.frameFrom(keys.id)
    expect(channel.received).toHaveLength(1)
    expect(channel.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64, deviceName: 'Vlad iPhone' }))).toBe('pending')

    const state = env.service.getState()
    expect(state.pending).toMatchObject({ phoneId: keys.id, name: 'Vlad iPhone' })
    expect(state.invite).toBeNull() // single use

    // Nothing but a refusal before Accept.
    channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'inbox.get' })
    expect(channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'not-authorized' } })

    env.service.accept(keys.id)
    expect(env.pairings.get(keys.id)).toMatchObject({ name: 'Vlad iPhone', x25519Pub: keys.x, ed25519Pub: keys.ed })
    expect(env.transport().sent.at(-1)).toEqual({ t: 'authorize', phone: keys.id, pub: keys.ed })
    expect(channel.sent.slice(-2).map(m => m.t === 'evt' ? m.e : m.t)).toEqual(['pairing', 'inbox'])
    expect(channel.sent.at(-2)).toEqual({ t: 'evt', e: 'pairing', status: 'accepted' })
    expect(env.service.getState().pending).toBeNull()
    expect(env.service.getState().devices.map(d => d.id)).toEqual([keys.id])
  })

  it('reject tells the phone and stores nothing', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const keys = phoneKeys(3)
    const channel = env.frameFrom(keys.id)
    channel.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))
    env.service.reject(keys.id)
    expect(channel.sent.at(-1)).toEqual({ t: 'evt', e: 'pairing', status: 'rejected' })
    expect(env.pairings.items).toEqual([])
    expect(env.service.getState().pending).toBeNull()
    expect(() => env.service.accept(keys.id)).toThrow()
  })

  it('refuses a wrong proof, an expired code, or no code at all', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    const keys = phoneKeys(4)
    expect(env.frameFrom(keys.id).handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('rejected')
    await env.service.startPairing()
    expect(env.channels[0].handshake(hello(keys, { kind: 'pair', proof: b64u(new Uint8Array(32)) }))).toBe('rejected')
    env.timers.advance(301_000)
    expect(env.channels[0].handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('rejected')
    expect(env.service.getState().pending).toBeNull()
  })

  it('refuses a payload key that does not match the relay-authenticated phone id', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const keys = phoneKeys(5)
    const other = phoneKeys(6)
    expect(env.frameFrom(keys.id).handshake(hello(other, { kind: 'pair', proof: PROOF_B64 }))).toBe('rejected')
    expect(env.service.getState().invite).not.toBeNull() // a refused phone does not use up the code
  })

  it('resume: ok for a stored pairing, unknown-device otherwise', () => {
    const env = setup({ enabled: true })
    const keys = phoneKeys(7)
    env.pairings.add({ id: keys.id, name: 'P', x25519Pub: keys.x, ed25519Pub: keys.ed, pairedAt: 1, lastSeen: null })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    const channel = env.frameFrom(keys.id)
    expect(channel.handshake(hello(keys, {}, new Uint8Array(32).fill(9)))).toBe('unknown-device')
    expect(channel.handshake(hello(keys))).toBe('ok')
    expect(env.service.getState().devices[0]).toMatchObject({ online: true, lastSeen: env.timers.now() })
    const stranger = phoneKeys(8)
    expect(env.frameFrom(stranger.id).handshake(hello(stranger))).toBe('unknown-device')
  })

  it('revoke tells a connected phone, removes the pairing and tells the relay', () => {
    const env = pairedSetup()
    env.service.revoke(env.keys.id)
    expect(env.channel.sent.at(-1)).toEqual({ t: 'evt', e: 'pairing', status: 'revoked' })
    expect(env.channel.closed).toBe(true)
    expect(env.pairings.items).toEqual([])
    expect(env.transport().sent.at(-1)).toEqual({ t: 'revoke', phone: env.keys.id })
  })

  it('a revoke made while offline is kept and reaches the relay once it is back', () => {
    const env = pairedSetup()
    env.transport().setState({ kind: 'offline' })
    env.service.revoke(env.keys.id)
    expect(env.transport().sent.some(m => m.t === 'revoke')).toBe(false)
    expect(env.pairings.pendingRevokes()).toEqual([env.keys.id])
    env.transport().setState({ kind: 'online' })
    expect(env.transport().sent.at(-1)).toEqual({ t: 'revoke', phone: env.keys.id })
    expect(env.pairings.pendingRevokes()).toEqual([])
  })

  it('re-pairing a revoked phone cancels its pending revoke', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    const keys = phoneKeys(12)
    env.pairings.setPendingRevoke(keys.id, true)
    env.transport().setState({ kind: 'online' })
    expect(env.transport().sent).toEqual([{ t: 'revoke', phone: keys.id }])
    env.pairings.setPendingRevoke(keys.id, true)
    await env.service.startPairing()
    env.frameFrom(keys.id).handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))
    env.service.accept(keys.id)
    expect(env.pairings.pendingRevokes()).toEqual([])
  })

  it('tracks presence and last seen from peer messages', () => {
    const env = pairedSetup()
    env.transport().deliver({ t: 'peer', id: env.keys.id, state: 'offline', lastSeen: 5_000_000 })
    expect(env.channel.closed).toBe(true)
    expect(env.service.getState().devices[0]).toMatchObject({ online: false, lastSeen: 5_000_000 })
    env.transport().deliver({ t: 'peer', id: env.keys.id, state: 'online' })
    expect(env.service.getState().devices[0].online).toBe(true)
  })

  it('a pending request survives the phone going away until the pairing window lapses', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const keys = phoneKeys(10)
    env.frameFrom(keys.id).handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))
    env.transport().deliver({ t: 'error', code: 'offline', to: keys.id })
    expect(env.service.getState().pending).toMatchObject({ phoneId: keys.id, online: false })
    env.timers.advance(301_000)
    expect(env.service.getState().pending).toBeNull()
  })

  it('a pending phone that reconnects re-handshakes with the same proof and stays pending', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const keys = phoneKeys(13)
    expect(env.frameFrom(keys.id).handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('pending')
    env.transport().deliver({ t: 'peer', id: keys.id, state: 'offline', lastSeen: env.timers.now() })
    expect(env.service.getState().invite).toBeNull()

    // Same phone, same proof, fresh channel: pending again, not rejected.
    env.transport().deliver({ t: 'peer', id: keys.id, state: 'online' })
    const again = env.frameFrom(keys.id)
    expect(again.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('pending')
    expect(env.service.getState().pending).toMatchObject({ phoneId: keys.id, online: true })
    // Another key presenting that proof is not let in.
    const other = phoneKeys(14)
    expect(env.frameFrom(other.id).handshake(hello(other, { kind: 'pair', proof: PROOF_B64 }))).toBe('rejected')
    const same = env.frameFrom(keys.id)
    expect(same.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }, new Uint8Array(32).fill(3)))).toBe('rejected')
    expect(same.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('pending')

    env.service.accept(keys.id)
    expect(same.sent.at(-2)).toEqual({ t: 'evt', e: 'pairing', status: 'accepted' })
  })

  it('the relay socket dropping keeps the pending request', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const keys = phoneKeys(15)
    env.frameFrom(keys.id).handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))
    env.transport().setState({ kind: 'offline', error: 'lost' })
    expect(env.service.getState().pending).toMatchObject({ phoneId: keys.id, online: false })
    env.transport().setState({ kind: 'online' })
    expect(env.frameFrom(keys.id).handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('pending')
  })

  it('accepting a phone that is away lets its next pair handshake straight in', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    await env.service.startPairing()
    const keys = phoneKeys(16)
    env.frameFrom(keys.id).handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))
    env.transport().deliver({ t: 'error', code: 'offline', to: keys.id })
    env.service.accept(keys.id)
    expect(env.transport().sent.at(-1)).toEqual({ t: 'authorize', phone: keys.id, pub: keys.ed })
    const back = env.frameFrom(keys.id)
    expect(back.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('ok')
    // Only once: after that the phone resumes like any paired one.
    expect(back.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))).toBe('rejected')
    expect(back.handshake(hello(keys))).toBe('ok')
  })

  it('losing the relay drops every session and all presence', () => {
    const env = pairedSetup()
    env.transport().setState({ kind: 'offline', error: 'lost' })
    expect(env.channel.closed).toBe(true)
    expect(env.service.getState().devices[0].online).toBe(false)
  })
})

describe('MobileService app messages', () => {
  it('answers inbox.get with the filtered inbox and unknown ops with unsupported', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 4, op: 'inbox.get' })
    const res = env.channel.sent.at(-1) as Extract<DesktopAppMessage, { t: 'res'; ok: true }>
    expect(res).toMatchObject({ t: 'res', id: 4, ok: true })
    const inbox = res.result as { desktop: unknown; projects: { tasks: { id: string }[] }[] }
    expect(inbox.desktop).toEqual({ id: 'd'.repeat(32), name: 'host' })
    expect(inbox.projects[0].tasks.map(t => t.id)).toEqual(['t1'])

    env.channel.hooks.onAppMessage({ t: 'req', id: 5, op: 'chat.send' })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 5, ok: false, error: { code: 'unsupported' } })
    const count = env.channel.sent.length
    env.channel.hooks.onAppMessage({ t: 'evt', e: 'pairing', status: 'accepted' }) // not a request
    expect(env.channel.sent.length).toBe(count)
  })
})

describe('MobileService chat.settings (SPEC.md §8.5)', () => {
  it('hands parsed params to the bridge and rejects bad ones', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'chat.settings', params: { tabId: 't', model: '', mode: null, extra: 1 } })
    expect(requests).toEqual([{ op: 'chat.settings', params: { tabId: 't', model: '' } }])
    env.channel.hooks.onAppMessage({ t: 'req', id: 7, op: 'chat.settings', params: { tabId: 't', mode: 'yolo' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 7, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(1)
  })
})

describe('MobileService chat.image (SPEC.md §8.9)', () => {
  it('hands parsed params to the bridge, clamping maxSide, and rejects bad ones', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'chat.image', params: { tabId: 't', itemId: 'i', index: 1, maxSide: 9000 } })
    expect(requests).toEqual([{ op: 'chat.image', params: { tabId: 't', itemId: 'i', index: 1, maxSide: 4096 } }])
    env.channel.hooks.onAppMessage({ t: 'req', id: 7, op: 'chat.image', params: { tabId: 't', itemId: 'i' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 7, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(1)
  })
})

describe('MobileService chat.commands, chat.btw and chat.permissions (SPEC.md §8.14)', () => {
  it('hands parsed params to the bridge and rejects bad ones', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'chat.commands', params: { tabId: 't', extra: 1 } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 7, op: 'chat.btw', params: { tabId: 't', question: 'why?' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 8, op: 'chat.permissions', params: { tabId: 't' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 9, op: 'chat.permissions.update', params: { tabId: 't', kind: 'localSettings', behavior: 'deny', rule: 'WebFetch', action: 'add' } })
    expect(requests).toEqual([
      { op: 'chat.commands', params: { tabId: 't' } },
      { op: 'chat.btw', params: { tabId: 't', question: 'why?' } },
      { op: 'chat.permissions', params: { tabId: 't' } },
      { op: 'chat.permissions.update', params: { tabId: 't', kind: 'localSettings', behavior: 'deny', rule: 'WebFetch', action: 'add' } }
    ])
    env.channel.hooks.onAppMessage({ t: 'req', id: 10, op: 'chat.btw', params: { tabId: 't', question: '  ' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 10, ok: false, error: { code: 'bad-request' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 11, op: 'chat.permissions.update', params: { tabId: 't', kind: 'managed', behavior: 'deny', rule: 'x', action: 'add' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 11, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(4)
  })
})

describe('MobileService chat.plugins (SPEC.md §8.28)', () => {
  it('hands parsed params to the bridge and rejects bad ones', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'chat.plugins', params: { tabId: 't', query: 'lsp' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 7, op: 'chat.plugins.change', params: { tabId: 't', action: 'install', pluginId: 'a@m', scope: 'local' } })
    expect(requests).toEqual([
      { op: 'chat.plugins', params: { tabId: 't', query: 'lsp' } },
      { op: 'chat.plugins.change', params: { tabId: 't', action: 'install', pluginId: 'a@m', scope: 'local' } }
    ])
    env.channel.hooks.onAppMessage({ t: 'req', id: 8, op: 'chat.plugins.change', params: { tabId: 't', action: 'update', pluginId: 'a@m' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 8, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(2)
  })
})

describe('MobileService chat.bash (SPEC.md §8.17)', () => {
  it('hands parsed params to the bridge and rejects a blank command', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'chat.bash', params: { tabId: 't', command: 'ls -la', extra: 1 } })
    expect(requests).toEqual([{ op: 'chat.bash', params: { tabId: 't', command: 'ls -la' } }])
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'chat.bash', params: { tabId: 't', command: '  ' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(1)
  })
})

describe('MobileService chat.search (SPEC.md §8.23)', () => {
  it('hands parsed params to the bridge and rejects a blank query', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'chat.search', params: { tabId: 't', query: 'Login', extra: 1 } })
    expect(requests).toEqual([{ op: 'chat.search', params: { tabId: 't', query: 'Login' } }])
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'chat.search', params: { tabId: 't', query: ' ' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(1)
  })
})

describe('MobileService chat.queue and chat.send mode (SPEC.md §8.24)', () => {
  it('hands parsed params to the bridge and rejects bad ones', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'chat.send', params: { tabId: 't', text: 'hi', mode: 'queue' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'chat.queue', params: { tabId: 't', id: 'q1', action: 'edit', text: 'new' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'chat.queue', params: { tabId: 't', id: 'q1', action: 'send', text: 'ignored' } })
    expect(requests).toEqual([
      { op: 'chat.send', params: { tabId: 't', text: 'hi', mode: 'queue' } },
      { op: 'chat.queue', params: { tabId: 't', id: 'q1', action: 'edit', text: 'new' } },
      { op: 'chat.queue', params: { tabId: 't', id: 'q1', action: 'send' } }
    ])
    env.channel.hooks.onAppMessage({ t: 'req', id: 4, op: 'chat.send', params: { tabId: 't', text: 'hi', mode: 'later' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 4, ok: false, error: { code: 'bad-request' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 5, op: 'chat.queue', params: { tabId: 't', id: 'q1', action: 'edit', text: ' ' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 5, ok: false, error: { code: 'bad-request' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'chat.queue', params: { tabId: 't', id: 'q1', action: 'drop' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 6, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(3)
  })
})

describe('MobileService chat.task.stop (SPEC.md §8.20)', () => {
  it('hands parsed params to the bridge and rejects a missing task id', () => {
    const requests: { op: string; params: unknown }[] = []
    const env = pairedSetup({
      chat: { request: (_phone, _id, op, params) => { requests.push({ op, params }) }, dropPhone: () => {}, dropAll: () => {}, projectsChanged: () => {} }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'chat.task.stop', params: { tabId: 't', taskId: 'a1', extra: 1 } })
    expect(requests).toEqual([{ op: 'chat.task.stop', params: { tabId: 't', taskId: 'a1' } }])
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'chat.task.stop', params: { tabId: 't' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'bad-request' } })
    expect(requests).toHaveLength(1)
  })
})

describe('MobileService chat.new (retired, SPEC.md §8.2)', () => {
  it('answers unsupported like any unknown op', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'chat.new', params: { taskId: 't1' } })
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: false, error: { code: 'unsupported', message: 'Unknown op chat.new' } })
  })
})

describe('MobileService stream.new and branches.list (SPEC.md §8.12, §8.13)', () => {
  it('passes the parsed params through, answers with the result, and rejects bad params', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      newStream: async (params) => {
        calls.push(params)
        return params.projectId === 'p1' ? { ok: true, streamId: 's-new' } : { ok: false, code: 'not-found', message: 'No such project' }
      },
      listBranches: async (projectId) => projectId === 'p1'
        ? { ok: true, branches: ['main', 'dev'], defaultBase: 'main' }
        : { ok: false, code: 'unsupported', message: 'No worktrees here' }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'stream.new', params: { projectId: 'p1', name: ' 0.6.0 ', worktree: true, baseBranch: 'main' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { streamId: 's-new' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'stream.new', params: { projectId: 'nope', name: 'x', worktree: false } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such project' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'stream.new', params: { projectId: 'p1', name: 'x' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([
      { projectId: 'p1', name: '0.6.0', worktree: true, baseBranch: 'main' },
      { projectId: 'nope', name: 'x', worktree: false }
    ])

    env.channel.hooks.onAppMessage({ t: 'req', id: 4, op: 'branches.list', params: { projectId: 'p1' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 4, ok: true, result: { branches: ['main', 'dev'], defaultBase: 'main' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 5, op: 'branches.list', params: { projectId: 'p2' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 5, ok: false, error: { code: 'unsupported', message: 'No worktrees here' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'branches.list', params: {} })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 6, ok: false, error: { code: 'bad-request' } })
  })

  it('answers internal when git throws', async () => {
    const env = pairedSetup({ newStream: async () => { throw new Error('Branch "0.6.0" already exists') } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'stream.new', params: { projectId: 'p1', name: '0.6.0', worktree: true } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: false, error: { code: 'internal', message: 'Branch "0.6.0" already exists' } })
  })

  it('is unsupported without the dependencies', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'stream.new', params: { projectId: 'p1', name: 'x', worktree: false } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'branches.list', params: { projectId: 'p1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService tokens.usage (SPEC.md §8.22)', () => {
  it('passes the parsed params through, answers with the result, and rejects bad params', async () => {
    const calls: unknown[] = []
    const result = { today: '2026-10-30', scannedAt: 5, projects: [{ projectId: 'p1', rows: [{ day: '2026-10-30', agent: 'claude', model: 'opus', input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }] }] }
    const env = pairedSetup({
      tokensUsage: async (params) => {
        calls.push(params)
        return params.projectId === 'nope' ? { ok: false, code: 'not-found', message: 'No such project' } : { ok: true, result }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'tokens.usage', params: {} })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'tokens.usage', params: { projectId: 'nope' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such project' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'tokens.usage', params: { projectId: '' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([{}, { projectId: 'nope' }])
  })

  it('answers internal when reading the sessions throws, and unsupported without the dependency', async () => {
    const env = pairedSetup({ tokensUsage: async () => { throw new Error('EACCES') } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'tokens.usage', params: {} })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: false, error: { code: 'internal', message: 'EACCES' } })
    const bare = pairedSetup()
    bare.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'tokens.usage', params: {} })
    expect(bare.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService project.new and missingFolder (SPEC.md §8.18, §4.4)', () => {
  it('passes the trimmed name through and answers with the project, or the error', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      newProject: async (params) => {
        calls.push(params)
        return params.name === 'taken' ? { ok: false, code: 'bad-request', message: '/code/taken already exists.' } : { ok: true, projectId: 'p-new' }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'project.new', params: { name: ' app ' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { projectId: 'p-new' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'project.new', params: { name: 'taken' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'bad-request', message: '/code/taken already exists.' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'project.new', params: { name: '  ' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([{ name: 'app' }, { name: 'taken' }])
  })

  it('is unsupported without the dependency', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'project.new', params: { name: 'app' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
  })

  it('flags a project whose folder is gone, and sends the inbox again when that changes', () => {
    let missing: ReadonlySet<string> = new Set()
    const listeners = new Set<() => void>()
    const env = pairedSetup({
      missingFolders: { peek: () => missing, subscribe: (l) => { listeners.add(l); return () => listeners.delete(l) } }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'inbox.get' })
    const first = env.channel.sent.at(-1) as { result: { projects: Record<string, unknown>[] } }
    expect('missingFolder' in first.result.projects[0]).toBe(false)
    missing = new Set(['p1'])
    for (const l of listeners) l()
    env.timers.advance(INBOX_THROTTLE_MS)
    expect(env.channel.inboxEvents().at(-1)?.inbox.projects[0].missingFolder).toBe(true)
    env.service.stop()
    expect(listeners.size).toBe(0)
  })
})

describe('MobileService project moves (SPEC.md §8.30)', () => {
  it('flags a moving project, lists the moves, and sends the inbox again when they change', () => {
    let moving: ReadonlySet<string> = new Set()
    let list: InboxMove[] = []
    const listeners = new Set<() => void>()
    const env = pairedSetup({
      projectMoves: { moving: () => moving, list: () => list, subscribe: (l) => { listeners.add(l); return () => listeners.delete(l) } }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'inbox.get' })
    const first = env.channel.sent.at(-1) as { result: Record<string, unknown> & { projects: Record<string, unknown>[] } }
    expect('moving' in first.result.projects[0]).toBe(false)
    expect('moves' in first.result).toBe(false)
    moving = new Set(['p1'])
    list = [{ id: 'mv-1', projectId: 'p1', projectName: 'api', from: 'This Mac', to: 'Lab', state: 'sending', percent: 45, updatedAt: 5 }]
    for (const l of listeners) l()
    env.timers.advance(INBOX_THROTTLE_MS)
    const inbox = env.channel.inboxEvents().at(-1)?.inbox
    expect(inbox?.projects[0].moving).toBe(true)
    expect(inbox?.moves).toEqual(list)
    env.service.stop()
    expect(listeners.size).toBe(0)
  })

  it('refuses ops that would change a moving project, and lets them through once it is not', async () => {
    let moving: ReadonlySet<string> = new Set(['p1'])
    const calls: string[] = []
    const env = pairedSetup({
      projectMoves: { moving: () => moving, list: () => [], subscribe: () => () => {} },
      newStream: async () => { calls.push('stream.new'); return { ok: true, streamId: 's9' } },
      closeTask: async () => { calls.push('task.close'); return { ok: true, result: { closed: true } } },
      landTask: async () => { calls.push('task.land'); return { ok: true, result: { status: 'aborted' } } },
      updateQueue: () => { calls.push('queue.update'); return { ok: true, itemId: 'q9' } },
      updateSchedule: () => { calls.push('schedule.update'); return { ok: true, scheduleId: 'sc9' } },
      streamCommands: {
        get: () => ({ ok: true, result: { commands: [] } }),
        set: () => { calls.push('stream.commands.set'); return { ok: true } },
        suggest: async () => ({ ok: true, result: { commands: [] } })
      }
    })
    const ops: [string, Record<string, unknown>][] = [
      ['stream.new', { projectId: 'p1', name: 'x', worktree: false }],
      ['task.close', { taskId: 't1' }],
      ['task.land', { taskId: 't1', action: 'abort' }],
      ['queue.update', { projectId: 'p1', action: 'add', text: 'next' }],
      ['schedule.update', { projectId: 'p1', action: 'add', name: 'Check', prompt: 'Go', every: 1, unit: 'week' }],
      ['stream.commands.set', { projectId: 'p1', commands: [{ name: 'run', command: 'make' }] }]
    ]
    let id = 0
    for (const [op, params] of ops) {
      env.channel.hooks.onAppMessage({ t: 'req', id: ++id, op, params })
      await new Promise((resolve) => setImmediate(resolve))
      expect(env.channel.sent.at(-1)).toEqual({
        t: 'res', id, ok: false,
        error: { code: 'unsupported', message: expect.stringMatching(/^This project is moving to another host;/) }
      })
    }
    expect(calls).toEqual([])

    moving = new Set()
    for (const [op, params] of ops) {
      env.channel.hooks.onAppMessage({ t: 'req', id: ++id, op, params })
      await new Promise((resolve) => setImmediate(resolve))
      expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id, ok: true })
    }
    expect(calls).toEqual(ops.map(([op]) => op))
  })
})

describe('MobileService stream.run and stream.logs (SPEC.md §8.19)', () => {
  function runs(overrides: Partial<NonNullable<MobileServiceDeps['streamRuns']>> = {}) {
    const listeners = new Set<() => void>()
    const states: Record<string, StreamRunState> = {}
    const calls: unknown[] = []
    const streamRuns: NonNullable<MobileServiceDeps['streamRuns']> = {
      states: (streamId) => (states[streamId] ? [states[streamId]] : []),
      subscribe: (l) => { listeners.add(l); return () => listeners.delete(l) },
      control: async (params) => {
        calls.push(params)
        return params.projectId === 'p1' ? { ok: true } : { ok: false, code: 'not-found', message: 'No such stream' }
      },
      logs: (params) => params.projectId === 'p1'
        ? { ok: true, result: { text: 'ready\n' } }
        : { ok: false, code: 'not-found', message: 'No such stream' },
      ...overrides
    }
    return { streamRuns, listeners, states, calls }
  }

  it('passes the parsed params through, answers {} for stream.run and the text for stream.logs, and rejects bad params', async () => {
    const r = runs()
    const env = pairedSetup({ streamRuns: r.streamRuns })
    const stream = mainStreamId('p1')
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'stream.run', params: { projectId: 'p1', streamId: stream, action: 'restart', extra: 1 } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: {} })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'stream.run', params: { projectId: 'nope', streamId: stream, action: 'stop' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such stream' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'stream.run', params: { projectId: 'p1', streamId: stream, action: 'pause' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(r.calls).toEqual([
      { projectId: 'p1', streamId: stream, action: 'restart' },
      { projectId: 'nope', streamId: stream, action: 'stop' }
    ])

    env.channel.hooks.onAppMessage({ t: 'req', id: 4, op: 'stream.logs', params: { projectId: 'p1', streamId: stream } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 4, ok: true, result: { text: 'ready\n' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 5, op: 'stream.logs', params: { projectId: 'nope', streamId: stream } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 5, ok: false, error: { code: 'not-found', message: 'No such stream' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'stream.logs', params: { projectId: 'p1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 6, ok: false, error: { code: 'bad-request' } })
  })

  it('answers internal when starting the run fails', async () => {
    const r = runs({ control: async () => ({ ok: false, code: 'internal', message: 'No run command is set for this project or stream' }) })
    const env = pairedSetup({ streamRuns: r.streamRuns })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'stream.run', params: { projectId: 'p1', streamId: mainStreamId('p1'), action: 'start' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: false, error: { code: 'internal', message: 'No run command is set for this project or stream' } })
  })

  it('is unsupported without the dependency', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'stream.run', params: { projectId: 'p1', streamId: 's', action: 'start' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'stream.logs', params: { projectId: 'p1', streamId: 's' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'unsupported' } })
  })

  it('sends the run in the inbox, and the inbox again when a run changes', () => {
    const r = runs()
    const env = pairedSetup({ streamRuns: r.streamRuns })
    const stream = mainStreamId('p1')
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'inbox.get' })
    const first = env.channel.sent.at(-1) as { result: { projects: { streams: Record<string, unknown>[] }[] } }
    expect('run' in first.result.projects[0].streams[0]).toBe(false)
    r.states[stream] = { commandId: 'run', name: 'run', status: 'exited', command: 'npm run dev', startedAt: 1, endedAt: 2, exitCode: 1 }
    for (const l of r.listeners) l()
    env.timers.advance(INBOX_THROTTLE_MS)
    expect(env.channel.inboxEvents().at(-1)?.inbox.projects[0].streams[0].run).toEqual({ status: 'exited', startedAt: 1, endedAt: 2, exitCode: 1 })
    env.service.stop()
    expect(r.listeners.size).toBe(0)
  })
})

describe('MobileService project.secrets and secret.answer (SPEC.md §8.32)', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve))

  it('hands parsed params to the host, refuses changes while the project moves, and rejects bad params', async () => {
    let moving: ReadonlySet<string> = new Set()
    const calls: unknown[] = []
    const ok = (op: string) => (params: unknown) => { calls.push([op, params]); return { ok: true as const, result: {} } }
    const projectSecrets: NonNullable<MobileServiceDeps['projectSecrets']> = {
      list: (projectId) => {
        calls.push(['list', projectId])
        return { ok: true, result: { secrets: [{ name: 'API_KEY', kind: 'value', confirm: false, size: 9, savedAt: 1 }], canSave: true, settings: { deliver: true, confirmNew: false } } }
      },
      setValue: (params) => { calls.push(['setValue', params]); return { ok: true, result: { secret: { name: params.name, kind: 'value', confirm: false, size: params.value.length, savedAt: 2 } } } },
      setFile: (params) => { calls.push(['setFile', params]); return { ok: true, result: { secret: { name: params.name, kind: 'file', target: params.target, confirm: false, size: 3, savedAt: 2 } } } },
      delete: ok('delete'),
      setConfirm: ok('setConfirm'),
      importCandidates: async (projectId) => { calls.push(['importCandidates', projectId]); return { ok: true, result: { candidates: [] } } },
      import: async (params) => { calls.push(['import', params]); return { ok: true, result: { imported: [], errors: [] } } }
    }
    const env = pairedSetup({ projectSecrets, projectMoves: { moving: () => moving, list: () => [], subscribe: () => () => {} } })
    let id = 0
    const send = async (op: string, params: unknown) => {
      env.channel.hooks.onAppMessage({ t: 'req', id: ++id, op, params })
      await tick()
      return env.channel.sent.at(-1)
    }
    expect(await send('project.secrets.list', { projectId: 'p1' })).toMatchObject({ ok: true, result: { secrets: [{ name: 'API_KEY' }], canSave: true } })
    expect(await send('project.secrets.setValue', { projectId: 'p1', name: 'API_KEY', value: 'secret-1' })).toMatchObject({ ok: true, result: { secret: { name: 'API_KEY' } } })
    expect(await send('project.secrets.setFile', { projectId: 'p1', name: 'kube-config', target: ' ~/.kube/config ', content: 'YWJj', confirm: true })).toMatchObject({ ok: true })
    expect(await send('project.secrets.setFile', { projectId: 'p1', name: 'x', target: 'a', content: 'not base64!' })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await send('project.secrets.setValue', { projectId: 'p1', name: 'API_KEY', value: '' })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await send('project.secrets.import', { projectId: 'p1', picks: [] })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    moving = new Set(['p1'])
    for (const [op, params] of [
      ['project.secrets.setValue', { projectId: 'p1', name: 'API_KEY', value: 'x' }],
      ['project.secrets.delete', { projectId: 'p1', name: 'API_KEY' }],
      ['project.secrets.setConfirm', { projectId: 'p1', name: 'API_KEY', confirm: true }],
      ['project.secrets.import', { projectId: 'p1', picks: [{ target: '~/.npmrc' }] }]
    ] as const) {
      expect(await send(op, params)).toMatchObject({ ok: false, error: { code: 'unsupported', message: expect.stringMatching(/^This project is moving/) } })
    }
    // Reading still works while it moves.
    expect(await send('project.secrets.importCandidates', { projectId: 'p1' })).toMatchObject({ ok: true, result: { candidates: [] } })
    expect(calls).toEqual([
      ['list', 'p1'],
      ['setValue', { projectId: 'p1', name: 'API_KEY', value: 'secret-1' }],
      ['setFile', { projectId: 'p1', name: 'kube-config', target: '~/.kube/config', content: 'YWJj', confirm: true }],
      ['importCandidates', 'p1']
    ])
  })

  it('is unsupported without the dependency', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'project.secrets.list', params: { projectId: 'p1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'secret.answer', params: { requestId: 'r1', answer: { kind: 'allow' } } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'unsupported' } })
  })

  it('sends open prompts in the inbox, again when they change, and passes answers through', async () => {
    const listeners = new Set<() => void>()
    let list: SecretRequest[] = []
    const answers: unknown[] = []
    const env = pairedSetup({
      secretRequests: {
        list: () => list,
        subscribe: (l) => { listeners.add(l); return () => listeners.delete(l) },
        answer: async (params) => { answers.push(params); return { ok: true } }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'inbox.get' })
    expect('secrets' in (env.channel.sent.at(-1) as { result: object }).result).toBe(false)
    list = [{ kind: 'approve', id: 'r1', projectId: 'p1', taskId: 't1', tabId: 'tab1', name: 'API_KEY', reason: 'Confirm each use', file: '', saved: false, createdAt: 5 }]
    for (const l of listeners) l()
    env.timers.advance(INBOX_THROTTLE_MS)
    expect(env.channel.inboxEvents().at(-1)?.inbox.secrets).toEqual([
      { id: 'r1', kind: 'approve', projectId: 'p1', taskId: 't1', name: 'API_KEY', reason: 'Confirm each use', createdAt: 5 }
    ])
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'secret.answer', params: { requestId: 'r1', answer: { kind: 'value', value: 'abc' } } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: true, result: {} })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'secret.answer', params: { requestId: 'r1', answer: { kind: 'maybe' } } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(answers).toEqual([{ requestId: 'r1', answer: { kind: 'value', value: 'abc', remember: true } }])
    env.service.stop()
    expect(listeners.size).toBe(0)
  })
})

describe('MobileService stream.commands (SPEC.md §8.21)', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve))

  it('hands parsed params to get, set and suggest and answers with their result, and rejects bad params', async () => {
    const calls: unknown[] = []
    const streamCommands: NonNullable<MobileServiceDeps['streamCommands']> = {
      get: (params) => {
        calls.push(['get', params])
        return params.projectId === 'p1'
          ? { ok: true, result: { commands: [{ id: 'c1', name: 'run', command: 'npm run dev' }] } }
          : { ok: false, code: 'not-found', message: 'No such project' }
      },
      set: (params) => { calls.push(['set', params]); return { ok: true } },
      suggest: async (params) => {
        calls.push(['suggest', params])
        return params.streamId === 'broken'
          ? { ok: false, code: 'internal', message: 'Claude didn\'t answer' }
          : { ok: true, result: { commands: [{ name: 'install', command: 'npm ci' }] } }
      }
    }
    const env = pairedSetup({ streamCommands })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'stream.commands.get', params: { projectId: 'p1', extra: 1 } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { commands: [{ id: 'c1', name: 'run', command: 'npm run dev' }] } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'stream.commands.get', params: { projectId: 'nope', streamId: 's1' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such project' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'stream.commands.set', params: { projectId: 'p1', streamId: 's1', commands: [{ id: 'c1', name: ' run ', command: ' make ' }] } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 3, ok: true, result: {} })
    env.channel.hooks.onAppMessage({ t: 'req', id: 4, op: 'stream.commands.set', params: { projectId: 'p1', commands: [{ name: 'run', command: 'a' }, { name: 'Run', command: 'b' }] } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 4, ok: false, error: { code: 'bad-request' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 5, op: 'stream.commands.suggest', params: { projectId: 'p1' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 5, ok: true, result: { commands: [{ name: 'install', command: 'npm ci' }] } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'stream.commands.suggest', params: { projectId: 'p1', streamId: 'broken' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 6, ok: false, error: { code: 'internal', message: 'Claude didn\'t answer' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 7, op: 'stream.commands.suggest', params: { projectId: 'p1', streamId: '' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 7, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([
      ['get', { projectId: 'p1' }],
      ['get', { projectId: 'nope', streamId: 's1' }],
      ['set', { projectId: 'p1', streamId: 's1', commands: [{ id: 'c1', name: 'run', command: 'make' }] }],
      ['suggest', { projectId: 'p1' }],
      ['suggest', { projectId: 'p1', streamId: 'broken' }]
    ])
  })

  it('is unsupported without the dependency', () => {
    const env = pairedSetup()
    for (const [id, op] of [[1, 'stream.commands.get'], [2, 'stream.commands.set'], [3, 'stream.commands.suggest']] as const) {
      env.channel.hooks.onAppMessage({ t: 'req', id, op, params: { projectId: 'p1', commands: [] } })
      expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id, ok: false, error: { code: 'unsupported' } })
    }
  })
})

const PROJECTS_FOR_CANCEL: ProjectsData = { projects: [fixtureProject({ id: 'p1', tasks: [{ id: 'cancel-me', name: 'one' }] }), fixtureProject({ id: 'p2', hideFromMobile: true, tasks: [{ id: 'hidden', name: 'two' }] })], tags: [], projectOrder: ['p1', 'p2'], pinnedItems: [] }

describe('MobileService task.worktree.cancel (SPEC.md §8.37)', () => {
  it('cancels a visible task\'s worktree, and says when there is nothing to cancel', async () => {
    const cancelled: string[] = []
    let making = true
    const env = pairedSetup({
      projects: PROJECTS_FOR_CANCEL,
      taskWorktrees: { stateOf: () => undefined, subscribe: () => () => {}, cancel: (taskId) => { cancelled.push(taskId); return making } }
    })
    const taskId = 'cancel-me'
    const ask = async (id: number, params: object): Promise<unknown> => {
      env.channel.hooks.onAppMessage({ t: 'req', id, op: 'task.worktree.cancel', params })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      return env.channel.sent.at(-1)
    }
    expect(await ask(1, { taskId })).toEqual({ t: 'res', id: 1, ok: true, result: {} })
    making = false
    expect(await ask(2, { taskId })).toMatchObject({ id: 2, ok: false, error: { code: 'not-found' } })
    expect(await ask(3, { taskId: 'hidden' })).toMatchObject({ id: 3, ok: false, error: { code: 'not-found' } })
    expect(await ask(4, {})).toMatchObject({ id: 4, ok: false, error: { code: 'bad-request' } })
    expect(cancelled).toEqual([taskId, taskId])
  })
})

describe('MobileService task.new (SPEC.md §8.4)', () => {
  it('answers with the new task and tab, passes errors through, and rejects bad params', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      newTask: async (phoneId, params) => {
        calls.push({ phoneId, ...params })
        return params.projectId === 'p1'
          ? { ok: true, taskId: 'task-new', tabId: 'tab-new' }
          : { ok: false, code: 'not-found', message: 'No such project' }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.new', params: { projectId: 'p1', prompt: 'Fix it', mode: 'plan' } })
    await Promise.resolve(); await Promise.resolve()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { taskId: 'task-new', tabId: 'tab-new' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'task.new', params: { projectId: 'nope', prompt: 'Fix it' } })
    await Promise.resolve(); await Promise.resolve()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such project' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'task.new', params: { projectId: 'p1', prompt: '  ' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([
      { phoneId: env.keys.id, projectId: 'p1', prompt: 'Fix it', mode: 'plan' },
      { phoneId: env.keys.id, projectId: 'nope', prompt: 'Fix it' }
    ])
  })

  it('answers internal when the desktop side throws', async () => {
    const env = pairedSetup({ newTask: async () => { throw new Error('boom') } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.new', params: { projectId: 'p1', prompt: 'Go' } })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: false, error: { code: 'internal', message: 'boom' } })
  })

  it('is unsupported without the dependency', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.new', params: { projectId: 'p1', prompt: 'Go' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService task.close and tab.close (SPEC.md §8.7, §8.8)', () => {
  it('passes the flags through and answers with the result', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      closeTask: async (params) => {
        calls.push(params)
        return params.stopWorking
          ? { ok: true, result: { closed: true } }
          : { ok: true, result: { closed: false, blocker: 'working' } }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.close', params: { taskId: 't1' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { closed: false, blocker: 'working' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'task.close', params: { taskId: 't1', stopWorking: true, discardUnsaved: true } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: true, result: { closed: true } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'task.close', params: {} })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([{ taskId: 't1' }, { taskId: 't1', stopWorking: true, discardUnsaved: true }])
  })

  it('tells closeTask the version the session speaks (version 3, §8.7)', async () => {
    const versions: number[] = []
    const env = pairedSetup({
      closeTask: async (_params, phone) => {
        versions.push(phone.version)
        return { ok: true, result: { closed: false, landing: { state: 'conflict', files: ['a.ts'], fileCount: 1 } } }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.close', params: { taskId: 't1' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { closed: false, landing: { state: 'conflict', files: ['a.ts'], fileCount: 1 } } })
    // A version 3 phone on the next handshake.
    env.channel.handshake(hello(env.keys, { v: 3 }))
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'task.close', params: { taskId: 't1' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(versions).toEqual([2, 3])
  })

  it('answers task.land through its dependency (§8.15)', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      landTask: async (params) => {
        calls.push(params)
        return params.action === 'abort'
          ? { ok: true, result: { status: 'aborted' } }
          : { ok: false, code: 'internal', message: 'Nothing to retry' }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.land', params: { taskId: 't1', action: 'abort' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { status: 'aborted' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'task.land', params: { taskId: 't1', action: 'retry' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'internal', message: 'Nothing to retry' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'task.land', params: { taskId: 't1', action: 'merge' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([{ taskId: 't1', action: 'abort' }, { taskId: 't1', action: 'retry' }])
  })

  it('sends the inbox again when a landing changes', async () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'inbox.get' })
    const streamWs = { worktreePath: '/x/.worktrees/rel', branchName: 'rel', baseBranch: 'main', relativeProjectPath: '' }
    const own = { worktreePath: '/x/.worktrees/rel--fix', branchName: 'rel--fix', baseBranch: 'rel', relativeProjectPath: '' }
    env.setProjects({
      projects: [fixtureProject({
        id: 'p1', name: 'api', directory: '/x',
        tasks: [{ id: 't1', name: 'fix', workspace: streamWs, ownWorkspace: own, landing: { state: 'conflict', files: ['a.ts'] }, tabs: { left: [{ id: 'tab1', type: 'claude', title: 'Claude' }] }, activeTab: { left: 'tab1' } }]
      })],
      tags: [], projectOrder: ['p1'], pinnedItems: []
    })
    env.timers.advance(INBOX_THROTTLE_MS)
    const task = env.channel.inboxEvents().at(-1)?.inbox.projects[0].tasks[0]
    expect(task).toMatchObject({ branch: 'rel--fix', landing: { state: 'conflict', files: ['a.ts'], fileCount: 1 } })
  })

  it('closes a tab, passing errors through', async () => {
    const env = pairedSetup({
      closeTab: async (tabId) => tabId === 'tab1' ? { ok: true } : { ok: false, code: 'not-found', message: 'No such tab' }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'tab.close', params: { tabId: 'tab1' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: {} })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'tab.close', params: { tabId: 'nope' } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such tab' } })
  })

  it('is unsupported without the dependencies', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.close', params: { taskId: 't1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'tab.close', params: { tabId: 'tab1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'unsupported' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'task.land', params: { taskId: 't1', action: 'retry' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService queue.update and queue.run (SPEC.md §8.16)', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve))

  it('passes the parsed params through and answers with the result', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      updateQueue: (params) => {
        calls.push(params)
        if (params.projectId !== 'p1') return { ok: false, code: 'not-found', message: 'No such project' }
        return params.action === 'add' ? { ok: true, itemId: 'q9' } : { ok: true }
      },
      runQueued: async (params) => {
        calls.push(params)
        return params.itemId === 'q1' ? { ok: true, taskId: 't9' } : { ok: false, code: 'internal', message: 'Claude is turned off in Settings.' }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'queue.update', params: { projectId: 'p1', action: 'add', text: ' next ' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { itemId: 'q9' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'queue.update', params: { projectId: 'p1', action: 'remove', itemId: 'q1' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: true, result: {} })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'queue.update', params: { projectId: 'nope', action: 'remove', itemId: 'q1' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 3, ok: false, error: { code: 'not-found', message: 'No such project' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 4, op: 'queue.update', params: { projectId: 'p1', action: 'add', text: '  ' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 4, ok: false, error: { code: 'bad-request' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 5, op: 'queue.run', params: { projectId: 'p1', itemId: 'q1' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 5, ok: true, result: { taskId: 't9' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 6, op: 'queue.run', params: { projectId: 'p1', itemId: 'q2' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 6, ok: false, error: { code: 'internal', message: 'Claude is turned off in Settings.' } })
    expect(calls).toEqual([
      { projectId: 'p1', action: 'add', text: 'next' },
      { projectId: 'p1', action: 'remove', itemId: 'q1' },
      { projectId: 'nope', action: 'remove', itemId: 'q1' },
      { projectId: 'p1', itemId: 'q1' },
      { projectId: 'p1', itemId: 'q2' }
    ])
  })

  it('is unsupported without the dependencies', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'queue.update', params: { projectId: 'p1', action: 'remove', itemId: 'q1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'queue.run', params: { projectId: 'p1', itemId: 'q1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService schedule.update and schedule.run (SPEC.md §8.25)', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve))

  it('passes the parsed params through and answers with the result', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      updateSchedule: (params) => {
        calls.push(params)
        if (params.projectId !== 'p1') return { ok: false, code: 'not-found', message: 'No such project' }
        return { ok: true, scheduleId: params.scheduleId ?? 'sc9' }
      },
      runSchedule: async (params) => {
        calls.push(params)
        return params.scheduleId === 'sc1' ? { ok: true, taskId: 't9' } : { ok: false, code: 'internal', message: 'Claude is turned off in Settings.' }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'schedule.update', params: { projectId: 'p1', action: 'add', name: ' Check ', prompt: 'Go', every: 1, unit: 'week' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: { scheduleId: 'sc9' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'schedule.update', params: { projectId: 'nope', action: 'remove', scheduleId: 'sc1' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such project' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'schedule.update', params: { projectId: 'p1', action: 'add', name: 'x', prompt: 'y', every: 1, unit: 'month' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 4, op: 'schedule.run', params: { projectId: 'p1', scheduleId: 'sc1' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 4, ok: true, result: { taskId: 't9' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 5, op: 'schedule.run', params: { projectId: 'p1', scheduleId: 'sc2' } })
    await tick()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 5, ok: false, error: { code: 'internal', message: 'Claude is turned off in Settings.' } })
    expect(calls).toEqual([
      { projectId: 'p1', action: 'add', name: 'Check', prompt: 'Go', every: 1, unit: 'week' },
      { projectId: 'nope', action: 'remove', scheduleId: 'sc1' },
      { projectId: 'p1', scheduleId: 'sc1' },
      { projectId: 'p1', scheduleId: 'sc2' }
    ])
  })

  it('is unsupported without the dependencies', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'schedule.update', params: { projectId: 'p1', action: 'remove', scheduleId: 'sc1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'schedule.run', params: { projectId: 'p1', scheduleId: 'sc1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 2, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService pin.set (SPEC.md §8.10)', () => {
  it('passes the params through and answers {}', () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      setPin: (params) => {
        calls.push(params)
        return params.projectId === 'p1' ? { ok: true } : { ok: false, code: 'not-found', message: 'No such project' }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'pin.set', params: { projectId: 'p1', taskId: 't1', pinned: true } })
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: {} })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'pin.set', params: { projectId: 'nope', pinned: false } })
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such project' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'pin.set', params: { projectId: 'p1' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([{ projectId: 'p1', taskId: 't1', pinned: true }, { projectId: 'nope', pinned: false }])
  })

  it('is unsupported without the dependency', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'pin.set', params: { projectId: 'p1', pinned: true } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService folder.update, task.titles and task.rename (SPEC.md §8.35, §8.36)', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  it('passes the params through and sends the folders in the inbox', async () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      folders: {
        list: () => [{ id: 'f1', name: 'Release', taskIds: ['t1'] }],
        update: (params) => { calls.push(params); return { ok: true, result: { folderId: 'f1' } } }
      },
      taskTitles: {
        choices: async (params) => { calls.push(params); return { ok: false, code: 'internal', message: 'Nothing was said in this task yet.' } },
        rename: (params) => { calls.push(params); return { ok: true } }
      }
    })
    const ask = async (id: number, op: string, params?: unknown) => {
      env.channel.hooks.onAppMessage({ t: 'req', id, op, params })
      await settle()
      return env.channel.sent.at(-1)
    }
    expect(await ask(1, 'inbox.get')).toMatchObject({ id: 1, ok: true, result: { folders: [{ id: 'f1', name: 'Release', taskIds: ['t1'] }] } })
    expect(await ask(2, 'folder.update', { action: 'file', taskId: 't1', folderId: 'f1' })).toEqual({ t: 'res', id: 2, ok: true, result: { folderId: 'f1' } })
    expect(await ask(3, 'folder.update', { action: 'burn' })).toMatchObject({ id: 3, ok: false, error: { code: 'bad-request' } })
    expect(await ask(4, 'task.titles', { taskId: 't1' })).toMatchObject({ id: 4, ok: false, error: { code: 'internal', message: 'Nothing was said in this task yet.' } })
    expect(await ask(5, 'task.rename', { taskId: 't1', name: ' New  name ' })).toEqual({ t: 'res', id: 5, ok: true, result: {} })
    expect(calls).toEqual([{ action: 'file', taskId: 't1', folderId: 'f1' }, { taskId: 't1' }, { taskId: 't1', name: 'New name' }])
  })

  it('is unsupported without the dependencies', () => {
    const env = pairedSetup()
    for (const [id, op] of ['folder.update', 'task.titles', 'task.rename'].entries()) {
      env.channel.hooks.onAppMessage({ t: 'req', id, op, params: { taskId: 't1', name: 'x', action: 'file' } })
      expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id, ok: false, error: { code: 'unsupported' } })
    }
  })
})

describe('MobileService task.triage (SPEC.md §8.11)', () => {
  it('passes the params through and answers {}', () => {
    const calls: unknown[] = []
    const env = pairedSetup({
      triageTask: (params) => {
        calls.push(params)
        return params.taskId === 't1' ? { ok: true } : { ok: false, code: 'not-found', message: 'No such task' }
      }
    })
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.triage', params: { taskId: 't1', action: 'snooze', untilAttention: true } })
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: {} })
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'task.triage', params: { taskId: 'nope', action: 'read' } })
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: false, error: { code: 'not-found', message: 'No such task' } })
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'task.triage', params: { taskId: 't1', action: 'snooze' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(calls).toEqual([{ taskId: 't1', action: 'snooze', untilAttention: true }, { taskId: 'nope', action: 'read' }])
  })

  it('is unsupported without the dependency', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'task.triage', params: { taskId: 't1', action: 'read' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 1, ok: false, error: { code: 'unsupported' } })
  })
})

describe('MobileService inbox events', () => {
  it('sends a change on the next tick, then at most once per second with the latest state', () => {
    const env = pairedSetup()
    env.setStatus('tab1', 'working')
    expect(env.channel.inboxEvents()).toHaveLength(0) // coalesced to the next tick
    env.timers.advance(0)
    expect(env.channel.inboxEvents().map(e => e.seq)).toEqual([1])

    env.timers.advance(100)
    env.setStatus('tab1', 'attention')
    env.timers.advance(100)
    env.setStatus('tab1', 'exited')
    env.timers.advance(700)
    expect(env.channel.inboxEvents()).toHaveLength(1) // still inside the window
    env.timers.advance(100)
    const events = env.channel.inboxEvents()
    expect(events.map(e => e.seq)).toEqual([1, 2])
    expect(events[1].inbox.projects[0].tasks[0].tabs[0].status).toBe('exited')
  })

  it('never sends two events less than a second apart under a steady stream', () => {
    const env = pairedSetup()
    const sentAt: number[] = []
    let seen = 0
    for (let i = 0; i < 50; i++) {
      env.setStatus('tab1', i % 2 ? 'working' : 'attention')
      env.timers.advance(97)
      const n = env.channel.inboxEvents().length
      if (n > seen) { sentAt.push(env.timers.now()); seen = n }
    }
    env.timers.advance(2000)
    for (let i = 1; i < sentAt.length; i++) expect(sentAt[i] - sentAt[i - 1]).toBeGreaterThanOrEqual(INBOX_THROTTLE_MS - 100)
    const seqs = env.channel.inboxEvents().map(e => e.seq)
    expect(seqs).toEqual(seqs.map((_, i) => i + 1))
  })

  it('skips changes the phone cannot see', () => {
    const env = pairedSetup()
    env.setStatus('tab1', 'working')
    env.timers.advance(0)
    env.timers.advance(2000)
    env.setStatus('tab1', 'working') // same inbox content
    env.timers.advance(2000)
    env.setStatus('other-tab', 'working') // not in any task
    env.timers.advance(2000)
    expect(env.channel.inboxEvents()).toHaveLength(1)
  })

  it('reacts to project changes too, and respects hideFromMobile', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'inbox.get' })
    const projects = (env.service as unknown as { deps: MobileServiceDeps }).deps.projects.peek()
    env.setProjects({ ...projects, projects: projects.projects.map(p => ({ ...p, hideFromMobile: true as const })) })
    env.timers.advance(0)
    expect(env.channel.inboxEvents().at(-1)?.inbox.projects).toEqual([])
  })

  it('does nothing without a paired session, and not for pending phones', async () => {
    const env = setup({ enabled: true })
    env.service.start()
    env.transport().setState({ kind: 'online' })
    env.setStatus('tab1', 'working')
    expect(env.timers.pending).toBe(0)
    await env.service.startPairing()
    const keys = phoneKeys(11)
    const channel = env.frameFrom(keys.id)
    channel.handshake(hello(keys, { kind: 'pair', proof: PROOF_B64 }))
    env.timers.advance(0)
    env.setStatus('tab1', 'attention')
    env.timers.advance(2000)
    expect(channel.inboxEvents()).toHaveLength(0)
  })

  it('restarts seq with each new handshake', () => {
    const env = pairedSetup()
    env.setStatus('tab1', 'working')
    env.timers.advance(0)
    expect(env.channel.inboxEvents().at(-1)?.seq).toBe(1)
    env.channel.handshake(hello(env.keys))
    env.timers.advance(2000)
    env.setStatus('tab1', 'attention')
    env.timers.advance(0)
    expect(env.channel.inboxEvents().at(-1)?.seq).toBe(1)
  })
})

describe('MobileService push (SPEC.md §7)', () => {
  const REG = { cap: 'cap-1', key: b64u(new Uint8Array(32).fill(5)), keyId: b64u(new Uint8Array(8).fill(6)), kinds: ['permission', 'done'] }

  function registered() {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 1, op: 'push.register', params: { ...REG, kinds: [...REG.kinds, 'later'] } })
    return env
  }

  it('stores and clears a registration with push.register / push.unregister', () => {
    const env = registered()
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 1, ok: true, result: {} })
    expect(env.pairings.get(env.keys.id)?.push).toEqual(REG)
    expect(env.service.pushTargets()).toEqual([{ phoneId: env.keys.id, push: REG }])
    env.channel.hooks.onAppMessage({ t: 'req', id: 2, op: 'push.unregister' })
    expect(env.channel.sent.at(-1)).toEqual({ t: 'res', id: 2, ok: true, result: {} })
    expect(env.pairings.get(env.keys.id)?.push).toBeUndefined()
    expect(env.service.pushTargets()).toEqual([])
  })

  it('answers bad-request for malformed params', () => {
    const env = pairedSetup()
    env.channel.hooks.onAppMessage({ t: 'req', id: 3, op: 'push.register', params: { ...REG, key: 'short' } })
    expect(env.channel.sent.at(-1)).toMatchObject({ t: 'res', id: 3, ok: false, error: { code: 'bad-request' } })
    expect(env.pairings.get(env.keys.id)?.push).toBeUndefined()
  })

  it('sends push over the relay and resolves with the relay result', async () => {
    const env = registered()
    const outcome = env.service.sendPush(env.keys.id, 'DATA')
    const sent = env.transport().sent.at(-1)
    expect(sent).toEqual({ t: 'push', id: 0, cap: 'cap-1', data: 'DATA' })
    env.transport().deliver({ t: 'pushed', id: 0, result: 'ok' })
    await expect(outcome).resolves.toBe('ok')
    expect(env.pairings.get(env.keys.id)?.push).toEqual(REG)
  })

  it('drops the registration on gone', async () => {
    const env = registered()
    const outcome = env.service.sendPush(env.keys.id, 'DATA')
    env.transport().deliver({ t: 'pushed', id: 0, result: 'gone' })
    await expect(outcome).resolves.toBe('gone')
    expect(env.pairings.get(env.keys.id)?.push).toBeUndefined()
  })

  it('is not-sent without a registration or a socket, and error when the socket drops or the relay is silent', async () => {
    const env = registered()
    await expect(env.service.sendPush('f'.repeat(32), 'DATA')).resolves.toBe('not-sent')
    const dropped = env.service.sendPush(env.keys.id, 'DATA')
    env.transport().setState({ kind: 'offline' })
    await expect(dropped).resolves.toBe('error')
    await expect(env.service.sendPush(env.keys.id, 'DATA')).resolves.toBe('not-sent')
    env.transport().setState({ kind: 'online' })
    const silent = env.service.sendPush(env.keys.id, 'DATA')
    env.timers.advance(20_000)
    await expect(silent).resolves.toBe('error')
    // A late answer for a settled push is ignored.
    env.transport().deliver({ t: 'pushed', id: 1, result: 'gone' })
    expect(env.pairings.get(env.keys.id)?.push).toEqual(REG)
  })
})
