import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { b64uEncode } from '../protocol/ts/encoding.ts'
import { generateX25519, type KeyPair } from '../protocol/ts/keys.ts'
import { moveKemKey } from '../protocol/ts/hybrid.ts'
import { openBox, openMoveBox, sealBox, HYBRID_SEAL_VERSION } from '../protocol/ts/seal.ts'
import { emptyArchive } from '../src/shared/archive'
import type { MoveJob, MoveManifest } from '../src/shared/host-move'
import { createMainStream, type Project, type ProjectsData } from '../src/shared/types'
import { HostMoves, type HostMovesDeps } from '../src/main/host-move/host-moves'
import { abortMove, applyMove } from '../src/main/host-move/apply'
import { checkManifest } from '../src/main/host-move/manifest-check'
import { MoveGit } from '../src/main/host-move/git'
import { movePackFile, moveStagingDir, packMove } from '../src/main/host-move/pack'
import { readMovePack } from '../src/main/host-move/pack-format'
import { safeSecretTarget as safeSecretTargetFor } from '../src/shared/project-secrets'
import { MOVE_SECRETS_ENTRY, openMoveSecrets, type MoveSecretsHost } from '../src/main/host-move/secrets'
import { KeyFileProvider } from '../src/main/secrets/key-provider'
import { ProjectSecretStore } from '../src/main/secrets/project-secret-store'
import { registerHostMoveHandlers } from '../src/main/ipc/host-move'
import { ClientRegistry } from '../src/server/client-registry'

/** Project secrets travelling with a move (secrets plan step 4): sealed to the target, opened only there. */

const tmpDirs: string[] = []
function tmp(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function project(id: string, dir: string): Project {
  return { id, name: id, directory: dir, streams: [createMainStream(id)] }
}

/** A host: its own config dir, key file, identity and secret store, with HostMoves on its channels. */
function testHost(root: string, name: string, initial: Project[]) {
  const configDir = path.join(root, `cfg-${name}`)
  const homeDir = path.join(root, `home-${name}`)
  fs.mkdirSync(homeDir, { recursive: true })
  const identity: KeyPair = generateX25519()
  const store = new ProjectSecretStore(configDir, new KeyFileProvider(path.join(root, `keys-${name}`, 'secrets.key')))
  const seed = generateX25519().priv
  const secrets: MoveSecretsHost = {
    exportProject: (projectId) => store.exportProject(projectId),
    names: (projectId) => store.list(projectId).map(s => s.name),
    targets: (projectId) => Object.fromEntries(store.list(projectId).flatMap(s => s.target ? [[s.name, s.target]] : [])),
    importMoved: (projectId, list) => store.importMoved(projectId, list),
    remove: (projectId, names) => { for (const n of names) store.delete(projectId, n) },
    deleteProject: (projectId) => store.deleteProject(projectId),
    kemPublicKey: () => moveKemKey(seed).publicKey,
    open: (sealed) => openMoveBox(sealed, identity.priv, seed)
  }
  let data: ProjectsData = { projects: initial, tags: [], projectOrder: initial.map(p => p.id), pinnedItems: [] }
  const deps: HostMovesDeps = {
    configDir, isServer: true,
    moveHost: () => ({ homeDir, env: { ...process.env } }),
    peek: () => data,
    commit: (next) => { data = next },
    archive: () => emptyArchive(),
    notes: () => undefined,
    forgetNotes: () => {},
    statusOf: () => null,
    subscribeStatus: () => () => {},
    liveTabs: () => [],
    stopTabs: vi.fn(async () => {}),
    endTabs: vi.fn(async () => {}),
    agentClis: async () => ({ clis: { claude: { found: false }, codex: { found: false }, pi: { found: false }, gemini: { found: false }, vibe: { found: false } }, platform: process.platform, checkedAt: 0 }),
    progress: () => {},
    log: () => {},
    secrets
  }
  const moves = new HostMoves(deps)
  const registry = new ClientRegistry()
  registerHostMoveHandlers(registry.createRegistrar(), { moves: () => moves })
  registry.registerClient('link:desk:main', () => {})
  const call = (ch: string, ...args: unknown[]) => registry.call('link:desk:main', ch, args)
  return { configDir, homeDir, identity, store, secrets, moves, call, sealTo: { x25519Pub: b64uEncode(identity.pub) }, data: () => data }
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A plain project folder with a delivered copy of its `.env.local` secret, and the source/target hosts. */
function fixture() {
  const root = tmp('move-secrets-')
  const dir = path.join(root, 'home-a', 'app')
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'README'), 'hello\n')
  fs.writeFileSync(path.join(dir, '.env.local'), 'TOKEN=abc\n')
  // Same target as a secret but other content: the user's own file, it travels as it is.
  fs.writeFileSync(path.join(dir, 'config', 'master.key'), 'edited by hand\n')
  const a = testHost(root, 'a', [project('p', dir)])
  const b = testHost(root, 'b', [])
  a.store.setValue('p', 'API_TOKEN', 'tok-123456789', { confirm: false, now: 1000 })
  a.store.setFile('p', 'env-local', '.env.local', 'TOKEN=abc\n', { confirm: true, now: 2000 })
  a.store.setFile('p', 'master-key', 'config/master.key', 'the real key\n', { confirm: false })
  a.store.setFile('p', 'aws-credentials', '~/.aws/credentials', '[default]\naws_secret_access_key = s3cr3t-value\n', { confirm: false })
  return { root, dir, a, b }
}

