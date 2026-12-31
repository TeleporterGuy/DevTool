# DevTool server link, v1 (normative)

See [hybrid encryption and rollout](HYBRID.md) for the current handshake extensions, key pins and migration rules.

This is the wire spec for the link between a DevTool desktop and a DevTool server. A server is a headless DevTool host (`src/server/`). Both ends come from this repo, so the spec is TypeScript only: there is no JSON Schema, no Swift and no test vectors. The code is the reference, and this file says what it must keep doing. Phones never see any of it.

It builds on the mobile protocol in [SPEC.md](SPEC.md). The relay rules are §3 there (roles in §3.8, binary frames in §3.9, flow control in §3.10). The envelope and Noise come from §4.1 and §4.2, and fragmentation from §6.1.

## 1. Overview

- The desktop and the server start every session on the relay, over the same socket and identity each of them uses for phones. Once it is up they try to move it to a direct WebRTC data channel punched through NAT (§13), and fall back to the relay when that fails or breaks.
- The relay sees opaque envelopes. Everything above it is end-to-end encrypted with Noise IK, with the desktop as the initiator.
- Inside the session, binary app messages carry RPC calls into the server's host channels (the same channels and argument schemas a local window uses), events back to the desktop's windows, and multiplexed byte streams with credit-based flow control.

## 2. Channel

### 2.1 Envelope and Noise

- `frame` bytes are the §4.1 envelope: `0x01` message 1 (desktop to server), `0x02` message 2 (server to desktop), `0x03` transport, `0x04` reset. Pairing adds `0x05` and `0x06` (§7.2).
- `Noise_IK_25519_AESGCM_SHA256` as in SPEC §4.2, with the prologue `utf8("devtool-server-v1")`. A phone's prologue is `devtool-mobile-v1`, so a handshake meant for one can't be read by the other.
- The desktop knows the server's static X25519 key from its pairing record and starts every handshake. The server learns the desktop's static key from message 1.
- A new handshake happens on every (re)connect of either side. Message 1 always replaces the server's existing session for that desktop.
- A transport frame that doesn't decrypt, or one that arrives without a session, is answered with `0x04` and dropped. A desktop waiting for message 2 drops it without an answer: its message 1 already replaces the server's session, and a `0x04` sent after it would end the new one. On `0x04` the desktop drops its session and handshakes again. On `0x04` the server drops its session for that desktop.
- A message 1 the server can't read (bad decryption, truncated, not a desktop hello) is dropped without a reply, as in SPEC §4.3.

### 2.2 Handshake payloads (UTF-8 JSON)

Message 1 (desktop):
```json
{ "v": 1, "min": 1, "app": "devtool-desktop",
  "build": { "version": "0.6.0", "commit": "", "builtAt": "", "bundleSha": "" },
  "features": [], "name": "join3r-mbp" }
```
The desktop's `build` is the server bundle it carries (§10): its commit, build time and content hash. Message 2 (server) is the same shape with `app: "devtool-server"`, its own `build` from `manifest.json` (all empty in a server that has no bundle yet), its display name, `host: {os, arch, hostname, node, user?}` (`user`, the login the server runs as, since step 9) and `result`:
- `ok`: the session is up.
- `incompatible`: no common version (§2.3). No session.
- `unknown-device`: the server has no pairing whose Noise key matches. No session.

Rules:
- The server accepts a desktop only when its pairings (`<data>/desktops.json`) have a record for the relay-authenticated sender ID and that record's `x25519Pub` equals the static key message 1 revealed. The sender ID is the hash of the Ed25519 key the relay checked, so this binds both keys.
- Unknown fields are ignored. A desktop sends no `features` in version 1. A server being installed says `features: ["bootstrap"]` (§11). A server that can answer direct offers says `"direct"` (§13). A server that serves project moves says `"move"` (§14), and `"move.secrets"` when a move carries the project's secrets sealed (§14.1). A server that keeps project secrets says `"secrets"` (§15). A server that answers its desktops' MCP access says `"mcp.tasks"` (§16).

### 2.3 Versions

- `HOST_LINK_PROTOCOL_VERSION` is 1 and the minimum is 1 (`src/main/host/link/version.ts`). `npm run build:server` writes the version into `manifest.json` as `protocol`.
- Negotiation is SPEC §4.3's: `chosen = min(v)`, and the answer is `incompatible` when `chosen < max(min)`. The server reads only `{v, min}` first, so a desktop whose hello has a future shape still gets a clean `incompatible`.
- The side whose `v` is below the other's `min` is the one to update. The desktop shows the server as `incompatible` with `update: "desktop"` or `update: "server"`.

## 3. Relay

- A host has one relay socket and one identity (`<configDir>/mobile/identity.json`, plaintext 0600 on a server). The phones and the link share it. `RelayMux` (`src/main/host/link/relay-mux.ts`) routes by peer ID: `frame`, `peer` and `error { to }` about a peer the link owns go to the link, everything else to the mobile service. Errors without `to` go to both.
- The desktop owns the IDs in `servers.json` and the servers it is proving a code to. A `0x05` pairing hello from a peer nobody owns goes to the desktop's hub (§7.3).
- A server's link owns the desktops in `desktops.json` and the desktop it is pairing with by install token. Every other peer is the phones' (the server's own MobileService, SPEC §2 and §4, on the same socket and identity), with two exceptions for a peer nobody owns: a `0x05` pairing hello goes to the link (a desktop proving the server's code, §7.4), and so does a Noise message 1 (`0x01`) that opens under this link's prologue. Only the prologue tells a link handshake from a phone's, since nothing in message 1 is readable before it, so the server trial-reads an unowned message 1 with `devtool-server-v1` (`isLinkHandshake`, one X25519 and one AES-GCM). A desktop the server has forgotten therefore still hears `unknown-device`, and a phone it has forgotten hears the phone channel's `unknown-device`.
- Both ends say `binary: true` in hello and send binary frames (SPEC §3.9). A desktop whose `ready` lacks `binary: true` is on a relay from before servers. It reports "This relay is too old for servers", keeps its phones on JSON and sends no `pair`, `watch` or binary frames.
- The desktop's socket runs while Mobile is on, any server is paired, an invite is live or a code is being proven. It uses the shared Relay setting (Settings › Relay, stored as `config.mobile.relayUrl`). The server's relay URL is in `<data>/server.json`.
- Presence: the desktop sends one `watch` with all its server IDs after every `ready` (SPEC §3.3). It handshakes with each server the relay reports online. A server gets its desktops' presence without asking, and drops a desktop's session on `peer offline`, `peer revoked` or `error offline`.
- Retries: a handshake has 10 s to get message 2. A failed attempt retries with backoff from 1 s to 30 s while the relay still reports the server online. A session that comes up resets the backoff.
- Liveness (SPEC §3.10): the client gives up on the relay after 60 s of total silence, or after 180 s while its own sends are still queued (`bufferedAmount > 0`), since a relay that stopped reading a socket also delays its pongs.

