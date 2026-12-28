import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildVectors, VECTORS_DIR } from './generate-vectors.ts'
import { b64uDecode, b64uEncode, hexDecode, hexEncode } from './encoding.ts'
import { derivePairProof, deriveRelayToken, tokenHash } from './derive.ts'
import { deviceId, ed25519FromPrivate, ed25519Sign, x25519Dh, x25519FromPrivate } from './keys.ts'
import { createInitiator, createResponder } from './noise.ts'
import { parseClientMessage, relayAuthPayload, verifyHello } from './relay-messages.ts'
import type { HelloMessage, Role } from './relay-messages.ts'
import { decodePairingUri, encodePairingUri } from './pairing-uri.ts'
import type { PairingPayload } from './pairing-uri.ts'
import { negotiateVersion, parseAppMessage, parseDesktopHello, parseInbox, parsePhoneHello } from './app-messages.ts'
import type { VersionInfo } from './app-messages.ts'
import { Reassembler, fragmentMessage } from './fragments.ts'
import { parseBranchesListParams, parseChatForkParams, parseChatForkResult, parseBranchesListResult, parseStreamNewParams, parseStreamNewResult, parseProjectNewParams, parseProjectNewResult, parseStreamRunParams, parseStreamLogsParams, parseStreamLogsResult, parseStreamPushParams, parseStreamPushStatusResult, parseStreamPushResult, parseStreamCommandsParams, parseStreamCommandsResult, parseStreamCommandsSetParams, parseStreamCommandsSuggestResult, parseChatParams, parseChatResult, parseChatSettingsParams, parseChatImageParams, parseChatImageResult, parseChatCommandsParams, parseChatCommandsResult, parseChatBtwParams, parseChatBtwResult, parseChatBashParams, parseChatQueueParams, parseChatSearchParams, parseChatSearchResult, parseChatTaskStopParams, parseChatPermissionsParams, parseChatPermissionsResult, parseChatPermissionsUpdateParams, parseChatPluginsParams, parseChatPluginsResult, parseChatPluginsChangeParams, parseChatPluginsChangeResult, parseTaskNewParams, parseTaskNewResult, parseTaskCloseParams, parseTaskCloseResult, parseTaskLandParams, parseTaskLandResult, parseTaskDraftStartParams, parseTaskWorktreeCancelParams, parseTabCloseParams, parsePinSetParams, parseFolderUpdateParams, parseFolderUpdateResult, parseTaskTitlesParams, parseTaskTitlesResult, parseTaskRenameParams, parseTaskTriageParams, parseQueueUpdateParams, parseQueueUpdateResult, parseQueueRunParams, parseQueueRunResult, parseTokensUsageParams, parseTokensUsageResult, parseScheduleUpdateParams, parseScheduleUpdateResult, parseScheduleRunParams, parseScheduleRunResult } from './chat-messages.ts'