async function moveOver(fx: ReturnType<typeof fixture>, moveId: string, sealTo?: { x25519Pub: string; kemPub?: string }) {
  const { a, b } = fx
  await a.call('move-quiesce', { projectId: 'p', moveId, force: true })
  const packed = await a.call('move-pack', { moveId, projectId: 'p', choices: {}, ...(sealTo ? { sealTo } : {}) }) as { bytes: number; secrets?: number }
  fs.mkdirSync(moveStagingDir(b.configDir, moveId), { recursive: true })
  fs.copyFileSync(movePackFile(a.configDir, moveId), movePackFile(b.configDir, moveId))
  await b.call('move-apply', { moveId, targetDir: '~/app' })
  await waitFor(async () => ['ready', 'failed'].includes((await b.call('move-status', { moveId }) as MoveJob | null)?.state ?? ''), 'apply')
  return { packed, job: await b.call('move-status', { moveId }) as MoveJob }
}

describe('project secrets on a move', { timeout: 30_000 }, () => {
  it('seals them to the target, which stores them under its own key; the source drops its copy once through', async () => {
    const fx = fixture()
    const { a, b } = fx
    const kemPub = await b.call('move-kem-key') as string
    const { packed, job } = await moveOver(fx, 'm1', { ...b.sealTo, kemPub })
    expect(packed.secrets).toBe(4)
    expect(job.error).toBeUndefined()
    expect(job.done).toContain('secrets')
    expect(job.writtenSecrets).toEqual({ projectId: 'p', names: expect.arrayContaining(['API_TOKEN', 'env-local', 'master-key', 'aws-credentials']) })

    // Same names, kinds, targets, flags and dates; decrypted with B's own key file.
    expect(b.store.list('p')).toEqual(a.store.list('p').map(s => expect.objectContaining({ name: s.name, kind: s.kind, confirm: s.confirm, savedAt: s.savedAt, ...(s.target ? { target: s.target } : {}) })))
    expect(b.store.get('p', 'API_TOKEN')?.data.toString()).toBe('tok-123456789')
    expect(b.store.get('p', 'aws-credentials')?.data.toString()).toContain('s3cr3t-value')
    expect(fs.readFileSync(path.join(fx.root, 'cfg-b', 'project-secrets.json'), 'utf8')).not.toContain('tok-123456789')

    // The delivered copy of .env.local travels sealed, not as a file; the hand-edited one travels.
    const dirB = path.join(b.homeDir, 'app')
    expect(fs.existsSync(path.join(dirB, '.env.local'))).toBe(false)
    expect(fs.readFileSync(path.join(dirB, 'config', 'master.key'), 'utf8')).toBe('edited by hand\n')
    expect(fs.readFileSync(path.join(dirB, 'README'), 'utf8')).toBe('hello\n')

    // The desktop's staging only ever held ciphertext: nothing in the pack reads as a value.
    const unpacked = path.join(fx.root, 'peek')
    await readMovePack(movePackFile(a.configDir, 'm1'), unpacked)
    const manifest = JSON.parse(fs.readFileSync(path.join(unpacked, 'manifest.json'), 'utf8')) as MoveManifest
    expect(manifest.secrets).toEqual({ entry: MOVE_SECRETS_ENTRY, count: 4 })
    const sealed = fs.readFileSync(path.join(unpacked, MOVE_SECRETS_ENTRY))
    expect(sealed[0]).toBe(HYBRID_SEAL_VERSION)
    expect(sealed.toString('latin1')).not.toMatch(/tok-123456789|s3cr3t|API_TOKEN/)
    // Only B's identity opens it.
    expect(() => a.secrets.open(new Uint8Array(sealed))).toThrow()

    // Frozen until the switch: A still has them; after finishing, they are gone from A.
    expect(a.store.list('p')).toHaveLength(4)
    await a.call('move-finish-source', { moveId: 'm1', projectId: 'p', movedTo: 'B' })
    expect(a.store.list('p')).toEqual([])
    expect(b.store.list('p')).toHaveLength(4)
  })

  it('without sealTo (an older target) the secrets stay on the source and their file copies travel as before', async () => {
    const fx = fixture()
    const { a, b } = fx
    const { packed, job } = await moveOver(fx, 'm2')
    expect(packed.secrets).toBeUndefined()
    expect(job.state).toBe('ready')
    expect(b.store.list('p')).toEqual([])
    expect(fs.readFileSync(path.join(b.homeDir, 'app', '.env.local'), 'utf8')).toBe('TOKEN=abc\n')
    await a.call('move-finish-source', { moveId: 'm2', projectId: 'p', movedTo: 'B' })
    expect(a.store.list('p')).toHaveLength(4)
  })

  it('a cancelled move keeps the source\'s secrets; the target\'s abort removes the ones it added and keeps its own', async () => {
    const fx = fixture()
    const { a, b } = fx
    b.store.setValue('p', 'API_TOKEN', 'older-value-1234', { confirm: true })
    b.store.setValue('p', 'OWN_ONLY', 'b-only-value-123', { confirm: false })
    const { job } = await moveOver(fx, 'm3', b.sealTo)
    expect(job.state).toBe('ready')
    // What was already here is kept, never overwritten by a pack, with a warning.
    expect(b.store.get('p', 'API_TOKEN')?.data.toString()).toBe('older-value-1234')
    expect(b.store.get('p', 'API_TOKEN')?.confirm).toBe(true)
    expect(job.writtenSecrets?.names).not.toContain('API_TOKEN')
    expect(job.warnings).toContain('The secret API_TOKEN was already here and was kept.')

    await b.call('move-abort', { moveId: 'm3' })
    expect(b.store.list('p').map(s => s.name).sort()).toEqual(['API_TOKEN', 'OWN_ONLY'])
    await a.call('move-release', { projectId: 'p', moveId: 'm3' })
    expect(a.store.list('p')).toHaveLength(4)
  })

  it('fails the apply when the pack was sealed to another host or this host keeps no secrets', async () => {
    const fx = fixture()
    const { a, b } = fx
    const other = generateX25519()
    const { job } = await moveOver(fx, 'm4', { x25519Pub: b64uEncode(other.pub) })
    expect(job.state).toBe('failed')
    expect(job.error).toMatchObject({ step: 'secrets', message: expect.stringMatching(/can't be opened/) })
    expect(b.store.list('p')).toEqual([])
    await a.call('move-release', { projectId: 'p', moveId: 'm4' })

    const packed = await packMove({
      moveId: 'm5', configDir: a.configDir, project: a.data().projects[0], archive: emptyArchive(), choices: {}, host: { homeDir: a.homeDir, env: { ...process.env } },
      secrets: { list: a.store.exportProject('p'), recipient: b.identity.pub }
    })
    const noSecrets = await applyMove({ moveId: 'm5', configDir: path.join(fx.root, 'cfg-c'), targetDir: path.join(fx.root, 'c', 'app'), host: { homeDir: path.join(fx.root, 'c'), env: { ...process.env } }, packFile: packed.file })
    expect(noSecrets.error).toMatchObject({ step: 'secrets', message: expect.stringMatching(/can't keep secrets/) })
    expect(abortMove(path.join(fx.root, 'cfg-c'), 'm5')?.state).toBe('aborted')
  })

  it('refuses a bad sealTo and a manifest with a bad secrets entry', async () => {
    const fx = fixture()
    const { a } = fx
    await a.call('move-quiesce', { projectId: 'p', moveId: 'm6', force: true })
    await expect(a.call('move-pack', { moveId: 'm6', projectId: 'p', choices: {}, sealTo: { x25519Pub: 'not/base64' } })).rejects.toThrow()
    await expect(a.call('move-pack', { moveId: 'm6', projectId: 'p', choices: {}, sealTo: { x25519Pub: 'AAAA' } })).rejects.toThrow(/32 bytes/)

    const git = new MoveGit({ homeDir: a.homeDir, env: { ...process.env } })
    const base: MoveManifest = {
      v: 1, moveId: 'm7', createdAt: 0, projectId: 'p', projectName: 'p', sourceDir: '/x', sourceHome: '/h', git: false, remotes: [],
      fullBundle: false, branches: [], repos: [{ key: 'main', dir: '/x', targetRel: '', branch: null, head: null, fileCount: 0, statusCount: 0 }],
      sessions: [], project: 'project.json', archive: 'archive.json'
    }
    await expect(checkManifest({ ...base, secrets: { entry: MOVE_SECRETS_ENTRY, count: 2 } }, 'm7', git, fx.root)).resolves.toBeUndefined()
    await expect(checkManifest({ ...base, secrets: { entry: '../secrets.sealed', count: 2 } }, 'm7', git, fx.root)).rejects.toThrow(/secrets entry/)
    await expect(checkManifest({ ...base, secrets: { entry: MOVE_SECRETS_ENTRY, count: 0 } }, 'm7', git, fx.root)).rejects.toThrow(/secrets count/)
  })

  it('normalises moved targets and refuses an unsafe one or an unknown kind', () => {
    const key = generateX25519()
    const seal = (secrets: unknown[]): Uint8Array => sealBox(new TextEncoder().encode(JSON.stringify({ v: 1, projectId: 'p', secrets })), key.pub)
    const open = (sealed: Uint8Array): Uint8Array => openBox(sealed, key.priv)
    const data = Buffer.from('A=1\n').toString('base64')
    expect(openMoveSecrets(seal([{ name: 'env', kind: 'file', target: ' .\\env.local', confirm: false, savedAt: 1, data }]), open, 'p')[0].target).toBe(safeSecretTargetFor(' .\\env.local'))
    expect(() => openMoveSecrets(seal([{ name: 'env', kind: 'file', target: '../.env', confirm: false, savedAt: 1, data }]), open, 'p')).toThrow(/bad target/)
    expect(() => openMoveSecrets(seal([{ name: 'X', kind: 'other', confirm: false, savedAt: 1, data }]), open, 'p')).toThrow(/damaged/)
  })
})
