import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { KeyFileProvider, SafeStorageKeyProvider, secretAad, serverSecretsKeyPath } from '../src/main/secrets/key-provider'
import { ProjectSecretStore } from '../src/main/secrets/project-secret-store'
import { SecretStore } from '../src/main/secrets/secret-store'
import { materializeTaskSecrets, removeTaskSecrets, sweepTaskSecrets, type MaterializeInput } from '../src/main/secrets/task-secrets'
import { importCandidates, listImportCandidates } from '../src/main/secrets/import-candidates'
import { LocalGitRunner } from '../src/main/git-runner'
import {
  fileSecretNameFor,
  homePointerFor,
  safeSecretTarget,
  secretValuesInFile,
  validFileSecretName,
  validValueSecretName
} from '../src/shared/project-secrets'
import { expectMode } from './helpers/files'

/** Reversible and visibly not plaintext, like safeStorage's output. */
function fakeEncryptor(available = true) {
  return {
    isAvailable: () => available,
    encrypt: (plaintext: string) => Buffer.from(`enc:${Buffer.from(plaintext).toString('hex')}`),
    decrypt: (ciphertext: Buffer) => {
      const text = ciphertext.toString()
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
      return Buffer.from(text.slice(4), 'hex').toString()
    }
  }
}


let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtool-project-secrets-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

describe('names and targets', () => {
  it('takes upper-case env names for values and slugs for files', () => {
    expect(validValueSecretName('AWS_PROFILE')).toBe(true)
    expect(validValueSecretName('aws_profile')).toBe(false)
    expect(validValueSecretName('1KEY')).toBe(false)
    expect(validFileSecretName('aws-credentials')).toBe(true)
    expect(validFileSecretName('-x')).toBe(false)
    expect(validFileSecretName('A')).toBe(false)
  })

  it('keeps targets in home or the project', () => {
    expect(safeSecretTarget('~/.aws/credentials')).toBe('~/.aws/credentials')
    expect(safeSecretTarget('~/./.kube//config')).toBe('~/.kube/config')
    expect(safeSecretTarget('config\\master.key')).toBe('config/master.key')
    expect(safeSecretTarget('~/../etc/passwd')).toBeNull()
    expect(safeSecretTarget('~root/.ssh/id')).toBeNull()
    expect(safeSecretTarget('~')).toBeNull()
    expect(safeSecretTarget('/etc/passwd')).toBeNull()
    expect(safeSecretTarget('a/../../x')).toBeNull()
    expect(safeSecretTarget('.git/config')).toBeNull()
    expect(safeSecretTarget('~/repo/.git/hooks/x')).toBeNull()
  })

  it('names a file after its target and knows the pointer vars', () => {
    expect(fileSecretNameFor('~/.aws/credentials')).toBe('aws-credentials')
    expect(fileSecretNameFor('.env.local')).toBe('env.local')
    expect(fileSecretNameFor('config/master.key')).toBe('config-master.key')
    expect(homePointerFor('~/.kube/config')?.env).toBe('KUBECONFIG')
    expect(homePointerFor('~/.netrc')).toBeNull()
  })

  it('finds the values inside a credentials file', () => {
    expect(secretValuesInFile('[default]\naws_access_key_id = AKIA123\naws_secret_access_key=abc/def\nexport TOKEN="q w"\n# x\n'))
      .toEqual([
        { key: 'aws_access_key_id', value: 'AKIA123' },
        { key: 'aws_secret_access_key', value: 'abc/def' },
        { key: 'TOKEN', value: 'q w' }
      ])
  })
})

