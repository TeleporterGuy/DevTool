import { isGitDirName } from '../src/main/host-move/manifest-check'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { execFileSync } from 'child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultMoveTarget, isGroupChosen, isMoveSkipName, resolveMoveTarget, type MoveApplyStep, type MoveManifest } from '../src/shared/host-move'
import { emptyArchive, type ProjectArchive } from '../src/shared/archive'
import { createMainStream, type Project } from '../src/shared/types'
import { abortMove, applyMove, readMoveJob } from '../src/main/host-move/apply'
import type { MoveHostEnv } from '../src/main/host-move/git'
import { deleteLeftover, listLeftovers, recordLeftover } from '../src/main/host-move/leftovers'
import { ensureMoveStaging, packMove } from '../src/main/host-move/pack'
import { readMovePack, writeMovePack, type MovePackSource } from '../src/main/host-move/pack-format'
import { scanMove } from '../src/main/host-move/scan'
import { claudeProjectSlug } from '../src/main/ipc/agents'
import { piSessionDirName } from '../src/main/agent-session-move'
import { expectMode, hasFileModes } from './helpers/files'

const tmpDirs: string[] = []
function tmp(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1'
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV }
  for (const name of ['CODEX_HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name]
  return env
}

function hostAt(homeDir: string): MoveHostEnv {
  fs.mkdirSync(homeDir, { recursive: true })
  return { homeDir, env: cleanEnv() }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...cleanEnv(), HOME: cwd }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function write(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  if (mode !== undefined) fs.chmodSync(file, mode)
}

const C1 = '11111111-1111-4111-8111-111111111111'
const C2 = '22222222-2222-4222-8222-222222222222'
const P1 = '33333333-3333-4333-8333-333333333333'
const X1 = '44444444-4444-4444-8444-444444444444'

/**
 * A project at `<homeA>/code/app`, cloned from a bare origin: an unpushed commit on
 * main and on `feature`, a stash, a staged and an unstaged change, untracked and
 * ignored files (`node_modules` and a too-large file to skip), a symlink, an
 * executable, a worktree in `.worktrees/feat`, and Claude, Pi and Codex sessions.
 */
function sourceFixture() {
  const root = tmp('host-move-')
  const origin = path.join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', '-b', 'main', origin)
  const homeA = path.join(root, 'home-a')
  const dir = path.join(homeA, 'code', 'app')
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  git(root, 'clone', '-q', origin, dir)
  git(dir, 'checkout', '-q', '-b', 'main')
  write(path.join(dir, 'README'), 'hello\n')
  write(path.join(dir, 'run.sh'), '#!/bin/sh\necho hi\n', 0o755)
  write(path.join(dir, '.gitignore'), 'node_modules/\n.env\n.worktrees/\n*.bin\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'init')
  git(dir, 'push', '-q', '-u', 'origin', 'main')
  // Pushed, then never touched again.
  git(dir, 'branch', 'pushed')
  git(dir, 'push', '-q', 'origin', 'pushed')
  // Unpushed: one on main, a branch of its own.
  write(path.join(dir, 'src', 'a.ts'), 'export const a = 1\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'local work')
  git(dir, 'checkout', '-q', '-b', 'feature')
  write(path.join(dir, 'feature.txt'), 'feature\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'feature')
  git(dir, 'checkout', '-q', 'main')
  // A stash.
  write(path.join(dir, 'README'), 'stashed\n')
  git(dir, 'stash', '-q')
  // Staged, unstaged, untracked, ignored.
  write(path.join(dir, 'staged.txt'), 'staged\n')
  git(dir, 'add', 'staged.txt')
  write(path.join(dir, 'README'), 'hello\ndirty\n')
  fs.chmodSync(path.join(dir, 'run.sh'), 0o644)
  write(path.join(dir, 'notes.txt'), 'notes\n')
  write(path.join(dir, 'tool.sh'), '#!/bin/sh\n', 0o755)
  fs.symlinkSync('README', path.join(dir, 'readme-link'))
  write(path.join(dir, '.env'), 'SECRET=1\n')
  write(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(1000))
  fs.writeFileSync(path.join(dir, 'big.bin'), '')
  fs.truncateSync(path.join(dir, 'big.bin'), 51 * 1024 * 1024)
  // A worktree with its own branch, a change and an untracked file.
  const wt = path.join(dir, '.worktrees', 'feat')
  git(dir, 'worktree', 'add', '-q', '-b', 'wt-branch', wt)
  write(path.join(wt, 'src', 'a.ts'), 'export const a = 2\n')
  write(path.join(wt, 'scratch.md'), 'scratch\n')

  // Sessions.
  const claudeRoot = path.join(homeA, '.claude', 'projects')
  write(path.join(claudeRoot, claudeProjectSlug(dir), `${C1}.jsonl`), `${JSON.stringify({ type: 'user', cwd: dir, sessionId: C1 })}\n${JSON.stringify({ type: 'assistant', message: 'hi' })}\n`)
  write(path.join(claudeRoot, claudeProjectSlug(dir), C1, 'subagents', 'agent-1.jsonl'), `${JSON.stringify({ cwd: dir })}\n`)
  write(path.join(claudeRoot, claudeProjectSlug(wt), `${C2}.jsonl`), `${JSON.stringify({ type: 'user', cwd: wt })}\n`)
  const piFile = path.join(homeA, '.pi', 'agent', 'sessions', piSessionDirName(dir), `2026-11-26T10-00-00-000Z_${P1}.jsonl`)
  write(piFile, `${JSON.stringify({ type: 'session', id: P1, cwd: dir })}\n`)
  const codexRel = path.join('sessions', '2026', '11', '26', `rollout-2026-11-26T10-00-00-${X1}.jsonl`)
  write(path.join(homeA, '.codex', codexRel), `${JSON.stringify({ type: 'session_meta', payload: { id: X1, cwd: dir } })}\n`)

  const main = createMainStream('p')
  main.tasks = [{
    id: 't1', name: 'work', panes: [{ id: 'pane', activeTabId: 'a', tabs: [
      { id: 'a', type: 'claude-chat', title: 'Claude', sessionId: C1 },
      { id: 'b', type: 'pi', title: 'Pi', sessionId: P1 },
      { id: 'c', type: 'codex-chat', title: 'Codex', sessionId: X1 },
      { id: 'd', type: 'editor', title: 'README', filePath: path.join(dir, 'README') }
    ] }]
  } as never]
  const project: Project = {
    id: 'p', name: 'app', directory: dir,
    streams: [main, { id: 's-feat', name: 'feat', tasks: [], workspace: { worktreePath: wt, branchName: 'wt-branch', baseBranch: 'main', relativeProjectPath: '' } }]
  }
  const archive: ProjectArchive = {
    ...emptyArchive(),
    tasks: [{ task: { id: 'old', name: 'old', panes: [{ id: 'q', activeTabId: 'e', tabs: [{ id: 'e', type: 'claude', title: 'Claude', sessionId: C2 }] }] } as never, streamId: 's-feat', streamName: 'feat', dir: wt, archivedAt: 1 }]
  }
  return { root, origin, homeA, dir, wt, project, archive, codexRel, hostA: hostAt(homeA), configA: path.join(root, 'config-a') }
}

function target(fx: ReturnType<typeof sourceFixture>) {
  const homeB = path.join(fx.root, 'home-b')
  return { homeB, hostB: hostAt(homeB), configB: path.join(fx.root, 'config-b'), dirB: path.join(homeB, 'work', 'app') }
}

function expectMoved(fx: ReturnType<typeof sourceFixture>, t: ReturnType<typeof target>) {
  const { dir, wt } = fx
  const { dirB, homeB } = t
  const wtB = path.join(dirB, '.worktrees', 'feat')
  for (const branch of ['main', 'feature', 'pushed', 'wt-branch']) {
    expect(git(dirB, 'rev-parse', `refs/heads/${branch}`)).toBe(git(dir, 'rev-parse', `refs/heads/${branch}`))
  }
  expect(git(dirB, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(git(dirB, 'rev-parse', '--abbrev-ref', 'main@{upstream}')).toBe('origin/main')
  expect(git(dirB, 'status', '--porcelain', '--untracked-files=no')).toBe(git(dir, 'status', '--porcelain', '--untracked-files=no'))
  expect(git(dirB, 'diff', '--cached')).toBe(git(dir, 'diff', '--cached'))
  expect(git(dirB, 'diff')).toBe(git(dir, 'diff'))
  expect(git(dirB, 'stash', 'list', '--format=%H')).toBe(git(dir, 'stash', 'list', '--format=%H'))
  expect(git(dirB, 'show', 'stash@{0}:README')).toBe('stashed')
  expect(fs.readFileSync(path.join(dirB, 'README'), 'utf8')).toBe('hello\ndirty\n')
  expect(fs.readFileSync(path.join(dirB, '.env'), 'utf8')).toBe('SECRET=1\n')
  expect(fs.readFileSync(path.join(dirB, 'notes.txt'), 'utf8')).toBe('notes\n')
  expectMode(path.join(dirB, 'tool.sh'), 0o755)
  expect(fs.readlinkSync(path.join(dirB, 'readme-link'))).toBe('README')
  expect(fs.existsSync(path.join(dirB, 'node_modules'))).toBe(false)
  expect(fs.existsSync(path.join(dirB, 'big.bin'))).toBe(false)
  // The worktree, at the same place under the folder.
  expect(git(wtB, 'symbolic-ref', '--short', 'HEAD')).toBe('wt-branch')
  expect(fs.readFileSync(path.join(wtB, 'src', 'a.ts'), 'utf8')).toBe('export const a = 2\n')
  expect(fs.readFileSync(path.join(wtB, 'scratch.md'), 'utf8')).toBe('scratch\n')
  expect(git(wtB, 'status', '--porcelain')).toBe(git(wt, 'status', '--porcelain'))
  // Sessions, in their new folders with `cwd` rewritten.
  const claudeB = path.join(homeB, '.claude', 'projects')
  const c1 = fs.readFileSync(path.join(claudeB, claudeProjectSlug(dirB), `${C1}.jsonl`), 'utf8').split('\n')
  expect(JSON.parse(c1[0]).cwd).toBe(dirB)
  expect(JSON.parse(c1[1])).toEqual({ type: 'assistant', message: 'hi' })
  expect(JSON.parse(fs.readFileSync(path.join(claudeB, claudeProjectSlug(dirB), C1, 'subagents', 'agent-1.jsonl'), 'utf8')).cwd).toBe(dirB)
  expect(JSON.parse(fs.readFileSync(path.join(claudeB, claudeProjectSlug(wtB), `${C2}.jsonl`), 'utf8')).cwd).toBe(wtB)
  const pi = path.join(homeB, '.pi', 'agent', 'sessions', piSessionDirName(dirB), `2026-11-26T10-00-00-000Z_${P1}.jsonl`)
  expect(JSON.parse(fs.readFileSync(pi, 'utf8')).cwd).toBe(dirB)
  expect(JSON.parse(fs.readFileSync(path.join(homeB, '.codex', fx.codexRel), 'utf8')).payload.cwd).toBe(dirB)
  // The source is untouched.
  expect(fs.readFileSync(path.join(dir, 'README'), 'utf8')).toBe('hello\ndirty\n')
  expect(fs.existsSync(path.join(dir, 'node_modules', 'pkg', 'index.js'))).toBe(true)
}

describe('host-move shared helpers', () => {
  it('defaults the target to the same place under home', () => {
    expect(defaultMoveTarget('/Users/me/local/app', '/Users/me')).toBe('~/local/app')
    expect(defaultMoveTarget('/Users/me', '/Users/me/')).toBe('~')
    expect(defaultMoveTarget('/srv/app', '/Users/me')).toBe('/srv/app')
    expect(defaultMoveTarget('C:\\Users\\me\\app', 'C:\\Users\\me')).toBe('~/app')
    expect(resolveMoveTarget('~/local/app', '/home/me')).toBe('/home/me/local/app')
    expect(resolveMoveTarget('/srv/app/', '/home/me')).toBe('/srv/app')
  })

  it('skips the denylist and lets a ticked group back in', () => {
    expect(isMoveSkipName('node_modules')).toBe(true)
    expect(isMoveSkipName('debug.log')).toBe(true)
    expect(isMoveSkipName('src')).toBe(false)
    expect(isGroupChosen({ id: 'g', skipped: 'denylist' }, {})).toBe(false)
    expect(isGroupChosen({ id: 'g', skipped: 'denylist' }, { include: ['g'] })).toBe(true)
    expect(isGroupChosen({ id: 'g' }, { exclude: ['g'] })).toBe(false)
  })
})

describe('scanMove', { timeout: 30_000 }, () => {
  it('previews what the remote lacks, the changes, the files and the sessions', async () => {
    const fx = sourceFixture()
    const scan = await scanMove(fx.project, fx.archive, fx.hostA)
    expect(scan.blockers).toEqual([])
    expect(scan.git).toBe(true)
    expect(scan.defaultTarget).toBe('~/code/app')
    expect(scan.cloneRemote).toEqual({ name: 'origin', url: fx.origin })
    const byName = Object.fromEntries(scan.branches.map(b => [b.name, b]))
    expect(byName.main).toMatchObject({ upstream: 'origin/main', ahead: 1, unpushed: 1 })
    expect(byName.feature).toMatchObject({ upstream: null, ahead: null, unpushed: 2 })
    expect(byName.pushed.unpushed).toBe(0)
    // main's commit is also on feature and wt-branch: counted once.
    expect(scan.unpushedCommits).toBe(2)
    expect(scan.stashCount).toBe(1)
    expect(scan.repos.map(r => [r.key, r.targetRel, r.branch])).toEqual([['main', '', 'main'], ['wt-1', '.worktrees/feat', 'wt-branch']])
    const main = scan.repos[0]
    expect(main.staged).toEqual([{ status: 'A', path: 'staged.txt' }])
    // run.sh changed only its mode, which git on Windows does not see.
    expect(main.unstaged.map(c => c.path).sort()).toEqual(hasFileModes ? ['README', 'run.sh'] : ['README'])
    const groups = Object.fromEntries(main.groups.map(g => [`${g.kind}:${g.path}`, g]))
    expect(groups['ignored:node_modules']).toMatchObject({ skipped: 'denylist', files: 1, bytes: 1000 })
    expect(groups['ignored:big.bin']).toMatchObject({ skipped: 'too-large', bytes: 51 * 1024 * 1024 })
    expect(groups['ignored:.env']).toMatchObject({ files: 1, bytes: 9 })
    expect(groups['untracked:notes.txt']).toBeTruthy()
    expect(groups['untracked:readme-link']).toBeTruthy()
    // The worktree folder is its own repo, never the main folder's files.
    expect(main.groups.some(g => g.path.startsWith('.worktrees'))).toBe(false)
    expect(scan.repos[1].groups.map(g => g.path)).toEqual(['scratch.md'])
    expect(scan.sessions.map(s => `${s.kind}:${s.sessionId}`).sort()).toEqual([`claude:${C1}`, `claude:${C2}`, `codex:${X1}`, `pi:${P1}`])
    expect(scan.missingSessions).toEqual([])
    expect(scan.deltaBytes).toBeGreaterThan(0)
    expect(scan.deltaBytes).toBeLessThan(1024 * 1024)
    expect(scan.fullBundleBytes).toBeGreaterThan(0)
  })

  it('groups every match of a denylist entry in one row and gives a big nested folder its own', async () => {
    const root = tmp('host-move-groups-')
    const homeA = path.join(root, 'a')
    const dir = path.join(homeA, 'app')
    fs.mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', 'trunk')
    write(path.join(dir, '.gitignore'), 'node_modules\n*.log\nvendor\ndata\nnotes.txt\n')
    write(path.join(dir, 'x.txt'), 'x\n')
    write(path.join(dir, 'web', 'index.js'), 'i\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'one')
    write(path.join(dir, 'web', 'node_modules', 'a.js'), 'a')
    write(path.join(dir, 'api', 'node_modules', 'b.js'), 'b')
    write(path.join(dir, 'web', 'dev.log'), 'l')
    write(path.join(dir, 'api', 'test.log'), 'l')
    write(path.join(dir, 'ruby', 'vendor', 'bundle', 'gem.rb'), 'g')
    write(path.join(dir, 'web', 'data', 'big.bin'), 'd'.repeat(2 * 1024 * 1024))
    write(path.join(dir, 'web', 'notes.txt'), 'n')
    const project: Project = { id: 'g', name: 'app', directory: dir, streams: [createMainStream('g')] }
    const scan = await scanMove(project, emptyArchive(), hostAt(homeA))
    const groups = Object.fromEntries(scan.repos[0].groups.map(g => [g.path, g]))
    expect(groups['node_modules']).toMatchObject({ skipped: 'denylist', places: 2, files: 2 })
    expect(groups['*.log']).toMatchObject({ skipped: 'denylist', places: 2, files: 2 })
    expect(groups['vendor/bundle']).toMatchObject({ skipped: 'denylist', places: 1, files: 1 })
    expect(groups['web/data']).toMatchObject({ files: 1, bytes: 2 * 1024 * 1024 })
    expect(groups['web']).toMatchObject({ files: 1, bytes: 1 })
    expect(groups['web/data'].skipped).toBeUndefined()
  })

  it('blocks a missing folder and a subfolder of a bigger repository', async () => {
    const fx = sourceFixture()
    expect((await scanMove({ ...fx.project, directory: path.join(fx.root, 'nope') }, fx.archive, fx.hostA)).blockers[0]).toMatch(/gone/)
    expect((await scanMove({ ...fx.project, directory: path.join(fx.dir, 'src') }, fx.archive, fx.hostA)).blockers[0]).toMatch(/inside the git repository/)
  })
})

describe('pack and apply', { timeout: 30_000 }, () => {
  it('moves a project to another home and folder with everything that the remote lacks', async () => {
    const fx = sourceFixture()
    const packed = await packMove({ moveId: 'm1', configDir: fx.configA, project: fx.project, archive: fx.archive, notes: [{ id: 'n' }], choices: {}, host: fx.hostA })
    expect(packed.bytes).toBe(fs.statSync(packed.file).size)
    expect(packed.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(packed.manifest.fullBundle).toBe(false)
    expect(packed.manifest.bundle).toBe('git/delta.bundle')

    const t = target(fx)
    const job = await applyMove({ moveId: 'm1', configDir: t.configB, targetDir: t.dirB, host: t.hostB, packFile: packed.file })
    expect(job.error).toBeUndefined()
    expect(job.state).toBe('ready')
    expectMoved(fx, t)

    const wtB = path.join(t.dirB, '.worktrees', 'feat')
    const project = job.result!.project
    expect(project.id).toBe('p')
    expect(project.directory).toBe(t.dirB)
    expect(project.streams[1].workspace!.worktreePath).toBe(wtB)
    expect((project.streams[0].tasks[0].panes[0].tabs[3] as { filePath: string }).filePath).toBe(path.join(t.dirB, 'README'))
    expect(job.result!.archive.tasks[0].dir).toBe(wtB)
    expect(job.result!.notes).toEqual([{ id: 'n' }])
    expect(fs.existsSync(path.join(t.configB, 'moves', 'm1', 'unpacked'))).toBe(false)
    // Running it again is a no-op.
    expect((await applyMove({ moveId: 'm1', configDir: t.configB, targetDir: t.dirB, host: t.hostB, packFile: packed.file })).state).toBe('ready')
  })

  it('sends the whole repository when there is no remote', async () => {
    const root = tmp('host-move-noremote-')
    const homeA = path.join(root, 'a')
    const dir = path.join(homeA, 'app')
    fs.mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', 'trunk')
    write(path.join(dir, 'x.txt'), 'x\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'one')
    git(dir, 'tag', 'v1')
    git(dir, 'checkout', '-q', '-b', 'side')
    write(path.join(dir, 'y.txt'), 'y\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'two')
    git(dir, 'checkout', '-q', 'trunk')
    const project: Project = { id: 'q', name: 'app', directory: dir, streams: [createMainStream('q')] }
    const hostA = hostAt(homeA)
    const scan = await scanMove(project, emptyArchive(), hostA)
    expect(scan.cloneRemote).toBeNull()
    expect(scan.deltaBytes).toBeGreaterThanOrEqual(scan.fullBundleBytes)
    const packed = await packMove({ moveId: 'm2', configDir: path.join(root, 'ca'), project, archive: emptyArchive(), choices: { fullBundle: true }, host: hostA })
    expect(packed.manifest.fullBundle).toBe(true)
    const dirB = path.join(root, 'b', 'elsewhere', 'app')
    const job = await applyMove({ moveId: 'm2', configDir: path.join(root, 'cb'), targetDir: dirB, host: hostAt(path.join(root, 'b')), packFile: packed.file })
    expect(job.error).toBeUndefined()
    expect(git(dirB, 'rev-parse', 'side')).toBe(git(dir, 'rev-parse', 'side'))
    expect(git(dirB, 'rev-parse', 'v1')).toBe(git(dir, 'rev-parse', 'v1'))
    expect(git(dirB, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk')
    expect(git(dirB, 'status', '--porcelain')).toBe('')
    expect(git(dirB, 'remote')).toBe('')
  })

  it('packs an ignored file inside an untracked folder once', async () => {
    const root = tmp('host-move-nested-ignored-')
    const homeA = path.join(root, 'a')
    const dir = path.join(homeA, 'app')
    fs.mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', 'trunk')
    write(path.join(dir, 'x.txt'), 'x\n')
    write(path.join(dir, '.gitignore'), 'settings.local.json\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'one')
    // git lists `.claude/` as untracked and `.claude/settings.local.json` as ignored.
    write(path.join(dir, '.claude', 'settings.json'), '{}\n')
    write(path.join(dir, '.claude', 'settings.local.json'), '{"local":true}\n')
    const project: Project = { id: 'n', name: 'app', directory: dir, streams: [createMainStream('n')] }
    const hostA = hostAt(homeA)
    const packed = await packMove({ moveId: 'm6', configDir: path.join(root, 'ca'), project, archive: emptyArchive(), choices: { fullBundle: true }, host: hostA })
    expect(packed.manifest.repos[0].fileCount).toBe(2)
    const dirB = path.join(root, 'b', 'app')
    const job = await applyMove({ moveId: 'm6', configDir: path.join(root, 'cb'), targetDir: dirB, host: hostAt(path.join(root, 'b')), packFile: packed.file })
    expect(job.error).toBeUndefined()
    expect(fs.readFileSync(path.join(dirB, '.claude', 'settings.json'), 'utf8')).toBe('{}\n')
    expect(fs.readFileSync(path.join(dirB, '.claude', 'settings.local.json'), 'utf8')).toBe('{"local":true}\n')
  })

  it('packs an ignored folder once when git also lists the ignored file in it', async () => {
    const root = tmp('host-move-ignored-twice-')
    const homeA = path.join(root, 'a')
    const dir = path.join(homeA, 'app')
    fs.mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', 'trunk')
    write(path.join(dir, 'x.txt'), 'x\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'one')
    // A folder holding only an ignored file: git lists `.claude/` and `.claude/settings.local.json` as ignored.
    write(path.join(dir, '.git', 'info', 'exclude'), '**/.claude/settings.local.json\n')
    write(path.join(dir, '.claude', 'settings.local.json'), '{"local":true}\n')
    write(path.join(dir, 'sub', '.claude', 'settings.local.json'), '{"sub":true}\n')
    const listed = git(dir, 'ls-files', '--others', '--exclude-standard', '--directory', '--ignored').split('\n')
    expect(listed).toEqual(expect.arrayContaining(['.claude/', '.claude/settings.local.json']))
    const project: Project = { id: 'i', name: 'app', directory: dir, streams: [createMainStream('i')] }
    const hostA = hostAt(homeA)
    const scan = await scanMove(project, emptyArchive(), hostA)
    const files = scan.repos[0].groups.reduce((n, g) => n + g.files, 0)
    expect(files).toBe(2)
    const packed = await packMove({ moveId: 'm7', configDir: path.join(root, 'ca'), project, archive: emptyArchive(), choices: { fullBundle: true }, host: hostA })
    expect(packed.manifest.repos[0].fileCount).toBe(2)
    const dirB = path.join(root, 'b', 'app')
    const job = await applyMove({ moveId: 'm7', configDir: path.join(root, 'cb'), targetDir: dirB, host: hostAt(path.join(root, 'b')), packFile: packed.file })
    expect(job.error).toBeUndefined()
    expect(fs.readFileSync(path.join(dirB, '.claude', 'settings.local.json'), 'utf8')).toBe('{"local":true}\n')
    expect(fs.readFileSync(path.join(dirB, 'sub', '.claude', 'settings.local.json'), 'utf8')).toBe('{"sub":true}\n')
  })

  it('resumes after a crash in the middle and gets the same result', async () => {
    const fx = sourceFixture()
    const packed = await packMove({ moveId: 'm3', configDir: fx.configA, project: fx.project, archive: fx.archive, choices: {}, host: fx.hostA })
    const t = target(fx)
    const options = { moveId: 'm3', configDir: t.configB, targetDir: t.dirB, host: t.hostB, packFile: packed.file }
    // Stop before `files`, then make it look as if the process died inside `diffs` (half applied).
    const first = await applyMove({ ...options, beforeStep: (step: MoveApplyStep) => { if (step === 'files') throw new Error('crash') } })
    expect(first.state).toBe('failed')
    const job = readMoveJob(t.configB, 'm3')!
    job.state = 'applying'
    job.done = job.done.filter(step => step !== 'diffs')
    job.current = 'diffs'
    delete job.error
    fs.writeFileSync(path.join(t.configB, 'moves', 'm3', 'job.json'), JSON.stringify(job))
    // A process that died also loses nothing else: unpacked files stay.
    const resumed = await applyMove(options)
    expect(resumed.error).toBeUndefined()
    expect(resumed.state).toBe('ready')
    expectMoved(fx, t)
  })

  it('refuses a folder that is not empty', async () => {
    const fx = sourceFixture()
    const packed = await packMove({ moveId: 'm4', configDir: fx.configA, project: fx.project, archive: fx.archive, choices: {}, host: fx.hostA })
    const t = target(fx)
    write(path.join(t.dirB, 'mine.txt'), 'mine')
    await expect(applyMove({ moveId: 'm4', configDir: t.configB, targetDir: t.dirB, host: t.hostB, packFile: packed.file })).rejects.toThrow(/not empty/)
    expect(fs.readFileSync(path.join(t.dirB, 'mine.txt'), 'utf8')).toBe('mine')
  })

  it('abort removes the folder and the sessions it wrote, and keeps sessions that were there', async () => {
    const fx = sourceFixture()
    const packed = await packMove({ moveId: 'm5', configDir: fx.configA, project: fx.project, archive: fx.archive, choices: {}, host: fx.hostA })
    const t = target(fx)
    const wtB = path.join(t.dirB, '.worktrees', 'feat')
    const claudeB = path.join(t.homeB, '.claude', 'projects')
    const existing = path.join(claudeB, claudeProjectSlug(wtB), `${C2}.jsonl`)
    write(existing, 'already here\n')
    const job = await applyMove({ moveId: 'm5', configDir: t.configB, targetDir: t.dirB, host: t.hostB, packFile: packed.file })
    expect(job.state).toBe('ready')
    expect(job.warnings.some(w => w.includes(C2))).toBe(true)
    expect(fs.readFileSync(existing, 'utf8')).toBe('already here\n')
    expect(fs.existsSync(path.join(claudeB, claudeProjectSlug(t.dirB), `${C1}.jsonl`))).toBe(true)

    const aborted = abortMove(t.configB, 'm5')
    expect(aborted?.state).toBe('aborted')
    expect(fs.existsSync(t.dirB)).toBe(false)
    expect(fs.existsSync(path.join(claudeB, claudeProjectSlug(t.dirB), `${C1}.jsonl`))).toBe(false)
    expect(fs.existsSync(path.join(claudeB, claudeProjectSlug(t.dirB), C1))).toBe(false)
    expect(fs.existsSync(path.join(t.homeB, '.codex', fx.codexRel))).toBe(false)
    expect(fs.readFileSync(existing, 'utf8')).toBe('already here\n')
    expect(fs.existsSync(path.join(t.configB, 'moves', 'm5', 'job.json'))).toBe(true)
    await expect(applyMove({ moveId: 'm5', configDir: t.configB, targetDir: t.dirB, host: t.hostB, packFile: packed.file })).rejects.toThrow(/cancelled/)
  })
})

/** A pack written by hand: gzip(magic, index length, index, bytes). */
function rawPack(file: string, entries: unknown[], data: Buffer): void {
  const index = Buffer.from(JSON.stringify({ v: 1, entries }))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(index.length)
  fs.writeFileSync(file, zlib.gzipSync(Buffer.concat([Buffer.from('DTMOVE1'), length, index, data])))
}

describe('pack format', () => {
  it('round-trips files, modes and symlinks', async () => {
    const root = tmp('host-move-fmt-')
    write(path.join(root, 'src', 'x.sh'), 'run\n', 0o755)
    const file = path.join(root, 'p.dtmove')
    await writeMovePack(file, [
      { p: 'a/x.sh', file: path.join(root, 'src', 'x.sh') },
      { p: 'b.json', data: '{}' },
      { p: 'a/link', link: 'x.sh' }
    ])
    const out = path.join(root, 'out')
    const { entries, bytes } = await readMovePack(file, out)
    expect(entries.length).toBe(3)
    expect(bytes).toBe(6)
    expectMode(path.join(out, 'a', 'x.sh'), 0o755)
    expect(fs.readlinkSync(path.join(out, 'a', 'link'))).toBe('x.sh')
  })

  it('refuses paths that leave the folder, on write and on read', async () => {
    const root = tmp('host-move-evil-')
    await expect(writeMovePack(path.join(root, 'w.dtmove'), [{ p: '../evil', data: 'x' }])).rejects.toThrow(/unsafe/)
    for (const p of ['../evil', '/etc/evil', 'a/../../evil', 'C:/evil']) {
      const file = path.join(root, 'r.dtmove')
      rawPack(file, [{ p, t: 'f', n: 1, m: 420 }], Buffer.from('x'))
      await expect(readMovePack(file, path.join(root, `out-${tmpDirs.length}-${p.length}`))).rejects.toThrow(/unsafe/)
    }
    expect(fs.existsSync(path.join(root, 'evil'))).toBe(false)
  })

  it('refuses to write through a symlink the pack made', async () => {
    const root = tmp('host-move-link-')
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    const file = path.join(root, 'l.dtmove')
    rawPack(file, [{ p: 'a', t: 'l', l: outside }, { p: 'a/x', t: 'f', n: 1, m: 420 }], Buffer.from('x'))
    await expect(readMovePack(file, path.join(root, 'out'))).rejects.toThrow(/symlink/)
    expect(fs.existsSync(path.join(outside, 'x'))).toBe(false)
  })
})

describe('leftovers', { timeout: 30_000 }, () => {
  it('lists a folder left behind and deletes it with its worktrees', async () => {
    const root = tmp('host-move-left-')
    const config = path.join(root, 'config')
    const dir = path.join(root, 'app')
    fs.mkdirSync(dir)
    git(dir, 'init', '-q', '-b', 'main')
    write(path.join(dir, 'a'), 'a')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'a')
    const outside = path.join(root, 'app-wt')
    git(dir, 'worktree', 'add', '-q', '-b', 'w', outside)
    const host = hostAt(path.join(root, 'home'))
    const leftover = recordLeftover(config, { projectId: 'p', projectName: 'app', dir, worktrees: [], movedTo: 'server Lab', movedAt: 1 })
    expect(listLeftovers(config).map(l => l.id)).toEqual([leftover.id])
    await expect(deleteLeftover(config, leftover.id, { host, inUse: p => p === dir })).rejects.toThrow(/used by a project/)
    expect(fs.existsSync(dir)).toBe(true)
    await deleteLeftover(config, leftover.id, { host })
    expect(fs.existsSync(dir)).toBe(false)
    expect(fs.existsSync(outside)).toBe(false)
    expect(listLeftovers(config)).toEqual([])
  })
})

/** A small project whose pack the tests below tamper with, as a hostile or buggy host might. */
async function hostileFixture() {
  const root = tmp('host-move-hostile-')
  const origin = path.join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', '-b', 'main', origin)
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  const homeA = path.join(root, 'a')
  const dir = path.join(homeA, 'app')
  fs.mkdirSync(homeA, { recursive: true })
  git(root, 'clone', '-q', origin, dir)
  git(dir, 'checkout', '-q', '-b', 'main')
  write(path.join(dir, 'README'), 'r\n')
  fs.symlinkSync(outside, path.join(dir, 'linkdir'))
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'init')
  git(dir, 'push', '-q', '-u', 'origin', 'main')
  write(path.join(dir, 'notes.txt'), 'n\n')
  write(path.join(homeA, '.claude', 'projects', claudeProjectSlug(dir), `${C1}.jsonl`), `${JSON.stringify({ cwd: dir })}\n`)
  const main = createMainStream('h')
  main.tasks = [{ id: 't', name: 't', panes: [{ id: 'p', activeTabId: 'a', tabs: [{ id: 'a', type: 'claude-chat', title: 'C', sessionId: C1 }] }] } as never]
  const project: Project = { id: 'h', name: 'app', directory: dir, streams: [main] }
  const packed = await packMove({ moveId: 'hm', configDir: path.join(root, 'ca'), project, archive: emptyArchive(), choices: {}, host: hostAt(homeA) })
  let n = 0
  /** The pack with its manifest (and files) changed by `edit`. */
  const tamper = async (edit: (m: MoveManifest, unpacked: string) => void): Promise<string> => {
    const unpacked = path.join(root, `u-${++n}`)
    await readMovePack(packed.file, unpacked)
    const manifestFile = path.join(unpacked, 'manifest.json')
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as MoveManifest
    edit(m, unpacked)
    fs.writeFileSync(manifestFile, JSON.stringify(m))
    const sources: MovePackSource[] = []
    const walk = (abs: string, rel: string) => {
      for (const name of fs.readdirSync(abs).sort()) {
        const child = path.join(abs, name)
        const childRel = rel ? `${rel}/${name}` : name
        const stat = fs.lstatSync(child)
        if (stat.isDirectory()) walk(child, childRel)
        else if (stat.isSymbolicLink()) sources.push({ p: childRel, link: fs.readlinkSync(child) })
        else sources.push({ p: childRel, file: child })
      }
    }
    walk(unpacked, '')
    const file = path.join(root, `p-${n}.dtmove`)
    await writeMovePack(file, sources)
    return file
  }
  /** Applies a pack into a fresh home and folder; resolves with the job's error. */
  const apply = async (packFile: string): Promise<string> => {
    const home = path.join(root, `b-${++n}`)
    const job = await applyMove({ moveId: 'hm', configDir: path.join(home, 'cfg'), targetDir: path.join(home, 'app'), host: hostAt(home), packFile })
    expect(job.state).toBe('failed')
    return job.error!.message
  }
  return { root, outside, homeA, dir, packed, tamper, apply }
}

describe('apply refuses a hostile pack', { timeout: 30_000 }, () => {
  it('accepts the untampered pack', async () => {
    const h = await hostileFixture()
    const home = path.join(h.root, 'ok')
    const job = await applyMove({ moveId: 'hm', configDir: path.join(home, 'cfg'), targetDir: path.join(home, 'app'), host: hostAt(home), packFile: await h.tamper(() => {}) })
    expect(job.error).toBeUndefined()
    expect(fs.readFileSync(path.join(home, 'app', 'notes.txt'), 'utf8')).toBe('n\n')
  })

  it('keeps worktrees under .worktrees/ inside the folder', async () => {
    const h = await hostileFixture()
    const wt = (targetRel: string) => h.tamper(m => { m.repos.push({ ...m.repos[0], key: 'wt-1', dir: '/x/wt', targetRel, branch: 'main' }) })
    expect(await h.apply(await wt('../escape'))).toMatch(/\.worktrees/)
    expect(await h.apply(await wt('.worktrees/../../escape'))).toMatch(/\.worktrees/)
    expect(await h.apply(await wt('src/wt'))).toMatch(/\.worktrees/)
    expect(await h.apply(await wt('.worktrees/x/.git'))).toMatch(/\.worktrees/)
    expect(await h.apply(await h.tamper(m => { m.repos[0].targetRel = '..' }))).toMatch(/main folder/)
  })

  it('refuses git metadata among carried files, in any case', async () => {
    const h = await hostileFixture()
    for (const name of ['.git', '.GIT', 'sub/.git']) {
      const file = await h.tamper((_m, u) => write(path.join(u, 'repos', 'main', 'files', ...name.split('/'), 'hooks', 'post-checkout'), '#!/bin/sh\ntouch /tmp/pwned\n', 0o755))
      expect(await h.apply(file)).toMatch(/git metadata/)
    }
  })

  it('refuses carried files that overwrite tracked ones or go through a tracked symlink', async () => {
    // Git for Windows checks a tracked symlink out as a plain file unless core.symlinks is on.
    const linked = process.platform !== 'win32'
    const h = await hostileFixture()
    expect(await h.apply(await h.tamper((_m, u) => write(path.join(u, 'repos', 'main', 'files', 'README'), 'evil')))).toMatch(/tracked file README/)
    expect(await h.apply(await h.tamper((_m, u) => write(path.join(u, 'repos', 'main', 'files', 'linkdir', 'x'), 'evil')))).toMatch(linked ? /symlink/ : /through a file/)
    expect(fs.existsSync(path.join(h.outside, 'x'))).toBe(false)
  })

  it('refuses remotes and branches git would read as options or that are not names', async () => {
    const h = await hostileFixture()
    expect(await h.apply(await h.tamper(m => { m.remotes[0].url = '--upload-pack=touch /tmp/pwned' }))).toMatch(/bad URL/)
    expect(await h.apply(await h.tamper(m => { m.remotes[0].url = 'ext::sh -c touch% /tmp/pwned' }))).toMatch(/ext transport/)
    expect(await h.apply(await h.tamper(m => { m.remotes.push({ name: '--mirror', url: '/x' }) }))).toMatch(/bad remote name/)
    expect(await h.apply(await h.tamper(m => { m.branches[0].name = '-f' }))).toMatch(/branch/)
    expect(await h.apply(await h.tamper(m => { m.branches[0].name = 'a..b' }))).toMatch(/not a branch name/)
    expect(await h.apply(await h.tamper(m => { m.repos[0].branch = 'x y' }))).toMatch(/not a branch name/)
    expect(await h.apply(await h.tamper(m => { m.branches[0].upstreamMerge = '--evil' }))).toMatch(/not a ref/)
    expect(await h.apply(await h.tamper(m => { m.branches[0].tip = 'HEAD' }))).toMatch(/commit id/)
  })

  it('refuses pack entries outside the pack or through a symlink', async () => {
    const h = await hostileFixture()
    expect(await h.apply(await h.tamper(m => { m.project = '../../etc/passwd' }))).toMatch(/unsafe path/)
    // A symlink among the carried files may not stand in for a file the job reads.
    const viaLink = await h.tamper((m, u) => {
      fs.symlinkSync('/etc/hosts', path.join(u, 'repos', 'main', 'files', 'evil'))
      m.repos[0].stagedDiff = 'repos/main/files/evil'
    })
    expect(await h.apply(viaLink)).toMatch(/symlink|not a file/)
  })

  it('keeps sessions inside their agent folders', async () => {
    const h = await hostileFixture()
    const session = (edit: (s: MoveManifest['sessions'][number]) => void) => h.tamper(m => edit(m.sessions[0]))
    expect(await h.apply(await session(s => { s.name = '../../../.bashrc' }))).toMatch(/session file name/)
    expect(await h.apply(await session(s => { s.name = 'x.sh' }))).toMatch(/session file name/)
    expect(await h.apply(await session(s => { s.folder = '../..'; s.cwd = null }))).toMatch(/session folder/)
    expect(await h.apply(await session(s => { s.folder = 'a/b'; s.cwd = null }))).toMatch(/session folder/)
    expect(await h.apply(await session(s => { s.kind = 'codex'; s.folder = '../../.ssh' }))).toMatch(/Codex folder/)
    expect(await h.apply(await session(s => { s.kind = 'codex'; s.folder = 'other/2026' }))).toMatch(/Codex folder/)
  })
})

describe('isGitDirName', () => {
  it('sees .git through case, NTFS trailing dots, streams and short names, and HFS+ ignorables', () => {
    for (const name of ['.git', '.GIT', '.git.', '.git ', '.git. .', 'GIT~1', 'git~12', '.g‌it', '﻿.git', '.git::$INDEX_ALLOCATION', 'a:b']) {
      expect(isGitDirName(name), name).toBe(true)
    }
    for (const name of ['.github', 'git', '.gitignore', 'src', '.git-x', 'gitx~1']) {
      expect(isGitDirName(name), name).toBe(false)
    }
  })
})

describe('move staging', () => {
  it.skipIf(process.platform === 'win32')('is owner-only', () => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'move-staging-'))
    const dir = ensureMoveStaging(cfg, 'a1b2c3d4-0000-4000-8000-000000000000')
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.dirname(dir)).mode & 0o777).toBe(0o700)
    fs.rmSync(cfg, { recursive: true, force: true })
  })
})
