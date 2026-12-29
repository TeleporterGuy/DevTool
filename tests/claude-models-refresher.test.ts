import { describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ClaudeModelsRefresher, installedBuild } from '../src/main/claude-models-refresher'
import type { ChatModelOption } from '../src/shared/claude-chat'

const LIST: ChatModelOption[] = [{ value: 'opus', displayName: 'Opus' }]

function setup(probe = vi.fn(async (): Promise<ChatModelOption[] | null> => LIST)) {
  const state = { executable: '/bin/claude' as string | null, build: 'v1' }
  const report = vi.fn()
  const refresher = new ClaudeModelsRefresher({ executable: () => state.executable, build: () => state.build, probe, report })
  return { state, probe, report, refresher }
}

describe('ClaudeModelsRefresher', () => {
  it('reads the list once per installed build', async () => {
    const { state, probe, report, refresher } = setup()
    await refresher.tick()
    await refresher.tick()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(LIST)
    state.build = 'v2'
    await refresher.tick()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('runs nothing without a claude', async () => {
    const { state, probe, refresher } = setup()
    state.executable = null
    await refresher.tick()
    expect(probe).not.toHaveBeenCalled()
  })

  it('retries a failed read a few times, then waits for the next build', async () => {
    const { state, probe, report, refresher } = setup(vi.fn(async () => null))
    for (let i = 0; i < 6; i++) await refresher.tick()
    expect(probe).toHaveBeenCalledTimes(3)
    expect(report).not.toHaveBeenCalled()
    state.build = 'v2'
    await refresher.tick()
    expect(probe).toHaveBeenCalledTimes(4)
  })

  it('drops a read that ends after stop', async () => {
    const { report, refresher } = setup()
    const tick = refresher.tick()
    refresher.stop()
    await tick
    expect(report).not.toHaveBeenCalled()
  })
})

describe('installedBuild', () => {
  it('changes when the symlink points at another version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-build-'))
    const link = path.join(dir, 'claude')
    fs.writeFileSync(path.join(dir, '1'), 'a')
    fs.writeFileSync(path.join(dir, '2'), 'a')
    fs.symlinkSync(path.join(dir, '1'), link)
    const before = installedBuild(link)
    expect(installedBuild(link)).toBe(before)
    fs.unlinkSync(link)
    fs.symlinkSync(path.join(dir, '2'), link)
    expect(installedBuild(link)).not.toBe(before)
    expect(installedBuild(path.join(dir, 'gone'))).toBeNull()
  })
})