/**
 * Two jobs: the committed vectors must be exactly what the generator produces today,
 * and they must be consumable the way the Swift side will consume them (from the JSON
 * alone, not from the generator's in-memory state).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function load(name: string): any {
  return JSON.parse(readFileSync(VECTORS_DIR + name, 'utf8'))
}

describe('generated vectors', () => {
  it('regenerate byte-for-byte identical to the committed files', () => {
    for (const [name, content] of Object.entries(buildVectors())) {
      expect(readFileSync(VECTORS_DIR + name, 'utf8'), `${name} is stale: run node protocol/ts/generate-vectors.ts`).toBe(content)
    }
  })

  it('noise-ik.json replays from the JSON alone', () => {
    const file = load('noise-ik.json')
    expect(file.vectors.length).toBeGreaterThan(0)
    for (const v of file.vectors) {
      const phoneStatic = x25519FromPrivate(hexDecode(v.phone.static.priv))
      const desktopStatic = x25519FromPrivate(hexDecode(v.desktop.static.priv))
      expect(hexEncode(phoneStatic.pub)).toBe(v.phone.static.pub)
      expect(hexEncode(desktopStatic.pub)).toBe(v.desktop.static.pub)
      const initiator = createInitiator({
        prologue: hexDecode(v.prologue),
        s: phoneStatic,
        e: x25519FromPrivate(hexDecode(v.phone.ephemeral.priv)),
        rs: desktopStatic.pub
      })
      const responder = createResponder({
        prologue: hexDecode(v.prologue),
        s: desktopStatic,
        e: x25519FromPrivate(hexDecode(v.desktop.ephemeral.priv))
      })
      const m1 = initiator.writeMessage(hexDecode(v.msg1.payload))
      expect(hexEncode(m1)).toBe(v.msg1.ciphertext)
      expect(hexEncode(responder.readMessage(m1))).toBe(v.msg1.payload)
      const m2 = responder.writeMessage(hexDecode(v.msg2.payload))
      expect(hexEncode(m2)).toBe(v.msg2.ciphertext)
      expect(hexEncode(initiator.readMessage(m2))).toBe(v.msg2.payload)
      expect(hexEncode(responder.handshakeHash)).toBe(v.handshakeHash)
      const phone = initiator.split()
      const desktop = responder.split()
      for (const m of v.transport) {
        const [send, recv] = m.from === 'phone' ? [phone, desktop] : [desktop, phone]
        expect(hexEncode(send.encrypt(hexDecode(m.payload)))).toBe(m.ciphertext)
        expect(hexEncode(recv.decrypt(hexDecode(m.ciphertext)))).toBe(m.payload)
      }
    }
  })

  it('derive.json', () => {
    const file = load('derive.json')
    for (const s of file.secrets) {
      const secret = hexDecode(s.secret)
      expect(hexEncode(deriveRelayToken(secret))).toBe(s.relayToken)
      expect(hexEncode(derivePairProof(secret))).toBe(s.pairProof)
      expect(hexEncode(tokenHash(hexDecode(s.relayToken)))).toBe(s.tokenHash)
      expect(b64uEncode(hexDecode(s.tokenHash))).toBe(s.tokenHashB64u)
    }
    for (const d of file.deviceIds) {
      expect(hexEncode(ed25519FromPrivate(hexDecode(d.seed)).pub)).toBe(d.pub)
      expect(deviceId(hexDecode(d.pub))).toBe(d.deviceId)
    }
    for (const k of file.x25519) expect(hexEncode(x25519FromPrivate(hexDecode(k.priv)).pub)).toBe(k.pub)
    for (const k of file.x25519Dh) expect(hexEncode(x25519Dh(hexDecode(k.priv), hexDecode(k.pub)))).toBe(k.shared)
  })

  it('relay-auth.json', () => {
    for (const v of load('relay-auth.json').vectors) {
      const payload = relayAuthPayload(v.role as Role, v.nonce)
      expect(hexEncode(payload)).toBe(v.payload)
      expect(hexEncode(ed25519Sign(hexDecode(v.ed25519.seed), payload))).toBe(v.sig)
      const hello = parseClientMessage(v.hello) as HelloMessage
      expect(verifyHello(hello, v.nonce)).toBe(v.ed25519.deviceId)
      expect(hexEncode(b64uDecode(hello.sig))).toBe(v.sig)
    }
  })

  it('pairing-uri.json', () => {
    const file = load('pairing-uri.json')
    for (const v of file.valid) {
      expect(decodePairingUri(v.uri)).toEqual(v.payload)
      if (!v.note) expect(encodePairingUri(v.payload as PairingPayload)).toBe(v.uri)
    }
    for (const v of file.invalid) expect(() => decodePairingUri(v.uri), v.reason).toThrow()
  })

  it('app-messages.json', () => {
    const file = load('app-messages.json')
    for (const s of file.phoneHello) expect(parsePhoneHello(s.json)).toEqual(s.expected)
    for (const s of file.desktopHello) expect(parseDesktopHello(s.json)).toEqual(s.expected)
    for (const s of file.appMessages) expect(parseAppMessage(s.json)).toEqual(s.expected)
    expect(parseInbox(JSON.parse(file.inboxWithUnknownFields.json))).toEqual(file.inboxWithUnknownFields.expected)
    for (const s of file.invalid.phoneHello) expect(() => parsePhoneHello(s)).toThrow()
    for (const s of file.invalid.desktopHello) expect(() => parseDesktopHello(s)).toThrow()
    for (const s of file.invalid.appMessages) expect(() => parseAppMessage(s)).toThrow()
    for (const n of file.versionNegotiation) {
      expect(negotiateVersion(n.local as VersionInfo, n.remote as VersionInfo)).toEqual(n.result)
    }
  })
})

describe('M2 vectors', () => {
  it('fragments.json splits and reassembles from the JSON alone', () => {
    const file = load('fragments.json')
    const message = hexDecode(file.message.hex)
    expect(message.length).toBe(file.message.length)
    expect(createHash('sha256').update(message).digest('hex')).toBe(file.message.sha256)
    expect(fragmentMessage(message, file.message.id).map(hexEncode)).toEqual(file.message.fragments)
    const r = new Reassembler()
    const outs = file.message.fragments.map((f: string) => r.push(hexDecode(f)))
    expect(outs.slice(0, -1).every((o: unknown) => o === null)).toBe(true)
    expect(hexEncode(outs.at(-1))).toBe(file.message.hex)
    // The boundary splits a UTF-8 character, so chunks can't be decoded on their own.
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(hexDecode(file.message.fragments[0]).subarray(9))).toThrow()
    for (const scenario of file.scenarios) {
      const replay = new Reassembler()
      for (const step of scenario.steps) {
        if (step.reset) {
          replay.reset()
          continue
        }
        const out = replay.push(hexDecode(step.input))
        expect(out === null ? null : hexEncode(out), scenario.name).toBe(step.output)
      }
    }
  })

  it('chat-messages.json', () => {
    const file = load('chat-messages.json')
    for (const s of [...file.requests, ...file.events]) expect(parseAppMessage(s.json), s.json).toEqual(s.expected)
    for (const s of file.params) expect(parseChatParams(s.op, JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.results) expect(parseChatResult(s.op, JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.invalid.params) expect(() => parseChatParams(s.op, JSON.parse(s.json)), s.json).toThrow()
    for (const s of file.invalid.results) expect(() => parseChatResult(s.op, JSON.parse(s.json)), s.json).toThrow()
    for (const s of file.invalid.events) expect(() => parseAppMessage(s), s).toThrow()
    for (const s of file.streamNew.params) expect(parseStreamNewParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamNew.results) expect(parseStreamNewResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamNew.invalid.params) expect(() => parseStreamNewParams(JSON.parse(s)), s).toThrow()
    for (const s of file.streamNew.invalid.results) expect(() => parseStreamNewResult(JSON.parse(s)), s).toThrow()
    for (const s of file.projectNew.params) expect(parseProjectNewParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.projectNew.results) expect(parseProjectNewResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.projectNew.invalid.params) expect(() => parseProjectNewParams(JSON.parse(s)), s).toThrow()
    for (const s of file.projectNew.invalid.results) expect(() => parseProjectNewResult(JSON.parse(s)), s).toThrow()
    for (const s of file.streamRun.params) expect(parseStreamRunParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamRun.invalid.params) expect(() => parseStreamRunParams(JSON.parse(s)), s).toThrow()
    for (const s of file.streamLogs.params) expect(parseStreamLogsParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamLogs.results) expect(parseStreamLogsResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamLogs.invalid.params) expect(() => parseStreamLogsParams(JSON.parse(s)), s).toThrow()
    for (const s of file.streamLogs.invalid.results) expect(() => parseStreamLogsResult(JSON.parse(s)), s).toThrow()
    for (const s of file.streamPush.params) expect(parseStreamPushParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamPush.statusResults) expect(parseStreamPushStatusResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamPush.results) expect(parseStreamPushResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamPush.invalid.params) expect(() => parseStreamPushParams(JSON.parse(s)), s).toThrow()
    for (const s of file.streamPush.invalid.statusResults) expect(() => parseStreamPushStatusResult(JSON.parse(s)), s).toThrow()
    for (const s of file.streamPush.invalid.results) expect(() => parseStreamPushResult(JSON.parse(s)), s).toThrow()
    for (const s of file.streamCommands.params) expect(parseStreamCommandsParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamCommands.results) expect(parseStreamCommandsResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamCommands.setParams) expect(parseStreamCommandsSetParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamCommands.suggestResults) expect(parseStreamCommandsSuggestResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.streamCommands.invalid.params) expect(() => parseStreamCommandsParams(JSON.parse(s)), s).toThrow()
    for (const s of file.streamCommands.invalid.results) expect(() => parseStreamCommandsResult(JSON.parse(s)), s).toThrow()
    for (const s of file.streamCommands.invalid.setParams) expect(() => parseStreamCommandsSetParams(JSON.parse(s)), s).toThrow()
    for (const s of file.streamCommands.invalid.suggestResults) expect(() => parseStreamCommandsSuggestResult(JSON.parse(s)), s).toThrow()
    for (const s of file.branchesList.params) expect(parseBranchesListParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.branchesList.results) expect(parseBranchesListResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.branchesList.invalid.params) expect(() => parseBranchesListParams(JSON.parse(s)), s).toThrow()
    for (const s of file.branchesList.invalid.results) expect(() => parseBranchesListResult(JSON.parse(s)), s).toThrow()
    for (const s of file.tokensUsage.params) expect(parseTokensUsageParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.tokensUsage.results) expect(parseTokensUsageResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.tokensUsage.invalid.params) expect(() => parseTokensUsageParams(JSON.parse(s)), s).toThrow()
    for (const s of file.tokensUsage.invalid.results) expect(() => parseTokensUsageResult(JSON.parse(s)), s).toThrow()
    for (const s of file.taskNew.params) expect(parseTaskNewParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskNew.results) expect(parseTaskNewResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskNew.invalid.params) expect(() => parseTaskNewParams(JSON.parse(s)), s).toThrow()
    for (const s of file.taskNew.invalid.results) expect(() => parseTaskNewResult(JSON.parse(s)), s).toThrow()
    for (const s of file.taskClose.params) expect(parseTaskCloseParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskClose.results) expect(parseTaskCloseResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskClose.invalid.params) expect(() => parseTaskCloseParams(JSON.parse(s)), s).toThrow()
    for (const s of file.taskClose.invalid.results) expect(() => parseTaskCloseResult(JSON.parse(s)), s).toThrow()
    for (const s of file.taskLand.params) expect(parseTaskLandParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskLand.results) expect(parseTaskLandResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskLand.invalid.params) expect(() => parseTaskLandParams(JSON.parse(s)), s).toThrow()
    for (const s of file.taskLand.invalid.results) expect(() => parseTaskLandResult(JSON.parse(s)), s).toThrow()
    for (const s of file.taskDraftStart.params) expect(parseTaskDraftStartParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskDraftStart.invalid.params) expect(() => parseTaskDraftStartParams(JSON.parse(s)), s).toThrow()
    for (const s of file.taskWorktreeCancel.params) expect(parseTaskWorktreeCancelParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskWorktreeCancel.invalid.params) expect(() => parseTaskWorktreeCancelParams(JSON.parse(s)), s).toThrow()
    for (const s of file.tabClose.params) expect(parseTabCloseParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.tabClose.invalid.params) expect(() => parseTabCloseParams(JSON.parse(s)), s).toThrow()
    for (const s of file.pinSet.params) expect(parsePinSetParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.pinSet.invalid.params) expect(() => parsePinSetParams(JSON.parse(s)), s).toThrow()
    for (const s of file.folderUpdate.params) expect(parseFolderUpdateParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.folderUpdate.results) expect(parseFolderUpdateResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.folderUpdate.invalid.params) expect(() => parseFolderUpdateParams(JSON.parse(s)), s).toThrow()
    for (const s of file.folderUpdate.invalid.results) expect(() => parseFolderUpdateResult(JSON.parse(s)), s).toThrow()
    for (const s of file.taskTitles.params) expect(parseTaskTitlesParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskTitles.results) expect(parseTaskTitlesResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskTitles.renameParams) expect(parseTaskRenameParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskTitles.invalid.params) expect(() => parseTaskTitlesParams(JSON.parse(s)), s).toThrow()
    for (const s of file.taskTitles.invalid.results) expect(() => parseTaskTitlesResult(JSON.parse(s)), s).toThrow()
    for (const s of file.taskTitles.invalid.renameParams) expect(() => parseTaskRenameParams(JSON.parse(s)), s).toThrow()
    for (const s of file.taskTriage.params) expect(parseTaskTriageParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskTriage.invalid.params) expect(() => parseTaskTriageParams(JSON.parse(s)), s).toThrow()
    for (const s of file.queueUpdate.params) expect(parseQueueUpdateParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.queueUpdate.results) expect(parseQueueUpdateResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.queueUpdate.invalid.params) expect(() => parseQueueUpdateParams(JSON.parse(s)), s).toThrow()
    for (const s of file.queueUpdate.invalid.results) expect(() => parseQueueUpdateResult(JSON.parse(s)), s).toThrow()
    for (const s of file.queueRun.params) expect(parseQueueRunParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.queueRun.results) expect(parseQueueRunResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.queueRun.invalid.params) expect(() => parseQueueRunParams(JSON.parse(s)), s).toThrow()
    for (const s of file.queueRun.invalid.results) expect(() => parseQueueRunResult(JSON.parse(s)), s).toThrow()
    for (const s of file.scheduleUpdate.params) expect(parseScheduleUpdateParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.scheduleUpdate.results) expect(parseScheduleUpdateResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.scheduleUpdate.invalid.params) expect(() => parseScheduleUpdateParams(JSON.parse(s)), s).toThrow()
    for (const s of file.scheduleUpdate.invalid.results) expect(() => parseScheduleUpdateResult(JSON.parse(s)), s).toThrow()
    for (const s of file.scheduleRun.params) expect(parseScheduleRunParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.scheduleRun.results) expect(parseScheduleRunResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.scheduleRun.invalid.params) expect(() => parseScheduleRunParams(JSON.parse(s)), s).toThrow()
    for (const s of file.scheduleRun.invalid.results) expect(() => parseScheduleRunResult(JSON.parse(s)), s).toThrow()
    for (const s of file.settings.params) expect(parseChatSettingsParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.settings.invalid.params) expect(() => parseChatSettingsParams(JSON.parse(s)), s).toThrow()
    for (const s of file.image.params) expect(parseChatImageParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.image.results) expect(parseChatImageResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.image.invalid.params) expect(() => parseChatImageParams(JSON.parse(s)), s).toThrow()
    for (const s of file.image.invalid.results) expect(() => parseChatImageResult(JSON.parse(s)), s).toThrow()
    for (const s of file.commands.params) expect(parseChatCommandsParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.commands.results) expect(parseChatCommandsResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.commands.invalid.params) expect(() => parseChatCommandsParams(JSON.parse(s)), s).toThrow()
    for (const s of file.commands.invalid.results) expect(() => parseChatCommandsResult(JSON.parse(s)), s).toThrow()
    for (const s of file.btw.params) expect(parseChatBtwParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.btw.results) expect(parseChatBtwResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.btw.invalid.params) expect(() => parseChatBtwParams(JSON.parse(s)), s).toThrow()
    for (const s of file.btw.invalid.results) expect(() => parseChatBtwResult(JSON.parse(s)), s).toThrow()
    for (const s of file.bash.params) expect(parseChatBashParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.bash.invalid.params) expect(() => parseChatBashParams(JSON.parse(s)), s).toThrow()
    for (const s of file.fork.params) expect(parseChatForkParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.fork.results) expect(parseChatForkResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.fork.invalid.params) expect(() => parseChatForkParams(JSON.parse(s)), s).toThrow()
    for (const s of file.fork.invalid.results) expect(() => parseChatForkResult(JSON.parse(s)), s).toThrow()
    for (const s of file.search.params) expect(parseChatSearchParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.search.results) expect(parseChatSearchResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.search.invalid.params) expect(() => parseChatSearchParams(JSON.parse(s)), s).toThrow()
    for (const s of file.search.invalid.results) expect(() => parseChatSearchResult(JSON.parse(s)), s).toThrow()
    for (const s of file.queue.params) expect(parseChatQueueParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.queue.invalid.params) expect(() => parseChatQueueParams(JSON.parse(s)), s).toThrow()
    for (const s of file.taskStop.params) expect(parseChatTaskStopParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.taskStop.invalid.params) expect(() => parseChatTaskStopParams(JSON.parse(s)), s).toThrow()
    for (const s of file.permissions.params) expect(parseChatPermissionsParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.permissions.results) expect(parseChatPermissionsResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.permissions.updateParams) expect(parseChatPermissionsUpdateParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.permissions.invalid.params) expect(() => parseChatPermissionsParams(JSON.parse(s)), s).toThrow()
    for (const s of file.permissions.invalid.results) expect(() => parseChatPermissionsResult(JSON.parse(s)), s).toThrow()
    for (const s of file.permissions.invalid.updateParams) expect(() => parseChatPermissionsUpdateParams(JSON.parse(s)), s).toThrow()
    for (const s of file.plugins.params) expect(parseChatPluginsParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.plugins.results) expect(parseChatPluginsResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.plugins.changeParams) expect(parseChatPluginsChangeParams(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.plugins.changeResults) expect(parseChatPluginsChangeResult(JSON.parse(s.json)), s.json).toEqual(s.expected)
    for (const s of file.plugins.invalid.params) expect(() => parseChatPluginsParams(JSON.parse(s)), s).toThrow()
    for (const s of file.plugins.invalid.results) expect(() => parseChatPluginsResult(JSON.parse(s)), s).toThrow()
    for (const s of file.plugins.invalid.changeParams) expect(() => parseChatPluginsChangeParams(JSON.parse(s)), s).toThrow()
    for (const s of file.plugins.invalid.changeResults) expect(() => parseChatPluginsChangeResult(JSON.parse(s)), s).toThrow()
  })
})
