import path from 'node:path'
import { tmpdir } from 'node:os'
import { allowedLocalRoots } from '../main/ipc/path-allowlist'
import { registerScreenshotHandler } from '../main/servers/chat-screenshot'
import { HostServices } from '../main/host/host-services'
import { ClientRegistry } from './client-registry'
import { loadServerConfig, serverDisplayName } from './server-config'
import { ServerLink, type ServerLinkOptions } from './server-link'
import { LinkChannel } from '../main/host/link/link-channels'
import { loadDirect, stunServersFor } from '../main/host/link/direct'
import { errorMessage } from '../main/host/link/errors'
import { MOVE_FEATURE, MOVE_HYBRID_FEATURE, MOVE_SECRETS_FEATURE } from '../main/host/link/move-streams'
import { SECRETS_HOST_FEATURE } from '../shared/project-secrets'
import { EXTERNAL_MCP_HOST_FEATURE } from '../shared/external-mcp'
import { DATACHANNEL_MANIFEST, prepareDatachannel } from './datachannel-binary'
import { ProcessPowerSave } from './power-save'
import { createServerHostEnv, ensureServerDirs, serverHostInfo, type ServerHostEnv, type ServerManifest, type ServerPaths } from './server-env'
import type { PowerSaveApi } from '../main/sleep-blocker'

export interface ServerHostOptions {
  paths: ServerPaths
  manifest: ServerManifest
  /** The bundle's dir, where the resources are. */
  bundleDir: string
  log: (message: string) => void
  /** Defaults to {@link ProcessPowerSave}. */
  powerSave?: PowerSaveApi
}

/** A running server host: the {@link HostServices} and the {@link ClientRegistry} in front of it. */
export interface ServerHost {
  host: HostServices
  /** Register clients here and call the host's channels as them. */
  clients: ClientRegistry
  env: ServerHostEnv
  /** What the desktop does on quit: PTYs and chats stopped, scrollback saved, the hook server closed. */
  shutdown(): Promise<void>
}

/**
 * The host with the server's Node adapters, started and with every host IPC
 * channel registered on the client registry. No transport: whoever starts it
 * registers clients (the host link in the daemon, a test in process).
 *
 * Phones (plan step 10): the host's MobileService answers them on the server's
 * relay socket, with the relay and name from `server.json`. It stays dormant, as
 * on a desktop with Mobile off, until the first phone pairing turns it on.
 */
export async function startServerHost(options: ServerHostOptions): Promise<ServerHost> {
  ensureServerDirs(options.paths)
  const env = createServerHostEnv({
    paths: options.paths,
    manifest: options.manifest,
    bundleDir: options.bundleDir,
    powerSave: options.powerSave ?? new ProcessPowerSave({ log: options.log }),
    log: options.log
  })
  let host: HostServices | null = null
  const clients = new ClientRegistry({
    onClientGone: (clientId) => host?.detachClient(clientId),
    log: env.log
  })
  host = new HostServices({
    env,
    clients,
    relayRole: 'server',
    // Desktops own the tags; a restart never reuses a revision a desktop quoted.
    projects: { keepUnknownTagIds: true, initialRevision: Date.now() },
    // No window may be attached: shells' and Codex's status comes from their output here.
    terminalStatus: 'host',
    // Every window is on a desktop: a chat's /login asks for the pasted code.
    remoteClients: true,
    phones: {
      relayUrl: () => loadServerConfig(options.paths.dataDir).relayUrl,
      name: () => serverDisplayName(loadServerConfig(options.paths.dataDir))
    }
  })
  await host.start()
  const started = host
  const ipc = clients.createRegistrar(env.log)
  host.registerIpcHandlers(ipc)
  registerScreenshotHandler(ipc, () => [tmpdir(), '/tmp', ...allowedLocalRoots(started.getProjectsData().projects)])

  let stopped: Promise<void> | null = null
  return {
    host: started,
    clients,
    env,
    shutdown: () => {
      stopped ??= started.shutdown()
      return stopped
    }
  }
}

/**
 * The host link in front of a started host: the paired desktops (`desktops.json`
 * in the data dir) reach its channels through the relay named in `server.json`.
 * Not started: call `start()`.
 */
export function createServerLink(server: ServerHost, overrides: Partial<ServerLinkOptions> = {}): ServerLink {
  const dataDir = server.env.paths.dataDir
  const { manifest } = server.env
  const link: ServerLink = new ServerLink({
    relay: server.host.relay,
    identity: server.host.identity,
    registry: server.clients,
    terminals: server.host,
    dataDir,
    relayUrl: () => loadServerConfig(dataDir).relayUrl,
    name: () => serverDisplayName(loadServerConfig(dataDir)),
    build: () => ({ version: manifest.version, commit: manifest.commit, builtAt: manifest.builtAt, bundleSha: manifest.sha256 }),
    host: serverHostInfo,
    log: server.env.log,
    linkCall: (call) => (call.ch === LinkChannel.PairCode ? pairCodeForDesktop(link) : undefined),
    // Project moves (protocol/SERVER.md §14): the host channels and the stream kinds the daemon registers.
    // Project secrets (§15): it keeps them under its own key and serves the `project-secrets-*` channels;
    // a move seals them to the target (`move.secrets`).
    // MCP access (§16): it answers `external-mcp-tool` for its desktops' Settings → MCP access.
    features: [MOVE_FEATURE, MOVE_HYBRID_FEATURE, MOVE_SECRETS_FEATURE, SECRETS_HOST_FEATURE, EXTERNAL_MCP_HOST_FEATURE],
    direct: {
      load: async () => {
        try {
          await prepareDatachannel({ bundleDir: path.dirname(server.env.resourcePath(DATACHANNEL_MANIFEST)), home: server.env.paths.home, log: server.env.log })
        } catch (err) {
          server.env.log(`direct path unavailable: ${errorMessage(err)}`)
          return null
        }
        return loadDirect(server.env.log)
      },
      iceServers: () => stunServersFor(loadServerConfig(dataDir).relayUrl)
    },
    ...overrides
  })
  return link
}

/** `server-pair-code`: a code for another desktop ("Add another device"). */
export async function pairCodeForDesktop(link: ServerLink): Promise<{ code: string; expiresAt: number }> {
  const state = await link.createPairingCode()
  return { code: state.code, expiresAt: state.exp * 1000 }
}
