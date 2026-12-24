# DevTool artifact hosting

Run this optional service on a **dedicated HTTPS origin** alongside the relay. The desktop publishes an encrypted snapshot and does not have to stay online. The service is independent of the relay, pairing database, project servers and agent credentials. No incoming connection to a developer machine is needed.

## Deploy

Use this directory as the Docker build context. From the repository root:

```sh
cd artifact-host
docker compose up -d --build
docker compose exec artifacts node src/main.ts invite
```

The last command prints one 24-hour, single-use invitation. Send it privately to a publisher. In DevTool, open an artifact, click **Share**, and enter the host origin and invitation. The desktop stores the issued publisher token and its private share details in its OS-protected vault. Each publisher token has an independent quota. Treat the token as a bearer credential. Revocation removes its shares and replies.

Point a dedicated hostname at the host. For example, with Caddy running on the same machine:

```caddyfile
artifacts.example.org {
    reverse_proxy 127.0.0.1:8788 {
        header_up X-Real-IP {remote_host}
    }
}
```

The compose service only binds on loopback. Its `TRUST_PROXY=1` assumes the proxy overwrites `X-Real-IP`. Leave this unset on a direct connection. Do not log authorization headers or request bodies. Keep the viewer origin free of analytics, cookies and other applications. Protect the viewer deployment and its build pipeline as trusted client code. Check `GET /healthz` for liveness.

```sh
# Publisher IDs and share counts
docker compose exec artifacts node src/main.ts list
# Disable a reported link by its path ID (never request the fragment)
docker compose exec artifacts node src/main.ts remove SHARE_ID
# Remove all content from a publisher and revoke the publisher
docker compose exec artifacts node src/main.ts revoke PUBLISHER_ID
```

Persistent data lives in the `artifacts-data` volume. The host cleans expired shares and invitations every minute. Configure these positive integer environment variables on the service:

| Variable | Default | Scope |
| --- | ---: | --- |
| PUBLISHER_BYTES | 524288000 | Total encrypted content and replies per publisher |
| PUBLISHER_SHARES | 50 | Active shares per publisher |
| SHARE_DAYS | 30 | Lifetime at publication |
| SHARE_RESPONSES | 1000 | Responses per share, capped at 1000 |

A snapshot has a 20 MiB limit including encoding, and an encrypted response has a 16 KiB limit. Per client IP, the service stops accepting requests after 180 requests or 200 MiB of uploads and downloads within each one-minute window. Apply additional limits at your edge and monitor disk usage. SQLite database and index overhead are outside publisher quotas.

## What the link grants

* **View only** publishes a PNG of the visible preview. HTML and scripts stay on the desktop.
* **Interactive** publishes standalone HTML. Use inline scripts, inline styles and embedded images. Generated content runs in a sandboxed iframe with a restrictive Content Security Policy. Other sites, project APIs, local files and the conversation are unavailable to the preview.
* **Feedback** adds a private response form to an interactive snapshot. A preview calling `window.devtool.select(label, group)` fills in the choice. Recipients can edit it, add a name and a comment, then click Send. Anyone with the full link may submit multiple times. Votes measure preferences and do not authenticate individuals. Only the publisher can retrieve and decrypt responses.

The desktop encrypts each snapshot under a fresh random 256-bit AES-GCM key. A 96-bit IV precedes the ciphertext and 128-bit tag. Associated data binds the share ID and mode. The URL fragment carries the key, which stays in the browser when the viewer fetches the ciphertext. Link recipients can save or forward what they open. Revocation prevents subsequent fetches and removes responses. It cannot erase downloaded copies. The service sees metadata including IP, IDs, modes, sizes, counts and timing. A compromised viewer deployment could read the fragment, plaintext or input.

For feedback the publisher generates an independent ML-KEM-768 and X25519 key pair per share. Their public keys and an independent submission capability are inside the encrypted snapshot. The viewer encapsulates with ML-KEM-768 and generates a fresh ephemeral X25519 key. HKDF-SHA-256 combines both 32-byte secrets in that order, using the UTF-8 string `devtool-feedback/1/<id>` as salt and the SHA-256 digest of the 1088-byte KEM ciphertext plus 32-byte ephemeral public key as info. These 1120 bytes precede the IV and AES-256-GCM encrypted JSON response with the salt as associated data. This versioned application format needs independent cryptographic review before handling sensitive production data. Losing the desktop vault loses access to existing feedback.

## Development

Use Node 24.7 or newer. From this directory, `npm install --ignore-scripts` followed by `npm run build` bundles the viewer's ML-KEM and X25519 implementation locally. `npm start` listens on 127.0.0.1:8788 by default. Override `PORT`, `HOST` and `ARTIFACT_DATA` as needed. Plain HTTP is supported only for localhost development.

With repository development dependencies available, `npm run typecheck` and `npm test` check the service and exercise publisher-to-viewer interoperability against in-memory SQLite. The suite also runs from the repository root via `npx vitest run artifact-host/test`. Build the browser bundle first to include the browser KEM interoperability test.