describe('key providers', () => {
  it('makes a private key file on first use and keeps it', () => {
    const keyPath = serverSecretsKeyPath(path.join(dir, 'server'))
    expect(keyPath).toBe(path.join(dir, 'server', 'keys', 'secrets.key'))
    const a = new KeyFileProvider(keyPath)
    const blob = a.encrypt(Buffer.from('hello'), 'p|N')
    expect(fs.readFileSync(keyPath).length).toBe(32)
    expectMode(keyPath, 0o600)
    expectMode(path.dirname(keyPath), 0o700)
    expect(blob.includes(Buffer.from('hello'))).toBe(false)
    const b = new KeyFileProvider(keyPath)
    expect(b.decrypt(blob, 'p|N').toString()).toBe('hello')
    expect(() => b.decrypt(blob, 'q|N')).toThrow()
  })

  it('refuses a key file of the wrong size rather than replacing it', () => {
    const keyPath = path.join(dir, 'keys', 'secrets.key')
    fs.mkdirSync(path.dirname(keyPath))
    fs.writeFileSync(keyPath, 'short')
    const keys = new KeyFileProvider(keyPath)
    expect(keys.isAvailable()).toBe(false)
    expect(fs.readFileSync(keyPath, 'utf-8')).toBe('short')
  })

  it('binds safeStorage blobs to their project and name', () => {
    const keys = new SafeStorageKeyProvider(fakeEncryptor())
    const blob = keys.encrypt(Buffer.from([0, 1, 2]), secretAad('p', 'N'))
    expect(keys.decrypt(blob, 'p|N')).toEqual(Buffer.from([0, 1, 2]))
    expect(() => keys.decrypt(blob, 'other|N')).toThrow()
  })
})

