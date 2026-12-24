import CryptoKit
import Foundation

/// A one-way migration pin scoped to the phone and host device identities.
/// A failed keychain read must never be treated as an unpinned legacy host.
public enum HybridPin {
    static func label(phone: String, host: String) -> String {
        "hybrid-v1.\(phone).\(host)"
    }

    public static func isUpgraded(phone: String, host: String, store: any SecretStore = KeychainStore()) throws -> Bool {
        try store.data(for: label(phone: phone, host: host)) != nil
    }
}

enum HybridAuth {
    @available(iOS 26, macOS 26, *)
    static func key(_ identity: DeviceIdentity) throws -> MLDSA65.PrivateKey {
        let seed = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: identity.ed25519.priv),
            salt: Data(), info: Data("devtool-ml-dsa-65-v1".utf8), outputByteCount: 32
        )
        return try MLDSA65.PrivateKey(seedRepresentation: seed.withUnsafeBytes { Data($0) }, publicKey: nil)
    }

    /// Keep the Ed25519 signature valid for old relays and push gateways.
    static func signed(_ json: JSONValue, identity: DeviceIdentity, message: Data) throws -> JSONValue {
        guard #available(iOS 26, macOS 26, *) else { return json }
        var fields = try Fields(json, "auth").o
        let key = try key(identity)
        let pub = identity.ed25519.pub.base64URLEncodedString
        let pqPub = key.publicKey.rawRepresentation.base64URLEncodedString
        let prefix = Data("devtool-hybrid-auth-v1\n\(pub)\n\(pqPub)\n".utf8)
        fields["pqPub"] = .string(pqPub)
        fields["pqSig"] = .string(try key.signature(for: prefix + message).base64URLEncodedString)
        let binding = try Primitives.ed25519Sign(seed: identity.ed25519.priv, message: prefix + message)
        fields["pqBind"] = .string(binding.base64URLEncodedString)
        return .object(fields)
    }
}

/// One fresh KEM key for one IK message pair. Persist only the peer's signing-key digest.
struct HybridOffer: Sendable {
    private let privateKey: Data
    private let pq: String
    private let body: String
    private let initiator: Data
    private let responder: Data
    private let ephemeral: Data
    let json: JSONValue

    static func transcript(initiator: Data, responder: Data, initiatorPQ: String, pq: String,
                           initiatorE: Data, senderE: Data, initiatorBody: String, senderBody: String,
                           replying: Bool) -> Data {
        let lines = [
            "devtool-hybrid-ik-v2", String(decoding: Noise.devtoolPrologue, as: UTF8.self),
            replying ? "responder" : "initiator", initiator.base64URLEncodedString,
            responder.base64URLEncodedString, initiatorPQ, pq, initiatorE.base64URLEncodedString,
            senderE.base64URLEncodedString, initiatorBody, senderBody
        ]
        return Data(lines.joined(separator: "\n").utf8)
    }

    @available(iOS 26, macOS 26, *)
    init(hello: PhoneHello, identity: DeviceIdentity, responder: Data, ephemeral: Data) throws {
        let kem = try MLKEM768.PrivateKey()
        privateKey = kem.integrityCheckedRepresentation
        pq = kem.publicKey.rawRepresentation.base64URLEncodedString
        initiator = identity.x25519.pub
        self.responder = responder
        self.ephemeral = ephemeral
        body = hello.json.jsonData.base64URLEncodedString
        let signed = Self.transcript(initiator: initiator, responder: responder, initiatorPQ: pq, pq: pq,
                                     initiatorE: ephemeral, senderE: ephemeral, initiatorBody: body,
                                     senderBody: body, replying: false)
        let key = try HybridAuth.key(identity)
        var fields = try Fields(hello.json, "hello").o
        fields["pq"] = .string(pq)
        fields["pqBody"] = .string(body)
        fields["pqPub"] = .string(key.publicKey.rawRepresentation.base64URLEncodedString)
        fields["pqSig"] = .string(try key.signature(for: signed).base64URLEncodedString)
        json = .object(fields)
    }

    /// Keep a byte-exact signed copy of the pre-extension hello, including its
    /// result, versions and features. Object member order does not affect equality.
    private static let extensionKeys = ["pq", "pqPub", "pqSig", "pqBody"]

    static func checkedBody(_ fields: Fields) throws -> String {
        let body = try fields.str("pqBody")
        var outer = fields.o
        for key in extensionKeys { outer[key] = nil }
        guard let bytes = Base64URL.decode(body), try JSONValue.parse(bytes) == .object(outer) else {
            throw ProtocolError("Hybrid handshake body mismatch")
        }
        return body
    }

    /// Only a resume with no recorded upgrade may accept an absent extension.
    static func finish(offer: HybridOffer?, payload: Data, responderE: Data, pairing: Bool,
                       accepting: Bool, store: any SecretStore, label: String) throws -> Data? {
        let pin = try store.data(for: label)
        let fields = try Fields(JSONValue.parse(payload), "hello")
        if !extensionKeys.contains(where: fields.has) {
            guard !pairing, pin == nil else { throw ProtocolError("Hybrid handshake required. Update the host.") }
            return nil
        }
        guard #available(iOS 26, macOS 26, *), let offer,
              let ciphertext = Base64URL.decode(try fields.str("pq")), ciphertext.count == 1088,
              let pub = Base64URL.decode(try fields.str("pqPub")), pub.count == 1952,
              let signature = Base64URL.decode(try fields.str("pqSig")), signature.count == 3309
        else { throw ProtocolError("Invalid hybrid handshake") }
        let digest = Primitives.sha256(pub)
        guard pin == nil || pin == digest else { throw ProtocolError("The host's hybrid key changed") }
        let signed = transcript(initiator: offer.initiator, responder: offer.responder, initiatorPQ: offer.pq,
                                pq: ciphertext.base64URLEncodedString, initiatorE: offer.ephemeral,
                                senderE: responderE, initiatorBody: offer.body, senderBody: try checkedBody(fields),
                                replying: true)
        let key = try MLDSA65.PublicKey(rawRepresentation: pub)
        guard key.isValidSignature(signature, for: signed) else { throw ProtocolError("Invalid hybrid signature") }
        guard accepting else { return nil }
        let kem = try MLKEM768.PrivateKey(integrityCheckedRepresentation: offer.privateKey)
        let secret = try kem.decapsulate(ciphertext)
        if pin == nil { try store.set(digest, for: label) }
        return secret.withUnsafeBytes { Data($0) }
    }
}
