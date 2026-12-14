import Foundation
import Testing
@testable import DevToolKit

struct HybridTests {
    @Test func legacyOnlyBeforeFirstUpgrade() async throws {
        guard #available(macOS 26, iOS 26, *) else { return }
        let rig = RelayConnectionTests.Rig()
        let desktop = await rig.desktop()
        desktop.pairings[rig.phone.deviceId] = rig.phone.x25519.pub
        for (index, legacy) in [true, false, true].enumerated() {
            desktop.legacy = legacy
            let client = rig.factory.connection(for: rig.record(for: desktop))
            let events = EventRecorder(client)
            await client.start()
            if index < 2 {
                try await events.waitFor(RelayConnectionTests.isInbox)
            } else {
                try await events.waitFor {
                    if case .state(.failed(let reason)) = $0 { return reason.contains("Hybrid handshake required") }
                    return false
                }
            }
            await client.stop()
        }
    }

    @Test func pairingRejectsLegacyHost() async throws {
        guard #available(macOS 26, iOS 26, *) else { return }
        let rig = RelayConnectionTests.Rig()
        let desktop = await rig.desktop()
        desktop.legacy = true
        desktop.offer()
        let client = rig.factory.pairingConnection(for: desktop.invite, deviceName: "Test")
        let events = EventRecorder(client)
        await client.start()
        try await events.waitFor {
            if case .state(.failed(let reason)) = $0 { return reason.contains("Hybrid handshake required") }
            return false
        }
        await client.stop()
    }

    @Test func alteredRejectionCannotRevokePairing() async throws {
        guard #available(macOS 26, iOS 26, *) else { return }
        let rig = RelayConnectionTests.Rig()
        let desktop = await rig.desktop()
        desktop.tamperResult = true
        desktop.offer()
        let client = rig.factory.pairingConnection(for: desktop.invite, deviceName: "Test")
        let events = EventRecorder(client)
        await client.start()
        try await events.waitFor {
            if case .state(.failed(let reason)) = $0 { return reason.contains("Hybrid handshake body mismatch") }
            return false
        }
        await client.stop()
    }

    @Test func pushRotatesExactlyOnceAndNeverDowngrades() throws {
        let keys = PushKeyStore(store: InMemorySecretStore())
        let old = try keys.keyOrCreate(for: "desk", desktopName: "Mac")
        let new = try keys.keyOrCreate(for: "desk", desktopName: "Mac", hybrid: true)
        #expect(old.key != new.key)
        #expect(old.keyId != new.keyId)
        #expect(try keys.keyOrCreate(for: "desk", desktopName: "Mac", hybrid: true) == new)
        #expect(throws: ProtocolError.self) { try keys.keyOrCreate(for: "desk", desktopName: "Mac") }
    }

    #if os(macOS)
    /// Swift CryptoKit ↔ the actual Node peer. Set DEVTOOL_NODE to the absolute path of Node 24.7+.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["DEVTOOL_NODE"] != nil))
    func nodeInterop() throws {
        guard #available(macOS 26, *) else { return }
        let identity = DeviceIdentity.generate()
        let server = try Primitives.x25519(fromPrivate: Data(repeating: 3, count: 32))
        let eph = Primitives.generateX25519()
        let hello = PhoneHello(app: "ios/test", kind: .resume, deviceName: "Test", ed: identity.ed25519.pub.base64URLEncodedString)
        let offer = try HybridOffer(hello: hello, identity: identity, responder: server.pub, ephemeral: eph.pub)
        var state = try HandshakeState.initiator(s: identity.x25519, rs: server.pub, e: eph)
        let msg = try state.writeMessage(offer.json.jsonData)
        let auth = try HybridAuth.signed(.object(["pub": .string(hello.ed)]), identity: identity, message: Data("test".utf8))
        let node = Process()
        node.executableURL = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["DEVTOOL_NODE"]))
        node.currentDirectoryURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../protocol/ts").standardizedFileURL
        node.arguments = ["--input-type=module", "-e", """
            import { HybridHandshake, verifyHybridAuth } from './hybrid.ts'
            import { x25519FromPrivate } from './keys.ts'
            const peer = new HybridHandshake(Buffer.from('devtool-mobile-v1'), x25519FromPrivate(Buffer.alloc(32, 3)), Buffer.alloc(32, 4))
            peer.readMessage(Buffer.from(process.argv[1], 'base64'))
            const auth = JSON.parse(process.argv[2])
            if (auth.pqPub !== peer.peerKey || !verifyHybridAuth(auth, Buffer.from('test'))) throw Error('hybrid auth')
            const reply = peer.writeMessage(Buffer.from('{}'))
            const frame = peer.split().encrypt(Buffer.from('test'))
            console.log(Buffer.from(reply).toString('base64'), Buffer.from(frame).toString('base64'))
            """, msg.base64EncodedString(), auth.jsonString]
        let pipe = Pipe()
        node.standardOutput = pipe
        try node.run()
        let output = pipe.fileHandleForReading.readDataToEndOfFile()
        node.waitUntilExit()
        try #require(node.terminationStatus == 0)
        let parts = String(decoding: output, as: UTF8.self).split(whereSeparator: { $0.isWhitespace })
        try #require(parts.count == 2)
        let reply = try #require(Data(base64Encoded: String(parts[0])))
        let payload = try state.readMessage(reply)
        let secret = try HybridOffer.finish(offer: offer, payload: payload, responderE: Data(reply.prefix(32)),
                                            pairing: true, accepting: true, store: InMemorySecretStore(), label: "test")
        var transport = try state.split(hybridSecret: secret)
        let frame = try #require(Data(base64Encoded: String(parts[1])))
        #expect(try transport.decrypt(frame) == Data("test".utf8))
    }
    #endif
}