describe('ProjectSecretStore', () => {
  const keyFile = () => new KeyFileProvider(path.join(dir, 'keys', 'secrets.key'))

  it('keeps a key redacted when a file repeats it with different values', () => {
    const store = new ProjectSecretStore(dir, keyFile())
    const target = '~/.aws/credentials'
    // `token` was marked before this rule, or on a host without it.
    const moved = { name: 'aws', kind: 'file' as const, target, confirm: false, savedAt: 1, nonSensitive: ['region', 'token'] }
    store.importMoved('p', [{ ...moved, data: Buffer.from('[dev]\nregion=eu-west-1\ntoken=dev-secret-1\n[prod]\nregion=eu-west-1\ntoken=prod-secret-1\n') }])
    expect(store.sensitivity('p', 'aws')).toEqual([{ key: 'region', sensitive: false }, { key: 'token', sensitive: true }])
    expect(store.all().map(row => row.value)).toEqual(['dev-secret-1', 'prod-secret-1'])
    expect(() => store.sensitivity('p', 'aws', { savedAt: 1, key: 'token', sensitive: false })).toThrow(/more than once/)
  })

  it('defaults to sensitive, persists exceptions per key and resets them on replacement', () => {
    const store = new ProjectSecretStore(dir, keyFile())
    const file = 'REGION=test-region-1\nTOKEN=super-private-key'
    store.setFile('p', 'env', '.env', file, { now: 1 })
    store.setValue('p', 'PUBLIC', 'public-value', { now: 1 })
    expect(store.sensitivity('p', 'env')).toEqual([{ key: 'REGION', sensitive: true }, { key: 'TOKEN', sensitive: true }])
    expect(() => store.sensitivity('p', 'env', { savedAt: 1, key: 'MISSING', sensitive: false })).toThrow()
    store.sensitivity('p', 'env', { savedAt: 1, key: 'REGION', sensitive: false })
    store.sensitivity('p', 'PUBLIC', { savedAt: 1, key: 'PUBLIC', sensitive: false })
    const reopened = new ProjectSecretStore(dir, keyFile())
    expect(reopened.all()).toEqual([{ name: 'env.TOKEN', value: 'super-private-key' }])
    expect(reopened.get('p', 'env')?.data.toString()).toBe(file)
    reopened.sensitivity('p', 'PUBLIC', { savedAt: 1, key: 'PUBLIC', sensitive: true })
    reopened.setFile('p', 'env', '.env', file)
    expect(() => reopened.sensitivity('p', 'env', { savedAt: 1, key: 'REGION', sensitive: false })).toThrow(/changed/)
    expect(reopened.all()).toHaveLength(3)
  })

  it('saves values and files encrypted, lists them without values', () => {
    const store = new ProjectSecretStore(path.join(dir, 'data'), keyFile())
    store.setValue('p1', 'API_TOKEN', 'tok-123456789', { now: 5, savedBy: 'mac' })
    store.setFile('p1', 'aws-credentials', '~/.aws//credentials', '[default]\nkey=v\n', { now: 6 })
    const file = path.join(dir, 'data', 'project-secrets.json')
    expectMode(file, 0o600)
    expect(fs.readFileSync(file, 'utf-8')).not.toContain('tok-123456789')
    expect(store.list('p1')).toEqual([
      { name: 'API_TOKEN', kind: 'value', confirm: false, size: 13, savedAt: 5, savedBy: 'mac' },
      { name: 'aws-credentials', kind: 'file', target: '~/.aws/credentials', confirm: false, size: 16, savedAt: 6 }
    ])
    const again = new ProjectSecretStore(path.join(dir, 'data'), keyFile())
    expect(again.get('p1', 'API_TOKEN')?.data.toString()).toBe('tok-123456789')
    expect(again.getAll('p1').map(s => s.name)).toEqual(['API_TOKEN', 'aws-credentials'])
    expect(again.all()).toEqual([{ name: 'API_TOKEN', value: 'tok-123456789' }, { name: 'aws-credentials.key', value: 'v' }])
  })

  it('validates names, targets, sizes and counts', () => {
    const store = new ProjectSecretStore(dir, keyFile())
    expect(() => store.setValue('p', 'lower', 'x')).toThrow()
    expect(() => store.setValue('p', 'K', '')).toThrow()
    expect(() => store.setValue('p', 'K', 'x'.repeat(64 * 1024 + 1))).toThrow()
    expect(() => store.setFile('p', 'f', '/etc/passwd', 'x')).toThrow()
    expect(() => store.setFile('p', 'f', '../x', 'x')).toThrow()
    expect(() => store.setFile('p', 'f', '.env', Buffer.alloc(1024 * 1024 + 1))).toThrow()
    store.setFile('p', 'env', '.env', 'A=1')
    expect(() => store.setFile('p', 'env2', '.env', 'A=2')).toThrow(/already goes/)
    for (let i = 1; i < 200; i++) store.setValue('p', `K${i}`, 'v')
    expect(() => store.setValue('p', 'ONE_TOO_MANY', 'v')).toThrow(/at most 200/)
    // Replacing one is still fine at the limit.
    store.setValue('p', 'K1', 'w')
  })

  it('keeps a replaced secret flag, defaults new ones from the settings', () => {
    const store = new ProjectSecretStore(dir, keyFile())
    expect(store.settings()).toEqual({ deliver: true, confirmNew: false })
    store.setSettings({ confirmNew: true })
    store.setValue('p', 'A', 'x')
    expect(store.list('p')[0].confirm).toBe(true)
    expect(store.setConfirm('p', 'A', false)).toBe(true)
    store.setValue('p', 'A', 'y')
    expect(store.list('p')[0].confirm).toBe(false)
    expect(store.setConfirm('p', 'NOPE', true)).toBe(false)
    expect(new ProjectSecretStore(dir, keyFile()).settings()).toEqual({ deliver: true, confirmNew: true })
  })

  it('deletes one secret or a whole project', () => {
    const store = new ProjectSecretStore(dir, keyFile())
    store.setValue('p', 'A', 'x')
    store.setValue('p', 'B', 'x')
    store.setValue('q', 'A', 'x')
    expect(store.delete('p', 'A')).toBe(true)
    expect(store.delete('p', 'A')).toBe(false)
    store.deleteProject('q')
    expect(store.projectIds()).toEqual(['p'])
  })

  it("doesn't decrypt an entry moved to another project", () => {
    const store = new ProjectSecretStore(dir, keyFile())
    store.setValue('p', 'A', 'secret-value')
    const file = path.join(dir, 'project-secrets.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
    raw.projects.q = raw.projects.p
    fs.writeFileSync(file, JSON.stringify(raw))
    expect(new ProjectSecretStore(dir, keyFile()).get('q', 'A')).toBeNull()
  })

  it('refuses to save without a key', () => {
    const store = new ProjectSecretStore(dir, new SafeStorageKeyProvider(fakeEncryptor(false)))
    expect(store.canSave()).toBe(false)
    expect(() => store.setValue('p', 'A', 'x')).toThrow()
  })
})

describe('migration from secrets.json', () => {
  it('turns remembered values into confirm-flagged value secrets once', () => {
    const enc = fakeEncryptor()
    const old = new SecretStore(dir, enc)
    old.set('p', 'OPENAI_API_KEY', 'sk-123456789', 7)
    old.set('p', 'lower_name', 'v-123456789', 8)
    const store = new ProjectSecretStore(dir, new SafeStorageKeyProvider(enc))
    expect(store.migrateLegacy()).toEqual({ migrated: 2 })
    expect(store.list('p')).toEqual([
      { name: 'lower_name', kind: 'value', confirm: true, size: 11, savedAt: 8 },
      { name: 'OPENAI_API_KEY', kind: 'value', confirm: true, size: 12, savedAt: 7 }
    ])
    expect(store.get('p', 'OPENAI_API_KEY')?.data.toString()).toBe('sk-123456789')
    expect(fs.existsSync(path.join(dir, 'secrets.json'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'secrets.json.migrated'))).toBe(true)
    expect(store.migrateLegacy()).toEqual({ migrated: 0 })
    // Survives a reload (lower-case v1 names included).
    expect(new ProjectSecretStore(dir, new SafeStorageKeyProvider(enc)).list('p')).toHaveLength(2)
  })

  it('waits when nothing decrypts, and never runs with a key file', () => {
    new SecretStore(dir, fakeEncryptor()).set('p', 'A', 'x', 1)
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf-8'))
    raw.projects.p.A.data = Buffer.from('garbage').toString('base64')
    fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify(raw))
    expect(new ProjectSecretStore(dir, new SafeStorageKeyProvider(fakeEncryptor())).migrateLegacy()).toEqual({ migrated: 0 })
    expect(fs.existsSync(path.join(dir, 'secrets.json'))).toBe(true)
    expect(new ProjectSecretStore(dir, new KeyFileProvider(path.join(dir, 'k'))).migrateLegacy()).toEqual({ migrated: 0 })
    expect(fs.existsSync(path.join(dir, 'secrets.json'))).toBe(true)
  })
})

