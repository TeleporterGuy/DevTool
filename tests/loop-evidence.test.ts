import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { LoopEvidenceStore } from '../src/main/loop-evidence'

describe('LoopEvidenceStore', () => {
  let dir: string
  let shots: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-evidence-'))
    shots = path.join(dir, 'agent')
    fs.mkdirSync(shots)
    fs.writeFileSync(path.join(shots, 'home.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    fs.writeFileSync(path.join(shots, 'notes.txt'), 'hi')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('copies images in per round and agent, replacing that agent\'s earlier ones, and reads them back', async () => {
    const store = new LoopEvidenceStore(path.join(dir, 'store'))
    const first = await store.save('task-1', 2, 'worker', [{ path: 'home.png', caption: 'Home' }], shots)
    expect(first).toHaveLength(1)
    expect(first[0].file).toMatch(/^2-worker-.+-0\.png$/)
    await store.save('task-1', 12, 'worker', [{ path: path.join(shots, 'home.png'), caption: 'Home' }], '/')
    const again = await store.save('task-1', 2, 'worker', [{ path: path.join(shots, 'home.png'), caption: 'Home' }], '/')
    // Round 2's first copy is gone; round 12's stays.
    expect(fs.readdirSync(path.join(dir, 'store', 'task-1')).sort().map(f => f.split('-')[0])).toEqual(['12', '2'])
    expect(await store.read('task-1', again[0].file)).toBe('data:image/png;base64,iVBORw==')
    expect(await store.read('task-1', first[0].file)).toBeNull()
  })

  it('refuses what is no image, missing files, and paths out of its folder', async () => {
    const store = new LoopEvidenceStore(path.join(dir, 'store'))
    await expect(store.save('task-1', 1, 'codex', [{ path: 'notes.txt', caption: 'x' }], shots)).rejects.toThrow('only .png')
    await expect(store.save('task-1', 1, 'codex', [{ path: 'gone.png', caption: 'x' }], shots)).rejects.toThrow('no such file')
    await expect(store.save('../x', 1, 'codex', [], shots)).rejects.toThrow()
    expect(await store.read('task-1', '../../agent/home.png')).toBeNull()
    expect(await store.read('..', 'home.png')).toBeNull()
  })
})