## 4. App messages

Every transport plaintext is one whole app message, or a §6.1 fragment of one. The first byte of a whole message is its type, which is never `0x01` (a fragment) or `0x7B` (phone JSON).

```
type:u8  headerLength:u32be  header (UTF-8 JSON, headerLength bytes)  payload (the rest)
```

| type | name | header | payload |
|---|---|---|---|
| `0x10` | call | `{id, client, ch, args, focused?, tail?}` | final string argument when `tail` |
| `0x11` | result | `{id, ok: true, value?}` or `{id, ok: false, error: {code, message}}` | none |
| `0x12` | event | `{client, ch, args, tail?}` | final string argument when `tail` |
| `0x13` | detach | `{client}` | none |
| `0x20` | open | `{sid, kind, params}` | none |
| `0x21` | data | `{sid}` | the stream's bytes |
| `0x22` | credit | `{sid, n}` | none |
| `0x23` | close | `{sid, reason: "end" \| "error" \| "refused", message?}` | none |

- A message is at most 4 MiB (the §6.1 reassembly limit). A sender never builds a bigger one. A result that would be too big goes out as `{ok: false, error: {code: "too-large"}}` instead, and a call whose arguments are too big fails on the caller's side with the same code. Callers that need more data use a stream.
- `tail`: when the last argument of a call or event is a string, it travels as the raw UTF-8 payload instead of an escaped JSON string. Terminal output is mostly escape sequences, and JSON would make each `ESC` six bytes.
- Values are JSON, plus what Electron's structured clone keeps and JSON loses. An object whose key is NUL (`"\u0000"`) is a tagged value: `{"\u0000":"u"}` is `undefined` (an array element or the whole value), `{"\u0000":"b","d":"<b64u>"}` is a `Uint8Array`, `{"\u0000":"d","d":<ms>}` is a `Date`, and `{"\u0000":"n","d":"NaN"}` (or `"Infinity"`, `"-Infinity"`) is a number. An object property that is `undefined` is left out, as JSON does. A `bigint` can't be sent.
- A malformed message is logged and dropped. The session survives it.
- Messages within one session arrive in the order they were sent.

## 5. Calls, events and clients

- `call` runs a host channel on the server as a client of the desktop. `client` is the desktop's own window ID (`win:3`). The server registers it as `link:<desktopId>:<client>` on its first call, with the window's focus from the latest call's `focused`. `pty-resize` from an unfocused window only applies while it controls the PTY, as on a desktop.
- The server validates every call with the same registrar and argument schemas a local window goes through. A refusal, a bad argument or a handler error answers `remote-error` with the handler's message.
- `scrollback-save-sync` is for local windows only and answers `unsupported`, as does a channel the server doesn't have.
- `event` carries a host push. `client` is the window it is for, or `*` for a broadcast. A broadcast goes to a desktop once, whatever number of its windows the server knows, including none yet.
- `detach` says the desktop's window closed. The server unregisters that client, so PTYs and chats let go of it. When a session ends, the server unregisters every client of that desktop.
- Calls go from the desktop to the server only. A call toward the desktop answers `unsupported`.
- Error codes (`LinkErrorCode`): `server-offline` (no session, or it ended while the call was pending), `too-large`, `remote-error`, `unsupported`, `refused`, `aborted`, `protocol-error`. A desktop fails a call at once with `server-offline` when the server isn't connected. It never queues calls.

### 5.1 Link-level calls

A few channels are the server's own rather than a host channel. A desktop calls them as the client `hub`, and the server answers them before the registry (`src/main/host/link/link-channels.ts`):

| channel | args | result |
|---|---|---|
| `server-pair-code` | none | `{code, expiresAt}`: a device ticket (§7.4) for another desktop, `expiresAt` in epoch ms |
| `server-info` | none | `{update}`: `null`, or `{state: "staged" \| "restarting", version, commit, builtAt}` (§10) |
| `server-restart` | none | `{restarting: true}`: switch to a staged bundle if there is one, and restart now, working tabs or not |
| `server-uninstall` | `{deleteData?: boolean}` | `{ok: true}`, then the server stops, removes its service and files (`data/` too with `deleteData`, after revoking every desktop at the relay) |
| `server-bootstrap-done` | `{uploaded: boolean, error?: string}` | `{ok: true}`: only a bootstrap serves it (§11) |

The server pushes the event `server-status` with the same payload as `server-info` to `*` whenever its update state changes. The desktop keeps it for itself and doesn't hand it to windows.

## 6. Streams

### 6.1 Messages

- `open {sid, kind, params}` starts a stream. The desktop uses odd IDs and the server even ones. The opener may write at once, within the initial window.
- `data {sid}` carries bytes. One `data` message has at most 59,963 bytes, so it fits one unfragmented plaintext.
- `close {sid, reason: "end"}` half-closes: its sender sends no more, and the other side's reader gets EOF after what it has. A stream is done when both sides have sent `end`.
- `close {sid, reason: "error" | "refused", message}` aborts both directions. The receiver of an `open` for a kind it doesn't serve, or with a bad `sid`, answers `refused`.
- Messages for a stream ID the receiver doesn't know are ignored.

### 6.2 Flow control

- Each direction of a stream has a window of 256 KiB. A sender may have at most that many `data` bytes beyond the credit it has received. Credit only grows.
- The receiver grants credit with `credit {sid, n}` as its reader consumes: it keeps bytes in flight plus bytes buffered unread at or below 256 KiB, and grants once at least 64 KiB of the window is free.
- A `data` past the credit granted is a protocol error. The receiver aborts the stream.
- On top of credit, a sender stops writing while its relay socket has more than 512 KiB queued (`bufferedAmount`) and resumes below 128 KiB. That keeps a link far below the relay's 4 MiB high-water mark (SPEC §3.10).
- When a session ends, every open stream aborts with `server-offline`.

### 6.3 Kinds

A side serves the kinds in its registry (`StreamKinds`). Version 1 has three diagnostic kinds that every installed server serves (a bootstrap serves only `bundle`, §11). They only move bytes the desktop sends or asks for, so they double as a speed test. Then `bundle` (§10), `tcp`, and `move-pack` / `move-unpack` (§14.4). A server without a kind answers its `open` with `refused`.

