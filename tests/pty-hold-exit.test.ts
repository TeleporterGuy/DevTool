import os from 'os'
import { afterEach, describe, expect, it } from 'vitest'
import { PtyManager } from '../src/main/pty-manager'

const managers: PtyManager[] = []
afterEach(() => { for (const ptys of managers.splice(0)) ptys.killAll() })

function start(script: string) {
  const ptys = new PtyManager()
  managers.push(ptys)
  const seen: string[] = []
  ptys.spawn('t', '/bin/sh', os.tmpdir(), 80, 24, ['-c', script], undefined, {
    onData: (data) => { seen.push(data) },
    onExit: (code) => { seen.push(`<exit ${code}>`) }
  })
  return { ptys, text: () => seen.join('').replace(/\r/g, '') }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// A congested link holds a tab's output back; the program may well end meanwhile.
describe.skipIf(process.platform === 'win32')('a PTY held back when its program ends', () => {
  it('keeps what it printed last until it is let go, then reports the exit', async () => {
    const { ptys, text } = start('sleep 0.2; echo first; echo last words; exit 3')
    ptys.pause('t')
    // node-pty closes the PTY 200 ms after the program ended.
    await pause(1200)
    expect(text()).toBe('')
    ptys.resume('t')
    await expect.poll(text).toBe('first\nlast words\n<exit 3>')
  })

  it('keeps it across another hold', async () => {
    const { ptys, text } = start('sleep 0.2; seq 1 500')
    ptys.pause('t')
    await pause(800)
    ptys.resume('t')
    ptys.pause('t')
    await pause(600)
    ptys.resume('t')
    await expect.poll(text).toBe(`${Array.from({ length: 500 }, (_, i) => i + 1).join('\n')}\n<exit 0>`)
  })

  it('lets go of a held PTY whose tab is closed', async () => {
    const { ptys } = start('exec cat')
    const { process: proc } = (ptys as unknown as { instances: Map<string, { process: { _socket: { destroyed: boolean } } }> }).instances.get('t')!
    ptys.pause('t')
    ptys.kill('t')
    await expect.poll(() => proc._socket.destroyed).toBe(true)
  })
})
