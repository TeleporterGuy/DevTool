import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { vibeMcpEnv, vibeRemoteCommand, vibeSessionArgs, vibeSessionDir, VibeStatusReader, vibeTrustsAlone } from '../src/main/vibe-terminal'
import { buildAiToolArgs } from '../src/renderer/components/aiToolTabUtils'
import { initialPromptArgs } from '../src/renderer/components/promptBox'

const osc = (payload: string): string => `\x1b]7501;${payload}\x1b\\`
const msg = (text: string): string => Buffer.from(text).toString('base64')

describe('Vibe terminal status', () => {
  it('turns its reports into hook events', () => {
    const reader = new VibeStatusReader()
    // The question whether the terminal knows these reports is not one.
    expect(reader.push('\x1b]7501;?\x1b\\')).toEqual([])
    expect(reader.push(osc('state=idle:app=vibe'))).toEqual([])
    expect(reader.push(`text${osc(`state=working:app=vibe:msg=${msg('Vibe')}`)}more`)).toEqual([{ endpoint: 'working', body: { hook_event_name: 'UserPromptSubmit' } }])
    // A new title, not a new turn.
    expect(reader.push(osc(`state=working:app=vibe:msg=${msg('List files')}`))).toEqual([])
    expect(reader.push(osc(`state=blocked:kind=permission:app=vibe:msg=${msg('Writing file')}`))).toEqual([{ endpoint: 'activity', body: { hook_event_name: 'PermissionRequest', tool_name: 'Writing file', tool_input: {} } }])
    expect(reader.push(osc('state=working:app=vibe'))).toEqual([{ endpoint: 'working', body: { hook_event_name: 'PostToolUse' } }])
    expect(reader.push(osc('state=blocked:kind=question:app=vibe'))).toMatchObject([{ endpoint: 'notification', body: { notification_type: 'elicitation_dialog' } }])
    expect(reader.push(osc('state=done:app=vibe') + osc(`state=done:app=vibe:msg=${msg('Title')}`))).toEqual([{ endpoint: 'stopped', body: { hook_event_name: 'Stop' } }])
    expect(reader.push(osc('state=working:app=vibe') + osc(`state=error:app=vibe:msg=${msg('No credit')}`))).toMatchObject([{ endpoint: 'working' }, { endpoint: 'activity', body: { hook_event_name: 'StopFailure', error_message: 'No credit' } }])
  })

  it('reads a report split across chunks at any point', () => {
    const report = osc('state=working:app=vibe')
    for (let cut = 1; cut < report.length; cut++) {
      const reader = new VibeStatusReader()
      const got = [...reader.push(`abc${report.slice(0, cut)}`), ...reader.push(`${report.slice(cut)}def`)]
      expect(got, `cut at ${cut}`).toHaveLength(1)
    }
  })

  it('gives up on a report that never ends', () => {
    const reader = new VibeStatusReader()
    expect(reader.push(`\x1b]7501;${'x'.repeat(9000)}`)).toEqual([])
    expect(reader.push(osc('state=working:app=vibe'))).toHaveLength(1)
  })
})

describe('Vibe terminal sessions', () => {
  it('resumes a saved session and starts any other under the tab\'s id', () => {
    const args = [...buildAiToolArgs('vibe', ['--agent', 'x'], 'id-1'), ...initialPromptArgs('vibe', { text: 'fix the bug', mode: 'ask', model: 'large' }, ['--agent', 'x'])]
    expect(vibeSessionArgs(args, () => true)).toEqual(['--resume', 'id-1', '--agent', 'x', '--approval-policy', 'ask', '--model', 'large', 'fix the bug'])
    expect(vibeSessionArgs(args, () => false).slice(0, 2)).toEqual(['--session-id', 'id-1'])
    expect(vibeSessionArgs(['--agent', 'x'], () => true)).toEqual(['--agent', 'x'])
  })

  it('leaves the project\'s own pick of a session alone', () => {
    expect(buildAiToolArgs('vibe', ['--continue'], 'id-1')).toEqual(['--continue'])
    expect(buildAiToolArgs('vibe', ['--resume=abc'], 'id-1')).toEqual(['--resume=abc'])
  })

  it('looks where VIBE_HOME says', () => {
    expect(vibeSessionDir('i', {}, '/home/me')).toBe(path.join('/home/me', '.vibe', 'logs', 'session', 'unified', 'i'))
    expect(vibeSessionDir('i', { VIBE_HOME: '/v' }, '/home/me')).toBe(path.join('/v', 'logs', 'session', 'unified', 'i'))
  })

  it('has an SSH host look for itself', () => {
    const { command, args } = vibeRemoteCommand(['--session-id', 'id-1', '--model', 'm', 'hello there'])
    expect(command).toBe('sh')
    expect(args.slice(2)).toEqual(['vibe', 'id-1', '--model', 'm', 'hello there'])
    expect(vibeRemoteCommand(['--continue'])).toEqual({ command: 'vibe', args: ['--continue'] })
  })

  it('never lets a one-word prompt be read as a subcommand', () => {
    expect(initialPromptArgs('vibe', { text: 'update' }, [])).toEqual([' update'])
    expect(initialPromptArgs('vibe', { text: 'fix it', mode: 'ask' }, ['--yolo'])).toEqual(['fix it'])
  })

  it('adds DevTool\'s MCP server to the ones the environment has', () => {
    const env = vibeMcpEnv({ url: 'http://127.0.0.1:1/mcp', headers: { A: 'b' } }, 60, JSON.stringify([{ name: 'mine', transport: 'http', url: 'http://x' }, { name: 'devtool' }]))
    expect(JSON.parse(env.VIBE_MCP_SERVERS)).toEqual([{ name: 'mine', transport: 'http', url: 'http://x' }, { name: 'devtool', transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', headers: { A: 'b' }, tool_timeout_sec: 60 }])
    expect(JSON.parse(vibeMcpEnv({ url: 'u', headers: {} }, 1, 'not json').VIBE_MCP_SERVERS)).toHaveLength(1)
  })
})

describe('Vibe terminal trust', () => {
  let dir: string
  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-trust-'))) })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))
  const trusts = (cwd: string): boolean => vibeTrustsAlone(cwd, { VIBE_HOME: path.join(dir, 'vibe-home') }, path.join(dir, 'home'))

  it('trusts AGENTS.md alone, and never a folder that can run commands or was declined', () => {
    const repo = path.join(dir, 'repo')
    const task = path.join(repo, '.worktrees', 'task')
    fs.mkdirSync(task, { recursive: true })
    // Nothing to trust: Vibe asks nothing.
    expect(trusts(task)).toBe(false)
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'x')
    expect(trusts(repo)).toBe(true)
    expect(trusts(task)).toBe(true)

    fs.mkdirSync(path.join(dir, 'vibe-home'))
    fs.writeFileSync(path.join(dir, 'vibe-home', 'trusted_folders.toml'), `trusted = []\nuntrusted = [\n    ${JSON.stringify(repo)},\n]\n`)
    expect(trusts(task)).toBe(false)
    fs.rmSync(path.join(dir, 'vibe-home'), { recursive: true })

    fs.mkdirSync(path.join(repo, '.vibe'))
    expect(trusts(task)).toBe(false)
  })

  it('does not take the user\'s own ~/.vibe for a project\'s', () => {
    const project = path.join(dir, 'home', 'project')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(dir, 'home', '.vibe'))
    fs.writeFileSync(path.join(project, 'AGENTS.md'), 'x')
    expect(trusts(project)).toBe(true)
  })
})
