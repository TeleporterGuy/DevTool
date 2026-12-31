# DevTool mobile protocol, v3 (normative)

See [hybrid encryption and rollout](HYBRID.md) for the current handshake extensions, key pins and migration rules.

This is the normative wire spec for the DevTool mobile client: identities, the pairing URI, the relay protocol, the encrypted phone ↔ desktop channel, and the test vectors. `protocol/ts`, `relay/`, the desktop (`src/main/mobile/`) and the iOS `DevToolKit` implement exactly what it says. If an implementation has to deviate, change this file in the same change. [PROTOCOL.md](PROTOCOL.md) is the short map.

Section numbers (§1–§11) are the ones code comments cite. §6 (chat) was added in M2 and §7 (push) in M3. Nothing had shipped yet, so both are part of protocol v1 with no version bump or feature flag. Version 2 (§9) moved the channel to the desktop's Project › Stream › Task model in one hard cutover; the relay protocol (§3), Noise (§4.2) and push (§7) did not change. Version 3 (§11) adds task worktrees and still accepts version 2 peers. §3.8–§3.11 (the `server` role, binary frames, per-role budgets and flow control) came with DevTool servers. They are additive and opt-in, so phones and older desktops see the same bytes as before.

## 1. Identities and encodings

- Every device has **two long-term keypairs**: X25519 (Noise static) and Ed25519 (relay auth). Raw 32-byte public keys.
- **Device ID** = lowercase hex of the first 16 bytes of `SHA-256(ed25519Pub)` (32 hex chars). Desktop IDs and phone IDs use the same formula.
- Binary in JSON is **base64url without padding** ("b64u") everywhere.
- Desktop identity is per config dir: `<configDir>/mobile/identity.json` holds `{ x25519Priv, ed25519Priv }` (b64u) encrypted with Electron `safeStorage` (`{ enc: "safeStorage", data: <b64 of encryptString(json)> }`). If `safeStorage.isEncryptionAvailable()` is false, write `{ enc: "none", ... }` with file mode 0600 and log a warning.

## 2. Pairing URI (QR payload)

```
devtool://pair?d=<b64u(JSON)>
JSON = {
  "v": 1,
  "relay": "wss://relay.devtool.awantech.sk",   // desktop's configured relay base URL
  "id": "<desktopId>",
  "x": "<b64u desktop x25519 pub>",
  "e": "<b64u desktop ed25519 pub>",
  "s": "<b64u 32-byte one-time secret>",
  "n": "<desktop display name, e.g. hostname>",
  "exp": <unix seconds>                            // now + 300
}
```

Two values derive from the secret `s`, using HKDF-SHA256 with an empty salt and 32-byte output:
- `relayToken = HKDF(s, info="devtool-relay-token-v1")`. Sent to the relay, which only ever sees `SHA-256(relayToken)` in the offer.
- `pairProof  = HKDF(s, info="devtool-pair-proof-v1")`. Sent only inside the Noise handshake payload. The relay can't compute it.

The secret is single-use and expires at `exp`. When a new QR is shown, the previous offer is invalidated.

Decoders reject a URI whose `v` isn't 1, whose `relay` isn't a `ws://` or `wss://` URL, whose `x`/`e`/`s` aren't 32 bytes, or whose `id` isn't `deviceId(e)`. A tampered QR could otherwise pair the phone with keys the relay routes to a different desktop. Expiry is a separate check, so the UI can say "expired" rather than "invalid". Unknown JSON fields are ignored. b64u decoding is strict everywhere: no padding, no characters outside the alphabet, and no non-canonical trailing bits.

## 3. Relay protocol v1

WebSocket at `<relay>/v1`. Text frames, one JSON object each, with discriminator `t`. After `ready`, frames can also travel as binary WebSocket messages (§3.9). The relay treats everything inside a frame's data as opaque.

There are three roles. A **phone** is the iOS app. A **desktop** is DevTool. A **server** is a headless DevTool host on another machine: toward phones it behaves exactly like a desktop, and desktops pair with it too. Desktops and servers are **hosts**. §3.8 has the pairing rules, and §3.8–§3.11 were added with servers. They are additive: still `/v1`, and phones see no difference.

### 3.1 Auth
1. Relay → `{ "t":"challenge", "nonce":"<b64u 32>" }` immediately on open.
2. Client → `{ "t":"hello", "role":"desktop"|"phone"|"server", "pub":"<b64u ed25519 pub>", "sig":"<b64u>", "pair"?: { "to":"<hostId>", "token":"<b64u relayToken>" }, "binary"?: true }`
   - `sig = Ed25519.sign(utf8("devtool-relay-v1\n" + role + "\n" + nonce))`, where `nonce` is the b64u string exactly as received.
   - `pair` makes the client pending under `to`'s live offer (§3.8). A phone sends it while it isn't yet authorized for that host. A server sends it when it installs against a desktop's offer.
   - `binary: true` asks for frames as binary messages (§3.9).
3. Relay → `{ "t":"ready", "id":"<deviceId>", "binary"?: true }`, or `{ "t":"error", "code":"auth", ... }` and close (code 4401).
   - `binary: true` is present only when the hello asked for it, so a phone's or older desktop's `ready` is unchanged.
   - A hello whose `role` this relay doesn't know gets `{ "t":"error", "code":"unsupported" }` and close 4401 (§3.11).
   - Hello must arrive within 10 s, or the relay closes with 4408.

### 3.2 Host → relay (desktops and servers)
- `{ "t":"offer", "tokenHash":"<b64u SHA-256(relayToken)>", "exp":<unix s> }`: replaces any previous offer from this host. Held in memory only.
- `{ "t":"authorize", "peer":"<deviceId>", "pub":"<b64u its ed25519 pub>" }`: persists the pair (this host as owner, `peer`). Only valid for a device that is pending under this host's offer, or that this host already authorized. Desktops from before servers send `"phone"` instead of `"peer"`. The relay accepts either one, but not both.
- `{ "t":"revoke", "peer":"<deviceId>" }` (or `"phone"`): deletes the pair with that device, whichever side owns it, and cancels a pending pair in either direction. If the other device is connected, the relay sends it `{ "t":"peer", "id":<revoker's id>, "state":"revoked" }` and stops routing between them.
- `push` (§7.2).

### 3.3 Client → relay
- `{ "t":"watch", "desktops":["<hostId>", ...] }`, from phones and desktops: subscribe to the presence of hosts. A phone watches desktops and servers, and a desktop watches servers. IDs the sender has no authorized pair with, and IDs that aren't its host (§3.8), are ignored. The relay replies with one `peer` message per ID it kept. The field is called `desktops` because it predates servers.
- `{ "t":"pair", "to":"<hostId>", "token":"<b64u relayToken>" }`, any role, after `ready`: the same as hello `pair`, for a device that is already connected. A desktop uses it to pair with a server's offer (§3.8, code flow). There is no reply on success. Failures are the hello `pair` errors (§3.7).

### 3.4 Both directions
- `{ "t":"frame", "to":"<id>", "data":"<b64u>" }` → the recipient gets `{ "t":"frame", "from":"<id>", "data":"<b64u>" }` (or a binary frame, §3.9). Frames are allowed only between two devices with an authorized pair (in either direction), or with a pending one: the peer presented a token matching the owner's live offer (§3.8). A pending peer that isn't authorized within the offer's lifetime is no longer routed (§3.7). The relay consumes the offer (deletes it) when the first peer attaches, so each offer works once.
- If the recipient is offline, the relay replies to the sender `{ "t":"error", "code":"offline", "to":"<id>" }` and drops the frame. **Nothing is queued.**
- Presence: `{ "t":"peer", "id":"<id>", "state":"online"|"offline"|"revoked", "lastSeen"?:<unix ms> }`. A host receives it for the devices it hosts (§3.8), authorized or pending, without asking: desktops for their phones, servers for their phones and desktops. Phones and desktops receive it for the hosts they `watch`.
- `{ "t":"ping" }` / `{ "t":"pong" }` keepalive. Clients ping every 25 s, and the relay closes sockets silent for 60 s.
- Errors: `{ "t":"error", "code":"auth"|"offline"|"forbidden"|"rate"|"bad-request"|"unsupported", "message"?:string, "to"?:string }`.
- Forward compatibility: clients treat an error `code` they don't know as a generic error (it is still routed by `to`), and ignore a `peer` message whose `state` they don't know. The relay sends only the values listed here.

### 3.5 Limits
| | phones (and any socket before its hello) | desktops and servers |
|---|---|---|
| Message size | 256 KiB, text or binary (close 1009) | same |
| Messages | 50/s, burst 200. Over it: `error rate`, then close 4429 on a repeat (§3.7) | 1000/s, burst 4000 |
| Payload bytes | no separate limit | 8 MiB/s, burst 32 MiB |
| Over budget | refused | throttled: the relay stops reading the socket until it is back in budget (§3.10). No `rate`, no 4429 |
| Send queue cap | 8 MiB, then disconnected | 32 MiB, then disconnected |
| Pushes (§7.2) | not allowed | 50/s, burst 200, then `pushed rate` |

- Backpressure (§3.10): senders to a receiver whose send queue is over 4 MiB are paused until it is back at 1 MiB. A receiver that doesn't get back to 1 MiB within 15 s is disconnected.
- Per IP: 20 new connections/min and 64 open connections at once (HTTP 429 at the upgrade beyond either). All connections from one IP, any role, share 16 MiB/s of payload bytes (burst 64 MiB), throttled like a host's.
- Per device: at most 16 pending pairs at once (`forbidden` "too many pending pairs") and 256 authorized pairs (`forbidden` "too many pairs" on `authorize`). Per IP, at most 60 new pairs an hour (`rate` on `authorize`). Repeating `authorize` for a stored pair costs nothing.
- A `watch` from a desktop costs one message token per ID it names.
- Relay-wide, the send queues together may hold 512 MiB (the relay's own default, `RELAY_MAX_QUEUED_BYTES`). Past that the relay drops the connections with the largest queues first.
- A second connection with the same device ID replaces the first (the old one is closed with 4409).
- The numbers are constants in `protocol/ts/relay-messages.ts`: `RELAY_MAX_FRAME_BYTES`, `RELAY_RATE_PER_SECOND`/`_BURST` (phones), `RELAY_HOST_RATE_PER_SECOND`/`_BURST`, `RELAY_HOST_BYTES_PER_SECOND`/`_BURST`, `RELAY_IP_BYTES_PER_SECOND`/`_BURST`, `RELAY_PUSH_RATE_PER_SECOND`/`_BURST`, `RELAY_BUFFER_HIGH_WATER_BYTES`/`LOW_WATER_BYTES`, `RELAY_STALL_TIMEOUT_MS`, `RELAY_PHONE_BUFFER_CAP_BYTES`, `RELAY_HOST_BUFFER_CAP_BYTES`, `RELAY_CONNECTIONS_PER_IP_PER_MINUTE`, `RELAY_MAX_CONNECTIONS_PER_IP`, `RELAY_MAX_PENDING_PER_DEVICE`, `RELAY_MAX_PAIRS_PER_DEVICE`, `RELAY_NEW_PAIRS_PER_IP_PER_HOUR`. These are defaults: an operator may change some of them (relay/README.md, Environment), so clients must not depend on exact values.

### 3.6 Persistence
`node:sqlite` at `$RELAY_DATA/relay.db`. The pairs table is `pairs(owner_id, owner_role, owner_pub, peer_id, kind, peer_pub, created_at, PRIMARY KEY(owner_id, peer_id))`, indexed on `peer_id`, with `PRAGMA user_version = 2`. The owner made the offer and sent `authorize`, and `kind` is the peer's role. Two devices have at most one row, in one direction. `lastSeen` is kept in memory. A push gateway also keeps `push_devices` (§7.1).

A database from before servers has `pairs(desktop_id, phone_id, phone_pub, desktop_pub, created_at)`. The relay migrates it when it opens the file, in one transaction: each row becomes owner = `desktop_id` (role `desktop`), peer = `phone_id`, kind `phone`. The migration is one way. A relay from before servers can't open the migrated file, so back up `relay.db` before upgrading if you may roll back.

### 3.7 Details settled by the relay implementation
The rules above left these open. `relay/` implements them, and clients may rely on them.
- **Pair token that doesn't match.** If the token is wrong, the offer is already consumed or expired, or the host has no offer, a hello `pair` still gets `ready`. Right after it comes `{ "t":"error", "code":"forbidden", "to":<hostId> }`, and the device isn't pending. The `pair` message gets the same error. So does pairing with oneself, or two roles that may not pair (§3.8), and in that last case the offer is not used up. A device already paired with `to` (in either direction) has its `pair` ignored.
- **Pending lifetime.** Pending status belongs to the (owner, peer) pair and lasts until the offer's `exp`. The relay clamps `exp` to at most 15 minutes ahead. An `exp` already in the past means there is no offer. Pending status survives a reconnect of either side within the window, and the peer doesn't send the token again. `authorize` works for a pending peer even while it is briefly disconnected.
- **Lapse.** When the window ends without `authorize`, a connected peer gets `{ "t":"error", "code":"forbidden", "to":<ownerId>, "message":"pairing window expired" }`. If the owner is connected too, the host of the two gets `peer offline` for the other. The relay then closes a phone with **4403**, unless it is authorized or pending with another host, in which case its socket stays open for those. Desktops and servers stay connected.
- **Offers** are dropped when the host's connection closes or is replaced.
- **`authorize`** returns `bad-request` if `pub` doesn't hash to `peer`. It returns `forbidden` if the peer is neither pending under this host's offer nor authorized by this host, or if `pub` differs from the key the peer authenticated with (or the stored one). Success has no reply, and repeating it is harmless. **`revoke`** is idempotent, and it also cancels a pending pair. The other device gets `peer revoked` only if something was actually removed.
- **`watch`** replaces the previous watch set and carries at most 256 IDs (`bad-request` otherwise). For an offline host the reply is `offline`, with `lastSeen` when the relay knows it.
- **Host roster.** Right after `ready`, a host gets `peer online` for each device it hosts (authorized or pending) that is connected, and `peer offline` with `lastSeen` for each one whose `lastSeen` the relay knows. A device that becomes pending through the `pair` message, while both sides are connected, is announced to the host with `peer online` at once.
- **Replacement.** A connection replaced by the same device ID (4409) doesn't announce `offline`. The new connection announces `online` again.
- **Close codes.** Idle timeout and relay shutdown close with **1001**. The others are 1009, 4401, 4403, 4408, 4409 and 4429. `RelayCloseCode` in `protocol/ts` (and `RelayProtocol.CloseCode` in Swift) lists all of them, 1001 as `GoingAway` and 4403 as `PairingExpired`. A receiver the relay drops for not reading (its send queue cap, the stall timeout, or the relay-wide ceiling, §3.10) gets no close frame, because it would sit behind the data the receiver isn't reading. The client sees the connection end (1006).
- **Rate.** Every client message costs a token, including `hello` and `ping`. For a phone, the first message over the limit is dropped and answered with `error rate`. Another over-limit message within 10 s of it gets `error rate` again and the relay closes with 4429. Desktops and servers are throttled instead (§3.10). The per-IP limit counts refused attempts too. It answers HTTP 429 during the upgrade. With `RELAY_TRUST_PROXY=1` the client IP is the **last** `X-Forwarded-For` entry.
- **Errors.** The relay checks `forbidden` before `offline`, so an unpaired device can't probe presence. A frame addressed to oneself is `forbidden`. Before auth, anything except a valid `hello` (including binary or malformed JSON) gets `error auth` and 4401, except a hello with an unknown role, which gets `error unsupported` and 4401. After auth, malformed messages get `bad-request`, a message type the relay doesn't know gets `unsupported`, and the socket stays open in both cases. A binary message is a frame (§3.9); one too short to be a frame gets `bad-request`. Role violations get `forbidden`: a phone sending `offer`, `authorize`, `revoke` or `push`, or a server sending `watch`.
- **HTTP.** `GET /healthz` returns 200 `ok`. A plain GET on `/v1` returns 426. `/v1/push/register` and `/v1/push/send` (§7) answer 503 `{"error":"unavailable"}` on a relay that isn't a gateway. On the gateway they take `POST` only (405 otherwise) with a JSON body of at most 16 KiB (413 beyond, 400 `bad-request` if it isn't JSON). `/v1/push/send` answers 200 `{"result":"bad-request"}` when `cap` or `data` isn't a string. Every other path returns 404 (including upgrades). Request headers, the upgrade's included, must arrive within 10 s.

### 3.8 Roles and pairs
- **Allowed pairs.** Phone↔desktop, phone↔server and desktop↔server. Two devices with the same role never pair. Phones never offer, so a phone is always the peer.
- **Owner and peer.** The host that made the offer is the owner. The device that presented the token is the peer, and is pending until the owner sends `authorize`. Both sides may `revoke`.
- **Who hosts whom.** Of the two roles, the higher one in `phone < desktop < server` is the host. The host gets the other side's presence by itself (roster and `peer` messages). The other side `watch`es the host. This doesn't depend on who owns the pair.
- **Desktop↔server, token flow.** The desktop sends `offer`. The server connects with `hello { role: "server", pair: { to: <desktopId>, token } }` and is pending. Right after `ready` it gets `peer online` for the desktop. The desktop sends `authorize { peer: <serverId>, pub }`.
- **Desktop↔server, code flow.** The server sends `offer`. A connected desktop sends `{ "t":"pair", "to":<serverId>, "token":... }` and is pending, and the server gets `peer online` for it. The server sends `authorize { peer: <desktopId>, pub }`.
- **Phone↔server.** It works exactly as phone↔desktop: the server offers and authorizes, and the phone pairs in its hello and watches the server. The server's message 2 says `app: "devtool-server/<version>"` (§4.3), which is how the phone knows. A server's phone QR and its desktop pairing codes share its one offer (§3.2).
- The relay only routes. Proof of the pairing secret and the end-to-end handshake between the two devices belong to the channel above it (§2, §4 for phones).

### 3.9 Binary frames
- After `ready`, any client may send a binary WebSocket message `[16 bytes][envelope]`. The 16 bytes are the destination's device ID as raw bytes (the ID is their lowercase hex). The envelope is what `frame.data` would carry (§4.1), at least 1 byte. Routing, checks and errors are those of `frame`. Errors stay JSON `error` messages, with `to` set to the destination.
- The relay delivers each frame in the format its receiver chose in hello. With `binary: true`, the receiver gets a binary message `[16 bytes of the source's ID][envelope]`. Without it (phones, older desktops), the receiver gets `{ "t":"frame", "from", "data" }` as before. The relay converts in both directions.
- The 256 KiB cap applies to what a client sends. A binary frame converted to JSON grows to about 4/3 of its size, plus the JSON around it, and receivers must accept that. Phones only ever get envelopes of at most 65536 bytes (§4.2).
- `encodeRelayBinaryFrame` and `decodeRelayBinaryFrame` in `protocol/ts` implement the format.