- `echo`: writes back everything it reads, then ends.
- `sink {delayMs?}`: reads to the end, pausing `delayMs` (at most 1000) after each chunk to play a slow reader. Then it writes `{"bytes":N,"sha256":"<hex>"}` and ends.
- `source {bytes, seed?}`: writes `bytes` bytes (at most 4 GiB) of `sourceByte(i, seed) = (i*31 + seed + (i >>> 8)) & 0xff`, then ends.
- `bundle {version, commit, builtAt, sha256, bytes}`: the desktop writes a server bundle archive (§10.1) of exactly `bytes` bytes (at most 256 MiB) and ends. On success the server writes `{"ok":true,"state":...}` and ends; on any failure it aborts the stream with `close {reason: "error", message}`.
- `tcp {host, port}` (`src/main/host/link/tcp-stream.ts`): the server dials `host:port` from its own network view, so `localhost` is the server and names resolve on the server. `host` is a hostname or an IP literal (at most 255 characters, brackets around IPv6 allowed), `port` 1 to 65535. The server gives the target 10 s to accept.
  - Connected: the server writes one byte `0x00`, then pipes both ways. The desktop writes nothing before that byte.
  - Not connected: the server aborts with `close {reason: "error", message: "<CODE>: <text>"}`, CODE being Node's (`ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`, `EHOSTUNREACH`...; `EINVAL` for bad params).
  - `close {end}` from either side is a TCP half-close of that direction. A reset of the target, or an abort from the desktop, aborts the other side (the target's socket is reset).
  - Users (step 9): the desktop's authenticated HTTP proxy for the browser tabs of a server's projects (one client connection, one stream), and the Unix socket ssh's ProxyCommand reaches for Open in IDE (one connection, one stream to `127.0.0.1:22`).

## 7. Pairing

A desktop and a server pair with the one-time secret, HKDF and proof of SPEC §2. The side that minted the secret makes the relay `offer` and checks the proof. The side that was handed a ticket joins the offer (`pair`) and proves the secret inside a Noise handshake of its own. The relay only ever sees `SHA-256(relayToken)` and can't compute `pairProof`.

- **Token flow** (the install one-liner): the desktop mints an `install` ticket and the new server, run by the bootstrap, holds it.
- **Code flow** (`devtool-server pair`, "Add another device", or the installer run without a token): the server mints a `device` ticket and a desktop holds it.

Code: `src/main/host/link/pairing.ts`.

### 7.1 Tickets

A ticket is base64url (no padding) of a small binary record:

```
format:u8 = 1   kind:u8 (1 install, 2 device)
x25519:32  ed25519:32  secret:32  exp:u32be (unix s)
relayLength:u8  relay (UTF-8; empty means wss://relay.devtool.awantech.sk)
nameLength:u8   name (UTF-8, at most 64 bytes, cut on a character boundary)
```

- The keys and the name are the issuer's. Its device ID is `deviceId(ed25519)` and is not sent.
- An install ticket's text is `<base64url>.<node version>`, for example `...Q.24.21.0`. `site/install` reads the Node version after the first dot with plain sh, so it can fetch Node before the bootstrap runs. A device ticket has no dot.
- A decoder rejects another format byte, a length that doesn't add up, a relay that isn't `ws://` or `wss://`, an install ticket without a `d.d.d` Node version, and a ticket of the other kind than the one it takes ("This is an install token for a new server, not a pairing code"). Expiry is a separate check.
- A ticket lives 15 minutes (the relay's limit on an offer) and works once.

### 7.2 Pairing handshake

- Envelopes: `0x05` carries Noise message 1 (ticket holder to minter) and `0x06` message 2 (minter to holder). They sit next to the link's `0x01` to `0x04` (§2.1) and a phone never sees them.
- `Noise_IK_25519_AESGCM_SHA256` with the prologue `utf8("devtool-server-pair-v1")`. The holder is the initiator, since the ticket gives it the minter's static key. The handshake opens no session: after message 2 both sides drop its state.
- Message 1 payload:
  ```json
  { "v": 2, "min": 2, "app": "devtool-server" | "devtool-desktop",
    "proof": "<b64u pairProof>", "ed": "<b64u Ed25519 pub>", "name": "...",
    "build": { "version", "commit", "builtAt", "bundleSha" },
    "host": { "os", "arch", "hostname", "node", "user"? },  // a server's only
    "bootstrap": 1 }                                 // a server being installed only
  ```
- Message 2 payload: `{ v, min, app, name, build, host?, result: "ok" | "rejected" | "incompatible", reason? }`, with `reason` one of `expired`, `used`, `wrong-secret`, `no-offer`, `bad-key`, `role`.
- The minter's rules, in order:
  - `{v, min}` are negotiated first as in SPEC §4.3; no common version answers `incompatible`. The pairing handshake requires version 2 and the [hybrid extension](HYBRID.md) on both sides. The link still uses version 1.
  - `app` must be the other role (`role`), and `deviceId(ed)` must equal the relay-authenticated sender (`bad-key`).
  - There must be a live offer (`no-offer`), unexpired (`expired`), and `proof` must equal its `pairProof` in a constant-time compare (`wrong-secret`).
  - The first correct proof consumes the offer. The same device (same ID and Noise key) proving it again before `exp` is answered `ok` again, in case message 2 was lost. Any other device gets `used`.
- On `ok` the minter stores the holder: its Noise key is the static key message 1 revealed, its Ed25519 key is `ed`. It sends the relay `authorize { peer, pub: ed }`.
- A message 1 that doesn't decrypt or parse is dropped without a reply.

### 7.3 Token flow

1. The desktop mints a secret and sends `offer`. Its install ticket names the desktop's relay, its keys, its name and the Node version of the server bundle it carries. The one-liner carries it in the environment, `curl -fsSL <base>/install | DEVTOOL_TOKEN=<token> sh`, never in a command line: anyone on the machine can read argv from `ps` and, since the desktop accepts a valid token without a click, pair first. `site/install` keeps it in an unexported variable and hands it to the bootstrap the same way, which drops it from its own environment before it starts anything. A token given as an argument still works, with a warning.
2. The bootstrap connects as role `server` with its new identity, sends `pair { to: desktopId, token: b64u(relayToken) }` after `ready`, then the `0x05` message 1 with `bootstrap: 1`. A relay `error forbidden` for the desktop means the token was used, expired, or the invite is gone; `error offline` means DevTool isn't on the relay.
3. The desktop routes a `0x05` from a peer it doesn't know yet to the server hub (the frame's first byte, since a phone's first frame is `0x01`). It checks the proof, stores the server in `servers.json`, sends `authorize`, `watch`es its servers again, answers `0x06 ok`, and starts the link handshake (§2) at once. There is no Accept click.
4. The bootstrap stores the desktop in `desktops.json` when it reads `ok`, so the link handshake that follows is accepted.

### 7.4 Code flow

1. The server mints a secret, sends `offer` (again after each reconnect until `exp`) and shows a device ticket.
2. The desktop checks the ticket's expiry and that its relay is the desktop's own. Its socket runs while the pairing lasts. It sends `pair { to: serverId, token }` and the `0x05` message 1, and treats the server's frames as its own while it waits (20 s).
3. The server checks the proof (§7.2), stores the desktop, sends `authorize` and answers `0x06 ok`.
4. The desktop stores the server and starts the link handshake.

A desktop already paired with a server asks it for a code with the link call `server-pair-code` (§5.1) for "Add another device".

### 7.5 One offer per host

The relay keeps one live offer per host (SPEC §3.2), shared by a desktop's phone QR and its server invite, and by a server's desktop code (`devtool-server pair`, Add another device) and its phone QR (`devtool-server pair --phone`, Settings › Servers › Pair a phone). A host has one invite at a time: whoever sends `offer` last holds it, and the shared socket (`RelayMux`) tells the one before, which drops its invite. Cancelling an invite doesn't withdraw the relay offer. A desktop with no server paired leaves the relay when its invite ends, which drops the offer; otherwise the desktop answers a late pairing hello `no-offer`.

## 8. Terminal output

- The server batches `pty-data` per window and tab for up to 16 ms (output after a quiet 16 ms goes at once, then opens the window), at most 16384 characters per message (48 KiB of UTF-8, one Noise message). It never splits a surrogate pair.
- Any other message to the same desktop flushes every batch first, the result of a call included. So `pty-exit` arrives after the output before it, and a reattach's result comes before the output that followed the snapshot.
- Backpressure: when a `pty-data` event goes to a desktop whose relay socket has more than 512 KiB queued, the server holds that tab's output back. node-pty stops reading the PTY, so the program blocks on its writes. Once the socket is under 128 KiB, every tab that desktop held is released. A tab stays paused while any desktop holds it, and a desktop's holds go away with its session. No output is ever dropped while the session lasts. After a reconnect, `pty-spawn` on the running tab returns its scrollback.

## 9. Implementation map

| path | what |
|---|---|
| `src/main/host/link/version.ts` | protocol version and minimum |
| `src/main/host/link/handshake.ts` | prologue, hello and reply payloads |
| `src/main/host/link/secure.ts` | `LinkInitiator`, `answerHandshake`, `SealedChannel` (FramedTransport that lets link messages through) |
| `src/main/host/link/wire.ts` | message types, value encoding, `encodeLinkMessage`/`decodeLinkMessage` |
| `src/main/host/link/session.ts` | `LinkSession`: calls, events, batching, streams |
| `src/main/host/link/stream.ts` | `LinkStream` (a Node Duplex with credit), `StreamKinds` |
| `src/main/host/link/diagnostic-streams.ts` | `echo`, `sink`, `source` |
| `src/main/host/link/tcp-stream.ts` | `tcp`: the server's dialler, the desktop's `connectTcpStream` and `spliceTcp` |
| `src/main/host/link/relay-mux.ts`, `relay-transport.ts` | the shared relay socket, and a session's transport over it |
| `src/main/host/link/peer-store.ts` | `servers.json` and `desktops.json` |
| `src/main/host/link/pairing.ts` | §7: tickets, the pairing handshake, offers |
| `src/main/servers/` | the desktop: `ServerHub`, one `ServerConnection` per server |
| `src/server/server-link.ts` | the server: responder, one session per desktop, client registration, holds |
| `src/main/mobile/`, `src/main/ipc/mobile.ts` | a server's phones: the desktop's MobileService with the server's relay, name and `app` (§12) |
| `src/server/server-config.ts` | `<data>/server.json` |
| `src/main/host/link/bundle-archive.ts`, `update-policy.ts` | §10: the archive, when to upload |
| `src/server/updater.ts`, `node-install.ts`, `restart.ts` | §10: staging, Node, switching, restarting |
| `src/server/bootstrap.ts` | §11 (`site/server/bootstrap.mjs`); `site/install` comes from `scripts/server-install.sh` |
| `src/server/service.ts`, `control.ts`, `cli.ts` | the service, the CLI's control socket, `devtool-server` |
| `src/main/host/link/direct.ts`, `paths.ts` | §13: the data channel (node-datachannel), the move between paths |
| `src/server/datachannel-binary.ts` | §13.6: a bundled server's node-datachannel binary |
| `relay/src/stun.ts` | §13.2: the relay's STUN responder |
| `src/main/host-move/host-moves.ts`, `src/main/ipc/host-move.ts` | §14: a host's move calls, the freeze (`quiesce.ts`) |
| `src/main/host/link/move-streams.ts` | §14.4: `move-pack`, `move-unpack`, `pullMovePack`, `pushMovePack` |

Tests: `tests/host-link-wire.test.ts`, `tests/host-link-session.test.ts` and `tests/host-link-tcp.test.ts` (loopback), `tests/server-tcp-e2e.test.ts` (`tcp` through a relay), `tests/relay-mux.test.ts`, `tests/server-link-e2e.test.ts` (desktop, relay and server in one process), `tests/server-pairing.test.ts` (tickets, offers, the pairing handshake, both flows through a relay) and `tests/server-updates.test.ts` (archive, policy, uploads through a relay). Direct paths: `tests/host-link-paths.test.ts` (ordering across the move), `tests/relay-stun.test.ts` and `tests/server-direct-e2e.test.ts` (the move, the relay going away, falling back) and `tests/server-datachannel-binary.test.ts`. Project moves: `tests/host-move.test.ts` (the engine), `tests/host-move-host.test.ts` (quiesce, the freeze, the calls) and `tests/server-move-e2e.test.ts` (pull and push through a relay, resumed).

## 10. Updates

The server runs the bundle its desktops carry (`out/server/`, built by `npm run build:server`; a packaged desktop has it in `<resources>/server`). The desktop's hello `build` is that bundle's `{commit, builtAt, bundleSha}` next to the app version.

### 10.1 Bundle archive

`src/main/host/link/bundle-archive.ts`. Every file of the bundle, `manifest.json` included:

```
"DTBUNDL1"  indexLength:u32be  index (UTF-8 JSON)  file bytes, back to back in index order
index = { "v": 1, "files": [ { "p": "<relative POSIX path>", "n": <bytes>, "x"?: 1 } ] }
```

`x: 1` is an executable (0755); every other file is 0644. The reader refuses a path that is absolute, has `..`, `.`, an empty segment or a backslash, a path that appears twice (case-insensitively), an archive that ends early or has bytes past its last file, and more bytes than `params.bytes`. After unpacking, the tree's content hash (`bundleSha256`, scripts/server-bundle.mjs) must equal the manifest's `sha256`, which must equal `params.sha256`.

### 10.2 When the desktop uploads

After every link handshake the desktop compares its bundle with the server's hello build (`decideUpdate`, `src/main/host/link/update-policy.ts`):
- The server has no bundle (`bundleSha` empty, the bootstrap): upload.
- Same `bundleSha`: nothing.
- Different, and the desktop's `builtAt` is later: upload. Otherwise nothing: a server is never downgraded. A server from a source checkout (`bundleSha: "dev"`) is left alone.

The server checks the same rule on its side and refuses a bundle built before the one it runs. A bundle the server refused is not sent to it again until the desktop restarts. While the upload runs the desktop shows the server as `updating` with `upload: {sent, total}`.

A desktop whose link version is below the server's `min` gets `incompatible` with `update: "desktop"` and shows "Update DevTool". While `HOST_LINK_MIN_VERSION` is 1 the opposite can't happen; whoever raises `min` must keep a path that lets an old server receive a bundle.

### 10.3 What the server does with it

`src/server/updater.ts`:
1. Unpack to `app/.incoming-<random>`, verify (§10.1). Fetch the Node the manifest names into `node/<version>` if it isn't there (nodejs.org `.tar.gz`, checked against `SHASUMS256.txt`, `DEVTOOL_NODE_MIRROR` overrides the base URL). Move it to `app/<version>-<sha8>` and write `run/staged.json`.
2. If no tab is working (the activity registry), answer `restarting` and restart. If one is, answer `staged`, push `server-status` (the desktop shows `updateReady`), and restart when the last working tab stops, on `server-restart`, or whenever the process stops anyway.
3. Switching flips `node/current` and `current` (a new symlink renamed over the old one), deletes `staged.json`, and deletes every bundle but the new one and the one that was running. A daemon that starts and finds a `staged.json` it never switched to switches first and restarts.
4. Restart: under systemd and launchd the process exits with code 75 and the service manager starts `current/main.js` again. Under the nohup fallback, or when run by hand, it starts the new `current` itself, detached, after letting go of the instance lock, then exits.

The desktop shows `updating` from `restarting` until the server's next handshake, or for at most 2 minutes.

## 11. Bootstrap

`site/server/bootstrap.mjs` (`src/server/bootstrap.ts`, built by `npm run build:installer`) is what `site/install` runs once it has Node. It installs a server: it pairs, receives the bundle, installs the service, and waits until the desktop's link to the new service is up. It is served by the site and the desktop is released apart from it, so it speaks a small part of this protocol that desktops keep serving: bootstrap protocol 1.

- Pairing (§7): the token flow with `bootstrap: 1` in its pairing hello, or without a token the code flow (it prints a device code), using a new or the existing identity in `data/`.
- The link handshake (§2) as the server, with `features: ["bootstrap"]` and the build of the bundle already installed (`current/manifest.json`), or an empty build.
- The `bundle` stream (§10.1) and the link calls `server-info` (`{update: null}`) and `server-bootstrap-done`.

A desktop that connects to a server with the `bootstrap` feature runs its update check (§10.2; an empty build always uploads), then calls `server-bootstrap-done {uploaded, error?}`; `error` says why an upload it started failed, so the installer can show that instead of guessing (an installer that predates it ignores it). The bootstrap then checks that `current/main.js --check` runs, gives up its relay socket and installs the service, which connects with the same identity. Any future desktop must keep accepting bootstrap protocol 1 like this, or bump `BOOTSTRAP_PROTOCOL` together with a new `site/server/bootstrap.mjs`.

## 12. Phones on a server

A phone pairs with a server exactly as with a desktop (SPEC §2, §3.8, §4), and the server's message 2 says `app: "devtool-server/<version>"` (SPEC §4.3). The server runs the desktop's `MobileService` on its relay socket (§3), with its relay URL and name from `server.json`, its own projects, chats, activity and push, and its pairings in `<data>/mobile/pairings.json`. It stays off until the first phone pairing turns it on.

- Phones on a server see the server's own data: its projects, and the tags, order and Pinned list the server keeps for itself (`save-projects-slice` leaves them alone), so a phone's `pin.set` and `task.triage` change the server's data and reach every desktop's copy through `projects-updated`. `task.new` needs no Claude switch on a server.
- Pushes go out through the server's relay socket like a desktop's (SPEC §7.2).
- A desktop drives a server's phones through host channels routed by their first argument (the server id, `{host: 0}`): `server-mobile-get-state`, `server-mobile-start-pairing` (answers `{uri, exp}`), `server-mobile-cancel-pairing`, `server-mobile-accept`, `server-mobile-reject` and `server-mobile-revoke` (the last three take the phone id). Each answers the server's `MobileState`. The server pushes that state to its desktops as `server-mobile-state-changed`, never `mobile-state-changed` (a desktop's own Settings › Mobile). The desktop forwards it to its windows as `(serverId, state)`, the id being the server it came from (`SERVER_EVENTS` scope `server-self`).
- On the server, `devtool-server pair --phone [--no-wait]` prints the pairing link and a terminal QR code, then asks Accept or Reject in the terminal (without a terminal it waits for Accept in DevTool). `devtool-server status` lists the phones, `unpair` takes a phone's name or id too, and `uninstall --delete-data` revokes the phones with the desktops.

## 13. Direct path

A session starts on the relay and stays there until a direct path works. There is no SSH and no port to open: both ends punch through NAT from the inside with ICE, and the relay's STUN responder tells each its public address. Code: `src/main/host/link/direct.ts` and `paths.ts`, used by `ServerConnection` and `DesktopLink`.

### 13.1 Transport

- A WebRTC data channel (`node-datachannel`, libdatachannel's Node binding): ICE over UDP, DTLS, SCTP. One channel, label `link`, ordered and reliable. No TURN: when no candidate pair works, the session simply stays on the relay.
- Each pipe message is one SPEC §4.1 envelope (`0x01` message 1, `0x02` message 2, `0x03` transport, `0x04` reset) or a one-byte `0x00` heartbeat. Both sides send a heartbeat every 10 s and close the pipe after 35 s with nothing received. A pipe whose ICE state stays `disconnected` for 10 s, or turns `failed` or `closed`, is closed too.
- A host where `node-datachannel` doesn't load (or with `DEVTOOL_NO_DIRECT` set) has no direct path. The rest works as before.

### 13.2 STUN

- The relay answers RFC 5389 Binding Requests on UDP 3478 (`RELAY_STUN_PORT`, `off` to disable) with `XOR-MAPPED-ADDRESS` and `FINGERPRINT`, nothing else, at most 20 requests per second per address. A reply is never more than 32 bytes bigger than its request.
- Both ends use `stun:<relay host>:3478`, the host of the relay URL they already use. `DEVTOOL_STUN` overrides it: comma-separated `stun:` URLs, or empty for none (host candidates only).

### 13.3 Signalling

- After a session comes up and the server's reply lists `direct`, the desktop gathers its candidates (at most 5 s), then calls `server-direct-offer` as the `hub` client with `{sdp, candidates: [{candidate, mid}]}`. The server gathers its own and answers with the same shape. The offer and answer travel inside the Noise session, so the relay never sees them, and the DTLS fingerprints in them are end-to-end authenticated.
- The server answers `unsupported` when it has no direct path (the desktop stops trying for that session) and `refused` when the session already moved.
- ICE, DTLS and SCTP then get 15 s to open the channel. A failed attempt is tried again after 30 s, doubling to 10 min, for as long as the relay session lasts.

### 13.4 Handshake on the pipe

- Once the channel opens, the desktop sends a Noise IK message 1 on it with the prologue `utf8("devtool-server-direct-v1")` and its usual hello (§2.2). The server answers it with message 2 only when the desktop's static key is the one paired for the desktop whose relay session made this offer, as in §2.2. The pipe gets its own transport keys, counters and fragmentation (SPEC §6.1). The handshake has 10 s.
- The different prologue keeps a relay handshake from being replayed onto a pipe and back.

### 13.5 Moving the session

- Calls, results, events, detaches and streams (§4–§6) are the same session's, whichever path carries them. Pending calls and open streams survive the move.
- Each direction moves on its own. A side that has its pipe's channel sends `path` (type `0x14`, header `{"to":"direct"}`, no payload) as its last message on the relay, then sends everything over the pipe. The desktop moves after message 2, the server after sending it.
- A receiver holds what the pipe brings until `path` has come through the relay, then hands those messages on in order. So the session sees every message once and in the order it was sent. One that holds more than 16 MiB before `path` arrives ends the session.
- Flow control (§6.2) and the terminal holds (§8) use the path a side sends on: the pipe's `bufferedAmount` with the same 512 KiB / 128 KiB marks.
- A side has moved once it has sent its own `path` and received the peer's. From then on, losing the relay (socket down, `peer offline`, `error offline`) no longer ends the session. `peer revoked` still does.
- Between the two, losing the relay ends the session and closes the pipe: a `path` the relay didn't deliver never comes again. One lost without either side noticing (a socket replaced by a newer one) ends it too: a side that sent `path` waits 30 s for the peer's.
- Losing the pipe before the move costs nothing: the session stays on the relay and the desktop tries again later. Losing it after the move ends the session, since messages in flight on the pipe are gone. Pending calls fail with `server-offline`, streams abort, and the desktop handshakes again on the relay (when the relay still reports the server online), then tries a direct path again. Terminals reattach with their scrollback as after any reconnect.
- The desktop reports `path: "relay" | "direct"` with `online` in `ServerStatus`. Settings › Hosts shows "Online, direct".

### 13.6 The binary on a server

- A packaged desktop carries `node-datachannel` with its own platform's prebuild (unpacked from the asar).
- The server bundle carries node-datachannel's JS, bundled into `server.js` with its loader replaced by one that returns `globalThis.__devtoolNodeDatachannel`, and `datachannel.json`: the npm tarball URL and `sha512` integrity of each prebuild (`darwin-arm64`, `darwin-x64`, `linux-{x64,arm64}-{gnu,musl}`), taken from `package-lock.json`. The prebuilds are about 9 MB each, three times the rest of the bundle.
- On its first start, a bundled server downloads its own platform's tarball from the npm registry, checks the hash, keeps `node_datachannel.node` in `<home>/native/node-datachannel-<version>-<platform>/` and loads it. If any of that fails it logs why and stays relay-only. A server run from a source checkout loads the npm package as installed.

## 14. Project move

A whole project moves between this Mac and a server, or from one server to another, with every id kept (plan `docs/plans/2026-11-26-project-move.md`). The desktop orchestrates. Each host runs the same `HostMoves` (`src/main/host-move/host-moves.ts`): a server for the desktop, and the desktop for its own projects, in process. The bytes go source → desktop → target. Server-to-server links don't exist.

### 14.1 Capability

- A server that serves this section says `"move"` in its hello's `features` (§2.2). The link version stays 1. A desktop must not offer a server without `move` as a source or a target: it says "Update the server first" and waits for its bundle update (§10).
- `"move.secrets.hybrid"` additionally supports a v2 envelope. Only when both endpoints have this feature does the desktop fetch the target ML-KEM-768 public key over the established host link and include it in `sealTo`. A failed key fetch aborts packing.
- `"move.secrets"`: its `move-pack` takes `sealTo` and its apply opens `secrets.sealed` (§14.5). The desktop counts as having it. Only when both the source and the target have it does the desktop pass `sealTo`; otherwise the project's secrets stay on the source and the move dialog says so ("…stay on X: Y needs an update").

### 14.2 Calls

Host channels (§5), registered by every host. A server answers them only for a desktop's main client (`link:<desktopId>:main`, `MAIN_CLIENT_ID` on the desktop). A window's call is refused with `remote-error`, and a desktop's router keeps them on the desktop itself (`'local'` in `host-routes.ts`), where they are refused the same way. Every call takes one object. `moveId` is `[A-Za-z0-9_-]{1,64}`.

| channel | args | result |
|---|---|---|
| `move-scan` | `{projectId, choices?}` | `MoveScan`: the preview of moving one of this host's projects (`secretCount`: the project secrets it keeps) |
| `move-probe` | `{targetPath, remoteUrl?}` | `MoveProbe`. `targetPath` is absolute or `~/…` (this host's home). Without `remoteUrl`, `remoteReachable` is null |
| `move-quiesce` | `{projectId, moveId, force?}` | `{stopped: tabId[]}` once every tab of the project stopped. Freezes the project first. A second call for the same move joins the first; `force: true` stops at once |
| `move-release` | `{projectId, moveId}` | `{released}`. Cancels the source side: the wait ends, the freeze goes, the staged pack goes. Nothing restarts; tabs start when a window shows them |
| `move-kem-key` | none | The host’s ML-KEM-768 transfer public key (1184 bytes, base64url), available to the desktop orchestrator only |
| `move-pack` | `{moveId, projectId, choices, sealTo?}` | `{bytes, sha256, secrets?}` of `<cfg>/moves/<id>/pack.dtmove`. Only after `move-quiesce` for this move. `sealTo: {x25519Pub, kemPub?}` (base64url, 32 bytes) is the target host's long-term key: the project's secrets go into the pack sealed to it, `secrets` says how many, and the delivered copies of its project-path file secrets (same path, same content) are left out of the files |
| `move-staged-bytes` | `{moveId}` | `{bytes, complete}`: what this host has of the pack (the push's resume point) |
| `move-apply` | `{moveId, targetDir}` | The `MoveJob`, or null before its first save. Starts or resumes the apply job in the background and answers at once. A job runs without the desktop and resumes when its host restarts |
| `move-status` | `{moveId, brief?}` | The `MoveJob` (with `result`, the rewritten records, once `ready`), or null. `brief: true` leaves `result` out: with a big archive it can pass the 4 MiB message limit |
| `move-result` | `{moveId, offset}` | `{total, text}`: `JSON.stringify(job.result)` from character `offset`, at most 512 Ki characters (never ending inside a surrogate pair). The desktop asks from 0 until it has `total` characters. Refused unless the job is `ready` |
| `move-abort` | `{moveId}` | The `MoveJob` as `aborted`, or null. A running job stops before its next step, then its folder, its session files and the secrets it added (`writtenSecrets`; ones it replaced keep the moved value) go |
| `move-finish-source` | `{moveId, projectId, movedTo?}` | `{leftover}`. After the switch: the project leaves this host's projects (its archive goes with it, a server's notes too) but its folder and worktrees stay, listed as a leftover. Its project secrets go too when this move's pack carried them sealed (the target has them by now); otherwise they stay (they work again if the project comes back). While frozen, and after `move-release`, they stay. A server also drops the project from its order and pins; a desktop keeps them (the project is one of its servers' now). Calling it again answers the same leftover |
| `move-cleanup` | `{moveId}` | `{ok: true}`: the target's staging goes |
| `move-leftovers` | none | `MoveLeftover[]` |
| `move-leftover-delete` | `{id}` | `{ok: true}` once the folder and its outside worktrees are gone. Refused for a folder a project of this host uses |
| `move-public-key` | none | `MovePublicKey` `{publicKey, file, created}`: the host's `~/.ssh/id_ed25519.pub` (or `id_ecdsa`, `id_rsa`), made with `ssh-keygen -t ed25519` when it has none. For "Set up git access" (a deploy key) |

The host pushes `move-progress` with one `MoveHostProgress` `{moveId, projectId?, phase, done?, total?, message?, working?}` to every client (`*`). Phases: `waiting` (with `working`, the tasks still at work), `stopping`, `stopped`, `packing`, `receiving` (bytes), `applying` (steps, `message` the step), `ready`, `failed`, `aborted`. A desktop keeps it for its orchestrator (`ServerHub.onEvent`) and doesn't forward it to windows.

### 14.3 The freeze

- From `move-quiesce` until `move-release` or `move-finish-source`, the project is frozen: schedules neither run nor advance (they fire on the target), the prompt queue and queued tasks wait, and every start from main is refused (`start_task`, a schedule run, a fork, a loop's judge). `pty-spawn` and `chat-attach` of a tab whose process isn't running here, and every `chat-send`, answer `remote-error` "This project is moving…".
- Changes to the project's folder or record after the pack would be lost on the target, so they are refused too: landing of any kind (`task-land`, `task-landing-*`, `task-update-from-stream`, `task-worktree-close`, `task-worktree-release`, and the agents' `land_task`/`update_task`) answers `{status: 'failed', error}`; `stream-run-control` start/restart and `schedule-update` answer `{ok: false, error}` (stop still works); `workspace-create` for the project, `archive-add-tasks` and `archive-add-stream` answer `remote-error`. The phone's ops get the same message (SPEC.md §8.30).
- The freeze is kept in `<cfg>/move-frozen.json`, so a host restart doesn't thaw it.
- `move-quiesce` waits while any tab of the project has status `working` (Claude hooks, terminal heuristics), then stops each tab: processes end, scrollback stays, hooks are released. `attention` doesn't hold it back.

### 14.4 Stream kinds

Both are served by a server (`src/main/host/link/move-streams.ts`). A host on the desktop's side reads and writes its staging files directly.

- `move-pack {moveId, offset}`: the server writes `<cfg>/moves/<id>/pack.dtmove` from `offset` to the end, then ends. The desktop sends nothing and ends its side at once. No pack, or `offset` past its end, aborts.
- `move-unpack {moveId, offset, bytes, sha256}`: the desktop writes the pack from `offset` and ends. The server writes into `pack.dtmove.part` (cut to `offset` first; `offset: 0` drops a finished pack too). When the part has `bytes` bytes and its sha256 is `sha256`, it becomes `pack.dtmove` and the server writes `{"ok":true}` and ends. Errors abort the stream with `close {reason: "error", message: "<CODE>: <text>"}`: `EINVAL` (params), `EBUSY` (an apply job exists for the move), `EEXIST` (resuming onto a finished pack), `ERANGE` (`offset` past what it has), `EFBIG` (more than `bytes`), `ESHORT` (ended early; the part stays for a resume), `EBADSUM` (sha256 differs; the part is deleted).
- One `move-unpack` writes a move at a time: a new one waits until the one it replaces has let go of the file.

Resume rules:
- Pull (`pullMovePack`): into the desktop's `<cfg>/moves/<id>/pack.dtmove.part`, from its size. Size and sha256 must match what `move-pack` answered, else the part is deleted and the pull starts over.
- Push (`pushMovePack`): `move-staged-bytes` first. A complete pack of the same size is not sent again. Otherwise the push starts at the part's size (0 when the part is longer than the pack).
- Staging folders are 0700 and pack files 0600: a pack carries `.env` files and transcripts.

Pack layout (`pack.ts`): `manifest.json`, `project.json`, `archive.json`, `notes.json`, `git/delta.bundle`, `repos/<key>/{staged,unstaged}.diff`, `repos/<key>/files/…`, `sessions/<n>/…`, and `secrets.sealed` with `manifest.secrets: {entry: "secrets.sealed", count}`. The apply job's steps: `unpack, clone, refs, checkout, worktrees, diffs, files, secrets, stash, sessions, rewrite, verify`; `secrets` opens the box with the host's identity and stores each secret with its own key under the same project id (a secret already there under the same name, or a file secret with the same target, that this move didn't write is kept, never replaced, and the job gets a warning).

### 14.5 Security

The target trusts nothing in a pack. `checkManifest` (`src/main/host-move/manifest-check.ts`) checks every value the apply job hands to git or the file system (repo keys, `.worktrees/` paths, entry paths, remote names and URLs, branch and ref names, SHAs, session names), `readMovePack` opens no symlinked path and refuses `.git`-like components, and the apply's git runs with `protocol.ext.allow=never`, an empty hooks folder and no fsmonitor. `move-probe` refuses a URL starting with `-` or `ext::`, runs `git ls-remote` with the host's own credentials, no prompts (`GIT_TERMINAL_PROMPT=0`, ssh `BatchMode=yes`, new host keys accepted) and a 20 s limit. A target folder that isn't missing or empty is refused, never merged into.

For hybrid moves the target derives a 64-byte ML-KEM-768 seed from its Ed25519 seed with HKDF-SHA256, empty salt and info `devtool-move-ml-kem-768-v1`. The source encapsulates a fresh secret to this key. It uses that secret as an AES-256-GCM key to wrap the entire v1 sealed box below. The v2 header is `0x02 || KEM ciphertext (1088 bytes)` and serves as AAD. A random 12-byte nonce, the encrypted v1 box and a 16-byte tag follow. Both keys are required to recover a v2 payload. Hosts continue to open legacy v1 packs, including moves staged before upgrading.

Project secrets (§15) never cross the desktop in clear. The source seals them (`protocol/ts/seal.ts`: ephemeral X25519 with the target's long-term key, HKDF-SHA256 `devtool-secrets-v1`, AES-256-GCM) into `secrets.sealed`: JSON `{v: 1, projectId, secrets: [{name, kind, target?, confirm, savedAt, savedBy?, data (base64)}]}`. The desktop stages and forwards only that ciphertext; the target opens it with its identity's private key, refuses a box for another project, and checks every secret as a save would (names, targets, sizes, at most 200). The key the source seals to is the one the desktop holds for the target (its pairing record, or its own identity for a move onto this Mac): the desktop vouches for it, as it already does when pairing. A compromised desktop could hand the source a key of its own and read the secrets; that is accepted. `.env*` files the file scan carries still travel in clear (only delivered copies of file secrets are left out).

## 15. Project secrets

A project's secrets (named values and whole files, plan `docs/plans/2026-11-30-project-secrets.md`) live on the host that owns the project, encrypted with that host's key: a desktop's keychain (`safeStorage`), a server's random key in `<home>/keys/secrets.key` (0600, folder 0700, outside the data dir; lose it and the secrets are gone). The store is `<cfg>/project-secrets.json` (0600).

### 15.1 Capability

A server that keeps them says `"secrets"` in its hello's `features` (§2.2). A desktop must not offer the `project-secrets-*` calls for a server without it.

### 15.2 Calls

Host channels (§5), routed by project (args[0]) to the project's host, except the switches, whose first argument names the host (`local` or a server id). No call ever answers a value. SSH projects have none (`project-secrets-list` answers an empty list; the rest `{ok: false}`). While the project is frozen for a move (§14.3) the changes answer `{ok: false, error}`.

| channel | args | result |
|---|---|---|
| `project-secrets-list` | `projectId` | `{secrets: ProjectSecretInfo[], canSave, settings}` (name, kind `value`/`file`, target, confirm, size, savedAt) |
| `project-secrets-set-value` | `projectId, name, value, {confirm?}?` | `{ok, secret}`. Names `[A-Z_][A-Z0-9_]*`; a lower-case name only when it replaces one `request_secret` saved |
| `project-secrets-set-file` | `projectId, name, target, contentBase64, {confirm?}?` | `{ok, secret}`. `target` is `~/…` or a path in the project; at most 1 MiB |
| `project-secrets-delete` | `projectId, name` | `{ok}` |
| `project-secrets-set-confirm` | `projectId, name, confirm` | `{ok}` |
| `project-secrets-import-candidates` | `projectId` | `ImportCandidate[]`: `~/.aws/*`, `~/.kube/config`, … and the project's ignored `.env*` files on that host |
| `project-secrets-import` | `projectId, [{target, name?}]` | `{ok, imported, errors}`. The host reads the files itself; a target that isn't a candidate is refused |
| `project-secrets-settings-get` | `host` | `{deliver, confirmNew}` |
| `project-secrets-settings-set` | `host, {deliver?, confirmNew?}` | the settings after the change |

### 15.3 Delivery and approvals

- Before a task's first local process (agent chat, terminal tab, `!` bash, a stream run or named command) the host writes the task's secrets: values become env vars, files go into the task's folder (git-excluded, 0600) or, for a home file a tool can be pointed at (`~/.aws/credentials`, `~/.kube/config`…), into `<cfg>/task-secrets/<taskId>/home/` with the tool's env var. A stream's own run (no task) uses `stream-<streamId>` for that folder. A change to the project's secrets rewrites them; env vars reach only processes started afterwards. The folder goes when the task leaves the data, and at startup for tasks that are gone.
- A secret flagged Confirm each use reaches a task only after the user allows it there: the host opens a `request_secret`-style prompt with `kind: "approve"` (pushed to the desktop as `server-secret-requests-changed`, with the agents' prompts) and takes `secret-answer` `{kind: "allow"}` or `{kind: "decline"}`. The answer holds for the task's life.
- `request_secret`'s Remember (on by default) saves the value as a project secret on the server too.

## 16. MCP access

A desktop's Settings → MCP access (an MCP server for other apps on that computer) reaches its servers' projects too. A server that answers it says `"mcp.tasks"` in its hello's `features` (§2.2); a desktop lists an older server's projects from its own copy, and starts or follows none of their tasks.

| channel | args | result |
|---|---|---|
| `external-mcp-tool` | `tool, args, mode` | `{ok: true, result}` or `{ok: false, error}` |

`tool` is one of the MCP tools (`list_projects`, `list_tasks`, `start_task`, `get_task`, `send_to_task`, `wait_for_tasks`) and `args` its arguments; the server runs it on its own projects only, as the desktop's own server would on the desktop's. `mode` is the desktop's MCP access mode (`default`, `acceptEdits`, `auto`): tasks `start_task` makes there run in it, as on the desktop. A refusal (no such task, an empty prompt) is `ok: false` with the words for the caller. The desktop asks `wait_for_tasks` in chunks of at most 30 s, so a call never outlives a lost link or a cancelled wait by long.
