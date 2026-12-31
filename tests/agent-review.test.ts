import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parseAgentAnswer, runAgentReview, wholeDiff, type AgentReviewDeps } from '../src/main/agent-review'
import { LocalGitRunner } from '../src/main/git-runner'
import { removeTempDir } from './helpers/files'

const ask = { base: 'HEAD', target: 'the branch `main`', taskName: 'Fix add', summary: 'Done.' }

describe('parseAgentAnswer', () => {
  it('reads the verdict from an envelope, a fence or plain text', () => {
    expect(parseAgentAnswer('{"structured_output":{"clean":true,"findings":""},"result":"x"}', 'Claude')).toEqual({ status: 'clean' })
    expect(parseAgentAnswer('{"result":"{\\"clean\\":false,\\"findings\\":\\"- bug\\"}"}', 'Claude')).toEqual({ status: 'findings', text: '- bug' })
    expect(parseAgentAnswer('```json\n{"clean":false,"findings":"- bug"}\n```', 'Pi')).toEqual({ status: 'findings', text: '- bug' })
    expect(parseAgentAnswer('add.js is wrong', 'Pi')).toEqual({ status: 'findings', text: 'add.js is wrong' })
  })

  it('an agent that failed or said nothing never reads as clean', () => {
    expect(parseAgentAnswer('{"status":"ERROR","error":"quota used up"}', 'Antigravity')).toEqual({ status: 'failed', error: 'quota used up' })
    expect(parseAgentAnswer('{"is_error":true,"result":"Not logged in"}', 'Claude')).toEqual({ status: 'failed', error: 'Not logged in' })
    expect(parseAgentAnswer('{"status":"SUCCESS","response":""}', 'Antigravity')).toEqual({ status: 'failed', error: 'Antigravity gave no answer' })
    expect(parseAgentAnswer('', 'Pi')).toEqual({ status: 'failed', error: 'Pi gave no answer' })
  })
})

describe('runAgentReview', () => {
  let dir: string
  let script: string
  /** A CLI that says what it was asked, as its findings. */
  function deps(body: string): AgentReviewDeps {
    fs.writeFileSync(script, body)
    return {
      executable: () => process.execPath,
      env: () => process.env,
      wrap: (file, args) => ({ file, args: [script, ...args] }),
      diff: async () => 'THE DIFF',
      log: () => {}
    }
  }
  const ECHO = `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
    const add=process.argv.indexOf('--add-dir');
    const file=add>0?require('fs').readFileSync(require('path').join(process.argv[add+1],'review.md'),'utf8'):'';
    console.log(JSON.stringify({clean:false,findings:JSON.stringify({args:process.argv.slice(2),stdin:s,file})}))})`

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-review-'))
    script = path.join(dir, 'cli.cjs')
  })
  afterEach(() => removeTempDir(dir))

  const asked = async (agent: 'claude' | 'pi' | 'gemini' | 'vibe') => {
    const review = await runAgentReview(agent, dir, ask, deps(ECHO))
    if (review.status !== 'findings') throw new Error(JSON.stringify(review))
    return JSON.parse(review.text) as { args: string[]; stdin: string; file: string }
  }

  it('gives each agent only reading tools, and the diff to those that can run no git', async () => {
    const claude = await asked('claude')
    expect(claude.stdin).toContain('git diff HEAD')
    expect(claude.args.join(' ')).not.toMatch(/Edit|Write/)
    const pi = await asked('pi')
    expect(pi.args[pi.args.indexOf('--tools') + 1]).toBe('read,grep,find,ls')
    expect(pi.stdin).toContain('THE DIFF')
    const agy = await asked('gemini')
    expect(agy.args[agy.args.indexOf('--mode') + 1]).toBe('plan')
    expect(agy.file).toContain('THE DIFF')
    expect(agy.args.join(' ')).not.toContain('THE DIFF')
    const vibe = await asked('vibe')
    expect(vibe.args).toEqual(['-p', '--approval-policy', 'ask', '--enabled-tools', 'read_file', '--output', 'text'])
    expect(vibe.stdin).toContain('THE DIFF')
  })

  it('fails, not passes, when the agent is missing, dies or takes too long', async () => {
    expect(await runAgentReview('claude', dir, ask, { ...deps(''), executable: () => null })).toMatchObject({ status: 'failed' })
    expect(await runAgentReview('claude', dir, ask, deps('console.error("no login");process.exit(3)'))).toEqual({ status: 'failed', error: 'Claude exited with 3: no login' })
    expect(await runAgentReview('pi', dir, ask, deps('setTimeout(()=>{},60000)'), 300)).toEqual({ status: 'failed', error: 'Pi took too long' })
  })

  // A `.cmd` shim, or an agent running git: killing only what was spawned would leave the rest at work in the task's folder.
  it.each(['claude', 'codex'] as const)('stops all a %s that takes too long has started', async (agent) => {
    const pidFile = path.join(dir, 'pid')
    const body = `const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});
      require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setTimeout(()=>{},60000)`
    expect(await runAgentReview(agent, dir, ask, deps(body), 3000)).toMatchObject({ status: 'failed', error: expect.stringContaining('took too long') })
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    try {
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
    } finally {
      try { process.kill(pid) } catch { /* gone, as it should be */ }
    }
  }, 20_000)

  it('takes new and changed files into the diff and leaves the index alone', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@e.x', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
    git('init', '-q')
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
    git('add', '-A')
    git('commit', '-qm', 'init')
    const base = git('rev-parse', 'HEAD').trim()
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n')
    git('commit', '-qam', 'work')
    fs.writeFileSync(path.join(dir, 'new.txt'), 'fresh\n')
    fs.mkdirSync(path.join(dir, '.claude'))
    fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), '{"hooks":1}')
    const status = git('status', '--porcelain')
    const diff = await wholeDiff(new LocalGitRunner(), dir, base)
    expect(diff).toContain('+two')
    expect(diff).toContain('+fresh')
    expect(diff).not.toContain('hooks')
    expect(git('status', '--porcelain')).toBe(status)
  })
})