### 3.10 Flow control
- **Host budgets.** When a desktop's or server's message or byte budget (§3.5) runs out, the relay finishes the message in hand. It then stops reading that socket until both budgets are back. The client sees only TCP backpressure, and nothing is dropped or answered `rate`.
- **IP budget.** Every connection from one IP, phones included, spends from a shared byte budget (§3.5) and is throttled the same way when it runs out.
- **Backpressure.** After the relay queues a frame for a receiver, if the receiver's send queue (bytes the relay wrote that the OS hasn't taken) is over 4 MiB, the relay stops reading the sender's socket. When the queue is back at 1 MiB, every sender held back by that receiver is read again. Nothing is dropped. The queue can pass 4 MiB by at most one message per sender.
- **Stalls.** Once a connection's send queue is over 4 MiB, for whatever reason, the connection has 15 s to drain it to 1 MiB. If it doesn't, the relay drops it: a receiver that keeps writing (pings, say) but never reads can't hold memory or its senders for longer than that. Its senders are read again, and their next frames to it get `offline`. A receiver must therefore read at least 3 MiB in 15 s whenever it is that far behind.
- **Caps.** A receiver whose queue still passes 32 MiB (desktops, servers) or 8 MiB (phones) is disconnected at once. So are the largest queues when all queues together pass the relay-wide ceiling (§3.5). The held-back senders are read again.
- **Head-of-line blocking.** Pausing a sender stops everything it sends, including frames to other peers and its pings, so its pongs arrive late. This is accepted in v1. The stall timeout bounds it at 15 s per receiver. A link that keeps at most about 1 MiB in flight never reaches the high-water mark in normal operation, unless several senders write to one slow receiver at once.
- The relay doesn't apply its idle timeout to a socket it isn't reading. A client may get its pongs late while it is held back. It should only give up on the relay when nothing at all has arrived for the idle timeout.
- **Roles are claimed, not proven.** Any key may say `desktop` or `server` and get the host budgets. It can still only reach devices it is paired with, so the most it can do is move its own data through the relay, within its connection, IP and pair budgets. An operator who needs less can lower the host and IP byte budgets (relay/README.md).

### 3.11 Relays from before servers
A client from this version can tell an old relay apart:
- **Desktops** send `binary: true` in hello. An old relay ignores the field, so its `ready` has no `binary`. A desktop that gets `ready` without `binary: true` treats the relay as too old for servers ("This relay is too old for servers"). It sends no `pair`, `watch` or binary frames there, and keeps its phones working.
- **Servers.** An old relay can't parse role `server`. It answers `{ "t":"error", "code":"auth", "message":"malformed hello" }` and closes with 4401. A server's hello is always signed correctly, so for a server `auth` ("malformed hello") means the relay is too old. The server keeps retrying with backoff.
- On an old relay, `pair`, `authorize { peer }` and `revoke { peer }` get `bad-request`. A desktop's `watch` gets `forbidden`, and binary messages get `bad-request` ("text frames only").
- From this version on, an unknown message type gets `unsupported`, and so does a hello with an unknown role (then 4401). A newer client that gets `unsupported` knows the relay is older than it is.

## 4. Channel between phone and desktop

### 4.1 Frame envelope
`frame.data` bytes = `[kind:u8] || body`.
- `0x01` = Noise handshake message 1 (phone → desktop)
- `0x02` = Noise handshake message 2 (desktop → phone)
- `0x03` = Noise transport message (either direction)
- `0x04` = reset (either direction, empty body): "I have no session, handshake again"

