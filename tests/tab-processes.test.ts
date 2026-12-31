import { spawn } from 'child_process'
import { describe, expect, it } from 'vitest'
import { clearInheritedTabEnv, environHasTag, pidsWithTag, reapTabProcesses, setOwnHelperPids, TAB_OWNER_ENV } from '../src/main/tab-processes'

describe('pidsWithTag', () => {
  const ps = [
    '  101 /usr/bin/node server.js PATH=/bin DEVTOOL_TAB_OWNER=tab-1 HOME=/u',
    '  102 electron . HOME=/u DEVTOOL_TAB_OWNER=tab-1',
    '  103 vite DEVTOOL_TAB_OWNER=tab-12 HOME=/u',
    '  104 zsh HOME=/u',
    '  105 claude DEVTOOL_TAB_OWNER=tab-1'
  ].join('\n')

  it('matches the exact tab id, anywhere in the environment', () => {
    expect(pidsWithTag(ps, 'tab-1', [])).toEqual([101, 102, 105])
    expect(pidsWithTag(ps, 'tab-12', [])).toEqual([103])
  })

  it('leaves out the excluded pids', () => {
    expect(pidsWithTag(ps, 'tab-1', [105])).toEqual([101, 102])
  })
})

describe('environHasTag', () => {
  it('reads a NUL-separated environ', () => {
    expect(environHasTag(`HOME=/u\0${TAB_OWNER_ENV}=tab-1\0`, 'tab-1')).toBe(true)
    expect(environHasTag(`HOME=/u\0${TAB_OWNER_ENV}=tab-12\0`, 'tab-1')).toBe(false)
  })
})

describe('clearInheritedTabEnv', () => {
  it("drops the agent tab's variables and keeps the rest", () => {
    const env = {
      [TAB_OWNER_ENV]: 'tab-1',
      DEVTOOL_TAB_ID: 'tab-1',
      DEVTOOL_TASK_TOKEN: 't',
      DEVTOOL_HOOK_PORT: '1',
      DEVTOOL_HOOK_TOKEN: 'h',
      DEVTOOL_CONFIG_DIR: '/c',
      HOME: '/u'
    }
    clearInheritedTabEnv(env)
    expect(env).toEqual({ DEVTOOL_CONFIG_DIR: '/c', HOME: '/u' })
  })
})

describe.skipIf(process.platform === 'win32')('reapTabProcesses', () => {
  it('ends a detached process that carries the tab tag, and only that one', async () => {
    const tag = `reap-test-${process.pid}-${Date.now()}`
    const start = (env: NodeJS.ProcessEnv) => {
      // Not `sleep`: macOS hides a platform binary's environment from `ps`.
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore', env })
      child.unref()
      return child
    }
    const tagged = start({ ...process.env, [TAB_OWNER_ENV]: tag })
    const other = start({ ...process.env, [TAB_OWNER_ENV]: `${tag}-other` })
    const exited = new Promise(resolve => tagged.once('exit', resolve))
    try {
      await reapTabProcesses(tag, () => {})
      await exited
      expect(() => process.kill(other.pid!, 0)).not.toThrow()
    } finally {
      try { process.kill(tagged.pid!, 'SIGKILL') } catch { /* gone */ }
      try { process.kill(other.pid!, 'SIGKILL') } catch { /* gone */ }
    }
  }, 15_000)

  it("spares the app's own helpers even when they carry the tag", async () => {
    const tag = `reap-own-${process.pid}-${Date.now()}`
    const start = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      env: { ...process.env, [TAB_OWNER_ENV]: tag }
    })
    const helper = start()
    const leftover = start()
    const exited = new Promise(resolve => leftover.once('exit', resolve))
    setOwnHelperPids(() => [helper.pid!])
    try {
      await reapTabProcesses(tag, () => {})
      await exited
      expect(helper.exitCode).toBeNull()
      expect(helper.signalCode).toBeNull()
    } finally {
      setOwnHelperPids(() => [])
      helper.kill('SIGKILL')
      leftover.kill('SIGKILL')
    }
  }, 15_000)
})
