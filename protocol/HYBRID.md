# DevTool hybrid encryption and rollout

This extension updates the device authentication and session establishment in [SPEC.md](SPEC.md) and [SERVER.md](SERVER.md). It uses the platform implementations of X25519, Ed25519, ML-KEM-768, ML-DSA-65 and AES-256-GCM. The composition is specific to DevTool and needs independent cryptographic review before production rollout.

## Rollout

**Coordinate the cutover.** Stage the matching desktop, server installer and iOS release before switching the production relay. A relay-only update immediately blocks new pairings for legacy clients, even between two old devices. Existing pairs retain their resume path. During the cutover, pause new enrollment until the matching clients and installer are available. The separate artifact host can go live independently.

1. Retain the relay SQLite volume, existing device identities, phone Keychain and pairing files. Back them up before upgrading. Switch the relay and push gateway at the start of the coordinated release. The minimum runtime for the shared code is Node **24.7.0** with ML-KEM/ML-DSA enabled. Use a current patched release. The generated server installer selects Node 24.21.0. Self-hosters must update their own relay.
2. Publish the matching `site/install` and `site/server/bootstrap.mjs` together with the desktop release. Use `npm run build:installer` to refresh them. New desktop/server pairings require pairing protocol v2 on both ends. A v1 installer and v2 desktop cannot pair. Existing pairings retain their original device IDs and start directly with the link handshake.
3. Upgrade desktops and servers. Existing peers can communicate over classical Noise until both sides update. Check Settings → Servers for a legacy warning. The updated desktop can push the new server bundle over the old connection. On its next session the upgraded server must prove its hybrid identity.
4. Upgrade phones. New phone pairings require iOS 26+ and an upgraded host. Older OS versions can resume existing unpinned sessions. Check Settings → Mobile for legacy warnings. The phone must use a fresh notification key after migration. The host forgets the old registration on first hybrid resume.
5. For each device verify a reconnect after restarting both ends, including relay and direct paths where available. Confirm that notifications still arrive and that devices can transfer projects with secrets. A missing or changed pinned key must fail. Do not delete pins to make an older binary work. Recover the matching identity or remove the pairing and establish a new trusted pairing.

No calendar cutoff is imposed on unupgraded pairs. After migrating the fleet, remove legacy resume support in a subsequent protocol change. Restoring pre-migration databases or downgrading an endpoint or relay binary can lose pin enforcement. Keep all current state across updates.

## Wire format

All binary JSON values use canonical unpadded base64url. The long-term ML-DSA-65 seed is HKDF-SHA256 of the existing Ed25519 private seed with empty salt, UTF-8 info `devtool-ml-dsa-65-v1`, output length 32 bytes. Device IDs still derive from Ed25519. Protect that seed as both identities depend on it.

### Relay and push registration

The Ed25519 `sig` field remains unchanged. New clients additionally send `pqPub` (1952 bytes), `pqSig` (3309 bytes), and `pqBind` (64 bytes). The two signatures are ML-DSA-65 and Ed25519 respectively over the same byte sequence:

```
UTF8("devtool-hybrid-auth-v1\n" + pub + "\n" + pqPub + "\n") || legacySignatureInput
```

All three fields must be present together. A paired device's first successful hybrid authentication, a new authorization, or successful hybrid push registration persists SHA-256 of the canonical ASCII `pqPub` in the relay's `hybrid_pins` table. Unpaired, unregistered logins cannot grow this table. New relay pairings require both clients to authenticate with the extension. Older relays ignore these fields and enforce only Ed25519. Endpoints enforce their own session rules independently of relay authentication. A previous relay that discards unknown fields when forwarding a registration may need updating before a pinned gateway accepts it.

### End-to-end sessions

The existing Noise IK prologue, X25519 handshake, inner JSON schema and envelope types stay intact. The initiator includes `pq` (fresh ML-KEM-768 raw public key, 1184 bytes), `pqPub` and `pqSig` inside encrypted hello 1. The responder encapsulates once and sends `pq` (1088-byte KEM ciphertext), `pqPub` and `pqSig` inside encrypted hello 2. Each side includes `pqBody`, the base64url encoding of its exact UTF-8 JSON payload before adding these four extension fields. The receiver verifies that the decoded object equals all outer fields except `pq`, `pqPub`, `pqSig` and `pqBody`. This binds version ranges, features, pairing data and replies without relying on JSON serialization order. ML-DSA-65 signs the UTF-8 encoding of the following fields, joined by single LF bytes without a trailing LF.

```
devtool-hybrid-ik-v2
Noise prologue
initiator or responder
initiator static X25519 public key
responder static X25519 public key
initiator pq
sender pq
initiator ephemeral X25519 public key
sender ephemeral X25519 public key
initiator pqBody
sender pqBody
```

Both sides apply Noise `MixKey` to the concatenation of the 32-byte KEM secret and the 32-byte final Noise handshake hash immediately before `Split`. This retains the existing Noise chaining key and transport framing. Device pairing v2 exchanges authenticated keys without opening a transport. The following link handshake performs a new KEM exchange for the actual traffic keys. The desktop and server use the same peer pin across relay and direct connections. A retry of a consumed ticket must present the original device ID, X25519 key and ML-DSA key. Replacing a pinned identity requires unpairing first. Incomplete extensions, invalid signatures and mismatched pins fail closed. Only existing, unpinned pairings can omit the whole extension. No failed hybrid attempt retries using a legacy-only hello.

Project transfer also uses a separate hybrid sealed box for secrets when both hosts advertise support. See [SERVER.md §14](SERVER.md#14-project-move).

## Limits

Traffic keys protect application data after the handshake. The two hellos, including pairing metadata, are still encrypted under classical IK. Initial trust in a new signing key relies on the existing authenticated pairing or resume channel. The design does not protect initial enrollment against an attacker already able to break classical authentication. It does not upgrade third-party SSH, TLS, Apple services or OS keychain implementations. Relay operators can still observe metadata. ML-KEM and ML-DSA come from [Node crypto](https://nodejs.org/docs/latest-v24.x/api/crypto.html) and Apple CryptoKit. The hybrid construction is not an implementation of X-Wing or a standardized Noise pattern.