### 4.2 Noise
`Noise_IK_25519_AESGCM_SHA256` exactly per the Noise spec rev 34. The phone is the initiator (it knows the desktop static key from the QR code).
- Prologue: `utf8("devtool-mobile-v1")`.
- The cipher is AES-256-GCM with a 16-byte tag. Its nonce is 4 zero bytes followed by the 64-bit **big-endian** counter (the Noise AESGCM rule, which differs from ChaChaPoly's little-endian one).
- Why not ChaChaPoly: Electron's main process uses BoringSSL, and its Node `crypto` (and WebCrypto) has no `chacha20-poly1305`. We checked on Electron 43 / Node 24.20. AES-256-GCM is available in Electron, Node and CryptoKit, so nothing is hand-rolled.
- After message 2, both sides `Split()`. The phone's send key is `k1`, and the desktop's send key is `k2`.
- A new handshake happens on every (re)connection of either side. If either side receives a transport frame it can't decrypt, or a frame with no session, it replies `0x04` and drops it. On receiving `0x04`, the phone starts a new handshake. Transport messages must not exceed 65535 bytes (the Noise limit). App messages larger than 60000 bytes are split into fragments (§6.1).

### 4.3 Handshake payloads (UTF-8 JSON)
Message 1 payload (phone):
```json
{ "v": 3, "min": 2, "app": "ios/0.2.0", "features": [],
  "kind": "pair" | "resume",
  "proof": "<b64u pairProof>",          // kind=pair only
  "deviceName": "Vladimir's iPhone",
  "ed": "<b64u phone ed25519 pub>" }
```
Message 2 payload (desktop):
```json
{ "v": 3, "min": 2, "app": "devtool/0.3.2", "features": [],
  "desktopName": "join3r-mbp",
  "result": "ok" | "pending" | "rejected" | "incompatible" | "unknown-device" }
```
- `app` names the host's app and version: `devtool/<version>` for a desktop, `devtool-server/<version>` for a DevTool server (§3.8). A phone treats a host whose `app` is `devtool-server` or starts with `devtool-server/` as a server, and any other value as a desktop; it may say so in its UI (a server glyph, "Server offline"). Nothing else in the channel differs, and a phone that ignores `app` works with both. `isServerApp` in `protocol/ts` implements the check. The `desktopName` field is the server's name for a server.

Desktop rules (a server follows them too):
- `resume`: the phone's Noise static key must match a stored pairing. If it doesn't, the desktop answers `unknown-device`.
- `pair`: the `proof` must equal (constant-time compare) the live offer's `pairProof`, and the offer must be unexpired. Then the desktop answers `pending` and asks the user to Accept.
  - On Accept, it stores the pairing, sends relay `authorize`, and sends the app message `pairing` with `status: "accepted"`.
  - On Reject, it sends `status: "rejected"`, and the relay disconnects the phone when the offer lapses.
- Version: `chosen = min(v_phone, v_desktop)`. If `chosen < max(min_phone, min_desktop)`, the answer is `incompatible`. N is 3, and both sides send `min: 2`: version 1 is refused, not translated (§9), and version 2 is still spoken (§11). The session speaks `chosen`: a desktop answers a version 2 phone the version 2 way where the two differ (§8.7). The side whose `v` is below the other's `min` is the one to update. The desktop says so in its Mobile settings ("Update DevTool on your iPhone" for a phone below its `min`), and the phone says "Update DevTool" (the desktop is older) or "Update the app".
  - The desktop reads only `{ v, min }` first and negotiates on that, so a phone whose payload has a future shape still gets a clean `incompatible`. Both sides must send `min <= v`, with `v >= 1`.
- The phone's `ed` must be the Ed25519 key the relay authenticated, i.e. `deviceId(ed) == frame.from`. If it isn't, the desktop answers `rejected`.
- `pair` with a wrong proof, or with no live unexpired offer, is answered `rejected`. A correct proof consumes the offer on the desktop too, so the next phone needs a new QR.
- A pending request outlives either side's socket until the consumed offer's `exp`, as the relay's pending status does (§3.7). While it lasts, the same phone (same Ed25519 and Noise static keys) handshaking `pair` again with the same proof is answered `pending` again. If the user accepted while the phone was away, that next `pair` handshake is answered `ok` once, and later ones use `resume`. When the window closes, the desktop drops the request.
- If message 1 can't be processed (decryption fails or it is truncated), the desktop drops it silently and doesn't reply `0x04`. A phone holding the wrong desktop key would otherwise loop.
- Only `ok` and `pending` establish a session. With any other result the desktop discards its handshake state after sending message 2.

### 4.4 App messages (inside transport, UTF-8 JSON, discriminator `t`)
- Phone → desktop `{ "t":"req", "id":<int>, "op":"inbox.get", "params"?: <op-specific JSON> }` (`params` is used by the §6.3 ops; `null` is absent) → desktop `{ "t":"res", "id":<int>, "ok":true, "result": Inbox }` or `{ "t":"res", "id", "ok":false, "error":{ "code", "message" } }`.
- Desktop → phone `{ "t":"evt", "e":"inbox", "seq":<int>, "inbox": Inbox }`: a full replacement, sent after any change and throttled to at most one per second. `seq` increases per session.
- Desktop → phone `{ "t":"evt", "e":"pairing", "status":"accepted"|"rejected"|"revoked" }`.
- Unknown `t`, `op` or `e` values are ignored (`req` gets `ok:false, code:"unsupported"`). Unknown fields are ignored everywhere.
- `error.code` values are `unsupported`, `bad-request`, `not-authorized` (a `req` from a phone whose pairing is still `pending`), `internal`, and from §6.3 `not-found` and `gone`. Receivers treat `code` as an open string and a missing `message` as `""`.
- A pending session (`result: "pending"` before Accept) gets no `inbox` events.
- A receiver treats an optional field set to `null` as absent. It keeps an unknown tab `type` as a string and shows an unknown `status` as `"idle"`, so a newer desktop doesn't break an older phone. Senders must still send only the values listed here.

`Inbox`:
```json
{
  "desktop": { "id": "…", "name": "join3r-mbp" },
  "generatedAt": 1790000000000,
  "projects": [{
    "id": "…", "name": "api-server", "emoji": "🚀", "remote": false,
    "streams": [
      { "id": "…", "name": "main", "main": true },
      { "id": "…", "name": "0.5.0", "branch": "0.5.0", "queueAutoRun": true, "queueTaskId": "…",
        "runCommand": "npm run dev",
        "run": { "status": "running" | "exited" | "stopped", "startedAt": 1790000000000,
                 "endedAt": 1790000000000, "exitCode": 1 } }
    ],
    "lastStreamId": "…",
    "queue": [{ "id": "…", "text": "Add rate limiting to the login route", "streamId": "…" }],
    "schedules": [{ "id": "…", "name": "SDK usage check", "prompt": "Check whether …", "streamId": "…",
                    "every": 1, "unit": "hour" | "day" | "week", "nextRunAt": 1790600000000, "paused": true,
                    "lastRun": { "at": 1790000000000, "outcome": "running" | "reported" | "quiet" | "failed" | "skipped",
                                 "taskId": "…", "note": "Issue still open" } }],
    "tasks": [{
      "id": "…", "name": "fix-auth",
      "streamId": "…", "streamName": "0.5.0",
      "status": "working" | "attention" | "exited" | "idle",
      "since": 1790000000000, "activity": "Running Bash",
      "lastInteractedAt": 1790000000000,
      "attentionAt": 1790000000000,
      "eventAt": 1790000000000, "unread": true,
      "snoozedUntil": 1790000000000, "snoozeUntilAttention": true,
      "branch": "0.5.0--fix-auth",
      "landing": { "state": "landing" | "conflict" | "blocked" | "fixing",
                   "intent": "close" | "land" | "update",
                   "files": ["src/auth.ts"], "fileCount": 1, "message": "…" },
      "diff": { "added": 128, "deleted": 14 },
      "scheduled": "SDK usage check",
      "finished": { "at": 1790000000000, "summary": "Login redirect fixed, tests pass" },
      "tabs": [{
        "id": "…", "type": "claude-chat", "title": "Claude",
        "status": "working" | "attention" | "exited" | "idle",
        "since": 1790000000000,
        "activity": "Running Bash", "topic": "Fix the login redirect"
      }]
    }]
  }],
  "pinned": [{ "projectId": "…" }, { "projectId": "…", "streamId": "…" }, { "projectId": "…", "streamId": "…", "taskId": "…" }],
  "folders": [{ "id": "…", "name": "Release", "taskIds": ["…"], "collapsed": true }],
  "limits": [{ "account": "me@example.com", "plan": "max",
               "fiveHour": { "used": 42, "resetsAt": 1793412000000 },
               "sevenDay": { "used": 61, "resetsAt": 1793700000000 },
               "models": [{ "name": "Fable", "used": 22, "resetsAt": 1793700000000 }] }],
  "codexLimits": [{ "account": "me@example.com", "plan": "plus",
                    "fiveHour": { "used": 12, "resetsAt": 1793412000000 },
                    "sevenDay": { "used": 30, "resetsAt": 1793700000000 } }],
  "moves": [{ "id": "…", "projectId": "…", "projectName": "web-dashboard", "from": "This Mac", "to": "Lab",
              "state": "sending", "percent": 45, "updatedAt": 1790000000000 }]
}
```
- Optional `lastUsedAt` is the latest project interaction in Unix milliseconds (opening a project or task, creating a task or working in it). Background agent events do not advance it. The phone combines it with local use for New Task, independently of sidebar order.
- `streams` lists the project's open streams in sidebar order, `main` first (`main: true`, exactly one, the project folder), empty ones included. `branch` is present only on a worktree stream: the branch its worktree is on. `taskWorktrees: true` is present only on `main`, when the project gives main's new tasks worktrees of their own (branched off whatever the project folder is on, landing back into it); a receiver that doesn't know it treats main as the shared project folder. `lastStreamId` is the stream the project was last used in, present only while that stream is open.
- `queue` is Project Home's prompt queue (§8.16), first to run first: prompts planned ahead, each to become a new Claude chat task in stream `streamId`, always one of the project's `streams` (a prompt whose stream was closed runs in `main`). `text` is the whole prompt. The field is absent when the queue is empty. On a stream, `queueAutoRun: true` is present while it starts its next queued prompt by itself, and `queueTaskId` names the task its queue started last while that task still holds the queue up (it hasn't finished or been closed); a receiver ignores a `queueTaskId` it can't find in `tasks`.
- `schedules` (a desktop that lists `schedules`, §8.25) are the project's scheduled jobs, in the order they were made: a `prompt` the desktop runs again every `every` `unit`s (`hour`, `day` or `week`) as a new Claude chat task in stream `streamId` (absent: `main`; a schedule whose stream was closed runs in `main`). Runs keep the first run's local time of day; runs missed while the desktop wasn't running become one run when it starts again. `nextRunAt` is the next run (Unix ms; stale while `paused: true`, and moved on when resumed). `lastRun` is the latest run: `outcome` is `running` until its agent's turn ends, then `reported` (the task stays open for the user) or `quiet` (its agent found nothing new and the task closed itself; `note` is its one line), or `failed` (`note` says why) or `skipped`. `taskId` names the run's task, which may be closed. A receiver drops a schedule whose `unit` it doesn't know, and a `lastRun` whose `outcome` it doesn't know. The field is absent when the project has none; only local projects that run Claude have schedules. On a task, `scheduled` is the name of the schedule the task is a run of.
- `finished` on a task: its agent says everything the user asked for is finished (the desktop's `mark_done` MCP tool). `at` is when (Unix ms), `summary` its optional one line, at most 200 characters. The desktop sends it only while it shows the mark itself: absent while the agent works or waits on the user, while a landing or an Autopilot run is on the task, and once the agent gets another prompt. It is a mark, not a state: the task is still open and groups as it would without it. A receiver shows a green check with "Finished" and the summary in place of the task's usual line ("Finished" rather than "Done", which closes a task).
- `runCommand` and `run` (§8.19) are a stream's app run. `runCommand` is the command line of the stream's first command (see `commands`); absent when it has none and always absent on a shell-command project. `run` is present once the stream's command has run since the desktop started: `status` is `running` until the process ends, then `exited` when it ended by itself or `stopped` when Stop or Restart ended it. `startedAt` and `endedAt` (present once it ended) are Unix ms. `exitCode` is present only with `exited` and may be negative (the process was killed). `taskId` (a desktop that lists `stream.run.task`) names the task whose own worktree the run is in; absent when it runs in the stream's folder. A `run` whose `status` the phone doesn't know is ignored (the stream shows no run), not an inbox error. A stream can have a `run` and no `runCommand` (the command was removed while it ran). `run` is the first command's run, or, with no commands left, the run left over.
- `commands` and `runs` (a desktop that lists `stream.run.commands`, §8.19) are a stream's named commands: `commands` lists every one, in order, as `{ id, name, command }` (the project's, each replaced by the stream's own of the same name, then the stream's others); absent when there are none. `runs` lists each command's run since the desktop started, in the order they first ran, as `run` plus `commandId`, `name` and `command` (as the run started); absent when none has run. A run in `runs` whose `status` the phone doesn't know is dropped. A run whose command was removed stays in `runs` until it is gone.
- `missingFolder: true` is present while the project's folder is gone from the desktop's disk (moved, renamed or deleted outside DevTool). The desktop rechecks about once a minute and whenever its projects change. New task in such a project fails on the desktop, so a phone flags the project and doesn't offer New task there; the user repoints the folder in the desktop's Project settings. SSH, server and shell-command projects never carry it.
- `moving: true` is present while the project is moving away from this host (§8.30): nothing new starts in it until the move ends.
- `moves` lists the project moves a desktop drives (§8.30). Absent when there are none.
- `tasks` lists every open task, stream by stream. A task is one agent session or one terminal task (its main tab is a terminal). `streamId` and `streamName` name the stream holding it (the phone's `Project · Stream` line); `streamId` is always one of the project's `streams`.
- A task's `status` is its one status: the strongest of its **status tabs** (its main tab, plus any agent tab) in the order `attention`, `working`, `exited`, else `idle`. An extra terminal's bell or exit lights only its own tab, never the task. `since` is when the task entered `status` (the oldest change among the status tabs in it), and `activity` the label of the first such tab that has one. The desktop Inbox and sidebar read the same status.
- Only agent/terminal tab types are included in `tabs`: `claude-chat`, `claude`, `codex`, `pi`, `terminal`. A tab's `status` is `TabActivityRegistry`'s value, with `null` mapped to `"idle"`.
- `activity` (on a task or a tab) is an optional short label derived from `AgentActivity`.
- `chat: true` (on a tab) marks a Codex or Pi chat. Its `type` is the terminal agent's (`codex` / `pi`), so a phone that doesn't know the flag shows it as that agent's terminal tab. A phone that knows it opens the tab in its chat view: it answers `chat.*` (§6.3) like a `claude-chat` tab.
- `topic` (on a tab) is an optional line saying what an agent tab's conversation is about: Claude's session title, else the first line of its last prompt. The phone heads the tab's row with it, above the tab type.
- The triage fields carry the desktop inbox's state for the task (§8.11). `eventAt` is the task's last event: a hook notification or stop, a terminal bell, a process exit. `unread: true` is present while the desktop counts the task unread. `snoozedUntil` is present while a timed snooze hasn't passed at `generatedAt`, and `snoozeUntilAttention: true` while the task is snoozed until it needs the user. A desktop sends at most one of the two snooze fields. A receiver treats `unread` and `snoozeUntilAttention` other than `true` as absent. (Older desktops also sent `settledAt` for a task put away with Done for now, which closing a task has replaced; a receiver ignores it.)
- `branch` and `landing` (version 3, §11) belong to a task with a worktree of its own, a new task in a worktree stream once its first tab needs a folder. `branch` is that worktree's branch (`<stream branch>--<task slug>`); it is absent for a task in `main`, in a stream without a worktree, or sharing its stream's worktree (tasks from before version 3). `landing` is present while the task lands into its stream or has stopped doing so:
  - `state` is `landing` (running), `conflict` (the rebase onto the stream stopped in the task's worktree), `blocked` (the stream's worktree refused the fast-forward: local changes in the files being landed) or `fixing` (the task's agent was asked to resolve the conflict, §8.15). A receiver keeps an unknown `state` as a string and offers no actions for it.
  - `intent` is what was asked for: `close` (absent means `close`; the task goes to Done once it lands), `land` (it lands and stays open) or `update` (rebase onto the stream only, from the desktop's Update from stream). A receiver drops an unknown `intent`.
  - `files` lists the conflicted files (`conflict`, `fixing`) or the stream's files in the way (`blocked`), at most the first 20, and `fileCount` is how many there are in all; both are present only when there are files. `message` is git's reason (`blocked`), at most 1000 characters. `untracked` (`blocked`, present when > 0) is how many of the files in the way are untracked in the stream's worktree: work never committed there, which `task.land`'s `set-aside` (§8.15) can move away.
  - A task whose landing is `conflict` or `blocked` is the user's turn on the desktop's Inbox, ahead of a working tab; `landing` and `fixing` are not.
- `diff` is the task's lines added and removed, as the desktop Inbox shows them: for a task with a worktree of its own, everything since it branched off its stream (its commits, uncommitted changes and untracked files); for any other task, what is not committed in its directory, so tasks sharing a folder carry the same numbers. The desktop recounts about every 15 seconds while a phone is connected. It is absent when nothing changed, before the first count, and for SSH, server and shell-command projects. A phone shows it as a green `+added` and a red `−deleted`.
- `worktree` on a task (a desktop that lists `"task.worktree"`, §8.37): its worktree is being made, or couldn't be. Absent once the task can start.
- Archived streams and tasks are never sent, nor is anything inside an archived stream. Ephemeral-but-spent projects (no open task left) and projects with `hideFromMobile: true` are excluded. Filtering happens before encryption.
- `projects` follows the desktop's `projectOrder`.
- `limits` is the Claude plan windows of every claude.ai login the desktop's Claude chats run on (this machine, its SSH boxes and its DevTool servers), one entry per login, sorted by `account` (the login's email). `plan` is the subscription as Claude Code names it (`max`, `pro`, `team`…). `fiveHour` and `sevenDay` have the chat meter's shape (§6.2): `used` in percent, `resetsAt` in Unix ms; each is absent until a chat on that login has read it. `models` lists the plan's per-model weekly windows (`name` as claude.ai labels the model, e.g. `Fable`, then the same `used`/`resetsAt`), in claude.ai's order; absent when the plan has none. A desktop reads them from its running chats, and now and then without one while Claude is on, so they are as of the last read; a window whose `resetsAt` has passed has reset, and a phone shows it as unused. The field is absent when no login is known (API-key and cloud-provider sessions have none). A chat's own `usage` (§6.2) keeps its windows too.
- `codexLimits` is the same for Codex: the ChatGPT plan windows of every ChatGPT login the desktop's Codex chats run on (this machine and its DevTool servers), in `limits`' shape. `account` is the ChatGPT login's email and `plan` the ChatGPT plan as Codex names it (`plus`, `pro`, `team`…). A plan may have only some of the windows (a weekly one only, say). A desktop also reads them now and then while no Codex chat is open. It is a separate field so that a phone that doesn't know it never mistakes a ChatGPT login for a claude.ai one; such a phone shows Claude's tiles only. The field is absent when no ChatGPT login is known.
- `agents` (a desktop that lists `"task.agent"`, §8.1) is the agents the phone's New task may start here (§8.4 `agent`), the desktop's default first (the one its prompt boxes last started), then the others it has turned on: `[{ agent, modes: [{ value, label }] }]`, `agent` being `claude`, `codex`, `pi`, `gemini` or `vibe` and `modes` the ones it can start in, in the desktop picker's order ([] for Pi). A desktop that lists `"task.model"` (§8.1) adds `models` to an agent whose models it knows: `[{ value, label, description? }]`, in the desktop picker's order and without a "Default" row, which the phone adds; and `defaultModel`, the label of the model the agent starts on when none is picked, where the desktop can tell. A phone skips an agent it doesn't know. Absent from a desktop that only starts Claude and knows no models.
- `pinned` is the desktop sidebar's Pinned list in its order: a project, a stream when `streamId` is set, or a task when `taskId` is set (its `streamId` is then the stream holding the task now). A pin whose project, stream or task isn't in `projects` (hidden, spent, archived, gone) is left out, and the field is absent when nothing is left. A phone ignores a pin it can't resolve. A pinned stream shows its tasks under it; its tasks are not pinned by themselves.
- `folders` (a desktop that lists `"folders"`, §8.35) is the Inbox's folders in their order, each with the ids of the tasks in it.

## 5. Test vectors (`protocol/vectors/`)
- `noise-ik.json`: fixed static and ephemeral keys for both sides, prologue, payloads, and the expected message 1 and message 2 bytes, then 3 transport messages each way with their expected ciphertexts. The TS implementation must *also* pass the official cacophony `Noise_IK_25519_AESGCM_SHA256` vectors, which ensures the generated vectors aren't just self-consistent.
- `derive.json`: secret → relayToken, pairProof, tokenHash. ed25519 pub → deviceId.
- `relay-auth.json`: ed25519 seed + nonce + role → sig (Ed25519 is deterministic).
- `pairing-uri.json`: object ↔ URI.
- `app-messages.json`: sample valid messages, including unknown extra fields that must be ignored.
- `fragments.json` and `chat-messages.json` (M2, §6.7).
- `project-tile.json`: project tiles and places (§10).
- The field layout of every file is in `protocol/vectors/README.md`. `protocol/vectors/official/noise-ik-25519-aesgcm-sha256.json` holds the IK entries from cacophony, snow and noise-c. The generated files are rewritten by `node protocol/ts/generate-vectors.ts`, and a test fails if they have drifted.

The Swift `DevToolKit` tests load these files directly from `../../protocol/vectors`.

## 6. Chat (M2)

On the phone, a Claude chat tab (`type: "claude-chat"`) opens as a live transcript: send a message, answer permission prompts, questions and plan approvals, stop a turn, and expand a tool row. `protocol/ts/fragments.ts` and `protocol/ts/chat-messages.ts` implement this section.

### 6.1 Fragmentation (transport plaintext)

M1 transport plaintext is always UTF-8 JSON, so its first byte is `{` (0x7B). M2 adds a fragment form:

```
0x7B …                                  complete JSON message (unchanged)
0x01 id:u32be i:u16be n:u16be chunk…    fragment i of n (0-based) of message `id`
```
- A sender splits any encoded JSON message over **60000** bytes into chunks of 60000 bytes (the last one shorter), in order. A message of exactly 60000 bytes goes whole. `n` ≥ 2, and `id` is a per-session counter in each direction, starting at 0 for the first split message and wrapping at 2³².
- Chunks are bytes: a chunk boundary may fall inside a UTF-8 character. The receiver concatenates the chunks in order `0…n-1`, then parses the result as JSON. Fragments of one message are sent consecutively, but a receiver must not depend on that beyond the limits below; it accepts chunks in any order and interleaved with other messages (complete or fragmented).
- Limits: a reassembled message is at most **4 MiB** (so `n` ≤ 70), a chunk is at most 60000 bytes, at most **4** messages can be partially received at once, and a message still missing chunks **30 s** after its first one arrived is dropped.
- Violations: `n` < 2 or > 70, `i` ≥ `n`, a chunk over 60000 bytes or a header with no chunk, `n` differing from the message's earlier fragments, a chunk index received twice, or a message growing past 4 MiB. Each drops that message's partial state (and the offending fragment) and is logged. A fragment that would start a fifth partial message is dropped; the four already partial are kept. The session survives all of these.
- A session reset (`0x04`) or a new handshake clears all partial messages.
- Plaintext with any other first byte is ignored.
- A sender never produces a message over 4 MiB; if it would, it sends something smaller instead (an `internal` error for a `res`).

### 6.2 Chat view model

The desktop maps its `ChatState` (`src/shared/claude-chat.ts`) to this schema. The phone renders only this schema.

```ts
ChatView = {
  tabId: string,
  title: string,                       // tab title
  agent?: string,                      // 'codex' | 'pi' | 'gemini' | 'vibe'; absent = Claude
  busy: boolean, turnStartedAt?: number,
  process: 'idle' | 'starting' | 'running' | 'exited', processError?: string,
  permissionMode?: string, model?: string,
  settings?: ChatViewSettings,         // the composer's pickers (desktops that list chat.settings, §8.5)
  usage?: ChatViewUsage,               // the composer's meter
  tasks?: ChatViewTask[],              // the task pill's rows (desktops that list chat.tasks, §8.20); absent = none
  queue?: ChatViewQueued[],            // messages waiting for the turn to end (desktops that list chat.queue, §8.24); absent = none
  items: ChatViewItem[],               // oldest → newest, WINDOWED (see 6.4)
  hasEarlier: boolean,                 // more items exist before items[0]
  prompts: ChatViewPrompt[]            // open prompts, oldest first
}
ChatViewSettings = {
  model?: string,                      // the picked models[].value; absent = Claude's settings default
  modelName?: string,                  // what the session runs, by name ("Opus 4.5"), once known
  models: [{ value, label, description? }],   // pickable models; no "Default" row (the phone adds it)
  effort?: string,                     // the picked effort; absent = the default
  defaultEffort?: string,              // what the default effort resolves to, once known
  efforts: string[],                   // the levels the current model takes
  effortLabel?: string,                // the picker's name when not "Effort" (Pi: "Thinking")
  fast?: boolean,                      // Codex's Fast switch (desktops that list chat.fast): present when the running model has a Fast tier, true while on
  modes?: [{ value, label, description? }]    // the agent's mode picker (Codex's presets; [] = none, Pi); absent = the §8.4 modes
}
ChatViewUsage = {                      // each part once the desktop has read it
  contextTokens?: number, contextMax?: number,
  costCents?: number,                  // session cost at API list prices, US cents
  fiveHour?: { used: number, resetsAt?: number },   // claude.ai plan windows: integer percent used, unix ms
  sevenDay?: { used: number, resetsAt?: number },   // absent for API-key sessions
  models?: [{ name: string, used: number, resetsAt?: number }]   // per-model weekly windows (Fable…), claude.ai's order and labels
}
ChatViewItem =
  | { kind: 'user', id, text, images?: number, queued?: true, failed?: true }
  | { kind: 'text', id, markdown, streaming?: true, forkable?: true }
  | { kind: 'thinking', id, preview, streaming?: true }          // preview ≤ 300 chars
  | { kind: 'tool', id, name, summary, status: 'pending'|'running'|'waiting'|'done'|'error'|'denied',
      hasDetail: boolean, childCount?: number, lastChild?: string, images?: number, artifact?: { key, title } }   // images: §8.9
  | { kind: 'notice', id, text, tone: 'muted'|'warning'|'error' }
ChatViewPrompt =
  | { kind: 'permission', id, toolName, title, summary, detail?: string,  // detail ≤ 4000 chars (e.g. full command / diff excerpt)
      canAlwaysAllow: boolean, agent?: true }
  | { kind: 'question', id, questions: [{ question, header?, multiSelect: boolean,
      options: [{ label, description? }] }] }
  | { kind: 'plan', id, markdown }                              // ExitPlanMode
```
- `text.markdown` and `user.text` are capped at 16000 chars. Anything past that is cut, ends in "…", and is fetched through `chat.detail`.
- `tool.summary` is the same one-line label the desktop shows (`summarizeTool` / the item's `label`). `hasDetail` is true when `chat.detail` has something to show (the tool has input or a result).
- Flags (`queued`, `failed`, `streaming`, `agent`) are either `true` or absent. `images` is only sent when it is at least 1. A user item's `images` counts what was attached; a desktop that lists `chat.image.user` serves each of them (up to 8) with `chat.image` too. A tool item's `images` (at most 4) counts the images its result carried, and each is fetched with `chat.image` (§8.9); image bytes never travel in the view.
- Item IDs are unique within a chat and stable across events. A tool item's ID is its `tool_use` ID; a user item's is its message UUID.
- `settings` and `usage` are labelled and rounded the way the desktop composer shows them, so the phone does no model matching of its own. Like the other status fields they are sent whole in every `evt chat` (§6.4), and a change to either flushes at once.
- Forward compatibility, extending §4.4: an item or prompt with an unknown `kind` keeps its place and renders as "Needs a newer app" (`protocol/ts` parses it to `{ kind: 'unknown', id, unknownKind }`). An unknown tool `status` reads as `pending`, an unknown notice `tone` as `muted`, and an unknown `process` as `idle`. A known kind missing a required field makes the whole message malformed.

### 6.3 Ops (phone → desktop `req`)

All ops take `params` in the `req` object: `{ t:'req', id, op, params }`.

| op | params | result |
|---|---|---|
| `chat.open` | `{ tabId }` | `{ seq, view: ChatView }`. Subscribes this phone to the chat's events until `chat.close`, a disconnect, or another `chat.open` (**one open chat per phone**; opening a second chat silently ends the first subscription). Attaches a runtime from the tab's stored config if the chat isn't live, the same way a window attaching does (which starts the process when it isn't running). |
| `chat.close` | `{ tabId }` | `{}` |
| `chat.earlier` | `{ tabId, before: itemId, limit?: ≤100 }` | `{ items: ChatViewItem[], hasEarlier }`: up to `limit` (default and maximum 100; larger values are clamped) items immediately before `before`, oldest first. Unknown `before` → `not-found`. |
| `chat.send` | `{ tabId, text, images?, mode? }` (≤ 32000 chars, not blank; `images` as §8.4; `mode` as §8.24) | `{}`. Same path as the composer's send (`ClaudeChatManager.send`), which restarts a dead process. |
| `chat.answer` | `{ tabId, promptId, answer }` | `{}`. `answer` is one of: `{ behavior:'allow', always?: true }`, `{ behavior:'deny', message?: string }`, `{ behavior:'answers', answers: { [question]: string } }` for a question (every question answered; multi-select joins labels with ", ", matching what the desktop sends), or `{ behavior:'approvePlan' }` / `{ behavior:'deny', message? }` for a plan. Unknown or already-answered `promptId` → error `gone`. An answer that doesn't fit the prompt's kind → `bad-request`. |
| `chat.interrupt` | `{ tabId }` | `{}` |
| `chat.detail` | `{ tabId, itemId }` | `{ kind:'tool', input: string, result?: string }` (pretty JSON input + result text, each ≤ 200000 chars) or `{ kind:'text', markdown }` for a text, user, thinking or notice item (the full text). |

- Ops other than `chat.open` don't need the chat to be open on this phone. When the chat has no runtime yet, the desktop attaches one first, as `chat.open` does.
- Malformed `params` → `bad-request`.
- New error codes: `not-found` (unknown tab or item, a hidden project, or a tab that isn't a chat: `claude-chat`, or one flagged `chat` in the inbox), `gone` (prompt already answered). A tab in a `hideFromMobile` project always answers `not-found`.

### 6.4 Events (desktop → phone)

- `{ t:'evt', e:'chat', tabId, seq, upserts: ChatViewItem[], removes: string[], prompts: ChatViewPrompt[], busy, turnStartedAt?, process, processError?, permissionMode?, model? }`
  - The phone applies `removes` first, then `upserts`. `upserts` replace items by `id`, or add them. New IDs are appended after the current last item in the order given.
  - `prompts` is always the **full** open-prompt list. The status fields are always the full current values (an absent optional field means it is now unset).
  - `seq` increases per (session, tab) and the first event after `chat.open` carries the open's `seq` + 1. A gap makes the phone call `chat.open` again. Events for a tab other than the open one are ignored.
  - The desktop computes diffs per subscription by comparing the last-sent mapped items (a content key per id) and throttles to **at most 4 events per second** per subscription, trailing, with prompts and busy/process changes flushed immediately.
  - When the transcript is replaced rather than extended (`/clear`, a reset), the desktop removes every item it sent and upserts the new window.
- Window: `chat.open` returns the **last 60 items**. Items before the window are only reachable through `chat.earlier`, which extends the window. Upserts to items older than the phone's window are not sent (the desktop tracks the oldest id sent per subscription).
- The inbox (§4.4) is unchanged. A chat tab's inbox status still comes from `TabActivityRegistry`.

### 6.7 Vectors

(§6.5 and §6.6 of the M2 plan, `docs/superpowers/plans/2026-09-28-mobile-m2-chat.md`, cover the desktop and iOS implementations; they add no wire rules.)


`protocol/vectors/fragments.json`: a message of 150000 bytes, its fragments as hex, and step-by-step receiver scenarios for the rules in §6.1. `protocol/vectors/chat-messages.json`: sample `chat.*` reqs, params and results, and `evt chat` messages, including unknown kinds and fields. Layouts are in `protocol/vectors/README.md`.

## 7. Push (M3)

A phone gets a notification when a Claude chat asks for a permission, asks a question or presents a plan, and when a turn it started from the phone finishes. Allow and Deny work straight from the notification. `protocol/ts/push.ts` implements the wire formats of this section.

Three parties are involved, and none of them reads the notification's content except the phone:
- The **gateway** is an HTTP API that only our hosted relay runs (`relay.devtool.awantech.sk`), because only our APNs key can push to our app. It turns an APNs device token into a sealed **push capability** (`cap`) and later turns `{cap, data}` into an APNs request.
- The **relay** (ours or self-hosted) accepts `push` from desktops and servers over the socket and hands it to the gateway: in-process when it is the gateway, otherwise by one HTTPS call to its upstream gateway. No relay ever sees an APNs token.
- The **desktop** decides what is worth a push and encrypts it with a key only the phone has.

### 7.1 Registration (phone → gateway, HTTPS)

`POST <gateway>/v1/push/register`, JSON body:
```json
{ "pub": "<b64u phone ed25519 pub>", "token": "<APNs device token, lowercase hex>",
  "env": "production" | "sandbox", "ts": <unix seconds>, "sig": "<b64u>" }
```
- `sig = Ed25519.sign(utf8("devtool-push-register-v1\n" + token + "\n" + env + "\n" + ts))` with the phone's relay key, so the gateway knows which `deviceId(pub)` it is sealing for. `ts` must be within **300 s** of the gateway's clock. `token` is 32 to 100 bytes (64 to 200 hex chars).
- `200 {"cap":"<string>"}`. Errors are a JSON body `{"error":"<code>"}` with status 400 `bad-request`, 401 `auth` (bad signature or `ts` out of range), 429 `rate` (per IP, 30 per hour), 503 `unavailable` (this server is not a gateway).
- Every registration bumps the device's **generation**, so it invalidates every older `cap` of that device. A phone registers at launch whenever it has a token and push is on, and hands the new `cap` to every paired desktop (§7.4).
- The gateway's only state is `push_devices(device_id PRIMARY KEY, generation, updated_at)` in the relay database. The token itself lives only inside the `cap`.

`cap` = b64u( `0x01` ‖ nonce (12) ‖ AES-256-GCM(sealKey, utf8(JSON `{"d":deviceId,"g":generation,"t":token,"e":env}`), aad = utf8("devtool-pushcap-v1")) ), with a random nonce. `sealKey` is the gateway's secret (32 bytes). A `cap` is at most 1024 characters. To everyone but the gateway it is opaque.

### 7.2 Relay socket messages (extends §3)

- Desktop or server → relay: `{ "t":"push", "id":<int ≥ 0>, "cap":"<string, 1–1024 chars>", "data":"<b64u, 1–3072 chars>" }`. From a phone it is `forbidden`.
- Relay → desktop or server: `{ "t":"pushed", "id":<int>, "result":"ok"|"gone"|"rate"|"unavailable"|"bad-request"|"error" }`, one per `push`, in any order.
  - `gone`: the `cap` is stale (a newer registration, or APNs said the token is dead). The desktop forgets that phone's registration.
  - `rate`: the device is over its budget. `unavailable`: this relay has no gateway. `error`: the gateway or APNs failed; nothing is retried.
- A relay that is not the gateway forwards as `POST <upstream>/v1/push/send` with body `{"cap","data"}`, and the gateway answers `200 {"result":…}` with the same values. A transport failure or timeout (10 s) is `error`. The upstream defaults to `https://relay.devtool.awantech.sk`, and an empty setting turns push off (`unavailable`).
- A connection may have at most 64 pushes awaiting a result, and may push at most 50 times a second (burst 200). Further pushes are answered `rate` right away.
- Clients from before M3 never send `push`. A client that gets a server message type it doesn't know ignores it.

### 7.3 Delivery (gateway → APNs)

- The gateway opens the `cap`. A `cap` that doesn't open or parse is `bad-request`. A generation other than the device's current one is `gone`.
- Budget: **60 pushes per device per hour** (a token bucket with a burst of 20). Over it is `rate`.
- The APNs request goes over HTTP/2 to `api.push.apple.com` (or `api.sandbox.push.apple.com` for `env: "sandbox"`), with a provider JWT (ES256, refreshed every 50 minutes), `apns-push-type: alert`, `apns-priority: 10`, `apns-expiration` one hour ahead and `apns-topic` set to the app's bundle ID. The body is:
  ```json
  { "aps": { "alert": { "title": "DevTool", "body": "An agent needs you" }, "sound": "default", "mutable-content": 1 }, "d": "<data>" }
  ```
  The alert text is the fallback the phone shows if it can't decrypt `d`.
- APNs `410`, or `400` with reason `BadDeviceToken` or `DeviceTokenNotForTopic`, is `gone`, and the gateway bumps the device's generation so that `cap` stays dead. Any other failure is `error`.

### 7.4 Push registration on a desktop (extends §4.4 ops)

| op | params | result |
|---|---|---|
| `push.register` | `{ cap, key: b64u(32), keyId: b64u(8), kinds: string[] }` | `{}`. Replaces this phone's registration. `kinds` is a subset of `"permission"`, `"question"`, `"done"`. Unknown kinds are dropped. `"question"` also covers plan approvals. |
| `push.unregister` | `{}` | `{}`. Forgets it. |

- The phone generates `key` and `keyId` per desktop pairing and keeps them for as long as the pairing lasts. It sends `push.register` after every established session while push is on, and whenever its toggles or `cap` change. With push off it sends `push.unregister`.
- The desktop stores the registration with the pairing, and deletes it on revoke or on a `gone` result.

### 7.5 Push payload (`data`)

`data` = b64u( keyId (8) ‖ nonce (12) ‖ AES-256-GCM(key, utf8(JSON), aad = keyId) ), with a random nonce. `keyId` tells the phone which desktop's key to use. The plaintext is:
```json
{ "v": 1, "kind": "permission" | "question" | "plan" | "done",
  "desktop": "<desktopId>", "tab": "<tabId>", "prompt": "<promptId>",
  "title": "api-server / fix-auth", "body": "Bash · npm test", "at": <unix ms> }
```
- `prompt` is present for `permission`, `question` and `plan`. `title` is at most 120 characters and `body` at most 400. Longer values are cut and end in "…". The encoded `data` must fit in 3072 characters, and a sender shortens `body` further until it does.
- A phone shows an unknown `kind` as plain text with no actions. An unknown `v` or a payload that doesn't decrypt leaves the fallback alert alone.

### 7.6 When a desktop pushes

Only chat tabs (`claude-chat`, and Codex/Pi chats flagged `chat`, §4.4) in projects visible on mobile (§4.4) push, and only to phones with a registration whose `kinds` include the push's kind:
- **permission / question / plan:** a prompt appears in the chat's open prompts. One push per (phone, prompt ID). `body` is the permission's `summary` (§6.2, e.g. "Bash · npm test"), the first question's text, or "Plan ready for review".
- **done:** the chat goes from busy to idle, and the turn that just ended was started by a `chat.send` from this phone. One push per such turn. `body` is the first line of the last assistant text, or "Finished".
- A phone that has this tab open (`chat.open`) in a live session gets no push for it. It is already looking.
- Pushes go out only while the desktop's relay socket is up. Nothing is queued or retried.

### 7.7 Phone behaviour

- A Notification Service Extension decrypts `d` with the key named by `keyId`, and replaces the alert with `title` and `body`. It sets the category to `kind` and keeps `desktop`, `tab` and `prompt` in the notification's `userInfo`.
- The `permission` category has two actions, **Allow** and **Deny** (destructive), and both require the device to be unlocked. Either one wakes the app in the background, which connects to that desktop and sends `chat.answer` (`{behavior:"allow"}` or `{behavior:"deny"}`). `gone` counts as done. Tapping any notification opens that chat.
- Settings has one toggle per kind (`permission`, `question`, `done`) and a master switch.

## 8. The rest (M4)

### 8.1 Features in the handshake

The `features` array of both hellos (§4.3) names optional ops a side supports, so a newer phone can hide what an older desktop can't do. A desktop that implements §8.4 sends `"task.new"`, and one that implements §8.5 adds `"chat.settings"`. §8.7 adds `"task.close"` and `"task.close.choice"`, §8.8 `"tab.close"`, §8.9 `"chat.image"` (and `"chat.image.user"` when it serves user items' images), §8.10 `"pin"`, §8.11 `"task.triage"`, §8.12 `"stream.new"`, §8.13 `"branches.list"`, §8.14 `"chat.commands"`, §8.15 `"task.land"`, §8.16 `"queue"`, §8.17 `"chat.bash"`, §8.18 `"project.new"`, §8.19 `"stream.run"` (and `"stream.run.task"` when it takes `taskId`, `"stream.run.commands"` when streams have named commands) §8.20 `"chat.tasks"`, §8.21 `"stream.commands"`, §8.22 `"tokens.usage"`, §8.23 `"chat.search"`, §8.24 `"chat.queue"`, §8.25 `"schedules"`, §8.26 `"task.children"`, §8.27 `"chat.fork"`, §8.28 `"chat.plugins"`, §8.29 `"stream.push"`, §8.30 `"project.move"`, §8.31 `"task.draft"`, §8.35 `"folders"`, §8.36 `"task.titles"`, §8.37 `"task.worktree"`, §8.32 `"project.secrets"` and `"secret.answer"`, and §8.33 `"chat.codex.permissions"` and `"chat.plugins.codex"`. `"chat.fast"` marks a desktop whose `chat.settings` takes `fast` (§8.5). `"send.images"` marks a desktop whose `chat.send` and `task.new` take `images` (§8.4), `"task.busy"` one whose `task.new` takes `start` (§8.4), `"task.folder"` one whose `task.new` takes `streamFolder` (§8.4), `"task.agent"` one whose `task.new` takes `agent` and whose inbox lists `agents` (§8.4, §4.4), and `"task.model"` one whose `task.new` takes `model` and whose `agents` list `models` (§8.4, §4.4). (Version 1's `"task.workspace"`, §8.6, is gone, and so is `"chat.new"`, §8.2: a current desktop doesn't list it.) A phone shows "New task" only for a desktop that lists `task.new`, "New stream" only for one that lists `stream.new`, and the close actions only for one that lists the matching op. A desktop answers an op it doesn't know `unsupported` anyway. Unknown feature strings are ignored.

### 8.2 `chat.new` (retired)

| op | params | result |
|---|---|---|
| `chat.new` | `{ taskId }` | `{ tabId }` |

**Retired.** A task has exactly one agent, so a second chat is a new task (`task.new`, §8.4). A current desktop doesn't list `"chat.new"` and answers the op `unsupported`, like any op it doesn't know (§4.4). A current phone never sends it. Older desktops that list the feature answer it as follows:

- The desktop adds a new `claude-chat` tab (title `Claude`, a fresh tab ID and session ID) at the end of the task's first pane and saves it as a main-side projects commit, so every open window picks it up the same way as any other change. It needs no open window, and it doesn't select the task or switch any window's visible tab.
- The chat's process isn't started. The phone opens the tab with `chat.open` (§6.3), which starts it, and the tab appears in the next `inbox` event.
- Errors: unknown or archived `taskId`, or a task in a project hidden from mobile (§4.4) → `not-found`. Claude turned off in the desktop's settings → `unsupported`. Missing or malformed `taskId` → `bad-request`.

### 8.3 Phone behaviour (no wire rules)

- **New stream:** a "New stream" action on each project (for desktops that list `stream.new`), disabled while the desktop is offline. It asks for a name (prefilled with the next version after the project's last stream when that one is a version) and where the stream works: a new worktree, with a branch (defaulting to the name) and a base branch picked from `branches.list` (§8.13), or the project folder. When `branches.list` answers `unsupported` the project has no worktrees and only the project folder is offered.
- **New task:** a "New task" action on each project (for desktops that list `task.new`), disabled while the desktop is offline. It asks for the first prompt, optional pictures pasted into the prompt (at most 4, shown under it with a remove button each; a desktop that doesn't list `send.images` gets a note to update instead), a permission mode and, when the project has more than one stream, a stream (defaulting to the project's `lastStreamId`, else `main`), then opens the new chat as soon as the op answers. When another task's agent is `working` in the folder the new task would start in, it warns, as the desktop does: a new task in a worktree stream (`branch`), or in `main` with `taskWorktrees`, of a project that isn't `remote` gets a worktree of its own and never warns; otherwise the folder is that stream's worktree (shared by its tasks without a `branch`) or the project folder (shared by every task without a `branch` in a stream without one). For a desktop that lists `stream.new` the warning offers **New stream**, and the stream it makes becomes the pick. For a desktop that lists `task.busy` the warning also asks what the start does, as the desktop's does, and Send follows the pick: **Queue** (the default; not with pictures), **Own worktree** (only for `main` without `taskWorktrees` in a project that isn't `remote`) or **Start here**; it sends them as `start: "queue"`, `start: "worktree"` or no `start` (§8.4).
- **Streams:** a project's task list is grouped by stream in `streams` order, each group headed by the stream's name (and `branch`). An Inbox row shows `Project · Stream` under the task's name.
- **Close task:** a swipe action on a task row (the Inbox's ✓, as on the desktop Inbox) and a button in the task's screen (for desktops that list `task.close`). For a desktop that lists `task.close.choice` it asks what the desktop asks: nothing for a quiet task, the `working` blocker for a working one, and for a task with a `branch` the desktop's close question (`ask`, §8.7) with **Land & close** (disabled with the desktop's reason when `landBlocked` is present), **Keep branch** and **Discard**. **Remove task** (the Inbox's ✕) closes a task with a `branch` with `mode: "discard"` after a confirmation that nothing of it lands, and closes any other task as Close task does. Against an older desktop Close task is confirmed first ("moves it to Done"; for a task with a `branch`, "lands its branch into <stream>, then moves it to Done") and Remove task isn't offered. A `blocker` (§8.7) becomes a second confirmation that names it, and its answer resends the op with the matching flag. A `landing` answer leaves the task open and shows its landing banner instead of leaving the screen. The phone doesn't browse or reopen archived tasks, and doesn't close streams.
- **Landing:** a task row with a `landing` shows a badge (`landing…`, `fixing…`, `conflict`, `blocked`), and the task's screen a banner with the desktop's line ("Conflicts with 0.5.0 in 2 files", "0.5.0 has local changes in 1 file", the first files, git's message), and for a desktop that lists `task.land` its buttons (§8.15): **Ask agent to fix**, **Abort** and **Retry** for a conflict, **Abort** and **Retry** while the agent fixes it or for a blocked stream, plus **Move aside and retry** (`set-aside`, after a confirmation) for a blocked stream whose landing has `untracked`, none while it runs. "I'll fix it" (a terminal in the worktree) is the desktop's. The Inbox puts a `conflict` or `blocked` task under Your turn, as the desktop does.
- **Close tab:** a swipe action on a tab row (for desktops that list `tab.close`), confirmed first for an agent that is working or waiting.
- **Pasted pictures:** a chat's composer takes pictures pasted into it (at most 4), shown above it with a remove button each and sent with the next message, for a desktop that lists `send.images`. For a desktop without it the phone says to update DevTool there and doesn't send them.
- **Tool images:** a tool row with `images` (from a desktop that lists `chat.image`) shows a strip of thumbnails under it, fetched with a small `maxSide`. Tapping one opens it full screen, fetched again at the screen's size, with zoom and the share sheet. Against a desktop without the feature the row only says how many images there are. Fetched images are cached in memory for the session, not on disk.
- **Queue:** a project's screen shows its `queue` (§4.4) in a Queue section above its streams, grouped by stream when the project has more than one (a group for each stream with prompts or with auto-run on), numbered, the first prompt of an auto-run stream marked "Next", and a line saying what an auto-run stream waits for (its `queueTaskId` task). For a desktop that lists `queue`, the section always shows, with **Add to queue** (the prompt and, with more than one stream, the stream: `main` first), a **Run next automatically** switch per group, and on each prompt **Run now**, Edit, Move up and down within its stream, and Remove, all disabled while the desktop is offline. Run now stays on the project's screen; the new task appears in its stream. Against a desktop without the feature a non-empty queue is shown read-only.
- **Schedules:** for a desktop that lists `schedules`, a project's screen shows a Schedules section (below Queue): each schedule's name, cadence ("every week", "every 2 days"), its next run's date and time or Paused, and its latest run's outcome ("Nothing new · Issue still open", "Reported", "Running", "Failed: …"). **New schedule** asks for a name, the prompt, every N hours/days/weeks, the first run's date and time and, with more than one stream, the stream (`main` first). Each schedule has Edit, Pause/Resume, Run now and Delete, all disabled while the desktop is offline. Run now stays on the project's screen. A task that is a schedule's run (`scheduled`) shows a clock and the schedule's name in its rows. Against a desktop without the feature the section is hidden.
- **Pinned:** a "Pinned" section above the projects lists the desktop's `pinned` entries in order: a project as a row that opens its tasks, a stream as a row (`Project › Stream`) that opens its tasks, and a task as a task row. For a desktop that lists `pin`, a project's header menu, a stream group's header menu and a task row's swipe and context menu offer Pin or Unpin, disabled while the desktop is offline. Against a desktop without the feature the section is still shown, read-only.
- **Inbox:** an Inbox entry above the desktops, and the screen the app opens to, lists every task of every paired desktop in the desktop inbox's groups: **Needs you** (the task's `status` is `attention`, longest wait first), **Your turn**, **Working**, **Quiet**, then **Snoozed**, collapsed. A live agent wins over snooze: a snoozed task whose `status` is `attention` or `working` is shown under Needs you or Working, and returns to Snoozed once the agent is quiet. A timed snooze ends on the phone's clock at `snoozedUntil`. Unread tasks are marked. For a desktop that lists `task.triage`, a task row offers Snooze with the desktop's presets (until it needs you, 1 hour, this evening at 18:00, tomorrow at 9:00, Monday at 9:00, in the phone's time zone), Unsnooze, and Mark read or unread, disabled while the desktop is offline. Opening an unread task, or a task's screen staying open while it turns unread, sends `read`. Against a desktop without the feature the groups are still shown, read-only.
- **Commands:** for a desktop that lists `chat.commands`, typing `/` and a word in a chat's composer shows the matching commands above it, ranked as the desktop does (names starting with the word first, then, from two characters on, names containing it, each by name). Tapping one puts `/name ` in the composer. Terminal-only commands are shown disabled. `/btw <question>` opens the answer in a sheet instead of sending, and `/permissions` opens a rules editor (§8.14), read-only while the desktop is offline. For a desktop that lists `chat.plugins`, `/plugins` and `/plugin` open the plugin sheet (§8.28) in a Claude chat. Sending a terminal-only command is refused on the phone. For a desktop that lists `chat.bash`, a message starting with `!` runs the rest as a shell command (§8.17) instead of sending, and the composer is outlined while it does; against one without it, `!` is plain text.
- **App run:** for a desktop that lists `stream.run`, a stream with a `runCommand` shows its run in the project's stream group header: a status dot and line from `run` (running since `startedAt`, exited with `exitCode`, stopped, or not started), and **Run** (no run, or one that ended), **Stop** and **Restart** (while running), disabled while the desktop is offline. **Logs** opens the run's output (§8.19), monospaced, scrolled to the end, with a note when it is `truncated`; the screen asks `stream.logs` again about every 2 seconds while it is open and the desktop is online, and stops when it closes. A stream without `runCommand` shows no run controls (a `run` left over is still shown, with Logs). A run with a `taskId` names that task in its status line. For a desktop that also lists `stream.run.task`, a task with a worktree of its own (§4.4) in a stream with a `runCommand` offers **Run app here** (`start` with its `taskId`), and **Restart** and **Stop** while the run is in that task. For a desktop that lists `stream.run.commands`, the stream shows a row per command that has run (its name, status, Stop / Restart while running, Logs), and **Run** opens a picker of `commands`; a task's **Run here** picks the same way. The Apps group lists one entry per command run. For a desktop that lists `stream.commands`, the project screen's menu has **Commands…** (the project's own commands), a non-main stream's header menu **Commands…** (that stream's own), and the Run picker ends with **Commands…** (the project's for `main`, else the stream's); a stream with no `commands` shows **Set up Run…** in place of the run controls. They open a sheet that edits the list with `stream.commands.get` / `.set` (§8.21), shows a stream's inherited project commands read-only above its own, and offers **Suggest with Claude** (`stream.commands.suggest`, not for a `remote` project), whose suggestions fill the rows as the desktop's editor does (a row named the same, ignoring case, gets the suggested command; the others are added; one equal to an inherited command is left out) and are marked until saved. A sheet opened on an empty list with nothing inherited starts Suggest by itself. Everything is disabled while the desktop is offline. The Inbox also leads with an **Apps** group listing every stream, across desktops, whose app is running or exited with a non-zero (or missing) `exitCode`: crashes first, then running apps; a tap opens Logs.
- **Require Face ID for approvals:** an app setting, off by default. When it is on, every answer to a permission, question or plan in the app asks for device-owner authentication first (Face ID, with the passcode as fallback), and the notification's Allow and Deny open the app, authenticate and then answer instead of answering in the background.
- **Offline:** the phone keeps the last transcript of each chat it has opened (the view items it holds, at most the §6.4 window) next to the cached inbox, and shows it read-only under the offline banner when the desktop is offline. Returning to the foreground reconnects at once rather than waiting out the relay backoff. Nothing is queued, as before.

### 8.4 `task.new` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `task.new` | `{ projectId, streamId?, prompt, agent?, mode?, model?, images?, start?, streamFolder? }` | `{ taskId, tabId }` |

- `prompt` is the first message (≤ 32000 chars, not blank, as `chat.send`). `mode` is one of `default`, `acceptEdits`, `plan`, `auto`, `bypassPermissions`. Absent, Claude starts in its own default mode.
- `agent` (a desktop that lists `"task.agent"`, §8.1) is who does the task: `claude` (the same as absent), `codex`, `pi`, `gemini` or `vibe`, one the desktop's inbox lists in `agents` (§4.4). The task's chat tab is then that agent's chat (`codex-chat`, `pi-chat`, `gemini-chat`, `vibe-chat`, titled after the agent), and `mode` is one of that agent's modes: Codex's `read-only`, `ask`, `ask-review`, `auto`, `full-access`; Antigravity's (`gemini`) `default`, `autoEdit`, `auto`, `plan`, `yolo`; Vibe's `ask`, `accept-edits`, `smart-approve`, `auto-approve`; Pi has none. Absent, the agent starts in the mode (and, for Codex, on the model, effort and Fast) the desktop's prompt boxes last started it with. A desktop without the feature ignores the field and starts Claude, so a phone offers the choice only to one that lists it. An agent turned off in the desktop's settings → `unsupported`.
- `model` (a desktop that lists `"task.model"`, §8.1) is the model the agent starts on: a `value` of that agent's `models` in the inbox (§4.4). Absent, the agent starts on the desktop's default for it. It waits with a queued prompt (`start: "queue"`). One the desktop doesn't list for the agent → `bad-request`, and no task is made. A desktop without the feature ignores the field.
- `images` (a desktop that lists `"send.images"` in its features, §8.1; `chat.send` takes them the same way) are pictures sent with the prompt, as the desktop composer attaches them: at most 4, each `{ mediaType, data }` with `mediaType` one of `image/png`, `image/jpeg`, `image/gif`, `image/webp` and `data` base64 with no `data:` prefix, at most 3000000 characters of `data` in total so the req fits one message (§6.1). The phone scales them down to fit. An empty list is the same as none. A desktop without the feature ignores the field like any unknown one, so a phone only sends it to one that lists the feature.
- The desktop adds a task at the end of stream `streamId`, or, when it is absent, of the stream the project was last used in (`lastStreamId`, §4.4), else `main`. The task is named after the prompt's first non-empty line (whitespace collapsed, at most 50 characters with a trailing `…`), with one `claude-chat` tab (title `Claude`, a fresh tab ID and session ID) as its main tab in its only pane. That stream becomes the project's `lastStreamId`. The desktop saves this as a main-side projects commit, like §8.2. It doesn't select the task or switch any window's visible tab. It starts the chat in the stream's folder (its worktree, else the project's).
- The desktop then attaches the chat's runtime (which starts the process), applies `mode`, and sends `prompt` as a `chat.send` from this phone would, so a `done` push (§7.6) follows the turn. It answers once the prompt is sent, or after about 10 seconds when the task's worktree isn't ready yet; the prompt then follows once it is (§8.37). The phone opens the chat with `chat.open`, and the task appears in the next `inbox` event.
- `start` (a desktop that lists `"task.busy"`, §8.1) is what the task does about other agents in its folder; absent, it starts there now, as above. `queue`: the task is added the same way, with its prompt (and `mode`) held instead of sent; it waits, listed as snoozed, until no other agent works in its folder, then the desktop starts it as above (as the desktop's own Queue does). The desktop answers once the task is added. A queued task takes no `images`. `worktree`: the task, which must go to `main`, gets a worktree of its own although main's task worktrees are off, branched off the project folder's branch and landing back into it on close (§8.7), as a task in `main` with `taskWorktrees` does; with `taskWorktrees` on it changes nothing. A desktop without the feature ignores the field like any unknown one.
- `streamFolder` (`true` or absent; a desktop that lists `"task.folder"`, §8.1): in a stream that gives task worktrees (a worktree stream, or `main` with `taskWorktrees`), the task gets no worktree of its own. It works in the stream's folder, as the desktop's New task Folder chip does, and has nothing to land on close. Use it for deploys and other work that must see the stream's files as they are. It goes with `start: "queue"`; in another stream it changes nothing. A desktop without the feature ignores the field, so a phone shows the choice only for one that lists it.
- Errors: unknown `projectId`, a project hidden from mobile (§4.4), or an unknown or archived `streamId` → `not-found`. `start: "worktree"` for a task that would go to another stream → `bad-request`; in a project whose tasks can't have worktrees of their own → `unsupported`. A shell-command project or Claude turned off in the desktop's settings → `unsupported`. Missing or malformed params, including `images` over their limits or of another type, an unknown `start`, `start: "queue"` with `images` or `streamFolder` with `start: "worktree"` → `bad-request`. Version 1's `workspace` flag is ignored like any unknown field: worktrees belong to streams, which only the desktop creates.

### 8.5 `chat.settings` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.settings` | `{ tabId, mode?, model?, effort?, fast? }` | `{}` |

- Changes the chat's permission mode, model or effort, as the desktop composer's pickers do. An absent field stays as it is; at least one must be present. `mode` is one of the chat's modes: `settings.modes` when sent, else the §8.4 modes. `model` is a `settings.models[].value` and `effort` one of `settings.efforts`; `""` for either goes back to Claude's settings default.
- `fast` (a desktop that lists `"chat.fast"`) turns a Codex chat's Fast speed tier on or off, for the running turn too; the phone offers it only while `settings.fast` is present. A desktop applies it after the effort.
- The desktop applies them in that order (mode, model, effort), so an effort is checked against the model just picked. It answers `{}` once they are applied; the new values arrive in the next `evt chat`. The chat need not be open on this phone. A chat without a live process keeps the values for its next start, as the desktop does.
- A desktop that implements this op lists `"chat.settings"` in its features (§8.1) and sends `settings` and `usage` in the chat view (§6.2). The phone shows the pickers read-only for a desktop that sends `settings` without listing the feature.
- Errors: unknown tab, as §6.3 → `not-found`. No field, an unknown `mode`, `model` or `effort`, or `fast` for a chat whose model has no Fast tier → `bad-request`.

### 8.6 Workspaces with `task.new` (version 1 only)

Removed in version 2. A worktree belongs to a stream (§4.4 `branch`), made on the desktop's New stream; a phone picks the stream in `task.new` (§8.4) instead.

### 8.7 `task.close` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `task.close` | `{ taskId, stopWorking?, discardUnsaved?, ask?, mode? }` | `{ closed: true }` or `{ closed: false, blocker }`, `{ closed: false, landing }` or `{ closed: false, question }` |

- Archives the task, as the desktop sidebar's and Inbox's Close task does: its tabs' processes stop and their hook injections go, their scrollback is kept, and the task moves to its stream's Done row (out of `projects.json`, into the project's archive) in a main-side commit. Windows showing it move off it. The stream stays, even emptied, and so does its worktree. Archiving the last open task of an ephemeral project removes the project. Flags are `true` or absent.
- Before archiving, the desktop checks in this order and answers `closed: false` with the first `blocker` that applies, changing nothing (the same questions the sidebar asks):
  - `working`: an agent tab of the task is working, unless `stopWorking`.
  - `unsaved`: an editor tab in the task has unsaved changes in a desktop window, unless `discardUnsaved`.
- A desktop sends only these two blockers; a phone treats any other as a malformed answer.
- **A task with a worktree of its own** (version 3, a task with a `branch`, §4.4) lands instead, as the desktop's Close task does: its changes are committed, squashed into one commit named after the task and rebased onto its stream's branch, the stream's worktree is fast-forwarded to it, then its tabs stop, its worktree and branch are removed and it is archived. With nothing to land it just closes. Either way the answer is `closed: true`. The blockers come first, as above; `stopWorking` stops the task's tabs before it lands, since landing never runs under a working agent.
  - A landing that stops leaves the task open with its `landing` (§4.4) and answers `{ closed: false, landing }`: the rebase stopped on a conflict (`conflict`, the files listed), or the stream's worktree has local changes in the files being landed (`blocked`). Sending `task.close` again tries again; a stopped rebase answers `conflict` again until it is resolved, aborted or fixed through `task.land` (§8.15). A task already being landed (a desktop window or another phone) answers `internal`.
  - A version 2 session (§4.3) knows no `landing`: it gets an `internal` error instead, whose `message` says what stopped it ("Conflicts with 0.5.0 in 2 files. Open the task on the desktop to resolve them."), and the task stays open the same way.
- **The close question** (`"task.close.choice"`): `ask: true` asks a desktop that lists the feature to put its close dialog's question to the phone instead of landing straight away. For a task with a worktree of its own and no `mode`, it answers `{ closed: false, question: { message, landBlocked? } }` whenever the desktop's dialog would ask: `message` is the dialog's text ("Squash 3 commits and uncommitted changes in 2 files into 0.5.0.", or why the task can't land now), and `landBlocked`, when present, says why Land & close can't run ("Its agent is working", "Resolve the conflicts first"). With nothing to land it closes as above, without asking. The question comes before the blockers, and covers a working agent: a phone sending `ask` gets no `working` blocker for such a task. A task without a worktree of its own ignores `ask`.
- `mode` answers the question, for a task with a worktree of its own (others ignore it):
  - `land`: lands as above. A working agent answers the `working` blocker, unless `stopWorking`.
  - `keep`: closes without landing, keeping its branch: a stopped rebase is aborted, uncommitted work is committed on the branch, then its tabs stop (a working agent with them) and its worktree goes. Reopened on the desktop, it gets its worktree back from the branch.
  - `discard`: closes without landing, deleting its worktree and branch, uncommitted work with them. Its tabs stop, a working agent with them. This is also the desktop Inbox's Remove task.
  - `unsaved` is still checked, after the question, unless `discardUnsaved`. An unknown `mode` → `bad-request`.
- A desktop that doesn't list `"task.close.choice"` ignores `ask` and `mode` and lands; the phone asks its own confirmation first instead.
- The archived task leaves the next `inbox`. A phone can't browse or reopen archived tasks; the desktop's Done row can.
- Errors: unknown or archived `taskId`, or a task in a project hidden from mobile → `not-found`. Missing `taskId` → `bad-request`.

### 8.8 `tab.close` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `tab.close` | `{ tabId }` | `{}` |

- Closes one tab the phone sees in its inbox (§4.4), as its close button on the desktop does: its process stops and its scrollback and hook injection go. The task stays, even without tabs. A chat open on a phone stops sending events, as for a tab closed on the desktop: the tab leaves the next `inbox`, and further `chat.*` ops on it answer `not-found`.
- A task's main tab (its agent, or a terminal task's first terminal) closes only with its task (§8.7).
- Errors: unknown tab, a tab type the inbox doesn't carry, a task's main tab, or a project hidden from mobile → `not-found`. Missing `tabId` → `bad-request`.

### 8.9 `chat.image` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.image` | `{ tabId, itemId, index, maxSide? }` | `{ mediaType, data }` |

- Returns image `index` (0-based, below the tool item's `images`, §6.2) of tool item `itemId`, as base64 `data` with no `data:` prefix. `mediaType` is one of `image/png`, `image/jpeg`, `image/gif`, `image/webp`.
- `maxSide` is the longest side the phone wants, in pixels, clamped to 64…4096, default 2048. The desktop scales the image down to fit it (never up) and keeps its type when it can. It sends the original bytes when they already fit. `data` is at most 3000000 characters, so the result fits one message (§6.1). An image that is still too big is re-encoded as JPEG, then scaled down further.
- The images are the ones the desktop shows under the tool row: images a tool result carried (a Read of a PNG, a browser screenshot), at most 4 per result. A desktop that lists `"chat.image.user"` also serves a user item's own attached images this way (`itemId` of the user item, at most 8).
- The chat need not be open on this phone. When the chat has no runtime yet, the desktop attaches one first, as for `chat.detail`.
- A desktop that implements this op lists `"chat.image"` in its features (§8.1) and sends `images` on tool items.
- Errors: unknown tab, as §6.3, an unknown item, an item that isn't a tool (or, with `chat.image.user`, a user item), or an `index` it doesn't have → `not-found`. Missing or malformed params → `bad-request`. An image the desktop can't decode and that doesn't fit as it is → `internal`.

### 8.10 `pin.set` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `pin.set` | `{ projectId, streamId?, taskId?, pinned }` | `{}` |

- Pins (`pinned: true`) or unpins (`false`) the project, its stream `streamId`, or its task `taskId`, in the desktop sidebar's Pinned list, as the sidebar's Pin and Unpin do. With `taskId` the pin is the task's (its `streamId`, if sent, is ignored: a task pin follows the task's current stream). A stream pin and the pins of its tasks are separate entries. A new pin goes to the end of the list. Pinning what is already pinned, or unpinning what isn't, changes nothing and still answers `{}`. The desktop saves the change as a main-side projects commit, and the new list arrives in the next `inbox` event.
- A desktop that implements this op lists `"pin"` in its features (§8.1).
- Errors: unknown `projectId`, a project hidden from mobile (§4.4), or an unknown or archived `streamId` or `taskId` → `not-found`. Missing `projectId`, a `pinned` that isn't a boolean, or a malformed `streamId` or `taskId` → `bad-request`.

### 8.11 `task.triage` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `task.triage` | `{ taskId, action, until?, untilAttention? }` | `{}` |

- Applies one of the desktop inbox's actions to the task, as its row actions and context menu do. `action` is one of:
  - `read`: marks the task visited, as switching to it on the desktop does, and clears a manual unread.
  - `unread`: marks it unread until the next visit.
  - `snooze`: hides it until `until` (Unix ms), or, with `untilAttention: true`, until the task next needs the user. Either kind ends early when the task next needs the user. Exactly one of the two must be present. This also marks it read.
  - `unsnooze`: ends a snooze.
- An action that wouldn't change what the inbox shows (`read` on a read task, `unsnooze` on a task that isn't snoozed, and so on) changes nothing and still answers `{}`. Otherwise the desktop saves the change as a main-side projects commit and answers once it is made. The new state arrives in the next `inbox` event (§4.4).
- `until` and `untilAttention` are ignored on actions other than `snooze`.
- Older desktops also had `settle` and `unsettle` (Done for now). A current desktop answers them `bad-request`, like any unknown `action`: closing a task (§8.7) replaced Done for now.
- A desktop that implements this op lists `"task.triage"` in its features (§8.1) and sends the triage fields (§4.4).
- Errors: unknown or archived `taskId`, or a task in a project hidden from mobile → `not-found`. Missing `taskId`, an unknown `action`, or a `snooze` without exactly one of `until` (a non-negative integer) and `untilAttention: true` → `bad-request`.

### 8.12 `stream.new` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `stream.new` | `{ projectId, name, worktree, branch?, baseBranch? }` | `{ streamId }` |

- Makes a stream, as the desktop's New stream dialog does on Create. `name` is any non-blank text (trimmed). `worktree` is a boolean:
  - `true`: the desktop creates a git worktree on a new branch `branch` (trimmed; absent: the name made into a branch name, as the dialog prefills it), forked from `baseBranch` (absent: `defaultBase` from §8.13), the same way the dialog does, over SSH for a remote project. The stream's `branch` (§4.4) is that branch.
  - `false`: the stream works in the project folder, like `main`. `branch` and `baseBranch` are ignored.
- The stream goes at the end of the project's `streams`, empty, and is saved as a main-side projects commit; it appears in the next `inbox` event. It doesn't become the project's `lastStreamId`, and no window switches to it. The desktop answers once the stream is saved, which can take a while with a worktree (git, SSH).
- A desktop that implements this op lists `"stream.new"` in its features (§8.1).
- Errors: unknown `projectId` or a project hidden from mobile (§4.4) → `not-found`. `worktree: true` on a shell-command project, which has no folder to make a worktree in → `unsupported`. Missing `projectId`, a blank `name`, a missing or non-boolean `worktree`, or (with a worktree) a blank `branch` or `baseBranch`, or a `name` that leaves no branch name when `branch` is absent → `bad-request`. A repository with no branch to fork from, or git failing (an invalid or existing branch, an unknown base, not a git repository, SSH down) → `internal`, with git's reason as the `message`; nothing is saved then.

### 8.13 `branches.list` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `branches.list` | `{ projectId }` | `{ branches, defaultBase }` |

- The project's local branches, as the New stream dialog's From picker lists them (over SSH for a remote project), in git's order. `defaultBase` is the one the dialog picks first: `main`, else `master`, else the first branch, else `""` when there is none.
- A shell-command project has no worktrees, so the op answers `unsupported` for it, and the phone offers only the project folder (§8.3). This is the only way the phone learns it: the inbox carries no flag for it.
- A desktop that implements this op lists `"branches.list"` in its features (§8.1).
- Errors: unknown `projectId` or a project hidden from mobile → `not-found`. A shell-command project → `unsupported`. Missing `projectId` → `bad-request`. Not a git repository, or SSH down → `internal`, with the reason as the `message`.

### 8.14 `chat.commands`, `chat.btw`, `chat.permissions` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.commands` | `{ tabId }` | `{ commands: [{ name, description?, argumentHint?, terminalOnly? }] }` |
| `chat.btw` | `{ tabId, question }` | `{ response: string \| null, synthetic? }` |
| `chat.permissions` | `{ tabId }` | `{ sources }` |
| `chat.permissions.update` | `{ tabId, kind, behavior, rule, action }` | `{ sources }` |

The desktop chat composer's `/` menu, for the phone's.

- `chat.commands` lists what the composer's menu lists, in its order: `btw` and `permissions` first when Claude doesn't report them itself (the CLI doesn't list either to SDK clients), then Claude Code's commands and skills as the CLI reported them, with their `description` and `argumentHint`. `name` has no leading `/`. `terminalOnly: true` marks a command that only works in Claude's terminal UI (the desktop's `TERMINAL_ONLY_COMMANDS`), except `permissions`, which the phone runs itself. `plugins` (listed after `permissions`) and the CLI's `plugin` are marked too, so a phone without the plugin sheet shows them disabled; a phone that runs §8.28 ignores the mark for them. The list can be empty before Claude has reported its commands; the phone asks again later. A Codex chat lists DevTool's Codex commands (`compact`, `fork`, `goal`, `auto`, `review`, `skills`, `import`) ahead of any it reported; the phone sends them as ordinary text (`chat.send`) and the desktop runs them, answering with timeline notices. `skills` and `import` open desktop dialogs: they carry `terminalOnly: true` and `desktopOnly: true`, which a phone that knows it shows as "desktop only" rather than "terminal only". Flags are `true` or absent.
- `chat.btw` asks a side question, as `/btw <question>` in the composer does: Claude answers from the conversation, and neither the question nor the answer joins it. `question` is not blank and at most 20000 characters. `response` is `null` when Claude had nothing to say (the question was cancelled), and `synthetic: true` when the CLI made the answer up itself (an error or refusal) rather than the model. The desktop starts the chat's process when it isn't running, as a send does, and answers once the answer is in, which can take a minute or more.
- `chat.permissions` reads the allow, ask and deny rules from the settings files Claude reads in the chat's folder (the same one the desktop's `/permissions` dialog edits, a stream's worktree when it has one). `sources` is one entry per file, most specific first: `{ kind, path, exists, allow, ask, deny, error? }`, where `kind` is `localSettings` (`.claude/settings.local.json`, not committed), `projectSettings` (`.claude/settings.json`) or `userSettings` (`~/.claude/settings.json`), `path` the file's absolute path on the desktop, and `error` set when the file exists but couldn't be read (it isn't edited then). A phone skips a source of a kind it doesn't know.
- `chat.permissions.update` adds or removes (`action`: `add` | `remove`) one `rule` (not blank, at most 2000 characters, trimmed by the desktop) in list `behavior` (`allow` | `ask` | `deny`) of source `kind`, as the dialog does, and answers with the sources read again. Adding a rule that is there, or removing one that isn't, changes nothing. A running session picks up the change on its own.
- The chat need not be open on this phone. For `chat.commands` and `chat.btw`, when it has no runtime yet, the desktop attaches one first, as for `chat.detail`.
- A desktop that implements these ops lists `"chat.commands"` in its features (§8.1). A phone against a desktop without it treats `/` like any other text.
- Errors: unknown tab, as §6.3 → `not-found`. A remote (SSH) project, whose settings live on the remote host, or a project with no local folder → `unsupported` for `chat.permissions` and `chat.permissions.update`, with a message to show. Missing or malformed params, a blank or too-long `question` or `rule`, or an unknown `kind`, `behavior` or `action` → `bad-request`. Claude failing to answer, or a settings file that can't be read or written → `internal`, with the reason as the `message`.

### 8.15 `task.land` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `task.land` | `{ taskId, action }` | `{ status, closed?, landing? }` |

The landing banner's buttons for a task with a worktree of its own (§4.4 `branch`, `landing`), as the desktop's banner has them. `action` is one of:
- `fix-with-agent`: sends the task's agent (its main tab when that is an agent, else its first agent tab) a prompt to resolve the conflict and continue the rebase; the landing becomes `fixing`. When the agent's turn ends with the rebase finished, the landing goes on by itself, ending the way it was asked for (`intent`): a `close` archives the task. With the rebase still stopped it is a `conflict` again. A chat tab is started if it isn't running; a terminal agent must be running (`internal` otherwise, with a message to show). An agent mid-turn answers `working`, and a landing whose conflict was resolved meanwhile goes on at once.
- `abort`: undoes a stopped rebase and clears the landing (also a `blocked` one). The task stays open, its branch back on its old base.
- `retry`: picks a stopped landing up again. A conflict resolved on the desktop (all files staged, or the rebase continued) goes on; one still unresolved answers `conflict` again. A `blocked` one tries the fast-forward again. A `close` that lands archives the task.
- `set-aside`: for a `blocked` landing only. The stream worktree's untracked files that the task brings in are moved into the desktop's set-aside folder (`<config dir>/set-aside/<folder>-<time>/`, paths kept, nothing deleted), then it retries as `retry` does. Files tracked and changed there still block. A desktop offers it only when the landing has `untracked`; an older desktop answers `bad-request`, so a phone shows the button only for a landing with `untracked`. Not blocked → `internal`.

The result's `status` is what came of it: `landed` (the stream took the task's commit), `updated` (an `update` finished its rebase), `nothing` (nothing was left to land), `aborted`, `fixing`, `conflict` or `blocked` (stopped again), or `working` (the task's agent is mid-turn; nothing happened). `closed: true` is present when a landing finished a close and the task went to Done. `landing` is the task's landing afterwards, present with `fixing`, `conflict` and `blocked`. A desktop sends only these statuses; a phone treats any other as a malformed answer. The task's new state also arrives in the next `inbox` event.

- A desktop that implements this op lists `"task.land"` in its features (§8.1), and sends `branch` and `landing` on tasks (§4.4).
- Errors: unknown or archived `taskId`, or a task in a project hidden from mobile → `not-found`. A task without a worktree of its own → `unsupported`. Missing `taskId` or an unknown `action` → `bad-request`. Nothing to retry or fix, the task already landing, an agent that can't be reached, or git failing → `internal`, with the reason as the `message`.

### 8.16 `queue.update`, `queue.run` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `queue.update` | `{ projectId, action, text?, streamId?, itemId?, toIndex?, on? }` | `{ itemId? }` |
| `queue.run` | `{ projectId, itemId }` | `{ taskId }` |

Project Home's queue (§4.4 `queue`), as the desktop's Queue block edits and runs it. `queue.update`'s `action` is one of:
- `add` `{ text, streamId? }`: puts a prompt at the end of the queue, for stream `streamId` (absent: `main`). The result's `itemId` is the new prompt's id.
- `edit` `{ itemId, text }`: replaces the prompt's text.
- `remove` `{ itemId }`: takes the prompt off the queue.
- `move` `{ itemId, toIndex }`: moves the prompt to position `toIndex` of the whole `queue` (clamped to its end). A phone moves a prompt only among its own stream's.
- `auto-run` `{ streamId, on }`: switches the stream's **Run next automatically**. On, the stream starts its next prompt whenever nothing its queue started is still running (at once when nothing is). Off means "stop after this one": the running task no longer holds anything up.

`text` is not blank and at most 32000 characters, and is trimmed. Fields an action doesn't use are ignored. A `move` or `auto-run` that changes nothing changes nothing and still answers `{}`. Otherwise the desktop saves the change as a main-side projects commit and answers once it is made; the new queue arrives in the next `inbox` event.

`queue.run` takes the prompt off the queue and starts it as a new Claude chat task in its stream, the way `task.new` does (§8.4: its own worktree in a worktree stream, the desktop's last permission mode, a title made from the prompt in the background), whether or not the stream's auto-run is on. The stream then waits for that task (`queueTaskId`). The desktop answers once the task exists and its first prompt was sent; no window switches to it. When starting it fails before the task could start (its worktree can't be made), the prompt goes back to where it was.

- A desktop that implements these ops lists `"queue"` in its features (§8.1) and sends `queue`, `queueAutoRun` and `queueTaskId` (§4.4).
- Errors: unknown `projectId` or a project hidden from mobile, an `itemId` that isn't queued, or a `streamId` that isn't one of the project's open streams → `not-found`. `add` on a shell-command project, which runs one command and not Claude → `unsupported`. Missing `projectId`, an unknown `action`, or a field the action needs missing or malformed (a blank or too-long `text`, a negative `toIndex`, a non-boolean `on`) → `bad-request`. `queue.run` refused by the desktop (Claude turned off there, the project can't run chats, a queued prompt of that stream already starting) or its worktree failing → `internal`, with the reason as the `message`.

### 8.17 `chat.bash` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.bash` | `{ tabId, command }` | `{}` |

`!command` in the composer, as the desktop composer's bash mode runs it: the desktop runs `command` in the chat's shell (over SSH for a remote project), without starting a turn, and hands the command and its output to Claude with the next message. `command` is what follows the `!`, not blank and at most 32000 characters. The desktop answers once the command has started; it shows up in the chat as a `Bash` tool item whose `summary` starts with `! `, `running` until it finishes and then `done`, or `error` on a non-zero exit, with command and output as its `chat.detail`.

- The chat need not be open on this phone. When it has no runtime yet, the desktop attaches one first, as for `chat.detail`.
- A desktop that implements this op lists `"chat.bash"` in its features (§8.1). A phone against a desktop without it sends `!` text like any other.
- Errors: unknown tab, as §6.3 → `not-found`. Missing or malformed params, or a blank or too-long `command` → `bad-request`. A command that fails reports that in its item, not as an error.

### 8.18 `project.new` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `project.new` | `{ name }` | `{ projectId }` |

What the desktop's + → New project… does: the desktop makes a folder named `name` (trimmed, at most 255 characters) in its projects folder (a desktop's Settings → Sidebar → Projects folder; a DevTool server's is set from a paired desktop's Settings → Servers and is `~/code` until then), runs `git init` in it and adds a local project of that name for it, saved as a main-side projects commit at the end of the project list. It appears in the next `inbox` event with only its `main` stream; no window switches to it. The desktop answers once the project is saved.

- A desktop that implements this op lists `"project.new"` in its features (§8.1). A phone offers New project only for such a desktop.
- Errors: no projects folder set on the desktop → `unsupported`, with a `message` saying where to set it. A blank or too-long `name`, a name that can't be a folder name (`/`, `\`, `<`, `>`, `:`, `"`, `|`, `?`, `*`, control characters, `.` or `..`), or a folder of that name already there → `bad-request`, with the reason as the `message`. `git init` or the file system failing → `internal`; the empty folder is removed again and nothing is saved.

### 8.19 `stream.run`, `stream.logs` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `stream.run` | `{ projectId, streamId, action, commandId?, taskId? }` | `{}` |
| `stream.logs` | `{ projectId, streamId, commandId? }` | `{ text, truncated? }` |

A stream's app run, as the desktop's Run / Stop / Restart and its logs view. The run is the stream's `runCommand` (§4.4) started in the stream's folder (its worktree, or the project folder) in a terminal of its own that no task owns, through the user's login shell (`-l -c`), or `/bin/sh -c` over SSH for a remote project. A stream has at most one run. `stream.run`'s `action` is one of:
- `start`: starts the command. On a stream whose run is `running` it does nothing and answers `{}`.
- `stop`: sends Ctrl-C, and ends the process outright when it hasn't exited 3 seconds later. The run becomes `stopped`. On a stream with no running run it does nothing and answers `{}`.
- `restart`: `stop`, then `start` once the process has ended.

`commandId` (a desktop that lists `stream.run.commands`) picks one of the stream's `commands`; absent means its first. Each command has a run of its own, so several of a stream's commands can run at once; everything said here of "the run" is per command. `stream.logs` takes `commandId` the same way.

`taskId` (a desktop that lists `stream.run.task`) runs the command in that task's own worktree instead of the stream's folder; the task must be in the stream. A task without a worktree of its own works in the stream's folder, so it runs there. The stream still has one run: `start` with a `taskId` (or without one) while the run is `running` somewhere else stops it and starts it in the new place, and does nothing when it already runs there. `restart` without `taskId` keeps the run where it was. `stop` ignores `taskId`. Closing the task the run is in stops the run, and its `run` goes away.

The desktop answers once the action is done (the process started, or ended for `stop`); the new `run` arrives in the next `inbox` event. Archiving or deleting a stream stops its run, and its `run` goes away.

`stream.logs` returns the run's output so far, or the last run's once it ended: terminal escapes (colours, cursor moves, titles) removed, `\r\n` as `\n`, a line redrawn with `\r` (a progress bar) as it was last drawn, other control characters dropped. `text` is at most 200000 characters, the end of the output; `truncated: true` is present when the start was cut off. A stream that never ran answers `{ "text": "" }`. A phone asks again to follow the output; there is no event for it.

- A desktop that implements these ops lists `"stream.run"` in its features (§8.1) and sends `runCommand` and `run` (§4.4).
- Errors: unknown `projectId`, `streamId`, `commandId` (not one of the stream's commands; `stop` also takes the id of a removed command whose run still runs) or `taskId` (not a task of that stream), or a project hidden from mobile (§4.4) → `not-found`. Missing `projectId` or `streamId`, an unknown `action`, or an empty `commandId` or `taskId` → `bad-request`. `start` or `restart` failing (no run command set, the stream gone meanwhile, the shell or SSH connection failing) → `internal`, with the reason as the `message`.

### 8.20 `tasks` and `chat.task.stop` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.task.stop` | `{ tabId, taskId }` | `{}` |

What Claude runs beside the turn, as the desktop chat's task pill shows it: subagents, shells, workflows, monitors, MCP tasks, and command hooks still running. The chat view's status (§6.2, so `chat.open`'s view and every `evt chat`) carries `tasks`:

```ts
ChatViewTask = {
  id: string,                          // the CLI's task id, what chat.task.stop takes
  kind: 'subagent' | 'shell' | 'workflow' | 'monitor' | 'mcp' | 'hook' | 'other',
  description: string,
  status: 'running' | 'completed' | 'failed' | 'stopped',
  startedAt?: number, endedAt?: number,          // unix ms
  background?: true,
  command?: string,                    // shells, when it differs from description
  agentType?: string,                  // subagents ("Explore")
  detail?: string,                     // one line: the task's summary, or the tool it is running
  toolUses?: number, tokens?: number,
  workflow?: ChatViewWorkflow          // workflows, once the run reports progress
}
ChatViewWorkflow = {
  phases: [{ title, detail?, started?: true }],   // in order; declared ones the run hasn't reached lack started
  agents: [{ label, phase?: number,               // phase: index into phases
             state: 'queued' | 'running' | 'done' | 'failed' | 'skipped',
             startedAt?, durationMs?, tokens?, lastTool?, attempt? }],   // attempt: > 1 when retried
  moreAgents?: number                  // agents left out past the cap
}
```
- `tasks` lists running tasks, then ones that finished in the last 60 s, each group by `startedAt`. Tasks a subagent started are left out, as on the desktop. At most **20** tasks, and at most **100** agents per workflow: past that the desktop keeps queued, running and failed agents and then the latest finished ones, and says in `moreAgents` how many it left out. `description`, `command`, `detail`, an agent's `label` and `lastTool` are one line of at most **300** characters.
- `tasks` is sent whole, like the other status fields, but a change only to it goes out on the item throttle (§6.4), not at once: a workflow reports progress every few seconds.
- A phone hides a finished task 60 s after its `endedAt`, even without a new event, and counts elapsed time from `startedAt`.
- `hook` is a command hook that holds the agent, most often a Stop hook such as a security review that runs after the answer and can wake Claude with what it found. Its `id` starts `hook:`. It can't be stopped (`chat.task.stop` answers `{}` and a notice says so), and it leaves the list when it ends instead of lingering as finished.
- Forward compatibility: an unknown `kind` reads as `other`, an unknown `status` as `running` and an unknown agent `state` as `running`. Flags are `true` or absent, and an empty list means no tasks.

`chat.task.stop` is the pill's Stop: the desktop stops the task (the CLI's `stop_task`), which throws away its work. It answers once the CLI took the request; the task's new `status` comes with a later `evt chat`. A task that already ended answers `{}` and nothing happens.

- The chat need not be open on this phone. When it has no runtime yet, the desktop attaches one first, as for `chat.detail`.
- A desktop that implements this lists `"chat.tasks"` in its features (§8.1) and sends `tasks`. A phone shows the task list only for such a desktop.
- Errors: unknown tab, as §6.3, or a `taskId` the chat doesn't list → `not-found`. Missing or malformed params → `bad-request`. The CLI refusing or Claude not running → `internal`; the desktop also puts a notice in the chat.

### 8.21 `stream.commands.get`, `.set`, `.suggest` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `stream.commands.get` | `{ projectId, streamId? }` | `{ commands: [{ id, name, command }], inherited?: [{ id, name, command }] }` |
| `stream.commands.set` | `{ projectId, streamId?, commands: [{ id?, name, command }] }` | `{}` |
| `stream.commands.suggest` | `{ projectId, streamId? }` | `{ commands: [{ name, command }] }` |

The commands of §8.19 as the desktop edits them. Without `streamId` the list is the project's own (Project settings), which every stream runs. With `streamId` it is that stream's own (the stream's Commands…): one named like a project command (ignoring case) replaces it in that stream, the others are added. A phone edits `main`'s commands as the project's.

`stream.commands.get` answers the list in its order; with `streamId`, `inherited` is the project's commands (absent when there are none). Older data's single run command reads as a command named `run`, as in the inbox.

`stream.commands.set` replaces the list (an empty one clears it). Each `name` and `command` is trimmed, not blank, at most 60 and 2000 characters; at most 20 commands, and no two names equal ignoring case. An `id` that names a command already in that list keeps it, so its run (keyed by id) stays its run; any other command gets a fresh id. The desktop saves it as a main-side projects commit, so its windows show it, and answers once it is saved; the streams' new merged `commands` arrive in the next `inbox` event. A run whose command was removed keeps running until it is stopped (§8.19).

`stream.commands.suggest` is the editor's Suggest with Claude: the desktop runs the user's `claude` once, read-only, in the folder the commands would run in (the project folder, or the stream's) and answers what it suggests, told the commands saved in that list now and, for a stream other than `main`, the project's. Nothing is saved: the phone puts the suggestions in its rows and the user saves them. It can take up to about 3 minutes, so a phone waits that long for the answer.

- A desktop that implements these ops lists `"stream.commands"` in its features (§8.1).
- Errors: unknown `projectId` or `streamId` (not one of the project's open streams), or a project hidden from mobile → `not-found`. A shell-command project, which runs one command and no others → `unsupported`. `stream.commands.suggest` with Claude turned off on the desktop or on a remote (SSH) project → `unsupported`. Missing `projectId`, an empty `streamId` or `id`, a blank, too-long or repeated name, a blank or too-long command, or more than 20 commands → `bad-request`. Suggest failing (Claude not found, no usable answer, the time running out) → `internal`, with the reason as the `message`.
### 8.22 `tokens.usage` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `tokens.usage` | `{ projectId? }` | `{ today, scannedAt, projects: [{ projectId, rows, unavailable? }] }` |

The tokens the agents spent per project, as the desktop's Tokens card (Project page) and Token usage window count them: the desktop reads the Claude Code, Codex, Pi, Antigravity CLI and Mistral Vibe session files that ran in the project's folder or one of its worktrees (a project nested in another's folder counts its own sessions, not the outer one), and sums them per day, agent and model. With `projectId` the result has that one project; without it, every project the phone sees (§4.4), in no particular order.

```ts
TokensUsageRow = {
  day: string,              // YYYY-MM-DD on the desktop's clock
  agent: string,            // 'claude' | 'codex' | 'pi' | 'agy' | 'vibe'; a phone shows any other as it came
  model: string,            // as the agent wrote it ("claude-opus-5-5"), "unknown" when it named none
  input: number,            // fresh input, not read from the prompt cache
  output: number,
  cacheRead: number,
  cacheWrite: number
}
```
- `today` is the desktop's own day. A phone counts its ranges back from it, not from its own clock: Today is `day == today`, 7 and 30 days are the last 7 and 30 days up to `today`, All time is every row.
- Rows from the last **30** days (`today` and the 29 before) come one per day, agent and model. Older days are summed into one row per agent and model, dated with the earliest day it covers, so All time stays right and the answer small. A phone draws its daily chart from the last 30 days only.
- `scannedAt` (unix ms) is when the desktop last read the session files. It skips unchanged files, and reads again for a request more than 30 s after the last read.
- `unavailable: true` (with `rows: []`) marks a project whose sessions the desktop can't read: an SSH project (they are on the remote host) or a shell-command project (it runs no agent). A phone says "Not counted" for it rather than zero. A project with nothing spent yet has `rows: []` and no flag.
- A DevTool server answers for its own projects. A desktop's phone never sees a server's projects (they aren't in the desktop's inbox); a phone paired with the server asks the server, which reads the sessions on its own disk.
- The desktop keeps its tallies after an agent deletes old session files, so history goes back to when the desktop first read them, or as far as the agents kept it before that.
- A desktop that implements this op lists `"tokens.usage"` in its features (§8.1). A phone shows token usage only for such a desktop. There is no event for it: a phone asks again to refresh.
- Errors: a `projectId` that is unknown or names a project hidden from mobile → `not-found`. An empty or non-string `projectId` → `bad-request`. Reading the session files failing → `internal`.

### 8.23 `chat.search` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.search` | `{ tabId, query }` | `{ matches: [{ itemId, count }], total }` |

Find in a chat thread, as the desktop's Cmd+F in a chat tab: the desktop searches every item of the chat, including the ones before the phone's window (§6.5) and what an item shows only in its `chat.detail` (a tool call's input and output, a `!command`'s output). `query` is matched literally and case-insensitively; it is not blank and at most 200 characters. `matches` lists the items that contain it, oldest first, each with how many times (`count` ≥ 1); `total` is the sum. An item's text is a user item's text, a text or thinking item's full text (not the capped `preview`), a notice's text, and a tool item's `summary`, then its input and result as the desktop's tool row shows them when opened.

- At most the newest **5000** matching items are listed; `total` still counts every match.
- A phone loads the items it doesn't have with `chat.earlier` to go to an older match.
- The chat need not be open on this phone. When it has no runtime yet, the desktop attaches one first, as for `chat.detail`.
- A desktop that implements this op lists `"chat.search"` in its features (§8.1). A phone offers search in a chat only for such a desktop.
- Errors: unknown tab, as §6.3 → `not-found`. Missing or malformed params, or a blank or too-long `query` → `bad-request`.

### 8.24 Queue or steer: `chat.send` `mode`, `chat.queue` (phone → desktop `req`)

A message sent while a turn runs can do one of two things, as in the desktop composer:

- **steer**: it goes into the running turn now, and the agent reads it at its next step (Claude through its streaming input, Codex with `turn/steer`, Pi with `streamingBehavior: "steer"`). This is what every `chat.send` did before this section, and what one without `mode` still does.
- **queue**: the desktop holds it and sends it by itself, as the next message, when the turn ends. Queued messages go out one per turn, oldest first. A turn that Stop or a failure ended holds the queue: nothing more goes out until the user sends one now, removes it, or another turn runs to its end.

`chat.send` takes `mode?: 'queue' | 'steer'`. With no turn running both send at once. Another value → `bad-request`.

The view (§6.2) and every `evt chat` (§6.4) carry the queue as a status field, sent whole and flushed at once like `prompts`:

```ts
ChatViewQueued = {
  id: string,          // the desktop's id for it, stable while it waits
  text: string,        // capped at 16000 chars like a user item's text
  images?: number      // pictures that go with it; absent = none
}
```

| op | params | result |
|---|---|---|
| `chat.queue` | `{ tabId, id, action: 'edit' \| 'remove' \| 'send', text? }` | `{}` |

- `edit` replaces the message's text with `text` (required, not blank, at most 32000 chars). Its pictures stay.
- `remove` drops it.
- `send` takes it out of the queue and sends it now: into the running turn (steer), or as the next message when none runs. Like a `chat.send` from this phone, the turn it starts is the phone's for the `done` push (§7.6). A desktop sends no `done` push while messages are still queued: the work goes on.
- The chat need not be open on this phone; the desktop attaches a runtime first, as for `chat.detail`.
- A desktop that takes `mode` and answers this op lists `"chat.queue"` in its features (§8.1). A phone offers the choice only for such a desktop; against an older one every mid-turn message steers, as before.
- Errors: unknown tab, as §6.3 → `not-found`. An `id` no longer queued (sent, removed, or the chat closed) → `gone`. Missing or malformed params, an unknown `action`, or an `edit` without a usable `text` → `bad-request`.

### 8.25 `schedule.update`, `schedule.run` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `schedule.update` | `{ projectId, action, scheduleId?, name?, prompt?, every?, unit?, streamId?, startAt?, paused? }` | `{ scheduleId }` |
| `schedule.run` | `{ projectId, scheduleId }` | `{ taskId }` |

A project's schedules (§4.4 `schedules`), as the desktop's Schedules card edits and runs them. `schedule.update`'s `action` is one of:
- `add` `{ name, prompt, every, unit, streamId?, startAt? }`: a new schedule. `startAt` (Unix ms) is its first run; absent, one period from now. `streamId` absent: `main`. The result's `scheduleId` is the new schedule's id.
- `edit` `{ scheduleId, name?, prompt?, every?, unit?, streamId?, startAt? }`: changes what is given. `streamId: null` puts its runs back in `main`. A changed `every`, `unit` or `startAt` moves the next run to the first one after now.
- `pause` `{ scheduleId, paused }`: pauses or resumes it. Resumed, it skips the runs it slept through.
- `remove` `{ scheduleId }`: deletes it. Runs already started are left alone.

`name` is not blank and at most 120 characters, `prompt` not blank and at most 32000, both trimmed. `every` is a whole number of at least 1 (and at most 720 hours, 365 days or 52 weeks); `unit` is `hour`, `day` or `week`. Fields an action doesn't use are ignored. The desktop saves the change as a main-side projects commit and answers once it is made; the result arrives in the next `inbox` event.

`schedule.run` starts a run now, outside the schedule, the way a scheduled run starts: a new Claude chat task in the schedule's stream named after the schedule and the day, in the schedule's permission mode (else `auto`), getting a worktree of its own or waiting its turn like an agent-started task when another agent works in its folder. The next scheduled run stays where it was. The desktop answers once the task exists and its first prompt was sent; no window switches to it.

- A desktop that implements these ops lists `"schedules"` in its features (§8.1) and sends `schedules` and `scheduled` (§4.4).
- Errors: unknown `projectId` or a project hidden from mobile, an unknown `scheduleId`, or a `streamId` that isn't one of the project's open streams → `not-found`. `add` in a project that can't have schedules (SSH, server, shell-command or hidden ad-hoc projects) → `unsupported`. Missing `projectId`, an unknown `action`, or a field the action needs missing or malformed → `bad-request`. `schedule.run` refused by the desktop (Claude turned off there, the folder gone, a run of that schedule already starting) or its worktree failing → `internal`, with the reason as the `message`.

### 8.26 Tasks started by another task (`task.children`)

An agent DevTool runs can start tasks of its own (DevTool's MCP `start_task`). Such a task lives under the task that started it, as the desktop Inbox shows it, and finishing wakes that task's agent with a message. On the wire:

- `parentTaskId` (§4.4 task) names the open task of the same project that started this one. It is absent once that task is closed (or for a task nobody started): the task is then a row of its own. A phone ignores a `parentTaskId` it can't find in the project's `tasks`.
- `children: { total, done, working, needsYou }` is on a task that started others: `total` counts every one, closed ones included; `done` the closed ones and those finished and idle; `working` those still at it (or waiting for tasks of their own); `needsYou` those waiting on the user. A phone shows "2 of 3 done".
- `waiting: true` is on a task whose own agent is quiet (`status` is not `working` or `attention`, its landing hasn't stopped) while `children.working` > 0. It is not idle: the desktop lists it under Working ("Waiting on 2 tasks"), a snooze notwithstanding, and so does a phone.
- A phone nests each task under its parent's row, and a parent with a task under it that needs the user moves to Needs you. Every row action works on a nested task as on any other.
- `task.close` (§8.7) takes `children: "stop" | "keep"`: what happens to the open tasks it started (grandchildren included) once the close goes ahead. `stop` stops and closes them without landing (a task with a worktree of its own keeps its branch, its work committed); `keep`, or absent, leaves them running as top-level tasks. A phone asks the user when the task's `children.working` > 0. A bad value is `bad-request`.
- A desktop that implements this lists `"task.children"` in its features (§8.1). An older phone ignores the fields and shows every task as a row of its own.

### 8.27 `chat.fork` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.fork` | `{ tabId, itemId }` | `{ taskId, name, sharesFolder? }` |

Fork a chat at one of its agent's messages, as the Fork button on a desktop chat message does: the desktop adds a sibling task in the same stream, named after the task with ` (fork)` (` (fork 2)`, … for later forks), whose Claude conversation is the chat's up to and including the `text` item `itemId`. Its worktree starts from the task's files as they are now, uncommitted changes included; when the task can't have a worktree of its own (a folder that isn't a git repository, an older worktree stream) the fork works in the same folder and the result says `sharesFolder: true`. The fork is idle: nothing is sent, and it shows in the inbox like any other task. The phone stays where it is.

- Only `text` items that carry `forkable: true` can be forked: finished replies of a Claude chat that are in its transcript. A streaming item never has it.
- The fork gets the chat's permission mode, a model picked in it, and its effort.
- A desktop that implements this op lists `"chat.fork"` in its features (§8.1) and marks `forkable` items. A phone against a desktop without it offers no Fork.
- Errors: unknown tab, or an item that isn't a forkable `text` item → `not-found`. Missing or malformed params → `bad-request`. A fork the desktop can't make (a project on another machine, a worktree git refused) → `internal`, with the reason as the message.

### 8.28 `chat.plugins`, `chat.plugins.change` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.plugins` | `{ tabId, query? }` | `{ installed, available, availableCount }` |
| `chat.plugins.change` | `{ tabId, action, pluginId, scope? }` | `{ reloaded?, pluginErrors? }` |

`/plugins` in a Claude chat, as the desktop's plugin sheet has it. The desktop runs `claude plugin …` with the user's own `claude`, in the chat's folder (a task's worktree when it has one), so the project and local scopes are that folder's.

- `chat.plugins` lists the plugins installed for the chat's folder, as `installed`: `{ id, name, marketplace, version?, scope, enabled, notes? }`, where `id` is `name@marketplace`, `scope` is `user`, `project` or `local`, or one the phone cannot change (`managed`, `synced`, or one this spec doesn't know), and `notes` are the CLI's warnings to show (a plugin another one shadows). Project and local installs of other folders are left out. The same plugin can be there in two scopes.
- `available` is the marketplace search: at most 50 plugins `{ id, name, marketplace, description?, installCount?, installed? }`. Without `query` (or with a blank one), the most installed first; with one (at most 200 characters), names that equal it first, then names that start with it, names that contain it, and descriptions that contain it, case-insensitively, each group most installed first. A search also finds installed plugins, which carry `installed: true`. `description` is at most 500 characters. `availableCount` counts all the marketplace plugins before the search. The desktop may keep the list for a minute, so a phone can search as the user types.
- `chat.plugins.change` runs one `claude plugin` change: `action` is `install` (in `scope`: `user` when absent), `uninstall`, `enable` or `disable` (in `scope` when present, else the CLI picks). `pluginId` is not empty and at most 300 characters. The desktop answers once the change is done, which can take a minute for an install that clones a repository. A plugin that needs a marketplace command run to install is refused (`internal`): the CLI shows that command only in a terminal.
- After a change the desktop reloads the plugins into the chat's running session. `reloaded: true` says it did, and `pluginErrors` counts plugins that failed to load in that reload. Without `reloaded` the chat isn't running, and the change applies from its next message.
- A desktop that implements these ops lists `"chat.plugins"` in its features (§8.1). A phone against a desktop without it shows `/plugins` as terminal-only.
- Errors: unknown tab, as §6.3 → `not-found`. A Pi or Antigravity chat, a Codex chat on a desktop without `"chat.plugins.codex"` (§8.33), a remote (SSH) project, whose plugins live on the remote host, or a project with no local folder → `unsupported`, with a message to show. Missing or malformed params, a `query` over 200 characters, an unknown `action` or `scope`, or a `pluginId` that is empty, too long or not a plugin id → `bad-request`. `claude` failing (a plugin not found, a marketplace that can't be fetched, a list that doesn't parse) → `internal`, with its reason as the `message`.

### 8.29 `stream.push.status`, `stream.push` (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `stream.push.status` | `{ projectId, streamId }` | `{ branch, remote?, upstream?, ahead, behind }` |
| `stream.push` | `{ projectId, streamId }` | `{ status, message, upstream?, commits? }` |

Pushing a stream's branch to its remote, as the desktop stream menu's **Push**. A stream is a branch (its worktree's, or for `main` whatever branch the project folder has checked out), and tasks land into it, so the stream is what is pushed; a task's own branch never is.

- `stream.push.status` says where the branch stands, compared with the remote-tracking refs as last fetched (nothing is fetched, so it is quick and works offline). `branch` is the local branch. `remote` is where a push goes: the branch's upstream remote, else `remote.pushDefault`, else `origin`, else the only remote; absent when the repo has none, and then there is nothing to push to. `upstream` (`origin/master`) is absent while the branch was never pushed. `ahead` counts commits the remote lacks (for a branch never pushed: those on no branch of `remote`), `behind` commits of `upstream` the branch lacks. Both are non-negative integers.
- `stream.push` pushes the branch to its upstream, or to `remote` under its own name and sets that as the upstream. It is never forced. git runs without prompts, so missing credentials fail at once. The desktop answers once git has finished (at most two minutes). `status` is `pushed` (with `upstream` and `commits`, how many the remote lacked), `nothing` (the remote had it all; with `upstream`), `rejected` (the remote has commits the branch doesn't: take them in first), `auth` (git couldn't log in), `no-remote` or `failed`. `message` is a line to show as it is, for every status. A push that fails is still a result, not an error. A desktop sends only these statuses; a phone treats any other as a malformed answer.
- A desktop that implements these ops lists `"stream.push"` in its features (§8.1). A phone shows Push in a stream's menu only for such a desktop, and only when `stream.push.status` answered with a `remote`, labelled with `ahead` ("↑3") when it is above 0.
- Errors: unknown `projectId` or `streamId`, or a project hidden from mobile → `not-found`. Missing or malformed params → `bad-request`. A shell-command or SSH project, or a stream whose folder is not on a git branch (`stream.push.status` only) → `unsupported`, with a message to show. A second `stream.push` of the same stream while one runs answers `{ status: "failed" }`.

### 8.30 Project moves (`project.move`, no ops)

A desktop moves a whole project between itself and its DevTool servers, or from one server to another (Move to… on the desktop; the hosts' side is SERVER.md §14). The phone only shows it: it starts, stops or cancels no move. Two inbox fields (§4.4) carry it:

- `moving: true` on a project: this host froze the project for a move away from it. Every host sends it, a server too, so a phone paired straight with a server's source project still sees it moving. Nothing new starts in it until the move ends: `task.new`, `queue.run`, `schedule.run`, `chat.send` and the like are refused with a message to show (`task.new`: `unsupported`, "This project is moving to another host; nothing new starts in it until the move ends."), and a phone doesn't offer New task there. Ops that would change the project are refused the same way (`unsupported`, same message), since the move packed it when it froze and a change after that would be lost on the target: `stream.new`, `task.close`, `task.land`, `queue.update`, `schedule.update`, `stream.commands.set`, the `project.secrets` changes (§8.32), and `stream.run` start/restart (stop still works). The flag goes when the move is cancelled (the project stays) or done (the project leaves this host's inbox).
- `moves` (top level, a desktop only): every move the desktop drives that its own Inbox still shows, oldest first, whichever hosts it is between, so it may name a project that is in no inbox the phone has (a server's, or one on its way). A move of a project hidden from mobile is left out. Each entry is `{ id, projectId, projectName, from, to, state, percent?, working?, message?, updatedAt }`:
  - `from` and `to` are host names: "This Mac" for the desktop itself, else the server's name. `projectName` is the project's name as the move knows it.
  - `state` is `waiting` (for working tasks to finish their turn; `working` counts them), `packing`, `sending` (`percent` of the bytes), `applying` (the target sets it up; `percent` of its steps), `switching`, `paused` (a host went offline, the transfer broke, or the desktop restarted; `message` says why; the desktop resumes it, or the user does on the desktop), `done`, `failed` (`message` is the error; the source runs again unless the desktop says otherwise) or `cancelled`. A receiver keeps an unknown `state` as a string and shows it as moving.
  - `percent` is a whole number from 0 to 100, present only while there is a count to show. `message` is one line, at most 1000 characters.
  - A `failed` or `cancelled` move stays until the user dismisses it on the desktop. A `done` one also goes by itself 24 hours after it finished, or once its old folder is deleted while it offers nothing else (no Run install).
- A phone matches a move to a project by `projectId` across all its hosts (a project keeps its id when it moves) and shows it where it shows the project: "Moving to Lab — 45%", "Move to Lab paused", "Move to Lab failed: …", "Moved to Lab". A move whose project it can't find shows only in its Inbox. Without a `moves` entry a `moving` project reads "Moving…".
- A host that sends these fields lists `"project.move"` in its features (§8.1). A phone ignores them from a host that doesn't.

### 8.31 Draft tasks (`task.draft`, `task.draft.start`)

An agent can propose a task instead of starting it (DevTool's MCP `start_task` with `draft`): the task exists with its first prompt written but not sent, no agent running and no worktree, until the user reviews the prompt, edits it if they like, and starts it. The proposing agent is never told how it goes.

- `draft: { prompt, agent, model?, autopilot?, proposedBy?, at }` (§4.4 task) is on such a task: the prompt as the agent wrote it (at most 20000 characters), the agent that will do it (`claude`, `codex`, `pi`; keep an unknown one as a string), the model it starts on (absent: the agent's default), whether it starts on Autopilot, the name of the task whose agent proposed it, and when. Its `status` means nothing while `draft` is there.
- The desktop lists drafts in their own Inbox group, Drafts, newest first by `at`, after everything else; a phone does the same. A draft is never unread, and isn't nested under the task that proposed it.
- Opening a draft shows its prompt in an editable box with Start and Discard. Discard is `task.close` (§8.7); the draft goes to Done unstarted.

| op | params | result |
|---|---|---|
| `task.draft.start` | `{ taskId, prompt }` | `{}` |

Starts the draft with `prompt` (the draft's, as the user left it; 1 to 20000 characters): `draft` goes, Autopilot comes on when the draft asked for it, and the task starts as any agent's task does: in a worktree of its own when it gets one, else where it is, or queued behind an agent already at work in its folder (§8.4 `start`). The answer comes once the prompt is sent or queued, or after about 10 seconds when its worktree isn't ready yet (§8.37).

- Errors: unknown task, or one that is no longer a draft → `not-found`. Missing or malformed params, an empty or overlong prompt → `bad-request`. A start the desktop can't make (a project on another machine, a worktree git refused; the task stays a draft) → `internal`, with the reason as the message. A moving project (§8.30) → `unsupported`.
- A desktop that sends `draft` and answers this op lists `"task.draft"` in its features (§8.1). An older phone shows a draft as an idle task that never ran.

### 8.32 Project secrets (`project.secrets`, `secret.answer`)

A project's secrets are named **values** (each becomes an env var in every process of the project's tasks) and whole **files** (written to a `target` in the project, `.env.local`, or in home, `~/.aws/credentials`). They live encrypted on the host that owns the project, and every task of the project gets them; one flagged **Confirm each use** reaches a task only after the user allows it for that task. The phone edits them **write-only**: names, kinds, targets, sizes and flags come back, never a value. Each host answers for its own projects; a phone reaches a server's projects by pairing with that server (§12 of SERVER.md).

| op | params | result |
|---|---|---|
| `project.secrets.list` | `{ projectId }` | `{ secrets: [{ name, kind, target?, confirm, size, savedAt, savedBy? }], canSave, settings: { deliver, confirmNew } }` |
| `project.secrets.setValue` | `{ projectId, name, value, confirm? }` | `{ secret }` |
| `project.secrets.setFile` | `{ projectId, name, target, content, confirm? }` | `{ secret }` |
| `project.secrets.delete` | `{ projectId, name }` | `{}` |
| `project.secrets.setConfirm` | `{ projectId, name, confirm }` | `{}` |
| `project.secrets.importCandidates` | `{ projectId }` | `{ candidates: [{ path, target, name, size, tooBig }] }` |
| `project.secrets.import` | `{ projectId, picks: [{ target, name? }] }` | `{ imported: [secret], errors: [{ target, error }] }` |

- `kind` is `value` or `file`; `target` is a file's. `size` is bytes, `savedAt` Unix ms, `savedBy` the device or host that saved it, when known.
- `canSave` is false when the host can't encrypt now (a desktop whose keychain refuses): adding fails, the list still shows. `settings` are the host's switches, **Give tasks their project's secrets** (`deliver`) and **Confirm each use for new secrets** (`confirmNew`); the phone shows them read-only (they are changed on the desktop).
- `setValue`: `name` is an env var name, upper case (`^[A-Z_][A-Z0-9_]*$`, at most 128); a lower-case name only replaces one that exists (an agent's `request_secret` saved it). `value` is 1 to 65536 characters. Saving a name that exists replaces it.
- `setFile`: `content` is the file, base64 (standard alphabet, padded), at most 1 MiB decoded. `target` is `~/…` or a path inside the project, never another absolute path, `..` or `.git`. `name` is a slug (`aws-credentials`, `^[a-z0-9][a-z0-9._-]*$`, at most 64); the desktop suggests one from the target.
- `confirm` (both sets): Confirm each use; absent takes the host's `confirmNew` for a new secret and keeps a replaced one's flag.
- `importCandidates` lists files on the project's host worth importing: `~/.aws/*`, `~/.kube/config`, `~/.docker/config.json`, `~/.npmrc`, `~/.netrc`, gcloud's application default credentials and the project folder's git-ignored `.env*` files. `tooBig` ones (over 1 MiB) are listed but refused. `import` reads the picked ones on the host (nothing passes through the phone) and saves each as a file secret; one that fails is in `errors` and the rest are saved.
- A change reaches tasks' new processes; running ones keep the env they started with. Files are rewritten in running tasks' folders at once.
- Errors: unknown `projectId` or a project hidden from mobile → `not-found`. An SSH project (its tasks run on another machine) → `unsupported` for every op but `list`, which answers an empty list. A moving project (§8.30) → `unsupported` for the five that change something. A name or target the host refuses, an unknown name for `delete`/`setConfirm`, a full project (200 secrets), or the host unable to encrypt → `bad-request`, with the reason as the message. Missing or malformed params (an empty name or value, content that isn't base64, an empty `picks`) → `bad-request`.

**Prompts.** The inbox (§4.4) carries this host's open secret prompts as `secrets` (top level, oldest first, absent when there are none), each `{ id, kind, projectId, taskId, name, reason, file?, target?, saved?, canRemember?, createdAt }`. A prompt of a project hidden from mobile is left out.

- `kind: "approve"`: a secret flagged Confirm each use waits to be given to the task. `target` is a file secret's target. The answer is Allow or Deny; an approval is remembered for the task's life.
- `kind: "value"`: an agent's `request_secret`. `reason` is the agent's, `file` where the value is written (relative to the task's folder), `saved: true` when the project has a value under `name` already, `canRemember: false` when the host can't keep it now.

| op | params | result |
|---|---|---|
| `secret.answer` | `{ requestId, answer }` | `{}` |

`answer` is `{ kind: "allow" }` or `{ kind: "decline" }` for an approval; `{ kind: "value", value, remember? }` (`value` 1 to 65536 characters, `remember` default true: keep it as a project secret), `{ kind: "saved" }` (use the saved value) or `{ kind: "decline" }` for a value prompt. The prompt goes from the next inbox; the desktop's windows close it too. The value is never logged, echoed or sent anywhere but the task.

- Errors: unknown or already answered `requestId`, or one of a hidden project → `not-found`. An answer of the wrong kind (a value for an approval, Allow for a value) or a saved value that can't be read → `bad-request`; the prompt stays open.
- A phone shows each prompt in its Inbox, leading with the project: an approval with **Allow** and **Deny**, a value prompt with **Enter…** (a masked field and **Remember**, on by default) and **Use saved** when `saved`. Against a host without `secret.answer` the task's activity still says "Needs secret NAME. Answer on desktop".
- A host that answers the `project.secrets.*` ops lists `"project.secrets"` in its features (§8.1); one that sends `secrets` and answers `secret.answer` lists `"secret.answer"`.

### 8.33 Codex chats: `chat.codex.permissions`, and `chat.plugins` for Codex (phone → desktop `req`)

| op | params | result |
|---|---|---|
| `chat.codex.permissions` | `{ tabId }` | `CodexPermissions` |
| `chat.codex.permissions.update` | `{ tabId, change }` | `CodexPermissions` |

`/permissions` in a Codex chat, as the desktop's dialog has it. Codex has no allow/ask/deny rules (§8.14's `chat.permissions` answers `unsupported` for it): what it may do is the chat's mode (a sandbox and when Codex asks, `chat.settings`' Codex modes), who reviews its approval requests, and the workspace sandbox's network access and extra writable folders.

```ts
CodexPermissions = {
  mode: string,                        // read-only | ask | ask-review | auto | full-access
  reviewer: 'user' | 'auto_review',    // who answers approval requests: you (cards) or Codex's review agent
  networkAccess: boolean,              // in the workspace sandbox (ask, auto)
  writableRoots: string[],             // writable besides cwd, absolute
  cwd: string,                         // the chat's folder, always writable in the workspace sandbox
  profile?: string,                    // a named permissions profile used instead of the mode's sandbox
  profiles: [{ id, description?, allowed }],   // named profiles from the user's config.toml
  locked: string[],                    // settings an admin fixes: approvals_reviewer, sandbox_workspace_write.network_access, sandbox_workspace_write.writable_roots
  summary?: string,                    // one line: what Codex reports the thread runs with
  configPath?: string                  // the config file save-defaults writes
}
change =
  | { kind: 'mode', mode } | { kind: 'reviewer', reviewer } | { kind: 'network', enabled: boolean }
  | { kind: 'writable-root', path, action: 'add' | 'remove' } | { kind: 'profile', profile: string | null }
  | { kind: 'save-defaults' }
```

- Every change but `save-defaults` applies to the chat's running thread at once and to its later turns, and lasts while the chat's process runs; `mode` is the same as `chat.settings`' `mode`. `save-defaults` writes the reviewer, network access and writable folders to the user's Codex config for new chats. Both answer with the permissions read again. An unknown `reviewer` in a result reads as `user`; a phone ignores `locked` names it doesn't know.
- `path` is absolute, not blank and at most 4096 characters; a relative one → `bad-request`. `profile: null` (or absent) goes back to the mode's sandbox.
- `chat.plugins` and `chat.plugins.change` (§8.28) also answer for a Codex chat on a desktop that lists `"chat.plugins.codex"`: Codex's own plugins, in the same shapes. Every installed plugin's `scope` is `user` (Codex installs per user), `installCount` is absent, and `available` searches the local marketplaces and then OpenAI's plugin catalog. `chat.plugins.change` ignores `scope` and never answers `reloaded`: a change applies from the chat's next message.
- `chat.commands` lists `permissions` and `plugins` first for a Codex chat, both `terminalOnly: true` so a phone without this section doesn't send them to Codex as text; a phone with it runs them itself.
- The chat need not be open on this phone. When it has no runtime yet, the desktop attaches one (starting Codex) first.
- Sub-agents and background terminals of a Codex chat come with §8.20's `tasks` (`subagent` and `shell`), and `chat.task.stop` stops them: a sub-agent's turn is interrupted and the commands it left running end; a terminal is terminated.
- A desktop that implements these lists `"chat.codex.permissions"` and `"chat.plugins.codex"` in its features (§8.1). A phone shows the Codex sheets only for such a desktop.
- Errors: unknown tab, as §6.3 → `not-found`. A chat that isn't Codex, or a remote (SSH) project → `unsupported`, with a message to show. Missing or malformed params, an unknown change `kind`, `reviewer`, `action` or mode → `bad-request`. Codex failing (a config that can't be written, a profile it refuses) → `internal`, with its reason as the `message`.

### 8.34 DevTool HTML artifacts (`chat.artifact`, phone → host)

Hosts advertising `chat.artifact` include `artifact: { key, title }` on completed DevTool HTML tool items. The key is `local-` followed by 48 lowercase hex digits and is stable within a tab across same-title revisions. Localhost previews and third-party artifacts are excluded.

The phone requests `{ tabId, itemId, known? }`. The host resolves the item in the permitted chat and reads its current document. No URL or path is accepted from the phone. The result is `{ digest, data? }`, where `digest` is the lowercase SHA-256 hex of the UTF-8 HTML (at most 512 KiB) and `data` is its base64 encoding, omitted when `known` matches. Missing or ineligible items return `not-found`. A new tool item for the same key prompts revalidation.

The phone caches the latest document and thumbnail alongside the chat. Selections are untrusted local drafts and reach the host only through an explicit `chat.send`.

### 8.35 Inbox folders (`folders`, `folder.update`)

The desktop's Inbox can group tasks of any project in folders the user makes. Folders belong to the host's own data, like pins.

- `folders: [{ id, name, taskIds, collapsed? }]` (§4.4) lists them in their order. A task is in one folder at most; `taskIds` is in the order the tasks were filed, and is empty for a folder with nothing in it. The field is absent when there are none.
- A desktop's folder may hold tasks of its DevTool servers' projects. Those ids are in `taskIds` and the tasks are in the server's own inbox, when the phone is paired with it. A phone ignores an id no inbox of its hosts has.
- A task in a project hidden from mobile is left out of `taskIds`, wherever the project lives, and a folder holding only such tasks is not sent at all.
- `collapsed: true` is present while the folder is folded in the desktop's column. A phone may start from it; opening or closing a folder on the phone stays on the phone.
- A task in a folder stays there in every state: a phone lists it in its folder, not in its group, also when it needs the user, and marks the folder with the most urgent state in it (needs you, then unread, then working). A snoozed task is with the snoozed ones until it wakes. Tasks another listed task started (§8.26) stay under that one.

| op | params | result |
|---|---|---|
| `folder.update` | `{ action: "add", name, taskIds? }` | `{ folderId }` |
| | `{ action: "rename", folderId, name }` | `{ folderId }` |
| | `{ action: "remove", folderId }` | `{ folderId }` |
| | `{ action: "file", taskId, folderId? }` | `{ folderId? }` |

- `add` makes a folder at the end of the list and moves `taskIds` (at most 100) into it. `rename` gives it another name. `remove` takes the folder away and keeps its tasks, which go back to their groups. `file` moves the task to the end of `folderId`, out of the folder it was in; without `folderId` it takes it out of any.
- Names are put on one line (trimmed, whitespace collapsed) and are 1 to 60 characters. An edit that changes nothing still answers. The desktop saves the change as a main-side projects commit, and the new list arrives in the next `inbox` event.
- A task may be one of the host's own or, on a desktop, one of its servers'. A phone paired with both a desktop and a server keeps a server's task in the desktop's folders, so that the desktop shows them too; a server lists the feature for phones with no such desktop.
- Errors: an unknown folder (or one that isn't sent), an unknown or archived task, or a task in a project hidden from mobile → `not-found`. An unknown `action`, a missing id or a blank or overlong name → `bad-request`.
- A host that sends `folders` and answers this op lists `"folders"` in its features (§8.1).

### 8.36 Task titles (`task.titles`, `task.rename`)

| op | params | result |
|---|---|---|
| `task.titles` | `{ taskId }` | `{ titles }` |
| `task.rename` | `{ taskId, name }` | `{}` |

- `task.titles` reads the task's conversation and answers up to three titles to pick from, best first, none of them the name it has. It changes nothing. Asking again gives others. It runs Claude on the host, so an answer can take about 30 seconds.
- `task.rename` names the task: `name` is put on one line and is 1 to 200 characters. It needs no Claude. The new name arrives in the next `inbox` event.
- Errors: an unknown or archived `taskId`, or a task in a project hidden from mobile → `not-found`. `task.titles` with Claude turned off on the desktop → `unsupported`; when nothing was said in the task yet, or Claude gave no usable title → `internal`, each with a message to show. `task.rename` in a moving project (§8.30) → `unsupported`. Missing or malformed params → `bad-request`.
- A host that answers both lists `"task.titles"` in its features (§8.1).

### 8.37 A task's worktree being made (`task.worktree`, `task.worktree.cancel`)

A task's worktree (§11) can take a while: git writes every file, then the repo's setup runs. There is no time limit on git.

- `worktree: { state, percent?, cancelling?, error? }` (§4.4 task) is there meanwhile. `state` is `creating` (git writes the files; `percent` is how many of them are there, in steps of 5, absent until git says), `setup` (the repo's setup commands run) or `failed` (git couldn't; `error` is its reason, at most 1000 characters). A receiver keeps an unknown `state` as a string and shows nothing for it. `cancelling: true` is present once a cancel is on its way. The field is absent when the worktree is ready and when the user cancelled it.
- The task's chat starts when the worktree is ready, so a phone shows the progress instead of the chat while `state` is `creating` or `setup`.
- When the worktree of a task the phone started (`task.new`, already answered) fails or is cancelled, the task becomes a draft (§8.31) with its prompt, ready to start again; pictures sent with the prompt are not kept. A draft whose start fails or is cancelled is a draft again. A failure within `task.new`'s wait is that op's error, and leaves no task.

| op | params | result |
|---|---|---|
| `task.worktree.cancel` | `{ taskId }` | `{}` |

While `creating`, git stops, and the half-made folder and the new branch are deleted; a branch that was there before stays. While `setup`, only the setup stops: the worktree stays and the task starts. It answers at once; the outcome comes in the next `inbox` events.

- Errors: an unknown task, or one whose worktree isn't being made (any more) → `not-found`. Missing or malformed params → `bad-request`.
- A desktop that sends `worktree` and answers this op lists `"task.worktree"` in its features (§8.1).

## 9. Version 2: streams

The desktop moved from Project › Task › Tab to **Project › Stream › Task**: a stream is a line of work (`main`, `0.5.0`, `bugfixes`) that owns the worktree, and a task is one agent session or one terminal task with its own tabs. The phone keeps the word "task"; its meaning moved down one level. Version 2 carries that model, with no translation for version 1 peers (§4.3 refuses them):

- §4.4: projects list their `streams` and `lastStreamId`; tasks carry `streamId`, `streamName` and one `status` (with `since` and `activity`); `branch` moved from the task to its stream; pins may name a stream; archived streams and tasks are never sent.
- §8.4: `task.new` takes an optional `streamId`, defaulting to the stream last used. §8.6 (`workspace`, `"task.workspace"`) is gone.
- §8.7: `task.close` archives, with the desktop's blockers (`working`, `unsaved`) instead of the worktree ones; a stream and its worktree outlive their tasks.
- §8.10: `pin.set` takes an optional `streamId`.
- The relay (§3), the pairing URI (§2, still `v: 1`), Noise (§4.2), chat (§6) and push (§7, payload `v: 1`) are unchanged. A push `title` names the stream when it isn't `main` (`project › stream / task`, §10).

## 10. Project tile (no wire format)

Both apps show a project the same way wherever one of its tasks or streams appears outside the project's own screen: a tile, then `project › stream`. Nothing here goes on the wire; the inbox already carries the project's `id`, `name` and `emoji` (§4.4). `protocol/ts/project-tile.ts` implements it, and `protocol/vectors/project-tile.json` checks both apps.

- **Tile content:** the project's `emoji` (trimmed) when it has one, else its initials. The initials are always derived, as a fallback.
- **Initials:** split the name into words: runs of Unicode letters and numbers (general categories L* and N*); anything else separates words, and a run also breaks where a lowercase letter (Ll) is followed by an uppercase one (Lu), so `devTool` is two words. Two or more words give the first code point of the first two; one word its first two code points; no word the first code point of the whitespace-trimmed name; an empty name `?`. The result is uppercased with full case mapping (`ß` becomes `SS`, so it can be longer than two characters).
- **Colour:** FNV-1a 32-bit (offset basis `0x811c9dc5`, prime `0x01000193`) over the UTF-8 bytes of the project `id`, modulo the palette length, indexes the palette in `project-tile.json` (8 swatches, each a light and a dark `bg`/`fg`). The palette's order is part of this spec. The desktop's dashboard `icon`, which the phone never sees, still wins over the tile on the desktop.
- **Place:** `project › stream` (U+203A between single spaces), or just `project` when the stream is `main` or unknown. Push titles (§7.5) use it before ` / task`.

## 11. Version 3: task worktrees

A new task in a worktree stream gets a worktree and branch of its own (`<stream branch>--<task slug>`), made when its first tab needs a folder, and closing it lands it back into the stream: one squashed commit, rebased onto the stream and fast-forwarded into it. Version 3 carries that, and only adds:

- §4.4: tasks carry `branch` and `landing`.
- §8.7: `task.close` lands a task with a worktree of its own, and answers `{ closed: false, landing }` when the landing stops.
- §8.15: `task.land` (feature `"task.land"`) offers the stopped landing's Ask agent to fix, Abort and Retry.

Both sides send `min: 2`, so a version 2 peer still connects and speaks version 2 (§4.3): an older phone ignores the new fields as unknown, and a stopped landing comes back to it as an `internal` error with a message to show (§8.7). A version 3 phone against a version 2 desktop sees no `branch`, `landing` or `"task.land"`, and closes as before.
