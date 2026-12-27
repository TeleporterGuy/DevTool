import { spawn } from 'child_process'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { improveTaskTitle, suggestTaskName, suggestTaskTitles, type TaskNamerDeps } from '../src/main/task-namer'

vi.mock('child_process', () => ({ spawn: vi.fn() }))

function deps(agent: TaskNamerDeps['agent']): TaskNamerDeps {
  return { agent, executable: vi.fn(() => '/custom/cli'), env: () => ({}), log: vi.fn() }
}

describe('task naming', () => {
  beforeEach(() => { vi.mocked(spawn).mockReset() })

  it.each([
    ['codex', ['exec', '--ephemeral', 'read-only', '--ignore-user-config', 'shell_tool']],
    ['pi', ['--print', '--no-tools', '--no-session']],
    ['claude', ['-p', 'haiku', '--no-session-persistence']]
  ] as const)('uses %s for all three title requests', async (agent, flags) => {
    const inputs: string[] = []
    vi.mocked(spawn).mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
      child.stdin.on('data', chunk => inputs.push(chunk.toString()))
      child.stdin.on('end', () => {
        child.stdout.end('Reconnect on wake\nSleep recovery')
        child.emit('close', 0)
      })
      return child as unknown as ReturnType<typeof spawn>
    })
    const config = deps(agent)
    expect(await suggestTaskName('Fix relay', config)).toBe('Reconnect on wake')
    expect(await improveTaskTitle('Old', 'Fix relay', config)).toBe('Reconnect on wake')
    expect(await suggestTaskTitles('Old', 'Fix relay', config)).toEqual(['Reconnect on wake', 'Sleep recovery'])
    expect(inputs).toHaveLength(3)
    for (const input of inputs) expect(input).toContain('Fix relay')
    for (const [, args] of vi.mocked(spawn).mock.calls) expect(args).toEqual(expect.arrayContaining([...flags]))
  })

  it.each([null, 'gemini', 'codex'] as const)('extracts local titles when %s cannot run', async agent => {
    const config = { ...deps(agent), executable: () => null }
    expect(await suggestTaskName('Please fix relay reconnect', config)).toBe('fix relay reconnect')
    const choices = await suggestTaskTitles('Fix relay', 'User: Fix relay\n\nAgent: Reconnect on wake. Restore the socket.', config)
    expect(choices).toEqual(['Reconnect on wake', 'Restore the socket'])
    expect(await improveTaskTitle('Fix it', 'User: Fix it\n\nAgent: Restore the socket.', config)).toBe('Restore the socket')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('falls back locally if spawning throws', async () => {
    vi.mocked(spawn).mockImplementation(() => { throw new Error('failed') })
    expect(await suggestTaskName('Fix relay', deps('codex'))).toBe('Fix relay')
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})