describe('task delivery', () => {
  const git = new LocalGitRunner()
  let configDir: string
  let home: string
  let worktree: string

  beforeEach(() => {
    configDir = path.join(dir, 'config')
    home = path.join(dir, 'home')
    worktree = path.join(dir, 'wt')
    fs.mkdirSync(home)
    fs.mkdirSync(worktree)
    execFileSync('git', ['init', '-q'], { cwd: worktree })
  })

  const secret = (name: string, data: string, extra: { kind?: 'value' | 'file'; target?: string; confirm?: boolean } = {}) => ({
    name, kind: extra.kind ?? (extra.target ? 'file' as const : 'value' as const), target: extra.target, confirm: extra.confirm ?? false, data: Buffer.from(data)
  })
  const run = (secrets: MaterializeInput['secrets'], more: Partial<MaterializeInput> = {}) =>
    materializeTaskSecrets({ configDir, projectId: 'p', taskId: 't1', worktree, homeDir: home, secrets, git, ...more })

  it('gives values as env, project files into the folder and pointer files into a private dir', async () => {
    const out = await run([
      secret('API_TOKEN', 'tok'),
      secret('env', 'A=1\n', { target: '.env' }),
      secret('aws-credentials', '[default]\n', { target: '~/.aws/credentials' }),
      secret('docker', '{}', { target: '~/.docker/config.json' })
    ])
    const taskHome = path.join(configDir, 'task-secrets', 't1', 'home')
    expect(out.conflicts).toEqual([])
    expect(out.env).toEqual({
      API_TOKEN: 'tok',
      AWS_SHARED_CREDENTIALS_FILE: path.join(taskHome, 'aws', 'credentials'),
      DOCKER_CONFIG: path.join(taskHome, 'docker')
    })
    expect(fs.readFileSync(path.join(worktree, '.env'), 'utf-8')).toBe('A=1\n')
    expectMode(path.join(worktree, '.env'), 0o600)
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: worktree }).toString()).toBe('')
    expectMode(path.join(configDir, 'task-secrets', 't1'), 0o700)
    expectMode(path.join(taskHome, 'aws', 'credentials'), 0o600)
    expect(fs.existsSync(path.join(home, '.aws'))).toBe(false)
    // Again: the same answer.
    expect(await run([
      secret('API_TOKEN', 'tok'),
      secret('env', 'A=1\n', { target: '.env' }),
      secret('aws-credentials', '[default]\n', { target: '~/.aws/credentials' }),
      secret('docker', '{}', { target: '~/.docker/config.json' })
    ])).toEqual(out)
  })

  it('holds back confirm-flagged secrets until approved', async () => {
    const secrets = [secret('A', 'x', { confirm: true }), secret('B', 'y')]
    const before = await run(secrets)
    expect(before.env).toEqual({ B: 'y' })
    expect(before.pending).toEqual(['A'])
    const after = await run(secrets, { approved: new Set(['A']) })
    expect(after.env).toEqual({ A: 'x', B: 'y' })
    expect(after.pending).toEqual([])
  })

  it('refuses a tracked project file and a symlink', async () => {
    fs.writeFileSync(path.join(worktree, 'tracked.key'), 'x')
    execFileSync('git', ['add', 'tracked.key'], { cwd: worktree })
    fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(worktree, '.env'))
    const out = await run([secret('k', 'new', { target: 'tracked.key' }), secret('env', 'A=1', { target: '.env' })])
    expect(out.conflicts.map(c => c.name)).toEqual(['k', 'env'])
    expect(fs.readFileSync(path.join(worktree, 'tracked.key'), 'utf-8')).toBe('x')
    expect(fs.existsSync(path.join(dir, 'elsewhere'))).toBe(false)
  })

  it('writes an unknown home file, refuses to overwrite one it did not write, and removes its own at the end', async () => {
    const netrc = path.join(home, '.netrc')
    let out = await run([secret('netrc', 'machine a', { target: '~/.netrc' })])
    expect(out.conflicts).toEqual([])
    expect(fs.readFileSync(netrc, 'utf-8')).toBe('machine a')
    expectMode(netrc, 0o600)

    // A second project wanting different content is refused; the same content is shared.
    const other = await run([secret('netrc', 'machine b', { target: '~/.netrc' })], { projectId: 'q', taskId: 't2' })
    expect(other.conflicts[0].reason).toMatch(/another project/)
    const same = await run([secret('netrc', 'machine a', { target: '~/.netrc' })], { projectId: 'q', taskId: 't3' })
    expect(same.conflicts).toEqual([])

    // The owning project may change it while DevTool's copy is untouched.
    out = await run([secret('netrc', 'machine a2', { target: '~/.netrc' })], { taskId: 't1' })
    expect(out.conflicts).toEqual([])
    expect(fs.readFileSync(netrc, 'utf-8')).toBe('machine a2')

    removeTaskSecrets(configDir, 't1')
    expect(fs.existsSync(netrc)).toBe(true)
    sweepTaskSecrets(configDir, [])
    expect(fs.existsSync(netrc)).toBe(false)
    expect(fs.existsSync(path.join(configDir, 'task-secrets', 't3'))).toBe(false)

    // A file the user has is never overwritten, and never removed.
    fs.writeFileSync(netrc, 'mine')
    out = await run([secret('netrc', 'machine a', { target: '~/.netrc' })])
    expect(out.conflicts[0].reason).toMatch(/didn't write it/)
    expect(fs.readFileSync(netrc, 'utf-8')).toBe('mine')
    fs.writeFileSync(netrc, 'machine a')
    expect((await run([secret('netrc', 'machine a', { target: '~/.netrc' })])).conflicts).toEqual([])
    removeTaskSecrets(configDir, 't1')
    expect(fs.readFileSync(netrc, 'utf-8')).toBe('machine a')
  })

  it('takes away what a deleted secret left behind', async () => {
    await run([secret('env', 'A=1', { target: '.env' }), secret('kube', 'k', { target: '~/.kube/config' })])
    const out = await run([])
    expect(out.written).toEqual([])
    expect(fs.existsSync(path.join(worktree, '.env'))).toBe(false)
    expect(fs.existsSync(path.join(configDir, 'task-secrets', 't1', 'home', 'kube', 'config'))).toBe(false)
  })

  it('sweeps the dirs of tasks that are gone, keeps the live ones', async () => {
    await run([secret('kube', 'k', { target: '~/.kube/config' })])
    await run([secret('kube', 'k', { target: '~/.kube/config' })], { taskId: 't2' })
    expect(sweepTaskSecrets(configDir, ['t2'])).toEqual(['t1'])
    expect(fs.readdirSync(path.join(configDir, 'task-secrets'))).toEqual(['t2'])
    expect(() => removeTaskSecrets(configDir, '../x')).toThrow()
  })
})

describe('import from this host', () => {
  const git = new LocalGitRunner()

  it('lists home credentials and ignored .env files, and imports only those', async () => {
    const home = path.join(dir, 'home')
    const project = path.join(dir, 'project')
    fs.mkdirSync(path.join(home, '.aws'), { recursive: true })
    fs.writeFileSync(path.join(home, '.aws', 'credentials'), '[default]\n')
    fs.writeFileSync(path.join(home, '.secret'), 'no')
    fs.mkdirSync(path.join(project, 'api', 'deep'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: project })
    fs.writeFileSync(path.join(project, '.gitignore'), '.env*\n')
    fs.writeFileSync(path.join(project, '.env'), 'A=1\n')
    fs.writeFileSync(path.join(project, 'api', '.env.local'), 'B=2\n')
    fs.writeFileSync(path.join(project, 'api', 'deep', '.env'), 'C=3\n')
    fs.writeFileSync(path.join(project, '.envrc.example'), 'tracked')
    execFileSync('git', ['add', '-f', '.gitignore', '.envrc.example'], { cwd: project })

    const ctx = { homeDir: home, projectDir: project, git }
    const list = await listImportCandidates(ctx)
    expect(list.map(c => [c.target, c.name, c.size])).toEqual([
      ['~/.aws/credentials', 'aws-credentials', 10],
      ['.env', 'env', 4],
      ['api/.env.local', 'api-env.local', 4]
    ])

    const store = new ProjectSecretStore(path.join(dir, 'data'), new KeyFileProvider(path.join(dir, 'k')))
    const result = await importCandidates(store, 'p', [{ target: '~/.aws/credentials' }, { target: '.env', name: 'dotenv' }, { target: '~/.secret' }], ctx)
    expect(result.imported.map(i => i.name)).toEqual(['aws-credentials', 'dotenv'])
    expect(result.errors.map(e => e.target)).toEqual(['~/.secret'])
    expect(store.get('p', 'dotenv')?.data.toString()).toBe('A=1\n')
  })

  it('skips a project .env that is a symlink, even to a file in home', async () => {
    const home = path.join(dir, 'home')
    const project = path.join(dir, 'project')
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'PRIVATE')
    fs.mkdirSync(project, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: project })
    fs.writeFileSync(path.join(project, '.gitignore'), '.env*\n')
    fs.symlinkSync(path.join(home, '.ssh', 'id_ed25519'), path.join(project, '.env'))
    const ctx = { homeDir: home, projectDir: project, git }
    expect((await listImportCandidates(ctx)).map(c => c.target)).toEqual([])
    const store = new ProjectSecretStore(path.join(dir, 'data'), new KeyFileProvider(path.join(dir, 'k')))
    const result = await importCandidates(store, 'p', [{ target: '.env' }], ctx)
    expect(result.imported).toEqual([])
    expect(store.has('p', 'env')).toBe(false)
  })
})
